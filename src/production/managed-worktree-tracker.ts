/** Durable B tracking for supervised Worktree adds: appends the committed
 * addition to the workspace sidecar from inside the Owner queue, after the
 * receipt's high-water mark, through the private guard `track` callback
 * (ADR-0039 §5), and prunes mappings back to the serialized management view
 * through the private `worktreeSnapshot` consume port (§6.8). The sidecar is
 * NOT authorization data — losing it only degrades the committed root to an
 * ordinary manual one, so any failure emits one fixed sanitized warning and
 * never throws or retries. No read or write happens outside these guarded
 * calls.
 *
 * The tracker is bound once to the exact
 * AuthorityHost at launch and is never placed on the startup controller, the
 * panel, the Host facade or any discovery result, so no client or
 * intermediate can invoke it with fabricated facts.
 */

import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { AuthorityHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { confirmMissing } from '@dsh-plugin-multi-root-workspace/adapters/git'
import { fail, ok, type Budget, type ManagementView, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { existingStoreIdentity } from '../authority/native.ts'
import type { WorktreeRootView } from '../contract.ts'
import { primaryKey, samePath } from '../roots.ts'
import {
  emptySidecar, readSidecar, sidecarPath, SIDECAR_DIRECTORY, writeSidecar,
  type WorktreeMapping, type WorktreeSidecarDocument,
} from '../worktrees/sidecar.ts'
import type { WorktreeAddition, WorktreeCandidate } from './managed-change.ts'
import { applyReminder, projectReminders, type ReminderRequest, type ReminderView } from './managed-worktree-reminders.ts'
import { pathRelation } from '@dsh-plugin-multi-root-workspace/domain'
import { productionPlatform } from './identity.ts'
import { installedAuthority } from './installed-authority.ts'
import { sessionProposalRef } from './managed-session-ids.ts'
import { productionRootContext } from './root-context.ts'
import { managedSessionOrigin, recheckLiveSession, resolveRootLiveSession } from './root-gate.ts'

const WARNING = 'multi-root worktrees: the durable worktree tracking sidecar could not be updated'

type FileIdentity = Readonly<{ dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }>
type AddGuard = Parameters<NonNullable<AuthorityHost['proposeWorktree']>>[1] & { kind: 'add' }
type RemoveGuard = Parameters<NonNullable<AuthorityHost['proposeWorktree']>>[1] & { kind: 'remove' }
type PrimaryProof = Readonly<{ current: () => boolean; recheck: (b: Budget) => Promise<Result<true>> }>
type ManagedWorktreeTracker = Readonly<{
  reminders: (view: ManagementView, candidates: readonly WorktreeCandidate[], request: ReminderRequest,
    held: () => boolean) => Omit<ReminderView, 'epoch'> | undefined
  track: (primary: string, candidate: WorktreeCandidate, addition: WorktreeAddition, rev: string) => void
  reconcile: (view: ManagementView, enabled: () => boolean) => void
  lookup: (primary: string, member: string) => WorktreeMapping | undefined
}>

function createManagedWorktreeTracker(root: string, gen: string): ManagedWorktreeTracker {
  const medium = existingStoreIdentity(root)
  const directory = join(medium.root, SIDECAR_DIRECTORY)
  let pinnedDirectory: { dev: bigint; ino: bigint } | undefined
  const warn = () => console.warn(WARNING)
  const sameMedium = () => {
    try {
      const current = existingStoreIdentity(root)
      return current.id === medium.id && current.root === medium.root
    } catch {
      return false
    }
  }
  const stat = (path: string) => {
    try {
      return lstatSync(path, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  const fileIdentity = (info: { dev: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }): FileIdentity =>
    ({ dev: info.dev, ino: info.ino, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs, size: info.size })
  const sameIdentity = (left: FileIdentity, right: FileIdentity) =>
    left.dev === right.dev && left.ino === right.ino && left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs && left.size === right.size
  const fileAcceptable = (info: { isFile(): boolean; isSymbolicLink(): boolean; nlink: bigint }) =>
    info.isFile() && !info.isSymbolicLink() && info.nlink === 1n

  /** Shared file access: one sidecar document read + conditional atomic
   * rewrite under the pinned medium and pinned directory identity. `change`
   * returns the next document, or `undefined` for a no-op (warn() inside it
   * turns the no-op into a refusal). With `create: false` an absent
   * directory or file returns silently — no mkdir, no empty write. */
  const update = (primary: string, create: boolean, gate: (() => boolean) | undefined,
    change: (doc: WorktreeSidecarDocument) => WorktreeSidecarDocument | undefined,
    onStableRead?: () => void,
    delivered?: (document: WorktreeSidecarDocument) => void): void => {
    try {
      if (!sameMedium()) return warn()
      const key = primaryKey(primary)
      const target = sidecarPath(directory, key)
      const absent = () => {
        if (delivered && sameMedium() && gate?.()) delivered(emptySidecar(key, primary))
      }
      let dirInfo = stat(directory)
      if (dirInfo === undefined && pinnedDirectory !== undefined) return warn()
      if (dirInfo === undefined) {
        if (!create) return absent()
        // A racing creator (EEXIST) is not trusted: the directory identity
        // is pinned on first sight and every later call must observe the
        // SAME directory, including refusing its disappearance.
        try {
          mkdirSync(directory, { mode: 0o700 })
          dirInfo = stat(directory)
        } catch {
          return warn()
        }
      }
      if (dirInfo === undefined || !dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return warn()
      const dirId = { dev: dirInfo.dev, ino: dirInfo.ino }
      if (pinnedDirectory === undefined) pinnedDirectory = dirId
      else if (pinnedDirectory.dev !== dirId.dev || pinnedDirectory.ino !== dirId.ino) return warn()
      const fileInfo = stat(target)
      if (fileInfo === undefined && !create) return absent()
      if (fileInfo !== undefined && !fileAcceptable(fileInfo)) return warn()
      const pinned = fileInfo === undefined ? undefined : fileIdentity(fileInfo)
      const result = readSidecar(directory, key, primary)
      if (!result.ok || primaryKey(result.document.primaryRoot) !== key) return warn()
      const document = result.document
      if (!Number.isSafeInteger(document.revision) || document.revision < 0) return warn()
      const changed = change(document)
      if (changed === undefined && onStableRead === undefined && !delivered) return
      // Recheck medium, directory and file identity before the write (or a
      // stable read): the document just read must still be the same file in
      // the same place, and the caller's original condition must still hold.
      if (!sameMedium() || (gate !== undefined && !gate())) return warn()
      const dirNow = stat(directory)
      if (dirNow === undefined || dirNow.dev !== dirId.dev || dirNow.ino !== dirId.ino) return warn()
      const fileNow = stat(target)
      if (fileNow !== undefined && !fileAcceptable(fileNow)) return warn()
      if (pinned === undefined ? fileNow !== undefined
        : fileNow === undefined || !sameIdentity(pinned, fileIdentity(fileNow))) {
        return warn()
      }
      if (changed === undefined) {
        if (result.exists) onStableRead?.()
        delivered?.(document)
        return
      }
      writeSidecar(directory, key, changed)
      delivered?.(changed)
    } catch {
      warn()
    }
  }

  const track: ManagedWorktreeTracker['track'] = (primary, candidate, addition, rev) => {
    const adminId = candidate.adminId
    const commonDir = candidate.commonDir
    if (candidate.kind !== 'B' || typeof adminId !== 'string' || adminId.length === 0
      || typeof commonDir !== 'string' || addition.path !== candidate.canonical
      || !Number.isSafeInteger(Number(rev))) {
      return warn()
    }
    let written: WorktreeSidecarDocument | undefined
    update(primary, true, undefined, document => {
      const revision = document.revision + 1
      if (!Number.isSafeInteger(revision)
        || document.worktreeRoots.some(mapping => mapping.rootId === addition.memberId)) {
        warn()
        return undefined
      }
      const mapping: WorktreeMapping = {
        rootId: addition.memberId,
        adminId,
        common: commonDir,
        path: addition.path,
        rootAddedAt: addition.addedAt,
        addedAt: new Date().toISOString(),
        mapRevision: revision,
        registryEpoch: gen,
        registryRevision: Number(rev),
      }
      written = {
        ...document,
        revision,
        ignored: document.ignored.filter(entry => entry.key !== String(candidate.id) && !samePath(entry.path, addition.path)),
        worktreeRoots: [...document.worktreeRoots, mapping],
      }
      return written
    }, undefined, document => {
      if (document === written) trackedRevisions.set(candidate, { member: addition.memberId, revision: document.revision })
    })
  }

  /**
   * Prune tracked mappings back to the serialized management view: a mapping
   * survives only while an exact member row still carries the same path and
   * `addedAt` it was created with. Retained mappings from an older registry
   * epoch are rebound to the current generation and revision under a new
   * mapRevision; unchanged same-epoch mappings and a no-change document are
   * left alone. Members missing from the view drop their mapping; no client
   * list ever participates. Ignored/snooze data is untouched.
   */
  const reconcile: ManagedWorktreeTracker['reconcile'] = (view, enabled) => {
    if (String(view.version.gen) !== gen) return warn()
    const rev = Number(view.version.rev)
    if (!Number.isSafeInteger(rev)) return warn()
    update(view.key.primarySpelling, false, enabled, document => {
      const revision = document.revision + 1
      if (!Number.isSafeInteger(revision)) {
        warn()
        return undefined
      }
      let changed = false
      const worktreeRoots = document.worktreeRoots.flatMap(mapping => {
        const row = view.rows.find(candidate => candidate.member.id === mapping.rootId)
        if (row === undefined || row.path !== mapping.path || row.addedAt !== mapping.rootAddedAt) {
          changed = true
          return []
        }
        // Same registry epoch keeps the ORIGINAL receipt attribution —
        // unrelated commits must not rewrite it.
        if (mapping.registryEpoch === gen) return [mapping]
        changed = true
        return [{ ...mapping, registryEpoch: gen, registryRevision: rev, mapRevision: revision }]
      })
      if (!changed) return undefined
      return { ...document, revision, worktreeRoots }
    })
  }

  /**
   * Read-only mapping lookup through the same guarded file access: exactly
   * one matching mapping carrying a valid positive `mapRevision` inside the
   * document revision, a nonempty `adminId` and the bound registry epoch.
   * The document is published only after the medium, directory and file
   * identity rechecks prove it still sits where it was read — anything
   * else (absent, duplicated, malformed or unstable) returns `undefined`.
   */
  const lookup: ManagedWorktreeTracker['lookup'] = (primary, member) => {
    let found: WorktreeMapping | undefined
    let stable = false
    update(primary, false, undefined, document => {
      const matches = document.worktreeRoots.filter(entry => entry.rootId === member)
      if (matches.length !== 1) return undefined
      const entry = matches[0]!
      if (!Number.isSafeInteger(entry.mapRevision) || entry.mapRevision <= 0 ||
        entry.mapRevision > document.revision || typeof entry.adminId !== 'string' ||
        entry.adminId.length === 0 || entry.registryEpoch !== gen) {
        return undefined
      }
      found = entry
      return undefined
    }, () => { stable = true })
    return stable && found !== undefined ? Object.freeze({ ...found }) : undefined
  }

  const reminders: ManagedWorktreeTracker['reminders'] = (view, candidates, request, held) => {
    if (String(view.version.gen) !== gen || !held()) return undefined
    const now = Date.now()
    let written: WorktreeSidecarDocument | undefined
    let answer: Omit<ReminderView, 'epoch'> | undefined
    const write = request.op !== 'read'
    update(view.key.primarySpelling, write && request.revision === 0, held, document => {
      if (!write || !held()) return undefined
      written = applyReminder(document, candidates, request, now)
      return written
    }, undefined, document => {
      if (held() && (!write || document === written)) {
        answer = projectReminders(document, candidates, now)
      }
    })
    return answer
  }

  return Object.freeze({ track, reconcile, lookup, reminders })
}

// The post-commit hook is the only place that can attribute a sidecar
// revision to this exact B addition. Never infer it from a later read.
const trackedRevisions = new WeakMap<WorktreeCandidate, { member: string; revision: number }>()

export function takeTrackedRevision(candidate: WorktreeCandidate, member: string): number | undefined {
  const tracked = trackedRevisions.get(candidate)
  trackedRevisions.delete(candidate)
  return tracked?.member === member ? tracked.revision : undefined
}

const trackers = new WeakMap<AuthorityHost, ManagedWorktreeTracker>()

/** Run only from the existing Owner guard recheck. Re-entering the queue
 * via the reminder RPC here would deadlock. The captured currency check
 * pins the original connection, switch epoch, session and request budget.
 * Keep current() unchanged: the post-commit B hook advances the revision
 * before the committed addition is collected. */
export function guardReminderRevision(host: AuthorityHost, view: ManagementView, guard: AddGuard,
  expected: Readonly<{ revision: number; current: () => boolean }>,
): AddGuard {
  const tracker = trackers.get(host)
  const { revision, current } = expected
  return Object.freeze({
    ...guard,
    async recheck(budget: Budget) {
      const checked = await guard.recheck(budget)
      if (!checked.ok) return checked
      const held = () => host.role === 'owner' && trackers.get(host) === tracker && current() &&
        guard.current() && !budget.signal.aborted && performance.now() < budget.deadlineMonoMs
      if (!tracker || !held() ||
        tracker.reminders(view, [], { op: 'read', candidates: [] }, held)?.revision !== revision || !held()) {
        return fail<never>('plan-mismatch', 'the worktree reminder changed before admission')
      }
      return checked
    },
  })
}

/** Bind the private tracker to the exact AuthorityHost, once, at launch. */
export function bindManagedWorktreeTracker(host: AuthorityHost, root: string): void {
  if (trackers.has(host)) throw new Error('multi-root worktrees: tracker already bound')
  trackers.set(host, createManagedWorktreeTracker(root, String(host.generation)))
}

/**
 * Wrap one issued add guard with the durable-tracking callback for this
 * Host, or return `undefined` when no tracker was bound. `current` is the
 * caller's own liveness (attachment + connection); the callback runs only
 * while both it and the ORIGINAL guard's currency hold.
 */
export function trackedWorktreeGuard(
  host: AuthorityHost,
  primary: string,
  candidate: WorktreeCandidate,
  guard: AddGuard,
  current: () => boolean,
): AddGuard | undefined {
  const tracker = trackers.get(host)
  if (tracker === undefined) return undefined
  return Object.freeze({
    ...guard,
    track: (addition: WorktreeAddition, rev: string) => {
      if (current() && guard.current()) tracker.track(primary, candidate, addition, rev)
    },
  }) as AddGuard
}

/**
 * Run `consume` on the Owner's own serialized management view, once, inside
 * the private `worktreeSnapshot` consume port and ONLY while every original
 * guard still holds: the same startup, host, controller, connection, live
 * session, proposal binding, captured switch check, admitted primary proof
 * and budget. Called from the explicit managed `list` path and from the
 * supervised cleanup, and for reminder reads and explicit changes. The
 * snapshot read succeeds whether or not the consume ran; nothing about the
 * sidecar crosses back to the caller.
 */
async function orderedWorktrees<T>(
  ctx: Context, ref: OriginRef, budget: Budget,
  consume: (view: ManagementView, tracker: ManagedWorktreeTracker, proof: PrimaryProof, held: () => boolean) => T,
  checks: readonly AddGuard[] = [],
): Promise<T | undefined> {
  const startup = installedAuthority(ctx)
  const host = startup?.host
  const controller = startup?.management
  const discover = controller?.discoverWorktrees
  const snapshot = host?.worktreeSnapshot
  const tracker = host === undefined ? undefined : trackers.get(host)
  const live = ref === undefined ? undefined : resolveRootLiveSession(ctx, ref)
  const connected = host?.captureConnection()
  // The switch check is captured ONCE before any await; a captured check is
  // bound to its epoch and is never recaptured inside this call.
  const enabled = discover?.captureEnabled()
  if (startup === undefined || host === undefined || controller === undefined || discover === undefined ||
    snapshot === undefined || tracker === undefined || live === undefined || !live.ok ||
    connected === undefined || enabled === undefined || startup.retired) {
    return
  }
  const root = productionRootContext(ctx)
  const origin = managedSessionOrigin(root, live.value)
  const valid = () => installedAuthority(ctx) === startup && !startup.retired && startup.host === host &&
    startup.management === controller && controller.discoverWorktrees === discover &&
    host.businessReady && connected() && trackers.get(host) === tracker &&
    host.worktreeSnapshot === snapshot && enabled() &&
    recheckLiveSession(ctx, live.value).ok &&
    sessionProposalRef(host, ref).ok && !budget.signal.aborted && performance.now() < budget.deadlineMonoMs
  if (!valid()) return
  // Admit the primary checkout itself: consuming while the primary is
  // inactive would silently rewrite the durable record (ADR-0039 §6.8).
  const primary = await discover.primary(ref, budget)
  if (!primary.ok || !valid() || !primary.value.current()) return undefined
  const proof = primary.value
  try {
    let observed: T | undefined
    const result = await snapshot(origin, budget, async b => {
      const admitted = await proof.recheck(b)
      if (!admitted.ok) return admitted
      for (const check of checks) {
        if (!valid() || !check.current()) return fail('stale-authorization', 'expired reminder')
        const checked = await check.recheck(b)
        if (!checked.ok) return checked
      }
      return admitted
    }, view => {
      const held = () => valid() && proof.current() && checks.every(check => check.current())
      if (held()) observed = consume(view, tracker, proof, held)
    })
    if (!result.ok || !valid() || !proof.current()) return undefined
    return observed
  } catch {
    // The sidecar is not authorization data: a failed snapshot can never
    // fail the management list that triggered it.
    return undefined
  }
}

/**
 * Prune the durable sidecar back to the Owner's own serialized management
 * view, then project cleanup-eligible badges for the panel's list. Called
 * only from the explicit managed `list` path — never from a fresh
 * worktreePrompt — and only while every original guard still holds.
 *
 * Inside the snapshot consume the reconcile runs as before and only exact
 * `missing` rows pay a stable `tracker.lookup` — path, `rootAddedAt` and
 * bound epoch must all match. Outside the queue each candidate must still
 * be observed missing (`confirmMissing`) under the original hold and
 * budget before a badge is minted. The returned closure refuses unless the
 * caller's final view deep-equals the consumed one and the hold still
 * stands — it implies no path authority and no removal.
 */
export async function reconcileManagedWorktrees(
  ctx: Context, ref: OriginRef, budget: Budget,
): Promise<(
  (final: ManagementView) => { badges: Map<string, WorktreeRootView>; cleanupCount: number } | undefined
) | undefined> {
  const observed = await orderedWorktrees(ctx, ref, budget, (view, tracker, _proof, held) => {
    tracker.reconcile(view, held)
    const rows: { row: ManagementView['rows'][number]; mapping: WorktreeMapping }[] = []
    for (const row of view.rows) {
      if (row.member.state !== 'missing') continue
      const mapping = tracker.lookup(view.key.primarySpelling, row.member.id)
      if (mapping === undefined || mapping.path !== row.path || mapping.rootAddedAt !== row.addedAt) continue
      rows.push({ row, mapping })
    }
    return { view, held, rows }
  })
  if (observed === undefined) return undefined
  const { view, held, rows } = observed
  const badges = new Map<string, WorktreeRootView>()
  const live = () => held() && !budget.signal.aborted && performance.now() < budget.deadlineMonoMs
  for (const { row, mapping } of rows) {
    if (!live()) return undefined
    let missing: Result<boolean>
    try {
      missing = await confirmMissing(row.path, { canonical: row.path })
    } catch {
      return undefined
    }
    if (!live()) return undefined
    if (missing.ok && missing.value === true) {
      badges.set(row.member.id, Object.freeze({
        adminId: mapping.adminId, path: row.path,
        state: 'directory-missing' as const, cleanupEligible: true,
      }))
    }
  }
  return (final: ManagementView) => {
    if (!held() || !isDeepStrictEqual(final, view)) return undefined
    return { badges, cleanupCount: badges.size }
  }
}

/**
 * Resolve one explicit supervised cleanup target for `member` (ADR-0039
 * §6.4/6.8, INV-WORKTREE-007): the serialized management row must still
 * name the exact member id as `missing`, and the durable mapping must still
 * carry the same path and `rootAddedAt`. The returned frozen remove guard
 * pins the row's path/addedAt/incarnation; its `current` is the consume's
 * hold, and its `recheck` — run only inside the Owner queue at submit —
 * requires the hold and the admitted primary proof, an observed-missing
 * checkout path, and a sidecar mapping still deep-equal to the captured
 * one. No row, no mapping, or any drift yields `undefined`.
 */
export async function cleanupTarget(
  ctx: Context, ref: OriginRef, member: string, budget: Budget,
): Promise<Readonly<{ view: ManagementView; guard: RemoveGuard }> | undefined> {
  return await orderedWorktrees(ctx, ref, budget, (view, tracker, proof, held) => {
    const row = view.rows.find(candidate => candidate.member.id === member && candidate.member.state === 'missing')
    if (row === undefined) return undefined
    const primary = view.key.primarySpelling
    const captured = tracker.lookup(primary, member)
    if (captured === undefined || captured.path !== row.path || captured.rootAddedAt !== row.addedAt) return undefined
    const guard = Object.freeze({
      kind: 'remove' as const,
      member: row.member.id,
      path: row.path,
      addedAt: row.addedAt,
      incarnation: row.incarnation,
      current: held,
      async recheck(b: Budget): Promise<Result<true>> {
        const hold = () => held() && !b.signal.aborted && performance.now() < b.deadlineMonoMs
        if (!hold()) return fail('plan-mismatch', 'the worktree cleanup guard expired')
        const active = await proof.recheck(b)
        if (!hold() || !active.ok || active.value !== true) {
          return fail('plan-mismatch', 'the worktree cleanup primary proof is stale')
        }
        const missing = await confirmMissing(row.path, { canonical: row.path })
        if (!hold() || !missing.ok || missing.value !== true) {
          return fail('plan-mismatch', 'the tracked checkout is no longer missing')
        }
        const current = tracker.lookup(primary, member)
        if (!hold() || current === undefined || !isDeepStrictEqual(current, captured)) {
          return fail('plan-mismatch', 'the tracked cleanup mapping changed')
        }
        return ok(true as const)
      },
    })
    return Object.freeze({ view, guard })
  })
}


/** Only the authenticated Owner queue may supply this view and these verified candidates. */
export function consumeManagedReminders(host: AuthorityHost, view: ManagementView,
  candidates: readonly WorktreeCandidate[], request: ReminderRequest, held: () => boolean,
): Omit<ReminderView, 'epoch'> | undefined {
  if (host.role !== 'owner' || !held() || candidates.length !== request.candidates.length ||
    new Set(candidates.map(row => row.id)).size !== candidates.length ||
    (request.op === 'reset' && candidates.length !== 0) ||
    (request.op !== 'read' && request.op !== 'reset' && !candidates.length)) return undefined
  const roots = [view.key.primarySpelling, ...view.rows.map(row => row.path)]
  const platform = productionPlatform()
  if (!candidates.every((candidate, index) => candidate.id === request.candidates[index]?.id &&
    candidate.proof === request.candidates[index]?.proof &&
    roots.every(root => pathRelation(candidate.canonical, root, platform) === 'disjoint'))) return undefined
  return trackers.get(host)?.reminders(view, candidates, request, held)
}

/** Local Owner adapter until the trusted distribution port is mounted. */
export async function localReminders(ctx: Context, host: AuthorityHost, ref: OriginRef, budget: Budget,
  rows: readonly { candidate: WorktreeCandidate; origin: OriginRef }[], request: ReminderRequest,
  epoch: string, current: () => boolean,
): Promise<ReminderView | undefined> {
  const discover = installedAuthority(ctx)?.management?.discoverWorktrees
  if (!discover || host.role !== 'owner' || !current() || (request.op !== 'read' && request.epoch !== epoch)) return
  const checks: AddGuard[] = []
  if (request.op !== 'read') {
    for (const row of rows) {
      const guard = discover.guard(row.origin, row.candidate)
      if (!guard.ok) return
      checks.push(guard.value)
    }
  }
  const answer = await orderedWorktrees(ctx, ref, budget, (view, _tracker, _proof, held) =>
    consumeManagedReminders(host, view, rows.map(row => row.candidate), request, () =>
      current() && held() && (request.op !== 'read' || rows.every(row => discover.current(row.origin, row.candidate)))), checks)
  return answer && current() ? { ...answer, epoch } : undefined
}
