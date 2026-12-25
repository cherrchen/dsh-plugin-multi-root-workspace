/**
 * Per-connection Authority state: bound live origins, per-connection reference
 * ownership, plan records, interaction bindings and duplicate-request tracking.
 *
 * Reference values live in device-local tables shared with the Host adapters,
 * while each connection records which references it issued. A reference that
 * exists in a table but was bound on another connection is refused as a
 * cross-channel reference; an unknown reference is an invalid reference.
 */

import { isLosslessText } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  CanonicalPlanPayload,
  ConfirmationBinding,
} from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type {
  Access,
  BoundSelection,
  Change,
  Hash,
  Id,
  Key,
  LocalReferenceTable,
  Opaque,
  Origin,
  OriginRef,
  PhysicalAnchor,
  Plan,
  Profile,
  Result,
  RootEdit,
  Stamp,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { CanonicalRestoreSelection } from './plans.ts'
import { asId, asOpaque, addU64, cloneKey, cloneStamp, grantKeyId } from './plans.ts'

/** Role of one connection context. */
export type ConnectionRole = 'owner' | 'follower'

/** Resolved physical anchor carried inside a plan record. */
export type PlannedAnchor = {
  readonly canonical: string
  readonly volume: Hash
  readonly object: Hash
  readonly reuse: Hash
  readonly anchor: PhysicalAnchor
}

/** Concrete mutation plan resolved from a change and its bound references. */
export type PlannedChange =
  | import('@dsh-plugin-multi-root-workspace/application/ports').RemoteSelection
  | { readonly kind: 'migrate'; readonly op: Id; readonly sourceDigest: Hash; readonly boundary: Hash }
  | { readonly kind: 'fork' | 'rebind'; readonly op: Id; readonly boundary: Hash }
  | { readonly kind: 'add'; readonly candidatePath: string; readonly access: Access; readonly anchor: PlannedAnchor; readonly revive: Id | null }
  | { readonly kind: 'remove' | 'revoke'; readonly member: Id }
  | { readonly kind: 'access'; readonly member: Id; readonly access: Access }
  | { readonly kind: 'alias' | 'alias-id' | 'skills' | 'order'; readonly edit: RootEdit }
  | {
    readonly kind: 'restore'
    readonly selection: CanonicalRestoreSelection
    readonly boundary: Hash
  }

/** One proposed plan stored on the connection that proposed it. */
export type PlanRecord = {
  readonly plan: Plan
  readonly canonical: CanonicalPlanPayload
  readonly change: Change
  readonly planned: PlannedChange
  readonly origin: Origin
  readonly key: Key
  readonly actor: Id
  readonly target: Opaque
  readonly version: Stamp
  readonly expiresAtMs: number
  binding: ConfirmationBinding | null
  token: Opaque | null
  interaction: Opaque | null
  approvedAtMs: number | null
  committed: boolean
}

/** One trusted interaction binding issued by `bindInteraction` for a plan. */
export type InteractionBinding = {
  readonly planId: Id
  readonly planDigest: Hash
  readonly expiresAtMs: number
  readonly issuedAtMs: number
}

/** One live origin bound on a connection. */
export type OriginBinding = {
  readonly origin: Origin
  readonly version: U64
}

/** Mutable per-connection authority state owned by the Owner handler. */
export type ConnectionState = {
  /** Channel identity; for the Owner's own facade it is the Owner instance id. */
  readonly id: Id
  readonly role: ConnectionRole
  /** Peer profile with `run` aligned to the connection host run. */
  readonly profile: Profile
  readonly hostRun: Id
  readonly origins: Map<string, OriginBinding>
  readonly tombstones: Set<string>
  readonly candidateRefs: Set<Opaque>
  readonly editRefs: Set<Opaque>
  readonly selectionRefs: Set<Opaque>
  readonly interactions: Map<Opaque, InteractionBinding>
  readonly plans: Map<Id, PlanRecord>
  readonly tokens: Map<Opaque, Id>
  readonly seenRequests: Set<Id>
  nextRequestSeq: U64
  nextReplySeq: U64
  closed: boolean
}

function originCacheKey(session: Id, epoch: Id): string {
  return session + '\u0000' + epoch
}

/**
 * Create the state of one Owner-side connection.
 * @param input channel id, role, effective peer profile and peer host run.
 * @returns an empty connection state.
 */
export function createConnectionState(input: {
  id: Id
  role: ConnectionRole
  profile: Profile
  hostRun: Id
}): ConnectionState {
  return {
    id: input.id,
    role: input.role,
    profile: input.profile,
    hostRun: input.hostRun,
    origins: new Map<string, OriginBinding>(),
    tombstones: new Set<string>(),
    candidateRefs: new Set<Opaque>(),
    editRefs: new Set<Opaque>(),
    selectionRefs: new Set<Opaque>(),
    interactions: new Map<Opaque, InteractionBinding>(),
    plans: new Map<Id, PlanRecord>(),
    tokens: new Map<Opaque, Id>(),
    seenRequests: new Set<Id>(),
    nextRequestSeq: '1' as U64,
    nextReplySeq: '1' as U64,
    closed: false,
  }
}

/**
 * Validate the static shape of an origin against the connection profile.
 * @param connection connection the origin is bound on.
 * @param origin origin to validate; may arrive from a Host binding frame.
 * @returns `ok(true)` when the origin fields are well formed and match the connection.
 */
export function validateOriginForConnection(connection: ConnectionState, origin: Origin): Result<true> {
  const raw: unknown = origin
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return fail('invalid-ref', 'an origin must be an object')
  }
  const candidate = origin as Partial<Origin>
  const fields: Array<[string, unknown]> = [
    ['session', candidate.session],
    ['epoch', candidate.epoch],
    ['hostRun', candidate.hostRun],
    ['agent', candidate.agent],
    ['cwd', candidate.cwd],
    ['policy', candidate.policy],
  ]
  for (const [label, value] of fields) {
    if (typeof value !== 'string' || value.length === 0 || !isLosslessText(value)) {
      return fail('invalid-ref', 'origin.' + label + ' must be a non-empty lossless string')
    }
  }
  if (typeof candidate.policy !== 'string' || !/^[0-9a-f]{64}$/u.test(candidate.policy)) {
    return fail('invalid-ref', 'origin.policy must be a lowercase SHA-256 hash')
  }
  if (candidate.key === undefined || candidate.key.store !== connection.profile.store) {
    return fail('store-mismatch', 'the origin workspace key does not belong to this Store')
  }
  if (typeof candidate.key.primarySpelling !== 'string' || candidate.key.primarySpelling.length === 0
    || !isLosslessText(candidate.key.primarySpelling)) {
    return fail('invalid-ref', 'origin.key.primarySpelling must be a non-empty lossless string')
  }
  if (candidate.hostRun !== connection.hostRun) {
    return fail('session-stale', 'the origin belongs to a different Host run than this connection')
  }
  return ok(true)
}

export function sameOriginRef(left: OriginRef, right: OriginRef): boolean {
  return left.session === right.session && left.epoch === right.epoch && left.hostRun === right.hostRun
}

export function sameOrigin(left: Origin, right: Origin): boolean {
  return sameOriginRef(left, right)
    && left.key.store === right.key.store
    && left.key.primarySpelling === right.key.primarySpelling
    && left.agent === right.agent
    && left.cwd === right.cwd
    && left.policy === right.policy
}

/**
 * Bind or refresh one live origin on a connection and return its binding version.
 * @param connection connection receiving the binding.
 * @param origin live origin frame.
 * @returns the current version, advanced only for a changed binding.
 */
export function bindConnectionOrigin(connection: ConnectionState, origin: Origin): Result<U64> {
  const valid = validateOriginForConnection(connection, origin)
  if (!valid.ok) return valid
  const tombstone = originCacheKey(origin.session, origin.epoch)
  if (connection.tombstones.has(tombstone)) {
    return fail('session-stale', 'the origin epoch was tombstoned and cannot be bound again')
  }
  const copy: Origin = {
    session: origin.session,
    epoch: origin.epoch,
    hostRun: origin.hostRun,
    key: cloneKey(origin.key),
    agent: origin.agent,
    cwd: origin.cwd,
    policy: origin.policy,
  }
  const existing = connection.origins.get(origin.session)
  if (existing !== undefined) {
    // Effective cwd may move, but the header spelling is fixed for the lifetime of a session epoch.
    if (existing.origin.epoch === origin.epoch && existing.origin.key.primarySpelling !== origin.key.primarySpelling) {
      return fail('session-stale', 'the WorkspaceKey cannot change within a session epoch')
    }
    // In-flight observations retain the exact object as their validity witness.
    if (sameOrigin(existing.origin, copy)) return ok(existing.version)
    const next = nextOriginVersion(existing.version)
    if (!next.ok) return next
    if (existing.origin.epoch !== origin.epoch) {
      connection.tombstones.add(originCacheKey(origin.session, existing.origin.epoch))
    }
    connection.origins.set(origin.session, { origin: copy, version: next.value })
    return ok(next.value)
  }
  connection.origins.set(origin.session, { origin: copy, version: '1' as U64 })
  return ok('1' as U64)
}

function nextOriginVersion(version: U64): Result<U64> {
  return addU64(version, 1n)
}

/**
 * Tombstone one origin binding on a connection.
 * @param connection connection receiving the tombstone.
 * @param ref origin reference to invalidate.
 * @returns `ok('unbound')`; unknown origins are tombstoned idempotently.
 */
export function unbindConnectionOrigin(connection: ConnectionState, ref: OriginRef): Result<'unbound'> {
  if (typeof ref.session !== 'string' || ref.session.length === 0 || !isLosslessText(ref.session)
    || typeof ref.epoch !== 'string' || ref.epoch.length === 0 || !isLosslessText(ref.epoch)
    || typeof ref.hostRun !== 'string' || ref.hostRun.length === 0 || !isLosslessText(ref.hostRun)) {
    return fail('invalid-ref', 'an origin reference requires a session, epoch and host run')
  }
  const existing = connection.origins.get(ref.session)
  if (existing !== undefined && existing.origin.epoch === ref.epoch && existing.origin.hostRun === ref.hostRun) {
    connection.origins.delete(ref.session)
  }
  connection.tombstones.add(originCacheKey(ref.session, ref.epoch))
  return ok('unbound')
}

/**
 * Resolve one origin reference against this connection's live bindings.
 * @param connection connection that must have bound the origin.
 * @param ref origin reference carried by a change or request.
 * @returns the bound Origin, or `session-stale` for unknown/tombstoned/stale references.
 */
export function resolveLiveOrigin(connection: ConnectionState, ref: OriginRef): Result<Origin> {
  if (typeof ref.session !== 'string' || ref.session.length === 0 || typeof ref.epoch !== 'string'
    || ref.epoch.length === 0 || typeof ref.hostRun !== 'string' || ref.hostRun.length === 0) {
    return fail('invalid-ref', 'an origin reference requires a session, epoch and host run')
  }
  const existing = connection.origins.get(ref.session)
  if (existing === undefined) {
    return fail('session-stale', 'the origin session is not bound on this connection')
  }
  if (existing.origin.epoch !== ref.epoch || existing.origin.hostRun !== ref.hostRun) {
    return fail('session-stale', 'the origin epoch or host run does not match the live binding')
  }
  return ok(existing.origin)
}

/**
 * Resolve the single live origin on a connection for origin-less changes.
 * @param connection connection carrying the request.
 * @returns the only live origin, or `session-stale` when none or several are bound.
 */
export function resolveSingleLiveOrigin(connection: ConnectionState): Result<Origin> {
  if (connection.origins.size === 0) {
    return fail('session-stale', 'no live origin is bound on this connection')
  }
  if (connection.origins.size > 1) {
    return fail('session-stale', 'several live origins are bound; the change must name its origin')
  }
  const only = [...connection.origins.values()][0]
  if (only === undefined) return fail('session-stale', 'no live origin is bound on this connection')
  return ok(only.origin)
}

/**
 * Resolve an origin reference that was validated as a field of a change.
 * @param connection connection carrying the change.
 * @param ref origin reference from the change.
 * @returns the live bound origin.
 */
export function resolveChangeOrigin(connection: ConnectionState, ref: OriginRef): Result<Origin> {
  return resolveLiveOrigin(connection, ref)
}

/** Record that the connection issued a local reference of the given kind. */
export function rememberReference(connection: ConnectionState, kind: 'candidate' | 'edit' | 'selection', ref: Opaque): void {
  if (kind === 'candidate') connection.candidateRefs.add(ref)
  else if (kind === 'edit') connection.editRefs.add(ref)
  else connection.selectionRefs.add(ref)
}

/**
 * Resolve a reference that must have been bound on this connection.
 * @param connection connection resolving the reference.
 * @param kind reference kind.
 * @param table device-local table holding the values.
 * @param ref opaque reference from a change.
 * @returns the referenced value, or a cross-channel/invalid reference denial.
 */
export function resolveConnectionReference<T>(
  connection: ConnectionState,
  kind: 'candidate' | 'edit' | 'selection',
  table: LocalReferenceTable<T>,
  ref: Opaque,
): Result<T> {
  const owned = kind === 'candidate'
    ? connection.candidateRefs.has(ref)
    : kind === 'edit'
      ? connection.editRefs.has(ref)
      : connection.selectionRefs.has(ref)
  if (!owned) {
    const value = table.resolve(ref)
    if (value === undefined) {
      return fail('invalid-ref', 'the ' + kind + ' reference is unknown')
    }
    // The Owner's self connection is the Host's own management table: application
    // command helpers bind references synchronously, so a table-only reference is
    // adopted on first use. Every Follower connection stays strict.
    if (connection.role === 'owner') {
      rememberReference(connection, kind, ref)
      return ok(value)
    }
    return fail('cross-channel-reference', 'the ' + kind + ' reference was bound on another connection')
  }
  const value = table.resolve(ref)
  if (value === undefined) {
    return fail('invalid-ref', 'the ' + kind + ' reference was released')
  }
  return ok(value)
}

/** Store one trusted interaction binding on a connection. */
export function registerInteraction(
  connection: ConnectionState,
  interaction: Opaque,
  planId: Id,
  planDigest: Hash,
  expiresAtMs: number,
  nowMs: number,
): void {
  connection.interactions.set(interaction, { planId, planDigest, expiresAtMs, issuedAtMs: nowMs })
}

/**
 * Consume one trusted interaction binding for a plan approval.
 * @param connection connection carrying the approval.
 * @param interaction opaque interaction from `bindInteraction`.
 * @param planId plan the approval targets.
 * @param planDigest digest of the stored plan.
 * @param nowMs current wall-clock time.
 * @returns the consumed binding, or `confirmation-required`/`capability-mismatch`.
 */
export function consumeInteraction(
  connection: ConnectionState,
  interaction: Opaque,
  planId: Id,
  planDigest: Hash,
  nowMs: number,
): Result<InteractionBinding> {
  const binding = connection.interactions.get(interaction)
  if (binding === undefined) {
    return fail('confirmation-required', 'the approval interaction was not issued by this connection for a live plan')
  }
  if (binding.planId !== planId || binding.planDigest !== planDigest) {
    return fail('capability-mismatch', 'the approval interaction is bound to a different plan')
  }
  if (nowMs >= binding.expiresAtMs) {
    connection.interactions.delete(interaction)
    return fail('confirmation-required', 'the approval interaction has expired')
  }
  connection.interactions.delete(interaction)
  return ok(binding)
}

/**
 * Drop every interaction bound to one plan (cancel, drift or commit completion).
 * @param connection connection holding the interactions.
 * @param planId plan whose interactions are discarded.
 */
export function dropPlanInteractions(connection: ConnectionState, planId: Id): void {
  for (const [key, binding] of connection.interactions) {
    if (binding.planId === planId) connection.interactions.delete(key)
  }
}

/**
 * Remove one plan and its confirmation token from a connection.
 * @param connection connection owning the plan.
 * @param planId plan to remove.
 * @returns the removed record, or undefined when unknown.
 */
export function dropPlan(connection: ConnectionState, planId: Id): PlanRecord | undefined {
  const record = connection.plans.get(planId)
  if (record === undefined) return undefined
  connection.plans.delete(planId)
  if (record.token !== null) connection.tokens.delete(record.token)
  record.interaction = null
  dropPlanInteractions(connection, planId)
  return record
}

/**
 * Find the plan bound to a confirmation token on a connection.
 * @param connection connection presenting the token.
 * @param token opaque token.
 * @param planId plan submitted with the token.
 * @returns the plan record, or a typed denial.
 */
export function planForToken(connection: ConnectionState, token: Opaque, planId: Id): Result<PlanRecord> {
  const tokenPlan = connection.tokens.get(token)
  if (tokenPlan === undefined) {
    return fail('capability-invalid', 'the confirmation token is not recognized on this connection')
  }
  if (tokenPlan !== planId) {
    return fail('capability-mismatch', 'the confirmation token belongs to a different plan')
  }
  const record = connection.plans.get(planId)
  if (record === undefined) {
    return fail('plan-not-found', 'the plan is not known on this connection')
  }
  if (record.token !== token) {
    return fail('capability-invalid', 'the confirmation token is no longer bound to this plan')
  }
  return ok(record)
}

/**
 * Serialize an origin reference for log-free correlation keys.
 * @param ref origin reference.
 * @returns a stable local correlation string.
 */
export function originRefKey(ref: OriginRef): string {
  return ref.hostRun + '\u0000' + ref.session + '\u0000' + ref.epoch
}

/** Build an opaque primary-key string for one workspace member. */
export function memberCacheKey(key: Key, member: Id): string {
  return grantKeyId(key, member)
}

/** Clone a plan value for durable or wire return. */
export function clonePlan(plan: Plan): Plan {
  return {
    id: plan.id,
    digest: plan.digest,
    version: cloneStamp(plan.version),
    summary: [...plan.summary],
  }
}

/** Clone a bound selection shape; used when recording binds. */
export function cloneBoundSelection(selection: BoundSelection): BoundSelection {
  if (selection.kind === 'restore') {
    return { kind: 'restore', members: selection.members.map(item => ({ member: item.member, access: item.access })) }
  }
  if (selection.kind === 'remote-bind') {
    return { ...selection, origin: { ...selection.origin }, record: { ...selection.record, key: { ...selection.record.key }, actions: [...selection.record.actions] } }
  }
  return { kind: 'migrate', op: selection.op, sourceDigest: selection.sourceDigest }
}

/** Clone a root edit payload. */
export function cloneRootEdit(edit: RootEdit): RootEdit {
  switch (edit.kind) {
    case 'alias':
      return { kind: 'alias', member: edit.member, alias: edit.alias }
    case 'alias-id':
      return { kind: 'alias-id', member: edit.member, aliasId: edit.aliasId }
    case 'skills':
      return { kind: 'skills', member: edit.member, skillsEnabled: edit.skillsEnabled }
    case 'order':
      return { kind: 'order', member: edit.member, before: edit.before }
  }
}

/** Convert a member id into the opaque target form used by plans. */
export function memberTarget(member: Id): Opaque {
  return asOpaque(member)
}

/** Convert a validated text id into the branded identifier used internally. */
export function idOf(value: string): Id {
  return asId(value)
}
