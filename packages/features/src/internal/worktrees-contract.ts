/**
 * Wire and display contract for the S6-5C Worktree feature entry.
 *
 * This module is universal: it depends only on the shared domain/application
 * vocabulary and the feature contract helpers. It never imports `node:*`,
 * another feature entry, or host code, and it never authorizes anything.
 */

import type { Access, EffectiveAccess, Hash, Id, Mode, Platform, SessionMode, WorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import type { Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { hasOnlyKeys, isHashText, isNonEmptyText, isRecord } from './contracts.ts'

/** Endpoint names relative to the panel channel. */
export const WORKTREE_ENDPOINTS = [
  'worktreePrompt',
  'worktreePromptWait',
  'worktreePromptResolve',
  'worktreeCleanup',
  'worktreeList',
] as const

export type WorktreeEndpoint = (typeof WORKTREE_ENDPOINTS)[number]

/** Every refusal/error code emitted by this feature. */
export const WORKTREE_ERROR_CODES = {
  notEnabled: 'worktree/not-enabled',
  unavailable: 'worktree/unavailable',
  badRequest: 'worktree/bad-request',
  promptStale: 'worktree/prompt-stale',
  notEligible: 'worktree/not-eligible',
  sessionStale: 'worktree/session-stale',
  cancelled: 'worktree/cancelled',
  timeout: 'worktree/timeout',
  inactive: 'worktree/inactive',
  invalidAlias: 'worktree/invalid-alias',
  aliasTaken: 'worktree/alias-taken',
  sidecarLimit: 'worktree/sidecar-limit',
  sidecarInvalid: 'worktree/sidecar-invalid',
} as const

export type WorktreeErrorCode = (typeof WORKTREE_ERROR_CODES)[keyof typeof WORKTREE_ERROR_CODES]

/** User-visible risk disclosures shown before destructive or ambiguous actions. */
export const WORKTREE_RISK_DISCLOSURES = {
  /** Cleanup warning: a new directory at the same path can inherit old authorization. */
  pathReuse: 'A new directory created at this same path could inherit the old root authorization; only clean up paths you know are gone.',
  /** Main-checkout ambiguity: the displayed path may be the store parent directory. */
  mainCheckoutAmbiguous: 'The main checkout path shown may be the parent directory of the Git store rather than the checkout itself; confirm exactly the path displayed.',
} as const

/** Shared maybe-async result helper used by injected ports. */
export type WorktreeAwaitableResult<T> = Result<T> | Promise<Result<T>>

/** The two candidate classes: A main checkout, B linked worktree. */
export type WorktreeCandidateKind = 'A' | 'B'

/** The reminder delays the UI offers. Host converts them with its own clock. */
export type WorktreeSnoozeMode = 'until-new-worktree' | '7d' | '30d'

/** One reminder choice; only ids/modes ever cross the wire. */
export type WorktreeSnoozeChoice = Readonly<{ mode: WorktreeSnoozeMode }>

/** One row's selected access. */
export type WorktreeAccessEntry = Readonly<{ id: string; access: Access }>

/**
 * One proved worktree candidate from the injected Git inventory port.
 *
 * `proof` is the inventory's immutable metadata identity; `common` plus the
 * optional admin fields bind the candidate to the common/admin it was
 * enumerated from. `ambiguousPath` marks the main-checkout A path whose
 * displayed directory may only be the parent store directory.
 */
export type WorktreeCandidate = Readonly<{
  id: string
  kind: WorktreeCandidateKind
  path: string
  canonicalPath: string
  proof: Hash
  common: string
  access: Access
  ambiguousPath: boolean
  indexPath?: string
  adminId?: string
  adminGitdir?: string
  adminHead?: string
  commonHead?: string
  branch?: string
  ambiguousLabel?: string
}>

/** One visible prompt row as the Toast/Dialog renders it. */
export type WorktreePrompt = Readonly<{
  id: string
  candidateId: string
  kind: WorktreeCandidateKind
  path: string
  canonicalPath: string
  primaryRoot: string
  access: Access
  effectiveAccess: EffectiveAccess
  proof: Hash
  remaining: number
  viewRevision: string
  ambiguousPath: boolean
  disclosures: readonly string[]
  branch?: string
  ambiguousLabel?: string
}>

/** One cleanup-plan row. Only B-class tracked roots are planned. */
export type WorktreeCleanupEntry = Readonly<{
  memberId: Id
  path: string
  kind: 'B'
  eligible: boolean
  reason?: string
}>

/** Cleanup plan/list projection exposed in every view before any action. */
export type WorktreeCleanupPlan = Readonly<{
  entries: readonly WorktreeCleanupEntry[]
  eligibleRootIds: readonly Id[]
  disclosure: string
  disclosures: readonly string[]
}>

/** The read-only view returned by activation/list/prompt queries. */
export type WorktreeView = Readonly<{
  enabled: boolean
  status: 'active' | 'inactive' | 'unactivated' | 'lost'
  sessionId: Id
  viewRevision: string
  seenViewRevision: string
  prompts: readonly WorktreePrompt[]
  cleanup: WorktreeCleanupPlan
}>

/**
 * The strict long-poll result. Every branch is bounded; no branch carries a
 * retry hint or a second ambiguous status.
 */
export type WorktreeWaitResult =
  | Readonly<{ status: 'prompt'; prompts: readonly WorktreePrompt[]; viewRevision: string }>
  | Readonly<{ status: 'unactivated'; viewRevision: string }>
  | Readonly<{ status: 'lost'; viewRevision: string }>
  | Readonly<{ status: 'timeout'; viewRevision: string }>

export type WorktreeResolvedStatus = 'added' | 'dismissed' | 'snoozed'

export type WorktreeResolved = Readonly<{
  id: string
  status: WorktreeResolvedStatus
  memberId?: Id
  path?: string
  kind?: WorktreeCandidateKind
  access?: Access
}>

export type WorktreeSkipped = Readonly<{
  id: string
  code: string
  reason?: string
}>

export type WorktreeResolveAnswer = Readonly<{
  viewRevision: string
  prompts: readonly WorktreePrompt[]
  resolved: readonly WorktreeResolved[]
  skipped: readonly WorktreeSkipped[]
}>

export type WorktreeCleanupSkipped = Readonly<{
  rootId: string
  code: string
  reason?: string
}>

export type WorktreeCleanupAnswer = Readonly<{
  removed: readonly string[]
  skipped: readonly WorktreeCleanupSkipped[]
  disclosure: string
  view: WorktreeView
}>

/** One row in the explicit confirmation dialog (never automatic). */
export type WorktreeConfirmationRow = Readonly<{
  id: string
  candidateId: string
  kind: WorktreeCandidateKind
  path: string
  canonicalPath: string
  access: Access
  accessOptions: readonly Access[]
  effectiveAccess: EffectiveAccess
  ambiguousPath: boolean
  disclosures: readonly string[]
}>

export type WorktreeConfirmation = Readonly<{
  sessionId: Id
  viewRevision: string
  rows: readonly WorktreeConfirmationRow[]
  disclosures: readonly string[]
}>

/** Endpoint-specific strict request shapes. No path field exists anywhere. */
export type WorktreeListRequest = Readonly<{
  endpoint: 'worktreeList'
  sessionId: Id
}>

export type WorktreePromptRequest = Readonly<{
  endpoint: 'worktreePrompt'
  sessionId: Id
  fresh?: boolean
}>

export type WorktreePromptWaitRequest = Readonly<{
  endpoint: 'worktreePromptWait'
  sessionId: Id
  seenViewRevision?: string
}>

export type WorktreeRequestAction = 'add' | 'dismiss' | 'snooze'

export type WorktreePromptResolveRequest = Readonly<{
  endpoint: 'worktreePromptResolve'
  sessionId: Id
  promptIds: readonly string[]
  action: WorktreeRequestAction
  access?: Access
  accesses?: readonly WorktreeAccessEntry[]
  dontRemind?: boolean
  snooze?: WorktreeSnoozeChoice
  seenViewRevision?: string
}>

export type WorktreeCleanupRequest = Readonly<{
  endpoint: 'worktreeCleanup'
  sessionId: Id
  rootIds: readonly string[]
}>

export type WorktreeRequest =
  | WorktreeListRequest
  | WorktreePromptRequest
  | WorktreePromptWaitRequest
  | WorktreePromptResolveRequest
  | WorktreeCleanupRequest

export type WorktreeResponse =
  | WorktreeView
  | WorktreeWaitResult
  | WorktreeResolveAnswer
  | WorktreeCleanupAnswer

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function isAccess(value: unknown): value is Access {
  return value === 'inherit' || value === 'read-only' || value === 'read-write'
}

function isEffectiveAccess(value: unknown): value is EffectiveAccess {
  return value === 'read-only' || value === 'read-write' || value === 'full-access' || value === 'unavailable'
}

function isCandidateKind(value: unknown): value is 'A' | 'B' {
  return value === 'A' || value === 'B'
}

function isSnoozeMode(value: unknown): value is WorktreeSnoozeMode {
  return value === 'until-new-worktree' || value === '7d' || value === '30d'
}

function checkUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], endpoint: string): Result<true> {
  if (!hasOnlyKeys(value, allowed)) {
    const extra = Object.keys(value).find(key => !allowed.includes(key))
    return fail(WORKTREE_ERROR_CODES.badRequest, `"${extra ?? 'unknown'}" does not belong to ${endpoint}`)
  }
  return ok(true)
}

function nonEmptyStringArray(
  value: unknown,
  options: { min: number; max: number; unique: boolean; field: string },
): Result<readonly string[]> {
  if (!Array.isArray(value) || value.some(item => !isNonEmptyText(item))) {
    return fail(WORKTREE_ERROR_CODES.badRequest, `${options.field} must be an array of non-empty strings`)
  }
  if (value.length < options.min || value.length > options.max) {
    return fail(WORKTREE_ERROR_CODES.badRequest, `${options.field} must contain between ${options.min} and ${options.max} entries`)
  }
  if (options.unique && new Set(value).size !== value.length) {
    return fail(WORKTREE_ERROR_CODES.badRequest, `${options.field} must be unique`)
  }
  return ok(value as string[])
}

function parseSnooze(value: unknown): Result<WorktreeSnoozeChoice> {
  const record = recordOf(value)
  if (record === undefined) return fail(WORKTREE_ERROR_CODES.badRequest, 'snooze must be an object with a mode')
  if (!hasOnlyKeys(record, ['mode'])) return fail(WORKTREE_ERROR_CODES.badRequest, 'snooze accepts only the mode field')
  if (!isSnoozeMode(record.mode)) return fail(WORKTREE_ERROR_CODES.badRequest, 'snooze.mode is not a supported reminder delay')
  return ok({ mode: record.mode })
}

function parseSessionId(record: Record<string, unknown>): Result<Id> {
  if (!isNonEmptyText(record.sessionId)) {
    return fail(WORKTREE_ERROR_CODES.badRequest, 'sessionId must be a non-empty string')
  }
  return ok(record.sessionId as Id)
}

/**
 * Parse and strictly validate one endpoint request. Unknown fields, paths,
 * grants and fields that belong to another endpoint are refused before any
 * Host work begins.
 */
export function parseWorktreeRequest(endpoint: string, raw: unknown): Result<WorktreeRequest> {
  if (!(WORKTREE_ENDPOINTS as readonly string[]).includes(endpoint)) {
    return fail(WORKTREE_ERROR_CODES.badRequest, `unknown worktree endpoint "${endpoint}"`)
  }
  const record = recordOf(raw)
  if (record === undefined) return fail(WORKTREE_ERROR_CODES.badRequest, 'the request body must be an object')

  switch (endpoint as WorktreeEndpoint) {
    case 'worktreeList': {
      const keys = checkUnknownKeys(record, ['sessionId'], endpoint)
      if (!keys.ok) return keys
      const sessionId = parseSessionId(record)
      if (!sessionId.ok) return sessionId
      return ok({ endpoint: 'worktreeList', sessionId: sessionId.value })
    }
    case 'worktreePrompt': {
      const keys = checkUnknownKeys(record, ['sessionId', 'fresh'], endpoint)
      if (!keys.ok) return keys
      const sessionId = parseSessionId(record)
      if (!sessionId.ok) return sessionId
      if (record.fresh !== undefined && typeof record.fresh !== 'boolean') {
        return fail(WORKTREE_ERROR_CODES.badRequest, 'fresh must be a boolean')
      }
      return ok({
        endpoint: 'worktreePrompt',
        sessionId: sessionId.value,
        ...(record.fresh === undefined ? {} : { fresh: record.fresh }),
      })
    }
    case 'worktreePromptWait': {
      const keys = checkUnknownKeys(record, ['sessionId', 'seenViewRevision'], endpoint)
      if (!keys.ok) return keys
      const sessionId = parseSessionId(record)
      if (!sessionId.ok) return sessionId
      if (record.seenViewRevision !== undefined && !isNonEmptyText(record.seenViewRevision)) {
        return fail(WORKTREE_ERROR_CODES.badRequest, 'seenViewRevision must be a non-empty string')
      }
      return ok({
        endpoint: 'worktreePromptWait',
        sessionId: sessionId.value,
        ...(record.seenViewRevision === undefined ? {} : { seenViewRevision: record.seenViewRevision }),
      })
    }
    case 'worktreePromptResolve': {
      const keys = checkUnknownKeys(
        record,
        ['sessionId', 'promptIds', 'action', 'access', 'accesses', 'dontRemind', 'snooze', 'seenViewRevision'],
        endpoint,
      )
      if (!keys.ok) return keys
      const sessionId = parseSessionId(record)
      if (!sessionId.ok) return sessionId
      const promptIds = nonEmptyStringArray(record.promptIds, {
        min: 1,
        max: 64,
        unique: true,
        field: 'promptIds',
      })
      if (!promptIds.ok) return promptIds
      if (record.action !== 'add' && record.action !== 'dismiss' && record.action !== 'snooze') {
        return fail(WORKTREE_ERROR_CODES.badRequest, 'action must be add, dismiss or snooze')
      }
      const action = record.action
      if (record.access !== undefined && !isAccess(record.access)) {
        return fail(WORKTREE_ERROR_CODES.badRequest, 'access is not a valid access choice')
      }
      if (record.access !== undefined && record.accesses !== undefined) {
        return fail(WORKTREE_ERROR_CODES.badRequest, 'access and accesses are mutually exclusive')
      }
      if (record.dontRemind !== undefined && typeof record.dontRemind !== 'boolean') {
        return fail(WORKTREE_ERROR_CODES.badRequest, 'dontRemind must be a boolean')
      }
      if (record.seenViewRevision !== undefined && !isNonEmptyText(record.seenViewRevision)) {
        return fail(WORKTREE_ERROR_CODES.badRequest, 'seenViewRevision must be a non-empty string')
      }
      let accesses: readonly WorktreeAccessEntry[] | undefined
      if (record.accesses !== undefined) {
        if (action !== 'add') return fail(WORKTREE_ERROR_CODES.badRequest, 'accesses belongs only to the add action')
        if (!Array.isArray(record.accesses) || record.accesses.length === 0 || record.accesses.length > 64) {
          return fail(WORKTREE_ERROR_CODES.badRequest, 'accesses must contain between 1 and 64 entries')
        }
        const ids = new Set(promptIds.value)
        const seen = new Set<string>()
        const parsed: WorktreeAccessEntry[] = []
        for (const entry of record.accesses) {
          const row = recordOf(entry)
          if (row === undefined || !hasOnlyKeys(row, ['id', 'access'])) {
            return fail(WORKTREE_ERROR_CODES.badRequest, 'each accesses entry accepts only id and access')
          }
          if (!isNonEmptyText(row.id) || !ids.has(row.id)) {
            return fail(WORKTREE_ERROR_CODES.badRequest, 'accesses names a prompt id that is not in promptIds')
          }
          if (!isAccess(row.access)) return fail(WORKTREE_ERROR_CODES.badRequest, 'accesses.access is not a valid access choice')
          if (seen.has(row.id)) return fail(WORKTREE_ERROR_CODES.badRequest, 'accesses must name each prompt id at most once')
          seen.add(row.id)
          parsed.push({ id: row.id, access: row.access })
        }
        accesses = parsed
      }
      if (action !== 'add' && record.access !== undefined) {
        return fail(WORKTREE_ERROR_CODES.badRequest, 'access belongs only to the add action')
      }
      if (record.dontRemind !== undefined && action !== 'dismiss') {
        return fail(WORKTREE_ERROR_CODES.badRequest, 'dontRemind belongs only to the dismiss action')
      }
      let snooze: WorktreeSnoozeChoice | undefined
      if (action === 'snooze') {
        if (record.snooze === undefined) return fail(WORKTREE_ERROR_CODES.badRequest, 'a snooze action requires snooze.mode')
        const parsed = parseSnooze(record.snooze)
        if (!parsed.ok) return parsed
        snooze = parsed.value
      } else if (record.snooze !== undefined) {
        return fail(WORKTREE_ERROR_CODES.badRequest, 'snooze belongs only to the snooze action')
      }
      return ok({
        endpoint: 'worktreePromptResolve',
        sessionId: sessionId.value,
        promptIds: promptIds.value,
        action,
        ...(record.access === undefined ? {} : { access: record.access as Access }),
        ...(accesses === undefined ? {} : { accesses }),
        ...(record.dontRemind === undefined ? {} : { dontRemind: record.dontRemind as boolean }),
        ...(snooze === undefined ? {} : { snooze }),
        ...(record.seenViewRevision === undefined ? {} : { seenViewRevision: record.seenViewRevision as string }),
      })
    }
    case 'worktreeCleanup': {
      const keys = checkUnknownKeys(record, ['sessionId', 'rootIds'], endpoint)
      if (!keys.ok) return keys
      const sessionId = parseSessionId(record)
      if (!sessionId.ok) return sessionId
      const rootIds = nonEmptyStringArray(record.rootIds, {
        min: 1,
        max: 256,
        unique: true,
        field: 'rootIds',
      })
      if (!rootIds.ok) return rootIds
      return ok({ endpoint: 'worktreeCleanup', sessionId: sessionId.value, rootIds: rootIds.value })
    }
  }
}

function parsePrompt(value: unknown, index: number): Result<WorktreePrompt> {
  const record = recordOf(value)
  if (record === undefined) return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}] must be an object`)
  const keys = checkUnknownKeys(
    record,
    [
      'id', 'candidateId', 'kind', 'path', 'canonicalPath', 'primaryRoot', 'access', 'effectiveAccess',
      'proof', 'remaining', 'viewRevision', 'ambiguousPath', 'disclosures', 'branch', 'ambiguousLabel',
    ],
    'worktree prompt',
  )
  if (!keys.ok) return keys
  if (!isNonEmptyText(record.id)) return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].id is invalid`)
  if (!isNonEmptyText(record.candidateId)) return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].candidateId is invalid`)
  if (!isCandidateKind(record.kind)) return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].kind is invalid`)
  if (!isNonEmptyText(record.path)) return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].path is invalid`)
  if (!isNonEmptyText(record.canonicalPath)) return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].canonicalPath is invalid`)
  if (!isNonEmptyText(record.primaryRoot)) return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].primaryRoot is invalid`)
  if (!isAccess(record.access)) return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].access is invalid`)
  if (!isEffectiveAccess(record.effectiveAccess)) return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].effectiveAccess is invalid`)
  if (!isHashText(record.proof)) return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].proof is not a sha256 hash`)
  if (typeof record.remaining !== 'number' || !Number.isInteger(record.remaining) || record.remaining < 0) {
    return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].remaining is invalid`)
  }
  if (!isNonEmptyText(record.viewRevision)) return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].viewRevision is invalid`)
  if (typeof record.ambiguousPath !== 'boolean') return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].ambiguousPath is invalid`)
  if (!Array.isArray(record.disclosures) || record.disclosures.some(item => typeof item !== 'string')) {
    return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].disclosures is invalid`)
  }
  if (record.branch !== undefined && !isNonEmptyText(record.branch)) {
    return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].branch is invalid`)
  }
  if (record.ambiguousLabel !== undefined && !isNonEmptyText(record.ambiguousLabel)) {
    return fail(WORKTREE_ERROR_CODES.badRequest, `prompts[${index}].ambiguousLabel is invalid`)
  }
  return ok({
    id: record.id,
    candidateId: record.candidateId,
    kind: record.kind,
    path: record.path,
    canonicalPath: record.canonicalPath,
    primaryRoot: record.primaryRoot,
    access: record.access,
    effectiveAccess: record.effectiveAccess,
    proof: record.proof as Hash,
    remaining: record.remaining,
    viewRevision: record.viewRevision,
    ambiguousPath: record.ambiguousPath,
    disclosures: [...record.disclosures as string[]],
    ...(record.branch === undefined ? {} : { branch: record.branch }),
    ...(record.ambiguousLabel === undefined ? {} : { ambiguousLabel: record.ambiguousLabel }),
  })
}

function parsePromptList(value: unknown, field: string, min: number): Result<readonly WorktreePrompt[]> {
  if (!Array.isArray(value) || value.length < min) {
    return fail(WORKTREE_ERROR_CODES.badRequest, `${field} must be an array with at least ${min} entry`)
  }
  const prompts: WorktreePrompt[] = []
  for (let index = 0; index < value.length; index += 1) {
    const parsed = parsePrompt(value[index], index)
    if (!parsed.ok) return parsed
    prompts.push(parsed.value)
  }
  return ok(prompts)
}

function parseCleanupPlan(value: unknown): Result<WorktreeCleanupPlan> {
  const record = recordOf(value)
  if (record === undefined) return fail(WORKTREE_ERROR_CODES.badRequest, 'cleanup must be an object')
  const keys = checkUnknownKeys(record, ['entries', 'eligibleRootIds', 'disclosure', 'disclosures'], 'cleanup plan')
  if (!keys.ok) return keys
  if (!Array.isArray(record.entries)) return fail(WORKTREE_ERROR_CODES.badRequest, 'cleanup.entries must be an array')
  const entries: WorktreeCleanupEntry[] = []
  for (let index = 0; index < record.entries.length; index += 1) {
    const row = recordOf(record.entries[index])
    if (row === undefined) return fail(WORKTREE_ERROR_CODES.badRequest, `cleanup.entries[${index}] must be an object`)
    if (!hasOnlyKeys(row, ['memberId', 'path', 'kind', 'eligible', 'reason'])) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `cleanup.entries[${index}] has an unknown field`)
    }
    if (!isNonEmptyText(row.memberId)) return fail(WORKTREE_ERROR_CODES.badRequest, `cleanup.entries[${index}].memberId is invalid`)
    if (!isNonEmptyText(row.path)) return fail(WORKTREE_ERROR_CODES.badRequest, `cleanup.entries[${index}].path is invalid`)
    if (row.kind !== 'B') return fail(WORKTREE_ERROR_CODES.badRequest, `cleanup.entries[${index}].kind must be B`)
    if (typeof row.eligible !== 'boolean') return fail(WORKTREE_ERROR_CODES.badRequest, `cleanup.entries[${index}].eligible is invalid`)
    if (row.reason !== undefined && !isNonEmptyText(row.reason)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `cleanup.entries[${index}].reason is invalid`)
    }
    if (!row.eligible && row.reason === undefined) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `cleanup.entries[${index}].reason is required when ineligible`)
    }
    entries.push({
      memberId: row.memberId as Id,
      path: row.path,
      kind: 'B',
      eligible: row.eligible,
      ...(row.reason === undefined ? {} : { reason: row.reason }),
    })
  }
  if (!Array.isArray(record.eligibleRootIds) || record.eligibleRootIds.some(item => !isNonEmptyText(item))) {
    return fail(WORKTREE_ERROR_CODES.badRequest, 'cleanup.eligibleRootIds must be an array of ids')
  }
  if (!isNonEmptyText(record.disclosure)) return fail(WORKTREE_ERROR_CODES.badRequest, 'cleanup.disclosure must be non-empty')
  if (!Array.isArray(record.disclosures) || record.disclosures.some(item => !isNonEmptyText(item))) {
    return fail(WORKTREE_ERROR_CODES.badRequest, 'cleanup.disclosures must be an array of strings')
  }
  return ok({
    entries,
    eligibleRootIds: record.eligibleRootIds as Id[],
    disclosure: record.disclosure,
    disclosures: [...record.disclosures as string[]],
  })
}

function parseView(value: unknown): Result<WorktreeView> {
  const record = recordOf(value)
  if (record === undefined) return fail(WORKTREE_ERROR_CODES.badRequest, 'response must be an object')
  const keys = checkUnknownKeys(
    record,
    ['enabled', 'status', 'sessionId', 'viewRevision', 'seenViewRevision', 'prompts', 'cleanup'],
    'worktree view',
  )
  if (!keys.ok) return keys
  if (typeof record.enabled !== 'boolean') return fail(WORKTREE_ERROR_CODES.badRequest, 'enabled must be a boolean')
  if (record.status !== 'active' && record.status !== 'inactive' && record.status !== 'unactivated' && record.status !== 'lost') {
    return fail(WORKTREE_ERROR_CODES.badRequest, 'status is not a valid worktree view status')
  }
  if (!isNonEmptyText(record.sessionId)) return fail(WORKTREE_ERROR_CODES.badRequest, 'sessionId is invalid')
  if (!isNonEmptyText(record.viewRevision)) return fail(WORKTREE_ERROR_CODES.badRequest, 'viewRevision is invalid')
  if (!isNonEmptyText(record.seenViewRevision)) return fail(WORKTREE_ERROR_CODES.badRequest, 'seenViewRevision is invalid')
  const prompts = parsePromptList(record.prompts, 'prompts', 0)
  if (!prompts.ok) return prompts
  const cleanup = parseCleanupPlan(record.cleanup)
  if (!cleanup.ok) return cleanup
  return ok({
    enabled: record.enabled,
    status: record.status,
    sessionId: record.sessionId as Id,
    viewRevision: record.viewRevision,
    seenViewRevision: record.seenViewRevision,
    prompts: prompts.value,
    cleanup: cleanup.value,
  })
}

function parseWaitResult(value: unknown): Result<WorktreeWaitResult> {
  const record = recordOf(value)
  if (record === undefined) return fail(WORKTREE_ERROR_CODES.badRequest, 'wait response must be an object')
  switch (record.status) {
    case 'prompt': {
      const keys = checkUnknownKeys(record, ['status', 'prompts', 'viewRevision'], 'worktreePromptWait prompt')
      if (!keys.ok) return keys
      if (!isNonEmptyText(record.viewRevision)) return fail(WORKTREE_ERROR_CODES.badRequest, 'viewRevision is invalid')
      const prompts = parsePromptList(record.prompts, 'prompts', 1)
      if (!prompts.ok) return prompts
      return ok({ status: 'prompt', prompts: prompts.value, viewRevision: record.viewRevision })
    }
    case 'unactivated':
    case 'lost':
    case 'timeout': {
      const keys = checkUnknownKeys(record, ['status', 'viewRevision'], 'worktreePromptWait')
      if (!keys.ok) return keys
      if (!isNonEmptyText(record.viewRevision)) return fail(WORKTREE_ERROR_CODES.badRequest, 'viewRevision is invalid')
      return ok({ status: record.status, viewRevision: record.viewRevision })
    }
    default:
      return fail(WORKTREE_ERROR_CODES.badRequest, 'wait response status is not a strict worktree wait branch')
  }
}

function parseResolveAnswer(value: unknown): Result<WorktreeResolveAnswer> {
  const record = recordOf(value)
  if (record === undefined) return fail(WORKTREE_ERROR_CODES.badRequest, 'resolve response must be an object')
  const keys = checkUnknownKeys(record, ['viewRevision', 'prompts', 'resolved', 'skipped'], 'worktreePromptResolve')
  if (!keys.ok) return keys
  if (!isNonEmptyText(record.viewRevision)) return fail(WORKTREE_ERROR_CODES.badRequest, 'viewRevision is invalid')
  const prompts = parsePromptList(record.prompts, 'prompts', 0)
  if (!prompts.ok) return prompts
  if (!Array.isArray(record.resolved)) return fail(WORKTREE_ERROR_CODES.badRequest, 'resolved must be an array')
  const resolved: WorktreeResolved[] = []
  for (let index = 0; index < record.resolved.length; index += 1) {
    const row = recordOf(record.resolved[index])
    if (row === undefined || !hasOnlyKeys(row, ['id', 'status', 'memberId', 'path', 'kind', 'access'])) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `resolved[${index}] has an invalid shape`)
    }
    if (!isNonEmptyText(row.id)) return fail(WORKTREE_ERROR_CODES.badRequest, `resolved[${index}].id is invalid`)
    if (row.status !== 'added' && row.status !== 'dismissed' && row.status !== 'snoozed') {
      return fail(WORKTREE_ERROR_CODES.badRequest, `resolved[${index}].status is invalid`)
    }
    if (row.memberId !== undefined && !isNonEmptyText(row.memberId)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `resolved[${index}].memberId is invalid`)
    }
    if (row.path !== undefined && !isNonEmptyText(row.path)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `resolved[${index}].path is invalid`)
    }
    if (row.kind !== undefined && !isCandidateKind(row.kind)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `resolved[${index}].kind is invalid`)
    }
    if (row.access !== undefined && !isAccess(row.access)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `resolved[${index}].access is invalid`)
    }
    resolved.push({
      id: row.id,
      status: row.status,
      ...(row.memberId === undefined ? {} : { memberId: row.memberId as Id }),
      ...(row.path === undefined ? {} : { path: row.path }),
      ...(row.kind === undefined ? {} : { kind: row.kind }),
      ...(row.access === undefined ? {} : { access: row.access as Access }),
    })
  }
  if (!Array.isArray(record.skipped)) return fail(WORKTREE_ERROR_CODES.badRequest, 'skipped must be an array')
  const skipped: WorktreeSkipped[] = []
  for (let index = 0; index < record.skipped.length; index += 1) {
    const row = recordOf(record.skipped[index])
    if (row === undefined || !hasOnlyKeys(row, ['id', 'code', 'reason'])) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `skipped[${index}] has an invalid shape`)
    }
    if (!isNonEmptyText(row.id) || !isNonEmptyText(row.code)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `skipped[${index}] requires id and code`)
    }
    if (row.reason !== undefined && !isNonEmptyText(row.reason)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `skipped[${index}].reason is invalid`)
    }
    skipped.push({
      id: row.id,
      code: row.code,
      ...(row.reason === undefined ? {} : { reason: row.reason }),
    })
  }
  return ok({ viewRevision: record.viewRevision, prompts: prompts.value, resolved, skipped })
}

function parseCleanupAnswer(value: unknown): Result<WorktreeCleanupAnswer> {
  const record = recordOf(value)
  if (record === undefined) return fail(WORKTREE_ERROR_CODES.badRequest, 'cleanup response must be an object')
  const keys = checkUnknownKeys(record, ['removed', 'skipped', 'disclosure', 'view'], 'worktreeCleanup')
  if (!keys.ok) return keys
  if (!Array.isArray(record.removed) || record.removed.some(item => !isNonEmptyText(item))) {
    return fail(WORKTREE_ERROR_CODES.badRequest, 'removed must be an array of ids')
  }
  if (!Array.isArray(record.skipped)) return fail(WORKTREE_ERROR_CODES.badRequest, 'skipped must be an array')
  const skipped: WorktreeCleanupSkipped[] = []
  for (let index = 0; index < record.skipped.length; index += 1) {
    const row = recordOf(record.skipped[index])
    if (row === undefined || !hasOnlyKeys(row, ['rootId', 'code', 'reason'])) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `skipped[${index}] has an invalid shape`)
    }
    if (!isNonEmptyText(row.rootId) || !isNonEmptyText(row.code)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `skipped[${index}] requires rootId and code`)
    }
    if (row.reason !== undefined && !isNonEmptyText(row.reason)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, `skipped[${index}].reason is invalid`)
    }
    skipped.push({
      rootId: row.rootId,
      code: row.code,
      ...(row.reason === undefined ? {} : { reason: row.reason }),
    })
  }
  if (!isNonEmptyText(record.disclosure)) return fail(WORKTREE_ERROR_CODES.badRequest, 'disclosure must be non-empty')
  const view = parseView(record.view)
  if (!view.ok) return view
  return ok({
    removed: [...record.removed as string[]],
    skipped,
    disclosure: record.disclosure,
    view: view.value,
  })
}

/**
 * Validate one endpoint response on the browser side. The Host returns its
 * service result directly and does not run this parser a second time.
 */
export function parseWorktreeResponse(endpoint: string, raw: unknown): Result<WorktreeResponse> {
  if (!(WORKTREE_ENDPOINTS as readonly string[]).includes(endpoint)) {
    return fail(WORKTREE_ERROR_CODES.badRequest, `unknown worktree endpoint "${endpoint}"`)
  }
  switch (endpoint as WorktreeEndpoint) {
    case 'worktreeList':
    case 'worktreePrompt':
      return parseView(raw)
    case 'worktreePromptWait':
      return parseWaitResult(raw)
    case 'worktreePromptResolve':
      return parseResolveAnswer(raw)
    case 'worktreeCleanup':
      return parseCleanupAnswer(raw)
  }
}

/**
 * Validate a path-safe, bounded alias id and ensure it is not already taken.
 */
export function validateWorktreeAliasId(
  aliasId: unknown,
  taken: Iterable<string> = [],
): Result<string> {
  if (!isNonEmptyText(aliasId) || aliasId.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(aliasId)) {
    return fail(
      WORKTREE_ERROR_CODES.invalidAlias,
      'a worktree alias id must be 1-64 path-safe ASCII characters starting with a letter or digit',
    )
  }
  for (const used of taken) {
    if (used === aliasId) return fail(WORKTREE_ERROR_CODES.aliasTaken, `the worktree alias id "${aliasId}" is already taken`)
  }
  return ok(aliasId)
}

/** Map a thrown/port error to a stable worktree error code without losing worktree codes. */
export function worktreeEndpointErrorCode(
  error: unknown,
  fallback: string = WORKTREE_ERROR_CODES.unavailable,
): string {
  const code = isRecord(error) && typeof error.code === 'string'
    ? error.code
    : typeof error === 'string'
      ? error
      : undefined
  if (code === undefined) return fallback
  if (code.startsWith('worktree/')) return code
  if (code === 'cancelled') return WORKTREE_ERROR_CODES.cancelled
  if (code === 'timeout') return WORKTREE_ERROR_CODES.timeout
  if (code === 'not-enabled') return WORKTREE_ERROR_CODES.notEnabled
  if (code === 'bad-request') return WORKTREE_ERROR_CODES.badRequest
  return fallback
}

/** Type-only re-exports kept local for callers importing the contract. */
export type { Access, EffectiveAccess, Hash, Id, Mode, Platform, SessionMode, WorkspaceKey }
