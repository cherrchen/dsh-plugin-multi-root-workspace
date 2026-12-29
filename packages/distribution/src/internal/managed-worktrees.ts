/**
 * Private supervised Git worktree discovery for the installed composition
 * only. One ordered dispatch turn narrows this exact composition's
 * `worktree` requirement to the certified dispatch for the lifetime of a
 * single read-only discovery call. Reminder writes are mediated by the
 * original Owner. The private request never carries checkout paths.
 */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  fail,
  ok,
  type Budget,
  type Id,
  type Invocation,
  type ManagementView,
  type OriginRef,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { isValidUuid, pathRelation, type CapabilityId } from '@dsh-plugin-multi-root-workspace/domain'
import { activeOperationFrame, type OperationView } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { WORKTREE_ERROR_CODES, worktreeEpoch } from '@dsh-plugin-multi-root-workspace/features/worktrees'
import { createNodeGitInventory, checkoutProof, type GitWorktreeCandidate } from '@dsh-plugin-multi-root-workspace/adapters/git'
import { dispatchCallId, inFileDispatch } from './managed-call-ids.ts'
import { inOpsProjection } from './managed-ops.ts'
import type { InstalledDispatch } from './managed-dispatch.ts'
import type { ManagedFileObservation, ManagedFileSource } from './managed-files.ts'
import type { AuthorityHost, ManagedHost } from '../bootstrap.ts'
import type { FeatureComposition } from './feature-composition.ts'

import type { AuthorityOwner, ReminderRequest, ReminderView } from '@dsh-plugin-multi-root-workspace/authority/owner'
import type { AuthorityFollower } from '@dsh-plugin-multi-root-workspace/authority/follower'

export type ReminderConsumer = (host: AuthorityHost, view: ManagementView, candidates: readonly GitWorktreeCandidate[],
  request: ReminderRequest, held: () => boolean) => Omit<ReminderView, 'epoch'> | undefined
type Peer = AuthorityOwner | AuthorityFollower
export type TranslateReminderOrigin = (ref: OriginRef) => Result<OriginRef>
type Attach = (host: AuthorityHost, peer: Peer, consume: ReminderConsumer, translate: TranslateReminderOrigin) => boolean
const attachments = new WeakMap<SupervisedWorktreeDiscovery, Attach>()

export function attachReminders(discovery: SupervisedWorktreeDiscovery, ...args: Parameters<Attach>): boolean {
  return attachments.get(discovery)?.(...args) === true
}

type WorktreeGuard = Parameters<NonNullable<AuthorityHost['proposeWorktree']>>[1]
type WorktreeAddGuard = WorktreeGuard & { kind: 'add' }
type PrimaryGuard = Readonly<{ current: () => boolean; recheck: (budget: Budget) => Promise<Result<true>> }>

export type SupervisedWorktreeDiscovery = ((
  origin: OriginRef,
  parent: Budget,
) => Promise<Result<readonly GitWorktreeCandidate[]>>) & {
  readonly reminders: (ref: OriginRef, budget: Budget, request: ReminderRequest) => Promise<Result<ReminderView>>
  readonly guard: (origin: OriginRef, candidate: GitWorktreeCandidate) => Result<WorktreeAddGuard>
  readonly current: (origin: OriginRef, candidate: GitWorktreeCandidate) => boolean
  readonly samePrimary: (left: GitWorktreeCandidate, right: GitWorktreeCandidate) => boolean
  /** Capture the current switch epoch as a reusable liveness check, or
   * `undefined` when suggestions are off or undispatchable right now. A
   * captured check never outlives an epoch change. */
  readonly captureEnabled: () => (() => boolean) | undefined
  /** Admit the primary checkout only: returns a live PrimaryGuard bound to
   * this call's context, or stale — never the linked inventory. */
  readonly primary: (origin: OriginRef, parent: Budget) => Promise<Result<PrimaryGuard>>
}

const stale = () => fail<never>('stale-authorization', 'the supervised worktree dispatch is stale')

/** One supervised discovery = one ordered dispatch turn, zero rights. The
 * original OriginRef, the feature, its settings method and the live switch
 * are captured before the first await; under a read-only session mode the
 * primary checkout (kind 'A') is filtered out, while a non-read-only mode
 * may report it alongside linked worktrees. A missing installed `worktree`
 * requirement merely refuses the call, it never removes the attachment. */
export function managedWorktreeDiscovery(
  host: ManagedHost,
  composition: FeatureComposition,
  dispatch: InstalledDispatch,
  serving: () => boolean,
  resolve: (ref: OriginRef) => Result<ManagedFileSource>,
  observe: (frame: OperationView, budget: Budget) => Result<ManagedFileObservation>,
): SupervisedWorktreeDiscovery {
  const git = createNodeGitInventory()
  const feature = composition.worktrees
  const sync = feature.syncSettings
  const binding = host.binding
  const resolver = host.capabilityResolver
  const need = dispatch.requirements.find(row => row.operation === 'worktree')
  const guards = new WeakMap<GitWorktreeCandidate, { origin: OriginRef; guard: WorktreeAddGuard; primaryProof: string }>()

  const discover = async (
    origin: OriginRef, parent: Budget,
    capture?: (guard: PrimaryGuard) => void,
  ): Promise<Result<readonly GitWorktreeCandidate[]>> => {
    if (!origin || activeOperationFrame() !== undefined || inFileDispatch() || inOpsProjection()) {
      return stale()
    }
    if (!serving()) return stale()
    if (parent.signal.aborted) return fail('cancelled', 'the worktree discovery was cancelled')
    if (!Number.isFinite(parent.deadlineMonoMs) || !(performance.now() < parent.deadlineMonoMs)) {
      return fail('timeout', 'the worktree discovery deadline elapsed')
    }
    if (!need || !need.all.includes('worktree.proof' as CapabilityId)) {
      return fail('capability-condition-unavailable', 'the installed Host has no worktree proof requirement')
    }
    const resolved = resolve(origin)
    if (!resolved.ok) return resolved
    const source = resolved.value
    if (sync.call(feature) !== true) {
      return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree suggestions are disabled')
    }
    const epoch = worktreeEpoch(feature)
    if (epoch === undefined) return stale()
    const parentSignal = parent.signal
    const parentDeadline = parent.deadlineMonoMs
    const live = () => serving() && !composition.disposed && source.current() &&
      composition.worktrees === feature && feature.syncSettings === sync &&
      sync.call(feature) === true && worktreeEpoch(feature) === epoch &&
      host.binding === binding && host.capabilityResolver === resolver &&
      host.precheck({ need }).ok
    const current = () => live() &&
      parent.signal === parentSignal && parent.deadlineMonoMs === parentDeadline &&
      !parentSignal.aborted && performance.now() < parentDeadline

    const call = dispatchCallId(host, 'worktree.discover' as Id)
    if (!call.ok) return call
    const invocation: Invocation = {
      call: call.value,
      origin,
      tool: 'worktree',
      kind: 'read',
      env: { kind: 'local', namespace: source.namespace },
      policy: source.policy,
      limits: source.limits,
      args: sha256Hex(canonicalJson({ operation: 'worktree.discover' })),
      targets: [],
    }
    if (!current()) return stale()
    const budget = Object.freeze({ signal: parentSignal, deadlineMonoMs: parentDeadline })
    const result = await dispatch.run<readonly GitWorktreeCandidate[]>(invocation, budget, async handle => {
      const frame = host.enforcement.operation(handle)
      if (!frame || activeOperationFrame()?.handle !== frame.handle || frame.invocation !== invocation ||
        frame.admission.call !== invocation.call ||
        !isDeepStrictEqual(frame.admission.rights, [])) return stale()
      if (!current()) return stale()
      const execution = frame.scope
      if (execution.activeTool !== invocation.tool || execution.roots.length !== 0 ||
        execution.writableRoots.length !== 0 || execution.sessionMode === 'danger-full-access') {
        return stale()
      }
      const own = frame.admission.stamps.filter(stamp => stamp.hostRun === origin.hostRun)
      if (own.length !== 1) return stale()
      const observed = observe(frame, budget)
      if (!observed.ok) return observed
      const before = observed.value.current()
      if (!before.ok) return before
      if (!current() || activeOperationFrame()?.handle !== frame.handle) return stale()
      const primaryRoot = execution.primaryRoot
      const primary = await git.inspectLayout(primaryRoot)
      if (!current() || activeOperationFrame()?.handle !== frame.handle || !observed.value.current().ok) {
        return stale()
      }
      if (!primary.active) return ok(Object.freeze([]))
      if (primary.checkout.canonical !== primaryRoot) return stale()
      const proof = checkoutProof(primary.checkout)
      const samePrimary = async () => {
        const seen = await git.inspectLayout(primaryRoot)
        return seen.active && checkoutProof(seen.checkout) === proof
      }
      if (capture) {
        capture(Object.freeze({
          current: live,
          async recheck(b: Budget) {
            const held = () => live() && !b.signal.aborted && performance.now() < b.deadlineMonoMs
            return held() && await samePrimary() && held() ? ok(true as const) : stale()
          },
        }))
        return ok(Object.freeze([]))
      }
      const discovered = await git.discover(primaryRoot, budget)
      if (!current() || activeOperationFrame()?.handle !== frame.handle) return stale()
      const after = observed.value.current()
      if (!after.ok) return after
      if (!discovered.ok) return discovered
      if (discovered.value.length !== 0) {
        const held = await samePrimary()
        if (!current() || activeOperationFrame()?.handle !== frame.handle || !observed.value.current().ok || !held) {
          return stale()
        }
      }
      return ok(Object.freeze(discovered.value
        .filter(candidate => execution.sessionMode !== 'read-only' || candidate.kind === 'B')
        .map(candidate => {
          const frozen = Object.freeze({ ...candidate })
          guards.set(frozen, {
            origin,
            primaryProof: proof,
            guard: Object.freeze({
              kind: 'add' as const,
              path: candidate.canonical,
              current: live,
              async recheck(budget: Budget) {
                const held = () => live() && !budget.signal.aborted && performance.now() < budget.deadlineMonoMs
                if (!held() || !await samePrimary() || !held()) return stale()
                const checked = await git.recheck(primaryRoot, frozen, budget)
                if (!held() || !checked.ok || checked.value !== 'same') return stale()
                if (!await samePrimary() || !held()) return stale()
                return ok(true as const)
              },
            }),
          })
          return frozen
        })))
    }, { need })
    if (!current()) return stale()
    return result
  }

  const discoverSafe = async (origin: OriginRef, parent: Budget): Promise<Result<readonly GitWorktreeCandidate[]>> => {
    try {
      return await discover(origin, parent)
    } catch {
      return stale()
    }
  }
  const localEpochs = new WeakMap<OriginRef, { epoch: string; enabled: () => boolean }>()
  let attached: { authority: AuthorityHost; peer: Peer; translate: TranslateReminderOrigin } | undefined
  const discovery: SupervisedWorktreeDiscovery = Object.freeze(Object.assign(discoverSafe, {
    async reminders(ref: OriginRef, budget: Budget, request: ReminderRequest): Promise<Result<ReminderView>> {
      try {
        const enabled = discovery.captureEnabled()
        if (!attached || !enabled || !enabled() || activeOperationFrame() || inFileDispatch() || inOpsProjection()) return stale()
        const { authority, peer, translate } = attached
        const connected = authority.captureConnection()
        const source = resolve(ref)
        if (!source.ok) return source
        const mapped = translate(ref)
        if (!mapped.ok) return mapped
        const wire = mapped.value
        if (!isValidUuid(wire.session) || wire.epoch !== ref.epoch || wire.hostRun !== ref.hostRun ||
          wire.hostRun !== authority.profile.run) return stale()
        const held = () => {
          const fresh = translate(ref)
          return fresh.ok && fresh.value === wire && enabled() && connected() && authority.businessReady &&
            source.value.current() && !budget.signal.aborted && performance.now() < budget.deadlineMonoMs
        }
        if (!held()) return stale()
        const input = structuredClone(request)
        if (input.op === 'read') {
          // Reset may be the first action on a Session, before discovery.
          const bound = await source.value.management(budget)
          if (!bound.ok || !held()) return stale()
        } else {
          const prior = localEpochs.get(wire)
          if (!prior || prior.epoch !== input.epoch || !prior.enabled()) return stale()
        }
        const result = await peer.reminders(wire, budget, input)
        if (!held()) return stale()
        if (result.ok && input.op === 'read') localEpochs.set(wire, { epoch: result.value.epoch, enabled })
        return result
      } catch {
        return stale()
      }
    },
    guard(origin: OriginRef, candidate: GitWorktreeCandidate): Result<WorktreeAddGuard> {
      if (binding.role !== 'owner') return stale()
      const issued = guards.get(candidate)
      if (!issued || issued.origin !== origin) return stale()
      guards.delete(candidate)
      try {
        return issued.guard.current() ? ok(issued.guard) : stale()
      } catch {
        return stale()
      }
    },
    current(origin: OriginRef, candidate: GitWorktreeCandidate): boolean {
      const issued = guards.get(candidate)
      if (!issued || issued.origin !== origin) return false
      try {
        return issued.guard.current() === true && guards.get(candidate) === issued
      } catch {
        return false
      }
    },
    /** Candidate proofs exclude the primary admin/index identity, so a deep
     * equal alone cannot tell whether two candidates were issued under the
     * same primary checkout. Issued entries carry the captured primary
     * proof; equal proofs mean the panel may keep its opaque prompt id. */
    samePrimary(left: GitWorktreeCandidate, right: GitWorktreeCandidate): boolean {
      const a = guards.get(left)
      const b = guards.get(right)
      return !!a && !!b && a.primaryProof === b.primaryProof
    },
    captureEnabled(): (() => boolean) | undefined {
      try {
        if (need === undefined || !need.all.includes('worktree.proof' as CapabilityId)) return undefined
        if (sync.call(feature) !== true) return undefined
        const epoch = worktreeEpoch(feature)
        if (epoch === undefined) return undefined
        const guards = () => serving() && !composition.disposed &&
          composition.worktrees === feature && feature.syncSettings === sync &&
          sync.call(feature) === true && worktreeEpoch(feature) === epoch &&
          host.binding === binding && host.capabilityResolver === resolver
        return () => {
          try {
            return guards() && host.precheck({ need }).ok && guards()
          } catch {
            return false
          }
        }
      } catch {
        return undefined
      }
    },
    async primary(origin: OriginRef, parent: Budget): Promise<Result<PrimaryGuard>> {
      try {
        let captured: PrimaryGuard | undefined
        const result = await discover(origin, parent, guard => { captured = guard })
        const guard = captured
        if (!result.ok || guard === undefined || !guard.current()) return stale()
        return ok(guard)
      } catch {
        return stale()
      }
    },
  }))
  attachments.set(discovery, (authority, peer, consume, translate) => {
    if (attached || typeof translate !== 'function' || !serving() || host.authority?.propose !== authority.facade.propose ||
      authority.role !== binding.role || peer.facade !== authority.facade || typeof consume !== 'function') return false
    if ('bindReminders' in peer) {
      if (!peer.bindReminders(ownerReminderHandler(authority, discovery.captureEnabled, consume))) return false
    }
    attached = { authority, peer, translate }
    attachments.delete(discovery)
    return true
  })
  return discovery
}

/** Reconstruct Git evidence locally inside the original Owner queue turn. */
export function ownerReminderHandler(authority: AuthorityHost, captureEnabled: SupervisedWorktreeDiscovery['captureEnabled'],
  consume: ReminderConsumer): Parameters<AuthorityOwner['bindReminders']>[0] {
  const git = createNodeGitInventory()
  const epochs = new WeakMap<object, { proof: string; enabled: () => boolean; epoch: string }>()
  const platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
  return async (identity, primary, view, request, budget, current) => {
    const enabled = captureEnabled()
    if (!enabled) return
    const held = () => authority.businessReady && enabled() && current()
    if (!held()) return
    const layout = await git.inspectLayout(primary)
    if (!held() || !layout.active || layout.checkout.canonical !== primary) return
    const proof = checkoutProof(layout.checkout)
    let issued = epochs.get(identity)
    if (!issued?.enabled() || issued.proof !== proof) {
      if (request.op !== 'read') return
      issued = { proof, enabled, epoch: sha256Hex(randomUUID()) }
      epochs.set(identity, issued)
    }
    if (request.op !== 'read' && request.epoch !== issued.epoch) return
    const selected: GitWorktreeCandidate[] = []
    if (request.candidates.length) {
      const inventory = await git.discover(primary, budget)
      if (!held() || !inventory.ok) return
      const byId = new Map(inventory.value.map(candidate => [String(candidate.id), candidate]))
      for (const expected of request.candidates) {
        const candidate = byId.get(expected.id)
        if (!candidate || candidate.proof !== expected.proof ||
          pathRelation(candidate.canonical, primary, platform) !== 'disjoint' ||
          view.rows.some(row => pathRelation(candidate.canonical, row.path, platform) !== 'disjoint')) return
        selected.push(candidate)
      }
    }
    const after = await git.inspectLayout(primary)
    if (!after.active || checkoutProof(after.checkout) !== proof || !held()) return
    const result = consume(authority, view, selected, request, held)
    return result && { ...result, epoch: issued.epoch }
  }
}
