/**
 * Native-safe legacy JSON migration, high-water rollback detection and
 * anti-migration export for the Authority Store.
 *
 * Migration is a one-shot state machine stored in the Store's `migration`
 * table: `pending` → `imported` → `sealed`, with `conflict` for a source that
 * cannot be imported losslessly. The same operation continues only with the
 * same source digest and mapping; a different source returns `legacy-conflict`
 * and leaves a pending operation pending. Nothing is written until the old
 * writer is attested stopped, the legacy domain lock and medium were verified
 * and the controlled installation excludes future old-writer starts; without
 * that attestation the operation stays pending and the legacy path is never
 * opened.
 *
 * Import writes local workspaces, roots, members and grants plus remote
 * registrations in one Store transaction, then verifies the observed rows and
 * counts against the decoded source before committing. A write or verification
 * failure rolls back and records a `conflict`; a corrupted source never
 * produces a partial import. Revoked or previously removed grants never come
 * back: the import only creates rows from the supplied source and refuses a
 * non-empty target workspace.
 *
 * Sealing consumes a plan-bound confirmation token inside the sealing
 * transaction; the token digest (never the token) is kept in the sealed cursor
 * and a different confirmation cannot replace an already sealed operation.
 *
 * The module also exposes the storage half of rollback safety: the
 * four-dimension compatibility predicate (storage schema, authorization
 * semantics, authority protocol, activation contract) and the high-water
 * classifier that quarantines a Store whose revision, generation, receipt
 * digest or continuity proves a rollback.
 */
import type {
  AuthorityStore,
  Budget,
  CommitRecord,
  ExportDecisionRecord,
  HighWaterMark,
  Lease,
  MigrationRecord,
  MigrationStage,
  RegistryAggregate,
  RegistrySnapshot,
  RegistryTransaction,
  RemoteAction,
  RemoteGrantRecord,
  Result,
  StoreMeta,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Access, Hash, Id, Platform, RootAnchor, StoreId, U64, WorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import {
  createWorkspaceKey,
  isAbsolutePath,
  isLosslessText,
  isSha256Hex,
  validateCanonicalPath,
} from '@dsh-plugin-multi-root-workspace/domain'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  LEGACY_DOMAIN_VERSION,
  LEGACY_LOCAL_TABLE,
  LEGACY_REMOTE_ACTIONS,
  LEGACY_REMOTE_DOMAIN,
  LEGACY_REMOTE_TABLE,
  LEGACY_LOCAL_DOMAIN,
  decodeLegacyLocalRegistry,
  decodeLegacyRemoteRegistry,
  encodeLegacyRemoteTarget,
  legacySourceDigest,
  type LegacyIsolatedEntry,
  type LegacyLocalRegistry,
  type LegacyRemoteGrant,
  type LegacyRemoteRegistry,
  type LegacyWorkspaceClaim,
} from './legacy-json.ts'

/** Initial receipt digest used by the identity high-water row for an empty Store. */
export const EMPTY_RECEIPT_DIGEST: Hash = sha256Hex('')
/** First grant epoch of a migrated grant. */
export const INITIAL_GRANT_EPOCH: U64 = '1' as U64
/** First availability epoch of a migrated grant. */
export const INITIAL_AVAILABILITY_EPOCH: U64 = '1' as U64
/** Root proof kind of a migrated legacy record: path-only, no physical anchor. */
export const LEGACY_ROOT_PROOF_KIND = 'legacy'

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

function hashOf(value: unknown): Hash {
  return sha256Hex(canonicalJson(value))
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isHash(value: unknown): value is Hash {
  return typeof value === 'string' && isSha256Hex(value)
}

function asId(value: string): Id {
  return value as Id
}

function asU64(value: string): U64 {
  return value as U64
}

function bigintOf(value: U64): bigint {
  return BigInt(value)
}

function isU64Text(value: unknown): value is U64 {
  return typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value)
}

/* -------------------------------------------------------------------------- */
/* Source decoding and planned rows                                           */
/* -------------------------------------------------------------------------- */

/** Raw bytes (or text) of a legacy JSON registry document. */
export type LegacyDocumentBytes = string | Uint8Array

/**
 * Evidence that the old writer is excluded before a legacy import may run.
 *
 * The migration executor does not itself probe processes or kernels; it
 * validates that the controlled-installation owner supplied a complete
 * attestation bound to the exact source digest and refuses to import when any
 * of the proof fields is missing or malformed. A lock alone is not an old
 * writer exclusion proof: `writerStopped` and `controlledInstall` are both
 * required.
 */
export type OldWriterIsolationEvidence = Readonly<{
  /** Raw source digest the attestation covers. */
  sourceDigest: Hash
  /** Legacy domains covered by the attestation. */
  legacyDomains: readonly ('multi_root_workspace' | 'multi_root_workspace_remote')[]
  /** Proof that the old writer process is stopped. */
  writerStopped: Readonly<{ proof: Hash; stoppedAt: string }>
  /** Exclusive lock obtained on the old domain lock file. */
  lock: Readonly<{ path: string; heldExclusive: true; attestation: Hash }>
  /** Controlled installation that prevents future old-writer starts. */
  controlledInstall: Readonly<{ manifest: Hash; excludesOldWriter: true }>
  /** Identity of the legacy medium verified before reading. */
  medium: Readonly<{ legacyRoot: string; identity: Hash }>
}>

/**
 * Plan-bound confirmation required to seal a migration (and consumed by the
 * sealing transaction). The token is never stored; only its SHA-256 digest is
 * recorded in the sealed cursor.
 */
export type MigrationConfirmation = Readonly<{
  plan: Id
  token: string
  op: Id
  sourceDigest: Hash
  evidenceDigest: Hash
}>

/** Raw counts of one decoded and planned import. */
export type MigrationCounts = Readonly<{
  workspaces: number
  tombstones: number
  members: number
  grants: number
  remoteGrants: number
  withheldRemoteGrants: number
  isolated: number
  metadataWarnings: number
}>

/** Input of `importLegacyRegistry`, `continueMigration` and `sealMigration`. */
export type LegacyMigrationInput = Readonly<{
  op: Id
  store: AuthorityStore
  lease: Lease
  budget: Budget
  platform: Platform
  /** Raw bytes of the legacy local registry document. */
  local: LegacyDocumentBytes
  /** Raw bytes of the legacy remote registration document, when one exists. */
  remote?: LegacyDocumentBytes
  /** Explicit original-spelling claims; must stay identical across resumes. */
  claims?: readonly LegacyWorkspaceClaim[]
  /** Old-writer isolation attestation; required until the operation is sealed. */
  isolation?: OldWriterIsolationEvidence
  /** Single-use confirmation; required to seal. */
  confirmation?: MigrationConfirmation
}>

/** Successful outcome of a migration step. */
export type MigrationOutcome = Readonly<{
  stage: MigrationStage
  record: MigrationRecord
  /** True only for a sealed migration; admission may open only when this is true. */
  open: boolean
  counts: MigrationCounts
  /** Digest of the imported rows as planned and verified in the Store. */
  stateDigest: Hash
  /** Confirmation plan consumed by the seal, when sealed. */
  confirmationPlan: Id | null
}>

type PlannedMember = Readonly<{
  memberId: Id
  rootRef: Id
  spelling: string
  alias?: string
  aliasId?: string
  addedAt: string
  position: number
  skillsEnabled: boolean
  access: Access
  canonical: string
  grantEpoch: U64
  availabilityEpoch: U64
  incarnation: Id
}>

type PlannedRemoteGrant = Readonly<{
  environmentId: Id
  rootId: Id
  digest: Hash
  incarnation: Id
  target: string
  actions: readonly RemoteAction[]
  state: 'registered' | 'withheld' | 'revoked'
}>

type PlannedWorkspace = Readonly<{
  key: WorkspaceKey
  primarySpelling: string
  tombstone: boolean
  members: readonly PlannedMember[]
  remoteGrants: readonly PlannedRemoteGrant[]
}>

type FingerprintMember = Readonly<{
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
  grantEpoch: string
  availabilityEpoch: string
  incarnation: string
}>

type FingerprintRemoteGrant = Readonly<{
  environmentId: string
  rootId: string
  digest: string
  incarnation: string
  target: string
  actions: readonly string[]
  state: string
}>

type FingerprintWorkspace = Readonly<{
  primarySpelling: string
  tombstone: boolean
  members: readonly FingerprintMember[]
  remoteGrants: readonly FingerprintRemoteGrant[]
}>

type DecodedMigrationSource = Readonly<{
  sourceDigest: Hash
  localDigest: Hash
  remoteDigest: Hash | null
  platform: Platform
  claims: readonly LegacyWorkspaceClaim[] | null
  local: LegacyLocalRegistry
  remote: LegacyRemoteRegistry | null
  counts: MigrationCounts
  evidenceDigest: Hash
  plans: readonly PlannedWorkspace[]
  stateDigest: Hash
}>

function claimsEvidence(claims: readonly LegacyWorkspaceClaim[] | undefined): readonly LegacyWorkspaceClaim[] | null {
  if (claims === undefined || claims.length === 0) return null
  return [...claims].sort((left, right) =>
    compareText(left.primarySpelling, right.primarySpelling)
    || compareText(left.legacyKey ?? left.primarySpelling, right.legacyKey ?? right.primarySpelling))
}

function localEvidence(local: LegacyLocalRegistry): unknown {
  return {
    storedKeys: local.storedKeys,
    workspaces: local.workspaces.map(workspace => ({
      primarySpelling: workspace.primarySpelling,
      sourceKeys: workspace.sourceKeys,
      tombstone: workspace.tombstone,
      direct: workspace.direct,
      present: workspace.present,
      entries: workspace.entries.map(entry => ({
        id: entry.id,
        path: entry.path,
        access: entry.access,
        recordedPath: entry.recordedPath,
        alias: entry.alias ?? null,
        aliasId: entry.aliasId ?? null,
        skillsEnabled: entry.skillsEnabled,
        addedAt: entry.addedAt,
        position: entry.position,
        rawMetadata: entry.rawMetadata,
        metadataWarnings: entry.metadataWarnings,
      })),
    })),
  }
}

function remoteEvidence(remote: LegacyRemoteRegistry): unknown {
  return {
    storedKeys: remote.storedKeys,
    workspaces: remote.workspaces.map(workspace => ({
      primarySpelling: workspace.primarySpelling,
      sourceKeys: workspace.sourceKeys,
      grants: workspace.grants.map(grant => ({
        environmentId: grant.environmentId,
        rootId: grant.rootId,
        displayPath: grant.displayPath,
        verifiedTarget: grant.verifiedTarget,
        configVersion: grant.configVersion,
        bindingDigest: grant.bindingDigest,
        addedAt: grant.addedAt,
        grantId: grant.grantId,
        state: grant.state,
        actions: grant.actions,
        position: grant.position,
      })),
    })),
  }
}

function rootRefFor(sourceDigest: Hash, primarySpelling: string, memberId: Id, position: number): Id {
  return `legacy-root-${sha256Hex(canonicalJson({ v: 1, kind: 'legacy-root', sourceDigest, primarySpelling, memberId, position })).slice(0, 32)}` as Id
}

function grantIncarnationFor(sourceDigest: Hash, primarySpelling: string, memberId: Id, position: number): Id {
  return `legacy-grant-${sha256Hex(canonicalJson({ v: 1, kind: 'legacy-grant', sourceDigest, primarySpelling, memberId, position })).slice(0, 32)}` as Id
}

function remoteIncarnationFor(op: Id, sourceDigest: Hash, primarySpelling: string, grant: LegacyRemoteGrant): Id {
  if (grant.grantId !== null) return grant.grantId
  return `legacy-remote-${sha256Hex(canonicalJson({
    v: 1,
    kind: 'legacy-remote',
    op,
    sourceDigest,
    primarySpelling,
    environmentId: grant.environmentId,
    rootId: grant.rootId,
  })).slice(0, 32)}` as Id
}

function planWorkspaces(
  storeId: StoreId,
  local: LegacyLocalRegistry,
  remote: LegacyRemoteRegistry | null,
  op: Id,
  sourceDigest: Hash,
): readonly PlannedWorkspace[] {
  const bySpelling = new Map<string, { tombstone: boolean; members: PlannedMember[]; remoteGrants: PlannedRemoteGrant[] }>()
  for (const workspace of local.workspaces) {
    const members: PlannedMember[] = workspace.entries.map((entry) => {
      const memberId = asId(entry.id)
      return {
        memberId,
        rootRef: rootRefFor(sourceDigest, workspace.primarySpelling, memberId, entry.position),
        spelling: entry.path,
        ...(entry.alias === undefined ? {} : { alias: entry.alias }),
        ...(entry.aliasId === undefined ? {} : { aliasId: entry.aliasId }),
        addedAt: entry.addedAt,
        position: entry.position,
        skillsEnabled: entry.skillsEnabled,
        access: entry.access,
        canonical: entry.recordedPath,
        grantEpoch: INITIAL_GRANT_EPOCH,
        availabilityEpoch: INITIAL_AVAILABILITY_EPOCH,
        incarnation: grantIncarnationFor(sourceDigest, workspace.primarySpelling, memberId, entry.position),
      }
    })
    bySpelling.set(workspace.primarySpelling, { tombstone: workspace.tombstone, members, remoteGrants: [] })
  }
  if (remote !== null) {
    for (const workspace of remote.workspaces) {
      const entry = bySpelling.get(workspace.primarySpelling) ?? { tombstone: false, members: [], remoteGrants: [] }
      entry.remoteGrants = workspace.grants.map(grant => ({
        environmentId: grant.environmentId,
        rootId: grant.rootId,
        digest: grant.bindingDigest,
        incarnation: remoteIncarnationFor(op, sourceDigest, workspace.primarySpelling, grant),
        target: encodeLegacyRemoteTarget(grant.verifiedTarget),
        actions: LEGACY_REMOTE_ACTIONS,
        state: grant.state,
      }))
      bySpelling.set(workspace.primarySpelling, entry)
    }
  }
  const plans: PlannedWorkspace[] = []
  for (const [primarySpelling, entry] of bySpelling) {
    const key = createWorkspaceKey(storeId, primarySpelling)
    if (!key.ok) continue
    plans.push({
      key: key.value,
      primarySpelling,
      tombstone: entry.tombstone,
      members: entry.members,
      remoteGrants: entry.remoteGrants,
    })
  }
  return plans.sort((left, right) => compareText(left.primarySpelling, right.primarySpelling))
}

function expectedFingerprints(plans: readonly PlannedWorkspace[]): readonly FingerprintWorkspace[] {
  return plans.map(plan => ({
    primarySpelling: plan.primarySpelling,
    tombstone: plan.tombstone,
    members: plan.members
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
        anchorKind: 'pending-record',
        anchorCanonical: member.canonical,
        proofKind: LEGACY_ROOT_PROOF_KIND,
        grantEpoch: member.grantEpoch,
        availabilityEpoch: member.availabilityEpoch,
        incarnation: member.incarnation,
      })),
    remoteGrants: plan.remoteGrants
      .slice()
      .sort((left, right) => compareText(left.environmentId, right.environmentId) || compareText(left.rootId, right.rootId))
      .map(grant => ({
        environmentId: grant.environmentId,
        rootId: grant.rootId,
        digest: grant.digest,
        incarnation: grant.incarnation,
        target: grant.target,
        actions: grant.actions,
        state: grant.state,
      })),
  }))
}

function stateDigestOf(op: Id, sourceDigest: Hash, workspaces: readonly FingerprintWorkspace[]): Hash {
  return sha256Hex(canonicalJson({ v: 1, kind: 'legacy-imported-state', op, sourceDigest, workspaces }))
}

function memberFingerprint(aggregate: RegistryAggregate): FingerprintMember {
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
    grantEpoch: grant.grantEpoch,
    availabilityEpoch: grant.availabilityEpoch,
    incarnation: grant.incarnation,
  }
}

function remoteFingerprint(grant: RemoteGrantRecord): FingerprintRemoteGrant {
  return {
    environmentId: grant.environmentId,
    rootId: grant.rootId,
    digest: grant.digest,
    incarnation: grant.incarnation,
    target: grant.target,
    actions: grant.actions,
    state: grant.state,
  }
}

function sortMemberFingerprints(members: readonly FingerprintMember[]): readonly FingerprintMember[] {
  return members.slice().sort((left, right) => left.position - right.position || compareText(left.memberId, right.memberId))
}

function sortRemoteFingerprints(grants: readonly FingerprintRemoteGrant[]): readonly FingerprintRemoteGrant[] {
  return grants.slice().sort((left, right) => compareText(left.environmentId, right.environmentId) || compareText(left.rootId, right.rootId))
}

function observedFingerprints(tx: RegistryTransaction, plans: readonly PlannedWorkspace[]): readonly FingerprintWorkspace[] {
  return plans.map(plan => ({
    primarySpelling: plan.primarySpelling,
    tombstone: plan.tombstone,
    members: sortMemberFingerprints(tx.readAggregates(plan.key).map(memberFingerprint)),
    remoteGrants: sortRemoteFingerprints(tx.readRemoteGrants(plan.key).map(remoteFingerprint)),
  }))
}

function workspaceKeyId(key: WorkspaceKey): string {
  return `${key.store}\u0000${key.primarySpelling}`
}

/**
 * Verify the complete Store state (workspaces including empty tombstones,
 * aggregates and remote registrations) against the decoded source.
 */
function verifySnapshotState(
  snapshot: RegistrySnapshot,
  state: DecodedMigrationSource,
  op: Id,
): { ok: true; digest: Hash } | { ok: false; message: string } {
  const planIds = new Set(state.plans.map(plan => workspaceKeyId(plan.key)))
  const workspaceRows = new Map<string, boolean>()
  for (const row of snapshot.workspaces) {
    const id = workspaceKeyId(row.key)
    if (!planIds.has(id)) {
      return { ok: false, message: `the Store holds an unexpected workspace ${JSON.stringify(row.key.primarySpelling)}` }
    }
    workspaceRows.set(id, row.legacyChecked)
  }
  const aggregateGroups = new Map<string, FingerprintMember[]>()
  for (const aggregate of snapshot.aggregates) {
    const id = workspaceKeyId(aggregate.aggregate.membership.key)
    if (!planIds.has(id)) {
      return { ok: false, message: `the Store holds an unexpected member in workspace ${JSON.stringify(aggregate.aggregate.membership.key.primarySpelling)}` }
    }
    const list = aggregateGroups.get(id) ?? []
    list.push(memberFingerprint(aggregate))
    aggregateGroups.set(id, list)
  }
  const remoteGroups = new Map<string, FingerprintRemoteGrant[]>()
  for (const grant of snapshot.remoteGrants) {
    const id = workspaceKeyId(grant.key)
    if (!planIds.has(id)) {
      return { ok: false, message: `the Store holds an unexpected remote grant in workspace ${JSON.stringify(grant.key.primarySpelling)}` }
    }
    const list = remoteGroups.get(id) ?? []
    list.push(remoteFingerprint(grant))
    remoteGroups.set(id, list)
  }
  const fingerprints: FingerprintWorkspace[] = []
  for (const plan of state.plans) {
    const id = workspaceKeyId(plan.key)
    const legacyChecked = workspaceRows.get(id)
    if (legacyChecked === undefined) {
      return { ok: false, message: `the Store is missing the workspace row ${JSON.stringify(plan.primarySpelling)}` }
    }
    if (!legacyChecked) {
      return { ok: false, message: `the workspace ${JSON.stringify(plan.primarySpelling)} is not marked legacy-checked` }
    }
    fingerprints.push({
      primarySpelling: plan.primarySpelling,
      tombstone: plan.tombstone,
      members: sortMemberFingerprints(aggregateGroups.get(id) ?? []),
      remoteGrants: sortRemoteFingerprints(remoteGroups.get(id) ?? []),
    })
  }
  const digest = stateDigestOf(op, state.sourceDigest, fingerprints)
  if (digest !== state.stateDigest) {
    return { ok: false, message: 'the Store rows, counts or digest do not match the decoded legacy source' }
  }
  return { ok: true, digest }
}

function decodeSource(input: MigrationSource & { op: Id; store: Pick<AuthorityStore, 'store'> }): Readonly<{
  ok: true
  value: DecodedMigrationSource
}> | Readonly<{
  ok: false
  code: string
  message: string
  sourceDigest: Hash
  evidenceDigest: Hash
  isolated: readonly LegacyIsolatedEntry[]
}> {
  const claims = claimsEvidence(input.claims)
  const local = decodeLegacyLocalRegistry({
    raw: input.local,
    platform: input.platform,
    ...(input.claims === undefined ? {} : { claims: input.claims }),
  })
  const remote = input.remote === undefined
    ? null
    : decodeLegacyRemoteRegistry({
      raw: input.remote,
      platform: input.platform,
      ...(input.claims === undefined ? {} : { claims: input.claims }),
    })
  const remoteDigest = remote === null ? null : remote.sourceDigest
  const sourceDigest = legacySourceDigest({ local: local.sourceDigest, remote: remoteDigest })
  if (!local.ok || (remote !== null && !remote.ok)) {
    const isolated = [...(local.ok ? [] : local.isolated), ...(remote !== null && !remote.ok ? remote.isolated : [])]
    const evidenceDigest = hashOf({
      v: 1,
      kind: 'legacy-source-evidence',
      op: input.op,
      sourceDigest,
      platform: input.platform,
      claims,
      local: { rawDigest: local.sourceDigest, isolated: local.ok ? [] : local.isolated },
      remote: remote === null ? null : { rawDigest: remote.sourceDigest, isolated: remote.ok ? [] : remote.isolated },
    })
    const code = !local.ok ? local.error.code : (remote !== null && !remote.ok ? remote.error.code : 'invalid-legacy-record')
    const message = !local.ok ? local.error.message : (remote !== null && !remote.ok ? remote.error.message : 'the legacy source is not importable')
    return { ok: false, code, message, sourceDigest, evidenceDigest, isolated }
  }
  const decodedLocal = local.value
  const decodedRemote = remote === null ? null : remote.value
  const plans = planWorkspaces(input.store.store, decodedLocal, decodedRemote, input.op, sourceDigest)
  if (plans.length !== new Set(plans.map(plan => plan.primarySpelling)).size) {
    return {
      ok: false,
      code: 'legacy-conflict',
      message: 'the legacy source maps more than one record set to the same workspace spelling',
      sourceDigest,
      evidenceDigest: hashOf({ v: 1, kind: 'legacy-source-evidence', op: input.op, sourceDigest, platform: input.platform, claims }),
      isolated: [],
    }
  }
  const counts: MigrationCounts = {
    workspaces: plans.length,
    tombstones: plans.filter(plan => plan.tombstone).length,
    members: plans.reduce((total, plan) => total + plan.members.length, 0),
    grants: plans.reduce((total, plan) => total + plan.members.length, 0),
    remoteGrants: plans.reduce((total, plan) => total + plan.remoteGrants.length, 0),
    withheldRemoteGrants: plans.reduce((total, plan) => total + plan.remoteGrants.filter(grant => grant.state === 'withheld').length, 0),
    isolated: 0,
    metadataWarnings: decodedLocal.workspaces.reduce((total, workspace) =>
      total + workspace.entries.reduce((sum, entry) => sum + entry.metadataWarnings.length, 0), 0),
  }
  const evidenceDigest = hashOf({
    v: 1,
    kind: 'legacy-source-evidence',
    op: input.op,
    sourceDigest,
    platform: input.platform,
    claims,
    local: { rawDigest: local.sourceDigest, decoded: localEvidence(decodedLocal) },
    remote: decodedRemote === null ? null : { rawDigest: remote!.sourceDigest, decoded: remoteEvidence(decodedRemote) },
    counts,
  })
  const stateDigest = stateDigestOf(input.op, sourceDigest, expectedFingerprints(plans))
  return {
    ok: true,
    value: {
      sourceDigest,
      localDigest: local.sourceDigest,
      remoteDigest,
      platform: input.platform,
      claims,
      local: decodedLocal,
      remote: decodedRemote,
      counts,
      evidenceDigest,
      plans,
      stateDigest,
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Isolation evidence and confirmations                                       */
/* -------------------------------------------------------------------------- */

type IsolationCheck = Readonly<{ ok: true; digest: Hash }> | Readonly<{ ok: false; missing: readonly string[]; message: string }>

function checkIsolation(
  evidence: OldWriterIsolationEvidence | undefined,
  expected: Readonly<{ sourceDigest: Hash; remote: boolean; platform: Platform }>,
): IsolationCheck {
  if (!isRecord(evidence)) {
    return {
      ok: false,
      missing: ['isolation'],
      message: 'the old writer is not attested stopped: a complete isolation attestation is required before import (a lease alone is not proof)',
    }
  }
  const missing: string[] = []
  if (!isHash(evidence.sourceDigest) || evidence.sourceDigest !== expected.sourceDigest) missing.push('sourceDigest')
  const domains: readonly string[] = Array.isArray(evidence.legacyDomains) ? evidence.legacyDomains : []
  if (!domains.includes(LEGACY_LOCAL_DOMAIN)) missing.push('legacyDomains.local')
  if (expected.remote && !domains.includes(LEGACY_REMOTE_DOMAIN)) missing.push('legacyDomains.remote')
  if (!isRecord(evidence.writerStopped)) missing.push('writerStopped')
  else {
    if (!isHash(evidence.writerStopped.proof)) missing.push('writerStopped.proof')
    if (typeof evidence.writerStopped.stoppedAt !== 'string' || evidence.writerStopped.stoppedAt === '' || !isLosslessText(evidence.writerStopped.stoppedAt)) missing.push('writerStopped.stoppedAt')
  }
  if (!isRecord(evidence.lock)) missing.push('lock')
  else {
    if (typeof evidence.lock.path !== 'string' || !isAbsolutePath(evidence.lock.path, expected.platform)) missing.push('lock.path')
    if (evidence.lock.heldExclusive !== true) missing.push('lock.heldExclusive')
    if (!isHash(evidence.lock.attestation)) missing.push('lock.attestation')
  }
  if (!isRecord(evidence.controlledInstall)) missing.push('controlledInstall')
  else {
    if (!isHash(evidence.controlledInstall.manifest)) missing.push('controlledInstall.manifest')
    if (evidence.controlledInstall.excludesOldWriter !== true) missing.push('controlledInstall.excludesOldWriter')
  }
  if (!isRecord(evidence.medium)) missing.push('medium')
  else {
    if (typeof evidence.medium.legacyRoot !== 'string' || !isAbsolutePath(evidence.medium.legacyRoot, expected.platform)) missing.push('medium.legacyRoot')
    if (!isHash(evidence.medium.identity)) missing.push('medium.identity')
  }
  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      message: `the old-writer isolation attestation is incomplete (${missing.join(', ')}); the migration stays pending`,
    }
  }
  return { ok: true, digest: hashOf(evidence) }
}

type ConfirmationCheck = Readonly<{ ok: true; tokenDigest: Hash }> | Readonly<{ ok: false; message: string }>

function checkConfirmation(
  confirmation: MigrationConfirmation | undefined,
  expected: Readonly<{ op: Id; sourceDigest: Hash; evidenceDigest: Hash }>,
): ConfirmationCheck {
  if (!isRecord(confirmation)) return { ok: false, message: 'a single-use confirmation is required to seal the migration' }
  if (typeof confirmation.plan !== 'string' || confirmation.plan === '' || !isLosslessText(confirmation.plan)) {
    return { ok: false, message: 'the confirmation plan id is missing or not lossless' }
  }
  if (typeof confirmation.token !== 'string' || confirmation.token === '' || !isLosslessText(confirmation.token)) {
    return { ok: false, message: 'the confirmation token is missing or not lossless' }
  }
  if (confirmation.op !== expected.op) return { ok: false, message: 'the confirmation is bound to a different migration operation' }
  if (!isHash(confirmation.sourceDigest) || confirmation.sourceDigest !== expected.sourceDigest) {
    return { ok: false, message: 'the confirmation is bound to a different legacy source digest' }
  }
  if (!isHash(confirmation.evidenceDigest) || confirmation.evidenceDigest !== expected.evidenceDigest) {
    return { ok: false, message: 'the confirmation is bound to a different migration evidence digest' }
  }
  return { ok: true, tokenDigest: sha256Hex(confirmation.token) }
}

/* -------------------------------------------------------------------------- */
/* Migration row cursors                                                      */
/* -------------------------------------------------------------------------- */

type ImportedCursor = Readonly<{
  v: 1
  phase: 'imported'
  stateDigest: Hash
  counts: MigrationCounts
  isolationDigest: Hash
  confirmation: null
}>

type SealedCursor = Readonly<{
  v: 1
  phase: 'sealed'
  stateDigest: Hash
  counts: MigrationCounts
  isolationDigest: Hash
  confirmation: Readonly<{ plan: Id; tokenDigest: Hash }>
}>

type ConflictCursor = Readonly<{
  v: 1
  phase: 'conflict'
  code: string
  message: string
  isolated: number
  evidenceDigest: Hash | null
}>

type ParsedCursor = Readonly<{
  phase: 'imported' | 'sealed' | 'conflict'
  stateDigest?: Hash
  counts?: MigrationCounts
  isolationDigest?: Hash
  confirmation?: Readonly<{ plan: Id; tokenDigest: Hash }>
  code?: string
  message?: string
}>

function importedCursorOf(state: DecodedMigrationSource, isolationDigest: Hash): string {
  const cursor: ImportedCursor = {
    v: 1,
    phase: 'imported',
    stateDigest: state.stateDigest,
    counts: state.counts,
    isolationDigest,
    confirmation: null,
  }
  return canonicalJson(cursor)
}

function sealedCursorOf(state: DecodedMigrationSource, isolationDigest: Hash, confirmation: Readonly<{ plan: Id; tokenDigest: Hash }>): string {
  const cursor: SealedCursor = {
    v: 1,
    phase: 'sealed',
    stateDigest: state.stateDigest,
    counts: state.counts,
    isolationDigest,
    confirmation,
  }
  return canonicalJson(cursor)
}

function conflictCursorOf(code: string, message: string, isolated: number, evidenceDigest: Hash | null): string {
  const cursor: ConflictCursor = { v: 1, phase: 'conflict', code, message, isolated, evidenceDigest }
  return canonicalJson(cursor)
}

function parseCursor(raw: string | null): ParsedCursor | null {
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.v !== 1) return null
  const phase = parsed.phase
  if (phase !== 'imported' && phase !== 'sealed' && phase !== 'conflict') return null
  const result: {
    phase: 'imported' | 'sealed' | 'conflict'
    stateDigest?: Hash
    counts?: MigrationCounts
    isolationDigest?: Hash
    confirmation?: Readonly<{ plan: Id; tokenDigest: Hash }>
    code?: string
    message?: string
  } = { phase }
  if (phase !== 'conflict') {
    if (!isHash(parsed.stateDigest) || !isHash(parsed.isolationDigest) || !isRecord(parsed.counts)) return null
    const rawCounts = parsed.counts
    const readCount = (name: keyof MigrationCounts): number | null => {
      const value = rawCounts[name]
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
    }
    const workspaces = readCount('workspaces')
    const tombstones = readCount('tombstones')
    const members = readCount('members')
    const grants = readCount('grants')
    const remoteGrants = readCount('remoteGrants')
    const withheldRemoteGrants = readCount('withheldRemoteGrants')
    const isolatedCount = readCount('isolated')
    const metadataWarnings = readCount('metadataWarnings')
    if (workspaces === null || tombstones === null || members === null || grants === null || remoteGrants === null
      || withheldRemoteGrants === null || isolatedCount === null || metadataWarnings === null) return null
    result.stateDigest = parsed.stateDigest
    result.isolationDigest = parsed.isolationDigest
    result.counts = { workspaces, tombstones, members, grants, remoteGrants, withheldRemoteGrants, isolated: isolatedCount, metadataWarnings }
    if (phase === 'sealed') {
      if (!isRecord(parsed.confirmation)) return null
      const plan = parsed.confirmation.plan
      const tokenDigest = parsed.confirmation.tokenDigest
      if (typeof plan !== 'string' || plan === '' || !isLosslessText(plan) || !isHash(tokenDigest)) return null
      result.confirmation = { plan: asId(plan), tokenDigest }
    }
    return result
  }
  if (typeof parsed.code !== 'string' || parsed.code === '') return null
  result.code = parsed.code
  if (typeof parsed.message === 'string') result.message = parsed.message
  return result
}

function conflictDenialOf(record: MigrationRecord, fallback: string): Readonly<{ code: string; message: string }> {
  const cursor = parseCursor(record.cursor)
  return {
    code: cursor?.phase === 'conflict' && typeof cursor.code === 'string' ? cursor.code : fallback,
    message: cursor?.phase === 'conflict' && typeof cursor.message === 'string' && cursor.message !== ''
      ? cursor.message
      : `migration ${record.op} is in conflict and cannot be imported`,
  }
}

/* -------------------------------------------------------------------------- */
/* Store row operations                                                       */
/* -------------------------------------------------------------------------- */

async function readMeta(store: AuthorityStore, lease: Lease): Promise<Result<StoreMeta>> {
  return store.info(lease)
}

async function writeMigrationRecord(
  input: Readonly<{ store: AuthorityStore; lease: Lease; budget: Budget; gen: U64; record: MigrationRecord }>,
): Promise<Result<MigrationRecord>> {
  return input.store.recordMigration(input.lease, input.gen, input.record, input.budget)
}

interface TxRowResult {
  record: MigrationRecord
  stateDigest: Hash
  isolationDigest: Hash
}

function writeRows(tx: RegistryTransaction, state: DecodedMigrationSource): Result<null> {
  for (const plan of state.plans) {
    const existingAggregates = tx.readAggregates(plan.key)
    const existingRemote = tx.readRemoteGrants(plan.key)
    if (existingAggregates.length > 0 || existingRemote.length > 0) {
      return fail('migration-conflict', `workspace ${JSON.stringify(plan.primarySpelling)} already holds rows; a legacy import never merges into an existing workspace`)
    }
    tx.ensureWorkspace(plan.key)
    tx.setLegacyChecked(plan.key, true)
    for (const member of plan.members) {
      const anchor: RootAnchor = { kind: 'pending-record', canonical: member.canonical }
      tx.putRoot({ root: { ref: member.rootRef, anchor }, proofKind: LEGACY_ROOT_PROOF_KIND, physical: null })
      tx.putMembership({
        key: plan.key,
        memberId: member.memberId,
        rootRef: member.rootRef,
        spelling: member.spelling,
        ...(member.alias === undefined ? {} : { alias: member.alias }),
        ...(member.aliasId === undefined ? {} : { aliasId: member.aliasId }),
        addedAt: member.addedAt,
        position: member.position,
        skillsEnabled: member.skillsEnabled,
      })
      tx.putGrant({
        key: plan.key,
        memberId: member.memberId,
        rootRef: member.rootRef,
        access: member.access,
        canonical: member.canonical,
        anchor,
        grantEpoch: member.grantEpoch,
        availabilityEpoch: member.availabilityEpoch,
        incarnation: member.incarnation,
      })
    }
    for (const remote of plan.remoteGrants) {
      tx.putRemoteGrant({
        key: plan.key,
        environmentId: remote.environmentId,
        rootId: remote.rootId,
        digest: remote.digest,
        incarnation: remote.incarnation,
        target: remote.target,
        actions: remote.actions,
        state: remote.state,
      })
    }
  }
  return ok(null)
}

function observedDigest(tx: RegistryTransaction, state: DecodedMigrationSource, op: Id): Hash {
  return stateDigestOf(op, state.sourceDigest, observedFingerprints(tx, state.plans))
}

/** Trusted installation input. The wire selection cannot supply isolation evidence. */
export type MigrationSource = Omit<LegacyMigrationInput, 'op' | 'store' | 'lease' | 'budget' | 'confirmation'>

/**
 * Reconstruct the entire migration from the controlled source at proposal,
 * approval and submit. Only the digest is included in the public plan.
 * @param input Owner-bound source and Store
 * @param sourceDigest selection supplied by the requester
 * @returns the confirmation boundary and synchronous commit-time verification
 */
export function prepareMigrationSeal(input: LegacyMigrationInput, sourceDigest: Hash) {
  const decoded = decodeSource(input)
  if (!decoded.ok) return fail(decoded.code, decoded.message)
  const state = decoded.value
  if (state.sourceDigest !== sourceDigest) return fail('legacy-conflict', 'migration source changed')
  const isolation = checkIsolation(input.isolation, {
    sourceDigest, remote: state.remote !== null, platform: input.platform,
  })
  if (!isolation.ok) return fail('legacy-writer-not-isolated', isolation.message)
  const snapshot = input.store.snapshot(input.lease)
  if (!snapshot.ok) return snapshot
  const check = verifySnapshotState(snapshot.value, state, input.op)
  if (!check.ok) return fail('migration-conflict', check.message)
  const boundary = hashOf({ op: input.op, sourceDigest, state: state.stateDigest, evidence: state.evidenceDigest, isolation: isolation.digest })
  return ok({
    boundary,
    seal(tx: RegistryTransaction, plan: Id, tokenDigest: Hash): Result<{ summary: readonly string[] }> {
      const current = tx.readMigration(input.op)
      if (current?.stage !== 'imported' || current.sourceDigest !== sourceDigest || current.evidenceDigest !== state.evidenceDigest
        || current.cursor !== importedCursorOf(state, isolation.digest)
        || observedDigest(tx, state, input.op) !== state.stateDigest) {
        return fail('migration-conflict', 'imported state or isolation changed before confirmation')
      }
      tx.putMigration({ ...current, stage: 'sealed', cursor: sealedCursorOf(state, isolation.digest, { plan, tokenDigest }) })
      return ok({ summary: ['migration sealed'] })
    },
  })
}


/**
 * Read one migration row without writing anything.
 *
 * @param input - the Store, active lease, budget and operation id.
 * @returns the stored row, or null when the operation has never been recorded.
 */
export async function readMigrationRecord(input: Readonly<{
  store: AuthorityStore
  lease: Lease
  budget: Budget
  op: Id
}>): Promise<Result<MigrationRecord | null>> {
  const meta = await readMeta(input.store, input.lease)
  if (!meta.ok) return fail(meta.error.code, meta.error.message)
  return input.store.mutate(input.lease, meta.value.gen, tx => ok(tx.readMigration(input.op)), input.budget)
}

/**
 * Whether the legacy path may be opened for a Store with this migration row.
 * Only a sealed migration (or a Store that never migrated) permits admission;
 * pending, imported and conflict rows keep the legacy path closed.
 *
 * @param record - the Store's migration row, or null when there is none.
 * @returns success only when admission may open.
 */
export function migrationAllowsOpen(record: MigrationRecord | null): Result<true> {
  if (record === null) return ok(true)
  if (record.stage === 'sealed') {
    if (!isHash(record.evidenceDigest) || parseCursor(record.cursor)?.phase !== 'sealed') {
      return fail('migration-conflict', 'sealed migration has no valid evidence or confirmation')
    }
    return ok(true)
  }
  if (record.stage === 'conflict') {
    const conflict = conflictDenialOf(record, 'migration-conflict')
    return fail(conflict.code, conflict.message, { scope: 'operation' })
  }
  return fail(
    'migration-pending',
    `migration ${record.op} is ${record.stage}; the legacy path stays closed until the migration is sealed`,
    { scope: 'operation' },
  )
}

// An Index operation survives a rollback of the Registry DB. Bind the exact
// migration independently of the generation and revision (both can be equal
// on either side of the initial import).
export function migrationOperation(op: Id, store: StoreId, source: MigrationSource, reservation: Id): Result<Id> {
  const decoded = decodeSource({ ...source, op, store: { store } })
  if (!decoded.ok || !source.isolation) return fail('migration-conflict', 'cannot bind the claimed migration source')
  const { sourceDigest, evidenceDigest, stateDigest, counts } = decoded.value
  const isolationDigest = hashOf(source.isolation)
  const pin = hashOf({ op, sourceDigest, evidenceDigest, stateDigest, counts, isolationDigest })
  return ok(asId('legacy-v1:' + pin + ':' + reservation))
}

export function verifyInstalledMigration(operation: Id | null, records: readonly MigrationRecord[]): Result<true> {
  if (operation?.startsWith('medium-v1:')) {
    const [, medium, ...tail] = operation.split(':')
    if (!isHash(medium) || tail.length === 0) return fail('migration-conflict', 'invalid installation medium')
    operation = asId(tail.join(':'))
  }
  if (!operation?.startsWith('legacy-v1:')) return ok(true)
  const reservation = operation.slice(-64)
  if (!isHash(reservation)) return fail('migration-conflict', 'invalid migration reservation')
  for (const { op, sourceDigest, sourceRev, evidenceDigest, cursor, stage } of records) {
    if (sourceRev !== null || !isHash(evidenceDigest) || (stage !== 'imported' && stage !== 'sealed')) continue
    const parsed = parseCursor(cursor)
    if (parsed?.phase !== stage) continue
    const { stateDigest, counts, isolationDigest } = parsed
    const pin = hashOf({ op, sourceDigest, evidenceDigest, stateDigest, counts, isolationDigest })
    if (operation === 'legacy-v1:' + pin + ':' + reservation) return ok(true)
  }
  return fail('migration-conflict', 'the published migration is absent or inconsistent')
}

async function recordConflict(
  input: Readonly<{
    store: AuthorityStore
    lease: Lease
    budget: Budget
    gen: U64
    record: MigrationRecord
    code: string
    message: string
    isolated: number
    evidenceDigest: Hash | null
  }>,
): Promise<MigrationRecord> {
  const conflict: MigrationRecord = {
    op: input.record.op,
    sourceDigest: input.record.sourceDigest,
    sourceRev: input.record.sourceRev,
    stage: 'conflict',
    cursor: conflictCursorOf(input.code, input.message, input.isolated, input.evidenceDigest),
    evidenceDigest: input.evidenceDigest,
  }
  const written = await writeMigrationRecord({ store: input.store, lease: input.lease, budget: input.budget, gen: input.gen, record: conflict })
  return written.ok ? written.value : conflict
}

/* -------------------------------------------------------------------------- */
/* Migration state machine                                                    */
/* -------------------------------------------------------------------------- */

type AdvanceOptions = Readonly<{ requireExisting: boolean; requireConfirmation: boolean }>

async function advanceMigration(input: LegacyMigrationInput, options: AdvanceOptions): Promise<Result<MigrationOutcome>> {
  if (typeof input.op !== 'string' || input.op === '' || !isLosslessText(input.op)) {
    return fail('invalid-migration-operation', 'a migration operation id must be a non-empty lossless string')
  }
  if (options.requireConfirmation && input.confirmation === undefined) {
    return fail('confirmation-required', 'sealing a migration requires a single-use confirmation bound to the operation and evidence digest')
  }
  const meta = await readMeta(input.store, input.lease)
  if (!meta.ok) return fail(meta.error.code, meta.error.message)
  const gen = meta.value.gen
  const existingResult = await readMigrationRecord({ store: input.store, lease: input.lease, budget: input.budget, op: input.op })
  if (!existingResult.ok) return fail(existingResult.error.code, existingResult.error.message)
  let existing = existingResult.value
  if (options.requireExisting && existing === null) {
    return fail('migration-absent', `no migration is recorded for operation ${input.op}`, { scope: 'operation' })
  }

  const decoded = decodeSource(input)
  const sourceDigest = decoded.ok ? decoded.value.sourceDigest : decoded.sourceDigest

  // Existing conflict rows are terminal: surface the recorded conflict without mutating anything.
  if (existing !== null && existing.stage === 'conflict') {
    const conflict = conflictDenialOf(existing, 'migration-conflict')
    return fail(conflict.code, conflict.message, { scope: 'operation' })
  }

  // A different source for the same operation conflicts; a pending row stays pending.
  if (existing !== null && existing.sourceDigest !== sourceDigest) {
    return fail(
      'legacy-conflict',
      `operation ${input.op} is bound to source digest ${existing.sourceDigest} (stage ${existing.stage}); the supplied legacy source digest is ${sourceDigest} and is not merged`,
      { scope: 'operation' },
    )
  }

  // A failed decode: record conflict for a new or pending op when the evidence matches; never mutate sealed/imported.
  if (!decoded.ok) {
    const failureEvidence = hashOf({
      v: 1,
      kind: 'legacy-source-evidence',
      op: input.op,
      sourceDigest,
      platform: input.platform,
      claims: claimsEvidence(input.claims),
      isolated: decoded.isolated,
    })
    const effectiveEvidence = decoded.evidenceDigest ?? failureEvidence
    if (existing === null) {
      const pending: MigrationRecord = {
        op: input.op,
        sourceDigest,
        sourceRev: null,
        stage: 'pending',
        cursor: null,
        evidenceDigest: effectiveEvidence,
      }
      const pendingWrite = await writeMigrationRecord({ store: input.store, lease: input.lease, budget: input.budget, gen, record: pending })
      if (!pendingWrite.ok) return fail(pendingWrite.error.code, pendingWrite.error.message)
      existing = pendingWrite.value
    }
    if (existing.stage === 'pending') {
      // A corrupted or conflicting source is isolated and recorded as a conflict;
      // nothing has been imported and the valid parts are never partially applied.
      if (existing.evidenceDigest !== null && existing.evidenceDigest !== effectiveEvidence) {
        return fail(
          'legacy-conflict',
          `operation ${input.op} is bound to a different evidence digest; the supplied source mapping does not match`,
          { scope: 'operation' },
        )
      }
      await recordConflict({
        store: input.store,
        lease: input.lease,
        budget: input.budget,
        gen,
        record: existing,
        code: decoded.code,
        message: decoded.message,
        isolated: decoded.isolated.length,
        evidenceDigest: effectiveEvidence,
      })
    } else if (existing.evidenceDigest !== effectiveEvidence && existing.stage !== 'sealed') {
      return fail(
        'legacy-conflict',
        `operation ${input.op} is bound to a different evidence digest; the supplied source mapping does not match`,
        { scope: 'operation' },
      )
    }
    return fail(decoded.code, decoded.message, { scope: 'operation', ...(decoded.isolated.length > 0 ? { missing: decoded.isolated.map(entry => entry.code) } : {}) })
  }

  const state = decoded.value
  if (existing !== null) {
    // Same source digest but a different mapping/evidence (for example changed claims) conflicts.
    if (existing.evidenceDigest !== null && existing.evidenceDigest !== state.evidenceDigest) {
      return fail(
        'legacy-conflict',
        `operation ${input.op} is bound to a different evidence digest; the same source must be resumed with the original workspace mapping`,
        { scope: 'operation' },
      )
    }
    if (existing.evidenceDigest === null) {
      if (existing.stage !== 'pending') return fail('migration-conflict', 'missing migration evidence after import')
      const repaired = await writeMigrationRecord({
        store: input.store,
        lease: input.lease,
        budget: input.budget,
        gen,
        record: { ...existing, evidenceDigest: state.evidenceDigest },
      })
      if (!repaired.ok) return fail(repaired.error.code, repaired.error.message)
      existing = repaired.value
    }
  }

  const isolation = checkIsolation(input.isolation, {
    sourceDigest: state.sourceDigest,
    remote: state.remote !== null,
    platform: input.platform,
  })

  // A sealed migration is final: same source returns it; confirmation must be the consumed one.
  if (existing !== null && existing.stage === 'sealed') {
    const cursor = parseCursor(existing.cursor)
    if (cursor?.phase !== 'sealed' || !cursor.confirmation || cursor.stateDigest !== state.stateDigest
      || canonicalJson(cursor.counts) !== canonicalJson(state.counts)) return fail('migration-conflict', 'invalid sealed cursor')
    if (input.confirmation !== undefined) {
      const confirmation = checkConfirmation(input.confirmation, {
        op: input.op,
        sourceDigest: state.sourceDigest,
        evidenceDigest: state.evidenceDigest,
      })
      if (!confirmation.ok) return fail('confirmation-invalid', confirmation.message)
      if (cursor.confirmation.plan !== input.confirmation.plan || cursor.confirmation.tokenDigest !== confirmation.tokenDigest) {
        return fail('confirmation-used', 'this migration is already sealed by a different confirmation; a sealed migration cannot be re-sealed', { scope: 'operation' })
      }
    }
    return ok({
      stage: 'sealed',
      record: existing,
      open: true,
      counts: state.counts,
      stateDigest: state.stateDigest,
      confirmationPlan: cursor.confirmation.plan,
    })
  }

  if (!isolation.ok) {
    // Record pending with the source digest when the operation is new, then refuse to import.
    if (existing === null) {
      const pending: MigrationRecord = {
        op: input.op,
        sourceDigest: state.sourceDigest,
        sourceRev: null,
        stage: 'pending',
        cursor: null,
        evidenceDigest: state.evidenceDigest,
      }
      const pendingWrite = await writeMigrationRecord({ store: input.store, lease: input.lease, budget: input.budget, gen, record: pending })
      if (!pendingWrite.ok) return fail(pendingWrite.error.code, pendingWrite.error.message)
    }
    return fail('legacy-writer-not-isolated', isolation.message, { scope: 'operation', missing: isolation.missing })
  }
  const isolationDigest = isolation.digest

  // Create the pending row first so a crash before import still records the source digest.
  if (existing === null) {
    const pending: MigrationRecord = {
      op: input.op,
      sourceDigest: state.sourceDigest,
      sourceRev: null,
      stage: 'pending',
      cursor: null,
      evidenceDigest: state.evidenceDigest,
    }
    const pendingWrite = await writeMigrationRecord({ store: input.store, lease: input.lease, budget: input.budget, gen, record: pending })
    if (!pendingWrite.ok) return fail(pendingWrite.error.code, pendingWrite.error.message)
    existing = pendingWrite.value
  }

  // Import phase: only pending imports; imported is re-verified; sealed handled above.
  if (existing.stage === 'pending') {
    // A legacy import is the single source for a fresh Store; never merge into existing state.
    const preImport = input.store.snapshot(input.lease)
    if (!preImport.ok) return fail(preImport.error.code, preImport.error.message, { scope: 'operation' })
    if (preImport.value.workspaces.length > 0 || preImport.value.aggregates.length > 0 || preImport.value.remoteGrants.length > 0) {
      const message = 'the target Store already holds workspaces or authorization rows; a legacy import never merges into existing state'
      await recordConflict({
        store: input.store,
        lease: input.lease,
        budget: input.budget,
        gen,
        record: existing,
        code: 'migration-conflict',
        message,
        isolated: 0,
        evidenceDigest: state.evidenceDigest,
      })
      return fail('migration-conflict', message, { scope: 'operation' })
    }
    const importResult = await input.store.mutate<TxRowResult>(input.lease, gen, (tx) => {
      const current = tx.readMigration(input.op)
      if (current === null) return fail('migration-conflict', 'the migration row disappeared before import')
      if (current.sourceDigest !== state.sourceDigest || current.evidenceDigest !== state.evidenceDigest) {
        return fail('legacy-conflict', 'the migration row changed while the import was pending')
      }
      if (current.stage === 'imported') {
        const observed = observedDigest(tx, state, input.op)
        if (observed !== state.stateDigest) {
          return fail('migration-conflict', 'the imported migration rows no longer match the decoded legacy source')
        }
        return ok({ record: current, stateDigest: observed, isolationDigest })
      }
      if (current.stage === 'sealed') return fail('migration-conflict', 'the migration was sealed before the import transaction committed')
      if (current.stage !== 'pending') return fail('migration-conflict', `unexpected migration stage ${current.stage} before import`)
      const written = writeRows(tx, state)
      if (!written.ok) return fail(written.error.code, written.error.message)
      const observed = observedDigest(tx, state, input.op)
      if (observed !== state.stateDigest) {
        return fail('migration-conflict', 'the imported rows, counts or digest do not match the decoded legacy source')
      }
      const record: MigrationRecord = {
        op: input.op,
        sourceDigest: state.sourceDigest,
        sourceRev: null,
        stage: 'imported',
        cursor: importedCursorOf(state, isolationDigest),
        evidenceDigest: state.evidenceDigest,
      }
      tx.putMigration(record)
      return ok({ record, stateDigest: observed, isolationDigest })
    }, input.budget)
    if (!importResult.ok) {
      // Every import failure rolls the transaction back; persist the conflict
      // outside the rolled-back transaction. A row rejected by the storage
      // adapter is reported as a migration conflict with the storage detail.
      const conflictCode = importResult.error.code === 'legacy-conflict' ? 'legacy-conflict' : 'migration-conflict'
      const conflictMessage = conflictCode === 'migration-conflict' && importResult.error.code !== 'migration-conflict'
        ? `the import transaction was rejected (${importResult.error.code}: ${importResult.error.message}); nothing was imported`
        : importResult.error.message
      await recordConflict({
        store: input.store,
        lease: input.lease,
        budget: input.budget,
        gen,
        record: existing,
        code: conflictCode,
        message: conflictMessage,
        isolated: 0,
        evidenceDigest: state.evidenceDigest,
      })
      return fail(conflictCode, conflictMessage, {
        scope: 'operation',
        remedy: 'the import transaction rolled back and the migration is in conflict; repair the legacy source under a new operation',
      })
    }
    existing = importResult.value.record
    // Re-read the committed state, including empty tombstones, before reporting the import.
    const importedSnapshot = input.store.snapshot(input.lease)
    if (!importedSnapshot.ok) {
      return fail(importedSnapshot.error.code, importedSnapshot.error.message, {
        scope: 'operation',
        remedy: 'the import transaction committed but its rows could not be re-read; retry verification before sealing',
      })
    }
    const importedCheck = verifySnapshotState(importedSnapshot.value, state, input.op)
    if (!importedCheck.ok) {
      await recordConflict({
        store: input.store,
        lease: input.lease,
        budget: input.budget,
        gen,
        record: existing,
        code: 'migration-conflict',
        message: importedCheck.message,
        isolated: 0,
        evidenceDigest: state.evidenceDigest,
      })
      return fail('migration-conflict', importedCheck.message, { scope: 'operation' })
    }
  } else if (existing.stage === 'imported') {
    // Verify imported rows (including tombstones and remote registrations) before sealing.
    const snapshot = input.store.snapshot(input.lease)
    if (!snapshot.ok) return fail(snapshot.error.code, snapshot.error.message, { scope: 'operation' })
    const check = verifySnapshotState(snapshot.value, state, input.op)
    if (!check.ok) {
      await recordConflict({
        store: input.store,
        lease: input.lease,
        budget: input.budget,
        gen,
        record: existing,
        code: 'migration-conflict',
        message: check.message,
        isolated: 0,
        evidenceDigest: state.evidenceDigest,
      })
      return fail('migration-conflict', check.message, { scope: 'operation' })
    }
  }

  const importedRecord = existing
  if (input.confirmation === undefined) {
    return ok({
      stage: 'imported',
      record: importedRecord,
      open: false,
      counts: state.counts,
      stateDigest: state.stateDigest,
      confirmationPlan: null,
    })
  }

  if (importedRecord.cursor !== importedCursorOf(state, isolationDigest)) {
    return fail('migration-conflict', 'imported cursor or isolation changed before sealing')
  }
  // Seal phase: verify counts/digest, consume the confirmation and mark sealed in one transaction.
  const confirmation = checkConfirmation(input.confirmation, {
    op: input.op,
    sourceDigest: state.sourceDigest,
    evidenceDigest: state.evidenceDigest,
  })
  if (!confirmation.ok) return fail('confirmation-invalid', confirmation.message, { scope: 'operation' })
  // Re-verify the full committed state (tombstones and remote rows included) before consuming the confirmation.
  const sealSnapshot = input.store.snapshot(input.lease)
  if (!sealSnapshot.ok) return fail(sealSnapshot.error.code, sealSnapshot.error.message, { scope: 'operation' })
  const sealCheck = verifySnapshotState(sealSnapshot.value, state, input.op)
  if (!sealCheck.ok) {
    await recordConflict({
      store: input.store,
      lease: input.lease,
      budget: input.budget,
      gen,
      record: importedRecord,
      code: 'migration-conflict',
      message: sealCheck.message,
      isolated: 0,
      evidenceDigest: state.evidenceDigest,
    })
    return fail('migration-conflict', sealCheck.message, { scope: 'operation' })
  }
  const sealResult = await input.store.mutate<MigrationRecord>(input.lease, gen, (tx) => {
    const current = tx.readMigration(input.op)
    if (current === null) return fail('migration-conflict', 'the migration row disappeared before sealing')
    if (current.stage === 'sealed') return ok(current)
    if (current.stage !== 'imported') return fail('migration-conflict', `migration ${input.op} is ${current.stage} and cannot be sealed`)
    if (current.sourceDigest !== state.sourceDigest || current.evidenceDigest !== state.evidenceDigest) {
      return fail('legacy-conflict', 'the migration row changed before sealing')
    }
    const observed = observedDigest(tx, state, input.op)
    if (observed !== state.stateDigest) {
      return fail('migration-conflict', 'the imported migration rows no longer match the decoded legacy source; the seal was refused')
    }
    if (current.cursor !== importedCursorOf(state, isolationDigest)) {
      return fail('migration-conflict', 'imported cursor or isolation changed during sealing')
    }
    const record: MigrationRecord = {
      op: input.op,
      sourceDigest: state.sourceDigest,
      sourceRev: current.sourceRev,
      stage: 'sealed',
      cursor: sealedCursorOf(state, isolationDigest, { plan: input.confirmation!.plan, tokenDigest: confirmation.tokenDigest }),
      evidenceDigest: state.evidenceDigest,
    }
    tx.putMigration(record)
    return ok(record)
  }, input.budget)
  if (!sealResult.ok) {
    if (sealResult.error.code === 'migration-conflict' || sealResult.error.code === 'legacy-conflict') {
      await recordConflict({
        store: input.store,
        lease: input.lease,
        budget: input.budget,
        gen,
        record: importedRecord,
        code: sealResult.error.code,
        message: sealResult.error.message,
        isolated: 0,
        evidenceDigest: state.evidenceDigest,
      })
    }
    return fail(sealResult.error.code, sealResult.error.message, { scope: 'operation' })
  }
  // A concurrent seal may have won the transaction; only the consumed confirmation may observe it.
  const sealedCursor = parseCursor(sealResult.value.cursor)
  const consumed = sealedCursor?.phase === 'sealed' ? sealedCursor.confirmation : undefined
  if (!consumed || sealResult.value.sourceDigest !== state.sourceDigest || sealResult.value.evidenceDigest !== state.evidenceDigest
    || sealResult.value.cursor !== sealedCursorOf(state, isolationDigest, consumed)) {
    return fail('migration-conflict', 'concurrent seal does not match this import')
  }
  if (consumed.plan !== input.confirmation.plan || consumed.tokenDigest !== confirmation.tokenDigest) {
    return fail(
      'confirmation-used',
      'this migration was sealed by a different confirmation; a sealed migration cannot be re-sealed',
      { scope: 'operation' },
    )
  }
  return ok({
    stage: 'sealed',
    record: sealResult.value,
    open: true,
    counts: state.counts,
    stateDigest: state.stateDigest,
    confirmationPlan: consumed.plan,
  })
}

/**
 * Import one legacy JSON source into the Store under a new migration operation.
 *
 * The first call records `pending` with the source digest; without a complete
 * old-writer isolation attestation the operation stays pending and nothing is
 * imported. With the attestation the rows are written, counted and digested in
 * one transaction and the operation becomes `imported`. When a confirmation is
 * supplied the same call also seals; otherwise the operation remains imported
 * and the legacy path stays closed until {@link sealMigration}.
 *
 * @param input - operation, Store, lease, platform, legacy documents, mapping, isolation and optional confirmation.
 * @returns the imported or sealed outcome, or a structured denial.
 */
export async function importLegacyRegistry(input: LegacyMigrationInput): Promise<Result<MigrationOutcome>> {
  return advanceMigration(input, { requireExisting: false, requireConfirmation: false })
}

/**
 * Continue an existing migration operation from its recorded stage.
 *
 * The supplied source must reproduce the recorded source digest and evidence
 * digest; a different source returns `legacy-conflict` without altering the
 * row. A pending operation imports once isolation is attested; an imported
 * operation is re-verified and sealed when a valid confirmation is supplied.
 *
 * @param input - operation, Store, lease, platform, legacy documents, mapping, isolation and optional confirmation.
 * @returns the advanced outcome, or a structured denial.
 */
export async function continueMigration(input: LegacyMigrationInput): Promise<Result<MigrationOutcome>> {
  return advanceMigration(input, { requireExisting: true, requireConfirmation: false })
}

/**
 * Seal a migration by consuming a plan-bound confirmation token.
 *
 * A pending operation is imported first under the same isolation requirement;
 * an imported operation is re-verified against the decoded source and sealed.
 * The confirmation token is consumed inside the sealing transaction and only
 * its digest is retained. Repeating the call with the same confirmation
 * returns the sealed outcome; a different confirmation cannot replace it.
 *
 * @param input - operation, Store, lease, platform, legacy documents, mapping, isolation and the confirmation.
 * @returns the sealed outcome with `open: true`, or a structured denial.
 */
export async function sealMigration(input: LegacyMigrationInput): Promise<Result<MigrationOutcome>> {
  return advanceMigration(input, { requireExisting: false, requireConfirmation: true })
}

/* -------------------------------------------------------------------------- */
/* High-water rollback detection                                              */
/* -------------------------------------------------------------------------- */

/** Denial codes that quarantine a Store when rollback cannot be excluded. */
export type HighWaterDenialCode =
  | 'high-water-ahead'
  | 'high-water-digest-conflict'
  | 'high-water-digest-unverified'
  | 'high-water-continuity-unverified'
  | 'high-water-missing'
  | 'high-water-store-missing'
  | 'high-water-store-mismatch'
  | 'high-water-write-failed'

/** Observed Store state compared against the Index high-water mark. */
export type HighWaterStoreObservation = Readonly<{
  /** False when the bound Store database is absent. */
  present: boolean
  store: StoreId
  gen: U64
  rev: U64
  /** Receipt digest at `rev`; null when it could not be read; empty digest at revision 0. */
  receiptDigest: Hash | null
  /** Whether the receipt at the high-water revision matches the recorded digest. */
  anchorMatches: boolean
  /** Whether every commit after the high-water revision is present with a linked receipt. */
  continuityVerified: boolean
}>

/** Classification of the Index high-water mark against the Store. */
export type HighWaterVerdict =
  | Readonly<{ status: 'match'; mark: HighWaterMark; advance: boolean }>
  | Readonly<{ status: 'initialize'; mark: HighWaterMark }>
  | Readonly<{ status: 'catch-up'; from: HighWaterMark | null; mark: HighWaterMark; verifiedRevisions: readonly U64[] }>
  | Readonly<{ status: 'quarantine'; code: HighWaterDenialCode; message: string; mark: HighWaterMark | null }>

/**
 * Classify the Index high-water mark against one Store observation.
 *
 * The high-water mark is monotonic detection data only; it never restores
 * grants. A mark ahead of the Store (higher revision or generation), a
 * same-revision receipt-digest conflict, a missing bound Store database, or a
 * Store with commits but no high-water row is quarantined. A mark behind the
 * Store is caught up only when the commits and the last receipt digest are
 * continuously verified; an unverified gap is quarantined. A generation
 * advance with the same revision and digest is a normal takeover and only
 * advances the generation.
 *
 * @param input - the recorded mark (or null) and the observed Store state.
 * @returns the verdict; only `match`, `initialize` and `catch-up` permit opening.
 */
export function classifyHighWater(input: Readonly<{
  mark: HighWaterMark | null
  store: HighWaterStoreObservation
}>): HighWaterVerdict {
  const { mark, store } = input
  if (!store.present) {
    return {
      status: 'quarantine',
      code: 'high-water-store-missing',
      message: 'the bound Store database is missing; an empty Store is never initialized under an existing StoreId',
      mark,
    }
  }
  if (mark === null) {
    if (store.rev !== '0') {
      return {
        status: 'quarantine',
        code: 'high-water-missing',
        message: `the Store has revision ${store.rev} but no high-water record; a rollback cannot be excluded`,
        mark: null,
      }
    }
    return {
      status: 'initialize',
      mark: { store: store.store, gen: store.gen, rev: '0' as U64, receiptDigest: EMPTY_RECEIPT_DIGEST },
    }
  }
  if (mark.store !== store.store) {
    return {
      status: 'quarantine',
      code: 'high-water-store-mismatch',
      message: `the high-water record names Store ${mark.store}, not ${store.store}`,
      mark,
    }
  }
  const markGen = bigintOf(mark.gen)
  const markRev = bigintOf(mark.rev)
  const storeGen = bigintOf(store.gen)
  const storeRev = bigintOf(store.rev)
  if (markGen > storeGen || markRev > storeRev) {
    return {
      status: 'quarantine',
      code: 'high-water-ahead',
      message: `the high-water mark (gen ${mark.gen}, rev ${mark.rev}) is ahead of the Store (gen ${store.gen}, rev ${store.rev}); the Store was rolled back`,
      mark,
    }
  }
  if (markRev === storeRev) {
    const expected = store.rev === '0' ? EMPTY_RECEIPT_DIGEST : store.receiptDigest
    if (expected === null) {
      return {
        status: 'quarantine',
        code: 'high-water-digest-unverified',
        message: 'the receipt digest at the current revision could not be read; rollback cannot be excluded',
        mark,
      }
    }
    if (expected !== mark.receiptDigest) {
      return {
        status: 'quarantine',
        code: 'high-water-digest-conflict',
        message: `revision ${store.rev} has receipt digest ${expected}, but the high-water mark recorded ${mark.receiptDigest}`,
        mark,
      }
    }
    if (markGen === storeGen) return { status: 'match', mark, advance: false }
    return {
      status: 'match',
      mark: { store: store.store, gen: store.gen, rev: store.rev, receiptDigest: mark.receiptDigest },
      advance: true,
    }
  }
  // The Store is ahead of the mark: only a continuously verified chain may catch up.
  if (!store.anchorMatches) {
    return {
      status: 'quarantine',
      code: 'high-water-digest-conflict',
      message: `the receipt at high-water revision ${mark.rev} does not match the recorded digest`,
      mark,
    }
  }
  if (store.receiptDigest === null) {
    return {
      status: 'quarantine',
      code: 'high-water-digest-unverified',
      message: 'the receipt digest at the current revision could not be read; rollback cannot be excluded',
      mark,
    }
  }
  if (!store.continuityVerified) {
    return {
      status: 'quarantine',
      code: 'high-water-continuity-unverified',
      message: `commits after revision ${mark.rev} are not continuously verified against their receipts; the Store cannot catch up`,
      mark,
    }
  }
  const verifiedRevisions: U64[] = []
  for (let revision = markRev + 1n; revision <= storeRev; revision += 1n) verifiedRevisions.push(asU64(revision.toString()))
  return {
    status: 'catch-up',
    from: mark,
    mark: { store: store.store, gen: store.gen, rev: store.rev, receiptDigest: store.receiptDigest },
    verifiedRevisions,
  }
}

/** Input of {@link verifyHighWater}. */
export type HighWaterVerificationInput = Readonly<{
  store: AuthorityStore
  lease: Lease
}>

/** Outcome of {@link verifyHighWater}. */
export type HighWaterVerification = Readonly<{
  verdict: HighWaterVerdict
  /** High-water mark now stored in the identity index, when it could be written. */
  mark: HighWaterMark | null
  /** True when the mark advanced, initialized or caught up. */
  advanced: boolean
  /** True when the Store was quarantined instead of opening. */
  quarantined: boolean
}>

/**
 * Verify the identity high-water mark against an open Store and advance it.
 *
 * Reads the Store meta, commits (`commitsForGen`) and receipts to prove
 * continuity, then classifies with {@link classifyHighWater}. A quarantine verdict closes and
 * quarantines the Store and returns the verdict code as a denial; a match,
 * initialization or verified catch-up advances the monotonic high-water mark
 * through the identity index. A high-water write failure returns
 * `high-water-write-failed`: the committed Store transaction is not treated as
 * rolled back and the caller must report the outcome as unknown.
 *
 * @param input - the Store and active lease.
 * @returns the verification outcome, or a quarantine/write-failure denial.
 */
export async function verifyHighWater(input: HighWaterVerificationInput): Promise<Result<HighWaterVerification>> {
  const meta = await readMeta(input.store, input.lease)
  if (!meta.ok) return fail(meta.error.code, meta.error.message)
  const storeMeta = meta.value
  const markResult = input.store.identity.highWater(input.store.store)
  if (!markResult.ok) return fail(markResult.error.code, markResult.error.message)
  const mark = markResult.value

  const receiptAt = (commits: ReadonlyMap<string, CommitRecord>, rev: U64): Hash | null => {
    if (rev === '0') return EMPTY_RECEIPT_DIGEST
    const commit = commits.get(rev)
    if (commit === undefined) return null
    const receipt = input.store.receiptRecord(input.lease, commit.actor, commit.request)
    return receipt.ok && receipt.value !== null ? receipt.value.digest : null
  }

  let observation: HighWaterStoreObservation
  const commitsResult = input.store.commitsForGen(input.lease)
  if (!commitsResult.ok) {
    observation = {
      present: true,
      store: storeMeta.store,
      gen: storeMeta.gen,
      rev: storeMeta.rev,
      receiptDigest: storeMeta.rev === '0' ? EMPTY_RECEIPT_DIGEST : null,
      anchorMatches: mark === null || storeMeta.rev !== mark.rev,
      continuityVerified: false,
    }
  } else {
    const commits = commitsResult.value
    const byRev = new Map<string, CommitRecord>()
    let ordered = true
    let previous: bigint | null = null
    for (const commit of commits) {
      if (!isU64Text(commit.rev)) { ordered = false; break }
      const numeric = bigintOf(commit.rev)
      if (previous !== null && numeric <= previous) ordered = false
      previous = numeric
      byRev.set(commit.rev, commit)
    }
    const metaRev = storeMeta.rev
    const latestDigest = receiptAt(byRev, metaRev)
    let anchorMatches = true
    let continuityVerified = false
    if (mark !== null) {
      if (mark.rev === metaRev) {
        anchorMatches = true
      } else if (bigintOf(mark.rev) < bigintOf(metaRev)) {
        anchorMatches = receiptAt(byRev, mark.rev) === mark.receiptDigest
        continuityVerified = anchorMatches && ordered
        if (continuityVerified) {
          for (let revision = bigintOf(mark.rev) + 1n; revision <= bigintOf(metaRev); revision += 1n) {
            const rev = asU64(revision.toString())
            if (receiptAt(byRev, rev) === null) {
              continuityVerified = false
              break
            }
          }
        }
      }
    }
    observation = {
      present: true,
      store: storeMeta.store,
      gen: storeMeta.gen,
      rev: storeMeta.rev,
      receiptDigest: latestDigest,
      anchorMatches,
      continuityVerified,
    }
  }

  const verdict = classifyHighWater({ mark, store: observation })
  if (verdict.status === 'quarantine') {
    await input.store.quarantine(verdict.message)
    return fail(verdict.code, verdict.message, { scope: 'host', contract: 'storage-v1#恢复时拒绝授权复活' })
  }

  const target = verdict.mark
  const advancedMark = input.store.identity.advanceHighWater(target)
  if (!advancedMark.ok) {
    return fail(
      'high-water-write-failed',
      `the high-water mark could not be persisted (${advancedMark.error.code}: ${advancedMark.error.message}); the Store result is unknown and must not be treated as rolled back`,
      { scope: 'host', remedy: 're-run verification; do not replay or roll back the committed Store transaction' },
    )
  }
  const advanced = mark === null
    || mark.gen !== advancedMark.value.gen
    || mark.rev !== advancedMark.value.rev
    || mark.receiptDigest !== advancedMark.value.receiptDigest
  return ok({ verdict, mark: advancedMark.value, advanced, quarantined: false })
}

/* -------------------------------------------------------------------------- */
/* Four-dimension rollback compatibility                                      */
/* -------------------------------------------------------------------------- */

/** The four dimensions that must all match before an installation may roll back. */
export type RollbackDimensionName =
  | 'storageSchema'
  | 'authorizationSemantics'
  | 'authorityProtocol'
  | 'activationContract'

/** Compatibility classification of one dimension. */
export type CompatibilityStatus = 'exact' | 'known-compatible' | 'incompatible' | 'unknown'

/** One dimension's verdict; only `exact` and `known-compatible` are compatible. */
export type RollbackDimensionVerdict = Readonly<{
  dimension: RollbackDimensionName
  status: CompatibilityStatus
  compatible: boolean
  reason: string
}>

/**
 * The vector read from the live Store before switching installations:
 * schema identity/version/DDL fingerprint and the three version fields stored
 * in `meta`.
 */
export type StoreCompatibilityVector = Readonly<{
  storageSchema: Readonly<{ applicationId: number; userVersion: number; ddlDigest: Hash }>
  authorizationSemantics: U64
  authorityProtocol: U64
  activationContract: U64
}>

/** A version pair the candidate declares as a known-compatible transition. */
export type CompatibilityTransition = Readonly<{
  from: U64
  to: U64
  reason: string
}>

/** A version the candidate explicitly rejects for rollback. */
export type CompatibilityRejection = Readonly<{
  version: U64
  reason: string
}>

/**
 * What a candidate (older or replacement) installation declares about the four
 * rollback dimensions. A candidate that cannot prove a dimension is treated as
 * unknown and refused; there is no implicit "probably fine" path.
 */
export type RollbackCandidate = Readonly<{
  /** Human-readable installation identity used in verdict reasons. */
  installation: string
  storageSchema: Readonly<{
    applicationId: number
    /** Schema version the candidate treats as its own. */
    nativeUserVersion: number
    readableUserVersions: readonly number[]
    writableUserVersions: readonly number[]
    acceptedDdlDigests: readonly Hash[]
  }>
  authorizationSemantics: Readonly<{
    supported: readonly U64[]
    knownCompatible: readonly CompatibilityTransition[]
    rejected: readonly CompatibilityRejection[]
    preservesThreeStateGrants: boolean
    preservesNegativeGrants: boolean
    preservesRevocations: boolean
  }>
  authorityProtocol: Readonly<{
    supported: readonly U64[]
    knownCompatible: readonly CompatibilityTransition[]
    rejected: readonly CompatibilityRejection[]
    enforcesGenerationFencing: boolean
  }>
  activationContract: Readonly<{
    supported: readonly U64[]
    knownCompatible: readonly CompatibilityTransition[]
    rejected: readonly CompatibilityRejection[]
    preservesExplicitMode: boolean
  }>
}>

/** Result of the four-dimension rollback compatibility predicate. */
export type RollbackCompatibilityVerdict = Readonly<{
  /** True only when every dimension is `exact` or `known-compatible`. */
  compatible: boolean
  code: 'rollback-compatible' | 'rollback-incompatible' | 'rollback-unknown'
  dimensions: Readonly<Record<RollbackDimensionName, RollbackDimensionVerdict>>
  /** Dimensions matched exactly. */
  exact: readonly RollbackDimensionName[]
  /** Dimensions that refuse the rollback (incompatible or unknown). */
  deniedBy: readonly RollbackDimensionName[]
}>

type VersionedSupport = Readonly<{
  supported: readonly U64[]
  knownCompatible: readonly CompatibilityTransition[]
  rejected: readonly CompatibilityRejection[]
}>

function versionedVerdict(dimension: RollbackDimensionName, current: U64, support: VersionedSupport): { status: CompatibilityStatus; reason: string } {
  if (support.supported.includes(current)) {
    return { status: 'exact', reason: `${dimension} ${current} is supported exactly` }
  }
  const transition = support.knownCompatible.find(item => item.from === current && support.supported.includes(item.to))
  if (transition !== undefined) {
    return { status: 'known-compatible', reason: transition.reason }
  }
  const rejection = support.rejected.find(item => item.version === current)
  if (rejection !== undefined) {
    return { status: 'incompatible', reason: rejection.reason }
  }
  return { status: 'unknown', reason: `${dimension} ${current} is not declared compatible or incompatible by the candidate` }
}

function dimensionVerdict(
  dimension: RollbackDimensionName,
  outcome: Readonly<{ status: CompatibilityStatus; reason: string }>,
): RollbackDimensionVerdict {
  return {
    dimension,
    status: outcome.status,
    compatible: outcome.status === 'exact' || outcome.status === 'known-compatible',
    reason: outcome.reason,
  }
}

/**
 * Evaluate the four-dimension rollback compatibility predicate.
 *
 * The candidate may be used for a rollback only when storage schema, the
 * authorization semantics (including three-state grants, negative grants and
 * revocation tombstones), the authority protocol (including generation
 * fencing) and the activation contract (explicit mode preservation) are each
 * either exact or declared known-compatible. Any incompatible or undeclared
 * dimension refuses the rollback; the caller must not switch installations,
 * must not roll back to an old Store snapshot and must not reuse old
 * authentication. Passing this predicate is necessary, not sufficient: the
 * rollback journey still requires a new generation, cold boot and the
 * anti-migration export confirmation.
 *
 * @param input - the live Store vector and the candidate's declarations.
 * @returns the overall verdict with per-dimension status and refusals.
 */
export function evaluateRollbackCompatibility(input: Readonly<{
  current: StoreCompatibilityVector
  candidate: RollbackCandidate
}>): RollbackCompatibilityVerdict {
  const { current, candidate } = input
  const storageCurrent = current.storageSchema
  const storageCandidate = candidate.storageSchema
  let storageOutcome: { status: CompatibilityStatus; reason: string }
  if (storageCandidate.applicationId !== storageCurrent.applicationId) {
    storageOutcome = {
      status: 'incompatible',
      reason: `candidate ${candidate.installation} binds application id ${storageCandidate.applicationId}, not ${storageCurrent.applicationId}`,
    }
  } else if (!storageCandidate.readableUserVersions.includes(storageCurrent.userVersion)) {
    storageOutcome = {
      status: 'incompatible',
      reason: `candidate ${candidate.installation} cannot read schema version ${storageCurrent.userVersion}`,
    }
  } else if (!storageCandidate.writableUserVersions.includes(storageCurrent.userVersion)) {
    storageOutcome = {
      status: 'incompatible',
      reason: `candidate ${candidate.installation} cannot write schema version ${storageCurrent.userVersion}`,
    }
  } else if (!storageCandidate.acceptedDdlDigests.includes(storageCurrent.ddlDigest)) {
    storageOutcome = {
      status: 'unknown',
      reason: `candidate ${candidate.installation} does not declare the DDL fingerprint ${storageCurrent.ddlDigest}`,
    }
  } else if (storageCandidate.nativeUserVersion === storageCurrent.userVersion) {
    storageOutcome = {
      status: 'exact',
      reason: `schema version ${storageCurrent.userVersion} and its DDL fingerprint match the candidate`,
    }
  } else {
    storageOutcome = {
      status: 'known-compatible',
      reason: `candidate ${candidate.installation} declares the current schema vector (version ${storageCurrent.userVersion}) readable and writable`,
    }
  }

  let authorizationOutcome = versionedVerdict('authorizationSemantics', current.authorizationSemantics, candidate.authorizationSemantics)
  const lostSemantics: string[] = []
  if (!candidate.authorizationSemantics.preservesThreeStateGrants) lostSemantics.push('three-state grants')
  if (!candidate.authorizationSemantics.preservesNegativeGrants) lostSemantics.push('negative grants')
  if (!candidate.authorizationSemantics.preservesRevocations) lostSemantics.push('revocation tombstones')
  if (lostSemantics.length > 0) {
    authorizationOutcome = {
      status: 'incompatible',
      reason: `candidate ${candidate.installation} would lose authorization semantics (${lostSemantics.join(', ')}); a rollback must never resurrect revoked or widened grants`,
    }
  }

  let protocolOutcome = versionedVerdict('authorityProtocol', current.authorityProtocol, candidate.authorityProtocol)
  if (!candidate.authorityProtocol.enforcesGenerationFencing) {
    protocolOutcome = {
      status: 'incompatible',
      reason: `candidate ${candidate.installation} does not enforce generation fencing; old-generation requests could be admitted`,
    }
  }

  let activationOutcome = versionedVerdict('activationContract', current.activationContract, candidate.activationContract)
  if (!candidate.activationContract.preservesExplicitMode) {
    activationOutcome = {
      status: 'incompatible',
      reason: `candidate ${candidate.installation} would overwrite the user's explicit desired mode`,
    }
  }

  const dimensions: Record<RollbackDimensionName, RollbackDimensionVerdict> = {
    storageSchema: dimensionVerdict('storageSchema', storageOutcome),
    authorizationSemantics: dimensionVerdict('authorizationSemantics', authorizationOutcome),
    authorityProtocol: dimensionVerdict('authorityProtocol', protocolOutcome),
    activationContract: dimensionVerdict('activationContract', activationOutcome),
  }
  const names: readonly RollbackDimensionName[] = ['storageSchema', 'authorizationSemantics', 'authorityProtocol', 'activationContract']
  const deniedBy = names.filter(name => !dimensions[name].compatible)
  const exact = names.filter(name => dimensions[name].status === 'exact')
  const compatible = deniedBy.length === 0
  const code: RollbackCompatibilityVerdict['code'] = compatible
    ? 'rollback-compatible'
    : deniedBy.some(name => dimensions[name].status === 'incompatible')
      ? 'rollback-incompatible'
      : 'rollback-unknown'
  return { compatible, code, dimensions, exact, deniedBy }
}

/* -------------------------------------------------------------------------- */
/* Anti-migration export                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Explicit, separately confirmed anti-migration export request. The
 * confirmation binds the exact Store revision, source and destination; it is
 * never inferred from a migration or a rollback compatibility verdict.
 */
export type RollbackExportConfirmation = Readonly<{
  plan: Id
  token: string
  op: Id
  store: StoreId
  sourceRev: U64
  destination: StoreId
}>

/** Input of {@link exportForRollback}. */
export type RollbackExportInput = Readonly<{
  op: Id
  request: Id
  destination: StoreId
  store: AuthorityStore
  lease: Lease
  budget: Budget
  platform: Platform
  /** The Store's migration row (null when none). A pending, imported or conflict row refuses export. */
  migration: MigrationRecord | null
  /** Separate explicit confirmation bound to the current revision. */
  confirmation: RollbackExportConfirmation
}>

/**
 * The legacy-lossless export payload plus the export-decision record the
 * caller persists with its commit.
 */
export type RollbackExport = Readonly<{
  decision: ExportDecisionRecord
  /** Canonical legacy local-registry document text (do not write to the live legacy path). */
  local: string
  /** Canonical empty legacy remote-registry document text; remote grants are never exported. */
  remote: string
  /** Canonical selection description stored in the export decision. */
  selection: string
  payloadDigest: Hash
  sourceRev: U64
  rootsExported: number
  workspacesExported: number
  tombstonesExported: number
}>

/**
 * Export the Store's latest legacy-lossless authorization subset for an
 * explicitly confirmed anti-migration.
 *
 * The export reads the latest live snapshot and writes no Store row itself:
 * the caller persists `decision` in its own confirmed commit and copies the
 * returned documents only into an isolated rollback location. Export is
 * refused instead of silently losing deny or authorization semantics when:
 *
 * - the Store phase is not `live`, or a migration row is not `sealed`;
 * - a host run has not retired (the old graph has not drained);
 * - the Store holds any remote registration (the new row does not retain
 *   `displayPath`, `configVersion`, `addedAt` or `grantId`, and
 *   withheld/revoked remote registrations carry deny semantics legacy JSON
 *   cannot express);
 * - any root carries a verified physical anchor (legacy JSON would downgrade
 *   it to path-only verification and lose replacement detection);
 * - a workspace is not marked legacy-checked, or a stored row cannot be
 *   represented as a legacy record.
 *
 * The exported local document preserves original root spellings, the single
 * Stored access enum in its legacy field, aliases, Skills metadata, order and
 * empty tombstone records. Empty tombstones are kept because deleting them
 * would let the old reader re-read a legacy canonical-key record set.
 *
 * @param input - Store, lease, confirmation, migration row and destination.
 * @returns the export payload and decision, or a structured refusal.
 */
export async function exportForRollback(input: RollbackExportInput): Promise<Result<RollbackExport>> {
  if (input.budget.signal.aborted) return fail('cancelled', 'the rollback export was cancelled')
  if (typeof input.op !== 'string' || input.op === '' || !isLosslessText(input.op)) {
    return fail('invalid-migration-operation', 'a rollback export needs a non-empty lossless operation id')
  }
  if (typeof input.request !== 'string' || input.request === '' || !isLosslessText(input.request)) {
    return fail('invalid-rollback-request', 'a rollback export needs a non-empty lossless request id')
  }
  if (typeof input.destination !== 'string' || input.destination === '' || !isLosslessText(input.destination)) {
    return fail('invalid-rollback-destination', 'a rollback export needs a non-empty lossless destination Store id')
  }
  const confirmation = input.confirmation
  if (confirmation === undefined || typeof confirmation.plan !== 'string' || confirmation.plan === ''
    || typeof confirmation.token !== 'string' || confirmation.token === '' || !isLosslessText(confirmation.token)) {
    return fail('confirmation-required', 'an anti-migration export requires a separate explicit confirmation with a plan and token')
  }
  if (input.migration !== null && input.migration.stage !== 'sealed') {
    return fail(
      'legacy-export-unsealed',
      `migration ${input.migration.op} is ${input.migration.stage}; the legacy path cannot be exported before the migration is sealed`,
      { scope: 'operation' },
    )
  }
  const snapshot = input.store.snapshot(input.lease)
  if (!snapshot.ok) return fail(snapshot.error.code, snapshot.error.message)
  const meta = snapshot.value.meta
  if (meta.phase !== 'live') {
    return fail('legacy-export-unavailable', `the Store phase is ${meta.phase}; only a live Store may be exported`, { scope: 'host' })
  }
  if (confirmation.op !== input.op || confirmation.store !== meta.store
    || confirmation.destination !== input.destination || confirmation.sourceRev !== meta.rev) {
    return fail(
      'confirmation-invalid',
      'the anti-migration confirmation is not bound to this operation, Store, revision and destination',
      { scope: 'operation' },
    )
  }
  const activeRuns = snapshot.value.hostRuns.filter(run => run.phase !== 'retired')
  if (activeRuns.length > 0) {
    return fail(
      'legacy-export-active-runs',
      `${activeRuns.length} host run(s) have not retired; drain the old graph before exporting for rollback`,
      { scope: 'host' },
    )
  }
  if (snapshot.value.remoteGrants.length > 0) {
    return fail(
      'legacy-export-remote-unsupported',
      `the Store holds ${snapshot.value.remoteGrants.length} remote registration(s) that cannot be losslessly exported; recreate remote grants explicitly after rollback`,
      { scope: 'operation' },
    )
  }
  const workspaceMap = new Map<string, { key: WorkspaceKey; legacyChecked: boolean }>()
  for (const row of snapshot.value.workspaces) {
    if (row.key.store !== meta.store) {
      return fail('legacy-export-inconsistent', 'the snapshot contains a workspace from another Store', { scope: 'host' })
    }
    if (workspaceMap.has(row.key.primarySpelling)) {
      return fail('legacy-export-inconsistent', `the snapshot repeats workspace ${JSON.stringify(row.key.primarySpelling)}`, { scope: 'host' })
    }
    if (!row.legacyChecked) {
      return fail(
        'legacy-export-lossy',
        `workspace ${JSON.stringify(row.key.primarySpelling)} is not legacy-checked; its legacy fallback state is unconsumed and cannot be exported losslessly`,
        { scope: 'operation' },
      )
    }
    workspaceMap.set(row.key.primarySpelling, { key: row.key, legacyChecked: row.legacyChecked })
  }
  const aggregateGroups = new Map<string, RegistryAggregate[]>()
  for (const aggregate of snapshot.value.aggregates) {
    const { key } = aggregate.aggregate.membership
    if (key.store !== meta.store || !workspaceMap.has(key.primarySpelling)) {
      return fail('legacy-export-inconsistent', `the snapshot holds a member for an unknown workspace ${JSON.stringify(key.primarySpelling)}`, { scope: 'host' })
    }
    const list = aggregateGroups.get(key.primarySpelling) ?? []
    list.push(aggregate)
    aggregateGroups.set(key.primarySpelling, list)
  }
  const rootsBySpelling = new Map<string, Record<string, unknown>[]>()
  let rootsExported = 0
  let tombstonesExported = 0
  for (const [spelling] of workspaceMap) {
    const aggregates = (aggregateGroups.get(spelling) ?? []).slice().sort((left, right) =>
      left.aggregate.membership.position - right.aggregate.membership.position
      || compareText(left.aggregate.membership.memberId, right.aggregate.membership.memberId))
    const records: Record<string, unknown>[] = []
    if (aggregates.length === 0) {
      tombstonesExported += 1
      rootsBySpelling.set(spelling, records)
      continue
    }
    for (const aggregate of aggregates) {
      const { root, membership, grant } = aggregate.aggregate
      const memberId = membership.memberId
      if (root.anchor.kind !== 'pending-record' || aggregate.proofKind !== LEGACY_ROOT_PROOF_KIND || aggregate.physical !== null) {
        return fail(
          'legacy-export-verified-anchor',
          `member ${JSON.stringify(memberId)} of ${JSON.stringify(spelling)} holds a verified physical anchor that legacy JSON cannot express; rolling back would lose replacement detection`,
          { scope: 'root' },
        )
      }
      const canonicalCheck = validateCanonicalPath(grant.canonical, input.platform)
      if (!canonicalCheck.ok) {
        return fail('legacy-export-lossy', `member ${JSON.stringify(memberId)} has a recorded target legacy JSON cannot express: ${canonicalCheck.error.message}`, { scope: 'root' })
      }
      if (membership.spelling === '' || !isLosslessText(membership.spelling) || !isAbsolutePath(membership.spelling, input.platform)) {
        return fail('legacy-export-lossy', `member ${JSON.stringify(memberId)} has a spelling that is not an absolute lossless path`, { scope: 'root' })
      }
      if (membership.memberId !== grant.memberId || membership.rootRef !== root.ref || grant.rootRef !== root.ref
        || root.anchor.canonical !== grant.canonical || membership.key.primarySpelling !== spelling
        || membership.key.store !== meta.store) {
        return fail('legacy-export-inconsistent', `member ${JSON.stringify(memberId)} of ${JSON.stringify(spelling)} has inconsistent binding rows`, { scope: 'root' })
      }
      const grantField = grant.access === 'read-only'
        ? { readOnlyRecordedPath: grant.canonical }
        : grant.access === 'read-write'
          ? { readWriteRecordedPath: grant.canonical }
          : { recordedPath: grant.canonical }
      records.push({
        id: memberId,
        path: membership.spelling,
        ...grantField,
        ...(membership.alias === undefined ? {} : { alias: membership.alias }),
        ...(membership.aliasId === undefined ? {} : { aliasId: membership.aliasId }),
        skillsEnabled: membership.skillsEnabled,
        addedAt: membership.addedAt,
      })
      rootsExported += 1
    }
    rootsBySpelling.set(spelling, records)
  }
  const roots: Record<string, { roots: readonly Record<string, unknown>[] }> = {}
  for (const spelling of [...workspaceMap.keys()].sort(compareText)) {
    roots[spelling] = { roots: rootsBySpelling.get(spelling) ?? [] }
  }
  const localDoc = {
    unit: { name: LEGACY_LOCAL_DOMAIN, version: LEGACY_DOMAIN_VERSION },
    global: null,
    tables: { [LEGACY_LOCAL_TABLE]: roots },
  }
  const remoteDoc = {
    unit: { name: LEGACY_REMOTE_DOMAIN, version: LEGACY_DOMAIN_VERSION },
    global: null,
    tables: { [LEGACY_REMOTE_TABLE]: {} },
  }
  const local = canonicalJson(localDoc)
  const remote = canonicalJson(remoteDoc)
  const tokenDigest = sha256Hex(confirmation.token)
  const selection = canonicalJson({
    v: 1,
    kind: 'legacy-rollback-export',
    op: input.op,
    destination: input.destination,
    sourceRev: meta.rev,
    confirmation: { plan: confirmation.plan, tokenDigest },
    confirmations: { roots: rootsExported, workspaces: workspaceMap.size, tombstones: tombstonesExported, remoteGrants: 0 },
  })
  const payloadDigest = sha256Hex(canonicalJson({ v: 1, local, remote }))
  const decision: ExportDecisionRecord = {
    op: input.op,
    dest: input.destination,
    sourceRev: meta.rev,
    request: input.request,
    selection,
    payloadDigest,
  }
  return ok({
    decision,
    local,
    remote,
    selection,
    payloadDigest,
    sourceRev: meta.rev,
    rootsExported,
    workspacesExported: workspaceMap.size,
    tombstonesExported,
  })
}
