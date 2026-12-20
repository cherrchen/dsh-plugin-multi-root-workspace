/**
 * Canonical plan, selection and execution-document primitives for the Authority.
 *
 * Plans are digested through the application primitives so the Owner never
 * derives a second canonical form. This module adds the Authority-only pieces:
 * canonical restore selection lists, the durable execution document stored in
 * `commits.plan`, and the target extraction used by confirmations.
 */

import { parseSelection } from './protocol.ts'
import { isLosslessText, isSha256Hex, parseCanonicalU64 } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  CanonicalPlanPayload,
  PlanDraftInput,
} from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { buildPlanDraft, canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Access, BoundSelection, Change, Hash, Id, Key, Opaque, Plan, Profile, Result, Stamp, U64 } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'

export type { CanonicalPlanPayload } from '@dsh-plugin-multi-root-workspace/application/use-cases'

/** Default lifetime of a proposed plan and its confirmation binding. */
export const DEFAULT_PLAN_TTL_MS = 60_000

/** Canonical false hash used where no cryptographic value exists yet. */
export const ZERO_HASH = '0000000000000000000000000000000000000000000000000000000000000000' as Hash

/** Canonical unsigned zero. */
export const ZERO_U64 = '0' as U64

/** Canonical unsigned one. */
export const ONE_U64 = '1' as U64

/** Cast a validated string to a branded identifier without changing bytes. */
export function asId(value: string): Id {
  return value as Id
}

/** Cast a validated string to a branded hash without changing bytes. */
export function asHash(value: string): Hash {
  return value as Hash
}

/** Cast a canonical decimal string to an unsigned 64-bit brand. */
export function asU64(value: string): U64 {
  return value as U64
}

/** Cast a validated local reference string to its brand. */
export function asOpaque(value: string): Opaque {
  return value as Opaque
}

/** Add two canonical unsigned decimal integers; fails outside the U64 range. */
export function addU64(value: U64, delta: bigint): Result<U64> {
  const parsed = parseCanonicalU64(value)
  if (!parsed.ok) return fail('capability-invalid', 'value is not a canonical unsigned 64-bit integer')
  const sum = BigInt(parsed.value) + delta
  if (sum < 0n || sum > 18446744073709551615n) {
    return fail('counter-overflow', 'the unsigned 64-bit counter would leave its non-negative range')
  }
  return ok(sum.toString() as U64)
}

/** Increment a canonical unsigned counter, failing instead of wrapping. */
export function nextU64(value: U64): Result<U64> {
  return addU64(value, 1n)
}

/** Stable identity of one workspace key within a Store. */
export function workspaceKeyId(key: Key): string {
  return key.store + '\u0000' + key.primarySpelling
}

/** Stable identity of one member grant within a workspace key. */
export function grantKeyId(key: Key, member: Id): string {
  return workspaceKeyId(key) + '\u0000' + member
}

/** Clone a workspace key without sharing the object identity. */
export function cloneKey(key: Key): Key {
  return { store: key.store, primarySpelling: key.primarySpelling }
}

/** Clone a profile value. */
export function cloneProfile(profile: Profile): Profile {
  return {
    id: profile.id,
    store: profile.store,
    bindingEpoch: profile.bindingEpoch,
    anchor: profile.anchor,
    run: profile.run,
  }
}

/** Clone a run stamp including its incarnation order. */
export function cloneStamp(stamp: Stamp): Stamp {
  return {
    hostRun: stamp.hostRun,
    composition: stamp.composition,
    compositionEpoch: stamp.compositionEpoch,
    capabilityEpoch: stamp.capabilityEpoch,
    registration: stamp.registration,
    gen: stamp.gen,
    rev: stamp.rev,
    incarnations: [...stamp.incarnations],
  }
}

/** Extract the local reference a plan is bound to for one change. */
export function targetOf(change: Change): Opaque {
  switch (change.kind) {
    case 'add':
      return change.candidate
    case 'remove':
    case 'revoke':
    case 'access':
      return change.member as string as Opaque
    case 'alias':
    case 'alias-id':
    case 'skills':
    case 'order':
      return change.edit
    case 'restore':
    case 'migrate':
    case 'fork':
    case 'rebind':
    case 'remote-bind':
      return change.selection
  }
}

/** Canonical, order-independent restore selection list. */
export type CanonicalRestoreSelection = {
  readonly kind: 'restore'
  readonly members: readonly { readonly member: Id; readonly access: Access }[]
}

/** Normalized selection bound to one connection. */
export type NormalizedSelection =
  | Extract<BoundSelection, { kind: 'remote-bind' }>
  | { readonly kind: 'restore'; readonly canonical: CanonicalRestoreSelection; readonly boundary: Hash }
  | { readonly kind: 'migrate'; readonly op: Id; readonly sourceDigest: Hash }

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate and canonicalize one bound selection.
 * @param selection selection shape bound on a Host connection.
 * @returns canonical restore selection with its boundary digest, or the migrate shape.
 */
export function normalizeSelection(selection: BoundSelection): Result<NormalizedSelection> {
  if (selection === null || typeof selection !== 'object') {
    return fail('invalid-ref', 'a selection must be an object')
  }
  if (selection.kind === 'remote-bind') {
    const checked = parseSelection(selection, 'selection')
    if (!checked.ok || checked.value.kind !== 'remote-bind') return fail('invalid-ref', 'invalid remote binding selection')
    return ok(checked.value)
  }
  if (selection.kind === 'migrate') {
    if (typeof selection.op !== 'string' || selection.op.length === 0 || !isLosslessText(selection.op)) {
      return fail('invalid-ref', 'a migrate selection requires a non-empty operation id')
    }
    if (!isSha256Hex(selection.sourceDigest)) {
      return fail('invalid-ref', 'a migrate selection requires a lowercase SHA-256 source digest')
    }
    return ok({ kind: 'migrate', op: selection.op as Id, sourceDigest: selection.sourceDigest })
  }
  if (selection.kind !== 'restore') {
    return fail('invalid-ref', 'unknown selection kind')
  }
  if (!Array.isArray(selection.members) || selection.members.length === 0) {
    return fail('invalid-ref', 'a restore selection must name at least one member')
  }
  const seen = new Set<string>()
  const members: { member: Id; access: Access }[] = []
  for (let index = 0; index < selection.members.length; index += 1) {
    const raw: unknown = selection.members[index]
    if (!isRecord(raw)) {
      return fail('invalid-ref', 'restore selection member at index ' + String(index) + ' must be an object')
    }
    const member = raw.member
    if (typeof member !== 'string' || member.length === 0 || !isLosslessText(member)) {
      return fail('invalid-ref', 'restore selection member at index ' + String(index) + ' must be a non-empty lossless id')
    }
    const access = raw.access
    if (access !== 'inherit' && access !== 'read-only' && access !== 'read-write') {
      return fail('invalid-access', 'restore selection access at index ' + String(index) + ' must be inherit, read-only, or read-write')
    }
    if (seen.has(member)) {
      return fail('invalid-ref', 'a restore selection must not repeat member ' + member)
    }
    seen.add(member)
    members.push({ member: member as Id, access })
  }
  members.sort((left, right) => compareText(left.member, right.member))
  const canonical: CanonicalRestoreSelection = { kind: 'restore', members }
  return ok({ kind: 'restore', canonical, boundary: sha256Hex(canonicalJson(canonical)) })
}

/** Compute the canonical boundary digest of an already-canonical restore selection. */
export function selectionBoundaryOf(selection: CanonicalRestoreSelection): Hash {
  return sha256Hex(canonicalJson(selection))
}

/** One grant effect persisted inside `commits.plan` for epoch reconstruction. */
export type ExecutionGrantEffect = {
  readonly key: Key
  readonly member: Id
  readonly incarnation: Id
  readonly grantEpoch: U64
  readonly availabilityEpoch?: U64
}

/** Canonical execution document stored in the commit's plan column. */
export type ExecutionDocument = {
  readonly v: 1
  readonly plan: Plan
  readonly payload: CanonicalPlanPayload
  readonly selection?: CanonicalRestoreSelection
  readonly effects: { readonly grants: readonly ExecutionGrantEffect[] }
}

/** Reconstruction view decoded from one stored execution document. */
export type ParsedExecutionDocument = {
  readonly v: 1
  readonly planId: Id
  readonly planDigest: Hash
  readonly key: Key
  readonly operation: Change['kind']
  readonly target: Opaque
  readonly selection?: CanonicalRestoreSelection
  readonly effects: { readonly grants: readonly ExecutionGrantEffect[] }
}

/**
 * Build the execution document stored verbatim inside one commit.
 * @param input plan, canonical payload, optional restore selection and grant effects.
 * @returns the canonical execution document.
 */
export function buildExecutionDocument(input: {
  plan: Plan
  payload: CanonicalPlanPayload
  selection?: CanonicalRestoreSelection
  effects: { grants: readonly ExecutionGrantEffect[] }
}): ExecutionDocument {
  return {
    v: 1,
    plan: input.plan,
    payload: input.payload,
    ...(input.selection === undefined ? {} : { selection: input.selection }),
    effects: input.effects,
  }
}

/** Serialize a canonical execution document for the commit plan column. */
export function encodeExecutionDocument(document: ExecutionDocument): string {
  return canonicalJson(document)
}

function parseExecutionKey(value: unknown): Key | undefined {
  if (!isRecord(value)) return undefined
  if (!exactRecordKeys(value, ['store', 'primarySpelling'])) return undefined
  if (typeof value.store !== 'string' || typeof value.primarySpelling !== 'string') return undefined
  if (value.store.length === 0 || value.primarySpelling.length === 0) return undefined
  if (!isLosslessText(value.store) || !isLosslessText(value.primarySpelling)) return undefined
  return { store: value.store as Key['store'], primarySpelling: value.primarySpelling }
}

const CHANGE_KIND_VALUES = [
  'add',
  'remove',
  'revoke',
  'access',
  'alias',
  'alias-id',
  'skills',
  'order',
  'rebind',
  'fork',
  'migrate',
  'restore',
  'remote-bind',
] as const

function exactRecordKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) return false
  }
  return required.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

function parseRestoreSelection(value: unknown): CanonicalRestoreSelection | undefined {
  if (!isRecord(value)) return undefined
  if (!exactRecordKeys(value, ['kind', 'members'])) return undefined
  if (value.kind !== 'restore' || !Array.isArray(value.members)) return undefined
  const members: { member: Id; access: Access }[] = []
  for (const entry of value.members) {
    if (!isRecord(entry) || !exactRecordKeys(entry, ['member', 'access'])) return undefined
    if (typeof entry.member !== 'string' || entry.member.length === 0 || !isLosslessText(entry.member)) return undefined
    if (entry.access !== 'inherit' && entry.access !== 'read-only' && entry.access !== 'read-write') return undefined
    members.push({ member: entry.member as Id, access: entry.access })
  }
  return { kind: 'restore', members }
}

/**
 * Decode one execution document read back from a commit record.
 * @param text verbatim `commits.plan` string.
 * @returns the validated reconstruction view, or `store-corrupt` when malformed.
 */
export function parseExecutionDocument(text: string): Result<ParsedExecutionDocument> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return fail('store-corrupt', 'a commit plan document is not valid JSON: ' + (error instanceof Error ? error.message : 'parse failure'))
  }
  if (!isRecord(parsed)) return fail('store-corrupt', 'a commit plan document must be a JSON object')
  if (!exactRecordKeys(parsed, ['v', 'plan', 'payload', 'effects'], ['selection'])) {
    return fail('store-corrupt', 'a commit plan document has an invalid field set')
  }
  if (parsed.v !== 1) return fail('store-corrupt', 'unsupported commit plan document version')
  if (!isRecord(parsed.plan)) return fail('store-corrupt', 'a commit plan document is missing its plan')
  const plan = parsed.plan
  if (typeof plan.id !== 'string' || plan.id.length === 0 || !isLosslessText(plan.id)) {
    return fail('store-corrupt', 'a commit plan document carries an invalid plan id')
  }
  if (typeof plan.digest !== 'string' || !isSha256Hex(plan.digest)) {
    return fail('store-corrupt', 'a commit plan document carries an invalid plan digest')
  }
  if (!isRecord(plan.version) || typeof plan.version.gen !== 'string' || typeof plan.version.rev !== 'string') {
    return fail('store-corrupt', 'a commit plan document carries a malformed plan version')
  }
  if (!isRecord(parsed.payload)) return fail('store-corrupt', 'a commit plan document is missing its canonical payload')
  const payload = parsed.payload
  const payloadKey = parseExecutionKey(payload.key)
  if (payloadKey === undefined) return fail('store-corrupt', 'a commit plan document carries an invalid workspace key')
  if (typeof payload.operation !== 'string' || !(CHANGE_KIND_VALUES as readonly string[]).includes(payload.operation)) {
    return fail('store-corrupt', 'a commit plan document carries an unknown operation')
  }
  if (typeof payload.target !== 'string' || payload.target.length === 0 || !isLosslessText(payload.target)) {
    return fail('store-corrupt', 'a commit plan document carries an invalid target')
  }
  if (!isRecord(parsed.effects)) return fail('store-corrupt', 'a commit plan document is missing its effects')
  const effects = parsed.effects
  if (!exactRecordKeys(effects, ['grants']) || !Array.isArray(effects.grants)) {
    return fail('store-corrupt', 'commit plan effects must carry a grant list')
  }
  const grants: ExecutionGrantEffect[] = []
  for (const entry of effects.grants) {
    if (!isRecord(entry)) return fail('store-corrupt', 'a commit plan grant effect must be an object')
    if (!exactRecordKeys(entry, ['key', 'member', 'incarnation', 'grantEpoch'], ['availabilityEpoch'])) {
      return fail('store-corrupt', 'a commit plan grant effect has an invalid field set')
    }
    const key = parseExecutionKey(entry.key)
    if (key === undefined) return fail('store-corrupt', 'a commit plan grant effect carries an invalid workspace key')
    if (typeof entry.member !== 'string' || entry.member.length === 0 || !isLosslessText(entry.member)) {
      return fail('store-corrupt', 'a commit plan grant effect carries an invalid member')
    }
    if (typeof entry.incarnation !== 'string' || entry.incarnation.length === 0 || !isLosslessText(entry.incarnation)) {
      return fail('store-corrupt', 'a commit plan grant effect carries an invalid incarnation')
    }
    if (typeof entry.grantEpoch !== 'string' || !parseCanonicalU64(entry.grantEpoch).ok) {
      return fail('store-corrupt', 'a commit plan grant effect carries an invalid grant epoch')
    }
    if (entry.availabilityEpoch !== undefined && (typeof entry.availabilityEpoch !== 'string' || !parseCanonicalU64(entry.availabilityEpoch).ok)) {
      return fail('store-corrupt', 'a commit plan grant effect carries an invalid availability epoch')
    }
    grants.push({
      key,
      member: entry.member as Id,
      incarnation: entry.incarnation as Id,
      grantEpoch: entry.grantEpoch as U64,
      ...(entry.availabilityEpoch === undefined ? {} : { availabilityEpoch: entry.availabilityEpoch as U64 }),
    })
  }
  let selection: CanonicalRestoreSelection | undefined
  if (parsed.selection !== undefined) {
    selection = parseRestoreSelection(parsed.selection)
    if (selection === undefined) return fail('store-corrupt', 'a commit plan document carries a malformed restore selection')
  }
  return ok({
    v: 1,
    planId: plan.id as Id,
    planDigest: plan.digest as Hash,
    key: payloadKey,
    operation: payload.operation as Change['kind'],
    target: payload.target as Opaque,
    ...(selection === undefined ? {} : { selection }),
    effects: { grants },
  })
}

/** Plan draft fields the Owner supplies before digesting. */
export type AuthorityPlanDraft = Omit<PlanDraftInput, 'planId' | 'profile' | 'actor' | 'origin' | 'key' | 'version'> & {
  planId: Id
  profile: Profile
  actor: Id
  origin: PlanDraftInput['origin']
  key: Key
  version: Stamp
}

/**
 * Build a plan through the application canonical-payload primitives.
 * @param draft complete plan draft with stamp and identity already resolved.
 * @returns the frozen plan, its canonical payload and the digest.
 */
export function buildAuthorityPlan(draft: AuthorityPlanDraft): Result<{ plan: Plan; canonical: CanonicalPlanPayload; digest: Hash }> {
  const built = buildPlanDraft(draft)
  if (!built.ok) return built
  return ok({ plan: built.value.plan, canonical: built.value.canonical, digest: built.value.plan.digest })
}

/**
 * Canonical digest of one execution scope used by commit records and barriers.
 * @param canonical canonical plan payload of the change.
 * @returns lowercase SHA-256 scope digest.
 */
export function scopeDigestOf(canonical: CanonicalPlanPayload): Hash {
  return sha256Hex(canonicalJson({
    planId: canonical.planId,
    operation: canonical.operation,
    target: canonical.target,
    key: canonical.key,
    beforeAccess: canonical.beforeAccess,
    afterAccess: canonical.afterAccess,
    anchor: canonical.anchor,
    selectionBoundary: canonical.selectionBoundary,
  }))
}
