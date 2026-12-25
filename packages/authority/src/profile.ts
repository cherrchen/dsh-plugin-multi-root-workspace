/**
 * Profile identity operations over the Identity Index and the Authority Store:
 * controlled copy, explicit rename and explicit rebind.
 *
 * The Identity Index only coordinates identity (which Store a Profile binds to,
 * from which Store it was copied, and its binding epoch); it never stores
 * grants. Authorization stays in the Store. These functions therefore split
 * every operation along that same line:
 *
 * - **Copy** creates a new Profile identity and a new Store. It copies only
 *   local stored grants that the caller attests currently available, never
 *   remote registrations, host runs, migration/export rows, commits, receipts,
 *   credentials or secrets. Without a separate confirmation bound to the
 *   source revision and selection it downgrades every copied grant to
 *   `read-only` (default least privilege: no additional-root write permission
 *   before the user confirms). A copy never reuses the source Store, so there
 *   is no duplicate authority core. A target Profile, locator, anchor or Store
 *   that is already bound is refused.
 * - **Rename** is an explicit rebind of the locator that keeps the Store and
 *   authority: it requires a plan attesting the old locator exited and
 *   identity continuity, moves the Index binding to `rebinding`, advances the
 *   Store binding epoch, and only then publishes the new locator.
 * - **Rebind** additionally changes the physical anchor (the Profile object
 *   moved or was re-materialized) and follows the same ordered transition.
 *
 * Each transition is keyed by its operation id, so an interrupted step
 * converges when the same operation is retried; a different operation cannot
 * take over an in-progress rebind. Old-epoch requests are refused with
 * `binding-stale` through {@link verifyProfileBinding}.
 */
import type {
  AuthorityStore,
  Budget,
  IdentityBinding,
  Lease,
  MigrationRecord,
  PhysicalAnchor,
  Profile,
  Receipt,
  RegistryAggregate,
  RegistrySnapshot,
  Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Access, Hash, Id, RootAnchor, RootId, StoreId, U64, WorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import { createWorkspaceKey, isLosslessText, isSha256Hex } from '@dsh-plugin-multi-root-workspace/domain'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { migrationAllowsOpen, verifyHighWater } from './migration.ts'

/** First grant epoch of a copied grant. */
const COPIED_GRANT_EPOCH: U64 = '1' as U64
/** First availability epoch of a copied grant. */
const COPIED_AVAILABILITY_EPOCH: U64 = '1' as U64
/** Largest epoch representable by the SQLite identity index (signed 64-bit). */
const MAX_EPOCH = 9223372036854775807n

function hashOf(value: unknown): Hash {
  return sha256Hex(canonicalJson(value))
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function isHash(value: unknown): value is Hash {
  return typeof value === 'string' && isSha256Hex(value)
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && isLosslessText(value)
}

function isU64Text(value: unknown): value is U64 {
  return typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value) && BigInt(value) <= MAX_EPOCH
}

function asId(value: string): Id {
  return value as Id
}

function asU64(value: string): U64 {
  return value as U64
}

function nextEpoch(epoch: U64): U64 | null {
  const numeric = BigInt(epoch) + 1n
  return numeric > MAX_EPOCH ? null : asU64(numeric.toString())
}

function keyId(key: WorkspaceKey): string {
  return `${key.store}\u0000${key.primarySpelling}`
}

/* -------------------------------------------------------------------------- */
/* Binding epoch checks                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Verify that a Profile request was issued for the currently active binding
 * epoch of its Store. A retired, reserved or rebinding binding, a binding for
 * another Store, and any old epoch all fail closed; old-epoch requests receive
 * `binding-stale` so a retired connection cannot be reused after rename/rebind.
 *
 * @param input - the stored binding (or null), profile id, Store id and the epoch the request carries.
 * @returns the active binding when every coordinate matches.
 */
export function verifyProfileBinding(input: Readonly<{
  binding: IdentityBinding | null
  profile: Id
  store: StoreId
  epoch: U64
}>): Result<IdentityBinding> {
  const { binding, profile, store, epoch } = input
  if (binding === null) {
    return fail('profile-not-found', `profile ${JSON.stringify(profile)} has no identity binding`, { scope: 'session' })
  }
  if (binding.profile !== profile) {
    return fail('profile-mismatch', `the identity binding belongs to profile ${JSON.stringify(binding.profile)}, not ${JSON.stringify(profile)}`, { scope: 'session' })
  }
  if (binding.phase === 'retired') {
    return fail('binding-retired', `profile ${JSON.stringify(profile)} is retired`, { scope: 'session' })
  }
  if (binding.phase === 'reserved') {
    return fail('binding-stale', `profile ${JSON.stringify(profile)} is reserved and not active`, { scope: 'session' })
  }
  if (binding.phase === 'rebinding') {
    return fail('binding-stale', `profile ${JSON.stringify(profile)} is being rebound; old connections are retired`, { scope: 'session' })
  }
  if (binding.store !== store) {
    return fail('profile-mismatch', `profile ${JSON.stringify(profile)} is bound to Store ${JSON.stringify(binding.store)}, not ${JSON.stringify(store)}`, { scope: 'session' })
  }
  if (binding.epoch !== epoch) {
    return fail(
      'binding-stale',
      `profile ${JSON.stringify(profile)} has binding epoch ${binding.epoch}, not ${epoch}; the old epoch is retired`,
      { scope: 'session' },
    )
  }
  return ok(binding)
}

/* -------------------------------------------------------------------------- */
/* Profile copy                                                               */
/* -------------------------------------------------------------------------- */

/** Availability observation the caller attests for one source member before copy. */
export type ProfileCopyAvailability = 'available' | 'missing' | 'redirected' | 'unprovable' | 'withheld'

/**
 * Explicit copy confirmation bound to the source revision and the exact
 * selection. Without it, copied grants are downgraded to `read-only`.
 */
export type ProfileCopyConfirmation = Readonly<{
  plan: Id
  token: string
  /** Source Store revision the user confirmed; a newer revision makes the confirmation stale. */
  sourceRev: U64
  /** Digest of the preserved-access selection that was confirmed. */
  selectionDigest: Hash
}>

/** Input of {@link copyProfile}. */
export type ProfileCopyInput = Readonly<{
  op: Id
  profile: Id
  sourceStore: AuthorityStore
  sourceLease: Lease
  sourceBudget: Budget
  /** Source migration row (or null). An unsealed source migration refuses the copy. */
  sourceMigration?: MigrationRecord | null
  /** Target Store: a fresh, empty Store with a different StoreId. */
  targetStore: AuthorityStore
  targetLease: Lease
  targetBudget: Budget
  /** New Profile identity and its fresh locator/anchor/run. */
  targetProfile: Id
  targetLocator: Hash
  targetAnchor: Hash
  targetRun: Id
  targetEpoch: U64
  /**
   * Attested availability of a source member. Only `available` is copied.
   * When omitted, a verified physical anchor counts as durable-eligible and a
   * `pending-record` legacy anchor is never copied.
   */
  availability?: (aggregate: RegistryAggregate) => ProfileCopyAvailability
  /** Separate copy confirmation; omitted means least-privilege read-only copies. */
  confirmation?: ProfileCopyConfirmation
}>

/** One copied member and its access before/after the copy. */
export type CopiedProfileMember = Readonly<{
  primarySpelling: string
  memberId: Id
  spelling: string
  sourceAccess: Access
  access: Access
}>

/** One source member excluded from a copy and why. */
export type SkippedProfileMember = Readonly<{
  primarySpelling: string
  memberId: Id
  spelling: string
  reason: 'legacy-unconfirmed' | 'missing' | 'redirected' | 'unprovable' | 'withheld' | 'invalid-binding'
}>

/** Successful copy outcome. */
export type ProfileCopyOutcome = Readonly<{
  profile: Profile
  binding: IdentityBinding
  sourceStore: StoreId
  sourceRevision: U64
  selectionDigest: Hash
  /** True when write-capable grants were copied as read-only because no confirmation was supplied. */
  accessDowngraded: boolean
  confirmed: boolean
  copied: readonly CopiedProfileMember[]
  skipped: readonly SkippedProfileMember[]
  skippedRemoteGrants: number
  stateDigest: Hash
}>

type PlannedCopyMember = Readonly<{
  key: WorkspaceKey
  primarySpelling: string
  rootRef: RootId
  memberId: Id
  spelling: string
  alias?: string
  aliasId?: string
  addedAt: string
  position: number
  skillsEnabled: boolean
  sourceAccess: Access
  access: Access
  canonical: string
  anchor: Extract<RootAnchor, { kind: 'verified' }>
  proofKind: string
  physical: PhysicalAnchor
  incarnation: Id
}>

function defaultCopyAvailability(aggregate: RegistryAggregate): ProfileCopyAvailability {
  return aggregate.aggregate.root.anchor.kind === 'verified' ? 'available' : 'withheld'
}

function copyRootRefFor(targetStore: StoreId, sourceStore: StoreId, sourceRev: U64, primarySpelling: string, memberId: Id): RootId {
  return `copy-root-${sha256Hex(canonicalJson({ v: 1, kind: 'profile-copy-root', targetStore, sourceStore, sourceRev, primarySpelling, memberId })).slice(0, 32)}` as Id
}

function copyIncarnationFor(targetStore: StoreId, sourceStore: StoreId, sourceRev: U64, primarySpelling: string, memberId: Id): Id {
  return `copy-grant-${sha256Hex(canonicalJson({ v: 1, kind: 'profile-copy-grant', targetStore, sourceStore, sourceRev, primarySpelling, memberId })).slice(0, 32)}` as Id
}

function copySelectionDigest(input: Readonly<{
  sourceStore: StoreId
  sourceRev: U64
  targetProfile: Id
  targetLocator: Hash
  targetAnchor: Hash
  members: readonly Readonly<{ primarySpelling: string; memberId: Id; rootRef: RootId; spelling: string; access: Access }>[]
}>): Hash {
  return hashOf({
    v: 1,
    kind: 'profile-copy-selection',
    sourceStore: input.sourceStore,
    sourceRev: input.sourceRev,
    targetProfile: input.targetProfile,
    targetLocator: input.targetLocator,
    targetAnchor: input.targetAnchor,
    members: input.members
      .slice()
      .sort((left, right) => compareText(left.primarySpelling, right.primarySpelling) || compareText(left.memberId, right.memberId))
      .map(member => ({
        primarySpelling: member.primarySpelling,
        memberId: member.memberId,
        rootRef: member.rootRef,
        spelling: member.spelling,
        access: member.access,
      })),
  })
}

type CopyFingerprintMember = Readonly<{
  memberId: string
  rootRef: string
  spelling: string
  alias: string | null
  aliasId: string | null
  addedAt: string
  position: number
  skillsEnabled: boolean
  access: string
  canonical: string
  anchorKind: string
  anchorCanonical: string
  proofKind: string
  physical: PhysicalAnchor | null
  grantEpoch: string
  availabilityEpoch: string
  incarnation: string
}>

type CopyFingerprint = Readonly<{
  primarySpelling: string
  members: readonly CopyFingerprintMember[]
}>

function expectedCopyFingerprints(plans: readonly PlannedCopyMember[]): readonly CopyFingerprint[] {
  const groups = new Map<string, { key: WorkspaceKey; members: PlannedCopyMember[] }>()
  for (const plan of plans) {
    const id = keyId(plan.key)
    const group = groups.get(id) ?? { key: plan.key, members: [] }
    group.members.push(plan)
    groups.set(id, group)
  }
  return [...groups.values()]
    .sort((left, right) => compareText(left.key.primarySpelling, right.key.primarySpelling))
    .map(group => ({
      primarySpelling: group.key.primarySpelling,
      members: group.members
        .slice()
        .sort((left, right) => left.position - right.position || compareText(left.memberId, right.memberId))
        .map(member => ({
          memberId: member.memberId,
          rootRef: member.rootRef,
          spelling: member.spelling,
          alias: member.alias ?? null,
          aliasId: member.aliasId ?? null,
          addedAt: member.addedAt,
          position: member.position,
          skillsEnabled: member.skillsEnabled,
          access: member.access,
          canonical: member.canonical,
          anchorKind: member.anchor.kind,
          anchorCanonical: member.anchor.canonical,
          proofKind: member.proofKind,
          physical: member.physical,
          grantEpoch: COPIED_GRANT_EPOCH,
          availabilityEpoch: COPIED_AVAILABILITY_EPOCH,
          incarnation: member.incarnation,
        })),
    }))
}

function copyMemberFingerprint(aggregate: RegistryAggregate): CopyFingerprintMember {
  const { root, membership, grant } = aggregate.aggregate
  return {
    memberId: membership.memberId,
    rootRef: membership.rootRef,
    spelling: membership.spelling,
    alias: membership.alias ?? null,
    aliasId: membership.aliasId ?? null,
    addedAt: membership.addedAt,
    position: membership.position,
    skillsEnabled: membership.skillsEnabled,
    access: grant.access,
    canonical: grant.canonical,
    anchorKind: root.anchor.kind,
    anchorCanonical: root.anchor.canonical,
    proofKind: aggregate.proofKind,
    physical: aggregate.physical,
    grantEpoch: grant.grantEpoch,
    availabilityEpoch: grant.availabilityEpoch,
    incarnation: grant.incarnation,
  }
}

function observedCopyFingerprints(snapshot: RegistrySnapshot): readonly CopyFingerprint[] {
  const groups = new Map<string, { primarySpelling: string; members: CopyFingerprintMember[] }>()
  for (const { key } of snapshot.workspaces) {
    groups.set(keyId(key), { primarySpelling: key.primarySpelling, members: [] })
  }
  for (const aggregate of snapshot.aggregates) {
    const group = groups.get(keyId(aggregate.aggregate.membership.key))
    if (group === undefined) continue
    group.members.push(copyMemberFingerprint(aggregate))
  }
  return [...groups.values()]
    .sort((left, right) => compareText(left.primarySpelling, right.primarySpelling))
    .map(group => ({
      primarySpelling: group.primarySpelling,
      members: group.members.slice().sort((left, right) => left.position - right.position || compareText(left.memberId, right.memberId)),
    }))
}

function copyStateDigest(op: Id, sourceStore: StoreId, sourceRev: U64, targetStore: StoreId, fingerprints: readonly CopyFingerprint[]): Hash {
  return hashOf({
    v: 1,
    kind: 'profile-copy-state',
    op,
    sourceStore,
    sourceRev,
    targetStore,
    workspaces: fingerprints.map(workspace => ({
      primarySpelling: workspace.primarySpelling,
      members: workspace.members.map(member => ({
        memberId: member.memberId,
        rootRef: member.rootRef,
        spelling: member.spelling,
        alias: member.alias,
        aliasId: member.aliasId,
        addedAt: member.addedAt,
        position: member.position,
        skillsEnabled: member.skillsEnabled,
        access: member.access,
        canonical: member.canonical,
        anchorKind: member.anchorKind,
        anchorCanonical: member.anchorCanonical,
        proofKind: member.proofKind,
        physical: member.physical,
        grantEpoch: member.grantEpoch,
        availabilityEpoch: member.availabilityEpoch,
        incarnation: member.incarnation,
      })),
    })),
  })
}

/** Verify the target Store snapshot matches the planned copied rows (and nothing else). */
function verifyCopySnapshot(
  snapshot: RegistrySnapshot,
  plans: readonly PlannedCopyMember[],
  op: Id,
  sourceStore: StoreId,
  sourceRev: U64,
  targetStore: StoreId,
  expectedDigest: Hash,
): { ok: true } | { ok: false; message: string } {
  if (snapshot.remoteGrants.length > 0 || snapshot.hostRuns.length > 0) {
    return { ok: false, message: 'the copy target holds remote grants or host runs; a Profile copy is a fresh identity' }
  }
  const planSpellings = new Set(plans.map(plan => keyId(plan.key)))
  if (snapshot.workspaces.length !== planSpellings.size) {
    return { ok: false, message: 'the copy target workspace rows do not match the copied selection' }
  }
  for (const row of snapshot.workspaces) {
    if (row.key.store !== targetStore || !planSpellings.has(keyId(row.key))) {
      return { ok: false, message: `the copy target holds an unexpected workspace ${JSON.stringify(row.key.primarySpelling)}` }
    }
    if (!row.legacyChecked) return { ok: false, message: `the copied workspace ${JSON.stringify(row.key.primarySpelling)} is not marked legacy-checked` }
  }
  if (snapshot.aggregates.length !== plans.length) {
    return { ok: false, message: 'the copy target member count does not match the copied selection' }
  }
  for (const aggregate of snapshot.aggregates) {
    const { key } = aggregate.aggregate.membership
    if (key.store !== targetStore || !planSpellings.has(keyId(key))) {
      return { ok: false, message: 'the copy target holds a member for an unexpected workspace' }
    }
  }
  const observedDigest = copyStateDigest(op, sourceStore, sourceRev, targetStore, observedCopyFingerprints(snapshot))
  if (observedDigest !== expectedDigest) {
    return { ok: false, message: 'the copied rows do not match the planned selection' }
  }
  return { ok: true }
}

function mapIdentityError(error: Readonly<{ code: string; message: string }>, conflictCode: string, conflictMessage: string): Readonly<{ code: string; message: string }> {
  if (error.code === 'identity-conflict') return { code: conflictCode, message: `${conflictMessage}: ${error.message}` }
  return { code: error.code, message: error.message }
}

/**
 * Copy one Profile into a new Profile identity and a fresh Store.
 *
 * The copy is least-privilege until explicitly confirmed: without a valid
 * {@link ProfileCopyConfirmation} every copied grant becomes `read-only` and
 * no additional-root write permission is granted; with a confirmation bound to
 * the current source revision and preserved-access selection, the source
 * access is copied. Only local stored grants that the availability attestation
 * reports `available` are copied; `pending-record` legacy roots, missing,
 * redirected, unprovable or withheld members are skipped. Remote
 * registrations, host runs, migration/export rows, commits, receipts and any
 * runtime credential or secret are never copied.
 *
 * The target Profile binding is reserved before rows are written and activated
 * only after the copied rows are verified; retrying the same operation
 * converges an interrupted copy. A different operation, an already-bound
 * target Profile, or a target Store/locator/anchor already in use is refused.
 *
 * @param input - source and target Stores, identities, availability attestation and optional confirmation.
 * @returns the copied selection, binding and verified state digest, or a denial.
 */
export async function copyProfile(input: ProfileCopyInput, write?: AuthorityStore['mutate'], commit?: ProfileCommit, abandoned?: ProfileCommit): Promise<Result<ProfileCopyOutcome>> {
  if (!isNonEmptyText(input.op)) return fail('invalid-profile-operation', 'a copy needs a non-empty lossless operation id')
  if (!isNonEmptyText(input.profile)) return fail('invalid-profile-operation', 'a copy needs a non-empty source profile id')
  if (!isNonEmptyText(input.targetProfile)) return fail('invalid-profile-operation', 'a copy needs a non-empty target profile id')
  if (!isNonEmptyText(input.targetRun)) return fail('invalid-profile-operation', 'a copy needs a non-empty target run id')
  if (!isHash(input.targetLocator) || !isHash(input.targetAnchor)) {
    return fail('invalid-profile-operation', 'the target locator and anchor must be SHA-256 digests')
  }
  if (!isU64Text(input.targetEpoch) || input.targetEpoch === '0') {
    return fail('invalid-profile-operation', 'the target binding epoch must be a positive canonical U64')
  }
  if (input.targetProfile === input.profile) {
    return fail('profile-copy-conflict', 'a Profile copy needs a new Profile identity')
  }
  if (input.targetStore.store === input.sourceStore.store) {
    return fail('profile-copy-conflict', 'a Profile copy needs a new Store; the source Store cannot be shared as a duplicate authority core')
  }
  if (input.sourceMigration !== undefined && input.sourceMigration !== null) {
    const allowed = migrationAllowsOpen(input.sourceMigration)
    if (!allowed.ok) return fail(allowed.error.code, allowed.error.message, { scope: 'operation' })
  }
  const sourceMeta = input.sourceStore.info(input.sourceLease)
  if (!sourceMeta.ok) return fail(sourceMeta.error.code, sourceMeta.error.message)
  if (sourceMeta.value.phase !== 'live') {
    return fail('profile-copy-unavailable', `the source Store phase is ${sourceMeta.value.phase}; only a live Store can be copied`, { scope: 'host' })
  }
  const sourceBindingResult = input.sourceStore.identity.binding(input.profile)
  if (!sourceBindingResult.ok) return fail(sourceBindingResult.error.code, sourceBindingResult.error.message)
  const sourceVerified = verifyProfileBinding({
    binding: sourceBindingResult.value,
    profile: input.profile,
    store: input.sourceStore.store,
    epoch: sourceMeta.value.bindingEpoch,
  })
  if (!sourceVerified.ok) return fail(sourceVerified.error.code, sourceVerified.error.message)
  const sourceSnapshot = input.sourceStore.snapshot(input.sourceLease)
  if (!sourceSnapshot.ok) return fail(sourceSnapshot.error.code, sourceSnapshot.error.message)
  const sourceRev = sourceSnapshot.value.meta.rev

  const targetMeta = input.targetStore.info(input.targetLease)
  if (!targetMeta.ok) return fail(targetMeta.error.code, targetMeta.error.message)
  if (targetMeta.value.phase !== 'live') {
    return fail('profile-copy-unavailable', `the target Store phase is ${targetMeta.value.phase}; the copy target must be a live, fresh Store`, { scope: 'host' })
  }
  if (BigInt(targetMeta.value.bindingEpoch) > BigInt(input.targetEpoch)) {
    return fail(
      'binding-stale',
      `the target Store binding epoch is ${targetMeta.value.bindingEpoch}; a copy cannot regress it to ${input.targetEpoch}`,
      { scope: 'session' },
    )
  }
  const identity = input.targetStore.identity
  const targetBindings = identity.bindingsForStore(input.targetStore.store)
  if (!targetBindings.ok) return fail(targetBindings.error.code, targetBindings.error.message)
  let reservedBinding: IdentityBinding | null = null
  const existingTarget = identity.binding(input.targetProfile)
  if (!existingTarget.ok) return fail(existingTarget.error.code, existingTarget.error.message)
  if (existingTarget.value !== null) {
    const existing = existingTarget.value
    const resumable = existing.phase === 'reserved'
      && existing.locator === input.targetLocator && existing.anchor === input.targetAnchor
      && existing.store === input.targetStore.store && existing.epoch === input.targetEpoch
      && existing.sourceStore === input.sourceStore.store
    if (!resumable) {
      return fail(
        'profile-copy-conflict',
        `profile ${JSON.stringify(input.targetProfile)} is already bound; a copy never overwrites or duplicates an existing Profile binding`,
        { scope: 'session' },
      )
    }
    reservedBinding = existing
  }
  if (reservedBinding === null && targetBindings.value.length > 0) {
    return fail(
      'profile-copy-conflict',
      `the target Store ${JSON.stringify(input.targetStore.store)} is already bound to another Profile; a copy needs a fresh Store`,
      { scope: 'session' },
    )
  }

  // Select eligible members from the source snapshot.
  const availability = input.availability ?? defaultCopyAvailability
  const eligible: Array<Readonly<{ aggregate: RegistryAggregate; primarySpelling: string; availability: ProfileCopyAvailability }>> = []
  const skipped: SkippedProfileMember[] = []
  for (const aggregate of sourceSnapshot.value.aggregates) {
    const { root, membership, grant } = aggregate.aggregate
    const primarySpelling = membership.key.primarySpelling
    const base = { primarySpelling, memberId: membership.memberId, spelling: membership.spelling }
    const validBinding = aggregate.aggregate.root.ref === membership.rootRef
      && membership.rootRef === grant.rootRef
      && membership.memberId === grant.memberId
      && membership.key.store === sourceMeta.value.store
      && grant.key.store === sourceMeta.value.store
      && grant.key.primarySpelling === primarySpelling
      && membership.key.primarySpelling === primarySpelling
      && root.anchor.canonical === grant.canonical
      && (root.anchor.kind === 'pending-record'
        ? grant.anchor.kind === 'pending-record'
        : grant.anchor.kind === 'verified'
          && grant.anchor.volume === root.anchor.volume
          && grant.anchor.object === root.anchor.object
          && grant.anchor.reuse === root.anchor.reuse)
    if (!validBinding) {
      skipped.push({ ...base, reason: 'invalid-binding' })
      continue
    }
    if (root.anchor.kind === 'pending-record') {
      skipped.push({ ...base, reason: 'legacy-unconfirmed' })
      continue
    }
    const observed = availability(aggregate)
    if (observed !== 'available') {
      skipped.push({ ...base, reason: observed === 'withheld' ? 'withheld' : observed })
      continue
    }
    eligible.push({ aggregate, primarySpelling, availability: observed })
  }
  eligible.sort((left, right) =>
    compareText(left.primarySpelling, right.primarySpelling)
    || left.aggregate.aggregate.membership.position - right.aggregate.aggregate.membership.position
    || compareText(left.aggregate.aggregate.membership.memberId, right.aggregate.aggregate.membership.memberId))

  // Plan the copied rows; unconfirmed copies downgrade to read-only.
  const confirmed = input.confirmation !== undefined
  const plans: PlannedCopyMember[] = []
  const copied: CopiedProfileMember[] = []
  const confirmedSelectionMembers: Array<Readonly<{ primarySpelling: string; memberId: Id; rootRef: RootId; spelling: string; access: Access }>> = []
  for (const item of eligible) {
    const { root, membership, grant } = item.aggregate.aggregate
    const keyResult = createWorkspaceKey(input.targetStore.store, item.primarySpelling)
    if (!keyResult.ok) {
      return fail('profile-copy-conflict', `the source workspace spelling ${JSON.stringify(item.primarySpelling)} is not a valid WorkspaceKey: ${keyResult.error.message}`)
    }
    const key = keyResult.value
    const anchor = root.anchor
    if (anchor.kind !== 'verified' || item.aggregate.physical === null || item.aggregate.proofKind === 'legacy') {
      return fail('profile-copy-inconsistent', `member ${JSON.stringify(membership.memberId)} has an incomplete physical anchor and cannot be copied`)
    }
    const rootRef = copyRootRefFor(input.targetStore.store, input.sourceStore.store, sourceRev, item.primarySpelling, membership.memberId)
    const copiedAccess: Access = confirmed ? grant.access : 'read-only'
    const plan: PlannedCopyMember = {
      key,
      primarySpelling: item.primarySpelling,
      rootRef,
      memberId: membership.memberId,
      spelling: membership.spelling,
      ...(membership.alias === undefined ? {} : { alias: membership.alias }),
      ...(membership.aliasId === undefined ? {} : { aliasId: membership.aliasId }),
      addedAt: membership.addedAt,
      position: membership.position,
      skillsEnabled: membership.skillsEnabled,
      sourceAccess: grant.access,
      access: copiedAccess,
      canonical: grant.canonical,
      anchor: { kind: 'verified', canonical: anchor.canonical, volume: anchor.volume, object: anchor.object, reuse: anchor.reuse },
      proofKind: item.aggregate.proofKind,
      physical: item.aggregate.physical,
      incarnation: copyIncarnationFor(input.targetStore.store, input.sourceStore.store, sourceRev, item.primarySpelling, membership.memberId),
    }
    plans.push(plan)
    copied.push({
      primarySpelling: item.primarySpelling,
      memberId: membership.memberId,
      spelling: membership.spelling,
      sourceAccess: grant.access,
      access: copiedAccess,
    })
    confirmedSelectionMembers.push({
      primarySpelling: item.primarySpelling,
      memberId: membership.memberId,
      rootRef,
      spelling: membership.spelling,
      access: grant.access,
    })
  }

  const preservedSelectionDigest = copySelectionDigest({
    sourceStore: input.sourceStore.store,
    sourceRev,
    targetProfile: input.targetProfile,
    targetLocator: input.targetLocator,
    targetAnchor: input.targetAnchor,
    members: confirmedSelectionMembers,
  })
  const copiedSelectionMembers = confirmedSelectionMembers.map((member, index) => ({ ...member, access: plans[index]!.access }))
  const copiedSelectionDigest = copySelectionDigest({
    sourceStore: input.sourceStore.store,
    sourceRev,
    targetProfile: input.targetProfile,
    targetLocator: input.targetLocator,
    targetAnchor: input.targetAnchor,
    members: copiedSelectionMembers,
  })
  if (input.confirmation !== undefined) {
    const confirmation = input.confirmation
    if (!isNonEmptyText(confirmation.plan) || !isNonEmptyText(confirmation.token)) {
      return fail('confirmation-required', 'the copy confirmation needs a plan and token', { scope: 'operation' })
    }
    if (!isHash(confirmation.selectionDigest)) {
      return fail('confirmation-invalid', 'the copy confirmation carries no valid selection digest', { scope: 'operation' })
    }
    if (confirmation.sourceRev !== sourceRev) {
      return fail(
        'profile-copy-stale',
        `the source Store changed to revision ${sourceRev} after the copy was confirmed for revision ${confirmation.sourceRev}; re-read the source and confirm again`,
        { scope: 'operation' },
      )
    }
    if (confirmation.selectionDigest !== preservedSelectionDigest) {
      return fail(
        'confirmation-invalid',
        'the copy confirmation is bound to a different source selection or target Profile identity',
        { scope: 'operation' },
      )
    }
  }
  const selectionDigest = confirmed ? preservedSelectionDigest : copiedSelectionDigest
  const expectedDigest = copyStateDigest(input.op, input.sourceStore.store, sourceRev, input.targetStore.store, expectedCopyFingerprints(plans))
  const accessDowngraded = !confirmed && copied.some(member => member.sourceAccess !== 'read-only')

  const reservation = copyReservation(input.op, input.targetEpoch, selectionDigest, expectedDigest, commit)
  const expectedReservation = abandoned
    ? copyReservation(input.op, input.targetEpoch, selectionDigest, expectedDigest, abandoned)
    : reservation
  if (targetMeta.value.rev !== '0' || (reservedBinding && reservedBinding.operation !== expectedReservation)) {
    return fail('profile-copy-conflict', 'a committed copy requires receipt recovery; a changed reservation cannot be reused')
  }

  if (abandoned) {
    if (!reservedBinding || !confirmed || !commit || !write || commit.actor !== abandoned.actor ||
      commit.request === abandoned.request || commit.digest === abandoned.digest) {
      return fail('profile-copy-conflict', 'replacing a fork reservation requires a fresh confirmation from the same actor')
    }
    const ledger = input.targetStore.commitRecord(input.targetLease, abandoned.request)
    if (!ledger.ok) return ledger
    const receipt = input.targetStore.receipt(input.targetLease, abandoned.actor, abandoned.request)
    if (!receipt.ok) return receipt
    if (ledger.value || receipt.value) return fail('profile-copy-conflict', 'a committed fork requires receipt recovery')
    const water = await verifyHighWater({ store: input.targetStore, lease: input.targetLease })
    if (!water.ok) return water
  }

  // Reserve the new Profile identity before writing any row.
  if (reservedBinding === null) {
    const draft: IdentityBinding = {
      profile: input.targetProfile,
      locator: input.targetLocator,
      anchor: input.targetAnchor,
      store: input.targetStore.store,
      epoch: input.targetEpoch,
      phase: 'reserved',
      sourceStore: input.sourceStore.store,
      operation: reservation,
    }
    const bound = identity.bind(draft)
    if (!bound.ok) {
      const mapped = mapIdentityError(bound.error, 'profile-copy-conflict', 'the copy target identity is already in use')
      return fail(mapped.code, mapped.message, { scope: 'session' })
    }
    reservedBinding = bound.value
  }

  // Write the copied rows once; an interrupted copy may already hold exactly these rows.
  const targetSnapshot = input.targetStore.snapshot(input.targetLease)
  if (!targetSnapshot.ok) return fail(targetSnapshot.error.code, targetSnapshot.error.message)
  const targetIsEmpty = targetSnapshot.value.workspaces.length === 0
    && targetSnapshot.value.aggregates.length === 0
    && targetSnapshot.value.remoteGrants.length === 0
    && targetSnapshot.value.hostRuns.length === 0
  if (!targetIsEmpty) {
    if (commit) return fail('profile-copy-conflict', 'a confirmed copy needs an empty, uncommitted Store')
    // Standalone copies can resume after a non-revision mutation.
    if (targetMeta.value.bindingEpoch !== input.targetEpoch) {
      return fail(
        'binding-stale',
        `the target Store already holds copied rows at binding epoch ${targetMeta.value.bindingEpoch}, not ${input.targetEpoch}`,
        { scope: 'session' },
      )
    }
    const existingCheck = verifyCopySnapshot(
      targetSnapshot.value,
      plans,
      input.op,
      input.sourceStore.store,
      sourceRev,
      input.targetStore.store,
      expectedDigest,
    )
    if (!existingCheck.ok) {
      return fail('profile-copy-conflict', `the target Store already holds different rows: ${existingCheck.message}`, { scope: 'operation' })
    }
  } else {
    // Only an unchanged, empty target may exchange the old reservation. Recheck
    // the exact Index row after all reads, including the high-water check.
    if (abandoned) {
      const updated = identity.update({ ...reservedBinding, operation: reservation }, reservedBinding)
      if (!updated.ok) return updated
      reservedBinding = updated.value
    }
    const written = await (write ?? input.targetStore.mutate.bind(input.targetStore))<null>(input.targetLease, targetMeta.value.gen, (tx) => {
      const differing = plans.find(plan => tx.readAggregates(plan.key).length > 0 || tx.readRemoteGrants(plan.key).length > 0)
      if (differing !== undefined) {
        return fail('profile-copy-conflict', `workspace ${JSON.stringify(differing.primarySpelling)} already holds rows in the copy target`)
      }
      // A fresh Store starts at binding epoch 1 matching the first Profile binding; the copy
      // publishes its binding epoch with the rows and may only advance an already-fresh epoch.
      tx.setBindingEpoch(input.targetEpoch)
      const seen = new Set<string>()
      for (const plan of plans) {
        const id = keyId(plan.key)
        if (!seen.has(id)) {
          seen.add(id)
          tx.ensureWorkspace(plan.key)
          tx.setLegacyChecked(plan.key, true)
        }
        tx.putRoot({
          root: { ref: plan.rootRef, anchor: plan.anchor },
          proofKind: plan.proofKind,
          physical: plan.physical,
        })
        tx.putMembership({
          key: plan.key,
          memberId: plan.memberId,
          rootRef: plan.rootRef,
          spelling: plan.spelling,
          ...(plan.alias === undefined ? {} : { alias: plan.alias }),
          ...(plan.aliasId === undefined ? {} : { aliasId: plan.aliasId }),
          addedAt: plan.addedAt,
          position: plan.position,
          skillsEnabled: plan.skillsEnabled,
        })
        tx.putGrant({
          key: plan.key,
          memberId: plan.memberId,
          rootRef: plan.rootRef,
          access: plan.access,
          canonical: plan.canonical,
          anchor: plan.anchor,
          grantEpoch: COPIED_GRANT_EPOCH,
          availabilityEpoch: COPIED_AVAILABILITY_EPOCH,
          incarnation: plan.incarnation,
        })
      }
      return ok(null)
    }, input.targetBudget)
    if (!written.ok) {
      return fail(written.error.code, written.error.message, {
        scope: 'operation',
        remedy: 'the copy transaction rolled back; the reserved binding is not active and the same operation may be retried',
      })
    }
    const afterWrite = input.targetStore.snapshot(input.targetLease)
    if (!afterWrite.ok) {
      return fail(afterWrite.error.code, afterWrite.error.message, {
        scope: 'operation',
        remedy: 'the copy rows were committed but could not be re-read; retry the same operation to verify and activate',
      })
    }
    const verified = verifyCopySnapshot(
      afterWrite.value,
      plans,
      input.op,
      input.sourceStore.store,
      sourceRev,
      input.targetStore.store,
      expectedDigest,
    )
    if (!verified.ok) {
      return fail('profile-copy-conflict', `the copied rows failed verification: ${verified.message}`, { scope: 'operation' })
    }
  }

  const targetInfo = input.targetStore.info(input.targetLease)
  if (!targetInfo.ok) return fail(targetInfo.error.code, targetInfo.error.message)
  if (targetInfo.value.bindingEpoch !== input.targetEpoch) {
    return fail('binding-stale', `the target Store binding epoch is ${targetInfo.value.bindingEpoch}, not ${input.targetEpoch}`, { scope: 'session' })
  }
  // Activate only after the copied rows are verified.
  if (commit) {
    const receipt = input.targetStore.receipt(input.targetLease, commit.actor, commit.request)
    if (!receipt.ok) return receipt
    if (receipt.value?.digest !== commit.digest || receipt.value.rev !== targetInfo.value.rev) {
      return fail('profile-copy-conflict', 'the target copy receipt is missing')
    }
  }
  const activated = identity.update({ ...reservedBinding, phase: 'active', operation: input.op }, reservedBinding)
  if (!activated.ok) {
    const mapped = mapIdentityError(activated.error, 'profile-copy-conflict', 'the copy target binding could not be activated')
    return fail(mapped.code, mapped.message, { scope: 'session' })
  }
  return ok({
    profile: {
      id: asId(input.targetProfile),
      store: input.targetStore.store,
      bindingEpoch: input.targetEpoch,
      anchor: input.targetAnchor,
      run: asId(input.targetRun),
    },
    binding: activated.value,
    sourceStore: input.sourceStore.store,
    sourceRevision: sourceRev,
    selectionDigest,
    accessDowngraded,
    confirmed,
    copied,
    skipped,
    skippedRemoteGrants: sourceSnapshot.value.remoteGrants.length,
    stateDigest: expectedDigest,
  })
}

/* -------------------------------------------------------------------------- */
/* Copy planning                                                              */
/* -------------------------------------------------------------------------- */

/** Input of {@link planProfileCopy}: the selection a user confirms before copying. */
export type ProfileCopyPlanInput = Readonly<{
  profile: Id
  sourceStore: AuthorityStore
  sourceLease: Lease
  sourceMigration?: MigrationRecord | null
  targetProfile: Id
  /** Target StoreId the copy will use; part of the selection digest. */
  targetStore: StoreId
  targetLocator: Hash
  targetAnchor: Hash
  availability?: (aggregate: RegistryAggregate) => ProfileCopyAvailability
}>

/** Proposed copy selection returned by {@link planProfileCopy} for user confirmation. */
export type ProfileCopyPlan = Readonly<{
  sourceStore: StoreId
  sourceRevision: U64
  targetProfile: Id
  targetStore: StoreId
  /** Digest to place in {@link ProfileCopyConfirmation.selectionDigest} for preserved access. */
  selectionDigest: Hash
  /** Members that would be copied with their source access preserved. */
  selected: readonly CopiedProfileMember[]
  skipped: readonly SkippedProfileMember[]
  skippedRemoteGrants: number
}>

/**
 * Compute the copy selection and selection digest to show a user before a
 * confirmed copy. This performs the same eligibility checks as
 * {@link copyProfile} but writes nothing; the returned `selectionDigest` binds
 * the preserved-access selection and target Profile identity for
 * {@link ProfileCopyConfirmation}.
 *
 * @param input - source Profile/Store/lease, target identity fields and availability attestation.
 * @returns the selected and skipped members with the confirmation digest, or a denial.
 */
export function planProfileCopy(input: ProfileCopyPlanInput): Result<ProfileCopyPlan> {
  if (!isNonEmptyText(input.profile)) return fail('invalid-profile-operation', 'a copy plan needs a non-empty source profile id')
  if (!isNonEmptyText(input.targetProfile)) return fail('invalid-profile-operation', 'a copy plan needs a non-empty target profile id')
  if (!isNonEmptyText(input.targetStore)) return fail('invalid-profile-operation', 'a copy plan needs a target Store id')
  if (!isHash(input.targetLocator) || !isHash(input.targetAnchor)) {
    return fail('invalid-profile-operation', 'the target locator and anchor must be SHA-256 digests')
  }
  if (input.targetProfile === input.profile) {
    return fail('profile-copy-conflict', 'a Profile copy needs a new Profile identity')
  }
  if (input.targetStore === input.sourceStore.store) {
    return fail('profile-copy-conflict', 'a Profile copy needs a new Store; the source Store cannot be shared as a duplicate authority core')
  }
  if (input.sourceMigration !== undefined && input.sourceMigration !== null) {
    const allowed = migrationAllowsOpen(input.sourceMigration)
    if (!allowed.ok) return fail(allowed.error.code, allowed.error.message, { scope: 'operation' })
  }
  const sourceMeta = input.sourceStore.info(input.sourceLease)
  if (!sourceMeta.ok) return fail(sourceMeta.error.code, sourceMeta.error.message)
  if (sourceMeta.value.phase !== 'live') {
    return fail('profile-copy-unavailable', `the source Store phase is ${sourceMeta.value.phase}; only a live Store can be copied`, { scope: 'host' })
  }
  const bindingResult = input.sourceStore.identity.binding(input.profile)
  if (!bindingResult.ok) return fail(bindingResult.error.code, bindingResult.error.message)
  const verified = verifyProfileBinding({
    binding: bindingResult.value,
    profile: input.profile,
    store: input.sourceStore.store,
    epoch: sourceMeta.value.bindingEpoch,
  })
  if (!verified.ok) return fail(verified.error.code, verified.error.message)
  const snapshot = input.sourceStore.snapshot(input.sourceLease)
  if (!snapshot.ok) return fail(snapshot.error.code, snapshot.error.message)
  const sourceRev = snapshot.value.meta.rev
  const availability = input.availability ?? defaultCopyAvailability
  const skipped: SkippedProfileMember[] = []
  const members: Array<Readonly<{ primarySpelling: string; memberId: Id; rootRef: RootId; spelling: string; access: Access }>> = []
  const selected: CopiedProfileMember[] = []
  for (const aggregate of snapshot.value.aggregates) {
    const { root, membership, grant } = aggregate.aggregate
    const primarySpelling = membership.key.primarySpelling
    const base = { primarySpelling, memberId: membership.memberId, spelling: membership.spelling }
    const validBinding = root.ref === membership.rootRef
      && membership.rootRef === grant.rootRef
      && membership.memberId === grant.memberId
      && membership.key.store === sourceMeta.value.store
      && grant.key.store === sourceMeta.value.store
      && grant.key.primarySpelling === primarySpelling
      && membership.key.primarySpelling === primarySpelling
      && root.anchor.canonical === grant.canonical
      && (root.anchor.kind === 'pending-record'
        ? grant.anchor.kind === 'pending-record'
        : grant.anchor.kind === 'verified'
          && grant.anchor.volume === root.anchor.volume
          && grant.anchor.object === root.anchor.object
          && grant.anchor.reuse === root.anchor.reuse)
    if (!validBinding) {
      skipped.push({ ...base, reason: 'invalid-binding' })
      continue
    }
    if (root.anchor.kind === 'pending-record') {
      skipped.push({ ...base, reason: 'legacy-unconfirmed' })
      continue
    }
    const observed = availability(aggregate)
    if (observed !== 'available') {
      skipped.push({ ...base, reason: observed === 'withheld' ? 'withheld' : observed })
      continue
    }
    const rootRef = copyRootRefFor(input.targetStore, input.sourceStore.store, sourceRev, primarySpelling, membership.memberId)
    members.push({ primarySpelling, memberId: membership.memberId, rootRef, spelling: membership.spelling, access: grant.access })
    selected.push({
      primarySpelling,
      memberId: membership.memberId,
      spelling: membership.spelling,
      sourceAccess: grant.access,
      access: grant.access,
    })
  }
  const order = selected.map((member, index) => ({ member, index })).sort((left, right) =>
    compareText(left.member.primarySpelling, right.member.primarySpelling)
    || compareText(left.member.memberId, right.member.memberId))
  selected.splice(0, selected.length, ...order.map(item => item.member))
  const selectionDigest = copySelectionDigest({
    sourceStore: input.sourceStore.store,
    sourceRev,
    targetProfile: input.targetProfile,
    targetLocator: input.targetLocator,
    targetAnchor: input.targetAnchor,
    members,
  })
  return ok({
    sourceStore: input.sourceStore.store,
    sourceRevision: sourceRev,
    targetProfile: input.targetProfile,
    targetStore: input.targetStore,
    selectionDigest,
    selected,
    skipped,
    skippedRemoteGrants: snapshot.value.remoteGrants.length,
  })
}

/* -------------------------------------------------------------------------- */
/* Rename and rebind                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Explicit identity-continuity plan for a rename or rebind. The plan attests
 * that the old locator exited and that the old and new locator/anchor describe
 * the same Profile identity; this module validates the plan and binds it to
 * the current binding epoch, but the Host/launcher owns the actual exit
 * observation and continuity evidence.
 */
export type ProfileContinuityPlan = Readonly<{
  plan: Id
  token: string
  /** Binding epoch the plan was proposed against. */
  fromEpoch: U64
  oldLocator: Hash
  newLocator: Hash
  oldAnchor: Hash
  newAnchor: Hash
  /** True only when the old Profile path exited and no live connection remains. */
  oldLocatorExited: true
  /** Digest of the exit observation. */
  exitProof: Hash
  /** Digest of the identity-continuity evidence tying old and new locator/anchor to this Profile. */
  continuityProof: Hash
}>

/** Input of {@link renameProfile}: keeps the Store, anchor and authority; changes the locator. */
export type ProfileRenameInput = Readonly<{
  profile: Id
  op: Id
  store: AuthorityStore
  lease: Lease
  budget: Budget
  /** New locator digest; must differ from the bound locator. */
  newLocator: Hash
  plan: ProfileContinuityPlan
}>

/** Input of {@link rebindProfile}: keeps the Store and authority; changes the locator and/or physical anchor. */
export type ProfileRebindInput = Readonly<{
  profile: Id
  op: Id
  store: AuthorityStore
  lease: Lease
  budget: Budget
  newLocator: Hash
  newAnchor: Hash
  plan: ProfileContinuityPlan
}>

/** Successful rename or rebind outcome with the retired epoch and continuity evidence. */
export type ProfileTransitionOutcome = Readonly<{
  kind: 'rename' | 'rebind'
  binding: IdentityBinding
  previous: Readonly<{ locator: Hash; anchor: Hash; epoch: U64 }>
  /** The binding epoch retired by this transition; requests carrying it fail `binding-stale`. */
  retiredEpoch: U64
  newEpoch: U64
  evidence: Readonly<{
    plan: Id
    tokenDigest: Hash
    oldLocator: Hash
    newLocator: Hash
    oldAnchor: Hash
    newAnchor: Hash
    exitProof: Hash
    continuityProof: Hash
  }>
  /** True when the same operation was already completed and this call only observed it. */
  idempotent: boolean
}>

function validateContinuityPlan(plan: ProfileContinuityPlan): Result<Readonly<{ tokenDigest: Hash }>> {
  if (plan === undefined || typeof plan !== 'object') {
    return fail('profile-rebind-plan-required', 'a rename or rebind requires an explicit continuity plan', { scope: 'session' })
  }
  if (!isNonEmptyText(plan.plan) || !isNonEmptyText(plan.token)) {
    return fail('profile-rebind-plan-required', 'the continuity plan needs a plan id and a token', { scope: 'session' })
  }
  if (!isU64Text(plan.fromEpoch)) return fail('profile-rebind-plan-invalid', 'the continuity plan has no valid fromEpoch', { scope: 'session' })
  if (!isHash(plan.oldLocator) || !isHash(plan.newLocator) || !isHash(plan.oldAnchor) || !isHash(plan.newAnchor)) {
    return fail('profile-rebind-plan-invalid', 'the continuity plan must name old and new locator and anchor digests', { scope: 'session' })
  }
  if (plan.oldLocatorExited !== true) {
    return fail('profile-rebind-plan-invalid', 'the continuity plan does not attest that the old locator exited', { scope: 'session' })
  }
  if (!isHash(plan.exitProof) || !isHash(plan.continuityProof)) {
    return fail('profile-rebind-plan-invalid', 'the continuity plan must carry exit and continuity proofs', { scope: 'session' })
  }
  return ok({ tokenDigest: sha256Hex(plan.token) })
}

export type ProfileCommit = { actor: Id; request: Id; digest: Hash }

function copyReservation(op: Id, epoch: U64, selection: Hash, state: Hash, commit?: ProfileCommit): Id {
  return asId(hashOf({ kind: 'fork', op, epoch, selection, state, commit: commit ?? null }))
}

/** Reconcile a committed fork solely from the receiving Store, without replaying a grant. */
export async function recoverProfileCopy(
  store: AuthorityStore, lease: Lease, profile: Id, op: Id, actor: Id, request: Id, selection: Hash, sourceRev: U64,
): Promise<Result<Receipt>> {
  const water = await verifyHighWater({ store, lease })
  if (!water.ok) return water
  const current = store.identity.binding(profile)
  if (!current.ok) return current
  const binding = current.value
  const snapshot = store.snapshot(lease)
  if (!snapshot.ok) return snapshot
  const { meta, workspaces, aggregates, remoteGrants, hostRuns } = snapshot.value
  const receipt = store.receiptRecord(lease, actor, request)
  if (!receipt.ok) return receipt
  const record = receipt.value
  if (!binding || binding.store !== store.store || !binding.sourceStore || binding.epoch !== meta.bindingEpoch ||
      !record || record.rev !== '1' || meta.rev !== record.rev || !isU64Text(sourceRev) ||
      record.summary !== canonicalJson(['fork', op, store.store, profile, selection, String(aggregates.length), sourceRev])) {
    return fail('profile-copy-conflict', 'no matching fork receipt at the target revision')
  }
  const { id, rev, digest } = record
  if (binding.phase === 'active' && binding.operation === op) return ok({ id, request, rev, digest })
  const state = copyStateDigest(op, binding.sourceStore, sourceRev, store.store, observedCopyFingerprints(snapshot.value))
  const expected = copyReservation(op, binding.epoch, selection, state, { actor, request, digest })
  const actual = copySelectionDigest({
    sourceStore: binding.sourceStore, sourceRev, targetProfile: profile, targetLocator: binding.locator, targetAnchor: binding.anchor,
    members: aggregates.map(({ aggregate: { membership, grant } }) => ({
      primarySpelling: membership.key.primarySpelling, memberId: membership.memberId, rootRef: membership.rootRef,
      spelling: membership.spelling, access: grant.access,
    })),
  })
  if (binding.phase !== 'reserved' || binding.operation !== expected || actual !== selection ||
    remoteGrants.length || hostRuns.length || workspaces.some(row => !row.legacyChecked)) {
    return fail('profile-copy-conflict', 'the target state does not match the confirmed fork reservation')
  }
  const published = store.identity.update({ ...binding, phase: 'active', operation: op }, binding)
  return published.ok ? ok({ id, request, rev, digest }) : published
}

/** The transient Index operation binds the full transition without storing the confirmation token. */
// A Profile transition may replace the operation suffix but cannot discard
// the migration pinned by the original installation, even during recovery.
export function transitionOperation(current: Id | null, next: Id, phase: 'rebinding' | 'active'): Id {
  if (!current?.startsWith('legacy-v1:') && !current?.startsWith('medium-v1:')) return next
  return asId(current.slice(0, current.lastIndexOf(':') + 1) + hashOf({ phase, next }))
}

export function profileReservation(
  kind: 'rename' | 'rebind', profile: Id, store: StoreId, op: Id,
  plan: Omit<ProfileContinuityPlan, 'plan' | 'token'>,
  proof: ProfileCommit | { plan: Id; tokenDigest: Hash },
): Id {
  const { fromEpoch, oldLocator, newLocator, oldAnchor, newAnchor, oldLocatorExited, exitProof, continuityProof } = plan
  return hashOf({ kind, profile, store, op, fromEpoch, oldLocator, newLocator, oldAnchor, newAnchor,
    oldLocatorExited, exitProof, continuityProof, proof }) as string as Id
}

export async function transitionProfileBinding(
  input: Readonly<{
    kind: 'rename' | 'rebind'
    profile: Id
    op: Id
    store: AuthorityStore
    lease: Lease
    budget: Budget
    newLocator: Hash
    newAnchor?: Hash
    plan: ProfileContinuityPlan
  }>,
  write?: AuthorityStore['mutate'],
  commit?: ProfileCommit,
  previous?: ProfileCommit,
): Promise<Result<ProfileTransitionOutcome>> {
  if (!isNonEmptyText(input.profile)) return fail('invalid-profile-operation', 'a rename or rebind needs a non-empty profile id')
  if (!isNonEmptyText(input.op)) return fail('invalid-profile-operation', 'a rename or rebind needs a non-empty lossless operation id')
  if (!isHash(input.newLocator)) return fail('invalid-profile-operation', 'the new locator must be a SHA-256 digest')
  const plan = input.plan
  const checkedPlan = validateContinuityPlan(plan)
  if (!checkedPlan.ok) return fail(checkedPlan.error.code, checkedPlan.error.message)
  if (plan.newLocator !== input.newLocator) {
    return fail('profile-rebind-plan-invalid', 'the requested locator does not match the continuity plan', { scope: 'session' })
  }
  let targetAnchor: Hash
  if (input.kind === 'rename') {
    if (plan.newAnchor !== plan.oldAnchor) {
      return fail('profile-rebind-plan-invalid', 'a rename keeps the physical anchor; use rebind to change it', { scope: 'session' })
    }
    if (plan.newLocator === plan.oldLocator) {
      return fail('profile-rebind-plan-invalid', 'a rename needs a locator different from the current one', { scope: 'session' })
    }
    targetAnchor = plan.newAnchor
  } else {
    if (input.newAnchor === undefined || !isHash(input.newAnchor)) {
      return fail('invalid-profile-operation', 'a rebind needs a SHA-256 anchor digest')
    }
    if (input.newAnchor !== plan.newAnchor) {
      return fail('profile-rebind-plan-invalid', 'the requested anchor does not match the continuity plan', { scope: 'session' })
    }
    if (plan.newLocator === plan.oldLocator && plan.newAnchor === plan.oldAnchor) {
      return fail('profile-rebind-plan-invalid', 'a rebind needs a different locator or anchor', { scope: 'session' })
    }
    targetAnchor = plan.newAnchor
  }
  const identity = input.store.identity
  const bindingResult = identity.binding(input.profile)
  if (!bindingResult.ok) return fail(bindingResult.error.code, bindingResult.error.message)
  const binding = bindingResult.value
  if (binding === null) return fail('profile-not-found', `profile ${JSON.stringify(input.profile)} has no identity binding`, { scope: 'session' })
  if (binding.phase === 'retired') return fail('binding-retired', `profile ${JSON.stringify(input.profile)} is retired`, { scope: 'session' })
  if (binding.phase === 'reserved') {
    return fail('binding-reserved', 'the Profile copy is not active yet; finish the copy before renaming or rebinding', { scope: 'session' })
  }
  if (binding.store !== input.store.store) {
    return fail('profile-mismatch', `profile ${JSON.stringify(input.profile)} is bound to another Store`, { scope: 'session' })
  }
  const meta = input.store.info(input.lease)
  if (!meta.ok) return fail(meta.error.code, meta.error.message)
  const metaEpoch = meta.value.bindingEpoch
  const expectedNewEpoch = nextEpoch(plan.fromEpoch)
  if (expectedNewEpoch === null) {
    return fail('profile-rebind-conflict', 'the binding epoch cannot advance beyond the representable range', { scope: 'session' })
  }
  const evidence = {
    plan: plan.plan,
    tokenDigest: checkedPlan.value.tokenDigest,
    oldLocator: plan.oldLocator,
    newLocator: plan.newLocator,
    oldAnchor: plan.oldAnchor,
    newAnchor: targetAnchor,
    exitProof: plan.exitProof,
    continuityProof: plan.continuityProof,
  }

  const active = transitionOperation(binding.operation, input.op, 'active')
  const reservation = transitionOperation(binding.operation, profileReservation(input.kind, input.profile, input.store.store, input.op, plan,
    commit ?? { plan: plan.plan, tokenDigest: checkedPlan.value.tokenDigest }), 'rebinding')

  // Idempotent replay: the same operation already completed with this target.
  if (binding.phase === 'active' && binding.operation === active) {
    const matches = binding.locator === plan.newLocator && binding.anchor === targetAnchor
      && binding.epoch === expectedNewEpoch && metaEpoch === binding.epoch
    if (!matches) {
      return fail('profile-rebind-conflict', `operation ${JSON.stringify(input.op)} already completed with a different target`, { scope: 'session' })
    }
    return ok({
      kind: input.kind,
      binding,
      previous: { locator: plan.oldLocator, anchor: plan.oldAnchor, epoch: plan.fromEpoch },
      retiredEpoch: plan.fromEpoch,
      newEpoch: expectedNewEpoch,
      evidence,
      idempotent: true,
    })
  }

  const baseMatches = plan.fromEpoch === binding.epoch
    && plan.oldLocator === binding.locator
    && plan.oldAnchor === binding.anchor
  if (!baseMatches) {
    return fail(
      'profile-rebind-plan-invalid',
      'the continuity plan does not match the current active binding (epoch, locator or anchor)',
      { scope: 'session' },
    )
  }
  let replacement: IdentityBinding | undefined
  if (previous) {
    // Offline reconfirmation replaces the abandoned reservation without ever
    // publishing the exited locator. The missing receipt alone is insufficient.
    const prior = profileReservation(input.kind, input.profile, input.store.store, input.op, plan, previous)
    if (!commit || !write || binding.phase !== 'rebinding' || binding.operation !== transitionOperation(binding.operation, prior, 'rebinding') ||
        metaEpoch !== binding.epoch || commit.actor !== previous.actor ||
        commit.request === previous.request || commit.digest === previous.digest) {
      return fail('profile-rebind-conflict', 'the abandoned reservation needs a fresh confirmation')
    }
    const ledger = input.store.commitRecord(input.lease, previous.request)
    if (!ledger.ok) return ledger
    const receipt = input.store.receipt(input.lease, previous.actor, previous.request)
    if (!receipt.ok) return receipt
    if (ledger.value || receipt.value) return fail('profile-rebind-conflict', 'committed transitions require receipt recovery')
    const changed = identity.update({ ...binding, operation: reservation }, binding)
    if (!changed.ok) return changed
    replacement = changed.value
  }
  if (binding.phase === 'rebinding') {
    if ((replacement ?? binding).operation !== reservation) {
      return fail(
        'profile-rebind-in-progress',
        `profile ${JSON.stringify(input.profile)} is being rebound by another operation; retry that operation`,
        { scope: 'session' },
      )
    }
    if (metaEpoch !== binding.epoch && metaEpoch !== expectedNewEpoch) {
      return fail(
        'profile-rebind-conflict',
        `the Store binding epoch ${metaEpoch} does not match the in-progress rebind (expected ${binding.epoch} or ${expectedNewEpoch})`,
        { scope: 'session' },
      )
    }
  } else {
    if (metaEpoch !== binding.epoch) {
      return fail(
        'profile-rebind-conflict',
        `the Store binding epoch ${metaEpoch} does not match the active binding epoch ${binding.epoch}`,
        { scope: 'session' },
      )
    }
  }

  // Step 1: stop the old entry by moving the Index binding to rebinding.
  let currentBinding = replacement ?? binding
  if (binding.phase === 'active') {
    const reserved = identity.update({ ...binding, phase: 'rebinding', operation: reservation }, binding)
    if (!reserved.ok) {
      const mapped = mapIdentityError(reserved.error, 'profile-rebind-conflict', 'the rebind could not reserve the binding')
      return fail(mapped.code, mapped.message, { scope: 'session' })
    }
    currentBinding = reserved.value
  }

  // Step 2: advance the Store binding epoch (retiring every old-epoch request).
  let storeEpoch = metaEpoch
  if (metaEpoch === binding.epoch) {
    const bumped = await (write ?? input.store.mutate.bind(input.store))<U64>(input.lease, meta.value.gen, (tx) => {
      tx.setBindingEpoch(expectedNewEpoch)
      return ok(expectedNewEpoch)
    }, input.budget)
    if (!bumped.ok) {
      return fail(bumped.error.code, bumped.error.message, {
        scope: 'session',
        remedy: 'the Store transaction failed; the binding is rebinding and the same operation may be retried',
      })
    }
    storeEpoch = bumped.value
  }
  if (storeEpoch !== expectedNewEpoch) {
    return fail('profile-rebind-conflict', `the Store binding epoch is ${storeEpoch}, not ${expectedNewEpoch}`, { scope: 'session' })
  }

  if (commit) {
    const receipt = input.store.receipt(input.lease, commit.actor, commit.request)
    if (!receipt.ok) return receipt
    if (receipt.value?.digest !== commit.digest) return fail('profile-rebind-conflict', 'confirmed Store receipt missing')
  }
  // Step 3: publish the new locator/anchor with the advanced epoch.
  const activated = identity.update({
    ...currentBinding,
    locator: plan.newLocator,
    anchor: targetAnchor,
    epoch: expectedNewEpoch,
    phase: 'active',
    operation: active,
  }, currentBinding)
  if (!activated.ok) {
    const mapped = mapIdentityError(activated.error, 'profile-rebind-conflict', 'the new locator or anchor is already bound to another Profile')
    return fail(mapped.code, mapped.message, {
      scope: 'session',
      remedy: 'the binding remains rebinding and the Store epoch advanced; resolve the conflicting locator/anchor and retry the same operation',
    })
  }
  return ok({
    kind: input.kind,
    binding: activated.value,
    previous: { locator: plan.oldLocator, anchor: plan.oldAnchor, epoch: plan.fromEpoch },
    retiredEpoch: plan.fromEpoch,
    newEpoch: expectedNewEpoch,
    evidence,
    idempotent: false,
  })
}

/**
 * Rename a Profile locator while keeping its Store and authority.
 *
 * The plan must attest that the old locator exited, name the unchanged anchor
 * and carry continuity evidence. The binding moves to `rebinding`, the Store
 * binding epoch advances by one, and only then is the new locator published;
 * an interrupted transition converges when the same operation is retried.
 *
 * @param input - Profile, operation, Store/lease, new locator and continuity plan.
 * @returns the new binding, retired epoch and continuity evidence, or a denial.
 */
export async function renameProfile(input: ProfileRenameInput): Promise<Result<ProfileTransitionOutcome>> {
  return transitionProfileBinding({
    kind: 'rename',
    profile: input.profile,
    op: input.op,
    store: input.store,
    lease: input.lease,
    budget: input.budget,
    newLocator: input.newLocator,
    plan: input.plan,
  })
}

/**
 * Rebind a Profile to a new locator and/or physical anchor while keeping its
 * Store and authority. Follows the same ordered rebinding transition as rename
 * and advances the binding epoch so old connections and old-epoch requests
 * fail `binding-stale`.
 *
 * @param input - Profile, operation, Store/lease, new locator/anchor and continuity plan.
 * @returns the new binding, retired epoch and continuity evidence, or a denial.
 */
export async function rebindProfile(input: ProfileRebindInput): Promise<Result<ProfileTransitionOutcome>> {
  return transitionProfileBinding({
    kind: 'rebind',
    profile: input.profile,
    op: input.op,
    store: input.store,
    lease: input.lease,
    budget: input.budget,
    newLocator: input.newLocator,
    newAnchor: input.newAnchor,
    plan: input.plan,
  })
}
