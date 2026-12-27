/** Shared logic with in-memory ports. No Host, Git, Registry or filesystem operations. */
import { describe, expect, it, vi } from 'vitest'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { digestValue } from '../../packages/features/src/internal/contracts.ts'
import { createOpsCompatibilityFeature, OPS_ERROR_CODES } from '../../packages/features/src/ops.ts'
import {
  assertReviewContextCurrent,
  AUTO_REVIEW_ERROR_CODES,
  buildReviewContext,
  type ReviewContextBuildInput,
} from '../../packages/features/src/review.ts'
import {
  createMemoryWorktreeSidecarStore,
  createWorktreesFeature,
  WORKTREE_ERROR_CODES,
  type WorktreeCandidate,
  type WorktreeInventoryPort,
  type WorktreeRegistryMember,
} from '../../packages/features/src/worktrees.ts'
import { asId, createTestFeatureGate, denialCode, featureBudget, featureScope, must } from '../support/feature-fixtures.ts'

function candidate(id: string): WorktreeCandidate {
  const path = '/workspace/' + id
  return {
    id, kind: 'B', path, canonicalPath: path, common: '/workspace/common/.git',
    access: 'inherit', ambiguousPath: false, proof: digestValue(id) as WorktreeCandidate['proof'],
  }
}

async function worktrees(inventory: Partial<WorktreeInventoryPort>, ids: string[] = []) {
  const members = new Map<string, WorktreeRegistryMember>()
  const tracked = ids.map(id => {
    const { path, access, proof } = candidate(id)
    const memberId = asId(id)
    const rootAddedAt = 'original-' + id
    members.set(id, { id: memberId, path, access, addedAt: rootAddedAt })
    return { kind: 'B' as const, memberId, path, access, rootAddedAt, proof, decidedAt: 1 }
  })
  const scope = featureScope({ platform: 'linux', roots: [...members.values()] })
  const memory = createMemoryWorktreeSidecarStore()
  must(await memory.write(scope.primaryRoot, { tracked }))
  const write = vi.fn(memory.write)
  const addNew = vi.fn(() => ok({ status: 'not-eligible' as const }))
  const removals: string[] = []
  let enabled = true
  const feature = createWorktreesFeature({
    gate: createTestFeatureGate(scope),
    sidecar: { read: memory.read, write },
    settings: { enabled: () => enabled },
    inventory: {
      discover: () => ok([]),
      recheck: () => ok('same' as const),
      confirmMissing: () => ok(true),
      ...inventory,
    },
    registry: {
      list: () => ok([...members.values()]),
      addNew,
      removeTracked(_origin, id, expected) {
        removals.push(id)
        const member = members.get(id)
        if (member?.path !== expected.path || member.addedAt !== expected.rootAddedAt
          || candidate(id).proof !== expected.proof) return ok({ status: 'not-eligible' as const })
        members.delete(id)
        return ok({ status: 'removed' as const })
      },
    },
  })
  function setEnabled(value: boolean) {
    enabled = value
    feature.syncSettings()
  }
  const input = {
    origin: scope.origin, sessionId: scope.session, sessionEpoch: scope.sessionEpoch,
    effectiveCwd: scope.effectiveCwd, mode: scope.mode, sessionMode: scope.sessionMode, budget: featureBudget(),
  }
  return { feature, input, members, removals, setEnabled, addNew, write }
}

describe('Worktree settings changes during an operation', () => {
  it('keeps the new prompt when the prior discovery finishes last', async () => {
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let discoveries = 0
    const w = await worktrees({
      async discover() {
        if (++discoveries > 1) return ok([candidate('current')])
        started.resolve()
        await resume.promise
        return ok([candidate('old')])
      },
    })
    const input = { ...w.input, fresh: true }
    const pending = w.feature.activate(input)
    try {
      await started.promise
      w.setEnabled(false)
      w.setEnabled(true)
      const current = must(await w.feature.activate(input))
      expect(current.prompts.map(p => p.candidateId)).toEqual(['current'])
      resume.resolve()
      expect(denialCode(await pending)).toBe(WORKTREE_ERROR_CODES.notEnabled)
      expect(must(await w.feature.list(w.input)).prompts).toEqual(current.prompts)
      expect(discoveries).toBe(2)
      expect(w.addNew).not.toHaveBeenCalled()
      expect(w.removals).toEqual([])
      expect(w.write).not.toHaveBeenCalled()
    } finally {
      resume.resolve()
      await w.feature.dispose()
    }
  })

  it('stops a cleanup batch between removals and skips a re-registered path on retry', async () => {
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const checked: string[] = []
    const rootIds = ['first', 'reused', 'last']
    const w = await worktrees({
      async confirmMissing(_path, identity) {
        checked.push(identity.memberId)
        if (identity.memberId === 'reused') {
          started.resolve()
          await resume.promise
        }
        return ok(true)
      },
    }, rootIds)
    const input = { ...w.input, rootIds }
    const pending = w.feature.cleanup(input)
    try {
      await started.promise
      expect(w.removals).toEqual(['first'])
      w.setEnabled(false)
      w.setEnabled(true)
      resume.resolve()
      expect(denialCode(await pending)).toBe(WORKTREE_ERROR_CODES.notEnabled)
      expect(checked).toEqual(['first', 'reused'])
      expect(w.removals).toEqual(['first'])
      expect(w.write).not.toHaveBeenCalled()

      const replacement = { ...w.members.get('reused')!, addedAt: 'replacement' }
      w.members.set('reused', replacement)
      const retried = must(await w.feature.cleanup(input))
      expect(retried.removed).toEqual(['last'])
      expect(retried.skipped).toEqual(['first', 'reused'].map(rootId => ({ rootId, code: WORKTREE_ERROR_CODES.notEligible })))
      expect(checked).toEqual(['first', 'reused', 'last'])
      expect(w.removals).toEqual(['first', 'last'])
      expect([...w.members.values()]).toEqual([replacement])
      expect(w.write).toHaveBeenCalledOnce()
    } finally {
      resume.resolve()
      await w.feature.dispose()
    }
  })
})

const modern = { release: '0.2.2-rc.5', settingsAvailable: true }
const dispatch = { trustedDispatch: true, kind: 'exec', tool: 'ops_write_file' }

describe('OPS protection across temporary loss of eligibility', () => {
  it('keeps the entered call protected and its late result separate from a new call with the same ID', async () => {
    const scope = featureScope({ platform: 'linux' })
    const ops = createOpsCompatibilityFeature({ gate: createTestFeatureGate(scope), ...modern })
    const input = { ...dispatch, scope, callId: 'shared' }
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    const run = (wait: Promise<void>, value: string) => ops.runGuarded(input, featureBudget(), async () => {
      await wait
      return ok(value)
    })
    try {
      expect(ops.isEnabled()).toBe(false)
      expect(ops.captureReviewToken()).toBeUndefined()
      expect(ops.setEnabled(true).enabled).toBe(true)
      const pending = run(first.promise, 'old')
      const old = ops.captureReviewToken()
      expect(old).toBeDefined()
      expect(ops.activeCallCount()).toBe(1)
      const disabled = ops.updateSettings({ ...modern, release: '0.1.13', enabled: true })
      expect(disabled).toMatchObject({ enabled: false, releaseEligible: false, activeEnteredCalls: 1 })
      expect(ops.captureReviewToken()).toBeUndefined()

      ops.updateSettings({ ...modern, enabled: true })
      const current = run(second.promise, 'current')
      expect(ops.activeCallCount()).toBe(2)
      expect(denialCode(ops.checkReviewToken(old))).toBe(OPS_ERROR_CODES.generationChanged)
      first.resolve()
      expect(denialCode(await pending)).toBe(OPS_ERROR_CODES.generationStale)
      expect(ops.activeCallCount()).toBe(1)
      second.resolve()
      expect(must(await current)).toBe('current')
      expect(ops.activeCallCount()).toBe(0)
    } finally {
      first.resolve()
      second.resolve()
      ops.dispose()
    }
  })

  it('refuses an old review after Settings disappears and returns during the instruction probe', async () => {
    const path = '/workspace/readonly'
    const scope = featureScope({
      platform: 'linux', effectiveCwd: path + '/src',
      roots: [{ path, access: 'read-only', effective: 'read-only' }],
    })
    const gate = createTestFeatureGate(scope)
    const ops = createOpsCompatibilityFeature({ gate, ...modern, enabled: true })
    const keys: string[] = []
    let interrupt = false
    const readOpsToken = () => ops.captureReviewToken()?.id ?? 'off'
    const input: ReviewContextBuildInput = {
      gate, origin: scope.origin, sessionId: scope.session, sessionEpoch: scope.sessionEpoch,
      effectiveCwd: scope.effectiveCwd, mode: scope.mode, sessionMode: scope.sessionMode,
      agent: {}, session: { header: { cwd: scope.primaryRoot } }, policy: { mode: scope.sessionMode },
      environmentKind: 'local', budget: featureBudget(),
      opsToken: readOpsToken(), readOpsToken, readOpsEpoch: () => String(ops.status().generation),
      registry: {
        async refresh(key) {
          keys.push(key)
          return ok(true)
        },
        async view(key) {
          keys.push(key)
          return ok(scope)
        },
      },
      instructionSource: {
        async snapshot() {
          if (interrupt) {
            interrupt = false
            ops.updateSettings({ ...modern, enabled: true, settingsAvailable: false })
            ops.updateSettings({ ...modern, enabled: true })
          }
          return ok([])
        },
      },
    }
    try {
      const original = must(await buildReviewContext(input))
      expect(original.environment).toMatchObject({
        sessionOrigin: scope.primaryRoot, effectiveCwd: scope.effectiveCwd, grantsWrites: false, readConfinement: false,
        writableRoots: [], deniedRoots: [path], roots: [{ path, access: 'read-only', effectiveWritable: false }],
      })
      interrupt = true
      expect(denialCode(await assertReviewContextCurrent(input, original))).toBe(AUTO_REVIEW_ERROR_CODES.opsGenerationChanged)
      expect(denialCode(await assertReviewContextCurrent(input, original))).toBe(AUTO_REVIEW_ERROR_CODES.fingerprintChanged)
      const current = must(await buildReviewContext(input))
      expect(current.environment).toEqual(original.environment)
      expect(current.opsToken).not.toBe(original.opsToken)
      expect(current.fingerprint).not.toBe(original.fingerprint)
      expect(new Set(keys)).toEqual(new Set([scope.primaryRoot]))
      const body = vi.fn(async () => ok(true))
      expect(denialCode(await ops.runGuarded({ ...dispatch, scope }, featureBudget(), body))).toBe(OPS_ERROR_CODES.denyBoundary)
      expect(body).not.toHaveBeenCalled()
    } finally {
      ops.dispose()
    }
  })
})

it('offers the missing tracked roots in a read-only cleanup view while still enabled', async () => {
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const checked: string[] = []
  const w = await worktrees({
    async confirmMissing(_path, identity) {
      checked.push(identity.memberId)
      started.resolve()
      await resume.promise
      return ok(true)
    },
  }, ['first', 'later'])
  const pending = w.feature.list(w.input)
  try {
    await started.promise
    expect(checked).toEqual(['first'])
    resume.resolve()
    const result = must(await pending)
    expect(result.enabled).toBe(true)
    expect(result.cleanup.eligibleRootIds).toEqual(['first', 'later'])
    expect(checked).toEqual(['first', 'later'])
    expect(w.removals).toEqual([])
    expect(w.write).not.toHaveBeenCalled()
  } finally {
    resume.resolve()
    await w.feature.dispose()
  }
})
