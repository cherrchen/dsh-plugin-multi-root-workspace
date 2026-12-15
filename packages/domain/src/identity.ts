import { fail, ok } from './internal.ts'

/** Compile-time brand for opaque string identities. */
export type Brand<K extends string> = string & { readonly __tag: K }

export type Id = Brand<'uuid'>
export type StoreId = Brand<'store-id'>
export type Hash = Brand<'sha256'>
export type U64 = Brand<'canonical-decimal'>
export type Opaque = Brand<'local-reference'>

export type Mode = 'native' | 'enhanced'
export type Access = 'inherit' | 'read-only' | 'read-write'
export type SessionMode = 'read-only' | 'workspace-write' | 'danger-full-access'
export type EffectiveAccess = 'read-only' | 'read-write' | 'full-access' | 'unavailable'
export type Platform = 'darwin' | 'linux' | 'win32'

export type WorkspaceKey = Readonly<{ store: StoreId; primarySpelling: string }>
export type Key = WorkspaceKey

export type DomainError = {
  readonly code: string
  readonly message: string
  readonly detail?: Readonly<Record<string, string>>
}

export type DomainResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: DomainError }

const MAX_U64 = '18446744073709551615'

/** Rejects unpaired UTF-16 surrogates and therefore any lossy spelling. */
export function isLosslessText(value: string): boolean {
  if (typeof value !== 'string') return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const CANONICAL_U64_PATTERN = /^(?:0|[1-9][0-9]*)$/

/** Accepts a UUID in either hex case; versions and variants are not constrained. */
export function isValidUuid(value: string): boolean {
  return typeof value === 'string' && UUID_PATTERN.test(value)
}

/** Accepts exactly 64 lowercase hexadecimal characters. */
export function isSha256Hex(value: string): boolean {
  return typeof value === 'string' && SHA256_PATTERN.test(value)
}

/** Parses the canonical wire form of an unsigned 64-bit integer. */
export function parseCanonicalU64(value: string): DomainResult<U64> {
  if (typeof value !== 'string' || !CANONICAL_U64_PATTERN.test(value)) {
    return fail('invalid-u64', `"${String(value)}" is not a canonical unsigned 64-bit decimal`)
  }
  if (value.length > MAX_U64.length || (value.length === MAX_U64.length && value > MAX_U64)) {
    return fail('invalid-u64', `"${value}" exceeds the unsigned 64-bit range`)
  }
  return ok(value as U64)
}

/** Issues a StoreId; randomness and uniqueness are owned by the caller. */
export function createStoreId(value: string): DomainResult<StoreId> {
  if (typeof value !== 'string' || value.length === 0 || !isLosslessText(value)) {
    return fail('invalid-store-id', 'a StoreId must be a non-empty lossless string')
  }
  return ok(value as StoreId)
}

/**
 * Creates the sole logical workspace identity. The primary spelling is exact:
 * no case folding, Unicode normalization or realpath is applied.
 */
export function createWorkspaceKey(store: StoreId, primarySpelling: string): DomainResult<WorkspaceKey> {
  if (typeof store !== 'string' || store.length === 0 || !isLosslessText(store)) {
    return fail('invalid-store-id', 'a StoreId must be a non-empty lossless string')
  }
  if (typeof primarySpelling !== 'string' || primarySpelling.length === 0 || !isLosslessText(primarySpelling)) {
    return fail('invalid-primary-spelling', 'the primary spelling must be a non-empty lossless string', {
      field: 'primarySpelling',
    })
  }
  return ok({ store, primarySpelling })
}

/** Exact identity comparison; no folding or normalization. */
export function workspaceKeyEquals(left: WorkspaceKey, right: WorkspaceKey): boolean {
  return left.store === right.store && left.primarySpelling === right.primarySpelling
}

export type Profile = Readonly<{
  id: Id
  store: StoreId
  bindingEpoch: U64
  anchor: Hash
  run: Id
}>

export type StorePhase = 'pending' | 'live' | 'retired' | 'quarantine'

export type Store = Readonly<{
  id: StoreId
  schema: number
  generation: U64
  revision: U64
  phase: StorePhase
}>

export type SessionOrigin = Readonly<{
  hostRun: Id
  sessionId: Id
  sessionEpoch: Id
  primarySpelling: string
  profile: Id
  agent?: Id
  effectiveCwd?: string
}>

export type OriginRef = Readonly<{
  session: Id
  epoch: Id
  hostRun: Id
}>

export type CreateSessionOriginInput = Readonly<{
  hostRun: Id
  sessionId: Id
  sessionEpoch: Id
  primarySpelling: string
  profile: Id
  agent?: Id
  effectiveCwd?: string
}>

function validId(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && isLosslessText(value)
}

function validOptionalText(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.length > 0 && isLosslessText(value))
}

/**
 * Builds a live session origin. `primarySpelling` is the workspace identity
 * spelling; `effectiveCwd` is carried as a separate field and never becomes a
 * key or a grant target.
 */
export function createSessionOrigin(input: CreateSessionOriginInput): DomainResult<SessionOrigin> {
  if (!validId(input.hostRun)) {
    return fail('invalid-origin', 'hostRun must be a non-empty lossless Id', { field: 'hostRun' })
  }
  if (!validId(input.sessionId)) {
    return fail('invalid-origin', 'sessionId must be a non-empty lossless Id', { field: 'sessionId' })
  }
  if (!validId(input.sessionEpoch)) {
    return fail('invalid-origin', 'sessionEpoch must be a non-empty lossless Id', { field: 'sessionEpoch' })
  }
  if (!validId(input.profile)) {
    return fail('invalid-origin', 'profile must be a non-empty lossless Id', { field: 'profile' })
  }
  if (typeof input.primarySpelling !== 'string' || input.primarySpelling.length === 0 || !isLosslessText(input.primarySpelling)) {
    return fail('invalid-primary-spelling', 'the primary spelling must be a non-empty lossless string', {
      field: 'primarySpelling',
    })
  }
  if (!validId(input.agent) && input.agent !== undefined) {
    return fail('invalid-origin', 'agent must be a non-empty lossless Id', { field: 'agent' })
  }
  if (!validOptionalText(input.effectiveCwd)) {
    return fail('invalid-effective-cwd', 'effectiveCwd must be a non-empty lossless string when supplied', {
      field: 'effectiveCwd',
    })
  }
  return ok({
    hostRun: input.hostRun,
    sessionId: input.sessionId,
    sessionEpoch: input.sessionEpoch,
    primarySpelling: input.primarySpelling,
    profile: input.profile,
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    ...(input.effectiveCwd === undefined ? {} : { effectiveCwd: input.effectiveCwd }),
  })
}

/** The origin triple without the key or policy-derived fields. */
export function originRef(origin: SessionOrigin): OriginRef {
  return { session: origin.sessionId, epoch: origin.sessionEpoch, hostRun: origin.hostRun }
}

/** Derives the WorkspaceKey from a validated origin and its profile's StoreId. */
export function originKey(profileStore: StoreId, origin: SessionOrigin): WorkspaceKey {
  return { store: profileStore, primarySpelling: origin.primarySpelling }
}
