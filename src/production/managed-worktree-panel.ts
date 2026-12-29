/** Private supervised Worktree prompt bridge: the worktree suggestion contract over the certified discovery port.
 * One active request plus one pending wait per session. Each candidate must
 * still carry a live candidate-bound guard (`discover.current`), and only
 * opaque prompt ids cross the wire — never a proof or any private checkout
 * fact. Reminder decisions use the Owner queue and confer no rights. */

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
  type WorktreeAccessEntry, type WorktreeCall, type WorktreePromptWaitView,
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
import { productionWorktreeSettings } from '../compat/worktree-settings.ts'
import { primaryKey } from '../roots.ts'
import type { ReminderPort, ReminderRequest, ReminderView } from './managed-worktree-reminders.ts'
import { cleanupTarget, localReminders, takeTrackedRevision } from './managed-worktree-tracker.ts'
import { readInstalledRoots, recheckLiveSession, resolveRootLiveSession, rootOriginOf } from './root-gate.ts'

const REQUEST_BUDGET_MS = 20_000

type PromptRecord = { candidate: GitWorktreeCandidate; origin: OriginRef; id: string }
type Workspace = {
  enabled: () => boolean
  epoch: string
  seen: Map<string, symbol>
  dismissed: Set<string>
  generation: number
}
type PanelState = {
  busy: boolean
  turn: number
  waiting: boolean
  activation: 'unactivated' | 'active' | 'lost'
  records: Map<string, PromptRecord>
  workspace: Workspace
  generation: number
  reminders?: ReminderView
}

export function createManagedWorktreePanel(ctx: Context, discover: SupervisedWorktreeDiscovery) {
  const startup = installedAuthority(ctx)
  const host = startup?.host
  if (!startup || !host) throw new Error('multi-root worktrees: supervised Host is unavailable')
  const owner = startup
  const peer = host
  const connected = host.captureConnection()
  const states = new WeakMap<Session, PanelState>()
  const platform = productionPlatform()
  const workspaces = new Map<string, Workspace>()
  const port = (discover as SupervisedWorktreeDiscovery & { reminders?: ReminderPort }).reminders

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
    const key = primaryKey(live.value.sessionCwd)
    let workspace = workspaces.get(key)
    if (!workspace?.enabled()) {
      const enabled = discover.captureEnabled()
      if (!enabled?.()) throw new WorktreeError('worktree/not-enabled', 'worktree root suggestions are not enabled')
      workspace = { enabled, epoch: randomUUID(), seen: new Map(), dismissed: new Set(), generation: 0 }
      workspaces.set(key, workspace)
    }
    const shared = workspace
    const generation = shared.generation
    const deadline = performance.now() + REQUEST_BUDGET_MS
    const requestSignal = AbortSignal.any(
      signal === undefined ? [AbortSignal.timeout(REQUEST_BUDGET_MS)] : [AbortSignal.timeout(REQUEST_BUDGET_MS), signal])
    const budget: Budget = Object.freeze({ signal: requestSignal, deadlineMonoMs: deadline })
    const valid = () => shared.generation === generation && shared.enabled() && installedAuthority(ctx) === owner && !owner.retired && owner.host === peer &&
      peer.businessReady && connected() && owner.management?.worktrees === panel &&
      owner.management?.discoverWorktrees === discover &&
      recheckLiveSession(ctx, live.value).ok && !requestSignal.aborted && performance.now() < deadline
    let state = states.get(live.value.session)
    if (state === undefined || state.workspace !== shared || state.generation !== shared.generation) {
      state = { busy: false, turn: 0, waiting: false, activation: 'unactivated', records: new Map(), workspace: shared, generation: shared.generation }
      states.set(live.value.session, state)
    }
    if (state.busy) throw stale(`session "${sessionId}" already has a worktree prompt in flight`)
    if (!valid()) throw stale(`session "${sessionId}" is no longer an active host session`)
    state.busy = true
    state.turn++
    return { budget, valid, origin: origin.value, live: live.value, state }
  }

  /** Strict wire projection of the session's records — ids only, no proof. */
  function project(state: PanelState, live: RootLiveSession, fresh = false): WorktreePromptAnswerView {
    const mode = live.policy.mode
    const all = [...state.records.values()].filter(row => !state.workspace.dismissed.has(String(row.candidate.id)))
    const visible = fresh ? all.filter(({ candidate }) =>
      !state.workspace.seen.has(String(candidate.id)) && !state.reminders?.snoozed.includes(String(candidate.id))) : all
    const viewRevision = sha256Hex(canonicalJson([all.map(record => record.id), mode]))
    const prompts: WorktreePromptView[] = visible.map(record => ({
      id: record.id,
      key: String(record.candidate.id),
      kind: record.candidate.kind === 'B' ? 'worktree' : 'main-checkout',
      path: record.candidate.canonical,
      primaryRoot: live.primaryRoot,
      access: 'inherit',
      effectiveAccess: effectiveRootAccess('inherit', mode),
      ...(record.candidate.branch === undefined ? {} : { branch: record.candidate.branch }),
      remaining: visible.length,
      viewRevision,
    }))
    return { prompts, viewRevision }
  }

  async function reminders(began: ReturnType<typeof begin>, records: readonly PromptRecord[], request: ReminderRequest) {
    const { state, origin, budget, valid } = began
    const current = () => valid() && state.generation === state.workspace.generation
    if (!current()) throw stale('expired reminder')
    let view: ReminderView | undefined
    if (port) {
      const reply = await port(origin, budget, request)
      if (reply.ok) view = reply.value
    } else {
      view = await localReminders(ctx, peer, origin, budget, records, request, state.workspace.epoch, current)
    }
    const requested = new Set(request.candidates.map(row => row.id))
    if (!view || !current() || !view.epoch || !Number.isSafeInteger(view.revision) || view.revision < 0 ||
      !view.ignored.every(id => requested.has(id)) || !view.snoozed.every(id => requested.has(id)) ||
      (request.op !== 'read' && (view.epoch !== request.epoch || view.revision !== request.revision + 1))) {
      throw stale('worktree reminder state unavailable')
    }
    return view
  }

  const references = (rows: readonly PromptRecord[]) => rows.map(({ candidate }) =>
    ({ id: String(candidate.id), proof: String(candidate.proof) }))

  /**
   * Rediscover candidates, rebuild the session's records and return the
   * strict prompt projection. Shared by `prompt` and the post-commit
   * refresh inside `add`; runs entirely on the caller's request budget.
   */
  async function refresh(began: ReturnType<typeof begin>, fresh = false): Promise<WorktreePromptAnswerView> {
    const { budget, valid, origin, live, state } = began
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
    const records = [...next.values()]
    const seenBefore = new Map(state.workspace.seen)
    if (records.length) {
      let view: ReminderView
      try {
        view = await reminders(began, records, { op: 'read', candidates: references(records) })
      } catch (error) {
        state.records.clear()
        throw error
      }
      for (const key of view.ignored) next.delete(key)
      if (state.reminders && (state.reminders.epoch !== view.epoch || state.reminders.revision !== view.revision)) {
        for (const [key, row] of next) next.set(key, { ...row, id: randomUUID() })
      }
      state.reminders = view
      state.activation = 'active'
    } else {
      const primary = await discover.primary(origin, budget)
      state.activation = primary.ok && primary.value.current() ? 'active'
        : state.activation === 'unactivated' ? 'unactivated' : 'lost'
    }
    // Every guard backing a record about to be delivered must still be live:
    // a candidate proof cannot see primary admin/index drift, so the pair
    // check plus the deep equal above is what keeps an opaque id honest.
    if (!valid() || [...next.values()].some(row => !discover.current(row.origin, row.candidate)) || !valid()) {
      state.records.clear()
      throw stale('worktree suggestions changed before delivery')
    }
    // A later seen claim belongs to a different observation, even when its
    // candidate id is unchanged. Never release that claim on an older read.
    if (records.length) {
      for (const key of state.reminders?.snoozed ?? []) {
        if (state.workspace.seen.get(key) === seenBefore.get(key)) state.workspace.seen.delete(key)
      }
    }
    state.records.clear()
    for (const [key, record] of next) state.records.set(key, record)
    return project(state, live, fresh)
  }

  async function prompt(sessionId: string, signal?: AbortSignal, fresh = false): Promise<WorktreePromptAnswerView> {
    const began = begin(sessionId, signal)
    try {
      return await refresh(began, fresh)
    } finally {
      began.state.busy = false
    }
  }

  function selected(began: ReturnType<typeof begin>, ids: readonly string[]) {
    const { state, live } = began
    const lookup = new Map([...state.records.values()].map(row => [row.id, row]))
    return [...new Set(ids)].flatMap(id => {
      const row = lookup.get(id)
      if (!row || state.workspace.dismissed.has(String(row.candidate.id)) ||
        !discover.current(row.origin, row.candidate) ||
        (live.policy.mode !== 'workspace-write' && (live.policy.mode !== 'read-only' || row.candidate.kind !== 'B'))) return []
      return [row]
    })
  }

  // Only a read in the original Owner queue can tell whether a remote
  // reset or decision overtook an offer. Never adopt the newer revision on
  // behalf of an old id. Persistent decisions have their own atomic CAS.
  async function stillOffered(began: ReturnType<typeof begin>, records: readonly PromptRecord[]) {
    const { state, valid } = began
    const expected = state.reminders
    if (!records.length || !expected || !valid()) return false
    const current = await reminders(began, records, { op: 'read', candidates: references(records) })
    return valid() && current.epoch === expected.epoch && current.revision === expected.revision &&
      state.reminders?.epoch === expected.epoch && state.reminders.revision === expected.revision &&
      !current.ignored.length && records.every(row => !state.workspace.dismissed.has(String(row.candidate.id)) &&
        discover.current(row.origin, row.candidate))
  }

  async function seen(sessionId: string, ids: readonly string[], signal?: AbortSignal) {
    const began = begin(sessionId, signal)
    const { state } = began
    // The dialog starts its wait without awaiting seen. Do not occupy the
    // mutation slot while reading, or publish a claim for a retired offer.
    state.busy = false
    const records = selected(began, ids)
    if (!await stillOffered(began, records) || !began.valid()) return { seen: 0 }
    let count = 0
    for (const row of records) {
      const key = String(row.candidate.id)
      if (state.records.get(key) !== row || state.workspace.dismissed.has(key)) continue
      if (!state.reminders?.snoozed.includes(key)) state.workspace.seen.set(key, Symbol())
      count++
    }
    return { seen: count }
  }

  async function reset(sessionId: string, signal?: AbortSignal) {
    const began = begin(sessionId, signal)
    try {
      const { revision, epoch } = await reminders(began, [], { op: 'read', candidates: [] })
      await reminders(began, [], { op: 'reset', candidates: [], revision, epoch })
      const { workspace } = began.state
      workspace.generation++
      workspace.seen.clear()
      workspace.dismissed.clear()
      return { cleared: true }
    } finally {
      began.state.busy = false
    }
  }

  async function resolve(call: WorktreeCall, signal?: AbortSignal) {
    const began = begin(call.sessionId, signal)
    const { state } = began
    try {
      const ids = [...(call.promptIds ?? [])]
      const selectedRows = selected(began, ids)
      const records = call.snooze || call.dontRemind || await stillOffered(began, selectedRows)
        ? selectedRows : []
      if (!began.valid()) throw stale('expired reminder')
      const resolved = records.map(({ id, candidate }) => ({ id, key: String(candidate.id), path: candidate.canonical }))
      const skipped = ids.filter(id => !records.some(row => row.id === id)).map(id => ({ id, code: 'worktree/prompt-stale' }))
      const snooze = call.snooze?.mode
      // Retire the exact offers before dispatch, even if delivery is lost.
      for (const { key } of resolved) state.records.delete(key)
      if (records.length && (snooze || call.dontRemind)) {
        if (!state.reminders) throw stale('missing reminder revision')
        const { revision, epoch } = state.reminders
        const candidates = references(records)
        // Carry only this confirmed CAS forward. A concurrent revision or
        // changed epoch in the following read still invalidates all old ids.
        const confirmed = await reminders(began, records, snooze
          ? { op: 'snooze', revision, epoch, candidates, mode: snooze }
          : { op: 'ignore', revision, epoch, candidates })
        state.reminders = { ...state.reminders, revision: confirmed.revision }
      }
      for (const { key } of resolved) {
        if (snooze) state.workspace.seen.delete(key)
        else if (!call.dontRemind) state.workspace.dismissed.add(key)
      }
      return worktreeResolveAnswerSchema.parse({ ...await refresh(began), resolved, skipped })
    } finally {
      state.busy = false
    }
  }

  async function wait(sessionId: string, revision?: string, external?: AbortSignal): Promise<WorktreePromptWaitView> {
    const began = begin(sessionId, external)
    const { state, live, valid, budget } = began
    state.busy = false
    const viewRevision = project(state, live).viewRevision
    if (state.activation !== 'active') return { status: state.activation, viewRevision }
    if (state.waiting) throw stale('worktree wait already pending')
    state.waiting = true
    const settings = productionWorktreeSettings(ctx)
    const stop = new AbortController()
    const signal = AbortSignal.any([budget.signal, stop.signal])
    const unsubscribe = settings.subscribe(() => {
      if (!settings.enabled() || !valid()) stop.abort()
    })
    const stopped = new Promise<undefined>(resolve => {
      signal.addEventListener('abort', () => resolve(undefined), { once: true })
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // A first wait on an empty active workspace has no lost prompt.
      // Only a previously displayed revision can become stale.
      if (revision === viewRevision || (revision === undefined && !project(state, live).prompts.length)) {
        await Promise.race([stopped, new Promise<void>(resolve => {
          timer = setTimeout(resolve, REQUEST_BUDGET_MS / 2)
        })])
      }
      if (signal.aborted || !valid()) return { status: 'lost', viewRevision }
      if (state.busy) return { status: 'timeout', viewRevision }
      const seenBefore = new Map(state.workspace.seen)
      const workspace = { ...state.workspace, seen: new Map(seenBefore) }
      const copy = { ...state, workspace, records: new Map(state.records) }
      const probe = refresh({ ...began, state: copy, budget: { ...budget, signal }, valid: () => !signal.aborted && valid() })
      const next = await Promise.race([probe, stopped])
      if (!next || signal.aborted || !valid()) return { status: 'lost', viewRevision }
      if (state.turn !== copy.turn) return { status: 'timeout', viewRevision }
      state.records = copy.records
      state.activation = copy.activation
      if (copy.activation !== 'active') return { status: copy.activation, viewRevision: next.viewRevision }
      if (copy.reminders) state.reminders = copy.reminders
      for (const [key, claim] of seenBefore) {
        if (!workspace.seen.has(key) && state.workspace.seen.get(key) === claim) state.workspace.seen.delete(key)
      }
      if (next.viewRevision === revision || (!next.prompts.length && revision === undefined)) {
        return { status: 'timeout', viewRevision: next.viewRevision }
      }
      if (!next.prompts.length) return { status: 'stale', viewRevision: next.viewRevision, reason: 'prompt-gone' }
      return next.prompts.length === 1
        ? { status: 'prompt', prompt: next.prompts[0]!, viewRevision: next.viewRevision }
        : { status: 'prompts', ...next }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      unsubscribe()
      stop.abort()
      state.waiting = false
    }
  }

  async function add(
    sessionId: string, ids: readonly string[], accesses: readonly WorktreeAccessEntry[], signal?: AbortSignal,
  ): Promise<ConnectionRpcResult<WorktreeResolveAnswerView>> {
    // Copy every wire argument before the first await: the caller may mutate
    // its own arrays while the request is in flight.
    const requested = [...ids]
    const choices = new Map(accesses.map(entry => [entry.id, entry.access]))
    const began = begin(sessionId, signal)
    const { budget, valid, origin, live, state } = began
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
        if (record === undefined || state.workspace.dismissed.has(String(record.candidate.id)) || !discover.current(record.origin, record.candidate)) {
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
        const expected = state.reminders
        let offered = false
        try { offered = await stillOffered(began, [record]) } catch {
          if (priorCommit !== undefined) return committedLost(priorCommit)
          throw stale('worktree reminder state unavailable')
        }
        if (!expected || !offered || !valid() || !enabled()) {
          skipped.push({ id, code: 'worktree/prompt-stale' })
          continue
        }
        const access: Access = choices.get(id) ?? 'inherit'
        let member: string | undefined
        const result = await changeInstalledRoot(ctx, controller.host, record.origin, view.value,
          { kind: 'add', path: record.candidate.canonical, access }, confirm, budget.signal,
          {
            candidate: record.candidate, committed: addition => { member = addition.memberId },
            reminder: {
              revision: expected.revision,
              current: () => valid() && enabled() && state.reminders?.epoch === expected.epoch &&
                state.reminders.revision === expected.revision && !state.workspace.dismissed.has(String(record.candidate.id)),
            },
          })
        if (result.ok) {
          if (member === undefined) return committedLost(result.value.request)
          const tracked = takeTrackedRevision(record.candidate, member)
          if (state.reminders && tracked === state.reminders.revision + 1) {
            state.reminders = { ...state.reminders, revision: tracked }
          }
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

  const panel = Object.freeze({ prompt, seen, reset, resolve, wait, add, cleanup })
  return panel
}

export type ManagedWorktreePanel = ReturnType<typeof createManagedWorktreePanel>
