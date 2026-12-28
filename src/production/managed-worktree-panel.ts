/** Private supervised Worktree prompt bridge: the read-only half of the
 * worktree suggestion contract over the certified discovery port. One
 * bounded `worktreePrompt` per request; every visible candidate must still
 * carry a live candidate-bound guard (`discover.current`), and only opaque
 * prompt ids cross the wire — never a proof or any private checkout fact.
 * `fresh` and every write/reminder operation stay refused until the shared
 * reminder state exists (ADR-0039 §6.3). */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SupervisedWorktreeDiscovery } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import type { GitWorktreeCandidate } from '@dsh-plugin-multi-root-workspace/adapters/git'
import type { Budget, ManagementView, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { pathRelation } from '@dsh-plugin-multi-root-workspace/domain'
import { effectiveRootAccess } from '../contract.ts'
import type { WorktreePromptAnswerView, WorktreePromptView } from '../worktrees-contract.ts'
import { WorktreeError } from '../worktrees/errors.ts'
import { installedAuthority } from './installed-authority.ts'
import { productionPlatform } from './identity.ts'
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

  async function prompt(sessionId: string, signal?: AbortSignal): Promise<WorktreePromptAnswerView> {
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
    try {
      let found: Awaited<ReturnType<SupervisedWorktreeDiscovery>> | undefined
      try { found = await discover(origin.value, budget) } catch { found = undefined }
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
      try { rows = await readInstalledRoots(ctx, origin.value, budget, 'management') } catch { rows = undefined }
      if (!valid() || rows === undefined || !rows.ok) {
        state.records.clear()
        throw stale('worktree root suggestions are stale; retry')
      }
      const mode = live.value.policy.mode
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
        if (pathRelation(candidate.canonical, live.value.primaryRoot, platform) !== 'disjoint') return false
        if (registered.some(path => pathRelation(candidate.canonical, path, platform) !== 'disjoint')) return false
        return discover.current(origin.value, candidate)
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
          : { candidate, origin: origin.value, id: randomUUID() }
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
      const viewRevision = sha256Hex(canonicalJson([[...state.records.values()].map(record => record.id), mode]))
      const prompts: WorktreePromptView[] = [...state.records.values()].map(record => ({
        id: record.id,
        key: String(record.candidate.id),
        kind: record.candidate.kind === 'B' ? 'worktree' : 'main-checkout',
        path: record.candidate.canonical,
        primaryRoot: live.value.primaryRoot,
        access: 'inherit',
        effectiveAccess: effectiveRootAccess('inherit', mode),
        ...(record.candidate.branch === undefined ? {} : { branch: record.candidate.branch }),
        remaining: state.records.size,
        viewRevision,
      }))
      return { prompts, viewRevision }
    } finally {
      state.busy = false
    }
  }

  const panel = Object.freeze({ prompt })
  return panel
}

export type ManagedWorktreePanel = ReturnType<typeof createManagedWorktreePanel>
