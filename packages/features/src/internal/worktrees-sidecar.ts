/**
 * Workspace-shared Worktree sidecar vocabulary and a production-agnostic
 * in-memory implementation. Losing this data only loses suggestions and
 * cleanup tracking, never authorization; file persistence belongs to an
 * adapter implementing {@link WorktreeSidecarStore}.
 */

import type { Access, Hash, Id } from '@dsh-plugin-multi-root-workspace/domain'
import type { Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { isHashText, isNonEmptyText } from './contracts.ts'
import {
  WORKTREE_ERROR_CODES,
  type WorktreeAwaitableResult,
  type WorktreeCandidateKind,
} from './worktrees-contract.ts'

export const MAX_TRACKED_WORKTREE_RECORDS = 128
export const MAX_SNOOZED_WORKTREE_KEYS = 64
export const MAX_IGNORED_WORKTREE_KEYS = 128

/** One B/A registration this feature created and still tracks. */
export type WorktreeTrackedRecord = Readonly<{
  memberId: Id
  path: string
  rootAddedAt: string
  proof: Hash
  kind: WorktreeCandidateKind
  access: Access
  decidedAt: number
}>

/** The bounded per-workspace sidecar state. */
export type WorktreeSidecarState = Readonly<{
  tracked: readonly WorktreeTrackedRecord[]
  snoozedUntil?: number
  snoozedKeys?: readonly string[]
  ignoredKeys?: readonly string[]
  seenViewRevision?: string
  disabled?: boolean
}>

/** Injected sidecar persistence port (memory, file or host bridge). */
export interface WorktreeSidecarStore {
  read(primaryKey: string): WorktreeAwaitableResult<WorktreeSidecarState>
  write(primaryKey: string, state: WorktreeSidecarState): WorktreeAwaitableResult<true>
}

export type MemoryWorktreeSidecarStoreOptions = Readonly<{
  maxTracked?: number
  maxSnoozedKeys?: number
  maxIgnoredKeys?: number
}>

export function emptyWorktreeSidecarState(): WorktreeSidecarState {
  return { tracked: [] }
}

function isAccess(value: unknown): value is Access {
  return value === 'inherit' || value === 'read-only' || value === 'read-write'
}

function cloneTracked(record: WorktreeTrackedRecord): WorktreeTrackedRecord {
  return {
    memberId: record.memberId,
    path: record.path,
    rootAddedAt: record.rootAddedAt,
    proof: record.proof,
    kind: record.kind,
    access: record.access,
    decidedAt: record.decidedAt,
  }
}

function cloneState(state: WorktreeSidecarState): WorktreeSidecarState {
  return {
    tracked: state.tracked.map(cloneTracked),
    ...(state.snoozedUntil === undefined ? {} : { snoozedUntil: state.snoozedUntil }),
    ...(state.snoozedKeys === undefined ? {} : { snoozedKeys: [...state.snoozedKeys] }),
    ...(state.ignoredKeys === undefined ? {} : { ignoredKeys: [...state.ignoredKeys] }),
    ...(state.seenViewRevision === undefined ? {} : { seenViewRevision: state.seenViewRevision }),
    ...(state.disabled === undefined ? {} : { disabled: state.disabled }),
  }
}

function sanitizeStringList(value: unknown, max: number): Result<readonly string[] | undefined> {
  if (value === undefined) return ok(undefined)
  if (!Array.isArray(value) || value.some(item => !isNonEmptyText(item))) {
    return fail(WORKTREE_ERROR_CODES.sidecarInvalid, 'sidecar key lists must contain non-empty strings')
  }
  if (value.length > max) {
    return fail(WORKTREE_ERROR_CODES.sidecarLimit, `sidecar key list exceeds the bound of ${max}`)
  }
  return ok([...value as string[]])
}

function sanitizeState(
  value: WorktreeSidecarState,
  limits: { maxTracked: number; maxSnoozedKeys: number; maxIgnoredKeys: number },
): Result<WorktreeSidecarState> {
  const record = value as unknown
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return fail(WORKTREE_ERROR_CODES.sidecarInvalid, 'sidecar state must be an object')
  }
  const state = record as Record<string, unknown>
  if (!Array.isArray(state.tracked)) {
    return fail(WORKTREE_ERROR_CODES.sidecarInvalid, 'sidecar.tracked must be an array')
  }
  if (state.tracked.length > limits.maxTracked) {
    return fail(WORKTREE_ERROR_CODES.sidecarLimit, `sidecar.tracked exceeds the bound of ${limits.maxTracked}`)
  }
  const tracked: WorktreeTrackedRecord[] = []
  for (let index = 0; index < state.tracked.length; index += 1) {
    const raw = state.tracked[index]
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return fail(WORKTREE_ERROR_CODES.sidecarInvalid, `sidecar.tracked[${index}] must be an object`)
    }
    const item = raw as Record<string, unknown>
    if (!isNonEmptyText(item.memberId) || !isNonEmptyText(item.path) || !isNonEmptyText(item.rootAddedAt)) {
      return fail(WORKTREE_ERROR_CODES.sidecarInvalid, `sidecar.tracked[${index}] is incomplete`)
    }
    if (!isHashText(item.proof)) {
      return fail(WORKTREE_ERROR_CODES.sidecarInvalid, `sidecar.tracked[${index}].proof is not a sha256 hash`)
    }
    if (item.kind !== 'A' && item.kind !== 'B') {
      return fail(WORKTREE_ERROR_CODES.sidecarInvalid, `sidecar.tracked[${index}].kind is invalid`)
    }
    if (!isAccess(item.access)) {
      return fail(WORKTREE_ERROR_CODES.sidecarInvalid, `sidecar.tracked[${index}].access is invalid`)
    }
    if (typeof item.decidedAt !== 'number' || !Number.isFinite(item.decidedAt) || item.decidedAt < 0) {
      return fail(WORKTREE_ERROR_CODES.sidecarInvalid, `sidecar.tracked[${index}].decidedAt is invalid`)
    }
    tracked.push({
      memberId: item.memberId as Id,
      path: item.path,
      rootAddedAt: item.rootAddedAt,
      proof: item.proof as Hash,
      kind: item.kind,
      access: item.access,
      decidedAt: item.decidedAt,
    })
  }
  const snoozedUntil = state.snoozedUntil
  if (snoozedUntil !== undefined && (typeof snoozedUntil !== 'number' || !Number.isFinite(snoozedUntil) || snoozedUntil < 0)) {
    return fail(WORKTREE_ERROR_CODES.sidecarInvalid, 'sidecar.snoozedUntil is invalid')
  }
  const snoozedKeys = sanitizeStringList(state.snoozedKeys, limits.maxSnoozedKeys)
  if (!snoozedKeys.ok) return snoozedKeys
  const ignoredKeys = sanitizeStringList(state.ignoredKeys, limits.maxIgnoredKeys)
  if (!ignoredKeys.ok) return ignoredKeys
  if (state.seenViewRevision !== undefined && !isNonEmptyText(state.seenViewRevision)) {
    return fail(WORKTREE_ERROR_CODES.sidecarInvalid, 'sidecar.seenViewRevision is invalid')
  }
  if (state.disabled !== undefined && typeof state.disabled !== 'boolean') {
    return fail(WORKTREE_ERROR_CODES.sidecarInvalid, 'sidecar.disabled is invalid')
  }
  return ok({
    tracked,
    ...(snoozedUntil === undefined ? {} : { snoozedUntil: snoozedUntil as number }),
    ...(snoozedKeys.value === undefined ? {} : { snoozedKeys: snoozedKeys.value }),
    ...(ignoredKeys.value === undefined ? {} : { ignoredKeys: ignoredKeys.value }),
    ...(state.seenViewRevision === undefined ? {} : { seenViewRevision: state.seenViewRevision as string }),
    ...(state.disabled === undefined ? {} : { disabled: state.disabled as boolean }),
  })
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback
}

/**
 * Create the in-memory sidecar store. The returned store is shared by whoever
 * holds it and preserves records across disable/re-enable because disabling
 * never deletes or rewrites entries.
 */
export function createMemoryWorktreeSidecarStore(options: MemoryWorktreeSidecarStoreOptions = {}): WorktreeSidecarStore {
  const limits = {
    maxTracked: positiveLimit(options.maxTracked, MAX_TRACKED_WORKTREE_RECORDS),
    maxSnoozedKeys: positiveLimit(options.maxSnoozedKeys, MAX_SNOOZED_WORKTREE_KEYS),
    maxIgnoredKeys: positiveLimit(options.maxIgnoredKeys, MAX_IGNORED_WORKTREE_KEYS),
  }
  const records = new Map<string, WorktreeSidecarState>()
  return {
    read(primaryKey: string): Result<WorktreeSidecarState> {
      const existing = records.get(primaryKey)
      return ok(existing === undefined ? emptyWorktreeSidecarState() : cloneState(existing))
    },
    write(primaryKey: string, state: WorktreeSidecarState): Result<true> {
      const checked = sanitizeState(state, limits)
      if (!checked.ok) return checked
      records.set(primaryKey, cloneState(checked.value))
      return ok(true)
    },
  }
}

/** Clone a sidecar state so callers never mutate another host's snapshot. */
export function cloneWorktreeSidecarState(state: WorktreeSidecarState): WorktreeSidecarState {
  return cloneState(state)
}

/** Bound and deduplicate one tracked record list, keeping the newest entries. */
export function boundTrackedRecords(
  tracked: readonly WorktreeTrackedRecord[],
  max: number = MAX_TRACKED_WORKTREE_RECORDS,
): readonly WorktreeTrackedRecord[] {
  const deduped: WorktreeTrackedRecord[] = []
  for (const record of tracked) {
    const index = deduped.findIndex(item => item.memberId === record.memberId)
    if (index >= 0) deduped.splice(index, 1)
    deduped.push(cloneTracked(record))
  }
  return deduped.length <= max ? deduped : deduped.slice(deduped.length - max)
}
