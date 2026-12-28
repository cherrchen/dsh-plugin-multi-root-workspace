/**
 * Contract tests for the S6-5C Worktree feature workflow.
 *
 * These tests drive the universal port-based feature entry with deterministic
 * fakes. Real Git repositories and real temporary sidecar files are exercised
 * by tests/integration/features-worktrees.integration.spec.ts.
 */

import { describe, expect, it } from 'vitest'
import type { Access, Id, Mode, SessionMode } from '@dsh-plugin-multi-root-workspace/domain'
import type { OriginRef } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createTestFeatureGate,
  denialCode,
  featureBudget,
  featureKey,
  featureOrigin,
  featureScope,
  must,
  type TestFeatureGate,
} from '../support/feature-fixtures.ts'
import {
  WORKTREE_ENDPOINTS,
  WORKTREE_ERROR_CODES,
  WORKTREE_RISK_DISCLOSURES,
  createMemoryWorktreeSidecarStore,
  createWorktreesFeature,
  parseWorktreeRequest,
  parseWorktreeResponse,
  validateWorktreeAliasId,
  worktreeEndpointErrorCode,
  type WorktreeActivationInput,
  type WorktreeCandidate,
  type WorktreeCleanupIdentity,
  type WorktreeContextInput,
  type WorktreeFeature,
  type WorktreeInventoryPort,
  type WorktreeOpenConfirmationInput,
  type WorktreePromptInput,
  type WorktreeRegistryMember,
  type WorktreeRegistryPort,
  type WorktreeRemoveExpected,
  type WorktreeResolveInput,
  type WorktreeSidecarState,
  type WorktreeSidecarStore,
  type WorktreeWaitInput,
} from '../../packages/features/src/worktrees.ts'
import { digestValue, type FeatureScheduler } from '../../packages/features/src/internal/contracts.ts'

type RecheckOutcome = 'same' | 'stale' | 'missing'
type MissingOutcome = boolean | 'error'
type AddStatus = 'prompt-stale' | 'not-eligible'

type FakeScheduler = Readonly<{
  scheduler: FeatureScheduler
  runNext(): boolean
  pending(): number
}>

function createFakeScheduler(): FakeScheduler {
  let nextId = 0
  const tasks = new Map<number, { delay: number; callback: () => void }>()
  return {
    scheduler: {
      set(delay, callback) {
        nextId += 1
        tasks.set(nextId, { delay, callback })
        return nextId
      },
      clear(handle) {
        tasks.delete(Number(handle))
      },
    },
    runNext() {
      const next = [...tasks.entries()].sort((left, right) => left[1].delay - right[1].delay)[0]
      if (next === undefined) return false
      tasks.delete(next[0])
      next[1].callback()
      return true
    },
    pending() {
      return tasks.size
    },
  }
}

let proofSequence = 0
function validProof(): WorktreeCandidate['proof'] {
  proofSequence += 1
  return digestValue({ proofSequence }) as WorktreeCandidate['proof']
}

function makeCandidate(
  id: string,
  kind: 'A' | 'B',
  overrides: Partial<WorktreeCandidate> = {},
): WorktreeCandidate {
  const path = overrides.path ?? `/repo/${id}`
  const base: WorktreeCandidate = {
    id,
    kind,
    path,
    canonicalPath: overrides.canonicalPath ?? path,
    proof: validProof(),
    common: `/repo/${kind === 'A' ? 'main' : 'common'}/.git`,
    access: 'inherit',
    ambiguousPath: kind === 'A',
    ...(kind === 'A' ? { ambiguousLabel: `Main checkout path for ${id} may be the Git store parent` } : {}),
    ...overrides,
  }
  return base
}

function makeScope(options: {
  origin?: OriginRef
  primaryRoot?: string
  sessionMode?: SessionMode
  mode?: Mode
  incarnation?: string
  authority?: 'available' | 'unavailable'
} = {}) {
  const origin = options.origin ?? featureOrigin()
  const primaryRoot = options.primaryRoot ?? '/workspace/primary'
  return featureScope({
    origin,
    primaryRoot,
    sessionMode: options.sessionMode ?? 'workspace-write',
    mode: options.mode ?? 'native',
    ...(options.incarnation === undefined ? {} : { incarnation: options.incarnation }),
    ...(options.authority === undefined ? {} : { authority: options.authority }),
    key: featureKey(primaryRoot),
  })
}

type HarnessOptions = {
  enabled?: unknown
  missingSettings?: boolean
  throwingSettings?: boolean
  omitInventory?: boolean
  omitRegistry?: boolean
  omitGate?: boolean
  omitSidecar?: boolean
  candidates?: readonly WorktreeCandidate[]
  discoverErrorCode?: string
  primaryRoot?: string
  sessionMode?: SessionMode
  mode?: Mode
  missingPaths?: Record<string, MissingOutcome>
  rechecks?: Record<string, RecheckOutcome>
  members?: readonly WorktreeRegistryMember[]
  addNewReturnsAddedAt?: boolean
  addNewDelayMs?: number
  addNewStatuses?: Record<string, AddStatus>
  sidecarStore?: WorktreeSidecarStore
  waitTimeoutMs?: number
}

type Harness = Readonly<{
  feature: WorktreeFeature
  gate: TestFeatureGate
  primaryRoot: string
  clock: { value: number }
  scheduler: FakeScheduler
  settings: {
    setEnabled(value: unknown): void
    emit(): void
    subscribers(): number
    unsubscribed(): number
  }
  calls: {
    discover: Array<{ primaryRoot: string }>
    recheck: Array<{ primaryRoot: string; candidateId: string }>
    confirmMissing: Array<{ path: string; expected: WorktreeCleanupIdentity }>
    list: number
    addNew: Array<{ path: string; access: Access; proof: string }>
    removeTracked: Array<{ memberId: Id; expected: WorktreeRemoveExpected }>
    sidecarReads: number
    sidecarWrites: number
    settingsReads: number
  }
  registryState: { members: WorktreeRegistryMember[]; maxConcurrentAdds: number }
  readSidecar(primaryKey?: string): Promise<WorktreeSidecarState>
}>

function createHarness(options: HarnessOptions = {}): Harness {
  const primaryRoot = options.primaryRoot ?? '/workspace/primary'
  const origin = featureOrigin()
  const scope = makeScope({ origin, primaryRoot, sessionMode: options.sessionMode, mode: options.mode })
  const gate = createTestFeatureGate(scope)
  const calls: Harness['calls'] = {
    discover: [],
    recheck: [],
    confirmMissing: [],
    list: 0,
    addNew: [],
    removeTracked: [],
    sidecarReads: 0,
    sidecarWrites: 0,
    settingsReads: 0,
  }
  const memory = options.sidecarStore ?? undefined
  const backing = createMemoryWorktreeSidecarStore()

  const registryState: { members: WorktreeRegistryMember[]; maxConcurrentAdds: number } = {
    members: [...(options.members ?? [])],
    maxConcurrentAdds: 0,
  }
  let activeAdds = 0
  let memberSequence = registryState.members.length

  const inventory: WorktreeInventoryPort = {
    discover(_primaryRoot, _budget) {
      calls.discover.push({ primaryRoot: _primaryRoot })
      if (options.discoverErrorCode !== undefined) {
        return fail(options.discoverErrorCode, 'the inventory could not prove this workspace')
      }
      return ok([...(options.candidates ?? [])])
    },
    recheck(_primaryRoot, candidate, _budget) {
      calls.recheck.push({ primaryRoot: _primaryRoot, candidateId: candidate.id })
      const outcome = options.rechecks?.[candidate.id] ?? 'same'
      return ok(outcome)
    },
    confirmMissing(path, expectedIdentity, _budget) {
      calls.confirmMissing.push({ path, expected: expectedIdentity })
      const outcome = options.missingPaths?.[path] ?? false
      if (outcome === 'error') return fail('worktree/inaccessible', 'the path cannot be inspected')
      return ok(outcome)
    },
  }

  const registry: WorktreeRegistryPort = {
    async list() {
      calls.list += 1
      return ok([...registryState.members])
    },
    async addNew(_origin, candidate, _budget) {
      calls.addNew.push({ path: candidate.path, access: candidate.access, proof: candidate.proof })
      activeAdds += 1
      registryState.maxConcurrentAdds = Math.max(registryState.maxConcurrentAdds, activeAdds)
      try {
        if (options.addNewDelayMs !== undefined) {
          await new Promise<void>(resolve => setTimeout(resolve, options.addNewDelayMs))
        }
        const forced = options.addNewStatuses?.[candidate.path]
        if (forced !== undefined) return ok({ status: forced, reason: `forced ${forced}` })
        memberSequence += 1
        const memberId = `member-${memberSequence}` as Id
        const addedAt = `added-${memberSequence}`
        registryState.members.push({
          id: memberId,
          path: candidate.path,
          access: candidate.access,
          addedAt,
        })
        return ok({
          status: 'added' as const,
          memberId,
          ...(options.addNewReturnsAddedAt === false ? {} : { rootAddedAt: addedAt }),
        })
      } finally {
        activeAdds -= 1
      }
    },
    removeTracked(_origin, memberId, expected, _budget) {
      calls.removeTracked.push({ memberId, expected })
      const index = registryState.members.findIndex(member => member.id === memberId)
      const member = index >= 0 ? registryState.members[index] : undefined
      if (member === undefined
        || member.path !== expected.path
        || member.addedAt !== expected.rootAddedAt) {
        return ok({ status: 'not-eligible' as const, reason: 'registry identity changed' })
      }
      registryState.members.splice(index, 1)
      return ok({ status: 'removed' as const })
    },
  }

  const wrappedSidecar: WorktreeSidecarStore = {
    read(primaryKey) {
      calls.sidecarReads += 1
      return memory === undefined ? backing.read(primaryKey) : memory.read(primaryKey)
    },
    write(primaryKey, state) {
      calls.sidecarWrites += 1
      return memory === undefined ? backing.write(primaryKey, state) : memory.write(primaryKey, state)
    },
  }

  let settingsValue: unknown = 'enabled' in options ? options.enabled : true
  const listeners = new Set<() => void>()
  let unsubscribed = 0
  const settingsSource = {
    enabled() {
      calls.settingsReads += 1
      if (options.throwingSettings === true) throw new Error('settings service unavailable')
      return settingsValue
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        unsubscribed += 1
      }
    },
  }

  const clockControl = { value: 1_000_000 }
  const scheduler = createFakeScheduler()
  const idOffsets = { nextId: 0 }
  const feature = createWorktreesFeature({
    ...(options.omitGate === true ? {} : { gate }),
    ...(options.omitInventory === true ? {} : { inventory }),
    ...(options.omitRegistry === true ? {} : { registry }),
    ...(options.omitSidecar === true ? {} : { sidecar: wrappedSidecar }),
    ...(options.missingSettings === true ? {} : { settings: settingsSource }),
    clock: { nowMs: () => clockControl.value },
    scheduler: scheduler.scheduler,
    newId: () => `prompt-${++idOffsets.nextId}`,
    ...(options.waitTimeoutMs === undefined ? {} : { waitTimeoutMs: options.waitTimeoutMs }),
  })

  return {
    feature,
    gate,
    primaryRoot,
    clock: clockControl,
    scheduler,
    settings: {
      setEnabled(value: unknown) {
        settingsValue = value
      },
      emit() {
        for (const listener of [...listeners]) listener()
      },
      subscribers() {
        return listeners.size
      },
      unsubscribed() {
        return unsubscribed
      },
    },
    calls,
    registryState,
    async readSidecar(primaryKey = primaryRoot) {
      const store = memory ?? backing
      const result = await store.read(primaryKey)
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    },
  }
}

function activationInput(
  harness: Harness,
  overrides: Partial<WorktreeActivationInput> = {},
): WorktreeActivationInput {
  const scope = harness.gate.state.scope
  const origin = overrides.origin ?? scope.origin
  return {
    origin,
    sessionId: overrides.sessionId ?? origin.session,
    sessionEpoch: overrides.sessionEpoch ?? origin.epoch,
    effectiveCwd: overrides.effectiveCwd ?? scope.effectiveCwd,
    mode: overrides.mode ?? scope.mode,
    sessionMode: overrides.sessionMode ?? scope.sessionMode,
    budget: overrides.budget ?? featureBudget(),
    ...(overrides.fresh === undefined ? {} : { fresh: overrides.fresh }),
  }
}

function contextInput(
  harness: Harness,
  overrides: Partial<WorktreeContextInput> = {},
): WorktreeContextInput {
  const scope = harness.gate.state.scope
  const origin = overrides.origin ?? scope.origin
  return {
    origin,
    sessionId: overrides.sessionId ?? origin.session,
    ...(overrides.sessionEpoch === undefined ? {} : { sessionEpoch: overrides.sessionEpoch }),
    ...(overrides.effectiveCwd === undefined ? {} : { effectiveCwd: overrides.effectiveCwd }),
    ...(overrides.mode === undefined ? {} : { mode: overrides.mode }),
    ...(overrides.sessionMode === undefined ? {} : { sessionMode: overrides.sessionMode }),
    ...(overrides.budget === undefined ? {} : { budget: overrides.budget }),
  }
}

function waitInput(harness: Harness, overrides: Partial<WorktreeWaitInput> = {}): WorktreeWaitInput {
  return { ...contextInput(harness), ...overrides }
}

function promptInput(harness: Harness, overrides: Partial<WorktreePromptInput> = {}): WorktreePromptInput {
  return { ...contextInput(harness), ...overrides }
}

function openInput(
  harness: Harness,
  overrides: Partial<WorktreeOpenConfirmationInput> = {},
): WorktreeOpenConfirmationInput {
  return { ...contextInput(harness), ...overrides }
}

function resolveInput(harness: Harness, overrides: Partial<WorktreeResolveInput>): WorktreeResolveInput {
  return {
    ...contextInput(harness),
    promptIds: overrides.promptIds ?? [],
    action: overrides.action ?? 'add',
    ...overrides,
  }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('S6-5C Worktree contract', () => {
  it('defaults off: missing settings, false and non-true values cause zero discovery, prompts, watchers or sidecar writes', async () => {
    for (const options of [{ missingSettings: true }, { enabled: false }, { enabled: 'true' }, { enabled: 1 }, { enabled: null }] as const) {
      const harness = createHarness(options)
      const activated = await harness.feature.activate(activationInput(harness, { fresh: true }))
      expect(denialCode(activated)).toBe(WORKTREE_ERROR_CODES.notEnabled)
      const listed = await harness.feature.list(contextInput(harness))
      expect(denialCode(listed)).toBe(WORKTREE_ERROR_CODES.notEnabled)
      const waited = await harness.feature.waitForPrompt(waitInput(harness))
      expect(denialCode(waited)).toBe(WORKTREE_ERROR_CODES.notEnabled)
      expect(harness.calls.discover).toHaveLength(0)
      expect(harness.calls.list).toBe(0)
      expect(harness.calls.addNew).toHaveLength(0)
      expect(harness.calls.removeTracked).toHaveLength(0)
      expect(harness.calls.sidecarReads).toBe(0)
      expect(harness.calls.sidecarWrites).toBe(0)
      expect(harness.scheduler.pending()).toBe(0)
    }
  })

  it('enables only on literal boolean true and treats a throwing settings provider as disabled', async () => {
    const literal = createHarness({ enabled: true, candidates: [makeCandidate('b1', 'B')] })
    const view = must(await literal.feature.activate(activationInput(literal, { fresh: true })))
    expect(view.enabled).toBe(true)
    expect(view.prompts).toHaveLength(1)

    const throwing = createHarness({ throwingSettings: true })
    expect(denialCode(await throwing.feature.activate(activationInput(throwing, { fresh: true }))))
      .toBe(WORKTREE_ERROR_CODES.notEnabled)
    expect(throwing.calls.discover).toHaveLength(0)
  })

  it('fails closed when the gate or registry/inventory provider is missing, with fixed unavailable codes and no work', async () => {
    const missingInventory = createHarness({ omitInventory: true, candidates: [makeCandidate('b1', 'B')] })
    expect(denialCode(await missingInventory.feature.activate(activationInput(missingInventory, { fresh: true }))))
      .toBe(WORKTREE_ERROR_CODES.unavailable)
    expect(missingInventory.calls.discover).toHaveLength(0)

    const missingRegistry = createHarness({ omitRegistry: true, candidates: [makeCandidate('b1', 'B')] })
    expect(denialCode(await missingRegistry.feature.activate(activationInput(missingRegistry, { fresh: true }))))
      .toBe(WORKTREE_ERROR_CODES.unavailable)
    expect(missingRegistry.calls.discover).toHaveLength(0)

    const missingGate = createHarness({ omitGate: true, candidates: [makeCandidate('b1', 'B')] })
    expect(denialCode(await missingGate.feature.activate(activationInput(missingGate, { fresh: true }))))
      .toBe(WORKTREE_ERROR_CODES.unavailable)
    expect(missingGate.calls.discover).toHaveLength(0)

    const missingSidecar = createHarness({ omitSidecar: true, candidates: [makeCandidate('b1', 'B')] })
    expect(denialCode(await missingSidecar.feature.activate(activationInput(missingSidecar, { fresh: true }))))
      .toBe(WORKTREE_ERROR_CODES.unavailable)
    expect(missingSidecar.calls.discover).toHaveLength(0)
  })

  it('performs one passive read-only check per activation: one-time prompt ids and no registry or sidecar writes', async () => {
    const harness = createHarness({ candidates: [makeCandidate('b1', 'B')] })
    const first = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    expect(harness.calls.discover).toHaveLength(1)
    expect(harness.calls.addNew).toHaveLength(0)
    expect(harness.calls.removeTracked).toHaveLength(0)
    expect(harness.calls.sidecarWrites).toBe(0)
    expect(first.status).toBe('active')
    expect(first.prompts.map(prompt => prompt.id)).toEqual(['prompt-1'])
    expect(first.seenViewRevision).toBe(first.viewRevision)

    const repeated = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    expect(harness.calls.discover).toHaveLength(1)
    expect(harness.calls.sidecarWrites).toBe(0)
    expect(repeated.prompts.map(prompt => prompt.id)).toEqual(['prompt-1'])
  })

  it('never fresh-discovers from list, notify, filtered prompt, settings sync, focus-style repeated activation or confirmation queries', async () => {
    const harness = createHarness({ candidates: [makeCandidate('b1', 'B')] })
    const activated = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    expect(harness.calls.discover).toHaveLength(1)
    expect(harness.calls.addNew).toHaveLength(0)
    expect(harness.calls.sidecarWrites).toBe(0)

    const listed = must(await harness.feature.list(contextInput(harness)))
    const notified = must(await harness.feature.notify(contextInput(harness)))
    const queried = must(await harness.feature.prompt(promptInput(harness)))
    const confirmed = must(await harness.feature.openConfirmation(openInput(harness)))
    expect(must(await harness.feature.prompt(promptInput(harness, { fresh: true }))).prompts.map(item => item.id))
      .toEqual(activated.prompts.map(item => item.id))
    expect(must(await harness.feature.activate(activationInput(harness, { fresh: true }))).prompts.map(item => item.id))
      .toEqual(activated.prompts.map(item => item.id))
    expect(harness.feature.syncSettings()).toBe(true)
    expect(harness.calls.discover).toHaveLength(1)
    expect(listed.prompts).toHaveLength(1)
    expect(notified.prompts).toHaveLength(1)
    expect(queried.prompts).toHaveLength(1)
    expect(confirmed.rows).toHaveLength(1)
    expect(harness.calls.addNew).toHaveLength(0)
    expect(harness.calls.sidecarWrites).toBe(0)
  })

  it('fresh false discovers once without prompts; a later explicit fresh true creates one-time ids without rediscovering', async () => {
    const harness = createHarness({ candidates: [makeCandidate('b1', 'B')] })
    const initial = must(await harness.feature.activate(activationInput(harness)))
    expect(initial.status).toBe('active')
    expect(initial.prompts).toEqual([])
    expect(harness.calls.discover).toHaveLength(1)

    const fresh = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    expect(harness.calls.discover).toHaveLength(1)
    expect(fresh.prompts.map(prompt => prompt.id)).toEqual(['prompt-1'])

    const again = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    expect(again.prompts.map(prompt => prompt.id)).toEqual(['prompt-1'])
    expect(harness.calls.discover).toHaveLength(1)
  })

  it('rechecks once for a new session epoch, gives new prompt ids and invalidates old ids and waiters', async () => {
    const harness = createHarness({ candidates: [makeCandidate('b1', 'B')] })
    const oldOrigin = featureOrigin({ session: 'session-old', epoch: 'epoch-old', hostRun: 'run-1' })
    harness.gate.setScope(makeScope({ origin: oldOrigin }))
    const oldView = must(await harness.feature.activate(activationInput(harness, { origin: oldOrigin, fresh: true })))
    const oldPromptId = oldView.prompts[0]!.id
    const pendingWait = harness.feature.waitForPrompt(waitInput(harness, {
      origin: oldOrigin,
      sessionId: oldOrigin.session,
      seenViewRevision: oldView.viewRevision,
      timeoutMs: 10_000,
    }))
    await flush()
    expect(harness.scheduler.pending()).toBe(1)

    const newOrigin = featureOrigin({ session: 'session-new', epoch: 'epoch-new', hostRun: 'run-1' })
    harness.gate.setScope(makeScope({ origin: newOrigin }))
    const newView = must(await harness.feature.activate(activationInput(harness, { origin: newOrigin, fresh: true })))
    expect(harness.calls.discover).toHaveLength(2)
    expect(newView.prompts[0]!.id).not.toBe(oldPromptId)
    const lost = must(await pendingWait)
    expect(lost.status).toBe('lost')
    expect(harness.scheduler.pending()).toBe(0)

    const oldConfirmation = await harness.feature.openConfirmation(openInput(harness, {
      origin: oldOrigin,
      sessionId: oldOrigin.session,
      promptIds: [oldPromptId],
    }))
    expect(denialCode(oldConfirmation)).toBe(WORKTREE_ERROR_CODES.sessionStale)
    const staleResolve = must(await harness.feature.resolve(resolveInput(harness, {
      origin: newOrigin,
      promptIds: [oldPromptId],
      action: 'add',
    })))
    expect(staleResolve.skipped).toEqual([{ id: oldPromptId, code: WORKTREE_ERROR_CODES.promptStale }])
    expect(harness.calls.addNew).toHaveLength(0)
  })

  it('applies session mode rules: read-only shows only B, danger-full-access shows no prompts', async () => {
    const candidates = [makeCandidate('main', 'A'), makeCandidate('wt', 'B')]
    const readOnly = createHarness({ candidates, sessionMode: 'read-only' })
    const roView = must(await readOnly.feature.activate(activationInput(readOnly, { fresh: true })))
    expect(roView.prompts.map(prompt => prompt.kind)).toEqual(['B'])
    expect(roView.prompts[0]!.effectiveAccess).toBe('read-only')
    expect(roView.prompts[0]!.access).toBe('inherit')

    const danger = createHarness({ candidates, sessionMode: 'danger-full-access' })
    const dangerView = must(await danger.feature.activate(activationInput(danger, { fresh: true })))
    expect(dangerView.prompts).toEqual([])
    expect(denialCode(await danger.feature.openConfirmation(openInput(danger))))
      .toBe(WORKTREE_ERROR_CODES.promptStale)
    expect(danger.calls.addNew).toHaveLength(0)
  })

  it('presents A and B in workspace-write with inherit defaults, mode-derived effectiveAccess and exact A ambiguity disclosure', async () => {
    const main = makeCandidate('main', 'A', {
      path: '/store',
      canonicalPath: '/store',
      ambiguousPath: true,
      ambiguousLabel: 'The displayed path is the parent Git store directory.',
    })
    const linked = makeCandidate('wt', 'B', { path: '/worktrees/wt', canonicalPath: '/worktrees/wt' })
    const harness = createHarness({ candidates: [main, linked], sessionMode: 'workspace-write' })
    const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    expect(view.prompts.map(prompt => prompt.kind)).toEqual(['A', 'B'])
    const aPrompt = view.prompts[0]!
    const bPrompt = view.prompts[1]!
    expect(aPrompt.access).toBe('inherit')
    expect(aPrompt.effectiveAccess).toBe('read-write')
    expect(aPrompt.ambiguousPath).toBe(true)
    expect(aPrompt.disclosures).toContain(WORKTREE_RISK_DISCLOSURES.mainCheckoutAmbiguous)
    expect(aPrompt.disclosures).toContain('The displayed path is the parent Git store directory.')
    expect(bPrompt.disclosures).toEqual([])
    expect(aPrompt.remaining).toBe(2)
    expect(bPrompt.remaining).toBe(2)

    const confirmation = must(await harness.feature.openConfirmation(openInput(harness)))
    expect(confirmation.rows).toHaveLength(2)
    const aRow = confirmation.rows.find(row => row.kind === 'A')!
    expect(aRow.accessOptions).toEqual(['inherit', 'read-only', 'read-write'])
    expect(aRow.access).toBe('inherit')
    expect(aRow.effectiveAccess).toBe('read-write')
    expect(aRow.ambiguousPath).toBe(true)
    expect(aRow.disclosures).toContain(WORKTREE_RISK_DISCLOSURES.mainCheckoutAmbiguous)
    expect(confirmation.disclosures).toContain(WORKTREE_RISK_DISCLOSURES.mainCheckoutAmbiguous)
    expect(harness.calls.discover).toHaveLength(1)
    expect(harness.calls.addNew).toHaveLength(0)
  })

  it('snooze writes a shared sidecar expiry from the host clock, invalidates ids and suppresses fresh prompts until expiry', async () => {
    const harness = createHarness({ candidates: [makeCandidate('b1', 'B')] })
    const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    const promptId = view.prompts[0]!.id
    const snoozed = must(await harness.feature.resolve(resolveInput(harness, {
      promptIds: [promptId],
      action: 'snooze',
      snooze: { mode: '7d' },
    })))
    expect(snoozed.resolved).toEqual([{ id: promptId, status: 'snoozed', path: '/repo/b1' }])
    expect(harness.calls.addNew).toHaveLength(0)
    const state = await harness.readSidecar()
    expect(state.snoozedUntil).toBe(harness.clock.value + 7 * 86_400_000)

    const expiredPrompt = must(await harness.feature.resolve(resolveInput(harness, {
      promptIds: [promptId],
      action: 'add',
    })))
    expect(expiredPrompt.skipped).toEqual([{ id: promptId, code: WORKTREE_ERROR_CODES.promptStale }])

    const newOrigin = featureOrigin({ session: 'session-2', epoch: 'epoch-2', hostRun: 'run-1' })
    harness.gate.setScope(makeScope({ origin: newOrigin }))
    const suppressed = must(await harness.feature.activate(activationInput(harness, { origin: newOrigin, fresh: true })))
    expect(suppressed.prompts).toEqual([])

    harness.clock.value += 7 * 86_400_000 + 1
    const nextOrigin = featureOrigin({ session: 'session-3', epoch: 'epoch-3', hostRun: 'run-1' })
    harness.gate.setScope(makeScope({ origin: nextOrigin }))
    const resumed = must(await harness.feature.activate(activationInput(harness, { origin: nextOrigin, fresh: true })))
    expect(resumed.prompts).toHaveLength(1)
    expect(resumed.prompts[0]!.id).not.toBe(promptId)
  })

  it('dismissal with dontRemind persists bounded ignored keys and invalidates closed prompt ids', async () => {
    const first = makeCandidate('b1', 'B')
    const second = makeCandidate('b2', 'B')
    const harness = createHarness({ candidates: [first, second] })
    const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    const [b1Prompt, b2Prompt] = view.prompts
    const dismissed = must(await harness.feature.resolve(resolveInput(harness, {
      promptIds: [b1Prompt!.id],
      action: 'dismiss',
      dontRemind: true,
    })))
    expect(dismissed.resolved).toEqual([{ id: b1Prompt!.id, status: 'dismissed', path: '/repo/b1' }])
    const state = await harness.readSidecar()
    expect(state.ignoredKeys).toEqual(['b1'])

    const oldId = must(await harness.feature.resolve(resolveInput(harness, {
      promptIds: [b1Prompt!.id],
      action: 'dismiss',
    })))
    expect(oldId.skipped).toEqual([{ id: b1Prompt!.id, code: WORKTREE_ERROR_CODES.promptStale }])

    const newOrigin = featureOrigin({ session: 'session-2', epoch: 'epoch-2', hostRun: 'run-1' })
    harness.gate.setScope(makeScope({ origin: newOrigin }))
    const nextView = must(await harness.feature.activate(activationInput(harness, { origin: newOrigin, fresh: true })))
    expect(nextView.prompts.map(prompt => prompt.candidateId)).toEqual(['b2'])
    expect(nextView.prompts[0]!.id).not.toBe(b2Prompt!.id)
  })

  it('resolve add only after explicit confirmation, rechecks, serializes via the queue and records the tracked mapping', async () => {
    const candidate = makeCandidate('b1', 'B', { path: '/worktrees/b1' })
    const harness = createHarness({ candidates: [candidate], addNewReturnsAddedAt: false })
    const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    expect(harness.calls.addNew).toHaveLength(0)
    expect(harness.calls.recheck).toHaveLength(0)
    const promptId = view.prompts[0]!.id
    const result = must(await harness.feature.resolve(resolveInput(harness, {
      promptIds: [promptId],
      action: 'add',
      accesses: [{ id: promptId, access: 'read-only' }],
    })))
    expect(result.resolved).toHaveLength(1)
    expect(result.resolved[0]).toMatchObject({
      id: promptId,
      status: 'added',
      kind: 'B',
      access: 'read-only',
    })
    expect(result.skipped).toEqual([])
    expect(harness.calls.recheck).toHaveLength(1)
    expect(harness.calls.addNew).toEqual([{ path: '/worktrees/b1', access: 'read-only', proof: candidate.proof }])
    expect(harness.calls.list).toBeGreaterThanOrEqual(1)
    const state = await harness.readSidecar()
    expect(state.tracked).toHaveLength(1)
    const mapping = state.tracked[0]!
    expect(mapping.memberId).toBe(result.resolved[0]!.memberId)
    expect(mapping.path).toBe('/worktrees/b1')
    expect(mapping.rootAddedAt).toBe(harness.registryState.members[0]!.addedAt)
    expect(mapping.proof).toBe(candidate.proof)
    expect(mapping.kind).toBe('B')
    expect(mapping.access).toBe('read-only')
    expect(mapping.decidedAt).toBe(harness.clock.value)

    const duplicate = must(await harness.feature.resolve(resolveInput(harness, {
      promptIds: [promptId],
      action: 'add',
    })))
    expect(duplicate.skipped).toEqual([{ id: promptId, code: WORKTREE_ERROR_CODES.promptStale }])
    expect(harness.calls.addNew).toHaveLength(1)
  })

  it('skips stale and missing items with fixed codes while remaining confirmations continue', async () => {
    const staleCandidate = makeCandidate('stale', 'B', { path: '/worktrees/stale' })
    const missingCandidate = makeCandidate('missing', 'B', { path: '/worktrees/missing' })
    const sameCandidate = makeCandidate('same', 'B', { path: '/worktrees/same' })
    const harness = createHarness({
      candidates: [staleCandidate, missingCandidate, sameCandidate],
      rechecks: { stale: 'stale', missing: 'missing', same: 'same' },
    })
    const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    expect(view.prompts).toHaveLength(3)
    const byCandidate = new Map(view.prompts.map(prompt => [prompt.candidateId, prompt.id]))
    const result = must(await harness.feature.resolve(resolveInput(harness, {
      promptIds: [byCandidate.get('stale')!, byCandidate.get('missing')!, byCandidate.get('same')!],
      action: 'add',
      access: 'read-write',
    })))
    expect(result.skipped).toEqual([
      { id: byCandidate.get('stale')!, code: WORKTREE_ERROR_CODES.promptStale },
      { id: byCandidate.get('missing')!, code: WORKTREE_ERROR_CODES.notEligible },
    ])
    expect(result.resolved).toHaveLength(1)
    expect(result.resolved[0]).toMatchObject({ status: 'added', kind: 'B', access: 'read-write' })
    expect(harness.calls.addNew.map(call => call.path)).toEqual(['/worktrees/same'])
    const state = await harness.readSidecar()
    expect(state.tracked.map(record => record.path)).toEqual(['/worktrees/same'])
  })

  it('serializes concurrent resolves for one primary through the feature promise queue', async () => {
    const harness = createHarness({
      candidates: [makeCandidate('b1', 'B', { path: '/worktrees/b1' }), makeCandidate('b2', 'B', { path: '/worktrees/b2' })],
      addNewDelayMs: 15,
    })
    const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    const firstId = view.prompts[0]!.id
    const secondId = view.prompts[1]!.id
    const [first, second] = await Promise.all([
      harness.feature.resolve(resolveInput(harness, { promptIds: [firstId], action: 'add' })),
      harness.feature.resolve(resolveInput(harness, { promptIds: [secondId], action: 'add' })),
    ])
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(harness.registryState.maxConcurrentAdds).toBe(1)
    expect(harness.calls.addNew).toHaveLength(2)
    const state = await harness.readSidecar()
    expect(state.tracked).toHaveLength(2)
  })

  it('cleanup plan lists only B tracked records, requires identity match and confirmed missing, and always discloses path reuse risk', async () => {
    const bEligible = { id: 'member-b1', path: '/worktrees/b1', access: 'inherit', addedAt: 'added-b1' } as const
    const bExisting = { id: 'member-b2', path: '/worktrees/b2', access: 'inherit', addedAt: 'added-b2' } as const
    const bMismatch = { id: 'member-b3', path: '/worktrees/b3', access: 'inherit', addedAt: 'added-new' } as const
    const aTracked = { id: 'member-a', path: '/repo/main', access: 'inherit', addedAt: 'added-a' } as const
    const manual = { id: 'member-manual', path: '/manual', access: 'inherit', addedAt: 'added-manual' } as const
    const seed = createMemoryWorktreeSidecarStore()
    const trackedBase = (memberId: Id, path: string, rootAddedAt: string) => ({
      memberId,
      path,
      rootAddedAt,
      proof: validProof(),
      kind: 'B' as const,
      access: 'inherit' as const,
      decidedAt: 100,
    })
    const writeSeeded = seed.write('/workspace/primary', {
      tracked: [
        trackedBase('member-b1' as Id, '/worktrees/b1', 'added-b1'),
        trackedBase('member-b2' as Id, '/worktrees/b2', 'added-b2'),
        trackedBase('member-b3' as Id, '/worktrees/b3', 'added-old'),
        { ...trackedBase('member-a' as Id, '/repo/main', 'added-a'), kind: 'A' },
      ],
    })
    expect(writeSeeded.ok).toBe(true)
    const harness = createHarness({
      sidecarStore: seed,
      members: [bEligible, bExisting, bMismatch, aTracked, manual],
      missingPaths: { '/worktrees/b1': true, '/worktrees/b2': false, '/worktrees/b3': true },
    })
    const plan = must(await harness.feature.cleanupPlan(contextInput(harness)))
    expect(plan.disclosure).toBe(WORKTREE_RISK_DISCLOSURES.pathReuse)
    expect(plan.disclosures).toEqual([WORKTREE_RISK_DISCLOSURES.pathReuse])
    expect(plan.entries.map(entry => entry.memberId)).toEqual(['member-b1', 'member-b2', 'member-b3'])
    expect(plan.entries.map(entry => entry.eligible)).toEqual([true, false, false])
    expect(plan.eligibleRootIds).toEqual(['member-b1'])
    expect(plan.entries[1]!.reason).toBe(WORKTREE_ERROR_CODES.notEligible)
    expect(plan.entries[2]!.reason).toBe(WORKTREE_ERROR_CODES.notEligible)
    expect(harness.calls.confirmMissing.map(call => call.path)).toEqual(['/worktrees/b1', '/worktrees/b2'])
    expect(harness.calls.removeTracked).toHaveLength(0)
  })

  it('cleanup removes only an eligible tracked B root once, skips A/manual/unknown as not-eligible, and is idempotent', async () => {
    const memberB = { id: 'member-b' as Id, path: '/worktrees/b', access: 'inherit' as const, addedAt: 'added-b' }
    const memberA = { id: 'member-a' as Id, path: '/repo/main', access: 'inherit' as const, addedAt: 'added-a' }
    const memberManual = { id: 'member-manual' as Id, path: '/manual', access: 'inherit' as const, addedAt: 'added-manual' }
    const seed = createMemoryWorktreeSidecarStore()
    const recordB = {
      memberId: memberB.id,
      path: memberB.path,
      rootAddedAt: memberB.addedAt,
      proof: validProof(),
      kind: 'B' as const,
      access: 'inherit' as const,
      decidedAt: 10,
    }
    const recordA = {
      memberId: memberA.id,
      path: memberA.path,
      rootAddedAt: memberA.addedAt,
      proof: validProof(),
      kind: 'A' as const,
      access: 'inherit' as const,
      decidedAt: 11,
    }
    expect(seed.write('/workspace/primary', { tracked: [recordB, recordA] }).ok).toBe(true)
    const harness = createHarness({
      sidecarStore: seed,
      members: [memberB, memberA, memberManual],
      missingPaths: { '/worktrees/b': true, '/repo/main': true },
    })
    const result = must(await harness.feature.cleanup({
      ...contextInput(harness),
      rootIds: ['member-b', 'member-a', 'member-manual', 'member-unknown'],
    }))
    expect(result.removed).toEqual(['member-b'])
    expect(result.skipped).toEqual([
      { rootId: 'member-a', code: WORKTREE_ERROR_CODES.notEligible },
      { rootId: 'member-manual', code: WORKTREE_ERROR_CODES.notEligible },
      { rootId: 'member-unknown', code: WORKTREE_ERROR_CODES.notEligible },
    ])
    expect(result.disclosure).toBe(WORKTREE_RISK_DISCLOSURES.pathReuse)
    expect(harness.calls.removeTracked).toHaveLength(1)
    expect(harness.calls.removeTracked[0]).toEqual({
      memberId: memberB.id,
      expected: {
        path: memberB.path,
        rootAddedAt: memberB.addedAt,
        proof: recordB.proof,
      },
    })
    expect(harness.calls.confirmMissing.map(call => call.path)).toEqual(['/worktrees/b'])
    expect(harness.registryState.members.map(member => member.id)).toEqual(['member-a', 'member-manual'])
    const state = await harness.readSidecar('/workspace/primary')
    expect(state.tracked.map(record => record.memberId)).toEqual(['member-a'])

    const second = must(await harness.feature.cleanup({
      ...contextInput(harness),
      rootIds: ['member-b'],
    }))
    expect(second.removed).toEqual([])
    expect(second.skipped).toEqual([{ rootId: 'member-b', code: WORKTREE_ERROR_CODES.notEligible }])
    expect(harness.calls.removeTracked).toHaveLength(1)
  })

  it('cleanup refuses inaccessible paths and identity mismatches with not-eligible and never calls removeTracked', async () => {
    const memberGood = { id: 'member-b' as Id, path: '/worktrees/b', access: 'inherit' as const, addedAt: 'added-b' }
    const seed = createMemoryWorktreeSidecarStore()
    const record = {
      memberId: memberGood.id,
      path: memberGood.path,
      rootAddedAt: memberGood.addedAt,
      proof: validProof(),
      kind: 'B' as const,
      access: 'inherit' as const,
      decidedAt: 10,
    }
    expect(seed.write('/workspace/primary', { tracked: [record] }).ok).toBe(true)
    const harness = createHarness({
      sidecarStore: seed,
      members: [{ ...memberGood, addedAt: 'different-added-at' }],
      missingPaths: { '/worktrees/b': 'error' },
    })
    const plan = must(await harness.feature.cleanupPlan(contextInput(harness)))
    expect(plan.eligibleRootIds).toEqual([])
    expect(plan.entries[0]!.eligible).toBe(false)
    expect(harness.calls.confirmMissing).toHaveLength(0)
    const result = must(await harness.feature.cleanup({
      ...contextInput(harness),
      rootIds: ['member-b'],
    }))
    expect(result.removed).toEqual([])
    expect(result.skipped).toEqual([{ rootId: 'member-b', code: WORKTREE_ERROR_CODES.notEligible }])
    expect(harness.calls.removeTracked).toHaveLength(0)
    expect(harness.calls.confirmMissing).toHaveLength(0)
  })

  it('waitForPrompt returns immediate prompt only when the revision differs, and timeout uses the injected scheduler', async () => {
    const harness = createHarness({ candidates: [makeCandidate('b1', 'B')] })
    const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    const immediate = await harness.feature.waitForPrompt(waitInput(harness))
    expect(immediate.ok).toBe(true)
    const resolved = must(immediate)
    expect(resolved.status).toBe('prompt')
    if (resolved.status === 'prompt') {
      expect(resolved.prompts.map(prompt => prompt.id)).toEqual(view.prompts.map(prompt => prompt.id))
      expect(resolved).not.toHaveProperty('retry')
    }

    const pending = harness.feature.waitForPrompt(waitInput(harness, {
      seenViewRevision: view.viewRevision,
      timeoutMs: 25,
    }))
    await flush()
    expect(harness.scheduler.pending()).toBe(1)
    expect(harness.scheduler.runNext()).toBe(true)
    const timedOut = must(await pending)
    expect(timedOut.status).toBe('timeout')
    expect(timedOut).not.toHaveProperty('retryAfterMs')
    expect(harness.scheduler.pending()).toBe(0)

    const noActivationHarness = createHarness({ candidates: [makeCandidate('b1', 'B')] })
    const unactivated = must(await noActivationHarness.feature.waitForPrompt(waitInput(noActivationHarness)))
    expect(unactivated.status).toBe('unactivated')
  })

  it('loses pending waiters instead of delivering prompts when admission is revoked or the admitted scope changes', async () => {
    const revoked = createHarness({ candidates: [makeCandidate('b1', 'B')] })
    const revokedView = must(await revoked.feature.activate(activationInput(revoked, { fresh: true })))
    const revokedWaiter = revoked.feature.waitForPrompt(waitInput(revoked, {
      seenViewRevision: revokedView.viewRevision,
      timeoutMs: 10_000,
    }))
    await flush()
    expect(revoked.scheduler.pending()).toBe(1)
    revoked.gate.state.revoke = true
    expect(revoked.scheduler.runNext()).toBe(true)
    const revokedLost = must(await revokedWaiter)
    expect(revokedLost.status).toBe('lost')
    expect(revoked.scheduler.pending()).toBe(0)

    for (const changedScope of [
      makeScope({ incarnation: 'incarnation-2' }),
      makeScope({ mode: 'enhanced' }),
      makeScope({ sessionMode: 'read-only' }),
      makeScope({ authority: 'unavailable' }),
    ]) {
      const harness = createHarness({ candidates: [makeCandidate('b1', 'B')] })
      const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
      const waiter = harness.feature.waitForPrompt(waitInput(harness, {
        seenViewRevision: view.viewRevision,
        timeoutMs: 10_000,
      }))
      await flush()
      expect(harness.scheduler.pending()).toBe(1)
      harness.gate.setScope(changedScope)
      expect(harness.scheduler.runNext()).toBe(true)
      const lost = must(await waiter)
      expect(lost.status).toBe('lost')
      expect(harness.scheduler.pending()).toBe(0)
    }
  })

  it('disabling stops prompts and cleanup, wakes waiters lost, invalidates old ids, preserves sidecar/registry, and re-enabling re-probes with new ids', async () => {
    const harness = createHarness({
      candidates: [makeCandidate('b1', 'B')],
      members: [{ id: 'member-old' as Id, path: '/old', access: 'inherit', addedAt: 'old-added' }],
    })
    const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    expect(view.prompts).toHaveLength(1)
    const oldPromptId = view.prompts[0]!.id
    const waiter = harness.feature.waitForPrompt(waitInput(harness, {
      seenViewRevision: view.viewRevision,
      timeoutMs: 10_000,
    }))
    await flush()
    expect(harness.scheduler.pending()).toBe(1)
    const seededState = await harness.readSidecar()
    expect(seededState.tracked).toEqual([])

    harness.settings.setEnabled(false)
    expect(harness.feature.syncSettings()).toBe(false)
    const lost = must(await waiter)
    expect(lost.status).toBe('lost')
    expect(harness.scheduler.pending()).toBe(0)
    expect(denialCode(await harness.feature.resolve(resolveInput(harness, {
      promptIds: [oldPromptId],
      action: 'add',
    })))).toBe(WORKTREE_ERROR_CODES.notEnabled)
    expect(denialCode(await harness.feature.cleanup({
      ...contextInput(harness),
      rootIds: ['member-old'],
    }))).toBe(WORKTREE_ERROR_CODES.notEnabled)
    expect(harness.calls.sidecarWrites).toBe(0)
    expect(harness.registryState.members).toHaveLength(1)

    harness.settings.setEnabled(true)
    expect(harness.feature.syncSettings()).toBe(true)
    const reenabled = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    expect(harness.calls.discover).toHaveLength(2)
    expect(reenabled.prompts).toHaveLength(1)
    expect(reenabled.prompts[0]!.id).not.toBe(oldPromptId)
    expect(harness.registryState.members.map(member => member.id)).toEqual(['member-old'])
  })

  describe.each(['add', 'snooze'] as const)('%s admission', action => {
    it.each(['disabled', 'aborted', 'reopened'] as const)('refuses %s during async admission', async scenario => {
      const harness = createHarness({ candidates: [makeCandidate('b1', 'B')] })
      const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
      const promptId = view.prompts[0]!.id
      const controller = new AbortController()
      const operation = action === 'add' ? 'worktree.resolve.add' : 'worktree.resolve.sidecar'
      harness.gate.state.onAdmit = request => {
        if (request.operation === operation) queueMicrotask(() => {
          if (scenario === 'aborted') controller.abort()
          else {
            harness.settings.setEnabled(false)
            if (scenario === 'reopened') {
              harness.settings.emit()
              harness.settings.setEnabled(true)
              harness.settings.emit()
            }
          }
        })
        return ok(true as const)
      }
      const result = await harness.feature.resolve(resolveInput(harness, {
        promptIds: [promptId],
        action,
        ...(action === 'snooze' ? { snooze: { mode: '7d' as const } } : {}),
        budget: { signal: controller.signal, deadlineMonoMs: performance.now() + 5_000 },
      }))
      expect(denialCode(result)).toBe(
        scenario === 'aborted' ? WORKTREE_ERROR_CODES.cancelled : WORKTREE_ERROR_CODES.notEnabled)
      expect(harness.calls.addNew).toHaveLength(0)
      expect(harness.calls.sidecarWrites).toBe(0)
    })
  })

  it('dispose is idempotent, clears waiters and timers, drops the settings subscription and never mutates the sidecar', async () => {
    const harness = createHarness({ candidates: [makeCandidate('b1', 'B')] })
    const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    const waiter = harness.feature.waitForPrompt(waitInput(harness, {
      seenViewRevision: view.viewRevision,
      timeoutMs: 10_000,
    }))
    await flush()
    expect(harness.scheduler.pending()).toBe(1)
    expect(harness.settings.subscribers()).toBe(1)
    expect(harness.calls.sidecarWrites).toBe(0)
    await harness.feature.dispose()
    await harness.feature.dispose()
    const lost = must(await waiter)
    expect(lost.status).toBe('lost')
    expect(harness.scheduler.pending()).toBe(0)
    expect(harness.settings.unsubscribed()).toBe(1)
    expect(denialCode(await harness.feature.list(contextInput(harness)))).toBe(WORKTREE_ERROR_CODES.notEnabled)
    expect(harness.calls.sidecarWrites).toBe(0)
  })

  it('strict request parser accepts endpoint fields only and rejects paths, grants, authorization, extra fields and invalid action combinations', () => {
    const sessionId = 'session-1'
    const list = parseWorktreeRequest('worktreeList', { sessionId })
    expect(list.ok && list.value.endpoint).toBe('worktreeList')
    const prompt = parseWorktreeRequest('worktreePrompt', { sessionId, fresh: true })
    expect(prompt.ok && prompt.value.endpoint === 'worktreePrompt' && prompt.value.fresh).toBe(true)
    const wait = parseWorktreeRequest('worktreePromptWait', { sessionId, seenViewRevision: 'rev-1' })
    expect(wait.ok).toBe(true)
    const resolve = parseWorktreeRequest('worktreePromptResolve', {
      sessionId,
      promptIds: ['p1'],
      action: 'add',
      accesses: [{ id: 'p1', access: 'read-only' }],
      seenViewRevision: 'rev-1',
    })
    expect(resolve.ok).toBe(true)
    const cleanup = parseWorktreeRequest('worktreeCleanup', { sessionId, rootIds: ['r1'] })
    expect(cleanup.ok).toBe(true)

    const forbiddenFields: readonly Record<string, unknown>[] = [
      { path: '/tmp/evil' },
      { parentRoot: '/tmp' },
      { store: '/tmp/store' },
      { grant: 'read-write' },
      { authorization: 'full' },
      { refresh: true },
    ]
    for (const forbidden of forbiddenFields) {
      expect(denialCode(parseWorktreeRequest('worktreeList', { sessionId, ...forbidden })))
        .toBe(WORKTREE_ERROR_CODES.badRequest)
      expect(denialCode(parseWorktreeRequest('worktreePrompt', { sessionId, ...forbidden })))
        .toBe(WORKTREE_ERROR_CODES.badRequest)
    }
    expect(denialCode(parseWorktreeRequest('unknownEndpoint', { sessionId }))).toBe(WORKTREE_ERROR_CODES.badRequest)
    expect(denialCode(parseWorktreeRequest('worktreePromptResolve', {
      sessionId,
      promptIds: ['p1'],
      action: 'add',
      path: '/tmp/evil',
    }))).toBe(WORKTREE_ERROR_CODES.badRequest)
    expect(denialCode(parseWorktreeRequest('worktreePromptResolve', {
      sessionId,
      promptIds: ['p1'],
      action: 'add',
      snooze: { mode: '7d' },
    }))).toBe(WORKTREE_ERROR_CODES.badRequest)
    expect(denialCode(parseWorktreeRequest('worktreePromptResolve', {
      sessionId,
      promptIds: ['p1'],
      action: 'snooze',
    }))).toBe(WORKTREE_ERROR_CODES.badRequest)
    expect(denialCode(parseWorktreeRequest('worktreePromptResolve', {
      sessionId,
      promptIds: ['p1'],
      action: 'dismiss',
      dontRemind: 'yes',
    }))).toBe(WORKTREE_ERROR_CODES.badRequest)
    expect(denialCode(parseWorktreeRequest('worktreePromptResolve', {
      sessionId,
      promptIds: ['p1', 'p1'],
      action: 'add',
    }))).toBe(WORKTREE_ERROR_CODES.badRequest)
    expect(denialCode(parseWorktreeRequest('worktreePromptResolve', {
      sessionId,
      promptIds: ['p1'],
      action: 'add',
      accesses: [{ id: 'p2', access: 'read-only' }],
    }))).toBe(WORKTREE_ERROR_CODES.badRequest)
    expect(denialCode(parseWorktreeRequest('worktreeCleanup', { sessionId, rootIds: [] })))
      .toBe(WORKTREE_ERROR_CODES.badRequest)
    expect(denialCode(parseWorktreeRequest('worktreePrompt', { sessionId, fresh: 'yes' })))
      .toBe(WORKTREE_ERROR_CODES.badRequest)
  })

  it('strict response parser validates Wait discriminated branches with no retry fields and validates endpoint answer shapes', async () => {
    const prompt = (id: string) => ({
      id,
      candidateId: 'b1',
      kind: 'B',
      path: '/worktrees/b1',
      canonicalPath: '/worktrees/b1',
      primaryRoot: '/workspace/primary',
      access: 'inherit',
      effectiveAccess: 'read-write',
      proof: validProof(),
      remaining: 1,
      viewRevision: 'rev-1',
      ambiguousPath: false,
      disclosures: [],
    })
    const waitPrompt = parseWorktreeResponse('worktreePromptWait', {
      status: 'prompt',
      prompts: [prompt('p1')],
      viewRevision: 'rev-1',
    })
    expect(waitPrompt.ok).toBe(true)
    for (const status of ['unactivated', 'lost', 'timeout'] as const) {
      const parsed = parseWorktreeResponse('worktreePromptWait', { status, viewRevision: 'rev-1' })
      expect(parsed.ok && parsed.value.status === status).toBe(true)
      expect(denialCode(parseWorktreeResponse('worktreePromptWait', {
        status,
        viewRevision: 'rev-1',
        retryAfterMs: 100,
      }))).toBe(WORKTREE_ERROR_CODES.badRequest)
    }
    expect(denialCode(parseWorktreeResponse('worktreePromptWait', {
      status: 'prompts',
      prompts: [prompt('p1')],
      viewRevision: 'rev-1',
    }))).toBe(WORKTREE_ERROR_CODES.badRequest)
    expect(denialCode(parseWorktreeResponse('worktreePromptWait', {
      status: 'prompt',
      prompts: [],
      viewRevision: 'rev-1',
    }))).toBe(WORKTREE_ERROR_CODES.badRequest)
    expect(denialCode(parseWorktreeResponse('worktreePromptWait', {
      status: 'lost',
      viewRevision: 'rev-1',
      ambiguous: true,
    }))).toBe(WORKTREE_ERROR_CODES.badRequest)

    const harness = createHarness({
      candidates: [makeCandidate('b1', 'B', { path: '/worktrees/b1' })],
    })
    const view = must(await harness.feature.activate(activationInput(harness, { fresh: true })))
    expect(parseWorktreeResponse('worktreePrompt', view).ok).toBe(true)
    expect(parseWorktreeResponse('worktreeList', view).ok).toBe(true)
    const resolveAnswer = must(await harness.feature.resolve(resolveInput(harness, {
      promptIds: [view.prompts[0]!.id],
      action: 'add',
    })))
    expect(parseWorktreeResponse('worktreePromptResolve', resolveAnswer).ok).toBe(true)
    expect(denialCode(parseWorktreeResponse('worktreePromptResolve', { ...resolveAnswer, retry: true })))
      .toBe(WORKTREE_ERROR_CODES.badRequest)

    const cleanupAnswer = must(await harness.feature.cleanup({
      ...contextInput(harness),
      rootIds: ['missing-root'],
    }))
    expect(parseWorktreeResponse('worktreeCleanup', cleanupAnswer).ok).toBe(true)
    expect(denialCode(parseWorktreeResponse('worktreeCleanup', { ...cleanupAnswer, extra: 'nope' })))
      .toBe(WORKTREE_ERROR_CODES.badRequest)
  })

  it('exports the endpoint set, error codes, risk disclosures, alias validation and endpoint error mapping', () => {
    expect(WORKTREE_ENDPOINTS).toEqual([
      'worktreePrompt',
      'worktreePromptWait',
      'worktreePromptResolve',
      'worktreeCleanup',
      'worktreeList',
    ])
    expect(WORKTREE_ERROR_CODES.notEnabled).toBe('worktree/not-enabled')
    expect(WORKTREE_ERROR_CODES.unavailable).toBe('worktree/unavailable')
    expect(WORKTREE_ERROR_CODES.promptStale).toBe('worktree/prompt-stale')
    expect(WORKTREE_ERROR_CODES.notEligible).toBe('worktree/not-eligible')
    expect(WORKTREE_RISK_DISCLOSURES.pathReuse).toContain('inherit')
    expect(WORKTREE_RISK_DISCLOSURES.mainCheckoutAmbiguous).toContain('store')

    expect(validateWorktreeAliasId('feature-1', []).ok).toBe(true)
    expect(denialCode(validateWorktreeAliasId('feature-1', ['feature-1']))).toBe(WORKTREE_ERROR_CODES.aliasTaken)
    expect(denialCode(validateWorktreeAliasId('../escape', []))).toBe(WORKTREE_ERROR_CODES.invalidAlias)
    expect(denialCode(validateWorktreeAliasId('', []))).toBe(WORKTREE_ERROR_CODES.invalidAlias)

    expect(worktreeEndpointErrorCode({ code: 'worktree/not-eligible' })).toBe(WORKTREE_ERROR_CODES.notEligible)
    expect(worktreeEndpointErrorCode({ code: 'timeout' })).toBe(WORKTREE_ERROR_CODES.timeout)
    expect(worktreeEndpointErrorCode(new Error('boom'), WORKTREE_ERROR_CODES.unavailable)).toBe(WORKTREE_ERROR_CODES.unavailable)
  })
})
