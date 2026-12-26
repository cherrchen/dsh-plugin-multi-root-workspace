/**
 * Per-Store registry database: frozen schema verification, transaction
 * invariants, recovery, commit/idempotency and fail-closed reads.
 *
 * One connection owns one `registry.sqlite`. Writes run inside
 * `BEGIN IMMEDIATE`, validate the live lease term and generation, check
 * cross-table invariants before COMMIT and never use `INSERT OR REPLACE`.
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { classifyRoots, isLosslessText } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Access,
  Grant,
  Hash,
  Id,
  Key,
  Membership,
  Platform,
  Root,
  RootAnchor,
  StoreId,
  StorePhase,
  U64,
} from '@dsh-plugin-multi-root-workspace/domain'
import type {
  IdentityBinding,
  AdmissionDomain,
  AuthorityStore,
  Budget,
  Change,
  CommitRecord,
  ExportDecisionRecord,
  HostRunRecord,
  Lease,
  MigrationRecord,
  Opaque,
  PhysicalAnchor,
  RemoteAction,
  Plan,
  PlanEffect,
  PlanExecution,
  Receipt,
  ReceiptRecord,
  RegistryAggregate,
  RegistryRootRecord,
  RegistrySnapshot,
  RegistryTransaction,
  RegistryViewContext,
  RegistryWorkspaceRecord,
  RemoteGrantRecord,
  Result,
  StoreMeta,
  Stamp,
  View,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createView } from '@dsh-plugin-multi-root-workspace/application/views'
import { canonicalJson } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  decodeAdmissionDomains,
  decodeDigest,
  decodeIdentifier,
  decodeLosslessText,
  decodeNullableDigest,
  decodePhysicalAnchor,
  decodePlanCanonical,
  decodeRemoteActions,
  decodeSqlU64,
  decodeSummary,
  encodeAdmissionDomains,
  encodePhysicalAnchor,
  encodeDigest,
  encodeIdentifier,
  encodeLosslessText,
  encodePathText,
  encodePlanCanonical,
  encodeRemoteActions,
  encodeSummary,
  encodeU64,
  isAccess,
  isChangeKind,
  isHashText,
  isHostRunPhase,
  isMigrationStage,
  isPathText,
  isShortIdentifier,
  isSqliteU64,
  isStorePhase,
  SQLITE_I64_MAX,
  SHORT_TEXT_MAX_BYTES,
  PATH_TEXT_MAX_BYTES,
  PLAN_CANONICAL_MAX_BYTES,
  SUMMARY_MAX_LINES,
} from './codec.ts'
import {
  SQLITE_COMPAT_VECTOR_U64,
  SQLITE_IDENTITY_FILE,
  SQLITE_INITIAL_BINDING_EPOCH,
  SQLITE_INITIAL_LEASE_NONCE,
  SQLITE_PROTOCOL_VERSION,
  SQLITE_REGISTRY_APPLICATION_ID,
  SQLITE_REGISTRY_DDL,
  SQLITE_REGISTRY_DDL_FINGERPRINT,
  SQLITE_REGISTRY_FILE,
  SQLITE_REGISTRY_SCHEMA_ROWS,
  SQLITE_SCHEMA_VERSION,
  SQLITE_SEMANTICS_VERSION,
  SQLITE_ACTIVATION_VERSION,
  fingerprintSchemaRows,
  readSchemaRows,
} from './schema.ts'
import {
  SqliteIdentityIndex,
  closeDatabasePreservingGroup,
  ensurePrivateDirectory,
  isSqliteConstraint,
  isSqliteCorruption,
  openPrivateDatabase,
  openSqliteIdentityIndex,
  pathExists,
  readConnectionState,
  resolveAdapterPlatform,
  sqliteErrorText,
  sqliteRowToRecord,
  verifyDatabaseGroup,
  type SqlitePragmaSnapshot,
} from './identity.ts'

/** Default Host run id used by fail-closed `read()` when no context is supplied. */
export const SQLITE_DEFAULT_HOST_RUN = '00000000-0000-0000-0000-000000000000' as Id

/** Default composition hash used by fail-closed `read()` when no context is supplied. */
export const SQLITE_DEFAULT_COMPOSITION = '0'.repeat(64) as Hash

const ZERO_U64 = '0' as U64
const ONE_U64 = '1' as U64
const MAX_POSITION = 9_007_199_254_740_991

/** Options for opening one Store registry database and its identity index. */
export type OpenSqliteStoreOptions = {
  initializationCurrent?: () => boolean
  /** Additional live exclusion check for a supervised Owner, including at COMMIT. */
  mediumCurrent?: () => boolean
  /** Only the installer may initialize a protected placeholder for this exact reservation. */
  reservation?: IdentityBinding
  /** Runtime opens require an already active binding before touching the registry. */
  attach?: Pick<IdentityBinding, 'profile' | 'anchor' | 'locator' | 'epoch'>
  /** Store identity bound to this registry database. */
  store: StoreId
  /** Directory containing `registry.sqlite`. Created with mode 0700 when absent. */
  directory: string
  /** Directory containing `identity.sqlite`. Created with mode 0700 when absent. */
  identityDirectory: string
  /** Resolve an opaque plan proof to the Owner's live execution record. */
  resolveProof: (proof: Opaque) => PlanExecution | undefined
  /** Platform used for private-file verification; defaults to the running platform. */
  platform?: Platform
  /** Factory for a generated term identity; defaults to `randomUUID`. */
  id?: () => Id
  /** Monotonic millisecond clock used for budget deadlines; defaults to `performance.now`. */
  now?: () => number
}

/** Observed database header, pragma and compatibility state. */
export type SqliteStoreDiagnostics = {
  store: StoreId
  applicationId: number | null
  userVersion: number | null
  ddlFingerprint: Hash
  expectedDdlFingerprint: Hash
  pragmas: SqlitePragmaSnapshot
  compat: { semantics: U64; protocol: U64; activation: U64 }
  expectedCompat: typeof SQLITE_COMPAT_VECTOR_U64
  quarantined: boolean
  quarantineReason: string | null
}

type SqlValue = null | number | bigint | string | Uint8Array

class CorruptionSignal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CorruptionSignal'
  }
}

class InvariantSignal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvariantSignal'
  }
}

class StorageFailureSignal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StorageFailureSignal'
  }
}

function invariant(message: string): never {
  throw new InvariantSignal(message)
}

function corrupt(message: string): never {
  throw new CorruptionSignal(message)
}

function asFailure(error: unknown): never {
  if (error instanceof CorruptionSignal || error instanceof InvariantSignal || error instanceof StorageFailureSignal) {
    throw error
  }
  if (isSqliteCorruption(error)) throw new CorruptionSignal(sqliteErrorText(error))
  if (isSqliteConstraint(error)) throw new InvariantSignal(`constraint violation: ${sqliteErrorText(error)}`)
  throw new StorageFailureSignal(sqliteErrorText(error))
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec('ROLLBACK')
  } catch (error) {
    void error // the transaction may already have rolled back on its own
  }
}

function allRows(db: DatabaseSync, sql: string, params: readonly SqlValue[] = []): Record<string, unknown>[] {
  try {
    const rows: unknown = db.prepare(sql).all(...params)
    if (!Array.isArray(rows)) corrupt('SQLite query did not return rows')
    return rows.map(row => {
      const record = sqliteRowToRecord(row)
      if (record === null) corrupt('SQLite row is not an object')
      return record
    })
  } catch (error) {
    asFailure(error)
  }
}

function oneRow(db: DatabaseSync, sql: string, params: readonly SqlValue[] = []): Record<string, unknown> | null {
  try {
    const row: unknown = db.prepare(sql).get(...params)
    if (row === undefined) return null
    const record = sqliteRowToRecord(row)
    if (record === null) corrupt('SQLite row is not an object')
    return record
  } catch (error) {
    asFailure(error)
  }
}

function runSql(db: DatabaseSync, sql: string, params: readonly SqlValue[] = []): number {
  try {
    return Number(db.prepare(sql).run(...params).changes)
  } catch (error) {
    asFailure(error)
  }
}

function inputRecord(value: unknown, label: string): Record<string, unknown> {
  const record = sqliteRowToRecord(value)
  if (record === null) invariant(`${label} must be a plain object`)
  return record
}

function inputId(value: unknown, label: string): Id {
  if (!isShortIdentifier(value)) invariant(`${label} must be a non-empty lossless identifier`)
  return value as Id
}

function inputStoreId(value: unknown, label: string): StoreId {
  if (!isShortIdentifier(value)) invariant(`${label} must be a non-empty lossless identifier`)
  return value as StoreId
}

function inputPath(value: unknown, label: string): string {
  if (!isPathText(value)) invariant(`${label} must be a non-empty lossless path`)
  return value
}

function inputHash(value: unknown, label: string): Hash {
  if (!isHashText(value)) invariant(`${label} must be a SHA-256 hex digest`)
  return value
}

function inputU64(value: unknown, label: string): U64 {
  if (!isSqliteU64(value)) invariant(`${label} must be a canonical U64 within the SQLite range`)
  return value
}

function inputText(value: unknown, label: string, maxBytes: number): string {
  if (typeof value !== 'string' || !isLosslessText(value) || value.length === 0 || value.includes('\0')) {
    invariant(`${label} must be non-empty lossless text`)
  }
  const encoded = encodeLosslessText(value, maxBytes)
  if (!encoded.ok) invariant(`${label}: ${encoded.error.message}`)
  return value
}

function requireEncoded<T>(result: Result<T>): T {
  if (!result.ok) invariant(result.error.message)
  return result.value
}

function decodedIdentifier(value: unknown, label: string): Id {
  if (!isShortIdentifier(value)) corrupt(`${label} is not a non-empty lossless identifier`)
  return value as Id
}

function decodedStoreId(value: unknown, label: string): StoreId {
  if (!isShortIdentifier(value)) corrupt(`${label} is not a non-empty lossless identifier`)
  return value as StoreId
}

function decodedPath(value: unknown, label: string, maxBytes: number = PATH_TEXT_MAX_BYTES): string {
  const decoded = decodeLosslessText(value, maxBytes)
  if (!decoded.ok) corrupt(`${label}: ${decoded.error.message}`)
  return decoded.value
}

function decodedDigest(value: unknown, label: string): Hash {
  const decoded = decodeDigest(value)
  if (!decoded.ok) corrupt(`${label}: ${decoded.error.message}`)
  return decoded.value
}

function decodedNullableDigest(value: unknown, label: string): Hash | null {
  const decoded = decodeNullableDigest(value)
  if (!decoded.ok) corrupt(`${label}: ${decoded.error.message}`)
  return decoded.value
}

function decodedU64(value: unknown, label: string): U64 {
  const decoded = decodeSqlU64(value)
  if (!decoded.ok) corrupt(`${label}: ${decoded.error.message}`)
  return decoded.value
}

function decodedNullableU64(value: unknown, label: string): U64 | null {
  if (value === null || value === undefined) return null
  return decodedU64(value, label)
}

function decodedBoolean(value: unknown, label: string): boolean {
  if (value === 1n || value === 1) return true
  if (value === 0n || value === 0) return false
  corrupt(`${label} is not a 0/1 integer`)
}

function decodedPosition(value: unknown, label: string): number {
  let position: number
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(MAX_POSITION)) corrupt(`${label} is outside the supported position range`)
    position = Number(value)
  } else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_POSITION) {
    position = value
  } else {
    corrupt(`${label} is not a non-negative safe integer`)
  }
  return position
}

function decodedCount(value: unknown, label: string): number {
  if (typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(value)
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  corrupt(`${label} is not a non-negative count`)
}

function normalizeKey(key: Key, store: StoreId): { key: Key; p: Uint8Array; primarySpelling: string } {
  const raw = inputRecord(key, 'workspace key')
  const keyStore = inputStoreId(raw['store'], 'workspace key store')
  if (keyStore !== store) invariant(`workspace key store ${keyStore} does not match ${store}`)
  const primarySpelling = inputPath(raw['primarySpelling'], 'workspace key primarySpelling')
  return { key: { store, primarySpelling }, p: requireEncoded(encodePathText(primarySpelling)), primarySpelling }
}

function sameStringArray(left: unknown, right: unknown): boolean {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  return left.every((entry, index) => entry === right[index])
}

type NormalizedStamp = Stamp

function normalizeStamp(value: unknown, label: string): NormalizedStamp {
  const raw = inputRecord(value, label)
  return {
    hostRun: inputId(raw['hostRun'], `${label}.hostRun`),
    composition: inputHash(raw['composition'], `${label}.composition`),
    compositionEpoch: inputU64(raw['compositionEpoch'], `${label}.compositionEpoch`),
    capabilityEpoch: inputU64(raw['capabilityEpoch'], `${label}.capabilityEpoch`),
    registration: inputU64(raw['registration'], `${label}.registration`),
    gen: inputU64(raw['gen'], `${label}.gen`),
    rev: inputU64(raw['rev'], `${label}.rev`),
    incarnations: normalizeIdArray(raw['incarnations'], `${label}.incarnations`),
  }
}

function normalizeIdArray(value: unknown, label: string): readonly Id[] {
  if (!Array.isArray(value) || value.length > 4096) invariant(`${label} must be a bounded array of identifiers`)
  return value.map((entry, index) => inputId(entry, `${label}[${index}]`))
}

function normalizeSummaryLines(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > SUMMARY_MAX_LINES) {
    invariant(`${label} must contain 1..${SUMMARY_MAX_LINES} lines`)
  }
  const lines: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    lines.push(inputText(value[index], `${label}[${index}]`, 4096))
  }
  const encoded = encodeSummary(lines)
  if (!encoded.ok) invariant(`${label}: ${encoded.error.message}`)
  return lines
}

/* -------------------------------------------------------------------------- */
/* Row decoders                                                               */
/* -------------------------------------------------------------------------- */

function decodeMetaRecord(record: Record<string, unknown>, store: StoreId): StoreMeta {
  const s = record['s']
  if (!isShortIdentifier(s)) corrupt('meta.s is not a non-empty lossless identifier')
  if (s !== store) corrupt(`meta.s ${s} does not match the opened Store ${store}`)
  const owner = record['owner_instance']
  if (typeof owner !== 'string' || !isLosslessText(owner) || owner.length > SHORT_TEXT_MAX_BYTES) {
    corrupt('meta.owner_instance is invalid')
  }
  const phase = record['phase']
  if (!isStorePhase(phase)) corrupt('meta.phase is not a valid enum value')
  return {
    store: s as StoreId,
    gen: decodedU64(record['gen'], 'meta.gen'),
    rev: decodedU64(record['rev'], 'meta.rev'),
    ownerInstance: owner as Id,
    leaseNonce: decodedDigest(record['lease_nonce'], 'meta.lease_nonce'),
    bindingEpoch: decodedU64(record['binding_epoch'], 'meta.binding_epoch'),
    semantics: decodedU64(record['semantics'], 'meta.semantics'),
    protocol: decodedU64(record['protocol'], 'meta.protocol'),
    activation: decodedU64(record['activation'], 'meta.activation'),
    phase,
  }
}

function loadMeta(db: DatabaseSync, store: StoreId): StoreMeta {
  const row = oneRow(
    db,
    'SELECT singleton, s, gen, rev, owner_instance, lease_nonce, binding_epoch, semantics, protocol, activation, phase FROM meta WHERE singleton = 1',
  )
  if (row === null) corrupt('meta singleton row is missing')
  if (row['singleton'] !== 1n && row['singleton'] !== 1) corrupt('meta singleton row is invalid')
  return decodeMetaRecord(row, store)
}

function metaCompatViolations(meta: StoreMeta): string[] {
  const violations: string[] = []
  if (meta.semantics !== SQLITE_COMPAT_VECTOR_U64.semantics) {
    violations.push(`meta.semantics ${meta.semantics} is incompatible with ${SQLITE_COMPAT_VECTOR_U64.semantics}`)
  }
  if (meta.protocol !== SQLITE_COMPAT_VECTOR_U64.protocol) {
    violations.push(`meta.protocol ${meta.protocol} is incompatible with ${SQLITE_COMPAT_VECTOR_U64.protocol}`)
  }
  if (meta.activation !== SQLITE_COMPAT_VECTOR_U64.activation) {
    violations.push(`meta.activation ${meta.activation} is incompatible with ${SQLITE_COMPAT_VECTOR_U64.activation}`)
  }
  return violations
}

function decodeWorkspaceRow(record: Record<string, unknown>, store: StoreId): RegistryWorkspaceRecord {
  const primarySpelling = decodedPath(record['p'], 'workspace primary spelling')
  return {
    key: { store, primarySpelling },
    legacyChecked: decodedBoolean(record['legacy_checked'], 'workspace legacy_checked'),
  }
}

function decodeRootRow(record: Record<string, unknown>): { ref: Id; physical: PhysicalAnchor | null; proofKind: string } {
  const ref = decodedIdentifier(record['r'], 'root ref')
  const proofKindRaw = record['proof_kind']
  if (!isShortIdentifier(proofKindRaw)) corrupt(`root ${ref} proof_kind is invalid`)
  const proofKind = proofKindRaw
  const physicalRaw = record['physical']
  if (physicalRaw === null || physicalRaw === undefined) {
    if (proofKind !== 'legacy') corrupt(`root ${ref} has no physical anchor but proof_kind is ${proofKind}`)
    return { ref, physical: null, proofKind }
  }
  if (proofKind === 'legacy') corrupt(`root ${ref} has a physical anchor but proof_kind is legacy`)
  const decoded = decodePhysicalAnchorRow(physicalRaw, ref)
  return { ref, physical: decoded, proofKind }
}

function decodePhysicalAnchorRow(value: unknown, ref: Id): PhysicalAnchor {
  const decoded = decodePhysicalAnchor(value)
  if (!decoded.ok) corrupt(`root ${ref} physical anchor: ${decoded.error.message}`)
  return decoded.value
}

function decodeAggregateRecord(
  record: Record<string, unknown>,
  store: StoreId,
  primarySpelling: string,
): RegistryAggregate {
  if (record['member_s'] !== store) invariant('member row belongs to another Store')
  if (record['workspace_p'] === null || record['workspace_p'] === undefined) {
    invariant('member has no workspace row')
  }
  if (record['root_row'] === null || record['root_row'] === undefined) {
    invariant('member has no root row')
  }
  const memberId = decodedIdentifier(record['member_id'], 'member id')
  const rootRef = decodedIdentifier(record['root_ref'], 'member rootRef')
  const spelling = decodedPath(record['spelling'], 'member spelling')
  const aliasRaw = record['alias']
  let alias: string | undefined
  if (aliasRaw !== null && aliasRaw !== undefined) {
    if (!isShortIdentifier(aliasRaw)) corrupt('member alias is invalid')
    alias = aliasRaw
  }
  const aliasIdRaw = record['alias_id']
  let aliasId: string | undefined
  if (aliasIdRaw !== null && aliasIdRaw !== undefined) {
    if (!isShortIdentifier(aliasIdRaw)) corrupt('member alias_id is invalid')
    aliasId = aliasIdRaw
  }
  const position = decodedPosition(record['position'], 'member position')
  const addedAtRaw = record['added_at']
  if (!isShortIdentifier(addedAtRaw) || addedAtRaw.length > 128) corrupt('member added_at is invalid')
  const addedAt = addedAtRaw
  const skillsEnabled = decodedBoolean(record['skills'], 'member skills')
  const { physical, proofKind } = decodeRootRow({
    r: rootRef,
    physical: record['physical'],
    proof_kind: record['proof_kind'],
  })
  if (record['grant_m'] === null || record['grant_m'] === undefined) {
    invariant(`member ${memberId} has no access grant`)
  }
  const canonical = decodedPath(record['canonical'], 'grant canonical')
  const accessRaw = record['access']
  if (!isAccess(accessRaw)) corrupt('grant access is not a valid enum value')
  const incarnation = decodedIdentifier(record['incarnation'], 'grant incarnation')
  if (physical !== null && canonical !== physical.canonical) {
    invariant(`grant canonical for member ${memberId} does not match the verified root physical canonical`)
  }
  const anchor: RootAnchor = physical === null
    ? { kind: 'pending-record', canonical }
    : {
        kind: 'verified',
        canonical: physical.canonical,
        volume: physical.volume,
        object: physical.object,
        reuse: physical.reuse,
      }
  const key: Key = { store, primarySpelling }
  const membership: Membership = {
    key,
    memberId,
    rootRef,
    spelling,
    ...(alias === undefined ? {} : { alias }),
    ...(aliasId === undefined ? {} : { aliasId }),
    addedAt,
    position,
    skillsEnabled,
  }
  const grant: Grant = {
    key,
    memberId,
    rootRef,
    access: accessRaw,
    canonical,
    anchor,
    grantEpoch: ONE_U64,
    availabilityEpoch: ONE_U64,
    incarnation,
  }
  const root: Root = { ref: rootRef, anchor }
  return { aggregate: { root, membership, grant }, proofKind, physical }
}

function decodeHostRunRow(record: Record<string, unknown>, store: StoreId): HostRunRecord {
  const run = decodedIdentifier(record['run'], 'host_run run')
  const processInstance = decodedDigest(record['process_instance'], 'host_run process_instance')
  const install = decodedDigest(record['install'], 'host_run install')
  const domainsRaw = record['domains']
  const domainsDecoded = decodeAdmissionDomains(domainsRaw)
  if (!domainsDecoded.ok) corrupt(`host_run ${run} domains: ${domainsDecoded.error.message}`)
  for (const domain of domainsDecoded.value) {
    if (domain.key.store !== store) corrupt(`host_run ${run} domain key belongs to another Store`)
  }
  const phaseRaw = record['phase']
  if (!isHostRunPhase(phaseRaw)) corrupt(`host_run ${run} phase is not a valid enum value`)
  const bindingDigest = decodedNullableDigest(record['binding_digest'], 'host_run binding_digest')
  const retirementProof = decodedNullableDigest(record['retirement_proof'], 'host_run retirement_proof')
  const version = decodedU64(record['version'], 'host_run version')
  if (BigInt(version) === 0n) corrupt(`host_run ${run} version must be positive`)
  if ((phaseRaw === 'retired') !== (retirementProof !== null)) {
    corrupt(`host_run ${run} retirement_proof must be present exactly when retired`)
  }
  if (phaseRaw === 'admitted' && bindingDigest === null) {
    corrupt(`host_run ${run} admitted phase requires binding_digest`)
  }
  return {
    run,
    processInstance,
    install,
    bindingEpoch: decodedU64(record['binding_epoch'], 'host_run binding_epoch'),
    lastGen: decodedU64(record['last_gen'], 'host_run last_gen'),
    domains: domainsDecoded.value,
    version,
    bindingDigest,
    phase: phaseRaw,
    retirementProof,
  }
}

function decodeRemoteGrantRow(record: Record<string, unknown>, store: StoreId): RemoteGrantRecord {
  if (record['workspace_p'] === null || record['workspace_p'] === undefined) {
    invariant('remote grant has no workspace row')
  }
  const primarySpelling = decodedPath(record['p'], 'remote grant workspace spelling')
  const stateRaw = record['state']
  if (stateRaw !== 'registered' && stateRaw !== 'withheld' && stateRaw !== 'revoked') {
    corrupt('remote grant state is not a valid enum value')
  }
  const actions = decodeRemoteActions(record['actions'])
  if (!actions.ok) corrupt(`remote grant actions: ${actions.error.message}`)
  return {
    key: { store, primarySpelling },
    environmentId: decodedIdentifier(record['env'], 'remote grant environment'),
    rootId: decodedIdentifier(record['rid'], 'remote grant root'),
    digest: decodedDigest(record['digest'], 'remote grant digest'),
    incarnation: decodedIdentifier(record['incarnation'], 'remote grant incarnation'),
    target: decodedPath(record['target'], 'remote grant target'),
    actions: actions.value,
    state: stateRaw,
  }
}

function decodeMigrationRow(record: Record<string, unknown>): MigrationRecord {
  const op = decodedIdentifier(record['op'], 'migration op')
  const stageRaw = record['stage']
  if (!isMigrationStage(stageRaw)) corrupt('migration stage is not a valid enum value')
  const cursorRaw = record['cursor']
  const cursor = cursorRaw === null || cursorRaw === undefined
    ? null
    : decodedPath(cursorRaw, 'migration cursor', PLAN_CANONICAL_MAX_BYTES)
  return {
    op,
    sourceDigest: decodedDigest(record['source_digest'], 'migration source_digest'),
    sourceRev: decodedNullableU64(record['source_rev'], 'migration source_rev'),
    stage: stageRaw,
    cursor,
    evidenceDigest: decodedNullableDigest(record['evidence_digest'], 'migration evidence_digest'),
  }
}

function decodeExportDecisionRow(record: Record<string, unknown>): ExportDecisionRecord {
  return {
    op: decodedIdentifier(record['op'], 'export decision op'),
    dest: decodedStoreId(record['dest'], 'export decision dest'),
    sourceRev: decodedU64(record['source_rev'], 'export decision source_rev'),
    request: decodedIdentifier(record['request'], 'export decision request'),
    selection: decodedPath(record['selection'], 'export decision selection', PLAN_CANONICAL_MAX_BYTES),
    payloadDigest: decodedDigest(record['payload_digest'], 'export decision payload_digest'),
  }
}

function decodeCommitRow(record: Record<string, unknown>): CommitRecord {
  const planRaw = record['plan']
  const planDecoded = decodePlanCanonical(planRaw)
  if (!planDecoded.ok) corrupt(`commit plan: ${planDecoded.error.message}`)
  const kindRaw = record['kind']
  if (!isChangeKind(kindRaw)) corrupt('commit kind is not a valid change kind')
  return {
    rev: decodedU64(record['rev'], 'commit rev'),
    gen: decodedU64(record['gen'], 'commit gen'),
    request: decodedIdentifier(record['request'], 'commit request'),
    actor: decodedIdentifier(record['actor'], 'commit actor'),
    planCanonical: planDecoded.value,
    kind: kindRaw,
    scopeDigest: decodedDigest(record['scope_digest'], 'commit scope_digest'),
  }
}

function decodeReceiptRow(record: Record<string, unknown>): ReceiptRecord {
  const digest = decodedDigest(record['result_digest'], 'receipt result_digest')
  const summary = decodeSummary(record['summary'])
  if (!summary.ok) corrupt(`receipt summary: ${summary.error.message}`)
  return {
    request: decodedIdentifier(record['request'], 'receipt request'),
    id: decodedIdentifier(record['id'], 'receipt id'),
    rev: decodedU64(record['rev'], 'receipt rev'),
    digest,
    resultDigest: digest,
    summary: summary.value.text,
  }
}

function decodeConsumptionRow(record: Record<string, unknown>): { nonce: Id; request: Id; capabilityDigest: Hash } {
  const nonce = decodeIdentifier(record['nonce'])
  if (!nonce.ok) corrupt(`consumption nonce: ${nonce.error.message}`)
  return {
    nonce: nonce.value,
    request: decodedIdentifier(record['request'], 'consumption request'),
    capabilityDigest: decodedDigest(record['capability_digest'], 'consumption capability_digest'),
  }
}

/* -------------------------------------------------------------------------- */
/* Encoders                                                                   */
/* -------------------------------------------------------------------------- */

function encodeRootRecord(record: RegistryRootRecord): { ref: string; physical: Uint8Array | null; proofKind: string } {
  const raw = inputRecord(record, 'root record')
  const rootRaw = inputRecord(raw['root'], 'root')
  const ref = inputId(rootRaw['ref'], 'root ref')
  const anchorRaw = inputRecord(rootRaw['anchor'], 'root anchor')
  const kind = anchorRaw['kind']
  const canonical = inputPath(anchorRaw['canonical'], 'root anchor canonical')
  const proofKind = inputId(raw['proofKind'], 'root proofKind')
  const physicalRaw = raw['physical']
  if (physicalRaw === null || physicalRaw === undefined) {
    if (proofKind !== 'legacy') invariant('a root without a physical anchor must use proof_kind legacy')
    if (kind !== 'pending-record') invariant('a legacy root anchor must be pending-record')
    return { ref, physical: null, proofKind }
  }
  if (proofKind === 'legacy') invariant('a root with a physical anchor must not use proof_kind legacy')
  if (kind !== 'verified') invariant('a verified root anchor must be verified')
  const physical = physicalRaw as PhysicalAnchor
  const encoded = requireEncoded(encodePhysicalAnchor(physical))
  const anchorVolume = inputHash(anchorRaw['volume'], 'root anchor volume')
  const anchorObject = inputHash(anchorRaw['object'], 'root anchor object')
  const anchorReuse = inputHash(anchorRaw['reuse'], 'root anchor reuse')
  if (canonical !== physical.canonical
    || anchorVolume !== physical.volume
    || anchorObject !== physical.object
    || anchorReuse !== physical.reuse) {
    invariant('root anchor does not match its physical anchor')
  }
  return { ref, physical: encoded, proofKind }
}

type EncodedMembership = {
  key: Key
  p: Uint8Array
  memberId: string
  rootRef: string
  spelling: Uint8Array
  alias: string | null
  aliasId: string | null
  position: bigint
  addedAt: string
  skills: number
}

function encodeMembershipRecord(membership: Membership, store: StoreId): EncodedMembership {
  const raw = inputRecord(membership, 'membership')
  const normalized = normalizeKey(raw['key'] as Key, store)
  const memberId = inputId(raw['memberId'], 'membership memberId')
  const rootRef = inputId(raw['rootRef'], 'membership rootRef')
  const spelling = inputPath(raw['spelling'], 'membership spelling')
  const aliasRaw = raw['alias']
  const alias = aliasRaw === undefined || aliasRaw === null ? null : inputText(aliasRaw, 'membership alias', SHORT_TEXT_MAX_BYTES)
  const aliasIdRaw = raw['aliasId']
  const aliasId = aliasIdRaw === undefined || aliasIdRaw === null ? null : inputText(aliasIdRaw, 'membership aliasId', SHORT_TEXT_MAX_BYTES)
  const positionRaw = raw['position']
  if (typeof positionRaw !== 'number' || !Number.isSafeInteger(positionRaw) || positionRaw < 0 || positionRaw > MAX_POSITION) {
    invariant('membership position must be a non-negative safe integer')
  }
  const addedAt = inputText(raw['addedAt'], 'membership addedAt', SHORT_TEXT_MAX_BYTES)
  const skillsRaw = raw['skillsEnabled']
  if (typeof skillsRaw !== 'boolean') invariant('membership skillsEnabled must be a boolean')
  return {
    key: normalized.key,
    p: normalized.p,
    memberId,
    rootRef,
    spelling: requireEncoded(encodePathText(spelling)),
    alias,
    aliasId,
    position: BigInt(positionRaw),
    addedAt,
    skills: skillsRaw ? 1 : 0,
  }
}

type EncodedGrant = {
  key: Key
  p: Uint8Array
  memberId: string
  rootRef: string
  canonicalText: string
  canonical: Uint8Array
  access: Access
  incarnation: string
  anchor: RootAnchor
}

function encodeGrantRecord(grant: Grant, store: StoreId): EncodedGrant {
  const raw = inputRecord(grant, 'grant')
  const normalized = normalizeKey(raw['key'] as Key, store)
  const memberId = inputId(raw['memberId'], 'grant memberId')
  const rootRef = inputId(raw['rootRef'], 'grant rootRef')
  const canonicalText = inputPath(raw['canonical'], 'grant canonical')
  const accessRaw = raw['access']
  if (!isAccess(accessRaw)) invariant('grant access must be inherit, read-only or read-write')
  const incarnation = inputId(raw['incarnation'], 'grant incarnation')
  inputU64(raw['grantEpoch'], 'grant grantEpoch')
  inputU64(raw['availabilityEpoch'], 'grant availabilityEpoch')
  const anchorRaw = inputRecord(raw['anchor'], 'grant anchor')
  const anchorKind = anchorRaw['kind']
  const anchorCanonical = inputPath(anchorRaw['canonical'], 'grant anchor canonical')
  if (anchorCanonical !== canonicalText) invariant('grant canonical must equal grant anchor canonical')
  let anchor: RootAnchor
  if (anchorKind === 'verified') {
    anchor = {
      kind: 'verified',
      canonical: anchorCanonical,
      volume: inputHash(anchorRaw['volume'], 'grant anchor volume'),
      object: inputHash(anchorRaw['object'], 'grant anchor object'),
      reuse: inputHash(anchorRaw['reuse'], 'grant anchor reuse'),
    }
  } else if (anchorKind === 'pending-record') {
    anchor = { kind: 'pending-record', canonical: anchorCanonical }
  } else {
    invariant('grant anchor kind must be verified or pending-record')
  }
  return {
    key: normalized.key,
    p: normalized.p,
    memberId,
    rootRef,
    canonicalText,
    canonical: requireEncoded(encodePathText(canonicalText)),
    access: accessRaw,
    incarnation,
    anchor,
  }
}

function assertGrantMatchesRoot(grant: EncodedGrant, physical: PhysicalAnchor | null, proofKind: string): void {
  if (proofKind === 'legacy') {
    if (physical !== null) invariant('legacy root must not carry a physical anchor')
    if (grant.anchor.kind !== 'pending-record') invariant(`grant for member ${grant.memberId} must carry a pending-record anchor`)
    return
  }
  if (physical === null) invariant(`verified root for member ${grant.memberId} has no physical anchor`)
  if (grant.anchor.kind !== 'verified') invariant(`grant for member ${grant.memberId} must carry a verified anchor`)
  if (grant.canonicalText !== physical.canonical
    || grant.anchor.canonical !== physical.canonical
    || grant.anchor.volume !== physical.volume
    || grant.anchor.object !== physical.object
    || grant.anchor.reuse !== physical.reuse) {
    invariant(`grant for member ${grant.memberId} does not match the verified root physical anchor`)
  }
}

type EncodedHostRun = {
  run: string
  processInstance: Uint8Array
  install: Uint8Array
  bindingEpoch: bigint
  lastGen: bigint
  domains: Uint8Array
  version: bigint
  bindingDigest: Uint8Array | null
  phase: HostRunRecord['phase']
  retirementProof: Uint8Array | null
}

function encodeHostRunRecord(record: HostRunRecord, store: StoreId): EncodedHostRun {
  const raw = inputRecord(record, 'host_run record')
  const run = inputId(raw['run'], 'host_run run')
  const processInstance = requireEncoded(encodeDigest(inputHash(raw['processInstance'], 'host_run processInstance')))
  const install = requireEncoded(encodeDigest(inputHash(raw['install'], 'host_run install')))
  const bindingEpoch = requireEncoded(encodeU64(inputU64(raw['bindingEpoch'], 'host_run bindingEpoch')))
  const lastGen = requireEncoded(encodeU64(inputU64(raw['lastGen'], 'host_run lastGen')))
  const domainsRaw = raw['domains']
  if (!Array.isArray(domainsRaw)) invariant('host_run domains must be an array')
  const domainBytes = requireEncoded(encodeAdmissionDomains(domainsRaw as readonly AdmissionDomain[]))
  for (const domain of domainsRaw as readonly AdmissionDomain[]) {
    if (domain.key.store !== store) invariant('host_run domain key belongs to another Store')
  }
  const versionRaw = inputU64(raw['version'], 'host_run version')
  if (BigInt(versionRaw) === 0n) invariant('host_run version must be positive')
  const version = requireEncoded(encodeU64(versionRaw))
  const bindingDigestRaw = raw['bindingDigest']
  const bindingDigest = bindingDigestRaw === null || bindingDigestRaw === undefined
    ? null
    : requireEncoded(encodeDigest(inputHash(bindingDigestRaw, 'host_run bindingDigest')))
  const retirementRaw = raw['retirementProof']
  const retirementProof = retirementRaw === null || retirementRaw === undefined
    ? null
    : requireEncoded(encodeDigest(inputHash(retirementRaw, 'host_run retirementProof')))
  const phaseRaw = raw['phase']
  if (!isHostRunPhase(phaseRaw)) invariant('host_run phase is not a valid enum value')
  if ((phaseRaw === 'retired') !== (retirementProof !== null)) {
    invariant('host_run retirementProof must be present exactly when phase is retired')
  }
  if (phaseRaw === 'admitted' && bindingDigest === null) {
    invariant('host_run admitted phase requires bindingDigest')
  }
  return {
    run,
    processInstance,
    install,
    bindingEpoch,
    lastGen,
    domains: domainBytes,
    version,
    bindingDigest,
    phase: phaseRaw,
    retirementProof,
  }
}

type EncodedRemoteGrant = {
  key: Key
  p: Uint8Array
  environmentId: string
  rootId: string
  digest: Uint8Array
  incarnation: string
  target: Uint8Array
  actions: Uint8Array
  state: RemoteGrantRecord['state']
}

function encodeRemoteGrantRecord(record: RemoteGrantRecord, store: StoreId): EncodedRemoteGrant {
  const raw = inputRecord(record, 'remote grant record')
  const normalized = normalizeKey(raw['key'] as Key, store)
  const environmentId = inputId(raw['environmentId'], 'remote grant environmentId')
  const rootId = inputId(raw['rootId'], 'remote grant rootId')
  const digest = requireEncoded(encodeDigest(inputHash(raw['digest'], 'remote grant digest')))
  const incarnation = inputId(raw['incarnation'], 'remote grant incarnation')
  const targetText = inputPath(raw['target'], 'remote grant target')
  const actionsRaw = raw['actions']
  if (!Array.isArray(actionsRaw)) invariant('remote grant actions must be an array')
  const actions = requireEncoded(encodeRemoteActions(actionsRaw as readonly RemoteAction[]))
  const stateRaw = raw['state']
  if (stateRaw !== 'registered' && stateRaw !== 'withheld' && stateRaw !== 'revoked') {
    invariant('remote grant state is not a valid enum value')
  }
  return {
    key: normalized.key,
    p: normalized.p,
    environmentId,
    rootId,
    digest,
    incarnation,
    target: requireEncoded(encodePathText(targetText)),
    actions,
    state: stateRaw,
  }
}

type EncodedMigration = {
  op: string
  sourceDigest: Uint8Array
  sourceRev: bigint | null
  stage: MigrationRecord['stage']
  cursor: Uint8Array | null
  evidenceDigest: Uint8Array | null
}

function encodeMigrationRecord(record: MigrationRecord): EncodedMigration {
  const raw = inputRecord(record, 'migration record')
  const op = inputId(raw['op'], 'migration op')
  const sourceDigest = requireEncoded(encodeDigest(inputHash(raw['sourceDigest'], 'migration sourceDigest')))
  const sourceRevRaw = raw['sourceRev']
  const sourceRev = sourceRevRaw === null || sourceRevRaw === undefined
    ? null
    : requireEncoded(encodeU64(inputU64(sourceRevRaw, 'migration sourceRev')))
  const stageRaw = raw['stage']
  if (!isMigrationStage(stageRaw)) invariant('migration stage is not a valid enum value')
  const cursorRaw = raw['cursor']
  const cursor = cursorRaw === null || cursorRaw === undefined
    ? null
    : requireEncoded(encodeLosslessText(inputText(cursorRaw, 'migration cursor', PLAN_CANONICAL_MAX_BYTES), PLAN_CANONICAL_MAX_BYTES))
  const evidenceRaw = raw['evidenceDigest']
  const evidenceDigest = evidenceRaw === null || evidenceRaw === undefined
    ? null
    : requireEncoded(encodeDigest(inputHash(evidenceRaw, 'migration evidenceDigest')))
  return { op, sourceDigest, sourceRev, stage: stageRaw, cursor, evidenceDigest }
}

type EncodedExportDecision = {
  op: string
  dest: string
  sourceRev: bigint
  request: string
  selection: Uint8Array
  payloadDigest: Uint8Array
}

function encodeExportDecisionRecord(record: ExportDecisionRecord): EncodedExportDecision {
  const raw = inputRecord(record, 'export decision record')
  return {
    op: inputId(raw['op'], 'export decision op'),
    dest: inputId(raw['dest'], 'export decision dest'),
    sourceRev: requireEncoded(encodeU64(inputU64(raw['sourceRev'], 'export decision sourceRev'))),
    request: inputId(raw['request'], 'export decision request'),
    selection: requireEncoded(encodeLosslessText(inputText(raw['selection'], 'export decision selection', PLAN_CANONICAL_MAX_BYTES), PLAN_CANONICAL_MAX_BYTES)),
    payloadDigest: requireEncoded(encodeDigest(inputHash(raw['payloadDigest'], 'export decision payloadDigest'))),
  }
}

/* -------------------------------------------------------------------------- */
/* Queries and invariants                                                     */
/* -------------------------------------------------------------------------- */

const AGGREGATE_SELECT = `SELECT m.s AS member_s, m.p AS mp, m.m AS member_id, m.r AS root_ref,
  m.spelling AS spelling, m.alias AS alias, m.alias_id AS alias_id, m.position AS position,
  m.added_at AS added_at, m.skills AS skills, w.p AS workspace_p, r.r AS root_row,
  r.physical AS physical, r.proof_kind AS proof_kind, g.m AS grant_m, g.canonical AS canonical,
  g.access AS access, g.incarnation AS incarnation
  FROM member m
  LEFT JOIN workspace w ON w.s = m.s AND w.p = m.p
  LEFT JOIN root r ON r.r = m.r
  LEFT JOIN access_grant g ON g.s = m.s AND g.p = m.p AND g.m = m.m`

const HOST_RUN_SELECT = `SELECT run, process_instance, install, binding_epoch, last_gen, domains, version,
  binding_digest, phase, retirement_proof FROM host_run`

const REMOTE_GRANT_SELECT = `SELECT r.p AS p, r.env AS env, r.rid AS rid, r.digest AS digest,
  r.incarnation AS incarnation, r.target AS target, r.actions AS actions, r.state AS state,
  w.p AS workspace_p
  FROM remote_grant r
  LEFT JOIN workspace w ON w.s = r.s AND w.p = r.p`

function queryAggregatesForKey(db: DatabaseSync, store: StoreId, p: Uint8Array, primarySpelling: string): RegistryAggregate[] {
  const rows = allRows(
    db,
    `${AGGREGATE_SELECT} WHERE m.s = ? AND m.p = ? ORDER BY m.position ASC, m.m ASC`,
    [store, p],
  )
  return rows.map(row => decodeAggregateRecord(row, store, primarySpelling))
}

function queryAllAggregates(db: DatabaseSync, store: StoreId): RegistryAggregate[] {
  const rows = allRows(db, `${AGGREGATE_SELECT} WHERE m.s = ? ORDER BY m.p ASC, m.position ASC, m.m ASC`, [store])
  return rows.map(row => decodeAggregateRecord(row, store, decodedPath(row['mp'], 'member workspace spelling')))
}

function queryAggregatesForRowPrimary(db: DatabaseSync, store: StoreId, row: Record<string, unknown>): RegistryAggregate {
  return decodeAggregateRecord(row, store, decodedPath(row['mp'], 'member workspace spelling'))
}

function collectInvariants(db: DatabaseSync, store: StoreId, meta: StoreMeta): string[] {
  const violations: string[] = []
  violations.push(...metaCompatViolations(meta))
  if (meta.phase === 'quarantine') violations.push('meta phase quarantine cannot be produced by a Store transaction')

  for (const row of allRows(db, 'SELECT p, legacy_checked FROM workspace WHERE s = ? ORDER BY p', [store])) {
    decodeWorkspaceRow(row, store)
  }
  for (const row of allRows(db, 'SELECT r, physical, proof_kind FROM root ORDER BY r')) {
    decodeRootRow(row)
  }
  const aliasSeen = new Map<string, string>()
  const aliasIdSeen = new Map<string, string>()
  const positionSeen = new Map<string, string>()
  for (const row of allRows(db, `${AGGREGATE_SELECT} WHERE m.s = ? ORDER BY m.p ASC, m.position ASC, m.m ASC`, [store])) {
    const aggregate = queryAggregatesForRowPrimary(db, store, row)
    const membership = aggregate.aggregate.membership
    const scope = membership.key.primarySpelling
    if (membership.alias !== undefined) {
      const aliasKey = `${scope}\0${membership.alias}`
      const previous = aliasSeen.get(aliasKey)
      if (previous !== undefined) violations.push(`alias "${membership.alias}" is used by members ${previous} and ${membership.memberId}`)
      else aliasSeen.set(aliasKey, membership.memberId)
    }
    if (membership.aliasId !== undefined) {
      const aliasIdKey = `${scope}\0${membership.aliasId}`
      const previous = aliasIdSeen.get(aliasIdKey)
      if (previous !== undefined) violations.push(`aliasId "${membership.aliasId}" is used by members ${previous} and ${membership.memberId}`)
      else aliasIdSeen.set(aliasIdKey, membership.memberId)
    }
    const positionKey = `${scope}\0${membership.position}`
    const previousPosition = positionSeen.get(positionKey)
    if (previousPosition !== undefined) violations.push(`position ${membership.position} is used by members ${previousPosition} and ${membership.memberId}`)
    else positionSeen.set(positionKey, membership.memberId)
  }
  const orphanGrants = oneRow(
    db,
    'SELECT COUNT(*) AS n FROM access_grant g LEFT JOIN member m ON m.s = g.s AND m.p = g.p AND m.m = g.m WHERE g.s = ? AND m.m IS NULL',
    [store],
  )
  if (orphanGrants !== null && decodedCount(orphanGrants['n'], 'orphan grant count') > 0) {
    violations.push('access_grant contains a row without a member')
  }
  const duplicateIncarnations = allRows(
    db,
    'SELECT incarnation, COUNT(*) AS n FROM (SELECT incarnation FROM access_grant UNION ALL SELECT incarnation FROM remote_grant) GROUP BY incarnation HAVING n > 1',
  )
  if (duplicateIncarnations.length > 0) violations.push('an authorization incarnation is reused across grants')

  for (const row of allRows(db, `${REMOTE_GRANT_SELECT} WHERE r.s = ? ORDER BY r.p, r.env, r.rid`, [store])) {
    decodeRemoteGrantRow(row, store)
  }
  for (const row of allRows(db, `${HOST_RUN_SELECT} ORDER BY run`)) {
    const run = decodeHostRunRow(row, store)
    if (meta.phase === 'retired' && run.phase !== 'retired') {
      violations.push(`host_run ${run.run} is not retired while the Store is retired`)
    }
  }

  const commits = allRows(db, 'SELECT rev, gen, request, actor, plan, kind, scope_digest FROM commits ORDER BY rev').map(decodeCommitRow)
  if (BigInt(commits.length) !== BigInt(meta.rev)) {
    violations.push(`commit count ${commits.length} does not match meta.rev ${meta.rev}`)
  }
  for (let index = 0; index < commits.length; index += 1) {
    const commit = commits[index]!
    if (BigInt(commit.rev) !== BigInt(index + 1)) {
      violations.push(`commit revision chain is not contiguous at ${commit.rev}`)
    }
    if (BigInt(commit.gen) > BigInt(meta.gen)) {
      violations.push(`commit ${commit.rev} gen ${commit.gen} exceeds meta.gen ${meta.gen}`)
    }
  }
  const commitByRequest = new Map(commits.map(commit => [commit.request, commit]))
  const receipts = allRows(db, 'SELECT id, request, rev, result_digest, summary FROM receipt ORDER BY rev').map(decodeReceiptRow)
  if (receipts.length !== commits.length) {
    violations.push(`receipt count ${receipts.length} does not match commit count ${commits.length}`)
  }
  const receiptByRequest = new Map<string, ReceiptRecord>()
  for (const receipt of receipts) {
    const existing = receiptByRequest.get(receipt.request)
    if (existing !== undefined) violations.push(`receipt request ${receipt.request} is duplicated`)
    receiptByRequest.set(receipt.request, receipt)
    const commit = commitByRequest.get(receipt.request)
    if (commit === undefined) {
      violations.push(`receipt ${receipt.id} has no matching commit`)
    } else if (commit.rev !== receipt.rev) {
      violations.push(`receipt ${receipt.id} revision ${receipt.rev} does not match commit revision ${commit.rev}`)
    }
  }
  for (const commit of commits) {
    if (!receiptByRequest.has(commit.request)) {
      violations.push(`commit ${commit.request} has no receipt`)
    }
  }
  for (const row of allRows(db, 'SELECT nonce, request, capability_digest FROM consumption ORDER BY request')) {
    const consumption = decodeConsumptionRow(row)
    if (!commitByRequest.has(consumption.request)) {
      violations.push(`consumption request ${consumption.request} has no matching commit`)
    }
  }
  for (const row of allRows(db, 'SELECT op, source_digest, source_rev, stage, cursor, evidence_digest FROM migration ORDER BY op')) {
    decodeMigrationRow(row)
  }
  for (const row of allRows(db, 'SELECT op, dest, source_rev, request, selection, payload_digest FROM export_decision ORDER BY op')) {
    const decision = decodeExportDecisionRow(row)
    if (!commitByRequest.has(decision.request)) {
      violations.push(`export decision ${decision.op} request ${decision.request} has no matching commit`)
    }
  }
  return violations
}

function validateInvariants(db: DatabaseSync, store: StoreId, meta: StoreMeta): void {
  const violations = collectInvariants(db, store, meta)
  if (violations.length > 0) invariant(`Store invariants violated: ${violations.join('; ')}`)
}

/* -------------------------------------------------------------------------- */
/* RegistryTransaction                                                        */
/* -------------------------------------------------------------------------- */

class RegistryTransactionImpl implements RegistryTransaction {
  private metaState: StoreMeta

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: StoreId,
    meta: StoreMeta,
  ) {
    this.metaState = { ...meta }
  }

  get meta(): StoreMeta {
    return { ...this.metaState }
  }

  readAggregates(key: Key): readonly RegistryAggregate[] {
    const normalized = normalizeKey(key, this.store)
    return queryAggregatesForKey(this.db, this.store, normalized.p, normalized.primarySpelling)
  }

  ensureWorkspace(key: Key): void {
    const normalized = normalizeKey(key, this.store)
    const existing = oneRow(this.db, 'SELECT p FROM workspace WHERE s = ? AND p = ?', [this.store, normalized.p])
    if (existing === null) {
      runSql(this.db, 'INSERT INTO workspace(s, p, legacy_checked) VALUES (?, ?, 1)', [this.store, normalized.p])
    }
  }

  setLegacyChecked(key: Key, checked: boolean): void {
    if (typeof checked !== 'boolean') invariant('legacyChecked must be a boolean')
    const normalized = normalizeKey(key, this.store)
    const changes = runSql(this.db, 'UPDATE workspace SET legacy_checked = ? WHERE s = ? AND p = ?', [checked ? 1 : 0, this.store, normalized.p])
    if (changes !== 1) invariant(`workspace row for ${normalized.primarySpelling} does not exist`)
  }

  putRoot(record: RegistryRootRecord): void {
    const encoded = encodeRootRecord(record)
    const existing = oneRow(this.db, 'SELECT r FROM root WHERE r = ?', [encoded.ref])
    if (existing === null) {
      runSql(this.db, 'INSERT INTO root(r, physical, proof_kind) VALUES (?, ?, ?)', [encoded.ref, encoded.physical, encoded.proofKind])
    } else {
      runSql(this.db, 'UPDATE root SET physical = ?, proof_kind = ? WHERE r = ?', [encoded.physical, encoded.proofKind, encoded.ref])
    }
  }

  putMembership(membership: Membership): void {
    const encoded = encodeMembershipRecord(membership, this.store)
    const workspace = oneRow(this.db, 'SELECT p FROM workspace WHERE s = ? AND p = ?', [this.store, encoded.p])
    if (workspace === null) invariant(`workspace row is missing for "${encoded.key.primarySpelling}"; call ensureWorkspace first`)
    const root = oneRow(this.db, 'SELECT r FROM root WHERE r = ?', [encoded.rootRef])
    if (root === null) invariant(`root ${encoded.rootRef} is missing; call putRoot first`)
    const existing = oneRow(this.db, 'SELECT m FROM member WHERE s = ? AND p = ? AND m = ?', [this.store, encoded.p, encoded.memberId])
    if (existing === null) {
      runSql(
        this.db,
        'INSERT INTO member(s, p, m, r, spelling, alias, alias_id, position, added_at, skills) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [this.store, encoded.p, encoded.memberId, encoded.rootRef, encoded.spelling, encoded.alias, encoded.aliasId, encoded.position, encoded.addedAt, encoded.skills],
      )
    } else {
      runSql(
        this.db,
        'UPDATE member SET r = ?, spelling = ?, alias = ?, alias_id = ?, position = ?, added_at = ?, skills = ? WHERE s = ? AND p = ? AND m = ?',
        [encoded.rootRef, encoded.spelling, encoded.alias, encoded.aliasId, encoded.position, encoded.addedAt, encoded.skills, this.store, encoded.p, encoded.memberId],
      )
    }
  }

  putGrant(grant: Grant): void {
    const encoded = encodeGrantRecord(grant, this.store)
    const member = oneRow(this.db, 'SELECT r FROM member WHERE s = ? AND p = ? AND m = ?', [this.store, encoded.p, encoded.memberId])
    if (member === null) invariant(`cannot grant member ${encoded.memberId}: the member row does not exist`)
    if (member['r'] !== encoded.rootRef) invariant(`grant rootRef ${encoded.rootRef} does not match the member rootRef`)
    const rootRow = oneRow(this.db, 'SELECT r, physical, proof_kind FROM root WHERE r = ?', [encoded.rootRef])
    if (rootRow === null) invariant(`root ${encoded.rootRef} is missing`)
    const root = decodeRootRow(rootRow)
    assertGrantMatchesRoot(encoded, root.physical, root.proofKind)
    const accessIncarnation = oneRow(this.db, 'SELECT s, p, m FROM access_grant WHERE incarnation = ?', [encoded.incarnation])
    if (accessIncarnation !== null
      && (accessIncarnation['s'] !== this.store || accessIncarnation['p'] !== encoded.p || accessIncarnation['m'] !== encoded.memberId)) {
      invariant(`grant incarnation ${encoded.incarnation} is already used by another member`)
    }
    const remoteIncarnation = oneRow(this.db, 'SELECT env FROM remote_grant WHERE incarnation = ?', [encoded.incarnation])
    if (remoteIncarnation !== null) {
      invariant(`grant incarnation ${encoded.incarnation} is already used by a remote grant`)
    }
    const existing = oneRow(this.db, 'SELECT m FROM access_grant WHERE s = ? AND p = ? AND m = ?', [this.store, encoded.p, encoded.memberId])
    if (existing === null) {
      runSql(
        this.db,
        'INSERT INTO access_grant(s, p, m, canonical, access, incarnation) VALUES (?, ?, ?, ?, ?, ?)',
        [this.store, encoded.p, encoded.memberId, encoded.canonical, encoded.access, encoded.incarnation],
      )
    } else {
      runSql(
        this.db,
        'UPDATE access_grant SET canonical = ?, access = ?, incarnation = ? WHERE s = ? AND p = ? AND m = ?',
        [encoded.canonical, encoded.access, encoded.incarnation, this.store, encoded.p, encoded.memberId],
      )
    }
  }

  removeMember(key: Key, memberId: Id): void {
    const normalized = normalizeKey(key, this.store)
    const member = inputId(memberId, 'member id')
    runSql(this.db, 'DELETE FROM access_grant WHERE s = ? AND p = ? AND m = ?', [this.store, normalized.p, member])
    runSql(this.db, 'DELETE FROM member WHERE s = ? AND p = ? AND m = ?', [this.store, normalized.p, member])
  }

  /** Private Owner commit projection. Never exposed through ports-v1. */
  readHostRuns(): readonly HostRunRecord[] {
    return allRows(this.db, `${HOST_RUN_SELECT} ORDER BY run`).map(row => decodeHostRunRow(row, this.store))
  }

  readHostRun(run: Id): HostRunRecord | null {
    const runId = inputId(run, 'host run id')
    const row = oneRow(this.db, `${HOST_RUN_SELECT} WHERE run = ?`, [runId])
    return row === null ? null : decodeHostRunRow(row, this.store)
  }

  putHostRun(record: HostRunRecord): void {
    const encoded = encodeHostRunRecord(record, this.store)
    const existing = oneRow(this.db, 'SELECT run FROM host_run WHERE run = ?', [encoded.run])
    if (existing === null) {
      runSql(
        this.db,
        'INSERT INTO host_run(run, process_instance, install, binding_epoch, last_gen, domains, version, binding_digest, phase, retirement_proof) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [encoded.run, encoded.processInstance, encoded.install, encoded.bindingEpoch, encoded.lastGen, encoded.domains, encoded.version, encoded.bindingDigest, encoded.phase, encoded.retirementProof],
      )
    } else {
      runSql(
        this.db,
        'UPDATE host_run SET process_instance = ?, install = ?, binding_epoch = ?, last_gen = ?, domains = ?, version = ?, binding_digest = ?, phase = ?, retirement_proof = ? WHERE run = ?',
        [encoded.processInstance, encoded.install, encoded.bindingEpoch, encoded.lastGen, encoded.domains, encoded.version, encoded.bindingDigest, encoded.phase, encoded.retirementProof, encoded.run],
      )
    }
  }

  readRemoteGrants(key: Key): readonly RemoteGrantRecord[] {
    const normalized = normalizeKey(key, this.store)
    const rows = allRows(
      this.db,
      `${REMOTE_GRANT_SELECT} WHERE r.s = ? AND r.p = ? ORDER BY r.env ASC, r.rid ASC`,
      [this.store, normalized.p],
    )
    return rows.map(row => decodeRemoteGrantRow(row, this.store))
  }

  putRemoteGrant(record: RemoteGrantRecord): void {
    const encoded = encodeRemoteGrantRecord(record, this.store)
    const workspace = oneRow(this.db, 'SELECT p FROM workspace WHERE s = ? AND p = ?', [this.store, encoded.p])
    if (workspace === null) invariant(`workspace row is missing for "${encoded.key.primarySpelling}"; call ensureWorkspace first`)
    const accessIncarnation = oneRow(this.db, 'SELECT m FROM access_grant WHERE incarnation = ?', [encoded.incarnation])
    if (accessIncarnation !== null) invariant(`remote grant incarnation ${encoded.incarnation} is already used by a local grant`)
    const existingRemote = oneRow(
      this.db,
      'SELECT s, p, env, rid FROM remote_grant WHERE incarnation = ?',
      [encoded.incarnation],
    )
    if (existingRemote !== null
      && (existingRemote['s'] !== this.store
        || decodedPath(existingRemote['p'], 'remote grant workspace spelling') !== encoded.key.primarySpelling
        || existingRemote['env'] !== encoded.environmentId
        || existingRemote['rid'] !== encoded.rootId)) {
      invariant(`remote grant incarnation ${encoded.incarnation} is already used by another remote grant`)
    }
    const existing = oneRow(
      this.db,
      'SELECT env FROM remote_grant WHERE s = ? AND p = ? AND env = ? AND rid = ?',
      [this.store, encoded.p, encoded.environmentId, encoded.rootId],
    )
    if (existing === null) {
      runSql(
        this.db,
        'INSERT INTO remote_grant(s, p, env, rid, digest, incarnation, target, actions, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [this.store, encoded.p, encoded.environmentId, encoded.rootId, encoded.digest, encoded.incarnation, encoded.target, encoded.actions, encoded.state],
      )
    } else {
      runSql(
        this.db,
        'UPDATE remote_grant SET digest = ?, incarnation = ?, target = ?, actions = ?, state = ? WHERE s = ? AND p = ? AND env = ? AND rid = ?',
        [encoded.digest, encoded.incarnation, encoded.target, encoded.actions, encoded.state, this.store, encoded.p, encoded.environmentId, encoded.rootId],
      )
    }
  }

  readMigration(op: Id): MigrationRecord | null {
    const opId = inputId(op, 'migration op')
    const row = oneRow(this.db, 'SELECT op, source_digest, source_rev, stage, cursor, evidence_digest FROM migration WHERE op = ?', [opId])
    return row === null ? null : decodeMigrationRow(row)
  }

  putMigration(record: MigrationRecord): void {
    const encoded = encodeMigrationRecord(record)
    const existing = oneRow(this.db, 'SELECT op FROM migration WHERE op = ?', [encoded.op])
    if (existing === null) {
      runSql(
        this.db,
        'INSERT INTO migration(op, source_digest, source_rev, stage, cursor, evidence_digest) VALUES (?, ?, ?, ?, ?, ?)',
        [encoded.op, encoded.sourceDigest, encoded.sourceRev, encoded.stage, encoded.cursor, encoded.evidenceDigest],
      )
    } else {
      runSql(
        this.db,
        'UPDATE migration SET source_digest = ?, source_rev = ?, stage = ?, cursor = ?, evidence_digest = ? WHERE op = ?',
        [encoded.sourceDigest, encoded.sourceRev, encoded.stage, encoded.cursor, encoded.evidenceDigest, encoded.op],
      )
    }
  }

  readExportDecision(op: Id): ExportDecisionRecord | null {
    const opId = inputId(op, 'export decision op')
    const row = oneRow(
      this.db,
      'SELECT op, dest, source_rev, request, selection, payload_digest FROM export_decision WHERE op = ?',
      [opId],
    )
    return row === null ? null : decodeExportDecisionRow(row)
  }

  putExportDecision(record: ExportDecisionRecord): void {
    const encoded = encodeExportDecisionRecord(record)
    const commit = oneRow(this.db, 'SELECT request FROM commits WHERE request = ?', [encoded.request])
    if (commit === null) invariant(`export decision request ${encoded.request} has no commit record`)
    const existing = oneRow(this.db, 'SELECT op FROM export_decision WHERE op = ?', [encoded.op])
    if (existing === null) {
      runSql(
        this.db,
        'INSERT INTO export_decision(op, dest, source_rev, request, selection, payload_digest) VALUES (?, ?, ?, ?, ?, ?)',
        [encoded.op, encoded.dest, encoded.sourceRev, encoded.request, encoded.selection, encoded.payloadDigest],
      )
    } else {
      runSql(
        this.db,
        'UPDATE export_decision SET dest = ?, source_rev = ?, request = ?, selection = ?, payload_digest = ? WHERE op = ?',
        [encoded.dest, encoded.sourceRev, encoded.request, encoded.selection, encoded.payloadDigest, encoded.op],
      )
    }
  }

  setPhase(phase: StorePhase): void {
    if (!isStorePhase(phase)) invariant('store phase is not a valid enum value')
    if (phase === 'quarantine') invariant('quarantine must be entered through AuthorityStore.quarantine()')
    if (phase !== 'live' && phase !== 'retired') invariant(`cannot transition a live Store to ${phase}`)
    if (this.metaState.phase !== 'live') invariant(`cannot change phase from ${this.metaState.phase}; recover() first`)
    if (phase === this.metaState.phase) return
    const changes = runSql(this.db, 'UPDATE meta SET phase = ? WHERE singleton = 1', [phase])
    if (changes !== 1) invariant('meta singleton row is missing')
    this.metaState = { ...this.metaState, phase }
  }

  setBindingEpoch(bindingEpoch: U64): void {
    const epoch = inputU64(bindingEpoch, 'binding epoch')
    if (BigInt(epoch) < BigInt(this.metaState.bindingEpoch)) invariant('binding epoch cannot regress')
    if (epoch === this.metaState.bindingEpoch) return
    const changes = runSql(this.db, 'UPDATE meta SET binding_epoch = ? WHERE singleton = 1', [requireEncoded(encodeU64(epoch))])
    if (changes !== 1) invariant('meta singleton row is missing')
    this.metaState = { ...this.metaState, bindingEpoch: epoch }
  }
}

function receiptFromRecord(record: ReceiptRecord): Receipt {
  return { request: record.request, id: record.id, rev: record.rev, digest: record.digest }
}

function normalizeViewContext(context: RegistryViewContext | undefined): Result<RegistryViewContext | undefined> {
  if (context === undefined) return ok(undefined)
  try {
    const raw = inputRecord(context, 'view context')
    const hostRun = inputId(raw['hostRun'], 'view context hostRun')
    const composition = raw['composition'] === undefined ? undefined : inputHash(raw['composition'], 'view context composition')
    const compositionEpoch = raw['compositionEpoch'] === undefined ? undefined : inputU64(raw['compositionEpoch'], 'view context compositionEpoch')
    const capabilityEpoch = raw['capabilityEpoch'] === undefined ? undefined : inputU64(raw['capabilityEpoch'], 'view context capabilityEpoch')
    const registration = raw['registration'] === undefined ? undefined : inputU64(raw['registration'], 'view context registration')
    const incarnations = raw['incarnations'] === undefined ? undefined : normalizeIdArray(raw['incarnations'], 'view context incarnations')
    const normalized: RegistryViewContext = {
      hostRun,
      ...(composition === undefined ? {} : { composition }),
      ...(compositionEpoch === undefined ? {} : { compositionEpoch }),
      ...(capabilityEpoch === undefined ? {} : { capabilityEpoch }),
      ...(registration === undefined ? {} : { registration }),
      ...(incarnations === undefined ? {} : { incarnations }),
    }
    return ok(normalized)
  } catch (error) {
    if (error instanceof InvariantSignal) return fail('capability-invalid', error.message)
    throw error
  }
}

function buildStamp(meta: StoreMeta, context: RegistryViewContext | undefined, aggregates: readonly RegistryAggregate[]): Stamp {
  const incarnations = context?.incarnations !== undefined
    ? [...context.incarnations]
    : [...new Set(aggregates.map(entry => entry.aggregate.grant.incarnation))].sort()
  return {
    hostRun: context?.hostRun ?? SQLITE_DEFAULT_HOST_RUN,
    composition: context?.composition ?? SQLITE_DEFAULT_COMPOSITION,
    compositionEpoch: context?.compositionEpoch ?? ZERO_U64,
    capabilityEpoch: context?.capabilityEpoch ?? ZERO_U64,
    registration: context?.registration ?? ZERO_U64,
    gen: meta.gen,
    rev: meta.rev,
    incarnations,
  }
}

type ValidatedPlanArgument = {
  plan: Plan
  version: Stamp
  summary: readonly string[]
}

function validatePlanArgument(plan: Plan): Result<ValidatedPlanArgument> {
  try {
    const raw = inputRecord(plan, 'plan')
    const id = inputId(raw['id'], 'plan.id')
    const digest = inputHash(raw['digest'], 'plan.digest')
    const version = normalizeStamp(raw['version'], 'plan.version')
    const summary = normalizeSummaryLines(raw['summary'], 'plan.summary')
    return ok({ plan: { id, digest, version, summary }, version, summary })
  } catch (error) {
    if (error instanceof InvariantSignal) return fail('capability-invalid', error.message)
    throw error
  }
}

type ValidatedExecution = {
  actor: Id
  kind: Change['kind']
  plan: Plan
  planCanonical: string
  planBytes: Uint8Array
  scopeDigest: Hash
  scopeBytes: Uint8Array
  receiptId: Id
  consumption: { nonce: Id; nonceBytes: Uint8Array; capabilityDigest: Hash; capabilityBytes: Uint8Array } | null
  execute: (tx: RegistryTransaction) => Result<PlanEffect>
}

function validateExecution(execution: PlanExecution, argument: ValidatedPlanArgument): Result<ValidatedExecution> {
  try {
    const raw = inputRecord(execution, 'plan execution')
    const actor = inputId(raw['actor'], 'plan execution actor')
    const kindRaw = raw['kind']
    if (!isChangeKind(kindRaw)) return fail('capability-invalid', 'plan execution kind is not a valid change kind')
    const execPlan = inputRecord(raw['plan'], 'plan execution plan')
    const execPlanId = inputId(execPlan['id'], 'plan execution plan id')
    const execPlanDigest = inputHash(execPlan['digest'], 'plan execution plan digest')
    if (execPlanId !== argument.plan.id || execPlanDigest !== argument.plan.digest) {
      return fail('plan-mismatch', 'resolved plan identity does not match the confirmed plan')
    }
    const execVersion = execPlan['version']
    if (sqliteRowToRecord(execVersion) === null || canonicalJson(execVersion) !== canonicalJson(argument.version)) {
      return fail('plan-mismatch', 'resolved plan version does not match the confirmed plan')
    }
    if (!sameStringArray(execPlan['summary'], argument.summary)) {
      return fail('plan-mismatch', 'resolved plan summary does not match the confirmed plan')
    }
    const planCanonicalRaw = raw['planCanonical']
    if (typeof planCanonicalRaw !== 'string') return fail('capability-invalid', 'plan execution planCanonical must be text')
    const planBytes = encodePlanCanonical(planCanonicalRaw)
    if (!planBytes.ok) return fail('capability-invalid', `planCanonical: ${planBytes.error.message}`)
    const scopeDigest = inputHash(raw['scopeDigest'], 'plan execution scopeDigest')
    const scopeBytes = requireEncoded(encodeDigest(scopeDigest))
    const receiptId = inputId(raw['receiptId'], 'plan execution receiptId')
    const consumptionRaw = raw['consumption']
    let consumption: ValidatedExecution['consumption'] = null
    if (consumptionRaw !== null && consumptionRaw !== undefined) {
      const consumptionRecord = inputRecord(consumptionRaw, 'plan execution consumption')
      const nonce = inputId(consumptionRecord['nonce'], 'consumption nonce')
      const capabilityDigest = inputHash(consumptionRecord['capabilityDigest'], 'consumption capabilityDigest')
      consumption = {
        nonce,
        nonceBytes: requireEncoded(encodeIdentifier(nonce)),
        capabilityDigest,
        capabilityBytes: requireEncoded(encodeDigest(capabilityDigest)),
      }
    }
    if (typeof raw['execute'] !== 'function') return fail('capability-invalid', 'plan execution execute callback is missing')
    const execute = execution.execute
    return ok({
      actor,
      kind: kindRaw,
      plan: { id: argument.plan.id, digest: argument.plan.digest, version: argument.version, summary: argument.summary },
      planCanonical: planCanonicalRaw,
      planBytes: planBytes.value,
      scopeDigest,
      scopeBytes,
      receiptId,
      consumption,
      execute,
    })
  } catch (error) {
    if (error instanceof InvariantSignal) return fail('capability-invalid', error.message)
    throw error
  }
}

/**
 * SQLite AuthorityStore bound to one Store and its identity index.
 *
 * One connection owns `registry.sqlite`; writes are serialized by
 * `BEGIN IMMEDIATE` and fenced by the durable lease term and generation.
 * Integrity or durability failures close the connection while preserving the
 * DB/WAL/SHM group.
 */
export class SqliteRegistryStore implements AuthorityStore {
  readonly store: StoreId
  readonly identity: SqliteIdentityIndex
  private db: DatabaseSync | null
  private readonly mediumCurrent: (() => boolean) | undefined
  private readonly registryPath: string
  private readonly resolveProof: (proof: Opaque) => PlanExecution | undefined
  private readonly newId: () => Id
  private readonly nowMonoMs: () => number
  private readonly platform: Platform
  private readonly terms = new WeakMap<Lease, { ownerInstance: Id; leaseNonce: Hash }>()
  private disposed = false
  private quarantinedState = false
  private quarantineReason: string | null = null

  constructor(
    db: DatabaseSync,
    registryPath: string,
    options: OpenSqliteStoreOptions,
    identity: SqliteIdentityIndex,
    platform: Platform,
  ) {
    this.db = db
    this.registryPath = registryPath
    this.store = options.store
    this.identity = identity
    this.mediumCurrent = options.mediumCurrent
    this.resolveProof = options.resolveProof
    this.newId = options.id ?? (() => randomUUID() as Id)
    this.nowMonoMs = options.now ?? (() => performance.now())
    this.platform = platform
  }

  /** True when the Store failed closed and closed its connection. */
  get quarantined(): boolean {
    return this.quarantinedState
  }

  /** Stored quarantine reason, if the Store failed closed. */
  get storedQuarantineReason(): string | null {
    return this.quarantineReason
  }

  private ensureOpen(): Result<DatabaseSync> {
    if (this.quarantinedState) {
      return fail('store-quarantined', this.quarantineReason ?? 'the SQLite registry store is quarantined')
    }
    if (this.disposed) return fail('storage-unavailable', 'the SQLite registry store is disposed')
    const db = this.db
    if (db === null) return fail('storage-unavailable', 'the SQLite registry store is closed')
    return ok(db)
  }

  private requireLeaseHeld(lease: Lease): Result<true> {
    if (lease.store !== this.store) {
      return fail('store-mismatch', `lease belongs to Store ${String(lease.store)}, not ${this.store}`)
    }
    if (this.mediumCurrent) {
      try {
        if (this.mediumCurrent() !== true) return fail('legacy-writer-not-isolated', 'installation medium changed')
      } catch {
        return fail('legacy-writer-not-isolated', 'installation medium unavailable')
      }
    }
    const held = lease.assertHeld()
    if (!held.ok) return held
    return ok(true)
  }

  private leaseTerm(lease: Lease): Result<{ ownerInstance: Id; leaseNonce: Hash }> {
    const owner = lease.ownerInstance
    const nonce = lease.leaseNonce
    if (owner !== undefined || nonce !== undefined) {
      if (!isShortIdentifier(owner)) return fail('lease-invalid', 'lease.ownerInstance must be a non-empty lossless Id')
      if (!isHashText(nonce)) return fail('lease-invalid', 'lease.leaseNonce must be a SHA-256 hash')
      return ok({ ownerInstance: owner, leaseNonce: nonce })
    }
    const known = this.terms.get(lease)
    if (known === undefined) return fail('lease-invalid', 'lease has no established ownerInstance/leaseNonce term')
    return ok(known)
  }

  private establishLeaseTerm(lease: Lease): Result<{ ownerInstance: Id; leaseNonce: Hash }> {
    const owner = lease.ownerInstance
    const nonce = lease.leaseNonce
    if (owner !== undefined || nonce !== undefined) {
      const term = this.leaseTerm(lease)
      if (term.ok) this.terms.set(lease, term.value)
      return term
    }
    const existing = this.terms.get(lease)
    if (existing !== undefined) return ok(existing)
    const ownerInstance = this.newId()
    if (!isShortIdentifier(ownerInstance)) return fail('lease-invalid', 'generated ownerInstance is not a non-empty lossless Id')
    const term = { ownerInstance, leaseNonce: randomBytes(32).toString('hex') as Hash }
    this.terms.set(lease, term)
    return ok(term)
  }

  private checkBudget(b: Budget): Result<true> {
    if (b.signal.aborted) return fail('cancelled', 'the operation was cancelled')
    if (!(this.nowMonoMs() < b.deadlineMonoMs)) return fail('timeout', 'the operation deadline has elapsed')
    return ok(true)
  }

  private checkPrivateGroup(): Result<true> {
    const group = verifyDatabaseGroup(this.registryPath, false)
    if (!group.ok) {
      this.quarantineSync(group.error.message, false)
      return group
    }
    if (group.value === 'missing') {
      this.quarantineSync('registry database file is missing', false)
      return fail('store-missing', `registry database file is missing: ${this.registryPath}`)
    }
    return ok(true)
  }

  private quarantineSync(reason: string, persist: boolean): void {
    if (this.quarantinedState) return
    this.quarantinedState = true
    this.quarantineReason = reason
    const db = this.db
    if (db === null) return
    if (persist) {
      try {
        db.exec('BEGIN IMMEDIATE')
        db.prepare("UPDATE meta SET phase = 'quarantine' WHERE singleton = 1 AND s = ?").run(this.store)
        db.exec('COMMIT')
      } catch (error) {
        void error // a corrupt or busy database cannot record the marker; preserve the group and close
        rollbackQuietly(db)
      }
    }
    this.db = null
    closeDatabasePreservingGroup(db, this.registryPath)
  }

  private corrupt(reason: string): Result<never> {
    this.quarantineSync(reason, false)
    return fail('store-corrupt', reason)
  }

  private runRead<T>(fn: (db: DatabaseSync) => Result<T>): Result<T> {
    const open = this.ensureOpen()
    if (!open.ok) return open
    if (open.value.isTransaction) {
      return fail('store-failed', 'reentrant Store reads inside an open transaction are not supported')
    }
    try {
      return fn(open.value)
    } catch (error) {
      if (error instanceof CorruptionSignal) return this.corrupt(error.message)
      if (error instanceof InvariantSignal) return this.corrupt(error.message)
      if (error instanceof StorageFailureSignal) return fail('store-failed', error.message)
      if (isSqliteCorruption(error)) return this.corrupt(sqliteErrorText(error))
      return fail('store-failed', sqliteErrorText(error))
    }
  }

  private readTermDenial(meta: StoreMeta, lease: Lease): Result<true> {
    if (meta.phase === 'quarantine') return fail('store-quarantined', 'the Store is quarantined')
    if (meta.phase === 'retired') return fail('store-retired', 'the Store is retired')
    if (meta.phase !== 'live') return fail('authority-changed', `the Store is ${meta.phase}; recover() must establish a live term`)
    const term = this.leaseTerm(lease)
    if (!term.ok) return term
    if (meta.ownerInstance !== term.value.ownerInstance || meta.leaseNonce !== term.value.leaseNonce) {
      return fail('authority-changed', 'the lease term does not own this Store generation')
    }
    return ok(true)
  }

  private writeTermDenial(meta: StoreMeta, lease: Lease, gen: U64): Result<true> {
    const base = this.readTermDenial(meta, lease)
    if (!base.ok) return base
    if (meta.gen !== gen) {
      return fail('authority-changed', `request generation ${gen} does not match Store generation ${meta.gen}`)
    }
    return ok(true)
  }

  private findCommitByRequest(db: DatabaseSync, request: Id): CommitRecord | null {
    const row = oneRow(db, 'SELECT rev, gen, request, actor, plan, kind, scope_digest FROM commits WHERE request = ?', [request])
    return row === null ? null : decodeCommitRow(row)
  }

  private findReceiptByRequest(db: DatabaseSync, request: Id): ReceiptRecord | null {
    const row = oneRow(db, 'SELECT id, request, rev, result_digest, summary FROM receipt WHERE request = ?', [request])
    return row === null ? null : decodeReceiptRow(row)
  }

  private verifyRecoveryIntegrity(db: DatabaseSync, meta: StoreMeta): Result<true> {
    try {
      const quickRows = allRows(db, 'PRAGMA quick_check')
      const first = quickRows[0]
      if (quickRows.length !== 1 || first === undefined || first['quick_check'] !== 'ok') {
        return fail('store-corrupt', `quick_check failed: ${quickRows.map(row => String(row['quick_check'])).join('; ')}`)
      }
      const foreignKeys = allRows(db, 'PRAGMA foreign_key_check')
      if (foreignKeys.length > 0) {
        return fail('store-corrupt', `foreign_key_check reported ${foreignKeys.length} violation(s)`)
      }
      const violations = collectInvariants(db, this.store, meta)
      if (violations.length > 0) {
        return fail('store-corrupt', `recovery reconciliation failed: ${violations.join('; ')}`)
      }
      return ok(true)
    } catch (error) {
      return fail('store-corrupt', error instanceof Error ? error.message : sqliteErrorText(error))
    }
  }

  async recover(lease: Lease, b: Budget): Promise<Result<{ gen: U64; rev: U64 }>> {
    const budget = this.checkBudget(b)
    if (!budget.ok) return budget
    const open = this.ensureOpen()
    if (!open.ok) return open
    const held = this.requireLeaseHeld(lease)
    if (!held.ok) return held
    const term = this.establishLeaseTerm(lease)
    if (!term.ok) return term
    const group = this.checkPrivateGroup()
    if (!group.ok) return group
    const db = open.value
    let inTransaction = false
    let committing = false
    try {
      db.exec('BEGIN IMMEDIATE')
      inTransaction = true
      const meta = loadMeta(db, this.store)
      if (meta.phase === 'quarantine') {
        rollbackQuietly(db)
        inTransaction = false
        return fail('store-quarantined', 'the Store is quarantined')
      }
      if (meta.phase === 'retired') {
        rollbackQuietly(db)
        inTransaction = false
        return fail('store-retired', 'the Store is retired')
      }
      if (meta.phase !== 'pending' && meta.phase !== 'live') {
        rollbackQuietly(db)
        inTransaction = false
        return fail('authority-changed', `cannot recover a Store in phase ${meta.phase}`)
      }
      const integrity = this.verifyRecoveryIntegrity(db, meta)
      if (!integrity.ok) {
        rollbackQuietly(db)
        inTransaction = false
        this.quarantineSync(`recovery integrity failure: ${integrity.error.message}`, false)
        return fail('store-corrupt', integrity.error.message)
      }
      // Compare before incrementing. A takeover must never erase a one-term rollback.
      const highWater = this.identity.highWater(this.store)
      if (!highWater.ok) {
        rollbackQuietly(db)
        inTransaction = false
        return highWater
      }
      const oldGen = BigInt(meta.gen)
      if (highWater.value && BigInt(highWater.value.gen) > oldGen) {
        rollbackQuietly(db)
        inTransaction = false
        this.quarantineSync('identity generation ahead of Store before takeover', true)
        return fail('high-water-ahead', 'identity generation ahead of Store before takeover')
      }
      if (oldGen >= SQLITE_I64_MAX) {
        rollbackQuietly(db)
        inTransaction = false
        return fail('store-invariant', 'Store generation cannot advance beyond the SQLite INTEGER range')
      }
      const newGen = (oldGen + 1n).toString() as U64
      const nonceBytes = requireEncoded(encodeDigest(term.value.leaseNonce))
      const changes = runSql(
        db,
        "UPDATE meta SET gen = ?, owner_instance = ?, lease_nonce = ?, phase = 'live' WHERE singleton = 1 AND s = ? AND gen = ? AND phase IN ('pending', 'live')",
        [oldGen + 1n, term.value.ownerInstance, nonceBytes, this.store, oldGen],
      )
      if (changes !== 1) {
        rollbackQuietly(db)
        inTransaction = false
        return fail('authority-changed', 'Store generation CAS did not match exactly one row')
      }
      const updated = loadMeta(db, this.store)
      if (updated.phase !== 'live' || updated.gen !== newGen || updated.ownerInstance !== term.value.ownerInstance || updated.leaseNonce !== term.value.leaseNonce) {
        rollbackQuietly(db)
        inTransaction = false
        return fail('store-invariant', 'recovered Store meta does not match the expected live generation')
      }
      const currentLease = this.requireLeaseHeld(lease)
      if (!currentLease.ok) {
        rollbackQuietly(db)
        inTransaction = false
        return currentLease
      }
      committing = true
      db.exec('COMMIT')
      committing = false
      inTransaction = false
      return ok({ gen: newGen, rev: meta.rev })
    } catch (error) {
      if (committing) {
        this.quarantineSync(`recovery commit outcome unknown: ${sqliteErrorText(error)}`, false)
        return fail('outcome-unknown', `recovery commit outcome is unknown: ${sqliteErrorText(error)}`)
      }
      if (inTransaction) rollbackQuietly(db)
      if (error instanceof CorruptionSignal) {
        this.quarantineSync(`recovery failed: ${error.message}`, false)
        return fail('store-corrupt', error.message)
      }
      if (error instanceof InvariantSignal) return fail('store-invariant', error.message)
      if (error instanceof StorageFailureSignal) return fail('store-failed', error.message)
      if (isSqliteCorruption(error)) {
        this.quarantineSync(`recovery failed: ${sqliteErrorText(error)}`, false)
        return fail('store-corrupt', sqliteErrorText(error))
      }
      return fail('store-failed', sqliteErrorText(error))
    }
  }

  read(key: Key, lease: Lease, context?: RegistryViewContext): Result<View> {
    const held = this.requireLeaseHeld(lease)
    if (!held.ok) return held
    const rawKey = sqliteRowToRecord(key)
    if (rawKey === null) return fail('capability-invalid', 'workspace key must be an object')
    if (!isShortIdentifier(rawKey['store']) || rawKey['store'] !== this.store) {
      return fail('store-mismatch', `workspace key does not belong to Store ${this.store}`)
    }
    let normalized: { key: Key; p: Uint8Array; primarySpelling: string }
    try {
      normalized = normalizeKey(key, this.store)
    } catch (error) {
      return fail('capability-invalid', error instanceof Error ? error.message : sqliteErrorText(error))
    }
    const contextResult = normalizeViewContext(context)
    if (!contextResult.ok) return contextResult
    const viewContext = contextResult.value
    return this.runRead(db => {
      const meta = loadMeta(db, this.store)
      const denied = this.readTermDenial(meta, lease)
      if (!denied.ok) return denied
      const aggregates = queryAggregatesForKey(db, this.store, normalized.p, normalized.primarySpelling)
      const stamp = buildStamp(meta, viewContext, aggregates)
      const classified = classifyRoots({
        key: normalized.key,
        aggregates: aggregates.map(entry => entry.aggregate),
        observations: {},
        primaryRoot: normalized.primarySpelling,
        platform: this.platform,
      })
      return ok(createView(normalized.key, stamp, classified))
    })
  }

  snapshot(lease: Lease): Result<RegistrySnapshot> {
    const held = this.requireLeaseHeld(lease)
    if (!held.ok) return held
    return this.runRead(db => {
      let begun = false
      try {
        db.exec('BEGIN DEFERRED')
        begun = true
        const meta = loadMeta(db, this.store)
        const denied = this.readTermDenial(meta, lease)
        if (!denied.ok) {
          db.exec('ROLLBACK')
          begun = false
          return denied
        }
        const aggregates = queryAllAggregates(db, this.store)
        const hostRuns = allRows(db, `${HOST_RUN_SELECT} ORDER BY run`).map(row => decodeHostRunRow(row, this.store))
        const workspaces = allRows(db, 'SELECT p, legacy_checked FROM workspace WHERE s = ? ORDER BY p', [this.store])
          .map(row => decodeWorkspaceRow(row, this.store))
        const remoteGrants = allRows(db, `${REMOTE_GRANT_SELECT} WHERE r.s = ? ORDER BY r.p ASC, r.env ASC, r.rid ASC`, [this.store])
          .map(row => decodeRemoteGrantRow(row, this.store))
        const migrations = allRows(db, 'SELECT op, source_digest, source_rev, stage, cursor, evidence_digest FROM migration ORDER BY op')
          .map(decodeMigrationRow)
        db.exec('COMMIT')
        begun = false
        return ok({ meta, aggregates, hostRuns, workspaces, remoteGrants, migrations })
      } catch (error) {
        if (begun) rollbackQuietly(db)
        throw error
      }
    })
  }

  /** Check installation continuity under the kernel lease before adopting a new term. */
  installationMigrations(lease: Lease): Result<readonly MigrationRecord[]> {
    const held = this.requireLeaseHeld(lease)
    if (!held.ok) return held
    return this.runRead(db => ok(allRows(db,
      'SELECT op, source_digest, source_rev, stage, cursor, evidence_digest FROM migration ORDER BY op').map(decodeMigrationRow)))
  }

  info(lease: Lease): Result<StoreMeta> {
    const held = this.requireLeaseHeld(lease)
    if (!held.ok) return held
    return this.runRead(db => ok(loadMeta(db, this.store)))
  }

  diagnostics(): Result<SqliteStoreDiagnostics> {
    return this.runRead(db => {
      const state = readConnectionState(db)
      const meta = loadMeta(db, this.store)
      return ok({
        store: this.store,
        applicationId: state.applicationId,
        userVersion: state.userVersion,
        ddlFingerprint: fingerprintSchemaRows(readSchemaRows(db)),
        expectedDdlFingerprint: SQLITE_REGISTRY_DDL_FINGERPRINT,
        pragmas: state.pragmas,
        compat: { semantics: meta.semantics, protocol: meta.protocol, activation: meta.activation },
        expectedCompat: SQLITE_COMPAT_VECTOR_U64,
        quarantined: this.quarantinedState,
        quarantineReason: this.quarantineReason,
      })
    })
  }

  commit(lease: Lease, gen: U64, request: Id, plan: Plan, proof: Opaque): Result<Receipt> {
    const held = this.requireLeaseHeld(lease)
    if (!held.ok) return held
    if (!isShortIdentifier(request)) return fail('capability-invalid', 'request must be a non-empty lossless identifier')
    if (!isSqliteU64(gen)) return fail('authority-changed', 'request generation must be a canonical U64')
    const planCheck = validatePlanArgument(plan)
    if (!planCheck.ok) return planCheck
    const execution = this.resolveProof(proof)
    if (execution === undefined) return fail('capability-invalid', 'plan proof did not resolve to a live execution record')
    const validated = validateExecution(execution, planCheck.value)
    if (!validated.ok) return validated
    const exec = validated.value
    const open = this.ensureOpen()
    if (!open.ok) return open
    const group = this.checkPrivateGroup()
    if (!group.ok) return group
    const db = open.value
    let inTransaction = false
    let committing = false
    try {
      db.exec('BEGIN IMMEDIATE')
      inTransaction = true
      const meta = loadMeta(db, this.store)
      const denied = this.writeTermDenial(meta, lease, gen)
      if (!denied.ok) {
        rollbackQuietly(db)
        inTransaction = false
        return denied
      }
      const existing = this.findCommitByRequest(db, request)
      if (existing !== null) {
        if (existing.actor !== exec.actor || existing.kind !== exec.kind || existing.planCanonical !== exec.planCanonical) {
          rollbackQuietly(db)
          inTransaction = false
          return fail('request-conflict', `request ${request} was already used for a different actor, kind or canonical plan`)
        }
        const receipt = this.findReceiptByRequest(db, request)
        if (receipt === null) {
          rollbackQuietly(db)
          inTransaction = false
          throw new CorruptionSignal(`commit ${request} has no receipt`)
        }
        if (receipt.request !== existing.request || receipt.rev !== existing.rev) {
          rollbackQuietly(db)
          inTransaction = false
          throw new CorruptionSignal(`receipt ${receipt.id} does not match commit ${request}`)
        }
        rollbackQuietly(db)
        inTransaction = false
        return ok(receiptFromRecord(receipt))
      }
      if (exec.consumption !== null
        && oneRow(db, 'SELECT nonce FROM consumption WHERE nonce = ?', [exec.consumption.nonceBytes]) !== null) {
        rollbackQuietly(db)
        inTransaction = false
        return fail('capability-used', `consumption nonce ${exec.consumption.nonce} has already been used`)
      }
      const tx = new RegistryTransactionImpl(db, this.store, meta)
      let effect: Result<PlanEffect>
      try {
        effect = exec.execute(tx)
      } catch (error) {
        asFailure(error)
      }
      if (!effect.ok) {
        rollbackQuietly(db)
        inTransaction = false
        return effect
      }
      const effectRaw = sqliteRowToRecord(effect.value)
      if (effectRaw === null) {
        rollbackQuietly(db)
        inTransaction = false
        return fail('store-invariant', 'plan effect must be a plain object')
      }
      const summaryRaw = effectRaw['summary']
      if (!Array.isArray(summaryRaw)) {
        rollbackQuietly(db)
        inTransaction = false
        return fail('store-invariant', 'plan effect summary must be an array of strings')
      }
      const summaryEncoded = encodeSummary(summaryRaw as readonly string[])
      if (!summaryEncoded.ok) {
        rollbackQuietly(db)
        inTransaction = false
        return fail('store-invariant', `plan effect summary: ${summaryEncoded.error.message}`)
      }
      const oldRev = BigInt(meta.rev)
      if (oldRev >= SQLITE_I64_MAX) {
        rollbackQuietly(db)
        inTransaction = false
        return fail('store-invariant', 'Store revision cannot advance beyond the SQLite INTEGER range')
      }
      const newRev = oldRev + 1n
      const newRevU64 = newRev.toString() as U64
      const planDigestBytes = requireEncoded(encodeDigest(exec.plan.digest))
      runSql(
        db,
        'INSERT INTO commits(rev, gen, request, actor, plan, kind, scope_digest) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [newRev, BigInt(meta.gen), request, exec.actor, exec.planBytes, exec.kind, exec.scopeBytes],
      )
      // The decision references commits(request). Insert it after the parent
      // row, still inside the same IMMEDIATE transaction as nonce and receipt.
      const decision = effect.value.exportDecision
      if (decision !== undefined) {
        if (exec.kind !== 'migrate' || exec.consumption === null || decision.request !== request ||
          decision.sourceRev !== meta.rev || tx.readExportDecision(decision.op) ||
          oneRow(db, "SELECT run FROM host_run WHERE phase <> 'retired' LIMIT 1") ||
          oneRow(db, "SELECT op FROM migration WHERE stage <> 'sealed' LIMIT 1")) {
          invariant('export decision requires a drained Store and a fresh confirmed migration')
        }
        tx.putExportDecision(decision)
      }
      if (exec.consumption !== null) {
        try {
          db.prepare('INSERT INTO consumption(nonce, request, capability_digest) VALUES (?, ?, ?)')
            .run(exec.consumption.nonceBytes, request, exec.consumption.capabilityBytes)
        } catch (error) {
          if (isSqliteConstraint(error)) {
            rollbackQuietly(db)
            inTransaction = false
            return fail('capability-used', `consumption nonce ${exec.consumption.nonce} has already been used`)
          }
          throw error
        }
      }
      runSql(
        db,
        'INSERT INTO receipt(id, request, rev, result_digest, summary) VALUES (?, ?, ?, ?, ?)',
        [exec.receiptId, request, newRev, planDigestBytes, summaryEncoded.value],
      )
      const cas = runSql(
        db,
        "UPDATE meta SET rev = ? WHERE singleton = 1 AND s = ? AND gen = ? AND owner_instance = ? AND lease_nonce = ? AND rev = ? AND phase = 'live'",
        [newRev, this.store, BigInt(meta.gen), meta.ownerInstance, requireEncoded(encodeDigest(meta.leaseNonce)), oldRev],
      )
      if (cas !== 1) {
        rollbackQuietly(db)
        inTransaction = false
        return fail('authority-changed', 'Store revision CAS did not match exactly one row')
      }
      const finalMeta = loadMeta(db, this.store)
      validateInvariants(db, this.store, finalMeta)
      const currentLease = this.requireLeaseHeld(lease)
      if (!currentLease.ok) {
        rollbackQuietly(db)
        inTransaction = false
        return currentLease
      }
      committing = true
      db.exec('COMMIT')
      committing = false
      inTransaction = false
      return ok({ request, id: exec.receiptId, rev: newRevU64, digest: exec.plan.digest })
    } catch (error) {
      if (committing) {
        this.quarantineSync(`commit outcome unknown: ${sqliteErrorText(error)}`, false)
        return fail('outcome-unknown', `commit outcome is unknown: ${sqliteErrorText(error)}`)
      }
      if (inTransaction) rollbackQuietly(db)
      if (error instanceof CorruptionSignal) return this.corrupt(error.message)
      if (error instanceof InvariantSignal) return fail('store-invariant', error.message)
      if (error instanceof StorageFailureSignal) return fail('store-failed', error.message)
      if (isSqliteCorruption(error)) return this.corrupt(sqliteErrorText(error))
      if (isSqliteConstraint(error)) return fail('store-invariant', `constraint violation: ${sqliteErrorText(error)}`)
      return fail('store-failed', sqliteErrorText(error))
    }
  }

  async mutate<T>(lease: Lease, gen: U64, body: (tx: RegistryTransaction) => Result<T>, b: Budget): Promise<Result<T>> {
    const budget = this.checkBudget(b)
    if (!budget.ok) return budget
    const open = this.ensureOpen()
    if (!open.ok) return open
    const held = this.requireLeaseHeld(lease)
    if (!held.ok) return held
    if (!isSqliteU64(gen)) return fail('authority-changed', 'request generation must be a canonical U64')
    const group = this.checkPrivateGroup()
    if (!group.ok) return group
    const db = open.value
    let inTransaction = false
    let committing = false
    try {
      db.exec('BEGIN IMMEDIATE')
      inTransaction = true
      const meta = loadMeta(db, this.store)
      const denied = this.writeTermDenial(meta, lease, gen)
      if (!denied.ok) {
        rollbackQuietly(db)
        inTransaction = false
        return denied
      }
      const tx = new RegistryTransactionImpl(db, this.store, meta)
      let outcome: Result<T>
      try {
        outcome = body(tx)
      } catch (error) {
        if (error instanceof CorruptionSignal || error instanceof InvariantSignal || error instanceof StorageFailureSignal) throw error
        if (isSqliteCorruption(error)) throw new CorruptionSignal(sqliteErrorText(error))
        if (isSqliteConstraint(error)) throw new InvariantSignal(`constraint violation: ${sqliteErrorText(error)}`)
        throw new StorageFailureSignal(`transaction callback failed: ${sqliteErrorText(error)}`)
      }
      if (!outcome.ok) {
        rollbackQuietly(db)
        inTransaction = false
        return outcome
      }
      const updated = loadMeta(db, this.store)
      validateInvariants(db, this.store, updated)
      const currentLease = this.requireLeaseHeld(lease)
      if (!currentLease.ok) {
        rollbackQuietly(db)
        inTransaction = false
        return currentLease
      }
      committing = true
      db.exec('COMMIT')
      committing = false
      inTransaction = false
      return ok(outcome.value)
    } catch (error) {
      if (committing) {
        this.quarantineSync(`mutation commit outcome unknown: ${sqliteErrorText(error)}`, false)
        return fail('outcome-unknown', `mutation commit outcome is unknown: ${sqliteErrorText(error)}`)
      }
      if (inTransaction) rollbackQuietly(db)
      if (error instanceof CorruptionSignal) return this.corrupt(error.message)
      if (error instanceof InvariantSignal) return fail('store-invariant', error.message)
      if (error instanceof StorageFailureSignal) return fail('store-failed', error.message)
      if (isSqliteCorruption(error)) return this.corrupt(sqliteErrorText(error))
      if (isSqliteConstraint(error)) return fail('store-invariant', `constraint violation: ${sqliteErrorText(error)}`)
      return fail('store-failed', sqliteErrorText(error))
    }
  }

  async recordMigration(lease: Lease, gen: U64, record: MigrationRecord, b: Budget): Promise<Result<MigrationRecord>> {
    if (!isShortIdentifier(record.op)) return fail('store-invariant', 'migration record op must be a non-empty lossless identifier')
    return this.mutate(lease, gen, tx => {
      const previous = tx.readMigration(record.op)
      if (previous === null && record.stage === 'pending') {
        if (!this.db || oneRow(this.db, "SELECT op FROM migration WHERE stage IN ('imported', 'sealed') LIMIT 1")) {
          return fail('migration-conflict', 'this Store already has a legacy import')
        }
      } else if (previous !== null) {
        if (previous.sourceDigest !== record.sourceDigest ||
          (previous.evidenceDigest !== null && previous.evidenceDigest !== record.evidenceDigest)) {
          return fail('legacy-conflict', 'migration source or mapping changed during registration')
        }
        if (previous.stage === 'sealed' || previous.stage === 'conflict' ||
          (previous.stage === 'imported' && record.stage === 'pending')) {
          return fail('migration-conflict', 'cannot overwrite a completed migration step')
        }
      }
      tx.putMigration(record)
      const stored = tx.readMigration(record.op)
      if (stored === null) return fail('store-invariant', 'migration record is missing after write')
      return ok(stored)
    }, b)
  }

  receipt(lease: Lease, actor: Id, request: Id): Result<Receipt | null> {
    const record = this.receiptRecord(lease, actor, request)
    if (!record.ok) return record
    if (record.value === null) return ok(null)
    return ok(receiptFromRecord(record.value))
  }

  receiptRecord(lease: Lease, actor: Id, request: Id): Result<ReceiptRecord | null> {
    const held = this.requireLeaseHeld(lease)
    if (!held.ok) return held
    if (!isShortIdentifier(actor)) return fail('capability-invalid', 'actor must be a non-empty lossless identifier')
    if (!isShortIdentifier(request)) return fail('capability-invalid', 'request must be a non-empty lossless identifier')
    return this.runRead(db => {
      const meta = loadMeta(db, this.store)
      const denied = this.readTermDenial(meta, lease)
      if (!denied.ok) return denied
      const commit = this.findCommitByRequest(db, request)
      if (commit === null) {
        const orphan = this.findReceiptByRequest(db, request)
        if (orphan !== null) corrupt(`receipt ${orphan.id} has no commit record`)
        return ok(null)
      }
      if (commit.actor !== actor) {
        return fail('request-conflict', 'receipt belongs to another actor')
      }
      const record = this.findReceiptByRequest(db, request)
      if (record === null) corrupt(`commit ${request} has no receipt`)
      if (record.request !== commit.request || record.rev !== commit.rev) {
        corrupt(`receipt ${record.id} does not match commit ${commit.request}`)
      }
      return ok(record)
    })
  }

  commitRecord(lease: Lease, request: Id): Result<CommitRecord | null> {
    const held = this.requireLeaseHeld(lease)
    if (!held.ok) return held
    if (!isShortIdentifier(request)) return fail('capability-invalid', 'request must be a non-empty lossless identifier')
    return this.runRead(db => {
      const meta = loadMeta(db, this.store)
      const denied = this.readTermDenial(meta, lease)
      if (!denied.ok) return denied
      return ok(this.findCommitByRequest(db, request))
    })
  }

  commitsForGen(lease: Lease, gen?: U64): Result<readonly CommitRecord[]> {
    const held = this.requireLeaseHeld(lease)
    if (!held.ok) return held
    if (gen !== undefined && !isSqliteU64(gen)) return fail('capability-invalid', 'generation must be a canonical U64')
    return this.runRead(db => {
      const meta = loadMeta(db, this.store)
      const denied = this.readTermDenial(meta, lease)
      if (!denied.ok) return denied
      const rows = gen === undefined
        ? allRows(db, 'SELECT rev, gen, request, actor, plan, kind, scope_digest FROM commits ORDER BY rev ASC')
        : allRows(db, 'SELECT rev, gen, request, actor, plan, kind, scope_digest FROM commits WHERE gen = ? ORDER BY rev ASC', [requireEncoded(encodeU64(gen))])
      return ok(rows.map(decodeCommitRow))
    })
  }

  async quarantine(reason: string): Promise<void> {
    this.quarantineSync(reason, true)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const db = this.db
    this.db = null
    if (db !== null) {
      try {
        db.close()
      } catch (error) {
        void error // clean disposal is best effort once the handle is unusable
      }
    }
    await this.identity.dispose()
  }
}

/**
 * Open a Store registry database and its identity index.
 * @param options Store identity, directories, proof resolver and adapters.
 * @returns Open AuthorityStore or a structured denial.
 */
export async function openSqliteStore(options: OpenSqliteStoreOptions): Promise<Result<SqliteRegistryStore>> {
  const platform = resolveAdapterPlatform(options.platform)
  if (platform !== process.platform) {
    return fail('capability-missing', 'cross-platform registry storage unavailable')
  }
  if (!isShortIdentifier(options.store)) return fail('store-incompatible', 'StoreId must be a non-empty lossless identifier')
  const directory = ensurePrivateDirectory(options.directory, platform)
  if (!directory.ok) return directory
  const identityDirectory = ensurePrivateDirectory(options.identityDirectory, platform)
  if (!identityDirectory.ok) return identityDirectory
  const registryPath = join(options.directory, SQLITE_REGISTRY_FILE)
  const identityPath = join(options.identityDirectory, SQLITE_IDENTITY_FILE)
  const registryExists = pathExists(registryPath)
  const identityExists = pathExists(identityPath)
  if (options.attach && !registryExists) return fail('store-missing', 'an attachment requires a registry')
  if (registryExists && !identityExists) {
    return fail('identity-missing', `identity index database is missing for existing Store ${options.store}: ${identityPath}`)
  }
  let requireInitialized = false
  try {
    requireInitialized = registryExists && lstatSync(registryPath).size > 0
  } catch {
    return fail('store-missing', 'cannot determine whether the registry has already been initialized')
  }
  const openedIdentity = await openSqliteIdentityIndex({
    requireInitialized: requireInitialized || !!options.attach || !!options.reservation,
    identityDirectory: options.identityDirectory,
    platform,
    createIfMissing: !identityExists,
  })
  if (!openedIdentity.ok) return openedIdentity
  const identity = openedIdentity.value
  const expected = options.attach ?? options.reservation
  if (expected) {
    const current = identity.bindingForLocator(expected.locator)
    const checked = current.ok && current.value
    if (!checked || checked.profile !== expected.profile || checked.store !== options.store || checked.locator !== expected.locator ||
      checked.anchor !== expected.anchor || checked.epoch !== expected.epoch ||
      (options.attach ? checked.phase !== 'active' : checked.phase !== 'reserved' ||
        !checked.operation || checked.sourceStore !== null || canonicalJson(checked) !== canonicalJson(expected))) {
      await identity.dispose()
      if (!current.ok) return current
      if (checked && checked.store !== options.store) return fail('store-mismatch', 'Profile names another Store')
      if (checked && checked.epoch !== expected.epoch) return fail('binding-stale', 'Profile epoch changed')
      return fail('profile-mismatch', 'the requested Index binding is absent or incompatible')
    }
  }
  if (options.attach) {
    const mark = identity.highWater(options.store)
    if (!mark.ok || !mark.value) {
      await identity.dispose()
      return mark.ok ? fail('identity-missing', 'active Profile requires an existing high-water mark') : mark
    }
  }
  // Protected media preparation may have created a zero-byte placeholder.
  // Check before DDL even when the registry path already exists.
  function allowInitialization(): Result<void> {
    if (options.initializationCurrent && !options.initializationCurrent()) {
      return fail('identity-missing', 'Store initialization proof expired')
    }
    const bindings = identity.bindingsForStore(options.store)
    if (!bindings.ok) return bindings
    const highWater = identity.highWater(options.store)
    if (!highWater.ok) return highWater
    const reserved = !options.attach && options.reservation && bindings.value.length === 1 &&
      canonicalJson(bindings.value[0]) === canonicalJson(options.reservation)
    if (options.attach || (options.reservation ? !reserved : bindings.value.length > 0) || highWater.value !== null) {
      return fail('store-missing', 'identity records reference a missing registry database')
    }
    return ok(undefined)
  }
  if (!registryExists) {
    const allowed = allowInitialization()
    if (!allowed.ok) {
      await identity.dispose()
      return allowed
    }
  }
  try {
    const opened = await openPrivateDatabase({
      path: registryPath,
      applicationId: SQLITE_REGISTRY_APPLICATION_ID,
      userVersion: SQLITE_SCHEMA_VERSION,
      ddl: SQLITE_REGISTRY_DDL,
      expectedRows: SQLITE_REGISTRY_SCHEMA_ROWS,
      expectedFingerprint: SQLITE_REGISTRY_DDL_FINGERPRINT,
      label: 'registry database',
      platform,
      createIfMissing: !registryExists,
      missingCode: 'store-missing',
      missingMessage: `registry database is missing: ${registryPath}`,
      beforeInitialize: allowInitialization,
      initialize: db => {
        try {
          const nonce = encodeDigest(SQLITE_INITIAL_LEASE_NONCE)
          if (!nonce.ok) return fail('store-invariant', nonce.error.message)
          db.prepare(
            'INSERT INTO meta(singleton, s, gen, rev, owner_instance, lease_nonce, binding_epoch, semantics, protocol, activation, phase) VALUES (1, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?)',
          ).run(
            options.store,
            '',
            nonce.value,
            requireEncoded(encodeU64(SQLITE_INITIAL_BINDING_EPOCH)),
            BigInt(SQLITE_SEMANTICS_VERSION),
            BigInt(SQLITE_PROTOCOL_VERSION),
            BigInt(SQLITE_ACTIVATION_VERSION),
            'pending',
          )
          return ok(undefined)
        } catch (error) {
          if (isSqliteCorruption(error)) return fail('store-corrupt', sqliteErrorText(error))
          return fail('store-failed', sqliteErrorText(error))
        }
      },
    })
    if (!opened.ok) {
      await identity.dispose()
      return opened
    }
    let meta: StoreMeta
    try {
      meta = loadMeta(opened.value.db, options.store)
    } catch (error) {
      closeDatabasePreservingGroup(opened.value.db, registryPath)
      await identity.dispose()
      if (error instanceof CorruptionSignal) {
        if (error.message.includes('does not match the opened Store')) return fail('store-mismatch', error.message)
        return fail('store-corrupt', error.message)
      }
      return fail('store-corrupt', error instanceof Error ? error.message : sqliteErrorText(error))
    }
    const compatibility = metaCompatViolations(meta)
    if (compatibility.length > 0) {
      closeDatabasePreservingGroup(opened.value.db, registryPath)
      await identity.dispose()
      return fail('store-incompatible', `Store ${options.store}: ${compatibility.join('; ')}`)
    }
    return ok(new SqliteRegistryStore(opened.value.db, registryPath, options, identity, platform))
  } catch (error) {
    await identity.dispose()
    return fail('store-failed', `opening Store ${options.store} failed: ${error instanceof Error ? error.message : sqliteErrorText(error)}`)
  }
}
