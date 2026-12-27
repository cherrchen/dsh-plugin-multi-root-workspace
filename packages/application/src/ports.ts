/**
 * Semantic ports of the multi-root workspace application layer.
 *
 * This module is universal: it depends only on the shared domain vocabulary
 * and standard JavaScript types. It names every external boundary the use cases
 * consume — Host identity, registry storage, authority leases, confirmations,
 * physical identity, execution admission and integration ports — without
 * binding any concrete transport, database, process or UI.
 */

import { enhancedRemedy, type ModeRemedy } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Access,
  EffectiveAccess,
  Grant,
  Hash,
  Id,
  Key,
  Membership,
  Mode,
  Opaque,
  OriginRef,
  Platform,
  Profile,
  Root,
  RootAggregate,
  RootState,
  SessionMode,
  Store,
  StoreId,
  StorePhase,
  U64,
  WorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'

export type {
  Access,
  EffectiveAccess,
  Grant,
  Hash,
  Id,
  Key,
  Membership,
  Mode,
  Opaque,
  OriginRef,
  Platform,
  Profile,
  Root,
  RootAggregate,
  SessionMode,
  Store,
  StoreId,
  StorePhase,
  U64,
  WorkspaceKey,
}

export type Budget = {
  signal: AbortSignal
  deadlineMonoMs: number
}

export type Owned = {
  dispose(): Promise<void>
}

export type Denial = {
  code: string
  message: string
  contract?: string
  missing?: readonly string[]
  scope?: 'operation' | 'root' | 'tool' | 'session' | 'host'
  remedy?: string
  requiredMode?: 'enhanced'
  correlation?: Id
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: Denial }

export type Task<T> = Promise<Result<T>>

/** Extra optional fields accepted by {@link denial}. */
export type DenialExtra = Omit<Partial<Denial>, 'code' | 'message' | 'requiredMode'> & { modeRemedy?: ModeRemedy }

/** Build a structured denial, dropping absent optional fields. */
export function denial(code: string, message: string, extra: DenialExtra = {}): Denial {
  const requiredMode = extra.missing?.length ? enhancedRemedy(extra.modeRemedy, extra.missing) : undefined
  return {
    code,
    message,
    ...(extra.contract === undefined ? {} : { contract: extra.contract }),
    ...(extra.missing === undefined ? {} : { missing: extra.missing }),
    ...(extra.scope === undefined ? {} : { scope: extra.scope }),
    ...(extra.remedy === undefined ? {} : { remedy: extra.remedy }),
    ...(requiredMode === undefined ? {} : { requiredMode }),
    ...(extra.correlation === undefined ? {} : { correlation: extra.correlation }),
  }
}

/** A successful result. */
export function ok<T>(value: T): Result<T> {
  return { ok: true, value }
}

/** A failed result carrying a structured denial. */
export function fail<T = never>(code: string, message: string, extra: DenialExtra = {}): Result<T> {
  return { ok: false, error: denial(code, message, extra) }
}

export type Origin = OriginRef & {
  key: Key
  agent: Id
  cwd: string
  policy: Hash
}

export type RunVersion = {
  hostRun: Id
  composition: Hash
  compositionEpoch: U64
  capabilityEpoch: U64
}

export type Stamp = RunVersion & {
  registration: U64
  gen: U64
  rev: U64
  incarnations: readonly Id[]
}

export type Relative = {
  member: Id
  components: readonly string[]
}

export type Env =
  | { kind: 'local'; namespace: Hash }
  | { kind: 'ssh'; environment: Id; binding: Hash; deployment: Id }

export type Change =
  | { kind: 'add'; candidate: Opaque; access: Access; origin: OriginRef }
  | { kind: 'remove' | 'revoke'; member: Id; origin: OriginRef }
  | { kind: 'access'; member: Id; access: Access; origin: OriginRef }
  | { kind: 'alias' | 'alias-id' | 'skills' | 'order'; edit: Opaque; origin: OriginRef }
  | { kind: 'rebind' | 'fork' | 'migrate' | 'restore' | 'remote-bind'; selection: Opaque }

export type Plan = {
  id: Id
  digest: Hash
  version: Stamp
  summary: readonly string[]
}

export type Receipt = {
  request: Id
  id: Id
  rev: U64
  digest: Hash
}

export type MemberView = { id: Id; alias: string; access: Access } & (
  | { state: 'available' | 'missing' | 'redirected' | 'invalid'; reason?: string }
  | { state: 'withheld'; reason: string }
)

export type View = {
  key: Key
  version: Stamp
  rows: readonly MemberView[]
}

// Private Host display facts. These paths never confer execution authority.
export type ManagementRow = {
  restoreRequired: boolean
  member: MemberView
  incarnation: Id
  path: string
  aliasId?: string
  storedAlias?: string
  skillsEnabled: boolean
  addedAt: string
}

export type ManagementView = {
  kind: 'management'
  key: Key
  version: Stamp
  rows: readonly ManagementRow[]
}

export type Protection = {
  origin: OriginRef
  key: Key
  restriction: Hash
  version: Stamp | null
  state: 'inactive' | 'pending' | 'effective' | 'fenced' | 'unknown'
  reason?: string
}

export interface HostContext {
  profile(run: Opaque): Result<Profile>
  origin(live: Opaque, sessionId: Id): Result<Origin>
  invocation(dispatch: Opaque, origin: Origin): Result<Invocation>
}

export interface Confirmation {
  propose(change: Change, b: Budget): Task<Plan>
  approve(plan: Id, interaction: Opaque, b: Budget): Task<Opaque>
  submit(plan: Id, token: Opaque, request: Id, b: Budget): Task<Receipt>
}

/** Bound to one authenticated Host connection. Both roles use the same Owner. */
export interface AuthorityFacade extends Confirmation {
  list(origin: Origin, b: Budget): Task<View>
  receipt(origin: Origin, request: Id, b: Budget): Task<Receipt | null>
  matchesPlan(plan: Plan): Result<true>
}

/** Optional Host identity the Authority stamps into a returned View. */
export type RegistryViewContext = {
  hostRun: Id
  composition?: Hash
  compositionEpoch?: U64
  capabilityEpoch?: U64
  registration?: U64
  incarnations?: readonly Id[]
}

export interface RegistryStorage extends Owned {
  recover(lease: Lease, b: Budget): Task<{ gen: U64; rev: U64 }>
  read(key: Key, lease: Lease, context?: RegistryViewContext): Result<View>
  commit(lease: Lease, gen: U64, request: Id, plan: Plan, proof: Opaque): Result<Receipt>
  receipt(lease: Lease, actor: Id, request: Id): Result<Receipt | null>
}

export interface Lease extends Owned {
  store: StoreId
  /** Runtime instance identity of the process that holds this Store lease. */
  readonly ownerInstance?: Id
  /** Unpredictable nonce of the current Owner term, written to Store meta. */
  readonly leaseNonce?: Hash
  assertHeld(): Result<true>
}

export interface AuthorityLease {
  acquire(profile: Profile, b: Budget): Task<Lease>
}

export type Request = Readonly<{ id: Id; kind: string; body: unknown }>

export type Reply = Readonly<{ request: Id; body: unknown }>

/** Attested identity of the peer at the other end of an accepted channel. */
export type ChannelPeer = {
  profile: Profile
  binding: Hash
  health: Hash
  processInstance: Hash
}

export type IncomingRequestHandler = (msg: Request, b: Budget) => Task<Reply>

export interface Channel extends Owned {
  request(msg: Request, b: Budget): Task<Reply>
  closed: Promise<'lost' | 'drained' | 'invalid'>
  /** Server side of an accepted channel: install the request handler once. */
  serve?(handler: IncomingRequestHandler): void
  /** Authenticated peer identity recorded by the transport handshake. */
  readonly peer?: ChannelPeer
  /** Authority generation attested by the handshake (client side learns it here). */
  readonly generation?: U64
}

export interface AuthorityTransport {
  listen(lease: Lease, accept: (peer: Channel) => void, b: Budget): Task<Owned>
  attach(profile: Profile, health: Hash, b: Budget): Task<Channel>
}

/**
 * Provenance of one physical anchor observation. Every field is bound to the
 * platform-specific evidence method that produced it; a weaker or different
 * method is never compared as if it were the same proof.
 */
export type PhysicalAnchor = {
  platform: Platform
  proofKind: string
  format: string
  method: string
  version: string
  canonical: string
  volume: Hash
  object: Hash
  reuse: Hash
}

export type Anchored = Owned & {
  canonical: string
  volume: Hash
  object: Hash
  reuse: Hash
  anchor: PhysicalAnchor
}

export interface PhysicalIdentity {
  pin(candidate: Opaque, b: Budget): Task<Anchored>
  /**
   * Frozen ports-v1 signature: compare the pinned descriptor against the
   * recorded anchor digest (see `physicalAnchorDigest` in use-cases).
   */
  compare(fd: Anchored, recorded: Hash): Result<'same' | 'missing' | 'changed' | 'unprovable'>
  /**
   * Additive S6-2 extension: proof-method-aware comparison against a full
   * recorded `PhysicalAnchor`. Implementations that support full evidence
   * comparison provide it; callers fall back to `compare(fd, digest)`.
   */
  compareAnchor?(fd: Anchored, recorded: PhysicalAnchor): Result<'same' | 'missing' | 'changed' | 'unprovable'>
  beneath(fd: Anchored, relative: Relative): Result<Opaque>
}

export type Invocation = {
  call: Id
  parent?: Id
  origin: OriginRef
  env: Env
  tool: string
  kind: string
  args: Hash
  approval?: Id
  policy: Hash
  limits: Hash
  targets: readonly Relative[]
}

export type Admission = {
  call: Id
  stamps: readonly Stamp[]
  snapshot: Hash
  rights: readonly { target: Relative; access: 'read' | 'write' }[]
  deny: readonly Hash[]
}

/** Private control channel only. Display rows never populate these boundaries. */
export type ExecutionRow = {
  member: Id
  access: Access
  state: RootState
  reason?: string
  incarnation: Id
  grantEpoch: U64
  availabilityEpoch: U64
  canonical: string
  boundary?: string
}

export type ExecutionProjection = {
  kind: 'execution'
  binding: Hash
  admission: Admission
  invocation: Invocation
  origin: Origin
  mode: Mode
  capabilities: Hash
  rows: readonly ExecutionRow[]
}

/** Private Host verification only. No rows, execution frame or local scope. */
export type SshAdmission = {
  admission: Admission
  mode: Mode
  capabilities: Hash
}

export type ResultByOp =
  | Admission
  | View
  | Plan
  | Opaque
  | Receipt
  | null
  | U64
  | 'cancelled'
  | 'barrier-accepted'
  | 'block-recorded'

export interface Enforcement {
  withOperation<T>(inv: Invocation, b: Budget, body: (context: Opaque) => Task<T>): Task<T>
}

export interface EnvironmentPort {
  resolve(origin: Origin, execution: Opaque): Result<Env>
  observe(env: Env, b: Budget): Task<{ digest: Hash; available: boolean }>
}

export interface HostLifecycle {
  inspect(run: Opaque): Result<RunVersion & {
    profile: Profile
    mode: Mode
    runningGeneration: U64
    fs: Opaque
    sandbox: Opaque
    capabilities: Hash
  }>
  requestRestart(intent: Id, b: Budget): Task<'cancelled' | 'exiting'>
  consume(intent: Id, boot: Opaque, b: Budget): Task<{ activation: Id; mode: Mode }>
}

export interface HostIntegration {
  mount(run: Opaque, scope: Opaque, b: Budget): Task<Owned>
  confirm(plan: Plan, b: Budget): Task<Opaque | null>
  project(origin: OriginRef, view: View, protection: readonly Protection[]): Result<void>
}

export interface GitInventory {
  discover(
    primary: Anchored,
    b: Budget,
  ): Task<readonly { id: Id; proof: Hash; kind: 'A' | 'B' }[]>
  recheck(key: Key, id: Id, proof: Hash): Result<'same' | 'stale' | 'missing'>
}

export type Endpoint = {
  origin: OriginRef
  env: Id
  root: Id
  incarnation: Id
  digest: Hash
}

export interface RemoteStream extends Owned {
  pull(offset: U64, limit: number, b: Budget): Task<Uint8Array>
  finish(b: Budget): Task<{ size: U64; sha256: Hash }>
}

export interface SshPort {
  pinHost(selection: Opaque, b: Budget): Task<readonly { type: string; fingerprint: Hash }[]>
  open(endpoint: Endpoint, b: Budget): Task<Owned & { handle: Opaque }>
  read(
    handle: Opaque,
    path: Relative,
    purpose: 'preview' | 'download' | 'copy',
    b: Budget,
  ): Task<RemoteStream>
  list(handle: Opaque, path: Relative, b: Budget): Task<readonly { name: string; dir: boolean }[]>
  publishNew(handle: Opaque, stage: Id, digest: Hash, b: Budget): Task<Hash>
  spawnBound(handle: Opaque, call: Id, policy: Hash, b: Budget): Task<Id>
}

/**
 * Local edit payload keyed by a frozen {@link Change.edit} reference. The
 * authority resolves the opaque reference back to this checked payload; the
 * wire never carries the edit itself.
 */
export type RootEdit =
  | { kind: 'alias'; member: Id; alias: string }
  | { kind: 'alias-id'; member: Id; aliasId: string }
  | { kind: 'skills'; member: Id; skillsEnabled: boolean }
  | { kind: 'order'; member: Id; before: Id | null }

/** Application-local connection table for frozen edit references. */
export interface EditReferencePort {
  bindEdit(edit: RootEdit): Opaque
}

/* -------------------------------------------------------------------------- */
/* S6-2 Authority, storage and platform ports                                 */
/* -------------------------------------------------------------------------- */

/**
 * Device-local table for non-serializable references. An Opaque value is only
 * meaningful to the process that issued it and resolves to one live entry;
 * wire frames carry the opaque key, never the referenced object.
 */
export class LocalReferenceTable<T> {
  private readonly entries = new Map<Opaque, T>()
  private sequence = 0

  /** Bind one local value and return an opaque reference to it. */
  bind(value: T, prefix = 'ref'): Opaque {
    this.sequence += 1
    const reference = `${prefix}-${this.sequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}` as Opaque
    this.entries.set(reference, value)
    return reference
  }

  /** Resolve a reference issued by this table; unknown references yield undefined. */
  resolve(reference: Opaque): T | undefined {
    return this.entries.get(reference)
  }

  /** Revoke a reference; later resolution fails closed. */
  release(reference: Opaque): void {
    this.entries.delete(reference)
  }

  /** Number of live references, for bounded-table diagnostics. */
  get size(): number {
    return this.entries.size
  }
}

/** Durable Store header written by the current Owner term. */
export type StoreMeta = {
  store: StoreId
  gen: U64
  rev: U64
  ownerInstance: Id
  leaseNonce: Hash
  bindingEpoch: U64
  semantics: U64
  protocol: U64
  activation: U64
  phase: StorePhase
}

/** One stored Root with its immutable reference and physical proof provenance. */
export type RegistryRootRecord = {
  root: Root
  proofKind: string
  physical: PhysicalAnchor | null
}

/** One read aggregate: the shared RootAggregate plus its physical anchor evidence. */
export type RegistryAggregate = {
  aggregate: RootAggregate
  proofKind: string
  physical: PhysicalAnchor | null
}

export type CommitRecord = {
  rev: U64
  gen: U64
  request: Id
  actor: Id
  planCanonical: string
  kind: Change['kind']
  scopeDigest: Hash
}

export type ConsumptionRecord = {
  nonce: Id
  request: Id
  capabilityDigest: Hash
}

export type ReceiptRecord = Receipt & {
  resultDigest: Hash
  summary: string
}

export type RemoteAction = 'read' | 'write' | 'exec'

/** Remote authorization stored separately from local three-state grants. */
export type RemoteGrantRecord = {
  key: Key
  environmentId: Id
  rootId: Id
  digest: Hash
  incarnation: Id
  target: string
  actions: readonly RemoteAction[]
  state: 'registered' | 'withheld' | 'revoked'
}

export type HostRunPhase = 'held' | 'admitted' | 'uncertain' | 'draining' | 'retired'

export type AdmissionDomainRoute = { id: Id; class: 'ordered' | 'local' }

/**
 * Risk domain a managed Host claims before publishing permission or
 * protection. Routes identify the trusted adapter entry points that can
 * start conflicting operations; a missing route mapping refuses publication.
 */
export type AdmissionDomain = {
  key: Key
  scope: Hash
  version: U64
  use: 'grant' | 'protect' | 'both'
  routes: readonly AdmissionDomainRoute[]
}

export type HostRunRecord = {
  run: Id
  processInstance: Hash
  install: Hash
  bindingEpoch: U64
  lastGen: U64
  domains: readonly AdmissionDomain[]
  version: U64
  bindingDigest: Hash | null
  phase: HostRunPhase
  retirementProof: Hash | null
}

/** Ratings needed to authenticate one Host connection and stamp its replies. */
export type HostRuntime = {
  run: Id
  processInstance: Hash
  install: Hash
  bindingEpoch: U64
  composition: Hash
  compositionEpoch: U64
  capabilityEpoch: U64
  mode: Mode
  capabilities: Hash
}

export type HostRegistration = {
  /** Retained for wire compatibility. Narrowing requires a prior HostRetirement. */
  sealed?: readonly Seal[]
  runtime: HostRuntime
  binding: Hash
  version: U64
  domains: readonly AdmissionDomain[]
}

export type HostRetirement = {
  /** Omit to retire the entire run. Selected keys close before narrower re-registration. */
  keys?: readonly Key[]
  version: U64
  sealed: readonly Seal[]
  retirement: Hash
}

/** A barrier identifies the change, base revision, scope and roster it closes. */
export type Barrier = {
  change: Id
  epoch: U64
  scope: Hash
  base: U64
  roster: Hash
  binding: Hash
}

/** Locally verifiable closure evidence for one sealed domain path set. */
export type Seal = {
  scope: Hash
  version: U64
  routes: readonly Id[]
  binding: Hash
  entryClosed: Hash
  copiesInvalidated: Hash
  queueDisposition: Hash
}

export type BarrierRequest = Barrier & { keys: readonly Key[] }

export type BlockedRequest = Barrier & { sealed: readonly Seal[] }

export type ResumeRequest = Barrier & {
  revision: U64
  decision: 'committed' | 'aborted'
}

export type MigrationStage = 'pending' | 'imported' | 'sealed' | 'conflict'

export type MigrationRecord = {
  op: Id
  sourceDigest: Hash
  sourceRev: U64 | null
  stage: MigrationStage
  cursor: string | null
  evidenceDigest: Hash | null
}

export type ExportDecisionRecord = {
  op: Id
  dest: StoreId
  sourceRev: U64
  request: Id
  selection: string
  payloadDigest: Hash
}

/**
 * One Owner-side plan execution resolved from an opaque proof. The storage
 * adapter owns the transaction; the Authority callback owns authorization
 * semantics and returns the human-readable receipt summary.
 */
export type PlanEffect = {
  exportDecision?: ExportDecisionRecord
  summary: readonly string[]
}

export type PlanExecution = {
  actor: Id
  kind: Change['kind']
  plan: Plan
  planCanonical: string
  scopeDigest: Hash
  receiptId: Id
  consumption: { nonce: Id; capabilityDigest: Hash } | null
  execute(tx: RegistryTransaction): Result<PlanEffect>
}

/** Resolves an opaque plan proof to the Owner's live execution record. */
export interface PlanProofResolver {
  resolve(proof: Opaque): PlanExecution | undefined
}

/**
 * Authorized view of one open Store transaction. The storage adapter commits
 * only after the Authority decision succeeds and every cross-table invariant
 * holds.
 */
export interface RegistryTransaction {
  readonly meta: StoreMeta
  readAggregates(key: Key): readonly RegistryAggregate[]
  ensureWorkspace(key: Key): void
  setLegacyChecked(key: Key, checked: boolean): void
  putRoot(record: RegistryRootRecord): void
  putMembership(membership: Membership): void
  putGrant(grant: Grant): void
  removeMember(key: Key, memberId: Id): void
  readHostRun(run: Id): HostRunRecord | null
  putHostRun(record: HostRunRecord): void
  readRemoteGrants(key: Key): readonly RemoteGrantRecord[]
  putRemoteGrant(record: RemoteGrantRecord): void
  readMigration(op: Id): MigrationRecord | null
  putMigration(record: MigrationRecord): void
  readExportDecision(op: Id): ExportDecisionRecord | null
  putExportDecision(record: ExportDecisionRecord): void
  setPhase(phase: StorePhase): void
  setBindingEpoch(bindingEpoch: U64): void
}

/** Workspace row including the empty-tombstone marker and legacy-import flag. */
export type RegistryWorkspaceRecord = {
  key: Key
  legacyChecked: boolean
}

export type RegistrySnapshot = {
  migrations: readonly MigrationRecord[]
  meta: StoreMeta
  aggregates: readonly RegistryAggregate[]
  hostRuns: readonly HostRunRecord[]
  workspaces: readonly RegistryWorkspaceRecord[]
  remoteGrants: readonly RemoteGrantRecord[]
}

/** Profile binding held by the separate identity index. */
export type IdentityBinding = {
  profile: Id
  locator: Hash
  anchor: Hash
  store: StoreId
  epoch: U64
  phase: 'reserved' | 'active' | 'rebinding' | 'retired'
  sourceStore: StoreId | null
  operation: Id | null
}

/** Rollback high-water mark: monotonically advancing (gen, rev, receipt digest). */
export type HighWaterMark = {
  store: StoreId
  gen: U64
  rev: U64
  receiptDigest: Hash
}

export interface IdentityIndex extends Owned {
  binding(profile: Id): Result<IdentityBinding | null>
  bindingsForStore(store: StoreId): Result<readonly IdentityBinding[]>
  bind(binding: IdentityBinding): Result<IdentityBinding>
  update(binding: IdentityBinding, expected?: IdentityBinding): Result<IdentityBinding>
  highWater(store: StoreId): Result<HighWaterMark | null>
  advanceHighWater(mark: HighWaterMark): Result<HighWaterMark>
}

/**
 * Extended Store port consumed by the Authority Owner. The frozen
 * RegistryStorage methods remain the semantic commit/receipt surface; the
 * Owner additionally needs snapshot reads, non-revision mutations for
 * host_run/barrier records and the identity index.
 */
export interface AuthorityStore extends RegistryStorage {
  readonly store: StoreId
  readonly identity: IdentityIndex
  info(lease: Lease): Result<StoreMeta>
  snapshot(lease: Lease): Result<RegistrySnapshot>
  /** Run an Owner callback inside one Store transaction without advancing rev. */
  mutate<T>(lease: Lease, gen: U64, body: (tx: RegistryTransaction) => Result<T>, b: Budget): Task<T>
  /** Close and quarantine the Store after integrity or durability failure. */
  quarantine(reason: string): Promise<void>
  /** Read the latest commit record for request idempotency diagnostics. */
  commitRecord(lease: Lease, request: Id): Result<CommitRecord | null>
  /** Read commit records for one generation (or every generation when gen is omitted). */
  commitsForGen(lease: Lease, gen?: U64): Result<readonly CommitRecord[]>
  /** Read receipt metadata including result digest and summary. */
  receiptRecord(lease: Lease, actor: Id, request: Id): Result<ReceiptRecord | null>
  /** Persist one sealed legacy migration row inside an Owner transaction. */
  recordMigration(lease: Lease, gen: U64, record: MigrationRecord, b: Budget): Task<MigrationRecord>
}

/**
 * Unified business entry for Owner and Follower. Both roles implement this
 * interface; the Follower only reaches it through the authenticated transport
 * and never opens the Store database itself.
 */
export interface AuthorityControlFacade extends AuthorityFacade {
  readonly role: 'owner' | 'follower'
  readonly generation: U64
  /** Recompute root classification and publish a fresh view without writing. */
  refresh(origin: Origin, b: Budget): Task<View>
  management(origin: Origin, b: Budget): Task<ManagementView>
  /** Same ordered admission with a private snapshot for local dispatch. */
  admitExecution?(invocation: Invocation, b: Budget): Task<ExecutionProjection>
  /** Only the original supervised Host may request verified SSH admission. */
  admitSsh?(invocation: Invocation, b: Budget): Task<SshAdmission>
  /** Register or tombstone one live-origin binding on this connection. */
  bindOrigin(origin: Origin, b: Budget): Task<U64>
  unbindOrigin(origin: OriginRef, b: Budget): Task<'unbound'>
  /** Ordered admission of one concrete invocation. */
  admit(invocation: Invocation, b: Budget): Task<Admission>
  /** Register the connected Host run and its risk domains. */
  register(registration: HostRegistration, b: Budget): Task<U64>
  /** Retire sealed risk domains with verifiable closure evidence. */
  retire(retirement: HostRetirement, b: Budget): Task<U64>
  barrier(request: BarrierRequest, b: Budget): Task<'barrier-accepted'>
  blocked(request: BlockedRequest, b: Budget): Task<'block-recorded'>
  resume(request: ResumeRequest, b: Budget): Task<U64>
  cancel(original: Id, b: Budget): Task<'cancelled'>
  /** Bind a concrete candidate path to this connection and return its local reference. */
  bindCandidate(path: string, b: Budget): Task<Opaque>
  /** Bind a concrete root edit payload to this connection and return its local reference. */
  bindEdit(edit: RootEdit, b: Budget): Task<Opaque>
  readRemoteGrants?(origin: OriginRef, b: Budget): Task<readonly RemoteGrantRecord[]>
  /** Bind a typed selection (restore/migrate) to this connection and return its local reference. */
  bindSelection(selection: BoundSelection, b: Budget): Task<Opaque>
  /**
   * Bind one Host-private trusted interaction to a proposed plan. This is the
   * binding frame of a trusted user channel; Settings writes, tool approvals
   * and model calls never reach it.
   */
  bindInteraction(planId: Id, b: Budget): Task<Opaque>
  /** Close this connection's work without touching the Store lease. */
  disconnect(): Promise<void>
}

/** Concrete selections resolved from an opaque reference inside a plan. */
export type RemoteSelection = {
  kind: 'remote-bind'
  origin: OriginRef
  expected: Hash | null
  record: RemoteGrantRecord
}

export type BoundSelection =
  | RemoteSelection
  | { kind: 'restore'; members: readonly { member: Id; access: Access }[] }
  | { kind: 'migrate'; op: Id; sourceDigest: Hash }
