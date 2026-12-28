/** Private supervised Worktree prompt bridge: the explicit read + add half
 * of the worktree suggestion contract over the certified discovery port.
 * One bounded request at a time per session; every visible candidate must
 * still carry a live candidate-bound guard (`discover.current`), and only
 * opaque prompt ids cross the wire — never a proof or any private checkout
 * fact. `fresh` and every write/reminder operation other than an explicit
 * `add` stay refused until the shared reminder state exists (ADR-0039 §6.3). */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection'
import type { SupervisedWorktreeDiscovery } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import type { GitWorktreeCandidate } from '@dsh-plugin-multi-root-workspace/adapters/git'
import type { Access, Budget, ManagementView, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { pathRelation } from '@dsh-plugin-multi-root-workspace/domain'
import { effectiveRootAccess } from '../contract.ts'
import type { RootLiveSession } from './root-gate.ts'
import {
  worktreeResolveAnswerSchema,
  type WorktreeAccessEntry,
  type WorktreePromptAnswerView,
  type WorktreePromptView,
  type WorktreeResolveAnswerView,
  type WorktreeResolvedView,
  type WorktreeSkippedView,
} from '../worktrees-contract.ts'
import { WorktreeError } from '../worktrees/errors.ts'
import { installedAuthority } from './installed-authority.ts'
import { productionPlatform } from './identity.ts'
import { changeInstalledRoot } from './managed-change.ts'
import { cleanupTarget } from './managed-worktree-tracker.ts'
import { readInstalledRoots, recheckLiveSession, resolveRootLiveSession, rootOriginOf } from './root-gate.ts'

const REQUEST_BUDGET_MS = 20_000

type PromptRecord = { candidate: GitWorktreeCandidate; origin: OriginRef; id: string }
type PanelState = { busy: boolean; records: Map<string, PromptRecord> }

export function createManagedWorktreePanel(ctx: Context, discover: SupervisedWorktreeDiscovery) {
  const startup = installedAuthority(ctx)
  const host = startup?.host
  if (!startup || !host) throw new Error('multi-root worktrees: supervised Host is unavailable')
  const owner = startup
  const peer = host
  const connected = host.captureConnection()
  const states = new WeakMap<Session, PanelState>()
  const platform = productionPlatform()

  const stale = (message: string) => new WorktreeError('worktree/session-stale', message)

  const unconfirmed = (code: string, correlation?: string, committed?: boolean) => ({
    ok: false as const,
    error: {
      code,
      message: 'Worktree change was not confirmed. Check the original receipt before retrying.',
      details: {
        ...(correlation === undefined ? {} : { correlation }),
        ...(committed === true ? { committed: true } : {}),
      },
    },
  })
  const committedLost = (correlation: string) => ({
    ok: false as const,
    error: {
      code: 'storage-unavailable',
      message: 'Change committed. Refresh before any further changes.',
      details: { committed: true, correlation },
    },
  })

  function begin(sessionId: string, signal?: AbortSignal) {
    const origin = rootOriginOf(ctx, sessionId)
    if (!origin.ok) {
      throw new WorktreeError('worktree/session-stale', `session "${sessionId}" is not an active host session`)
    }
    const live = resolveRootLiveSession(ctx, origin.value)
    if (!live.ok) {
      throw new WorktreeError('worktree/session-stale', `session "${sessionId}" is not an active host session`)
    }
    const deadline = performance.now() + REQUEST_BUDGET_MS
    const requestSignal = AbortSignal.any(
      signal === undefined ? [AbortSignal.timeout(REQUEST_BUDGET_MS)] : [AbortSignal.timeout(REQUEST_BUDGET_MS), signal])
    const budget: Budget = Object.freeze({ signal: requestSignal, deadlineMonoMs: deadline })
    const valid = () => installedAuthority(ctx) === owner && !owner.retired && owner.host === peer &&
      peer.businessReady && connected() && owner.management?.worktrees === panel &&
      owner.management?.discoverWorktrees === discover &&
      recheckLiveSession(ctx, live.value).ok && !requestSignal.aborted && performance.now() < deadline
    let state = states.get(live.value.session)
    if (state === undefined) {
      state = { busy: false, records: new Map() }
      states.set(live.value.session, state)
    }
    if (state.busy) throw stale(`session "${sessionId}" already has a worktree prompt in flight`)
    if (!valid()) throw stale(`session "${sessionId}" is no longer an active host session`)
    state.busy = true
    return { budget, valid, origin: origin.value, live: live.value, state }
  }

  /** Strict wire projection of the session's records — ids only, no proof. */
  function project(state: PanelState, live: RootLiveSession): WorktreePromptAnswerView {
    const mode = live.policy.mode
    const viewRevision = sha256Hex(canonicalJson([[...state.records.values()].map(record => record.id), mode]))
    const prompts: WorktreePromptView[] = [...state.records.values()].map(record => ({
      id: record.id,
      key: String(record.candidate.id),
      kind: record.candidate.kind === 'B' ? 'worktree' : 'main-checkout',
      path: record.candidate.canonical,
      primaryRoot: live.primaryRoot,
      access: 'inherit',
      effectiveAccess: effectiveRootAccess('inherit', mode),
      ...(record.candidate.branch === undefined ? {} : { branch: record.candidate.branch }),
      remaining: state.records.size,
      viewRevision,
    }))
    return { prompts, viewRevision }
  }

  /**
   * Rediscover candidates, rebuild the session's records and return the
   * strict prompt projection. Shared by `prompt` and the post-commit
   * refresh inside `add`; runs entirely on the caller's request budget.
   */
  async function refresh({ budget, valid, origin, live, state }: ReturnType<typeof begin>): Promise<WorktreePromptAnswerView> {
    if (!valid()) throw stale('worktree root suggestions are stale; retry')
    let found: Awaited<ReturnType<SupervisedWorktreeDiscovery>> | undefined
    try { found = await discover(origin, budget) } catch { found = undefined }
    if (!valid() || found === undefined || !found.ok) {
      state.records.clear()
      if (found !== undefined && !found.ok && found.error.code === 'worktree/not-enabled') {
        throw new WorktreeError('worktree/not-enabled', 'worktree root suggestions are not enabled')
      }
      if (found !== undefined && !found.ok && found.error.code === 'capability-condition-unavailable') {
        throw new WorktreeError('worktree/not-available', 'worktree root suggestions are not mounted in this composition')
      }
      throw stale('worktree root suggestions are stale; retry')
    }
    let rows: Result<ManagementView> | undefined
    try { rows = await readInstalledRoots(ctx, origin, budget, 'management') } catch { rows = undefined }
    if (!valid() || rows === undefined || !rows.ok) {
      state.records.clear()
      throw stale('worktree root suggestions are stale; retry')
    }
    const mode = live.policy.mode
    const registered = rows.value.rows.map(row => row.path)
    const visible = found.value.filter(candidate => {
      // An offer must never claim an authority the session mode cannot
      // grant: a main checkout (kind 'A') is only offered under
      // workspace-write; a linked worktree under workspace-write or
      // read-only. Other modes hide every candidate.
      if (candidate.kind === 'A' ? mode !== 'workspace-write' : mode !== 'workspace-write' && mode !== 'read-only') {
        return false
      }
      // The primary checkout itself and every registered root are already
      // managed — a candidate overlapping any of them is not a suggestion.
      if (pathRelation(candidate.canonical, live.primaryRoot, platform) !== 'disjoint') return false
      if (registered.some(path => pathRelation(candidate.canonical, path, platform) !== 'disjoint')) return false
      return discover.current(origin, candidate)
    })
    const next = new Map<string, PromptRecord>()
    for (const candidate of visible) {
      const key = String(candidate.id)
      const previous = state.records.get(key)
      // The opaque prompt id survives only while the SAME candidate object
      // content and its candidate-bound guard stay live for this exact
      // session; anything else gets a fresh id so a held id can never name
      // a changed or unguarded expectation.
      const record = previous !== undefined
        && isDeepStrictEqual(candidate, previous.candidate)
        && discover.samePrimary(previous.candidate, candidate)
        && discover.current(previous.origin, previous.candidate)
        ? previous
        : { candidate, origin, id: randomUUID() }
      next.set(key, record)
    }
    // Every guard backing a record about to be delivered must still be live:
    // a candidate proof cannot see primary admin/index drift, so the pair
    // check plus the deep equal above is what keeps an opaque id honest.
    if (!valid() || [...next.values()].some(row => !discover.current(row.origin, row.candidate)) || !valid()) {
      state.records.clear()
      throw stale('worktree suggestions changed before delivery')
    }
    state.records.clear()
    for (const [key, record] of next) state.records.set(key, record)
    return project(state, live)
  }

  async function prompt(sessionId: string, signal?: AbortSignal): Promise<WorktreePromptAnswerView> {
    const began = begin(sessionId, signal)
    try {
      return await refresh(began)
    } finally {
      began.state.busy = false
    }
  }

  async function add(
    sessionId: string, ids: readonly string[], accesses: readonly WorktreeAccessEntry[], signal?: AbortSignal,
  ): Promise<ConnectionRpcResult<WorktreeResolveAnswerView>> {
    // Copy every wire argument before the first await: the caller may mutate
    // its own arrays while the request is in flight.
    const requested = [...ids]
    const choices = new Map(accesses.map(entry => [entry.id, entry.access]))
    const { budget, valid, origin, live, state } = begin(sessionId, signal)
    const controller = owner.management
    const confirm = controller?.confirm
    try {
      if (controller === undefined || confirm === undefined || !valid()) {
        return unconfirmed('confirmation-required')
      }
      // The switch check is captured ONCE at entry and checked at every
      // iteration — a settings reopen can never silently re-admit the batch.
      const enabled = discover.captureEnabled()
      if (enabled === undefined || !enabled()) {
        throw new WorktreeError('worktree/not-enabled', 'worktree root suggestions are not enabled')
      }
      const resolved: WorktreeResolvedView[] = []
      const skipped: WorktreeSkippedView[] = []
      let priorCommit: string | undefined
      for (const id of requested) {
        // An id names only the exact cached record minted for THIS session —
        // never rediscovered, never reassigned by path.
        const record = [...state.records.values()].find(row => row.id === id)
        if (record === undefined || !discover.current(record.origin, record.candidate)) {
          skipped.push({ id, code: 'worktree/prompt-stale' })
          continue
        }
        // Consume the record BEFORE any await so a reentrant call can never
        // spend the same id twice.
        state.records.delete(String(record.candidate.id))
        let view: Result<ManagementView> | undefined
        try { view = await readInstalledRoots(ctx, record.origin, budget, 'management') } catch { view = undefined }
        if (!valid() || !enabled() || view === undefined || !view.ok || !discover.current(record.origin, record.candidate)) {
          if (priorCommit !== undefined) return committedLost(priorCommit)
          throw stale('worktree suggestions changed before delivery')
        }
        const access: Access = choices.get(id) ?? 'inherit'
        let member: string | undefined
        const result = await changeInstalledRoot(ctx, controller.host, record.origin, view.value,
          { kind: 'add', path: record.candidate.canonical, access }, confirm, budget.signal,
          { candidate: record.candidate, committed: addition => { member = addition.memberId } })
        if (result.ok) {
          if (member === undefined) return committedLost(result.value.request)
          resolved.push({ id, key: String(record.candidate.id), path: record.candidate.canonical, rootId: member })
          priorCommit = result.value.request
          if (!valid() || !enabled()) return committedLost(priorCommit)
          continue
        }
        if ((!valid() || !enabled()) && result.error.code === 'plan-mismatch') {
          if (priorCommit !== undefined) return committedLost(priorCommit)
          throw stale('worktree request expired')
        }
        if (result.error.code === 'plan-mismatch') {
          // The guarded recheck refused the commit: the offer simply went
          // stale for this id; later ids may still be live.
          skipped.push({ id, key: String(record.candidate.id), path: record.candidate.canonical, code: 'worktree/prompt-stale' })
          continue
        }
        // No blind replay: abort, controller drift, cancellation or any
        // unknown failure stops the batch — nothing further is submitted.
        return unconfirmed(result.error.code, result.error.correlation ?? priorCommit, priorCommit !== undefined)
      }
      // Refresh the remaining offers on the same budget — not a second RPC.
      try {
        const next = await refresh({ budget, valid, origin, live, state })
        if (!valid() || !enabled()) {
          if (priorCommit !== undefined) return committedLost(priorCommit)
          throw stale('worktree suggestions changed before delivery')
        }
        const answer = worktreeResolveAnswerSchema.parse({
          viewRevision: next.viewRevision,
          prompts: next.prompts,
          resolved,
          skipped,
        })
        return { ok: true, value: answer }
      } catch (error) {
        if (priorCommit !== undefined) return committedLost(priorCommit)
        throw error
      }
    } finally {
      state.busy = false
    }
  }

  /**
   * Explicit supervised B cleanup (ADR-0039 §6.4/6.8, INV-WORKTREE-007): each
   * id names a member that must still be `missing` in the serialized view
   * AND still tracked by the durable sidecar; only then does the request go
   * through the original Host confirmation into the guarded Owner remove.
   * No path is accepted, nothing is auto-removed and nothing is retried.
   */
  async function cleanup(
    sessionId: string, rootIds: readonly string[], signal?: AbortSignal,
  ): Promise<ConnectionRpcResult<{
    removed: string[]; skipped: WorktreeSkippedView[]
    /** Private to the caller in this process — never projected onto the wire. */
    correlation: string | undefined
    signal: AbortSignal
    current: () => boolean
  }>> {
    const requested = [...rootIds]
    const { budget, valid, origin, state } = begin(sessionId, signal)
    const controller = owner.management
    const confirm = controller?.confirm
    try {
      if (controller === undefined || confirm === undefined || !valid()) {
        return unconfirmed('confirmation-required')
      }
      // The switch check is captured ONCE at entry — a disabled switch
      // refuses the call outright and a settings reopen can never silently
      // re-admit the batch mid-flight.
      const enabled = discover.captureEnabled()
      if (enabled === undefined || !enabled()) {
        throw new WorktreeError('worktree/not-enabled', 'worktree root suggestions are not enabled')
      }
      const removed: string[] = []
      const skipped: WorktreeSkippedView[] = []
      let priorCommit: string | undefined
      for (const id of requested) {
        // The target is reloaded and revalidated for every id — never a
        // cached path, never a rediscovered one.
        const target = await cleanupTarget(ctx, origin, id, budget)
        if (!valid() || !enabled()) {
          if (priorCommit !== undefined) return committedLost(priorCommit)
          throw stale('worktree request expired')
        }
        if (target === undefined) {
          skipped.push({ id, code: 'worktree/not-eligible' })
          continue
        }
        const result = await changeInstalledRoot(ctx, controller.host, origin, target.view,
          { kind: 'remove', member: target.guard.member }, confirm, budget.signal, undefined, target.guard)
        if (result.ok) {
          removed.push(id)
          priorCommit = result.value.request
          if (!valid() || !enabled()) return committedLost(priorCommit)
          continue
        }
        if ((!valid() || !enabled()) && result.error.code === 'plan-mismatch') {
          if (priorCommit !== undefined) return committedLost(priorCommit)
          throw stale('worktree request expired')
        }
        if (result.error.code === 'plan-mismatch') {
          // The guarded recheck refused the commit: this id is simply no
          // longer eligible; later ids may still be.
          skipped.push({ id, code: 'worktree/not-eligible' })
          continue
        }
        // No blind replay: abort, controller drift, cancellation or any
        // unknown failure stops the batch — nothing further is submitted.
        return unconfirmed(result.error.code, result.error.correlation ?? priorCommit, priorCommit !== undefined)
      }
      return { ok: true, value: {
        removed, skipped, correlation: priorCommit,
        signal: budget.signal, current: () => valid() && enabled(),
      } }
    } finally {
      state.busy = false
    }
  }

  const panel = Object.freeze({ prompt, add, cleanup })
  return panel
}

export type ManagedWorktreePanel = ReturnType<typeof createManagedWorktreePanel>
