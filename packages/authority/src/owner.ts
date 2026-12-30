/**
 * Authority Owner: single-writer election, recovery, plan/confirmation/commit,
 * no-write refresh, host-run registration, closing barriers, admission and
 * takeover restore.
 *
 * The Owner holds the single Store lease, opens the Store only after winning
 * the lease, serializes operations through a per-Store queue and serves both
 * the Owner's own Host facade and authenticated Follower connections through
 * the same internal operations. Every mutating request goes through a planned,
 * confirmed, single-use capability and commits inside one Store transaction
 * that re-reads the latest aggregates and reapplies the domain decisions.
 */

import { randomUUID } from 'node:crypto'
import { physicalAnchorDigest } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { verifyInstalledMigration, migrationAllowsOpen, prepareMigrationSeal, type MigrationSource, verifyHighWater } from './migration.ts'
import {
  classifyRoots,
  isSamePath,
  reservedRootBoundary,
  validateAccessChange,
  validateRevive,
  validateRootGeometry,
  workspaceKeyEquals,
  type ClassifiedRoot,
  type Platform,
  type ProtectedBoundary,
  type RootAnchor,
  type RootObservation,
} from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Access,
  AdmissionDomain,
  Barrier,
  ExecutionProjection,
  AuthorityControlFacade,
  AuthorityLease,
  AuthorityStore,
  AuthorityTransport,
  BarrierRequest,
  BlockedRequest,
  BoundSelection,
  Budget,
  Change,
  Channel,
  Denial,
  Grant,
  Hash,
  HostRegistration,
  HostRetirement,
  IdentityBinding,
  HostRunRecord,
  HostRuntime,
  Id,
  Invocation,
  Key,
  Lease,
  LocalReferenceTable as LocalReferenceTableType,
  Membership,
  Opaque,
  Origin,
  OriginRef,
  Owned,
  PhysicalIdentity,
  Plan,
  PlanExecution,
  Profile,
  Receipt,
  RegistryAggregate,
  RegistryTransaction,
  Reply,
  Request,
  Result,
  ResumeRequest,
  Root,
  RootAggregate,
  RootEdit,
  Seal,
  Stamp,
  StoreMeta,
  Task,
  U64,
  ManagementView,
  View,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { denial, fail, LocalReferenceTable, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  canonicalJson,
  createConfirmationBinding,
  DEFAULT_MAX_ADDITIONAL_ROOTS,
  parseRootLimit,
  sha256Hex,
  validateAccessValue,
  validateConfirmationSubmission,
  sameStamp,
  validateRootEdit,
  validateRootLimitForAdd,
  verifyPlanDigest,
} from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createView } from '@dsh-plugin-multi-root-workspace/application/views'
import {
  buildSshEvidence,
  checkBudget,
  encodeWireReply,
  isAuthorityOp,
  MAX_CONTROL_REMAINING_MS,
  narrowBudget,
  parseManagementView,
  parseReminderRequest, parseReminderView, matchesReminder, type ReminderRequest, type ReminderView,
  parseExecutionProjection,
  parseSshInvocation,
  parseWireRequest,
  sshResult,
  verifySshEvidence,
  WIRE_VERSION,
  type AuthorityOp,
  type WireEnvelope,
  type WireOutcome,
  type WireReply,
  type WireRequest,
  type WireValue,
} from './protocol.ts'
import type { SshContext, SshEvidence } from './snapshot.ts'
import { verifyRemoteGrantRecord } from './remote-grant.ts'
import {
  asId,
  asOpaque,
  buildAuthorityPlan,
  buildExecutionDocument,
  encodeExecutionDocument,
  grantKeyId,
  parseExecutionDocument,
  nextU64,
  normalizeSelection,
  scopeDigestOf,
  ZERO_HASH,
  ZERO_U64,
  type CanonicalPlanPayload,
  type CanonicalRestoreSelection,
  type ExecutionDocument,
  type ExecutionGrantEffect,
  type ParsedExecutionDocument,
} from './plans.ts'
import {
  bindConnectionOrigin,
  consumeInteraction,
  createConnectionState,
  dropPlan,
  registerInteraction,
  rememberReference,
  resolveConnectionReference,
  resolveLiveOrigin,
  resolveSingleLiveOrigin,
  sameOrigin,
  sameOriginRef,
  unbindConnectionOrigin,
  type ConnectionState,
  type PlanRecord,
  type PlannedAnchor,
  type PlannedChange,
} from './references.ts'
import {
  createAuthorityState,
  decorateAggregates,
  noteAvailability,
  recordCommitEffects,
  requiresWriteRestore,
  validateRestoreSelection,
  type AuthorityState,
} from './restore.ts'
import {
  acceptBarrier,
  activeBarriersFor,
  admittedHostRun,
  confirmsUnstartedClose,
  computeRoster,
  createBarrierRegistry,
  evaluateAdmissionFacts,
  type AdmissionFacts,
  incrementVersion,
  markBarrierCommitted,
  matchesClosure,
  matchesRecovery,
  planRegistration,
  planRetirement,
  recordBlocked,
  routeSetEqual,
  resumeBarrier,
  verifyClosingForCommit,
  type BarrierRegistry,
  type ClosureLookup,
  type ClosurePeer,
  type VerifyClosure,
} from './admission.ts'
import { prepareProfileOperation, type ProfileOperation, type PreparedProfile } from './profile-plan.ts'
import { createStoreQueue, QueueClosedError, QueueReentrancyError, type QueueScope, type StoreQueue } from './queue.ts'

/** Default maximum number of additional roots per workspace. */
export const DEFAULT_OWNER_MAX_ADDITIONAL_ROOTS = DEFAULT_MAX_ADDITIONAL_ROOTS

/** Store-wide in-flight and queued request cap. */
export const MAX_STORE_REQUESTS = 256

/**
 * Bound on the in-memory committed plan cache used for "already-committed"
 * checks. Older entries are evicted first; receipts and consumption stay in
 * SQLite, so a repeat submission falls back to capability/receipt lookups.
 */
export const MAX_COMMITTED_PLANS = 4096

/** Options for {@link createAuthorityOwner}. */
export type AuthorityOwnerOptions = {
  /** In-process only. Never transport an observer or a signal over the facade. */
  readonly remoteEpochChanged?: (event: 'changed' | 'lost') => void
  /** Launcher-resolved locator for a persistent Profile. */
  readonly locator?: Hash
  readonly policyCurrent?: () => boolean
  readonly mediumCurrent?: () => boolean
  /** Private Adapter read port for an authenticated registration or recovery. */
  readonly bindClosureLookup?: (peer: ClosurePeer) => ClosureLookup | undefined
  /** Strict attachments only. An inactive local observer can never serve a peer. */
  readonly orderedInstallation?: () => Readonly<{
    profile: Profile
    gen: U64
    install: Hash
    binding: Hash
    phase: 'serving' | 'disposed'
    inactive?: Readonly<{ version: U64; processInstance: Hash; roster: Hash }>
  }> | undefined
  /** Private inheriting supervisor only. The business facade has no exit command. */
  readonly observeManagedExits?: (accept: (command: ManagedExitCommand) => Promise<boolean>) => void
  readonly managedPeer?: (peer: NonNullable<Channel['peer']>) =>
    Readonly<{ pid: number; binding: Hash; processInstance: Hash }> | undefined
  profileOperation?: (selection: Opaque) => ProfileOperation | undefined
  migrationSource?: (op: Id) => MigrationSource | undefined
  profile: Profile
  leaseProvider: AuthorityLease
  openStore: (resolveProof: (proof: Opaque) => PlanExecution | undefined, lease: Lease) => Promise<Result<AuthorityStore>>
  proofs: LocalReferenceTableType<PlanExecution>
  transport: AuthorityTransport
  physical: PhysicalIdentity
  candidates?: LocalReferenceTableType<string>
  edits?: LocalReferenceTableType<RootEdit>
  selections?: LocalReferenceTableType<BoundSelection>
  now?: () => number
  newId?: () => Id
  maxAdditionalRoots?: number
  protectedPaths?: readonly ProtectedBoundary[]
  primaryDirectory?: (spelling: string) => Result<string>
  planTtlMs?: number
  platform?: Platform
  onGeneration?: (generation: U64) => void
}

/** Only the inherited installation manager may call this private port. */
export type ManagedExitCommand = Readonly<{
  phase: 'drain' | 'exited' | 'empty'
  id: Id
  run: Id
  owner: Id
  pid: number
  install: Hash
  instance: Hash
  binding: Hash
  gen: U64
  version: U64
  roster: Hash
}>

/**
 * Private ordered Worktree guard bound to one Owner plan. Snapshot at propose
 * time; the Owner keeps the only copy and never reads it back from the wire,
 * the Plan, the Change, receipts or storage.
 */
export type WorktreeGuard = Readonly<{
  current: () => boolean
  recheck: (budget: Budget) => Promise<Result<true>>
} & (
  | {
    kind: 'add'
    path: string
    /** Optional post-commit callback run once inside the queue, after the high-water mark, only while the guard is still live; it can never roll back the committed root. */
    track?: (addition: WorktreeAddition, rev: Receipt['rev']) => void
  }
  | { kind: 'remove'; member: Id; path: string; addedAt: string; incarnation: ManagementView['rows'][number]['incarnation'] }
)>

/**
 * The committed facts of one guarded Worktree add. Captured at commit time
 * from the executed mutation — never inferred by diffing rows afterwards —
 * and handed out once, to the same live session that submitted the plan.
 * Possession of the addition confers no authority of its own.
 */
export type WorktreeAddition = Readonly<{
  memberId: Id
  path: string
  addedAt: string
  incarnation: Id
  access: Access
}>

export type { ReminderRequest, ReminderView } from './protocol.ts'

// The binding is an opaque per-origin identity. No connection, callback or
// checkout path is received from the requesting Host.
type ReminderHandler = (binding: object, primary: string, view: ManagementView, request: ReminderRequest,
  budget: Budget, held: () => boolean) => Promise<ReminderView | undefined>

/** Running Authority Owner handle. */
export type AuthorityOwner = Owned & {
  bindReminders(handler: ReminderHandler): boolean
  reminders(ref: OriginRef, b: Budget, request: ReminderRequest): Task<ReminderView>
  readonly facade: AuthorityControlFacade
  proposeRestore(selection: Opaque, origin: OriginRef, b: Budget): Task<Plan>
  proposeMigration(selection: Opaque, origin: OriginRef, b: Budget): Task<Plan>
  /** Private self-connection only port; not part of the facade or Follower surface. */
  proposeWorktree(change: Change & { kind: 'add' | 'remove' }, guard: WorktreeGuard, b: Budget): Task<Plan>
  /**
   * Private self-connection only port, mirroring `proposeWorktree`: returns
   * the committed addition attributed to a guarded fresh Worktree add, once,
   * on proof of the exact submitted plan, receipt and still-live origin.
   */
  takeWorktreeAddition(plan: Id, receipt: Receipt, origin: Origin, b: Budget): Result<WorktreeAddition>
  /**
   * Private self-connection only read, mirroring `proposeWorktree`: delivers
   * the queued management view to a synchronous consumer INSIDE the
   * serialized turn, on proof of the live bound origin, a held lease and an
   * unchanged revision — never from the wire, never on Follower.
   */
  worktreeSnapshot(origin: Origin, b: Budget, recheck: (b: Budget) => Task<true>, consume: (view: ManagementView) => void): Task<ManagementView>
  /** Business readiness is independent of transport availability for receipt queries. */
  readonly businessReady: boolean
  readonly connected: boolean
  captureConnection(): () => boolean
  readonly generation: U64
  start(b: Budget): Task<{ gen: U64 }>
}

type CommittedPlan = {
  request: Id
  receipt: Receipt
  worktree?: { origin: Origin; addition: WorktreeAddition }
}

type OwnerRuntime = {
  readonly profile: Profile
  readonly proofs: LocalReferenceTableType<PlanExecution>
  readonly candidates: LocalReferenceTableType<string>
  readonly edits: LocalReferenceTableType<RootEdit>
  readonly selections: LocalReferenceTableType<BoundSelection>
  readonly now: () => number
  readonly newId: () => Id
  readonly planTtlMs: number
  readonly protectedPaths: readonly ProtectedBoundary[]
  readonly physical: PhysicalIdentity
  readonly platform: Platform
  readonly queue: StoreQueue
  readonly committedPlans: Map<Id, CommittedPlan>
  readonly channels: Map<Channel, ConnectionState>
  readonly channelList: Set<Channel>
  readonly connections: Set<ConnectionState>
  barriers: BarrierRegistry
  runtimes: Map<Id, HostRuntime>
  lease: Lease | null
  store: AuthorityStore | null
  listener: Owned | null
  generation: U64
  reconstruction: AuthorityState | null
  selfConnection: ConnectionState
  started: boolean
  startPromise: Promise<Result<{ gen: U64 }>> | null
  disposing: boolean
  disposePromise: Promise<void> | null
  inFlight: number
  configError: Denial | null
  limit: number
}

type BuiltPlan = {
  readonly profileOperation?: PreparedProfile
  readonly plan: Plan
  readonly canonical: CanonicalPlanPayload
  readonly planned: PlannedChange
  readonly target: Opaque
  readonly version: Stamp
  readonly beforeAccess: Access | null
  readonly afterAccess: Access | null
  readonly anchor: Hash | null
  readonly selectionBoundary: Hash | null
  readonly summary: readonly string[]
  readonly consequences: readonly string[]
  readonly observations: ReadonlyMap<Id, RootObservation>
}

type DraftOutcome = {
  readonly profileOperation?: PreparedProfile
  readonly planned: PlannedChange
  readonly target: Opaque
  readonly beforeAccess: Access | null
  readonly afterAccess: Access | null
  readonly anchor: Hash | null
  readonly selectionBoundary: Hash | null
  readonly summary: readonly string[]
  readonly consequences: readonly string[]
  readonly observations: ReadonlyMap<Id, RootObservation>
}

type MutationPlan =
  | import('@dsh-plugin-multi-root-workspace/application/ports').RemoteSelection
  | { kind: 'migrate'; seal: (tx: RegistryTransaction, plan: Id, digest: Hash) => Result<{ summary: readonly string[] }> }
  | {
    readonly kind: 'add'
    readonly reviveMemberId: Id | null
    readonly memberId: Id
    readonly rootId: Id
    readonly incarnation: Id
    readonly grantEpoch: U64
    readonly availabilityEpoch: U64
    readonly access: Access
    readonly candidatePath: string
    readonly anchor: PlannedAnchor
    readonly addedAt: string
  }
  | {
    readonly kind: 'access'
    readonly memberId: Id
    readonly incarnation: Id
    readonly grantEpoch: U64
    readonly availabilityEpoch: U64
    readonly access: Access
  }
  | { readonly kind: 'remove' | 'revoke'; readonly memberId: Id }
  | { readonly kind: 'alias' | 'alias-id' | 'skills' | 'order'; readonly edit: RootEdit }
  | {
    readonly kind: 'restore'
    readonly selection: CanonicalRestoreSelection
    readonly targets: readonly {
      readonly memberId: Id
      readonly access: Access
      readonly incarnation: Id
      readonly grantEpoch: U64
      readonly availabilityEpoch: U64
    }[]
  }

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function collectDisposal(owned: Owned, failures: unknown[]): Promise<void> {
  try { await owned.dispose() } catch (error) { failures.push(error) }
}

function originRefOf(origin: Origin): OriginRef {
  return { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun }
}

function keyOfOrigin(origin: Origin): Key {
  return { store: origin.key.store, primarySpelling: origin.key.primarySpelling }
}

function cloneOriginValue(origin: Origin): Origin {
  return {
    session: origin.session,
    epoch: origin.epoch,
    hostRun: origin.hostRun,
    key: { store: origin.key.store, primarySpelling: origin.key.primarySpelling },
    agent: origin.agent,
    cwd: origin.cwd,
    policy: origin.policy,
  }
}

function accessRank(access: Access): number {
  if (access === 'read-only') return 0
  if (access === 'inherit') return 1
  return 2
}

function isTighteningChange(change: Change, aggregates: readonly RootAggregate[]): boolean {
  if (change.kind === 'remove' || change.kind === 'revoke') return true
  if (change.kind !== 'access') return false
  const aggregate = aggregates.find(candidate => candidate.membership.memberId === change.member)
  if (aggregate === undefined) return false
  return accessRank(change.access) < accessRank(aggregate.grant.access)
}

function aggregateAnchorHash(aggregate: RootAggregate): Hash {
  return sha256Hex(canonicalJson({
    canonical: aggregate.grant.canonical,
    incarnation: aggregate.grant.incarnation,
    access: aggregate.grant.access,
  }))
}

function verifiedRootAnchor(anchor: PlannedAnchor): RootAnchor {
  return {
    kind: 'verified',
    canonical: anchor.canonical,
    volume: anchor.volume,
    object: anchor.object,
    reuse: anchor.reuse,
  }
}

function plannedAnchorOf(anchored: {
  canonical: string
  volume: Hash
  object: Hash
  reuse: Hash
  anchor: PlannedAnchor['anchor']
}): PlannedAnchor {
  return {
    canonical: anchored.canonical,
    volume: anchored.volume,
    object: anchored.object,
    reuse: anchored.reuse,
    anchor: anchored.anchor,
  }
}

function observationRecord(observations: ReadonlyMap<Id, RootObservation>): Record<string, RootObservation> {
  const record: Record<string, RootObservation> = {}
  for (const [member, observation] of observations) record[member] = observation
  return record
}

function toParsedDocument(document: ExecutionDocument): ParsedExecutionDocument {
  return {
    v: 1,
    planId: document.plan.id,
    planDigest: document.plan.digest,
    key: { store: document.payload.key.store, primarySpelling: document.payload.key.primarySpelling },
    operation: document.payload.operation,
    target: document.payload.target,
    ...(document.selection === undefined ? {} : { selection: document.selection }),
    effects: document.effects,
  }
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function defaultPlatform(): Platform {
  if (process.platform === 'darwin') return 'darwin'
  if (process.platform === 'win32') return 'win32'
  return 'linux'
}

function clonePlanValue(plan: Plan): Plan {
  return {
    id: plan.id,
    digest: plan.digest,
    version: {
      hostRun: plan.version.hostRun,
      composition: plan.version.composition,
      compositionEpoch: plan.version.compositionEpoch,
      capabilityEpoch: plan.version.capabilityEpoch,
      registration: plan.version.registration,
      gen: plan.version.gen,
      rev: plan.version.rev,
      incarnations: [...plan.version.incarnations],
    },
    summary: [...plan.summary],
  }
}

function membershipWithoutAlias(membership: Membership, keepAliasId = true): Membership {
  return {
    key: membership.key,
    memberId: membership.memberId,
    rootRef: membership.rootRef,
    spelling: membership.spelling,
    ...(keepAliasId && membership.aliasId !== undefined ? { aliasId: membership.aliasId } : {}),
    addedAt: membership.addedAt,
    position: membership.position,
    skillsEnabled: membership.skillsEnabled,
  }
}

/** Copy the guard fields and callbacks once, before the plan enters the queue. */
function snapshotWorktreeGuard(guard: WorktreeGuard): Result<WorktreeGuard> {
  if (typeof guard !== 'object' || guard === null
    || typeof guard.current !== 'function' || typeof guard.recheck !== 'function') {
    return fail('invalid-ref', 'a Worktree guard requires current and recheck callbacks')
  }
  const { current, recheck } = guard
  if (guard.kind === 'add') {
    const { path, track } = guard
    if (typeof path !== 'string' || path.length === 0) {
      return fail('invalid-ref', 'a Worktree add guard requires a non-empty path')
    }
    if (track !== undefined && typeof track !== 'function') {
      return fail('invalid-ref', 'a Worktree add guard track must be a function')
    }
    return ok({
      kind: 'add', path, current, recheck,
      ...(track === undefined ? {} : { track }),
    })
  }
  if (guard.kind === 'remove') {
    if (typeof guard.member !== 'string' || typeof guard.path !== 'string'
      || typeof guard.addedAt !== 'string' || typeof guard.incarnation !== 'string') {
      return fail('invalid-ref', 'a Worktree remove guard requires member, path, addedAt and incarnation')
    }
    return ok({
      kind: 'remove', member: guard.member, path: guard.path,
      addedAt: guard.addedAt, incarnation: guard.incarnation, current, recheck,
    })
  }
  return fail('invalid-ref', 'a Worktree guard must target an add or remove change')
}

/** Synchronous currency check; fails closed on drift or a throwing callback. */
function worktreeGuardHold(guard: WorktreeGuard): Result<true> {
  try {
    return guard.current() === true
      ? ok(true)
      : fail('plan-mismatch', 'the Worktree guard is no longer current')
  } catch {
    return fail('plan-mismatch', 'the Worktree guard currency check threw')
  }
}

/** Ordered guard recheck around the only awaited boundary; fails closed. */
async function recheckWorktreeGuard(guard: WorktreeGuard, b: Budget): Promise<Result<true>> {
  const before = worktreeGuardHold(guard)
  if (!before.ok) return before
  let rechecked: Result<true>
  try {
    rechecked = await guard.recheck(b)
    if (rechecked?.ok !== true || rechecked.value !== true) {
      return fail('plan-mismatch', 'the Worktree guard recheck refused the plan')
    }
  } catch {
    return fail('plan-mismatch', 'the Worktree guard recheck threw')
  }
  return worktreeGuardHold(guard)
}

/** Compare the rebuilt plan targets against the private guard snapshot. */
function checkWorktreeTargets(
  planned: PlannedChange,
  aggregates: readonly RootAggregate[],
  guard: WorktreeGuard,
): Result<true> {
  if (guard.kind === 'add') {
    if (planned.kind !== 'add' || planned.candidatePath !== guard.path
      || planned.anchor.canonical !== guard.path || planned.revive !== null) {
      return fail('plan-mismatch', 'the Worktree guard no longer matches the planned add')
    }
    return ok(true)
  }
  if (planned.kind !== 'remove' || planned.member !== guard.member) {
    return fail('plan-mismatch', 'the Worktree guard no longer matches the planned remove')
  }
  const aggregate = aggregates.find(candidate => candidate.membership.memberId === guard.member)
  if (aggregate === undefined || aggregate.grant.canonical !== guard.path
    || aggregate.grant.incarnation !== guard.incarnation
    || aggregate.membership.addedAt !== guard.addedAt) {
    return fail('plan-mismatch', 'the Worktree cleanup target drifted from the guard snapshot')
  }
  return ok(true)
}

/**
 * Create the Authority Owner for one Profile and Store.
 * @param options profile, lease provider, store opener, proof table, transport, physical identity and tuning.
 * @returns the Owner handle exposing the bound facade, generation, start and dispose.
 */
export function createAuthorityOwner(options: AuthorityOwnerOptions): AuthorityOwner {
  const now = options.now ?? (() => Date.now())
  const newId = options.newId ?? (() => randomUUID() as Id)
  const planTtlMs = options.planTtlMs ?? 60_000
  const protectedPaths = options.protectedPaths ?? []
  const platform = options.platform ?? defaultPlatform()
  const parsedLimit = parseRootLimit(options.maxAdditionalRoots)
  let configError: Denial | null = null
  if (!parsedLimit.ok) configError = parsedLimit.error
  if (!Number.isInteger(planTtlMs) || planTtlMs <= 0) {
    configError = denial('config-invalid', 'planTtlMs must be a positive integer')
  }
  const profile: Profile = {
    id: options.profile.id,
    store: options.profile.store,
    bindingEpoch: options.profile.bindingEpoch,
    anchor: options.profile.anchor,
    run: options.profile.run,
  }
  const candidates = options.candidates ?? new LocalReferenceTable<string>()
  const edits = options.edits ?? new LocalReferenceTable<RootEdit>()
  const selections = options.selections ?? new LocalReferenceTable<BoundSelection>()
  const selfConnection = createConnectionState({
    id: asId('owner-self:' + profile.id + ':' + profile.run),
    role: 'owner',
    profile,
    hostRun: profile.run,
  })
  // Private guard snapshots keyed by the original plan record; never on the
  // wire, in the Plan, in receipts or in storage.
  const worktreeGuards = new WeakMap<PlanRecord, WorktreeGuard>()
  const o: OwnerRuntime = {
    profile,
    proofs: options.proofs,
    candidates,
    edits,
    selections,
    now,
    newId,
    planTtlMs,
    protectedPaths,
    physical: options.physical,
    platform,
    queue: createStoreQueue(),
    committedPlans: new Map<Id, CommittedPlan>(),
    channels: new Map<Channel, ConnectionState>(),
    channelList: new Set<Channel>(),
    connections: new Set<ConnectionState>(),
    barriers: createBarrierRegistry(),
    runtimes: new Map<Id, HostRuntime>(),
    lease: null,
    store: null,
    listener: null,
    generation: ZERO_U64,
    reconstruction: null,
    selfConnection,
    started: false,
    startPromise: null,
    disposing: false,
    disposePromise: null,
    inFlight: 0,
    configError,
    limit: parsedLimit.ok ? parsedLimit.value : DEFAULT_MAX_ADDITIONAL_ROOTS,
  }

  function ready(): Result<true> {
    if (o.disposing) return fail('authority-unavailable', 'the Authority Owner is shutting down')
    if (!o.started || o.store === null || o.lease === null || o.reconstruction === null) {
      return fail('authority-unavailable', 'the Authority Owner is not started')
    }
    const binding = activeBinding(o.store)
    return binding.ok ? ok(true) : binding
  }

  function activeBinding(store: AuthorityStore): Result<IdentityBinding> {
    if (options.mediumCurrent && !options.mediumCurrent()) return fail('legacy-writer-not-isolated', 'installation medium changed')
    const bound = store.identity.binding(o.profile.id)
    if (!bound.ok) return bound
    const binding = bound.value
    if (!binding || binding.profile !== o.profile.id || (options.locator !== undefined && binding.locator !== options.locator) ||
      binding.phase !== 'active' || binding.epoch !== o.profile.bindingEpoch ||
      binding.store !== o.profile.store || binding.anchor !== o.profile.anchor) {
      return fail('binding-stale', 'the Profile no longer owns this active Index binding')
    }
    return ok(binding)
  }

  const notifyRemote = (event: 'changed' | 'lost') => {
    try { options.remoteEpochChanged?.(event) } catch { /* observers cannot alter a receipt */ }
  }

  // A receipt proves a Store commit, not persistence of its independent
  // rollback anchor. Preserve receipt queries but fence this Owner until
  // takeover verifies the whole chain and catches up the Identity Index.
  let unanchored = false
  const pendingAnchor = (request?: Id) => fail<never>('outcome-unknown',
    'the committed Store requires high-water recovery before use', request ? { correlation: request } : {})

  // A live scope change fences new work, never the receipt and retirement channel.
  let rosterCurrent = true
  const policyCurrent = () => rosterCurrent && (!options.policyCurrent || options.policyCurrent())
  // Barrier ownership uses an Owner-generated identity, not the wire label.
  type LiveRegistration = {
    connection: ConnectionState
    record: HostRunRecord
    channel: Id
    peer: ClosurePeer
    lookup: ClosureLookup | undefined
  }
  const registrations = new Map<Id, LiveRegistration>()
  type DrainingExit = {
    authority: ManagedExitCommand
    row: HostRunRecord
    channel: Id
    transport: NonNullable<ClosurePeer['transport']>
    lost: ReturnType<typeof Promise.withResolvers<boolean>>
    consumed: boolean
  }
  const draining = new Map<Id, DrainingExit>()
  // A verified resume settles the old change. It cannot reopen a sealed
  // version. Preserve that risk even if its authenticated connection is lost.
  type PendingRenewal = {
    run: Id
    channel: Id
    domain: AdmissionDomain
    seal: Seal
    barrier: Barrier
    decision: ResumeRequest['decision']
    revision: U64
    request: Id | null
    unresumed?: Receipt
  }
  const committedClosures = new WeakMap<Barrier, { actor: Id; receipt: Receipt }>()
  const pending = new Set<PendingRenewal>()
  const pendingFor = (keys: readonly Key[]) => [...pending].filter(entry =>
    keys.some(key => workspaceKeyEquals(key, entry.domain.key)))
  const unresolvedLocal = (hostRuns: readonly HostRunRecord[], key: Key) =>
    hostRuns.some(row => row.phase === 'uncertain' && row.domains.some(domain =>
      workspaceKeyEquals(domain.key, key) && domain.routes.some(route => route.class === 'local')))
  const renewalRequired = () => fail<never>('closing-required', 'a sealed local domain still requires fresh registration')
  const authenticatedPeers = new WeakMap<ConnectionState, NonNullable<ClosurePeer['transport']>>()
  const bindClosureLookup = options.bindClosureLookup
  function bindRegistration(connection: ConnectionState, record: HostRunRecord): LiveRegistration {
    const channel = randomUUID() as Id
    const peer = Object.freeze({
      channel, transport: authenticatedPeers.get(connection) ?? null,
      profile: connection.profile.id, store: connection.profile.store, gen: o.generation,
      run: record.run, bindingEpoch: record.bindingEpoch, binding: record.bindingDigest!,
      processInstance: record.processInstance, install: record.install,
    })
    let lookup: ClosureLookup | undefined
    // A failed reader can never prove closure. Keep the durable risk row.
    if (connection.role === 'owner' || peer.transport) {
      try { lookup = bindClosureLookup?.(peer) } catch { lookup = undefined }
    }
    return { connection, record, channel, peer, lookup }
  }
  const stampVersion = (run: HostRunRecord, key: Key) =>
    run.domains.find(domain => workspaceKeyEquals(domain.key, key))?.version ?? run.version
  const registered = (connection: ConnectionState) =>
    !connection.closed && !draining.has(connection.hostRun) && registrations.get(connection.hostRun)?.connection === connection
  const registrationLost = () => fail<never>('registration-changed', 'the registration belongs to another connection')

  const verifyClosure: VerifyClosure = (run, domain, seal, claim) => {
    const live = registrations.get(run.run)
    if (!live?.lookup || !registered(live.connection) || run.phase === 'retired' || run.phase === 'uncertain' ||
      run.lastGen !== o.generation || run.bindingEpoch !== o.profile.bindingEpoch || live.record.version !== run.version) return false
    const { peer } = live
    if (peer.gen !== run.lastGen || peer.binding !== run.bindingDigest || peer.bindingEpoch !== run.bindingEpoch ||
      peer.install !== run.install || peer.processInstance !== run.processInstance || peer.store !== domain.key.store) return false
    return matchesClosure(peer, live.lookup, domain, seal, claim) &&
      registrations.get(run.run) === live && registered(live.connection)
  }

  // Loss withdraws the runtime immediately. Persist uncertainty without
  // clearing any domain or overwriting a later registration or retirement.
  async function markLost(run: Id, version: U64): Promise<Result<true>> {
    const { store, lease, generation } = o
    if (!store || !lease) return fail('authority-unavailable', 'the Authority Owner is not started')
    const result = await store.mutate<true>(lease, generation, tx => {
      if (tx.meta.gen !== generation || tx.meta.bindingEpoch !== o.profile.bindingEpoch ||
        tx.meta.store !== o.profile.store || tx.meta.phase !== 'live') return registrationLost()
      const row = tx.readHostRun(run)
      if (!row || row.version !== version || row.lastGen !== generation ||
        row.phase === 'retired' || row.phase === 'uncertain') return ok(true)
      const next = incrementVersion(row.version)
      if (!next.ok) return next
      tx.putHostRun({ ...row, version: next.value, phase: 'uncertain' })
      return ok(true)
    }, { signal: AbortSignal.timeout(5000), deadlineMonoMs: performance.now() + 5000 }).catch(() =>
      fail<never>('authority-unavailable', 'failed to record a lost registration'))
    if (!result.ok) {
      rosterCurrent = false
      notifyRemote('lost')
    }
    return result
  }

  // Losing the original channel can never act as a resume. Move only
  // closures actually verified in the committed transaction into the
  // still-closed inventory. All other barriers retain their reservations.
  function preserveCommittedClosures(prior: LiveRegistration) {
    const { store, lease } = o
    if (!store || !lease || unanchored || !prior.peer.transport || !prior.connection.closed ||
      !ready().ok || !lease.assertHeld().ok) return
    const candidates = o.barriers.states.filter(state => state.channelId === prior.channel &&
      state.status === 'committed' && state.keys.length === 1 && state.seals.length === 1 &&
      committedClosures.has(state.barrier))
    if (!candidates.length) return
    const snapshot = fetchSnapshot()
    if (!snapshot.ok) return
    const runs = snapshot.value.hostRuns
    const run = runs.find(row => row.run === prior.record.run)
    const version = incrementVersion(prior.record.version)
    if (!run || !version.ok || run.version !== version.value || run.phase !== 'uncertain' ||
      run.bindingDigest !== prior.peer.binding || run.lastGen !== o.generation ||
      run.processInstance !== prior.peer.processInstance || run.install !== prior.peer.install ||
      run.bindingEpoch !== prior.peer.bindingEpoch || run.retirementProof !== null) return
    for (const state of candidates) {
      const { barrier, committedRequest, committedRev } = state
      if (committedRequest === null || committedRev === null) continue
      const { actor, receipt } = committedClosures.get(barrier)!
      const key = state.keys[0]!
      const seal = state.seals[0]!
      const domain = run.domains.find(item => workspaceKeyEquals(item.key, key))
      const revision = nextU64(barrier.base)
      if (!domain || !domain.routes.some(route => route.class === 'local') ||
        seal.scope !== domain.scope || seal.version !== domain.version || seal.binding !== run.bindingDigest ||
        barrier.binding !== run.bindingDigest || barrier.epoch !== o.generation ||
        computeRoster(runs, state.keys) !== barrier.roster || !revision.ok || revision.value !== committedRev ||
        receipt.rev !== committedRev || receipt.request !== committedRequest || receipt.digest !== barrier.scope) continue
      const commit = store.commitRecord(lease, committedRequest)
      if (!commit.ok || !commit.value || commit.value.actor !== actor || commit.value.gen !== o.generation ||
        commit.value.request !== committedRequest || commit.value.rev !== committedRev) continue
      const document = parseExecutionDocument(commit.value.planCanonical)
      if (!document.ok || document.value.planId !== barrier.change || document.value.planDigest !== barrier.scope ||
        !workspaceKeyEquals(document.value.key, key)) continue
      const durable = store.receipt(lease, actor, committedRequest)
      if (!durable.ok || !durable.value || canonicalJson(durable.value) !== canonicalJson(receipt)) continue
      const index = o.barriers.states.indexOf(state)
      if (index < 0) continue
      pending.add({ run: run.run, channel: prior.channel, domain, seal, barrier, decision: 'committed',
        revision: committedRev, request: committedRequest, unresumed: receipt })
      o.barriers.states.splice(index, 1)
    }
  }

  function withdrawRegistration(connection: ConnectionState) {
    const run = connection.hostRun
    const prior = registrations.get(run)
    if (prior?.connection !== connection) return
    registrations.delete(run)
    o.runtimes.delete(run)
    const keys = prior.record.domains.map(domain => domain.key)
    const exit = draining.get(run)
    void runQueued({ hostRun: run, keys }, async () => {
      const result = await markLost(run, prior.record.version)
      if (result.ok && !exit) {
        try { preserveCommittedClosures(prior) } catch { /* Keep the barrier reserved. */ }
      }
      return result
    }).then(result => {
      if (!result.ok) {
        rosterCurrent = false
        notifyRemote('lost')
      }
      if (exit?.channel === prior.channel) exit.lost.resolve(result.ok)
    })
  }
  const policyChanged = () => fail<never>('authority-unavailable', 'the installed protection policy changed')

  function fetchSnapshot(sealing = false): Result<{ remoteGrants: readonly import('@dsh-plugin-multi-root-workspace/application/ports').RemoteGrantRecord[]; meta: StoreMeta; aggregates: readonly RegistryAggregate[]; hostRuns: readonly HostRunRecord[] }> {
    if (!policyCurrent()) return policyChanged()
    if (unanchored) return pendingAnchor()
    const store = o.store
    const lease = o.lease
    if (store === null || lease === null || o.reconstruction === null) {
      return fail('authority-unavailable', 'the Authority Owner is not started')
    }
    const snapshot = store.snapshot(lease)
    if (!snapshot.ok) return snapshot
    // The Index can change independently while the Store snapshot is read.
    const binding = activeBinding(store)
    if (!binding.ok) return binding
    const migrationCheck = verifyInstalledMigration(binding.value.operation, snapshot.value.migrations)
    if (!migrationCheck.ok) return migrationCheck
    if (!sealing) {
      for (const migration of snapshot.value.migrations) {
        const allowed = migrationAllowsOpen(migration)
        if (!allowed.ok) return allowed
      }
    }
    const meta = snapshot.value.meta
    if (meta.store !== o.profile.store) return fail('store-mismatch', 'the opened Store does not match this Profile')
    if (meta.gen !== o.generation) return fail('authority-changed', 'the Store generation changed')
    if (meta.bindingEpoch !== o.profile.bindingEpoch) return fail('binding-stale', 'the Store binding epoch does not match this Profile')
    if (meta.phase !== 'live') return fail('store-unavailable', 'the Store is not live')
    return ok({ meta, remoteGrants: snapshot.value.remoteGrants, aggregates: snapshot.value.aggregates, hostRuns: snapshot.value.hostRuns })
  }

  function currentRevision(): U64 {
    if (o.store === null || o.lease === null) return ZERO_U64
    const info = o.store.info(o.lease)
    return info.ok ? info.value.rev : ZERO_U64
  }

  async function observeAggregates(
    aggregates: readonly RegistryAggregate[],
    b: Budget,
  ): Promise<Result<Map<Id, RootObservation>>> {
    const observations = new Map<Id, RootObservation>()
    for (const aggregate of aggregates) {
      const { membership, grant } = aggregate.aggregate
      const spelling = membership.spelling
      const recorded = aggregate.physical
      const fallbackCanonical = recorded?.canonical ?? grant.canonical ?? spelling
      const candidate = o.candidates.bind(spelling, 'observe')
      try {
        const pinned = await o.physical.pin(candidate, b)
        if (!pinned.ok) {
          const code = pinned.error.code
          if (code === 'cancelled' || code === 'timeout' || code === 'lease-lost' || code === 'authority-changed'
            || code === 'store-corrupt' || code === 'store-quarantined' || code === 'store-unavailable') {
            return fail(code, pinned.error.message)
          }
          if (code === 'root-missing' || code === 'missing') {
            observations.set(membership.memberId, { canonical: fallbackCanonical, status: 'missing', identity: 'missing' })
            continue
          }
          if (code === 'not-a-directory') {
            observations.set(membership.memberId, { canonical: fallbackCanonical, status: 'present', identity: 'same', isDirectory: false })
            continue
          }
          observations.set(membership.memberId, { canonical: fallbackCanonical, status: 'unprovable', identity: 'unprovable' })
          continue
        }
        const anchored = pinned.value
        try {
          if (recorded === null) {
            observations.set(membership.memberId, { canonical: anchored.canonical, status: 'present', identity: 'pending', isDirectory: true })
            continue
          }
          const compared = o.physical.compareAnchor !== undefined
            ? o.physical.compareAnchor(anchored, recorded)
            : o.physical.compare(anchored, physicalAnchorDigest(recorded))
          const samePath = anchored.canonical === recorded.canonical
          if (!compared.ok) {
            observations.set(membership.memberId, { canonical: anchored.canonical, status: 'unprovable', identity: 'unprovable' })
            continue
          }
          if (compared.value === 'missing') {
            observations.set(membership.memberId, { canonical: anchored.canonical, status: 'missing', identity: 'missing' })
          } else if (compared.value === 'unprovable') {
            observations.set(membership.memberId, { canonical: anchored.canonical, status: 'unprovable', identity: 'unprovable' })
          } else if (compared.value === 'same' && samePath) {
            observations.set(membership.memberId, { canonical: anchored.canonical, status: 'present', identity: 'same', isDirectory: true })
          } else {
            observations.set(membership.memberId, { canonical: anchored.canonical, status: 'changed', identity: 'changed', isDirectory: true })
          }
        } finally {
          try {
            await anchored.dispose()
          } catch {
            observations.set(membership.memberId, { canonical: fallbackCanonical, status: 'unprovable', identity: 'unprovable' })
          }
        }
      } finally {
        o.candidates.release(candidate)
      }
    }
    return ok(observations)
  }

  // Identity is lexical. Geometry is re-resolved at each decision, including
  // the synchronous commit, without changing the WorkspaceKey.
  function primaryDirectory(key: Key): Result<string> {
    return options.primaryDirectory ? options.primaryDirectory(key.primarySpelling) : ok(key.primarySpelling)
  }

  function classifyFor(
    aggregates: readonly RegistryAggregate[],
    key: Key,
    observations: ReadonlyMap<Id, RootObservation>,
    primaryRoot: string,
  ): readonly ClassifiedRoot[] {
    const domainAggregates = aggregates
      .filter(aggregate => workspaceKeyEquals(aggregate.aggregate.membership.key, key))
      .map(aggregate => aggregate.aggregate)
    return classifyRoots({
      key,
      observations: observationRecord(observations),
      primaryRoot,
      protectedPaths: o.protectedPaths,
      platform: o.platform,
      aggregates: domainAggregates,
    })
  }

  function validateAddAgainstState(
    primaryRoot: string,
    canonical: string,
    aggregates: readonly RootAggregate[],
    classified: readonly ClassifiedRoot[],
  ): Result<{ revive: RootAggregate | null }> {
    const sorted = [...classified].sort((left, right) => left.position - right.position)
    let reviveRow: ClassifiedRoot | undefined
    for (const row of sorted) {
      if (row.state === 'available') continue
      const recorded = row.recordedPath
      const rowCanonical = row.canonical
      const matches = (recorded !== undefined && isSamePath(recorded, canonical, o.platform))
        || (rowCanonical !== undefined && isSamePath(rowCanonical, canonical, o.platform))
      if (matches) {
        reviveRow = row
        break
      }
    }
    const reviveAggregate = reviveRow === undefined
      ? null
      : (aggregates.find(aggregate => aggregate.membership.memberId === reviveRow!.id) ?? null)
    if (reviveRow !== undefined) {
      const revived = validateRevive(reviveRow, canonical, o.platform)
      if (!revived.ok) return fail('revive-target-changed', revived.error.message)
    }
    const existingBoundaries: string[] = []
    for (const row of sorted) {
      if (reviveRow !== undefined && row.id === reviveRow.id) continue
      const boundary = reservedRootBoundary(row)
      if (boundary !== undefined) existingBoundaries.push(boundary)
    }
    const geometry = validateRootGeometry({
      candidate: { canonical, exists: true, isDirectory: true },
      primaryRoot,
      existingBoundaries,
      protectedPaths: o.protectedPaths,
      platform: o.platform,
    })
    if (!geometry.ok) return fail(geometry.error.code, geometry.error.message)
    const limit = validateRootLimitForAdd({ count: aggregates.length, limit: o.limit, revive: reviveRow !== undefined })
    if (!limit.ok) return fail(limit.error.code, limit.error.message)
    return ok({ revive: reviveAggregate })
  }

  function validateEditAgainstState(edit: RootEdit, aggregates: readonly RootAggregate[]): Result<RootEdit> {
    const takenAliasIds: string[] = []
    for (const aggregate of aggregates) {
      if (aggregate.membership.memberId === edit.member) continue
      if (aggregate.membership.aliasId !== undefined) takenAliasIds.push(aggregate.membership.aliasId)
    }
    return validateRootEdit(edit, { takenAliasIds })
  }

  async function buildPlanFromChange(input: {
    connection: ConnectionState
    origin: Origin
    change: Change
    planId: Id
    budget: Budget
    nowMs: number
    expected?: { gen: U64; rev: U64 }
    guard?: WorktreeGuard
  }): Promise<Result<BuiltPlan>> {
    const { connection, change, origin, planId, budget } = input
    const within = checkBudget(budget)
    if (!within.ok) return within
    const snapshot = fetchSnapshot(change.kind === 'migrate')
    if (!snapshot.ok) return snapshot
    const { meta, hostRuns } = snapshot.value
    if (input.expected !== undefined) {
      if (input.expected.gen !== o.generation || meta.gen !== input.expected.gen) {
        return fail('authority-changed', 'the Authority generation changed after the plan was proposed')
      }
      if (meta.rev !== input.expected.rev) {
        return fail('plan-mismatch', 'the Store revision changed after the plan was proposed')
      }
    }
    const key = keyOfOrigin(origin)
    if (key.store !== o.profile.store) return fail('store-mismatch', 'the origin key belongs to another Store')
    if (origin.hostRun !== connection.hostRun) return fail('session-stale', 'the origin belongs to another Host run')
    const hostRun = hostRuns.find(run => run.run === origin.hostRun)
    const runtime = registered(connection) ? o.runtimes.get(origin.hostRun) : undefined
    if (hostRun === undefined || runtime === undefined || hostRun.version === ZERO_U64
      || hostRun.lastGen !== o.generation || hostRun.bindingEpoch !== o.profile.bindingEpoch
      || (hostRun.phase !== 'held' && hostRun.phase !== 'admitted')) {
      return fail('registration-required', 'the host run must be registered in the current Authority generation before proposing')
    }
    const reconstruction = o.reconstruction
    if (reconstruction === null) return fail('authority-unavailable', 'the Authority Owner is not started')
    const decorated = decorateAggregates(snapshot.value.aggregates, reconstruction)
    const keyAggregatesDecorated = decorated
      .filter(aggregate => workspaceKeyEquals(aggregate.aggregate.membership.key, key))
      .sort((left, right) => left.aggregate.membership.position - right.aggregate.membership.position)
    const aggregates = keyAggregatesDecorated.map(aggregate => aggregate.aggregate)
    const observationsResult = await observeAggregates(keyAggregatesDecorated, budget)
    if (!observationsResult.ok) return observationsResult
    const observations = observationsResult.value
    const primary = primaryDirectory(key)
    if (!primary.ok) return primary
    const classified = classifyFor(keyAggregatesDecorated, key, observations, primary.value)
    const incarnations = aggregates.map(aggregate => aggregate.grant.incarnation)
    const version: Stamp = {
      hostRun: origin.hostRun,
      composition: runtime.composition,
      compositionEpoch: runtime.compositionEpoch,
      capabilityEpoch: runtime.capabilityEpoch,
      registration: storeWide(change) ? hostRun.version : stampVersion(hostRun, key),
      gen: meta.gen,
      rev: meta.rev,
      incarnations,
    }
    const draft = await resolvePlanDraft({
      connection,
      origin,
      change,
      key,
      aggregates,
      classified,
      observations,
      budget,
    })
    if (!draft.ok) return draft
    if (input.guard !== undefined) {
      const guarded = checkWorktreeTargets(draft.value.planned, aggregates, input.guard)
      if (!guarded.ok) return guarded
    }
    const target = draft.value.target
    const plan = buildAuthorityPlan({
      planId,
      operation: change.kind,
      target,
      profile: connection.profile,
      actor: origin.agent,
      origin: originRefOf(origin),
      key,
      beforeAccess: draft.value.beforeAccess,
      afterAccess: draft.value.afterAccess,
      anchor: draft.value.anchor,
      version,
      selectionBoundary: draft.value.selectionBoundary,
      consequences: draft.value.consequences,
      summary: draft.value.summary,
    })
    if (!plan.ok) return plan
    const built: BuiltPlan = {
      ...(draft.value.profileOperation && { profileOperation: draft.value.profileOperation }),
      plan: plan.value.plan,
      canonical: plan.value.canonical,
      planned: draft.value.planned,
      target,
      version,
      beforeAccess: draft.value.beforeAccess,
      afterAccess: draft.value.afterAccess,
      anchor: draft.value.anchor,
      selectionBoundary: draft.value.selectionBoundary,
      summary: draft.value.summary,
      consequences: draft.value.consequences,
      observations,
    }
    const check = checkBudget(budget)
    if (!check.ok) return check
    return ok(built)
  }

  async function resolvePlanDraft(input: {
    connection: ConnectionState
    origin: Origin
    change: Change
    key: Key
    aggregates: readonly RootAggregate[]
    classified: readonly ClassifiedRoot[]
    observations: ReadonlyMap<Id, RootObservation>
    budget: Budget
  }): Promise<Result<DraftOutcome>> {
    const { connection, change, key, aggregates, classified, observations, budget } = input
    switch (change.kind) {
      case 'add': {
        const candidatePath = resolveConnectionReference(connection, 'candidate', o.candidates, change.candidate)
        if (!candidatePath.ok) return candidatePath
        const access = validateAccessValue(change.access)
        if (!access.ok) return access
        const pinned = await o.physical.pin(change.candidate, budget)
        if (!pinned.ok) return mapCandidatePinFailure(pinned.error)
        const anchored = pinned.value
        const draft = (): Result<DraftOutcome> => {
          const anchor = plannedAnchorOf(anchored)
          const primary = primaryDirectory(key)
          if (!primary.ok) return primary
          const checked = validateAddAgainstState(primary.value, anchor.canonical, aggregates, classified)
          if (!checked.ok) return checked
          const revive = checked.value.revive
          const beforeAccess = revive?.grant.access ?? null
          const anchorHash = sha256Hex(canonicalJson({ candidate: anchor.anchor, canonical: anchor.canonical }))
          const summary = ['add', anchor.canonical, key.primarySpelling, beforeAccess ?? 'none', access.value]
          const consequences = [
            revive === null
              ? 'grants ' + access.value + ' access to ' + anchor.canonical
              : 'revives ' + revive.membership.memberId + ' with ' + access.value + ' access for ' + anchor.canonical,
          ]
          return ok({
            planned: {
              kind: 'add',
              candidatePath: candidatePath.value,
              access: access.value,
              anchor,
              revive: revive === null ? null : revive.membership.memberId,
            },
            target: change.candidate,
            beforeAccess,
            afterAccess: access.value,
            anchor: anchorHash,
            selectionBoundary: null,
            summary,
            consequences,
            observations,
          })
        }
        const failures: unknown[] = []
        let result: Result<DraftOutcome>
        try {
          result = draft()
        } finally {
          await collectDisposal(anchored, failures)
        }
        return result.ok && failures.length
          ? fail('identity-unverified', 'the candidate anchor could not be released')
          : result
      }
      case 'remove':
      case 'revoke': {
        const aggregate = aggregates.find(candidate => candidate.membership.memberId === change.member)
        if (aggregate === undefined) return fail('unknown-member', 'no registered root matches id "' + change.member + '"')
        const summary = [change.kind, change.member, key.primarySpelling, aggregate.grant.access, 'none']
        const consequences = ['removes member ' + change.member + ' and its grant from ' + key.primarySpelling]
        return ok({
          planned: { kind: change.kind, member: change.member },
          target: change.member as string as Opaque,
          beforeAccess: aggregate.grant.access,
          afterAccess: null,
          anchor: aggregateAnchorHash(aggregate),
          selectionBoundary: null,
          summary,
          consequences,
          observations,
        })
      }
      case 'access': {
        const aggregate = aggregates.find(candidate => candidate.membership.memberId === change.member)
        if (aggregate === undefined) return fail('unknown-member', 'no registered root matches id "' + change.member + '"')
        const access = validateAccessValue(change.access)
        if (!access.ok) return access
        if (aggregate.grant.access === access.value) {
          return fail('no-change', 'the member already has ' + access.value + ' access')
        }
        const row = classified.find(candidate => candidate.id === change.member)
        if (row === undefined) return fail('unknown-member', 'no classified root matches id "' + change.member + '"')
        const validated = validateAccessChange(row, access.value)
        if (!validated.ok) return fail(validated.error.code, validated.error.message, { missing: [change.member] })
        const summary = ['access', change.member, key.primarySpelling, aggregate.grant.access, access.value]
        const consequences = ['changes access for ' + change.member + ' from ' + aggregate.grant.access + ' to ' + access.value]
        return ok({
          planned: { kind: 'access', member: change.member, access: access.value },
          target: change.member as string as Opaque,
          beforeAccess: aggregate.grant.access,
          afterAccess: access.value,
          anchor: aggregateAnchorHash(aggregate),
          selectionBoundary: null,
          summary,
          consequences,
          observations,
        })
      }
      case 'alias':
      case 'alias-id':
      case 'skills':
      case 'order': {
        const rawEdit = resolveConnectionReference(connection, 'edit', o.edits, change.edit)
        if (!rawEdit.ok) return rawEdit
        if (rawEdit.value.kind !== change.kind) {
          return fail('invalid-ref', 'the edit payload does not match the change kind')
        }
        const validated = validateEditAgainstState(rawEdit.value, aggregates)
        if (!validated.ok) return validated
        const edit = validated.value
        const aggregate = aggregates.find(candidate => candidate.membership.memberId === edit.member)
        if (aggregate === undefined) return fail('unknown-member', 'no registered root matches id "' + edit.member + '"')
        if (edit.kind === 'order' && edit.before !== null
          && !aggregates.some(candidate => candidate.membership.memberId === edit.before)) {
          return fail('not-found', 'the order anchor is not a registered member')
        }
        const summary = [edit.kind, edit.member, key.primarySpelling, aggregate.grant.access, aggregate.grant.access]
        const consequences = ['updates ' + edit.kind + ' metadata for ' + edit.member + ' in ' + key.primarySpelling]
        return ok({
          planned: { kind: edit.kind, edit },
          target: change.edit,
          beforeAccess: aggregate.grant.access,
          afterAccess: aggregate.grant.access,
          anchor: aggregateAnchorHash(aggregate),
          selectionBoundary: null,
          summary,
          consequences,
          observations,
        })
      }
      case 'restore': {
        const rawSelection = resolveConnectionReference(connection, 'selection', o.selections, change.selection)
        if (!rawSelection.ok) return rawSelection
        const normalized = normalizeSelection(rawSelection.value)
        if (!normalized.ok) return normalized
        if (normalized.value.kind !== 'restore') {
          return fail('invalid-ref', 'restore requires a restore selection')
        }
        const reconstruction = o.reconstruction
        if (reconstruction === null) return fail('authority-unavailable', 'the Authority Owner is not started')
        const selection = normalized.value.canonical
        const validated = validateRestoreSelection({
          state: reconstruction,
          key,
          selection,
          aggregates,
          classified,
        })
        if (!validated.ok) return validated
        const boundary = normalized.value.boundary
        const memberList = selection.members.map(item => item.member).join(',')
        const summary = ['restore', key.primarySpelling, 'selected=' + memberList, 'none', 'none']
        const consequences = ['restores write eligibility for ' + String(selection.members.length) + ' selected grant(s)']
        return ok({
          planned: { kind: 'restore', selection, boundary },
          target: change.selection,
          beforeAccess: null,
          afterAccess: null,
          anchor: boundary,
          selectionBoundary: boundary,
          summary,
          consequences,
          observations,
        })
      }
      case 'migrate': {
        const selected = resolveConnectionReference(connection, 'selection', o.selections, change.selection)
        if (!selected.ok) return selected
        if (selected.value.kind !== 'migrate') return fail('invalid-ref', 'migration requires a migration selection')
        const { op, sourceDigest } = selected.value
        const source = options.migrationSource?.(op)
        if (!source || !o.store || !o.lease) return fail('migration-absent', 'controlled migration source unavailable')
        const prepared = prepareMigrationSeal({ ...source, op, store: o.store, lease: o.lease, budget }, sourceDigest)
        if (!prepared.ok) return prepared
        const { boundary } = prepared.value
        return ok({
          planned: { kind: 'migrate', op, sourceDigest, boundary },
          target: change.selection, beforeAccess: null, afterAccess: null, anchor: boundary,
          selectionBoundary: boundary, observations, summary: ['migrate', op, sourceDigest],
          consequences: ['seal the verified legacy import for this Store'],
        })
      }
      case 'fork':
      case 'rebind': {
        const operation = connection === o.selfConnection && options.profileOperation?.(change.selection)
        if (!operation || (operation.kind === 'fork' ? 'fork' : 'rebind') !== change.kind || !o.store || !o.lease) {
          return fail('invalid-ref', 'a local controlled Profile selection is required')
        }
        const prepared = prepareProfileOperation(operation, o.profile, o.store, o.lease, o.proofs, budget)
        if (!prepared.ok) return prepared
        const { boundary, summary } = prepared.value
        return ok({
          planned: { kind: change.kind, op: operation.op, boundary }, profileOperation: prepared.value,
          target: change.selection, beforeAccess: null, afterAccess: null, anchor: boundary,
          selectionBoundary: boundary, observations, summary,
          consequences: [operation.kind === 'fork' ? 'copy selected access into a new Store' : 'retire the previous Profile epoch'],
        })
      }
      case 'remote-bind': {
        const selected = resolveConnectionReference(connection, 'selection', o.selections, change.selection)
        if (!selected.ok) return selected
        const planned = selected.value
        if (planned.kind !== 'remote-bind' || !sameOriginRef(planned.origin, input.origin)
          || !workspaceKeyEquals(planned.record.key, key)) return fail('invalid-ref', 'remote binding belongs to another origin')
        const boundary = sha256Hex(canonicalJson(planned))
        const { environmentId, rootId, state, actions } = planned.record
        return ok({
          planned, target: change.selection, beforeAccess: null, afterAccess: null,
          anchor: boundary, selectionBoundary: boundary, observations,
          summary: ['remote-bind', key.primarySpelling, environmentId, rootId, state, ...actions],
          consequences: ['replace the selected remote binding for this workspace'],
        })
      }
    }
  }

  function mapCandidatePinFailure(error: Denial): Result<never> {
    switch (error.code) {
      case 'root-missing':
      case 'missing':
        return fail('missing', 'the candidate directory does not exist: ' + error.message)
      case 'not-a-directory':
        return fail('not-a-directory', error.message)
      case 'identity-unverified':
        return fail('identity-unverified', error.message)
      case 'capability-missing':
        return fail('capability-unsupported', error.message)
      default:
        return fail(error.code, error.message)
    }
  }

  function isLosslessString(value: string): boolean {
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

  function cloneRuntime(runtime: HostRuntime): HostRuntime {
    return {
      run: runtime.run,
      processInstance: runtime.processInstance,
      install: runtime.install,
      bindingEpoch: runtime.bindingEpoch,
      composition: runtime.composition,
      compositionEpoch: runtime.compositionEpoch,
      capabilityEpoch: runtime.capabilityEpoch,
      mode: runtime.mode,
      capabilities: runtime.capabilities,
    }
  }

  function liveBoundOrigin(connection: ConnectionState, origin: Origin): Result<Origin> {
    const bound = resolveLiveOrigin(connection, originRefOf(origin))
    if (!bound.ok) return bound
    if (!sameOrigin(bound.value, origin)) return fail('session-stale', 'the origin no longer matches the live binding')
    if (origin.hostRun !== connection.hostRun) return fail('session-stale', 'the origin belongs to another Host run')
    if (origin.key.store !== o.profile.store) return fail('store-mismatch', 'the origin key belongs to another Store')
    return ok(bound.value)
  }

  // Origin lifecycle events do not wait for the Store queue. Recheck the exact
  // binding after asynchronous work, before publishing a view, plan or grant.
  function recheckBinding(connection: ConnectionState, origin: Origin, b: Budget, record?: PlanRecord): Result<true> {
    if (!policyCurrent()) return policyChanged()
    const live = recheckOrigin(connection, origin, b, record)
    return live.ok && unanchored ? pendingAnchor() : live
  }

  function recheckOrigin(connection: ConnectionState, origin: Origin, b: Budget, record?: PlanRecord): Result<true> {
    if (options.mediumCurrent && !options.mediumCurrent()) return fail('legacy-writer-not-isolated', 'installation medium changed')
    const current = resolveLiveOrigin(connection, originRefOf(origin))
    if (connection.closed || !current.ok || current.value !== origin) {
      return fail('session-stale', 'the origin changed during Authority validation')
    }
    const within = checkBudget(b)
    if (!within.ok) return within
    if (record !== undefined) {
      if (connection.plans.get(record.plan.id) !== record) return fail('plan-not-found', 'the plan was withdrawn')
      if (o.now() >= record.expiresAtMs) {
        dropPlan(connection, record.plan.id)
        return fail('plan-expired', 'the plan expired during validation')
      }
    }
    return ready()
  }

  async function runQueued<T>(keys: QueueScope, body: () => Promise<Result<T>>): Promise<Result<T>> {
    if (o.queue.pending() + o.queue.active() >= MAX_STORE_REQUESTS) {
      return fail('queue-overflow', 'the Store request budget is exhausted')
    }
    try {
      return await o.queue.run<Result<T>>(keys, async () => {
        const live = ready()
        return live.ok ? body() : live
      })
    } catch (error) {
      if (error instanceof QueueClosedError) return fail('authority-unavailable', 'the Authority Owner is shutting down')
      if (error instanceof QueueReentrancyError) return fail('internal-error', 're-entrant Store queue use was refused')
      return fail('authority-unavailable', 'the Store queue failed: ' + messageOf(error))
    }
  }

  function doBindOrigin(connection: ConnectionState, origin: Origin, b: Budget): Result<U64> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    const previous = connection.origins.get(origin?.session)
    const bound = bindConnectionOrigin(connection, origin)
    if (bound.ok && previous !== undefined && !sameOrigin(previous.origin, origin)) {
      for (const record of connection.plans.values()) {
        if (sameOriginRef(record.origin, previous.origin)) dropPlan(connection, record.plan.id)
      }
    }
    return bound
  }

  function doUnbindOrigin(connection: ConnectionState, ref: OriginRef, b: Budget): Result<'unbound'> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    const result = unbindConnectionOrigin(connection, ref)
    if (!result.ok) return result
    for (const record of [...connection.plans.values()]) {
      if (sameOriginRef(record.origin, ref)) dropPlan(connection, record.plan.id)
    }
    return result
  }

  function doBindCandidate(connection: ConnectionState, path: string, b: Budget): Result<Opaque> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    if (typeof path !== 'string' || path.length === 0 || path.length > 4096 || !isLosslessString(path)) {
      return fail('invalid-ref', 'a candidate path must be a non-empty lossless path')
    }
    const ref = o.candidates.bind(path, 'candidate')
    rememberReference(connection, 'candidate', ref)
    return ok(ref)
  }

  function doBindEdit(connection: ConnectionState, edit: RootEdit, b: Budget): Result<Opaque> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    const validated = validateRootEdit(edit)
    if (!validated.ok) return validated
    const ref = o.edits.bind(validated.value, 'edit')
    rememberReference(connection, 'edit', ref)
    return ok(ref)
  }

  function doBindSelection(connection: ConnectionState, selection: BoundSelection, b: Budget): Result<Opaque> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    const normalized = normalizeSelection(selection)
    if (!normalized.ok) return normalized
    const bound: BoundSelection = normalized.value.kind === 'restore'
      ? { kind: 'restore', members: normalized.value.canonical.members.map(item => ({ member: item.member, access: item.access })) }
      : normalized.value
    const ref = o.selections.bind(bound, 'selection')
    rememberReference(connection, 'selection', ref)
    return ok(ref)
  }

  function doBindInteraction(connection: ConnectionState, planId: Id, b: Budget): Result<Opaque> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    if (typeof planId !== 'string' || planId.length === 0) return fail('invalid-ref', 'bindInteraction requires a plan id')
    const record = connection.plans.get(planId)
    if (record === undefined) {
      if (o.committedPlans.has(planId)) return fail('already-committed', 'the plan was already committed')
      return fail('plan-not-found', 'the plan is not known on this connection')
    }
    const nowMs = o.now()
    if (nowMs >= record.expiresAtMs) {
      dropPlan(connection, planId)
      return fail('plan-expired', 'the plan has expired')
    }
    if (record.binding !== null || record.token !== null) {
      return fail('capability-used', 'the plan has already been approved')
    }
    const interaction = asOpaque('interaction:' + planId + ':' + o.newId())
    registerInteraction(connection, interaction, planId, record.plan.digest, record.expiresAtMs, nowMs)
    record.interaction = interaction
    return ok(interaction)
  }

  async function readRemoteGrants(connection: ConnectionState, ref: OriginRef, b: Budget): Promise<Result<readonly import('@dsh-plugin-multi-root-workspace/application/ports').RemoteGrantRecord[]>> {
    const live = resolveLiveOrigin(connection, ref)
    if (!live.ok) return live
    const key = keyOfOrigin(live.value)
    return runQueued([key], async () => {
      const within = checkBudget(b)
      if (!within.ok) return within
      const current = resolveLiveOrigin(connection, ref)
      if (!current.ok || current.value !== live.value) return fail('session-stale', 'remote origin changed')
      const snapshot = fetchSnapshot()
      if (!snapshot.ok) return snapshot
      return ok(snapshot.value.remoteGrants.filter(row => workspaceKeyEquals(row.key, key)))
    })
  }

  let reminderHandler: ReminderHandler | undefined
  const reminderBindings = new WeakMap<Origin, object>()
  const staleReminder = () => fail<never>('stale-authorization', 'the worktree reminder is stale')

  async function doReminders(connection: ConnectionState, ref: OriginRef, b: Budget, input: ReminderRequest): Task<ReminderView> {
    const handler = reminderHandler
    const origin = resolveLiveOrigin(connection, ref)
    if (!origin.ok) return origin
    if (!handler || !registered(connection)) return staleReminder()
    const request = parseReminderRequest(input)
    if (!request.ok) return request
    const registration = registrations.get(connection.hostRun)
    const run = registration?.record
    const runtime = o.runtimes.get(connection.hostRun)
    const domain = run?.domains.find(d => workspaceKeyEquals(d.key, origin.value.key))
    if (!run?.bindingDigest || !domain || !runtime) return registrationLost()
    const context = {
      origin: origin.value, originVersion: connection.origins.get(ref.session)!.version,
      profile: connection.profile, gen: o.generation, runtime, binding: run.bindingDigest, domain,
    }
    const trusted = () => registration === registrations.get(connection.hostRun) &&
      servingManagedHost(connection, context, run)
    if (!trusted()) return registrationLost()
    const binding = reminderBindings.get(origin.value) ?? {}
    reminderBindings.set(origin.value, binding)
    let result: Result<ReminderView> = staleReminder()
    const read = await doReadView(connection, origin.value, b, true, undefined, undefined, async (primary, view, current) => {
      const held = () => trusted() && current()
      if (!held()) return
      try {
        const response = await handler(binding, primary, view, request.value, b, held)
        const parsed = parseReminderView(response)
        if (held() && parsed.ok && matchesReminder(request.value, parsed.value)) result = parsed
      } catch {
        result = staleReminder()
      }
    })
    return read.ok ? result : read
  }

  type ReminderTurn = (primary: string, view: ManagementView, held: () => boolean) => Promise<void>
  function doReadView(connection: ConnectionState, origin: Origin, b: Budget, management: true,
    recheck: undefined, consume: undefined, reminder: ReminderTurn): Promise<Result<ManagementView>>
  function doReadView(connection: ConnectionState, origin: Origin, b: Budget): Promise<Result<View>>
  function doReadView(connection: ConnectionState, origin: Origin, b: Budget, management: true): Promise<Result<ManagementView>>
  function doReadView(connection: ConnectionState, origin: Origin, b: Budget, management: true,
    recheck: (b: Budget) => Task<true>, consume: (view: ManagementView) => void): Promise<Result<ManagementView>>
  async function doReadView(connection: ConnectionState, origin: Origin, b: Budget, management = false,
    recheck?: (b: Budget) => Task<true>, consume?: (view: ManagementView) => void, reminder?: ReminderTurn): Promise<Result<View | ManagementView>> {
    const started = ready()
    if (!started.ok) return started
    const bound = liveBoundOrigin(connection, origin)
    if (!bound.ok) return bound
    const key = keyOfOrigin(origin)
    return runQueued<View | ManagementView>([key], async () => {
      const within = checkBudget(b)
      if (!within.ok) return within
      const snapshot = fetchSnapshot()
      if (!snapshot.ok) return snapshot
      const { meta, hostRuns } = snapshot.value
      const reconstruction = o.reconstruction
      if (reconstruction === null) return fail('authority-unavailable', 'the Authority Owner is not started')
      const decorated = decorateAggregates(snapshot.value.aggregates, reconstruction)
      const keyAggregates = decorated
        .filter(aggregate => workspaceKeyEquals(aggregate.aggregate.membership.key, key))
        .sort((left, right) => left.aggregate.membership.position - right.aggregate.membership.position)
      const observationsResult = await observeAggregates(keyAggregates, b)
      if (!observationsResult.ok) return observationsResult
      const live = recheckBinding(connection, bound.value, b)
      if (!live.ok) return live
      const observations = observationsResult.value
      const primary = primaryDirectory(key)
      if (!primary.ok) return primary
      const classified = classifyFor(keyAggregates, key, observations, primary.value)
      for (const row of classified) {
        noteAvailability(reconstruction, key, row.id, row.state === 'available')
      }
      const hostRun = hostRuns.find(run => run.run === bound.value.hostRun)
      const runtime = registered(connection) ? o.runtimes.get(bound.value.hostRun) : undefined
      const stamp: Stamp = {
        hostRun: bound.value.hostRun,
        composition: runtime?.composition ?? ZERO_HASH,
        compositionEpoch: runtime?.compositionEpoch ?? ZERO_U64,
        capabilityEpoch: runtime?.capabilityEpoch ?? ZERO_U64,
        registration: hostRun ? stampVersion(hostRun, key) : ZERO_U64,
        gen: meta.gen,
        rev: meta.rev,
        incarnations: keyAggregates.map(aggregate => aggregate.aggregate.grant.incarnation),
      }
      const view = createView(key, stamp, classified)
      if (!management) return ok(view)
      const rows = []
      for (const [index, member] of view.rows.entries()) {
        const aggregate = keyAggregates[index]?.aggregate
        if (!aggregate || aggregate.membership.memberId !== member.id) return fail('authority-changed', 'management order changed')
        const { membership, grant } = aggregate
        rows.push({
          restoreRequired: requiresWriteRestore(reconstruction, key, member.id, grant),
          member, incarnation: grant.incarnation, path: grant.canonical, addedAt: membership.addedAt,
          skillsEnabled: membership.skillsEnabled,
          ...(membership.alias === undefined ? {} : { storedAlias: membership.alias }),
          ...(membership.aliasId === undefined ? {} : { aliasId: membership.aliasId }),
        })
      }
      const parsed = parseManagementView({ kind: 'management', key, version: stamp, rows })
      if (!parsed.ok) return parsed
      if (consume === undefined) {
        if (reminder) {
          const held = () => {
            if (!registered(connection) || !recheckBinding(connection, bound.value, b).ok ||
              !ready().ok || !o.lease?.assertHeld().ok) return false
            const info = o.store?.info(o.lease)
            const root = primaryDirectory(key)
            return info?.ok === true && info.value.gen === meta.gen && info.value.rev === meta.rev &&
              root.ok && root.value === primary.value
          }
          if (!held()) return staleReminder()
          await reminder(primary.value, structuredClone(parsed.value), held)
          if (!held()) return staleReminder()
        }
        return parsed
      }
      if (recheck === undefined) return fail('invalid-ref', 'the management consumer requires an activity proof')
      // The caller's own liveness proof (the admitted primary checkout) is
      // re-admitted here — still inside the queued turn, never inside a
      // Store transaction.
      const active = await recheck(b)
      if (!active.ok) return active
      if (active.value !== true) return fail('authority-changed', 'the primary proof is stale')
      // The synchronous consumer runs inside this queued turn, on a cloned
      // view, and only for the Owner's own self connection — no callback
      // ever arrives over the wire.
      if (connection !== o.selfConnection || !registered(connection)) {
        return fail('authority-unavailable', 'the management consumer requires the self connection')
      }
      const gated = recheckBinding(connection, bound.value, b)
      if (!gated.ok) return gated
      if (o.lease?.assertHeld().ok !== true) return fail('authority-unavailable', 'Owner lease unavailable')
      // currentRevision() returns a sentinel on a failed info read; compare
      // the live header directly so the check cannot pass on an unreadable
      // store.
      const unchanged = () => {
        const info = o.lease === null ? undefined : o.store?.info(o.lease)
        return info?.ok === true && info.value.gen === meta.gen && info.value.rev === meta.rev
      }
      if (!unchanged()) return fail('authority-changed', 'the management view changed before consumption')
      consume(structuredClone(parsed.value))
      if (!registered(connection) || o.lease?.assertHeld().ok !== true ||
        !recheckBinding(connection, bound.value, b).ok || !unchanged()) {
        return fail('authority-changed', 'the management view changed during consumption')
      }
      return parsed
    })
  }

  function storeWide(change: Change): boolean {
    return change.kind === 'migrate' || change.kind === 'fork' || change.kind === 'rebind'
  }

  async function doPropose(
    connection: ConnectionState,
    change: Change,
    originHint: OriginRef | null,
    b: Budget,
    guard?: WorktreeGuard,
  ): Promise<Result<Plan>> {
    const started = ready()
    if (!started.ok) return started
    let originResult: Result<Origin>
    if ('origin' in change) {
      if (originHint !== null && !sameOriginRef(originHint, change.origin)) {
        return fail('session-stale', 'the plan origin hint does not match the change origin')
      }
      originResult = resolveLiveOrigin(connection, change.origin)
    } else if (change.kind === 'remote-bind') {
      const selected = resolveConnectionReference(connection, 'selection', o.selections, change.selection)
      if (!selected.ok) return selected
      if (selected.value.kind !== 'remote-bind' || (originHint !== null && !sameOriginRef(originHint, selected.value.origin))) {
        return fail('invalid-ref', 'remote binding requires its live session')
      }
      originResult = resolveLiveOrigin(connection, selected.value.origin)
    } else if (originHint !== null) {
      originResult = resolveLiveOrigin(connection, originHint)
    } else {
      originResult = resolveSingleLiveOrigin(connection)
    }
    if (!originResult.ok) return originResult
    const origin = originResult.value
    if (origin.hostRun !== connection.hostRun) return fail('session-stale', 'the origin belongs to another Host run')
    if (origin.key.store !== o.profile.store) return fail('store-mismatch', 'the origin key belongs to another Store')
    const key = keyOfOrigin(origin)
    return runQueued(storeWide(change) ? 'all' : [key], async () => {
      const within = checkBudget(b)
      if (!within.ok) return within
      const planId = o.newId()
      const nowMs = o.now()
      const cloned = structuredClone(change)
      const built = await buildPlanFromChange({ connection, origin, change: cloned, planId, budget: b, nowMs, ...(guard === undefined ? {} : { guard }) })
      if (!built.ok) return built
      if (guard !== undefined) {
        const held = await recheckWorktreeGuard(guard, b)
        if (!held.ok) return held
      }
      const live = recheckBinding(connection, origin, b)
      if (!live.ok) return live
      const record: PlanRecord = {
        plan: built.value.plan,
        canonical: built.value.canonical,
        change: cloned,
        planned: built.value.planned,
        origin: cloneOriginValue(origin),
        key,
        actor: origin.agent,
        target: built.value.target,
        version: built.value.version,
        expiresAtMs: nowMs + o.planTtlMs,
        binding: null,
        token: null,
        interaction: null,
        approvedAtMs: null,
        committed: false,
      }
      if (guard !== undefined) worktreeGuards.set(record, guard)
      connection.plans.set(record.plan.id, record)
      return ok(clonePlanValue(record.plan))
    })
  }

  async function doApprove(
    connection: ConnectionState,
    planId: Id,
    interaction: Opaque,
    b: Budget,
  ): Promise<Result<Opaque>> {
    const started = ready()
    if (!started.ok) return started
    if (typeof planId !== 'string' || planId.length === 0 || typeof interaction !== 'string' || interaction.length === 0) {
      return fail('invalid-ref', 'approve requires a plan id and a bound interaction')
    }
    const initial = connection.plans.get(planId)
    if (initial === undefined) {
      return o.committedPlans.has(planId)
        ? fail('already-committed', 'the plan was already committed')
        : fail('plan-not-found', 'the plan is not known on this connection')
    }
    return runQueued(storeWide(initial.change) ? 'all' : [initial.key], async () => {
      const within = checkBudget(b)
      if (!within.ok) return within
      const record = connection.plans.get(planId)
      if (record === undefined) {
        return o.committedPlans.has(planId)
          ? fail('already-committed', 'the plan was already committed')
          : fail('plan-not-found', 'the plan is not known on this connection')
      }
      const nowMs = o.now()
      if (record.binding !== null || record.token !== null) {
        return fail('capability-used', 'the plan has already been approved')
      }
      const bound = resolveLiveOrigin(connection, originRefOf(record.origin))
      if (!bound.ok || !sameOrigin(bound.value, record.origin)) {
        dropPlan(connection, planId)
        return fail('session-stale', 'the plan origin is no longer live on this connection')
      }
      const consumed = consumeInteraction(connection, interaction, planId, record.plan.digest, nowMs)
      if (!consumed.ok) return consumed
      if (nowMs >= record.expiresAtMs) {
        dropPlan(connection, planId)
        return fail('plan-expired', 'the confirmed plan has expired')
      }
      if (record.version.gen !== o.generation) {
        dropPlan(connection, planId)
        return fail('authority-changed', 'the plan belongs to an older Authority generation')
      }
      const snapshot = fetchSnapshot(record.change.kind === 'migrate')
      if (!snapshot.ok) {
        if (snapshot.error.code === 'authority-changed') dropPlan(connection, planId)
        return snapshot
      }
      if (snapshot.value.meta.rev !== record.version.rev) {
        dropPlan(connection, planId)
        return fail('plan-mismatch', 'the Store revision changed after the plan was proposed')
      }
      const recordGuard = worktreeGuards.get(record)
      const rebuilt = await buildPlanFromChange({
        connection,
        origin: record.origin,
        change: record.change,
        planId: record.plan.id,
        budget: b,
        nowMs,
        expected: { gen: record.version.gen, rev: record.version.rev },
        ...(recordGuard === undefined ? {} : { guard: recordGuard }),
      })
      if (!rebuilt.ok) {
        if (rebuilt.error.code === 'plan-mismatch' || rebuilt.error.code === 'authority-changed') dropPlan(connection, planId)
        return rebuilt
      }
      if (recordGuard !== undefined) {
        const held = await recheckWorktreeGuard(recordGuard, b)
        if (!held.ok) {
          dropPlan(connection, planId)
          return held
        }
      }
      const live = recheckBinding(connection, bound.value, b, record)
      if (!live.ok) return live
      if (canonicalJson(rebuilt.value.canonical) !== canonicalJson(record.canonical)
        || canonicalJson(rebuilt.value.planned) !== canonicalJson(record.planned)
        || !verifyPlanDigest(record.plan, rebuilt.value.canonical)) {
        dropPlan(connection, planId)
        return fail('plan-mismatch', 'the plan drifted from the current state')
      }
      const expiresAt = new Date(record.expiresAtMs).toISOString()
      const nonce = o.newId()
      const binding = createConfirmationBinding({
        plan: record.plan,
        canonical: record.canonical,
        profile: connection.profile,
        generation: o.generation,
        operation: record.change.kind,
        target: record.target,
        expiresAt,
        nonce,
      })
      if (!binding.ok) return binding
      const token = asOpaque('token:' + record.plan.id + ':' + o.newId())
      record.binding = binding.value
      record.token = token
      record.approvedAtMs = nowMs
      connection.tokens.set(token, record.plan.id)
      return ok(token)
    })
  }

  async function missingPlanSubmit(
    connection: ConnectionState,
    planId: Id,
    token: Opaque,
    request: Id,
    b: Budget,
  ): Promise<Result<Receipt>> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    const committedPlan = o.committedPlans.get(planId)
    if (committedPlan !== undefined) {
      return fail('capability-used', 'the confirmation for plan ' + planId + ' has already been consumed; query the receipt by request id instead')
    }
    const store = o.store
    const lease = o.lease
    if (store === null || lease === null) return fail('authority-unavailable', 'the Authority Owner is not started')
    const previous = store.commitRecord(lease, request)
    if (!previous.ok) return previous
    if (previous.value !== null) {
      if (previous.value.gen !== o.generation) return fail('authority-changed', 'the request belongs to an older Authority generation')
      const doc = parseExecutionDocument(previous.value.planCanonical)
      if (!doc.ok) return doc
      if (doc.value.planId !== planId) return fail('request-conflict', 'this request was already used for another plan')
      return fail('capability-used', 'the request was already committed with this plan; query the receipt by request id instead')
    }
    const tokenPlan = connection.tokens.get(token)
    if (connection.plans.has(planId)) {
      return fail('capability-invalid', 'the confirmation token is not recognized on this connection')
    }
    if (tokenPlan !== undefined && tokenPlan !== planId) {
      return fail('capability-mismatch', 'the confirmation token belongs to a different plan')
    }
    if (tokenPlan !== undefined) {
      return fail('plan-not-found', 'the plan is not known on this connection')
    }
    if (token.startsWith('token:' + planId + ':')) {
      return fail('authority-changed', 'the confirmation token belongs to an earlier Authority generation or connection')
    }
    return fail('capability-invalid', 'the confirmation token is not recognized on this connection')
  }

  function planMutation(budget: Budget, built: BuiltPlan, key: Key, newRev: U64, nowMs: number): Result<MutationPlan> {
    const reconstruction = o.reconstruction
    if (reconstruction === null) return fail('authority-unavailable', 'the Authority Owner is not started')
    const availabilityOf = (memberId: Id): U64 => reconstruction.availability.get(grantKeyId(key, memberId)) ?? ZERO_U64
    const planned = built.planned
    switch (planned.kind) {
      case 'remote-bind': return ok(planned)
      case 'fork':
      case 'rebind':
        return fail('plan-mismatch', 'Profile operation lost its transaction context')
      case 'migrate': {
        const source = options.migrationSource?.(planned.op)
        if (!source || !o.store || !o.lease) return fail('migration-absent', 'migration context unavailable')
        const prepared = prepareMigrationSeal({ ...source, op: planned.op, store: o.store, lease: o.lease, budget }, planned.sourceDigest)
        if (!prepared.ok) return prepared
        if (prepared.value.boundary !== planned.boundary) return fail('plan-mismatch', 'migration evidence changed')
        return ok({ kind: 'migrate', seal: prepared.value.seal })
      }
      case 'add': {
        const memberId = planned.revive ?? o.newId()
        return ok({
          kind: 'add',
          reviveMemberId: planned.revive,
          memberId,
          rootId: o.newId(),
          incarnation: o.newId(),
          grantEpoch: newRev,
          availabilityEpoch: availabilityOf(memberId),
          access: planned.access,
          candidatePath: planned.candidatePath,
          anchor: planned.anchor,
          addedAt: new Date(nowMs).toISOString(),
        })
      }
      case 'access':
        return ok({
          kind: 'access',
          memberId: planned.member,
          incarnation: o.newId(),
          grantEpoch: newRev,
          availabilityEpoch: availabilityOf(planned.member),
          access: planned.access,
        })
      case 'remove':
      case 'revoke':
        return ok({ kind: planned.kind, memberId: planned.member })
      case 'alias':
      case 'alias-id':
      case 'skills':
      case 'order':
        return ok({ kind: planned.kind, edit: planned.edit })
      case 'restore': {
        const targets: { memberId: Id; access: Access; incarnation: Id; grantEpoch: U64; availabilityEpoch: U64 }[] = []
        for (const item of planned.selection.members) {
          const currentAvailability = availabilityOf(item.member)
          const bumped = nextU64(currentAvailability)
          if (!bumped.ok) return bumped
          targets.push({
            memberId: item.member,
            access: item.access,
            incarnation: o.newId(),
            grantEpoch: newRev,
            availabilityEpoch: bumped.value,
          })
        }
        return ok({ kind: 'restore', selection: planned.selection, targets })
      }
    }
  }

  function mutationEffects(mutation: MutationPlan, key: Key): ExecutionGrantEffect[] {
    switch (mutation.kind) {
      case 'add':
      case 'access':
        return [{
          key,
          member: mutation.memberId,
          incarnation: mutation.incarnation,
          grantEpoch: mutation.grantEpoch,
          availabilityEpoch: mutation.availabilityEpoch,
        }]
      case 'restore':
        return mutation.targets.map(target => ({
          key,
          member: target.memberId,
          incarnation: target.incarnation,
          grantEpoch: target.grantEpoch,
          availabilityEpoch: target.availabilityEpoch,
        }))
      default:
        return []
    }
  }

  function persistOrder(tx: RegistryTransaction, ordered: readonly Membership[]): void {
    ordered.forEach((member, position) => {
      if (member.position !== position) tx.putMembership({ ...member, position })
    })
  }

  function checkClosing(record: PlanRecord, key: Key, keyAggregates: readonly RootAggregate[],
    hostRuns: readonly HostRunRecord[], verified?: Set<Barrier>): Result<true> {
    if (pendingFor([key]).length || unresolvedLocal(hostRuns, key)) return renewalRequired()
    const barriers = activeBarriersFor(o.barriers, [key])
    const conflicting = barriers.filter(state => state.barrier.change !== record.plan.id)
    if (conflicting.length > 0) {
      return fail('closing-required', 'another closing barrier holds this workspace key', {
        missing: conflicting.map(state => state.barrier.change),
      })
    }
    if (isTighteningChange(record.change, keyAggregates)) {
      const closing = verifyClosingForCommit({
        verifyClosure: (run, domain, seal, claim) => {
          if (!verifyClosure(run, domain, seal, claim)) return false
          if (claim.kind === 'blocked') verified?.add(claim.barrier)
          return true
        },
        liveChannel: run => registrations.get(run)?.channel,
        registry: o.barriers,
        generation: o.generation,
        planId: record.plan.id,
        planDigest: record.plan.digest,
        baseRev: record.version.rev,
        keys: [key],
        hostRuns,
      })
      if (!closing.ok) return closing
    }
    return ok(true)
  }

  function executeMutation(
    tx: RegistryTransaction,
    ctx: { mutation: MutationPlan; record: PlanRecord; key: Key; observations: ReadonlyMap<Id, RootObservation>; verified: Set<Barrier> },
  ): Result<{ summary: readonly string[] }> {
    const { mutation, record, key, observations } = ctx
    const worktreeGuard = worktreeGuards.get(record)
    if (tx.meta.gen !== o.generation) return fail('authority-changed', 'the Authority generation changed inside the commit transaction')
    if (tx.meta.rev !== record.version.rev) return fail('plan-mismatch', 'the Store revision changed inside the commit transaction')
    if (tx.meta.store !== o.profile.store || tx.meta.bindingEpoch !== o.profile.bindingEpoch || tx.meta.phase !== 'live') {
      return fail('authority-changed', 'the Store header is no longer live for this Authority term')
    }
    const reconstruction = o.reconstruction
    if (reconstruction === null) return fail('authority-unavailable', 'the Authority Owner is not started')
    if (!policyCurrent()) return policyChanged()
    // The registration roster has its own version, independent of Store rev.
    // Read it under the same write transaction as the grant and receipt.
    const actor = tx.readHostRun(record.origin.hostRun)
    const acknowledged = registrations.get(record.origin.hostRun)?.record
    if (!actor || !acknowledged || acknowledged.version !== actor.version || acknowledged.bindingDigest !== actor.bindingDigest ||
      (storeWide(record.change) ? actor.version : stampVersion(actor, key)) !== record.version.registration ||
      actor.lastGen !== tx.meta.gen ||
      actor.bindingEpoch !== tx.meta.bindingEpoch || (actor.phase !== 'held' && actor.phase !== 'admitted')) {
      return fail('stale-registration', 'the submitting Host changed during validation')
    }
    const rawAggregates = tx.readAggregates(key)
    const decorated = decorateAggregates(rawAggregates, reconstruction)
    const aggregates = [...decorated]
      .sort((left, right) => left.aggregate.membership.position - right.aggregate.membership.position)
      .map(aggregate => aggregate.aggregate)
    let roster: readonly HostRunRecord[] = []
    if (isTighteningChange(record.change, aggregates)) {
      if (!('readHostRuns' in tx) || typeof tx.readHostRuns !== 'function') {
        return fail('authority-unavailable', 'the transactional Host roster is unavailable')
      }
      roster = tx.readHostRuns()
    }
    const closing = checkClosing(record, key, aggregates, roster, ctx.verified)
    if (!closing.ok) return closing
    if (mutation.kind === 'migrate') {
      if (!record.binding) return fail('confirmation-required', 'migration requires a confirmed plan')
      return mutation.seal(tx, record.plan.id, sha256Hex(canonicalJson(record.binding)))
    }
    const primary = primaryDirectory(key)
    if (!primary.ok) return primary
    const classified = classifyFor(decorated, key, observations, primary.value)
    switch (mutation.kind) {
      case 'remote-bind': {
        const next = mutation.record
        const verified = verifyRemoteGrantRecord(next)
        if (!verified.ok) return fail('invalid-ref', verified.error.message)
        const current = tx.readRemoteGrants(key).find(row => row.environmentId === next.environmentId && row.rootId === next.rootId)
        if ((current?.digest ?? null) !== mutation.expected || !workspaceKeyEquals(next.key, key)) {
          return fail('plan-mismatch', 'the remote binding changed before commit')
        }
        if (current?.incarnation === next.incarnation && next.state === 'registered') {
          return fail('plan-mismatch', 'a new remote authorization needs a new incarnation')
        }
        tx.ensureWorkspace(key)
        tx.putRemoteGrant(next)
        return ok({ summary: ['remote-bind', next.environmentId, next.rootId, next.state] })
      }
      case 'add': {
        const checked = validateAddAgainstState(primary.value, mutation.anchor.canonical, aggregates, classified)
        if (!checked.ok) return checked
        const reviveMember = checked.value.revive?.membership.memberId ?? null
        if (reviveMember !== mutation.reviveMemberId) {
          return fail('plan-mismatch', 'the revive target changed inside the commit transaction')
        }
        if (worktreeGuard !== undefined) {
          if (worktreeGuard.kind !== 'add' || mutation.candidatePath !== worktreeGuard.path
            || mutation.anchor.canonical !== worktreeGuard.path || checked.value.revive !== null) {
            return fail('plan-mismatch', 'the Worktree add target drifted inside the commit transaction')
          }
          const held = worktreeGuardHold(worktreeGuard)
          if (!held.ok) return held
        }
        const anchor = mutation.anchor
        const verified = verifiedRootAnchor(anchor)
        tx.ensureWorkspace(key)
        if (checked.value.revive !== null) {
          const old = checked.value.revive
          const root: Root = { ref: old.root.ref, anchor: verified }
          tx.putRoot({ root, proofKind: anchor.anchor.proofKind, physical: anchor.anchor })
          const membership: Membership = {
            key,
            memberId: old.membership.memberId,
            rootRef: old.root.ref,
            spelling: mutation.candidatePath,
            ...(old.membership.alias === undefined ? {} : { alias: old.membership.alias }),
            ...(old.membership.aliasId === undefined ? {} : { aliasId: old.membership.aliasId }),
            addedAt: mutation.addedAt,
            position: old.membership.position,
            skillsEnabled: mutation.access !== 'read-only',
          }
          const grant: Grant = {
            key,
            memberId: old.membership.memberId,
            rootRef: old.root.ref,
            access: mutation.access,
            canonical: anchor.canonical,
            anchor: verified,
            grantEpoch: mutation.grantEpoch,
            availabilityEpoch: mutation.availabilityEpoch,
            incarnation: mutation.incarnation,
          }
          tx.putMembership(membership)
          tx.putGrant(grant)
          return ok({ summary: ['revived ' + mutation.candidatePath, 'access=' + mutation.access] })
        }
        // Earlier removals can leave gaps, so length alone is not a free position.
        persistOrder(tx, aggregates.map(aggregate => aggregate.membership))
        const root: Root = { ref: mutation.rootId, anchor: verified }
        tx.putRoot({ root, proofKind: anchor.anchor.proofKind, physical: anchor.anchor })
        const membership: Membership = {
          key,
          memberId: mutation.memberId,
          rootRef: mutation.rootId,
          spelling: mutation.candidatePath,
          addedAt: mutation.addedAt,
          position: aggregates.length,
          skillsEnabled: mutation.access !== 'read-only',
        }
        const grant: Grant = {
          key,
          memberId: mutation.memberId,
          rootRef: mutation.rootId,
          access: mutation.access,
          canonical: anchor.canonical,
          anchor: verified,
          grantEpoch: mutation.grantEpoch,
          availabilityEpoch: mutation.availabilityEpoch,
          incarnation: mutation.incarnation,
        }
        tx.putMembership(membership)
        tx.putGrant(grant)
        return ok({ summary: ['added ' + mutation.candidatePath, 'access=' + mutation.access] })
      }
      case 'access': {
        const aggregate = aggregates.find(candidate => candidate.membership.memberId === mutation.memberId)
        if (aggregate === undefined) return fail('unknown-member', 'no registered root matches id "' + mutation.memberId + '"')
        const row = classified.find(candidate => candidate.id === mutation.memberId)
        if (row === undefined) return fail('unknown-member', 'no classified root matches id "' + mutation.memberId + '"')
        if (aggregate.grant.access === mutation.access) return fail('no-change', 'the member already has ' + mutation.access + ' access')
        const validated = validateAccessChange(row, mutation.access)
        if (!validated.ok) return fail(validated.error.code, validated.error.message, { missing: [mutation.memberId] })
        const membership: Membership = { ...aggregate.membership, skillsEnabled: mutation.access !== 'read-only' }
        const grant: Grant = {
          ...aggregate.grant,
          access: mutation.access,
          grantEpoch: mutation.grantEpoch,
          availabilityEpoch: mutation.availabilityEpoch,
          incarnation: mutation.incarnation,
        }
        tx.putMembership(membership)
        tx.putGrant(grant)
        return ok({ summary: ['access ' + mutation.memberId, 'access=' + mutation.access] })
      }
      case 'remove':
      case 'revoke': {
        const aggregate = aggregates.find(candidate => candidate.membership.memberId === mutation.memberId)
        if (aggregate === undefined) return fail('unknown-member', 'no registered root matches id "' + mutation.memberId + '"')
        if (worktreeGuard !== undefined) {
          if (worktreeGuard.kind !== 'remove' || mutation.kind !== 'remove'
            || mutation.memberId !== worktreeGuard.member
            || aggregate.grant.canonical !== worktreeGuard.path
            || aggregate.grant.incarnation !== worktreeGuard.incarnation
            || aggregate.membership.addedAt !== worktreeGuard.addedAt) {
            return fail('plan-mismatch', 'the Worktree cleanup target drifted inside the commit transaction')
          }
          const held = worktreeGuardHold(worktreeGuard)
          if (!held.ok) return held
        }
        tx.removeMember(key, mutation.memberId)
        return ok({ summary: [mutation.kind + ' ' + mutation.memberId] })
      }
      case 'alias':
      case 'alias-id':
      case 'skills':
      case 'order': {
        const editRaw = mutation.edit
        const aggregate = aggregates.find(candidate => candidate.membership.memberId === editRaw.member)
        if (aggregate === undefined) return fail('unknown-member', 'no registered root matches id "' + editRaw.member + '"')
        const validated = validateEditAgainstState(editRaw, aggregates)
        if (!validated.ok) return validated
        const edit = validated.value
        const old = aggregate.membership
        if (edit.kind === 'alias') {
          const base = membershipWithoutAlias(old)
          const next: Membership = edit.alias === '' ? base : { ...base, alias: edit.alias }
          tx.putMembership(next)
          return ok({ summary: ['alias ' + edit.member] })
        }
        if (edit.kind === 'alias-id') {
          const base = membershipWithoutAlias(old, false)
          tx.putMembership({ ...base, aliasId: edit.aliasId })
          return ok({ summary: ['alias-id ' + edit.member] })
        }
        if (edit.kind === 'skills') {
          tx.putMembership({ ...old, skillsEnabled: edit.skillsEnabled })
          return ok({ summary: ['skills ' + edit.member] })
        }
        if (edit.before !== null && !aggregates.some(candidate => candidate.membership.memberId === edit.before)) {
          return fail('not-found', 'the order anchor is not a registered member')
        }
        const ordered = aggregates.map(candidate => candidate.membership)
        const movingIndex = ordered.findIndex(membership => membership.memberId === edit.member)
        if (movingIndex === -1) return fail('unknown-member', 'no registered root matches id "' + edit.member + '"')
        const moving = ordered[movingIndex]!
        const rest = ordered.filter((_, index) => index !== movingIndex)
        let insertAt = rest.length
        if (edit.before !== null) {
          insertAt = rest.findIndex(membership => membership.memberId === edit.before)
          if (insertAt === -1) return fail('not-found', 'the order anchor is not a registered member')
        }
        rest.splice(insertAt, 0, moving)
        persistOrder(tx, rest)
        return ok({ summary: ['order ' + edit.member] })
      }
      case 'restore': {
        const validated = validateRestoreSelection({
          state: reconstruction,
          key,
          selection: mutation.selection,
          aggregates,
          classified,
        })
        if (!validated.ok) return validated
        const targets = [...validated.value].sort((left, right) => (left.member < right.member ? -1 : left.member > right.member ? 1 : 0))
        if (targets.length !== mutation.targets.length) {
          return fail('plan-mismatch', 'the restore target set changed inside the commit transaction')
        }
        for (const target of targets) {
          const planned = mutation.targets.find(item => item.memberId === target.member)
          if (planned === undefined || planned.access !== target.access) {
            return fail('plan-mismatch', 'the restore target set changed inside the commit transaction')
          }
          const grant: Grant = {
            ...target.aggregate.grant,
            access: target.access,
            grantEpoch: planned.grantEpoch,
            availabilityEpoch: planned.availabilityEpoch,
            incarnation: planned.incarnation,
          }
          tx.putGrant(grant)
        }
        return ok({ summary: ['restored ' + String(targets.length) + ' grant(s)'] })
      }
    }
  }

  async function submitRecord(
    connection: ConnectionState,
    record: PlanRecord,
    planId: Id,
    token: Opaque,
    request: Id,
    b: Budget,
  ): Promise<Result<Receipt>> {
    const tokenPlan = connection.tokens.get(token)
    if (tokenPlan === undefined) {
      return missingPlanSubmit(connection, planId, token, request, b)
    }
    if (tokenPlan !== planId || record.token !== token) {
      return fail('capability-mismatch', 'the confirmation token belongs to a different plan')
    }
    const nowMs = o.now()
    const bound = resolveLiveOrigin(connection, originRefOf(record.origin))
    if (!bound.ok || !sameOrigin(bound.value, record.origin)) {
      dropPlan(connection, planId)
      return fail('session-stale', 'the plan origin is no longer live on this connection')
    }
    if (record.version.gen !== o.generation) {
      dropPlan(connection, planId)
      return fail('authority-changed', 'the plan belongs to an older Authority generation')
    }
    if (record.binding === null) return fail('capability-invalid', 'the plan has not been approved')
    const snapshot = fetchSnapshot(record.change.kind === 'migrate')
    if (!snapshot.ok) {
      if (snapshot.error.code === 'authority-changed') dropPlan(connection, planId)
      return snapshot
    }
    if (snapshot.value.meta.rev !== record.version.rev) {
      dropPlan(connection, planId)
      return fail('plan-mismatch', 'the Store revision changed after the plan was proposed')
    }
    const validation = validateConfirmationSubmission({
      binding: record.binding,
      plan: record.plan,
      canonical: record.canonical,
      profile: connection.profile,
      store: o.profile.store,
      generation: o.generation,
      operation: record.change.kind,
      target: record.target,
      now: new Date(nowMs).toISOString(),
      consumed: false,
    })
    if (!validation.ok) {
      if (validation.error.code === 'plan-expired' || validation.error.code === 'plan-mismatch'
        || validation.error.code === 'capability-scope-mismatch') {
        dropPlan(connection, planId)
      }
      return fail(validation.error.code, validation.error.message)
    }
    const submittingGuard = worktreeGuards.get(record)
    const rebuilt = await buildPlanFromChange({
      connection,
      origin: record.origin,
      change: record.change,
      planId: record.plan.id,
      budget: b,
      nowMs,
      expected: { gen: record.version.gen, rev: record.version.rev },
      ...(submittingGuard === undefined ? {} : { guard: submittingGuard }),
    })
    if (!rebuilt.ok) {
      if (rebuilt.error.code === 'plan-mismatch' || rebuilt.error.code === 'authority-changed') dropPlan(connection, planId)
      return rebuilt
    }
    if (submittingGuard !== undefined) {
      const held = await recheckWorktreeGuard(submittingGuard, b)
      if (!held.ok) {
        dropPlan(connection, planId)
        return held
      }
    }
    const live = recheckBinding(connection, bound.value, b, record)
    if (!live.ok) return live
    if (canonicalJson(rebuilt.value.canonical) !== canonicalJson(record.canonical)
      || canonicalJson(rebuilt.value.planned) !== canonicalJson(record.planned)
      || !verifyPlanDigest(record.plan, rebuilt.value.canonical)) {
      dropPlan(connection, planId)
      return fail('plan-mismatch', 'the plan drifted from the current state')
    }
    const built = rebuilt.value
    const key = record.key
    const reconstruction = o.reconstruction
    if (reconstruction === null) return fail('authority-unavailable', 'the Authority Owner is not started')
    const keyAggregates = decorateAggregates(snapshot.value.aggregates, reconstruction)
      .filter(aggregate => workspaceKeyEquals(aggregate.aggregate.membership.key, key))
      .map(aggregate => aggregate.aggregate)
    const closing = checkClosing(record, key, keyAggregates, snapshot.value.hostRuns)
    if (!closing.ok) return closing
    const newRevResult = nextU64(record.version.rev)
    if (!newRevResult.ok) return newRevResult
    const newRev = newRevResult.value
    const common = {
      actor: record.origin.agent,
      kind: record.change.kind,
      plan: record.plan,
      scopeDigest: scopeDigestOf(record.canonical),
      receiptId: o.newId(),
      consumption: { nonce: record.binding.nonce, capabilityDigest: sha256Hex(canonicalJson(record.binding)) },
    }
    if (built.profileOperation) {
      const planCanonical = encodeExecutionDocument(buildExecutionDocument({
        plan: record.plan, payload: record.canonical, effects: { grants: [] },
      }))
      const outcome = await built.profileOperation.commit({ ...common, planCanonical }, token, request)
        .catch(() => pendingAnchor(request))
      // Fork commits to its own receiving Store. That Store must recover
      // under its own lease. A rebind instead affects this Owner's Store.
      if (!outcome.ok && outcome.error.code === 'outcome-unknown' && record.change.kind !== 'fork') unanchored = true
      if (record.change.kind !== 'fork' && (outcome.ok || unanchored)) notifyRemote('lost')
      dropPlan(connection, planId)
      if (outcome.ok) {
        o.committedPlans.set(planId, { request, receipt: outcome.value })
        if (o.committedPlans.size > MAX_COMMITTED_PLANS) o.committedPlans.delete(o.committedPlans.keys().next().value!)
      }
      return outcome
    }
    const mutationResult = planMutation(b, built, key, newRev, nowMs)
    if (!mutationResult.ok) return mutationResult
    const mutation = mutationResult.value
    const effects = mutationEffects(mutation, key)
    const document = buildExecutionDocument({
      plan: record.plan,
      payload: record.canonical,
      ...(mutation.kind === 'restore' ? { selection: mutation.selection } : {}),
      effects: { grants: effects },
    })
    const planCanonical = encodeExecutionDocument(document)
    const verified = new Set<Barrier>()
    const execution: PlanExecution = {
      ...common,
      planCanonical,
      execute: (tx: RegistryTransaction) => executeMutation(tx, {
        verified,
        mutation,
        record,
        key,
        observations: built.observations,
      }),
    }
    const store = o.store
    const lease = o.lease
    if (store === null || lease === null) return fail('authority-unavailable', 'the Authority Owner is not started')
    const proof = o.proofs.bind(execution, 'proof')
    let committed: Result<Receipt>
    try {
      committed = store.commit(lease, o.generation, request, record.plan, proof)
    } catch (error) {
      notifyRemote('lost')
      throw error
    } finally {
      o.proofs.release(proof)
    }
    if (!committed.ok) {
      if (committed.error.code === 'outcome-unknown') notifyRemote('lost')
      if (committed.error.code === 'capability-used' || committed.error.code === 'plan-mismatch'
        || (committed.error.code === 'authority-changed' && record.version.gen !== o.generation)) {
        dropPlan(connection, planId)
      }
      return committed
    }
    const receipt = committed.value
    recordCommitEffects(reconstruction, { gen: o.generation, kind: record.change.kind, document: toParsedDocument(document) })
    markBarrierCommitted(o.barriers, record.plan.id, request, receipt.rev)
    const committedPlan: CommittedPlan = { request, receipt: { ...receipt } }
    if (connection === o.selfConnection
      && submittingGuard?.kind === 'add'
      && mutation.kind === 'add'
      && mutation.reviveMemberId === null) {
      committedPlan.worktree = {
        origin: bound.value,
        addition: Object.freeze({
          memberId: mutation.memberId,
          path: mutation.candidatePath,
          addedAt: mutation.addedAt,
          incarnation: mutation.incarnation,
          access: mutation.access,
        }),
      }
    }
    o.committedPlans.set(record.plan.id, committedPlan)
    while (o.committedPlans.size > MAX_COMMITTED_PLANS) {
      const oldest = o.committedPlans.keys().next()
      if (oldest.done) break
      o.committedPlans.delete(oldest.value)
    }
    dropPlan(connection, planId)
    unanchored = true
    try {
      const highWater = store.identity.advanceHighWater({
        store: o.profile.store,
        gen: o.generation,
        rev: receipt.rev,
        receiptDigest: receipt.digest,
      })
      if (!highWater.ok) return pendingAnchor(request)
      unanchored = false
    } catch { return pendingAnchor(request) } finally {
      if (unanchored) notifyRemote('lost')
      else if (record.change.kind === 'remote-bind') notifyRemote('changed')
    }
    for (const barrier of verified) committedClosures.set(barrier, { actor: common.actor, receipt: { ...receipt } })
    if (connection === o.selfConnection
      && committedPlan.worktree !== undefined
      && submittingGuard?.kind === 'add'
      && submittingGuard.track !== undefined) {
      // Optional durable tracking runs here, inside the queue and after the
      // high-water mark, only while the exact origin still holds. It can
      // never roll back the committed root or block the receipt.
      try {
        if (worktreeGuardHold(submittingGuard).ok && lease.assertHeld().ok
          && !connection.closed
          && connection.origins.get(bound.value.session)?.origin === bound.value) {
          submittingGuard.track(committedPlan.worktree.addition, receipt.rev)
        }
      } catch { /* optional tracking can never roll back the committed root */ }
    }
    return ok(receipt)
  }

  async function doSubmit(
    connection: ConnectionState,
    planId: Id,
    token: Opaque,
    request: Id,
    b: Budget,
  ): Promise<Result<Receipt>> {
    const started = ready()
    if (!started.ok) return started
    if (typeof planId !== 'string' || planId.length === 0 || typeof token !== 'string' || token.length === 0
      || typeof request !== 'string' || request.length === 0) {
      return fail('invalid-ref', 'submit requires a plan id, confirmation token and request id')
    }
    const initial = connection.plans.get(planId)
    if (initial === undefined) {
      return runQueued([], () => missingPlanSubmit(connection, planId, token, request, b))
    }
    return runQueued(storeWide(initial.change) ? 'all' : [initial.key], async () => {
      const within = checkBudget(b)
      if (!within.ok) return within
      const record = connection.plans.get(planId)
      if (record === undefined) return missingPlanSubmit(connection, planId, token, request, b)
      return submitRecord(connection, record, planId, token, request, b)
    })
  }

  async function doReceipt(
    connection: ConnectionState,
    origin: Origin,
    request: Id,
    b: Budget,
  ): Promise<Result<Receipt | null>> {
    const started = ready()
    if (!started.ok) return started
    if (typeof request !== 'string' || request.length === 0) return fail('invalid-ref', 'a receipt query requires a request id')
    const bound = liveBoundOrigin(connection, origin)
    if (!bound.ok) return bound
    const key = keyOfOrigin(origin)
    return runQueued([key], async () => {
      const within = checkBudget(b)
      if (!within.ok) return within
      const store = o.store
      const lease = o.lease
      if (store === null || lease === null) return fail('authority-unavailable', 'the Authority Owner is not started')
      const live = recheckOrigin(connection, bound.value, b)
      if (!live.ok) return live
      let result = store.receipt(lease, bound.value.agent, request)
      if (!result.ok && result.error.code === 'request-conflict') {
        // Receipts are request-scoped inside one Store; a Host sharing the Profile may
        // query a request made by another connection of the same Authority. The stored
        // commit keeps the original actor binding.
        const commit = store.commitRecord(lease, request)
        if (commit.ok && commit.value !== null) result = store.receipt(lease, commit.value.actor, request)
      }
      if (!result.ok) return result
      return ok(result.value)
    })
  }

  async function doRegister(
    connection: ConnectionState,
    registration: HostRegistration,
    b: Budget,
  ): Promise<Result<U64>> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    if (registration.runtime.run !== connection.hostRun || registration.runtime.run !== connection.profile.run) {
      return fail('profile-mismatch', 'the registration run does not belong to this connection profile')
    }
    if (registration.runtime.bindingEpoch !== o.profile.bindingEpoch) {
      return fail('binding-stale', 'the registration binding epoch does not match the Profile binding epoch')
    }
    registration = structuredClone(registration)
    const prior = registrations.get(connection.hostRun)
    const acknowledgedVersion = prior?.record.version
    const runtime = o.runtimes.get(connection.hostRun)
    const unchangedBinding = prior?.connection === connection && prior.record.version === registration.version &&
      prior.record.bindingDigest === registration.binding
    if (unchangedBinding && (!runtime || canonicalJson(runtime) !== canonicalJson(registration.runtime))) {
      return fail('registration-changed', 'a changed runtime cannot retain the same binding')
    }
    // Reserve only changed keys when the same authenticated runtime keeps
    // its other domains. A pure renewal still touches its full declaration.
    const changed = unchangedBinding ? registration.domains.filter(domain => !prior.record.domains.some(old =>
      workspaceKeyEquals(old.key, domain.key) && old.scope === domain.scope && old.version === domain.version &&
      old.use === domain.use && routeSetEqual(old.routes, domain.routes))) : registration.domains
    // Only an explicit, unchanged full renewal can acknowledge a resume.
    // Capture its selection before queueing so delayed requests cannot adopt
    // a later resume or reopen a key as part of an unrelated extension.
    const renewing = unchangedBinding && !changed.length
      ? [...pending].filter(entry => entry.channel === prior.channel) : []
    const replacing = prior ? [] : [...pending].filter(entry => entry.run === connection.hostRun)
    const keys = renewing.length ? renewing.map(entry => entry.domain.key)
      : (changed.length ? changed : registration.domains).map(domain => domain.key)
    const available = () => !connection.closed && !draining.has(connection.hostRun) &&
      (!registrations.has(connection.hostRun) || registered(connection))
    return runQueued({ hostRun: connection.hostRun, keys }, async () => {
      const running = checkBudget(b)
      if (!running.ok) return running
      if (!available()) return registrationLost()
      if (!policyCurrent()) return policyChanged()
      // The receipt channel remains live for lookup and retirement only.
      if (unanchored) return pendingAnchor()
      // A queued replacement must not adopt a later loss decision, even
      // when its caller predicted the CAS. Re-read on a fresh attempt.
      if (!prior && [...pending].some(entry => entry.run === connection.hostRun && !replacing.includes(entry))) {
        return renewalRequired()
      }
      const held = pendingFor(keys)
      if ((prior && held.some(entry => !renewing.some(next => workspaceKeyEquals(next.domain.key, entry.domain.key)))) ||
        [...renewing, ...replacing].some(entry => !pending.has(entry))) return renewalRequired()
      const barrier = activeBarriersFor(o.barriers, keys)
      if (barrier.length > 0) {
        return fail('closing-required', 'a closing barrier holds an affected workspace key; registration cannot proceed', {
          missing: barrier.map(state => state.barrier.change),
        })
      }
      const store = o.store
      const lease = o.lease
      if (store === null || lease === null) return fail('authority-unavailable', 'the Authority Owner is not started')
      let recovered: LiveRegistration | undefined
      const result = await store.mutate(lease, o.generation, tx => {
        if (!available()) return registrationLost()
        if (!policyCurrent()) return policyChanged()
        if (unanchored) return pendingAnchor()
        if (tx.meta.gen !== o.generation || tx.meta.store !== o.profile.store
          || tx.meta.bindingEpoch !== o.profile.bindingEpoch || tx.meta.phase !== 'live') {
          return fail('authority-changed', 'the Store header is no longer live for this Authority term')
        }
        const existing = tx.readHostRun(registration.runtime.run)
        const planned = planRegistration({
          registration,
          renew: renewing.map(entry => entry.domain.scope),
          connectionHostRun: connection.hostRun,
          profile: connection.profile,
          meta: tx.meta,
          existing,
        })
        if (!planned.ok) return planned
        // The reserved keys and runtime check came from this exact live
        // registration. A queued renewal or partial retirement can advance
        // the CAS before this turn, even if the sender predicted that value.
        const liveVersion = existing?.phase === 'uncertain' ? undefined : existing?.version
        if (prior !== registrations.get(connection.hostRun) || liveVersion !== acknowledgedVersion) return registrationLost()
        if (planned.value.domains.some(domain => domain.version === planned.value.record.version &&
          !keys.some(key => workspaceKeyEquals(key, domain.key)))) return registrationLost()
        // A new channel has no authority over the former channel's pending
        // seals. It needs an independent inventory and a fresh binding before
        // *any* previously local domain can acquire a new version.
        if (!prior && existing?.phase === 'uncertain' && existing.domains.some(domain =>
          domain.routes.some(route => route.class === 'local'))) {
          const attempt = bindRegistration(connection, planned.value.record)
          const settled = replacing.map(entry => ({ scope: entry.domain.scope, barrier: entry.barrier,
            decision: entry.decision, revision: entry.revision, ...(entry.request && { request: entry.request }),
            ...(entry.unresumed && { receipt: entry.unresumed }) }))
          if (!matchesRecovery(attempt.peer, attempt.lookup, existing, registration, tx.meta.rev, settled) ||
            !available() || !policyCurrent()) return renewalRequired()
          recovered = attempt
        } else if (replacing.length || (!prior && held.length)) return renewalRequired()
        for (const entry of renewing) {
          const domain = existing?.domains.find(item => item.scope === entry.domain.scope)
          if (!runtime || !existing || !domain || domain.version !== entry.seal.version ||
            !verifyClosure(existing, domain, entry.seal, { kind: 'blocked', barrier: entry.barrier, recheck: {
              decision: entry.decision, revision: entry.revision, currentRev: tx.meta.rev, version: existing.version,
              capabilities: runtime.capabilities, capabilityEpoch: runtime.capabilityEpoch,
            } })) return renewalRequired()
        }
        tx.putHostRun(planned.value.record)
        return ok(planned.value.record)
      }, b)
      if (!result.ok) return result
      // Advance only the obligations covered by this durable replacement.
      // A lost reply will mark the new row uncertain and require a new check.
      for (const entry of [...renewing, ...replacing]) pending.delete(entry)
      const live = recovered ?? (unchangedBinding ? { ...prior, record: result.value } : bindRegistration(connection, result.value))
      if (!available()) {
        await markLost(connection.hostRun, result.value.version)
        return registrationLost()
      }
      registrations.set(connection.hostRun, live)
      o.runtimes.set(registration.runtime.run, cloneRuntime(registration.runtime))
      return ok(result.value.version)
    })
  }

  // A route label alone does not establish ordering. Only the controlled
  // all-grant entry has no independently usable local capability. The sender
  // checks its actual cleanup before it can send this frame. These digests
  // correlate that frame with our own complete durable roster, never grant
  // the authority to remove a row by themselves.
  const orderedInstallation = options.orderedInstallation
  function controlledRetirement(live: LiveRegistration, run: HostRunRecord, frame: HostRetirement): boolean {
    if (!orderedInstallation || frame.keys || !run.domains.length || run.domains.length !== frame.sealed.length ||
      run.phase === 'retired' || run.phase === 'uncertain' || run.lastGen !== o.generation ||
      live.channel !== live.peer.channel || live.peer.gen !== run.lastGen || live.peer.run !== run.run ||
      live.peer.bindingEpoch !== run.bindingEpoch || live.peer.bindingEpoch !== o.profile.bindingEpoch ||
      live.peer.profile !== o.profile.id || live.peer.store !== o.profile.store ||
      live.record.version !== run.version || live.peer.binding !== run.bindingDigest ||
      live.peer.install !== run.install || live.peer.processInstance !== run.processInstance ||
      !registered(live.connection)) return false
    try {
      const witness = orderedInstallation()
      if (!witness || witness.gen !== o.generation || witness.install !== run.install ||
        canonicalJson(witness.profile) !== canonicalJson(o.profile)) return false
      if (live.connection.role !== 'owner' || witness.phase !== 'disposed' ||
        witness.binding !== run.bindingDigest || run.run !== o.profile.run) return false
      if (witness.inactive && (witness.inactive.version !== run.version ||
        witness.inactive.processInstance !== run.processInstance || witness.inactive.roster !== rosterDigest(run))) return false
      const observed = { run: run.run, gen: run.lastGen, version: run.version, binding: run.bindingDigest,
        processInstance: run.processInstance, stopped: true, running: null, activation: 'inert', effective: null }
      if (!managedDomains(run)) return false
      for (const seal of frame.sealed) {
        const domain = run.domains.find(item => item.scope === seal.scope)
        if (!domain ||
          seal.entryClosed !== sha256Hex(canonicalJson({ observed, routes: domain.routes })) ||
          seal.copiesInvalidated !== sha256Hex(canonicalJson({ observed, scope: domain.scope, local: [] })) ||
          seal.queueDisposition !== sha256Hex(canonicalJson({ observed, domain, closed: true }))) return false
      }
      return frame.retirement === sha256Hex(canonicalJson({ observed, sealed: frame.sealed }))
    } catch { return false }
  }

  // The manager controls only the supervised, Authority-ordered grant
  // route. An independent local route, delegate or partial roster needs
  // separate Adapter evidence and is never cleared by process exit here.
  function managedDomains(row: HostRunRecord): boolean {
    return row.domains.length > 0 && row.domains.every(domain => domain.use === 'grant' &&
      domain.key.store === o.profile.store && domain.scope === sha256Hex(canonicalJson(domain.key)) &&
      domain.routes.length === 1 && domain.routes[0]!.id === 'authority.execution' && domain.routes[0]!.class === 'ordered')
  }

  const rosterDigest = (row: HostRunRecord) =>
    sha256Hex(canonicalJson([...row.domains].sort((a, b) => a.scope.localeCompare(b.scope))))

  function managerCurrent(command: ManagedExitCommand): boolean {
    const observer = orderedInstallation?.()
    return !!observer && !observer.inactive && observer.phase === 'serving' && command.run !== o.profile.run &&
      Number.isSafeInteger(command.pid) && command.pid > 0 &&
      command.owner === o.profile.run && observer.install === command.install &&
      canonicalJson(observer.profile) === canonicalJson(o.profile) && observer.gen === o.generation &&
      command.gen === o.generation && ready().ok && o.lease?.assertHeld().ok === true
  }

  function originalChannel(live: LiveRegistration, command: ManagedExitCommand): boolean {
    const transport = live.peer.transport
    if (!transport || transport !== authenticatedPeers.get(live.connection)) return false
    // Only this channel can correlate the kernel instance and transcript
    // with the PID of the original, still live supervised ChildProcess.
    const channels = [...o.channelList].filter(channel => channel.peer?.profile.run === command.run ||
      channel.peer?.processInstance === transport.processInstance)
    if (channels.length !== 1) return false
    const channel = channels[0]!
    if (!channel.peer || channel.generation !== o.generation || o.channels.get(channel) !== live.connection ||
      channel.peer.profile.run !== command.run || channel.peer.binding !== transport.binding ||
      channel.peer.processInstance !== transport.processInstance) return false
    const actual = options.managedPeer?.(channel.peer)
    return actual?.pid === command.pid && actual.binding === transport.binding &&
      actual.processInstance === transport.processInstance
  }

  const noLiveAgent = (run: Id, transport?: NonNullable<ClosurePeer['transport']>) =>
    !registrations.has(run) && !o.runtimes.has(run) &&
    ![...o.connections].some(connection => connection.hostRun === run) &&
    ![...o.channelList].some(channel => channel.peer?.profile.run === run ||
      (transport && channel.peer?.processInstance === transport.processInstance))

  async function managedExit(input: ManagedExitCommand): Promise<boolean> {
    const command = structuredClone(input)
    if (!managerCurrent(command)) return false
    const { run, phase } = command
    const store = o.store
    const lease = o.lease
    if (!store || !lease) return false
    const live = registrations.get(run)
    const exit = draining.get(run)
    if (phase === 'exited') {
      // The parent's ChildProcess close event and the Authority disconnect
      // are observed independently. Wait outside the queue for markLost.
      if (!exit || exit.consumed || canonicalJson({ ...command, phase: 'drain' }) !== canonicalJson(exit.authority)) return false
      exit.consumed = true
      const timeout = setTimeout(() => exit.lost.resolve(false), 5000)
      try { if (!await exit.lost.promise) return false } finally { clearTimeout(timeout) }
    } else if (phase !== 'empty' && phase !== 'drain') return false
    const b = { signal: AbortSignal.timeout(5000), deadlineMonoMs: performance.now() + 5000 }
    const keys = (live?.record ?? exit?.row)?.domains.map(domain => domain.key) ?? []
    const result = await runQueued({ hostRun: run, keys }, async () => {
      if (!managerCurrent(command) || activeBarriersFor(o.barriers, keys).length || pendingFor(keys).length) {
        return renewalRequired()
      }
      if (phase === 'empty') {
        if (command.version !== ZERO_U64 || command.roster !== sha256Hex(canonicalJson([])) ||
          exit || !noLiveAgent(run)) return registrationLost()
        const snapshot = store.snapshot(lease)
        return snapshot.ok && !snapshot.value.hostRuns.some(row => row.run === run) ? ok(true) : registrationLost()
      }
      const written = await store.mutate<HostRunRecord>(lease, o.generation, tx => {
        if (!managerCurrent(command) || tx.meta.gen !== o.generation || tx.meta.store !== o.profile.store ||
          tx.meta.bindingEpoch !== o.profile.bindingEpoch || tx.meta.phase !== 'live') return registrationLost()
        const row = tx.readHostRun(run)
        if (!row || row.lastGen !== o.generation || row.bindingEpoch !== o.profile.bindingEpoch ||
          row.install !== command.install || row.processInstance !== command.instance || row.bindingDigest !== command.binding ||
          row.retirementProof !== null || !managedDomains(row) || rosterDigest(row) !== command.roster) return registrationLost()
        if (phase === 'drain') {
          if (!live || !registered(live.connection) || live.connection.role !== 'follower' ||
            registrations.get(run) !== live || !originalChannel(live, command) || live.peer.profile !== o.profile.id ||
            live.peer.store !== o.profile.store || live.peer.gen !== command.gen || live.peer.run !== run ||
            live.peer.bindingEpoch !== row.bindingEpoch || live.peer.processInstance !== command.instance ||
            live.peer.install !== row.install || live.peer.binding !== row.bindingDigest ||
            live.record.version !== row.version || row.version !== command.version ||
            (row.phase !== 'held' && row.phase !== 'admitted') || draining.size >= MAX_STORE_REQUESTS ||
            [...o.connections].some(other => other.hostRun === run && other !== live.connection)) return registrationLost()
          // Advance only the registration CAS. A draining receipt is not a
          // retirement proof and never clears a domain version or a grant.
          const next = incrementVersion(row.version)
          if (!next.ok) return next
          const closing = { ...row, version: next.value, phase: 'draining' as const }
          tx.putHostRun(closing)
          return ok(closing)
        }
        if (!exit || draining.get(run) !== exit || !noLiveAgent(run, exit.transport) || row.phase !== 'uncertain') return registrationLost()
        const lost = incrementVersion(exit.row.version)
        if (!lost.ok || canonicalJson(row) !== canonicalJson({ ...exit.row, version: lost.value, phase: 'uncertain' })) {
          return registrationLost()
        }
        const next = incrementVersion(row.version)
        if (!next.ok) return next
        const retired = { ...row, version: next.value, phase: 'retired' as const, domains: [],
          retirementProof: sha256Hex(canonicalJson({ command, observed: row, transport: exit.transport })) }
        tx.putHostRun(retired)
        return ok(retired)
      }, b)
      if (!written.ok) return written
      if (phase === 'drain') {
        if (!live?.peer.transport || !registered(live.connection) || registrations.get(run) !== live) {
          // A withdrawal racing the write may only know the prior CAS.
          await markLost(run, written.value.version)
          return registrationLost()
        }
        live.record = written.value
        draining.set(run, { authority: command, row: written.value, channel: live.channel, transport: live.peer.transport,
          lost: Promise.withResolvers<boolean>(), consumed: false })
        o.runtimes.delete(run)
        // Keep the fence even if the original channel ceased to be unique
        // after the durable transition and before this acknowledgement.
        if (!originalChannel(live, command)) return registrationLost()
      } else draining.delete(run)
      return ok(true)
    })
    return result.ok
  }

  if (orderedInstallation) options.observeManagedExits?.(async command => {
    try { return await managedExit(command) } catch { return false }
  })

  async function doRetire(
    connection: ConnectionState,
    retirement: HostRetirement,
    b: Budget,
  ): Promise<Result<U64>> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    const store = o.store
    const lease = o.lease
    if (store === null || lease === null) return fail('authority-unavailable', 'the Authority Owner is not started')
    const existingPreview = registrations.get(connection.hostRun)?.record
    if (!existingPreview) return fail('registration-required', 'the host run is not registered and cannot be retired')
    if (!registered(connection)) return registrationLost()
    retirement = structuredClone(retirement)
    const keys = retirement.keys ?? existingPreview.domains.map(domain => domain.key)
    const scope: QueueScope = { hostRun: connection.hostRun, keys }
    return runQueued(scope, async () => {
      const running = checkBudget(b)
      if (!running.ok) return running
      const barrier = activeBarriersFor(o.barriers, keys)
      if (barrier.length > 0) {
        return fail('closing-required', 'a closing barrier holds an affected workspace key; retirement cannot proceed', {
          missing: barrier.map(state => state.barrier.change),
        })
      }
      const result = await store.mutate(lease, o.generation, tx => {
        if (!registered(connection)) return registrationLost()
        if (tx.meta.gen !== o.generation || tx.meta.store !== o.profile.store || tx.meta.bindingEpoch !== o.profile.bindingEpoch || tx.meta.phase !== 'live') {
          return fail('authority-changed', 'the Store header is no longer live for this Authority term')
        }
        const existing = tx.readHostRun(connection.hostRun)
        if (existing?.version !== existingPreview.version) return fail('stale-registration', 'the queued retirement roster changed')
        const planned = planRetirement({ retirement, connectionHostRun: connection.hostRun, existing })
        if (!planned.ok) return planned
        const live = registrations.get(connection.hostRun)!
        if (!controlledRetirement(live, existing, retirement)) {
          if (!retirement.sealed.length) return fail('retirement-incomplete', 'no independent retirement record')
          for (const seal of retirement.sealed) {
            const domain = existing.domains.find(candidate => candidate.scope === seal.scope)!
            if (!verifyClosure(existing, domain, seal, { kind: 'retire', version: existing.version, retirement: retirement.retirement })) {
              return fail('retirement-incomplete', 'the selected domain lacks a live Adapter retirement record')
            }
          }
        }
        if (!registered(connection)) return registrationLost()
        tx.putHostRun(planned.value)
        return ok(planned.value)
      }, b)
      if (!result.ok) return result
      for (const entry of pendingFor(keys)) {
        if (entry.channel === registrations.get(connection.hostRun)?.channel) pending.delete(entry)
      }
      if (result.value.phase === 'retired') {
        registrations.delete(connection.hostRun)
        o.runtimes.delete(connection.hostRun)
      } else if (registered(connection)) {
        registrations.get(connection.hostRun)!.record = result.value
      } else {
        await markLost(connection.hostRun, result.value.version)
        return registrationLost()
      }
      return ok(result.value.version)
    })
  }

  async function doBarrier(
    connection: ConnectionState,
    request: BarrierRequest,
    b: Budget,
  ): Promise<Result<'barrier-accepted'>> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    if (request.keys.length === 0) return fail('invalid-ref', 'a barrier must reserve at least one workspace key')
    request = structuredClone(request)
    return runQueued(request.keys, async () => {
      const running = checkBudget(b)
      if (!running.ok) return running
      const snapshot = fetchSnapshot()
      if (!snapshot.ok) return snapshot
      if (!registered(connection)) return registrationLost()
      if (pendingFor(request.keys).length || request.keys.some(key => unresolvedLocal(snapshot.value.hostRuns, key))) {
        return renewalRequired()
      }
      return acceptBarrier(o.barriers, {
        request,
        gen: o.generation,
        meta: snapshot.value.meta,
        hostRuns: snapshot.value.hostRuns,
        connectionHostRun: connection.hostRun,
        channelId: registrations.get(connection.hostRun)!.channel,
      })
    })
  }

  async function doBlocked(
    connection: ConnectionState,
    request: BlockedRequest,
    b: Budget,
  ): Promise<Result<'block-recorded'>> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    request = structuredClone(request)
    const existing = o.barriers.states.find(state =>
      state.barrier.change === request.change && state.barrier.binding === request.binding)
    const scope: QueueScope = existing !== undefined && existing.keys.length > 0 ? existing.keys : 'all'
    return runQueued(scope, async () => {
      const running = checkBudget(b)
      if (!running.ok) return running
      const snapshot = fetchSnapshot()
      if (!snapshot.ok) return snapshot
      if (!registered(connection)) return registrationLost()
      return recordBlocked(o.barriers, {
        verifyClosure,
        channelId: registrations.get(connection.hostRun)!.channel,
        request,
        gen: o.generation,
        hostRuns: snapshot.value.hostRuns,
        connectionHostRun: connection.hostRun,
      })
    })
  }

  async function doResume(
    connection: ConnectionState,
    request: ResumeRequest,
    b: Budget,
  ): Promise<Result<U64>> {
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    request = structuredClone(request)
    const existing = o.barriers.states.find(state =>
      state.barrier.change === request.change && state.barrier.binding === request.binding)
    const scope: QueueScope = existing ? { hostRun: connection.hostRun, keys: existing.keys } : 'all'
    return runQueued(scope, async () => {
      const running = checkBudget(b)
      if (!running.ok) return running
      const snapshot = fetchSnapshot()
      if (!snapshot.ok) return snapshot
      const store = o.store
      const lease = o.lease
      if (store === null || lease === null) return fail('authority-unavailable', 'the Authority Owner is not started')
      if (!registered(connection)) return registrationLost()
      const live = registrations.get(connection.hostRun)!
      return resumeBarrier(o.barriers, {
        request,
        gen: o.generation,
        meta: snapshot.value.meta,
        hostRuns: snapshot.value.hostRuns,
        channelId: live.channel,
        commitRecord: (requestId: Id) => store.commitRecord(lease, requestId),
        beforeRelease(state, revision) {
          const run = snapshot.value.hostRuns.find(row => row.run === connection.hostRun)
          if (!run || run.version !== live.record.version || run.lastGen !== o.generation ||
            run.bindingDigest !== live.peer.binding || run.phase === 'uncertain' || run.phase === 'retired') return registrationLost()
          const closed: PendingRenewal[] = []
          for (const domain of run.domains) {
            if (!state.keys.some(key => workspaceKeyEquals(key, domain.key)) ||
              !domain.routes.some(route => route.class === 'local')) continue
            const seal = state.seals.find(item => item.scope === domain.scope)
            if (!seal) {
              // A lost blocked frame is not proof that closure never started.
              if (state.status !== 'accepted' || !live.lookup ||
                !confirmsUnstartedClose(live.peer, live.lookup, domain, state.barrier)) return renewalRequired()
              continue
            }
            if (seal.version !== domain.version ||
              !verifyClosure(run, domain, seal, { kind: 'blocked', barrier: state.barrier })) return renewalRequired()
            closed.push({ run: run.run, channel: live.channel, domain, seal, barrier: state.barrier,
              decision: request.decision, revision, request: state.committedRequest })
          }
          if (!registered(connection)) return registrationLost()
          for (const entry of closed) pending.add(entry)
          return ok(true)
        },
      })
    })
  }

  async function doCancel(connection: ConnectionState, original: Id, b: Budget): Promise<Result<'cancelled'>> {
    const started = ready()
    if (!started.ok) {
      // The installer may lose its writer exclusion while awaiting the
      // decision. Discard only this unapproved, connection-local proposal.
      // Never open the Store or infer a commit while the medium is lost.
      const proposal = connection.plans.get(original)
      if (started.error.code !== 'legacy-writer-not-isolated' || connection !== o.selfConnection ||
        proposal?.change.kind !== 'migrate' || proposal.binding || proposal.token || proposal.committed) return started
      const within = checkBudget(b)
      if (!within.ok) return within
      dropPlan(connection, original)
      return ok('cancelled')
    }
    if (typeof original !== 'string' || original.length === 0) return fail('invalid-ref', 'cancel requires a plan id')
    const initial = connection.plans.get(original)
    if (initial === undefined) {
      if (o.committedPlans.has(original)) return fail('already-committed', 'the plan was already committed')
      const store = o.store
      const lease = o.lease
      if (store !== null && lease !== null) {
        const committed = store.commitRecord(lease, original)
        if (committed.ok && committed.value !== null) return fail('already-committed', 'the request was already committed')
      }
      return fail('not-found', 'no pending plan matches the cancel reference')
    }
    return runQueued(storeWide(initial.change) ? 'all' : [initial.key], async () => {
      const within = checkBudget(b)
      if (!within.ok) return within
      const record = connection.plans.get(original)
      if (record === undefined) {
        if (o.committedPlans.has(original)) return fail('already-committed', 'the plan was already committed')
        return fail('not-found', 'no pending plan matches the cancel reference')
      }
      dropPlan(connection, original)
      return ok('cancelled')
    })
  }

  async function doAdmit<T>(
    connection: ConnectionState, request: Invocation, b: Budget,
    project: (facts: AdmissionFacts) => Result<T>, currentHost?: (record: HostRunRecord) => boolean,
  ): Task<T> {
    const invocation = structuredClone(request)
    const started = ready()
    if (!started.ok) return started
    const within = checkBudget(b)
    if (!within.ok) return within
    const originResult = resolveLiveOrigin(connection, invocation.origin)
    if (!originResult.ok) return originResult
    const origin = originResult.value
    if (origin.hostRun !== connection.hostRun) return fail('session-stale', 'the invocation origin belongs to another Host run')
    if (origin.key.store !== o.profile.store) return fail('store-mismatch', 'the invocation origin belongs to another Store')
    const key = keyOfOrigin(origin)
    return runQueued([key], async () => {
      const running = checkBudget(b)
      if (!running.ok) return running
      const snapshot = fetchSnapshot()
      if (!snapshot.ok) return snapshot
      const { meta, hostRuns } = snapshot.value
      const reconstruction = o.reconstruction
      if (reconstruction === null) return fail('authority-unavailable', 'the Authority Owner is not started')
      const decorated = decorateAggregates(snapshot.value.aggregates, reconstruction)
      const keyAggregates = decorated
        .filter(aggregate => workspaceKeyEquals(aggregate.aggregate.membership.key, key))
        .sort((left, right) => left.aggregate.membership.position - right.aggregate.membership.position)
      const observationsResult = await observeAggregates(keyAggregates, b)
      if (!observationsResult.ok) return observationsResult
      const live = recheckBinding(connection, origin, b)
      if (!live.ok) return live
      const primary = primaryDirectory(key)
      if (!primary.ok) return primary
      const classified = classifyFor(keyAggregates, key, observationsResult.value, primary.value)
      const hostRun = hostRuns.find(run => run.run === origin.hostRun)
      const runtime = registered(connection) ? o.runtimes.get(origin.hostRun) : undefined
      if (hostRun === undefined || runtime === undefined) {
        return fail('registration-required', 'the host run must be registered in the current Authority generation before admission')
      }
      if (pendingFor([key]).length || unresolvedLocal(hostRuns, key)) return renewalRequired()
      const barriers = activeBarriersFor(o.barriers, [key])
      if (currentHost && !currentHost(hostRun)) return registrationLost()
      const admission = evaluateAdmissionFacts({
        remoteGrants: snapshot.value.remoteGrants,
        invocation,
        origin,
        key,
        meta,
        hostRun,
        hostRuns,
        runtime,
        declaredRuntimes: o.runtimes,
        aggregates: keyAggregates.map(aggregate => aggregate.aggregate),
        classified,
        state: reconstruction,
        barriers,
        gen: o.generation,
      })
      if (!admission.ok) return admission
      const projected = project(admission.value)
      if (!projected.ok) return projected
      if (hostRun.phase === 'held') {
        const store = o.store
        const lease = o.lease
        if (store === null || lease === null) return fail('authority-unavailable', 'the Authority Owner is not started')
        const flipped = await store.mutate(lease, o.generation, tx => {
          if (!registered(connection)) return registrationLost()
          if (tx.meta.gen !== o.generation || tx.meta.store !== o.profile.store || tx.meta.bindingEpoch !== o.profile.bindingEpoch || tx.meta.phase !== 'live') {
            return fail('authority-changed', 'the Store header is no longer live for this Authority term')
          }
          const current = tx.readHostRun(hostRun.run)
          if (current === null || current.version !== registrations.get(hostRun.run)?.record.version ||
            current.bindingDigest === null || current.bindingDigest !== hostRun.bindingDigest ||
            current.lastGen !== hostRun.lastGen || stampVersion(current, key) !== stampVersion(hostRun, key) ||
            (current.phase !== 'held' && current.phase !== 'admitted')) {
            return fail('registration-changed', 'the host run registration changed during admission; retry the invocation')
          }
          if (currentHost && !currentHost(current)) return registrationLost()
          if (current.phase === 'held') tx.putHostRun(admittedHostRun(current))
          return ok(true)
        }, b)
        if (!flipped.ok) return flipped
      }
      if (currentHost && !currentHost(hostRun)) return registrationLost()
      const current = recheckBinding(connection, origin, b)
      return current.ok ? projected : current
    })
  }

  function doExecution(connection: ConnectionState, request: Invocation, b: Budget): Task<ExecutionProjection> {
    if (request.env.kind !== 'local') return Promise.resolve(fail('invalid-ref', 'execution projection requires a local invocation'))
    return doAdmit(connection, request, b, facts => {
      const { origin, invocation, admission } = facts
      const binding = sha256Hex(canonicalJson({ domain: 'execution-v1', snapshot: admission.snapshot, origin, invocation }))
      return parseExecutionProjection({ ...facts, kind: 'execution', binding })
    })
  }

  // A channel transcript and a Host registration describe different identities.
  // Resolve both from the original objects. A caller-supplied process or binding
  // digest cannot substitute for the supervised attachment.
  function servingManagedHost(connection: ConnectionState, context: Omit<SshContext, 'invocation' | 'channel' | 'requestId'>, run: HostRunRecord): boolean {
    try {
      const witness = orderedInstallation?.()
      const { runtime, origin, domain } = context
      if (!witness || witness.inactive || witness.phase !== 'serving' || witness.gen !== context.gen ||
        witness.install !== runtime.install || canonicalJson(witness.profile) !== canonicalJson(o.profile) ||
        context.gen !== o.generation || run.lastGen !== context.gen || run.run !== runtime.run ||
        run.bindingDigest !== context.binding || run.install !== runtime.install || run.bindingEpoch !== runtime.bindingEpoch ||
        run.processInstance !== runtime.processInstance || !managedDomains(run) ||
        !run.domains.some(d => canonicalJson(d) === canonicalJson(domain))) return false
      if (connection.role === 'owner') {
        if (connection !== o.selfConnection || witness.binding !== context.binding) return false
      } else {
        const channel = [...o.channelList].find(c => o.channels.get(c) === connection)
        const peer = channel?.peer
        const original = authenticatedPeers.get(connection)
        if (!channel || !peer || !original || channel.generation !== context.gen ||
          canonicalJson(peer.profile) !== canonicalJson(context.profile) || original.binding !== peer.binding ||
          original.processInstance !== peer.processInstance) return false
        const actual = options.managedPeer?.(peer)
        if (!actual || !Number.isSafeInteger(actual.pid) || actual.pid < 1 || actual.binding !== original.binding ||
          actual.processInstance !== original.processInstance || channel.peer !== peer || o.channels.get(channel) !== connection) return false
      }
      const bound = connection.origins.get(origin.session)
      const live = registrations.get(origin.hostRun)
      return !!live && registered(connection) && live.record.bindingDigest === context.binding &&
        live.record.domains.some(d => canonicalJson(d) === canonicalJson(domain)) &&
        bound?.origin === origin && bound.version === context.originVersion &&
        canonicalJson(o.runtimes.get(runtime.run)) === canonicalJson(runtime) && o.lease?.assertHeld().ok === true
    } catch { return false }
  }

  // The operation id is independent of the transport's request id. Reservation
  // precedes the first await and is never cleared to retry an unknown result.
  const sshCalls = new Set<string>()
  async function doSsh<T>(
    connection: ConnectionState, requestId: Id, request: Invocation, b: Budget,
    consume: (evidence: SshEvidence, context: SshContext) => Result<T>,
  ): Task<T> {
    const parsed = parseSshInvocation(request)
    if (!parsed.ok) return parsed
    const invocation = parsed.value
    const origin = resolveLiveOrigin(connection, invocation.origin)
    if (!origin.ok) return origin
    const run = registrations.get(connection.hostRun)?.record
    const runtime = o.runtimes.get(connection.hostRun)
    const domain = run?.domains.find(d => workspaceKeyEquals(d.key, origin.value.key))
    if (!run?.bindingDigest || !domain || !runtime || !registered(connection)) return registrationLost()
    const context: SshContext = {
      invocation, origin: origin.value, originVersion: connection.origins.get(origin.value.session)!.version,
      channel: connection.id, requestId, profile: connection.profile, gen: o.generation,
      runtime, binding: run.bindingDigest, domain,
    }
    const current = (record = run) => {
      try {
        return servingManagedHost(connection, context, record) && canonicalJson(request) === canonicalJson(invocation)
      } catch { return false }
    }
    if (!current()) return registrationLost()
    // Only the reservation key folds hex case. Keep the exact UUID on the wire and in the snapshot.
    const reservation = invocation.call.toLowerCase()
    if (sshCalls.has(reservation)) return fail('replay-rejected', 'the SSH call was already submitted')
    sshCalls.add(reservation)
    const result = await doAdmit(connection, invocation, b, facts =>
      buildSshEvidence(context, facts.admission, facts.rows), current)
    if (!result.ok) return result
    if (!current()) return registrationLost()
    const valid = recheckBinding(connection, context.origin, b)
    return valid.ok ? consume(result.value, context) : valid
  }

  type Dispatched = { ok: true; value: WireValue } | { ok: false; error: Denial; outcome: WireOutcome }

  function dispatched<T>(result: Result<T>, map: (value: T) => WireValue): Dispatched {
    if (!result.ok) {
      return { ok: false, error: result.error, outcome: result.error.code === 'outcome-unknown' ? 'unknown' : 'none' }
    }
    return { ok: true, value: map(result.value) }
  }

  async function dispatchRequest(connection: ConnectionState, request: WireRequest, b: Budget): Promise<Dispatched> {
    switch (request.op) {
      case 'refresh': {
        const origin = resolveLiveOrigin(connection, request.origin)
        if (!origin.ok) return { ok: false, error: origin.error, outcome: 'none' }
        return dispatched(await doReadView(connection, origin.value, b), value => value)
      }
      case 'remote-grants': return dispatched(await readRemoteGrants(connection, request.origin, b), value => value)
      case 'worktree-reminders':
        return dispatched(await doReminders(connection, request.origin, b, request.reminder), value => value)
      case 'management': {
        const origin = resolveLiveOrigin(connection, request.origin)
        if (!origin.ok) return { ok: false, error: origin.error, outcome: 'none' }
        return dispatched(await doReadView(connection, origin.value, b, true), value => value)
      }
      case 'list': {
        const origin = resolveLiveOrigin(connection, request.origin)
        if (!origin.ok) return { ok: false, error: origin.error, outcome: 'none' }
        return dispatched(await doReadView(connection, origin.value, b), value => value)
      }
      case 'plan':
        return dispatched(await doPropose(connection, request.change, request.origin, b), value => value)
      case 'confirm':
        return dispatched(await doApprove(connection, request.plan, request.interaction, b), value => value)
      case 'commit':
        return dispatched(await doSubmit(connection, request.plan, request.token, request.request, b), value => value)
      case 'receipt': {
        const origin = resolveLiveOrigin(connection, request.origin)
        if (!origin.ok) return { ok: false, error: origin.error, outcome: 'none' }
        return dispatched(await doReceipt(connection, origin.value, request.request, b), value => value)
      }
      case 'admit':
        return dispatched(await doAdmit(connection, request.invocation, b, facts => ok(facts.admission)), value => value)
      case 'execution':
        return dispatched(await doExecution(connection, request.invocation, b), value => value)
      case 'ssh':
        return dispatched(await sshResult(() => doSsh(connection, request.requestId, request.invocation, b, proof => ok(proof))),
          value => value)
      case 'register':
        return dispatched(await doRegister(connection, request.registration, b), value => value)
      case 'retire':
        return dispatched(await doRetire(connection, request.retirement, b), value => value)
      case 'barrier':
        return dispatched(await doBarrier(connection, request.barrier, b), value => value)
      case 'blocked':
        return dispatched(await doBlocked(connection, request.blocked, b), value => value)
      case 'resume':
        return dispatched(await doResume(connection, request.resume, b), value => value)
      case 'cancel':
        return dispatched(await doCancel(connection, request.original, b), value => value)
      case 'bind-origin':
        return dispatched(doBindOrigin(connection, request.origin, b), value => value)
      case 'unbind-origin':
        return dispatched(doUnbindOrigin(connection, request.origin, b), value => value)
      case 'bind-candidate':
        return dispatched(doBindCandidate(connection, request.path, b), value => value)
      case 'bind-edit':
        return dispatched(doBindEdit(connection, request.edit, b), value => value)
      case 'bind-selection':
        return dispatched(doBindSelection(connection, request.selection, b), value => value)
      case 'bind-interaction':
        return dispatched(doBindInteraction(connection, request.plan, b), value => value)
    }
  }

  function nextReplySequence(connection: ConnectionState): U64 {
    const current = connection.nextReplySeq
    const next = nextU64(current)
    if (next.ok) connection.nextReplySeq = next.value
    return current
  }

  function replyRemainingMs(handlerBudget: Budget, requestRemainingMs: number): number {
    const effective = narrowBudget(handlerBudget, requestRemainingMs)
    const remaining = Math.floor(effective.deadlineMonoMs - performance.now())
    if (!Number.isFinite(remaining)) return requestRemainingMs
    return Math.max(0, Math.min(MAX_CONTROL_REMAINING_MS, remaining))
  }

  function encodeReply(
    connection: ConnectionState | null,
    request: WireRequest,
    seq: U64,
    remainingMs: number,
    body: { ok: true; revision: U64; value: WireValue } | { ok: false; revision: U64; error: Denial; outcome: WireOutcome },
  ): Reply {
    const base: WireEnvelope = {
      v: 2,
      channel: connection !== null ? connection.id : request.channel,
      seq,
      requestId: request.requestId,
      op: request.op,
      profile: o.profile.id,
      store: o.profile.store,
      bindingEpoch: o.profile.bindingEpoch,
      gen: o.generation,
      hostRun: connection !== null ? connection.hostRun : request.hostRun,
      remainingMs,
    }
    const reply: WireReply = body.ok
      ? { ...base, ok: true, revision: body.revision, value: body.value }
      : { ...base, ok: false, revision: body.revision, error: body.error, outcome: body.outcome }
    return encodeWireReply(reply)
  }

  function okReply(connection: ConnectionState, request: WireRequest, value: WireValue, handlerBudget: Budget): Reply {
    const seq = nextReplySequence(connection)
    return encodeReply(connection, request, seq, replyRemainingMs(handlerBudget, request.remainingMs), {
      ok: true,
      revision: request.op === 'management' && typeof value === 'object' && value && 'kind' in value && value.kind === 'management'
        ? value.version.rev
        : (request.op === 'execution' || request.op === 'ssh') && typeof value === 'object' && value &&
          'kind' in value && value.kind === request.op
          ? value.admission.stamps[0]!.rev : currentRevision(),
      value,
    })
  }

  function errorReply(
    connection: ConnectionState | null,
    request: WireRequest,
    error: Denial,
    outcome: WireOutcome,
    handlerBudget: Budget,
  ): Reply {
    const seq = connection === null ? ('1' as U64) : nextReplySequence(connection)
    return encodeReply(connection, request, seq, replyRemainingMs(handlerBudget, request.remainingMs), {
      ok: false,
      revision: currentRevision(),
      error,
      outcome,
    })
  }

  function fallbackReply(channel: Channel, connection: ConnectionState | null, msg: Request, error: Denial): Reply {
    const raw: unknown = msg.body
    let op: AuthorityOp = 'refresh'
    let channelId: Id = connection?.id ?? ('unknown-channel' as Id)
    let requestId: Id = msg.id
    let hostRun: Id = connection?.hostRun ?? o.profile.run
    let seq: U64 = '1' as U64
    if (connection !== null) seq = nextReplySequence(connection)
    if (isRecordValue(raw)) {
      if (typeof raw.op === 'string' && isAuthorityOp(raw.op)) op = raw.op
      if (connection === null && typeof raw.channel === 'string' && raw.channel.length > 0) channelId = raw.channel as Id
      if (typeof raw.requestId === 'string' && raw.requestId.length > 0) requestId = raw.requestId as Id
      if (connection === null && typeof raw.hostRun === 'string' && raw.hostRun.length > 0) hostRun = raw.hostRun as Id
    }
    const reply: WireReply = {
      v: WIRE_VERSION,
      channel: channelId,
      seq,
      requestId,
      op,
      profile: o.profile.id,
      store: o.profile.store,
      bindingEpoch: o.profile.bindingEpoch,
      gen: o.generation,
      hostRun,
      remainingMs: 0,
      ok: false,
      revision: currentRevision(),
      error,
      outcome: 'none',
    }
    return encodeWireReply(reply)
  }

  async function handleWireRequest(channel: Channel, msg: Request, handlerBudget: Budget): Promise<Reply> {
    if (o.disposing || !o.started) {
      return fallbackReply(channel, o.channels.get(channel) ?? null, msg, denial('authority-unavailable', 'the Authority Owner is shutting down'))
    }
    if (o.inFlight >= MAX_STORE_REQUESTS) {
      return fallbackReply(channel, o.channels.get(channel) ?? null, msg, denial('queue-overflow', 'the Store request budget is exhausted'))
    }
    o.inFlight += 1
    try {
      let connection = o.channels.get(channel) ?? null
      const parsed = parseWireRequest(msg.body)
      if (!parsed.ok) return fallbackReply(channel, connection, msg, parsed.error)
      const request = parsed.value
      if (msg.id !== request.requestId || msg.kind !== request.op) {
        return fallbackReply(channel, connection, msg, denial('peer-rejected', 'the transport request id/kind does not match the wire envelope'))
      }
      if (request.profile !== o.profile.id) {
        return errorReply(connection, request, denial('profile-mismatch', 'the request profile does not match this Authority'), 'none', handlerBudget)
      }
      if (request.store !== o.profile.store) {
        return errorReply(connection, request, denial('store-mismatch', 'the request Store does not match this Authority'), 'none', handlerBudget)
      }
      if (request.bindingEpoch !== o.profile.bindingEpoch) {
        return errorReply(connection, request, denial('binding-stale', 'the request binding epoch does not match this Authority'), 'none', handlerBudget)
      }
      if (request.gen !== o.generation) {
        return errorReply(connection, request, denial('authority-changed', 'the request belongs to an older Authority generation'), 'none', handlerBudget)
      }
      if (connection === null) {
        const peer = channel.peer
        if (peer !== undefined) {
          if (peer.profile.id !== o.profile.id || peer.profile.store !== o.profile.store
            || peer.profile.bindingEpoch !== o.profile.bindingEpoch || peer.profile.anchor !== o.profile.anchor) {
            return errorReply(null, request, denial('profile-mismatch', 'the authenticated peer profile does not match this Authority'), 'none', handlerBudget)
          }
          if (peer.profile.run !== request.hostRun) {
            return errorReply(null, request, denial('session-stale', 'the request host run does not match the authenticated peer'), 'none', handlerBudget)
          }
        }
        connection = createConnectionState({
          id: request.channel,
          role: 'follower',
          profile: { ...o.profile, run: request.hostRun },
          hostRun: request.hostRun,
        })
        if (peer) authenticatedPeers.set(connection, Object.freeze({
          binding: peer.binding, processInstance: peer.processInstance,
        }))
        o.connections.add(connection)
        o.channels.set(channel, connection)
      } else {
        if (request.channel !== connection.id) {
          return errorReply(connection, request, denial('peer-rejected', 'the request channel does not match the connection'), 'none', handlerBudget)
        }
        if (request.hostRun !== connection.hostRun) {
          return errorReply(connection, request, denial('session-stale', 'the request host run does not match the connection'), 'none', handlerBudget)
        }
      }
      const expectedSeq = connection.nextRequestSeq
      if (request.seq !== expectedSeq) {
        const older = BigInt(request.seq) < BigInt(expectedSeq)
        const reply = errorReply(
          connection,
          request,
          denial('replay-rejected', older ? 'a duplicate or older request sequence was replayed' : 'a request sequence gap was detected'),
          'none',
          handlerBudget,
        )
        if (!older) void channel.dispose()
        return reply
      }
      const advanced = nextU64(expectedSeq)
      if (advanced.ok) connection.nextRequestSeq = advanced.value
      if (connection.seenRequests.has(request.requestId)) {
        return errorReply(connection, request, denial('replay-rejected', 'a duplicate request id was replayed on this connection'), 'none', handlerBudget)
      }
      connection.seenRequests.add(request.requestId)
      const effective = narrowBudget(handlerBudget, request.remainingMs)
      const result = await dispatchRequest(connection, request, effective)
      if (result.ok) return okReply(connection, request, result.value, handlerBudget)
      return errorReply(connection, request, result.error, result.outcome, handlerBudget)
    } finally {
      o.inFlight -= 1
    }
  }

  function cleanupChannel(channel: Channel): void {
    o.channelList.delete(channel)
    const connection = o.channels.get(channel)
    if (connection === undefined) return
    connection.closed = true
    withdrawRegistration(connection)
    for (const planId of [...connection.plans.keys()]) dropPlan(connection, planId)
    connection.tokens.clear()
    connection.interactions.clear()
    connection.candidateRefs.clear()
    connection.editRefs.clear()
    connection.selectionRefs.clear()
    connection.origins.clear()
    connection.tombstones.clear()
    o.connections.delete(connection)
    o.channels.delete(channel)
  }

  function handleAcceptedChannel(channel: Channel): void {
    o.channelList.add(channel)
    const handler = async (msg: Request, budget: Budget) => {
      try {
        return ok(await handleWireRequest(channel, msg, budget))
      } catch (error) {
        return fail('authority-unavailable', 'the request handler failed: ' + messageOf(error))
      }
    }
    if (typeof channel.serve !== 'function') {
      void channel.dispose()
      return
    }
    try {
      channel.serve(handler)
    } catch (error) {
      void messageOf(error)
      void channel.dispose()
      return
    }
    void channel.closed.then(
      () => {
        cleanupChannel(channel)
      },
      () => {
        cleanupChannel(channel)
      },
    )
  }

  function matchesCachedPlan(connection: ConnectionState, plan: Plan): Result<true> {
    if (typeof plan !== 'object' || plan === null || typeof plan.id !== 'string' || plan.id.length === 0) {
      return fail('capability-invalid', 'the plan must carry a non-empty plan id')
    }
    const record = connection.plans.get(plan.id)
    if (record === undefined) {
      if (o.committedPlans.has(plan.id)) return fail('already-committed', 'the plan was already committed')
      return fail('plan-not-found', 'the plan is not known on this connection')
    }
    if (record.plan.digest !== plan.digest || !sameStamp(record.plan.version, plan.version)
      || record.plan.summary.length !== plan.summary.length
      || !record.plan.summary.every((line, index) => line === plan.summary[index])) {
      return fail('plan-mismatch', 'the presented plan differs from the proposed plan')
    }
    return ok(true)
  }

  function resetSelfConnection(): void {
    const current = o.selfConnection
    for (const planId of [...current.plans.keys()]) dropPlan(current, planId)
    current.tokens.clear()
    current.interactions.clear()
    current.candidateRefs.clear()
    current.editRefs.clear()
    current.selectionRefs.clear()
    current.origins.clear()
    current.tombstones.clear()
    current.closed = true
    notifyRemote('lost')
    withdrawRegistration(current)
    o.selfConnection = createConnectionState({
      id: asId('owner-self:' + profile.id + ':' + profile.run),
      role: 'owner',
      profile,
      hostRun: profile.run,
    })
  }

  const facade: AuthorityControlFacade = {
    role: 'owner',
    get generation(): U64 {
      return o.generation
    },
    propose: (change: Change, b: Budget) => doPropose(o.selfConnection, change, null, b),
    approve: (planId: Id, interaction: Opaque, b: Budget) => doApprove(o.selfConnection, planId, interaction, b),
    submit: (planId: Id, token: Opaque, request: Id, b: Budget) => doSubmit(o.selfConnection, planId, token, request, b),
    management: (origin, b) => doReadView(o.selfConnection, origin, b, true),
    list: (origin: Origin, b: Budget) => doReadView(o.selfConnection, origin, b),
    refresh: (origin: Origin, b: Budget) => doReadView(o.selfConnection, origin, b),
    receipt: (origin: Origin, request: Id, b: Budget) => doReceipt(o.selfConnection, origin, request, b),
    matchesPlan: (plan: Plan) => matchesCachedPlan(o.selfConnection, plan),
    admit: (invocation, b) => doAdmit(o.selfConnection, invocation, b, facts => ok(facts.admission)),
    admitExecution: (invocation, b) => doExecution(o.selfConnection, invocation, b),
    async admitSsh(invocation, b) {
      if (this !== facade) return registrationLost()
      return sshResult(() => doSsh(o.selfConnection, o.newId(), invocation,
        narrowBudget(b, MAX_CONTROL_REMAINING_MS), verifySshEvidence))
    },
    register: (registration: HostRegistration, b: Budget) => doRegister(o.selfConnection, registration, b),
    retire: (retirement: HostRetirement, b: Budget) => doRetire(o.selfConnection, retirement, b),
    barrier: (request: BarrierRequest, b: Budget) => doBarrier(o.selfConnection, request, b),
    blocked: (request: BlockedRequest, b: Budget) => doBlocked(o.selfConnection, request, b),
    resume: (request: ResumeRequest, b: Budget) => doResume(o.selfConnection, request, b),
    cancel: (original: Id, b: Budget) => doCancel(o.selfConnection, original, b),
    bindCandidate: (path: string, b: Budget) => Promise.resolve(doBindCandidate(o.selfConnection, path, b)),
    bindEdit: (edit: RootEdit, b: Budget) => Promise.resolve(doBindEdit(o.selfConnection, edit, b)),
    readRemoteGrants: (origin, b) => readRemoteGrants(o.selfConnection, origin, b),
    bindSelection: (selection: BoundSelection, b: Budget) => Promise.resolve(doBindSelection(o.selfConnection, selection, b)),
    bindInteraction: (planId: Id, b: Budget) => Promise.resolve(doBindInteraction(o.selfConnection, planId, b)),
    bindOrigin: (origin: Origin, b: Budget) => Promise.resolve(doBindOrigin(o.selfConnection, origin, b)),
    unbindOrigin: async (originRef, b) => {
      const result = doUnbindOrigin(o.selfConnection, originRef, b)
      if (!result.ok && result.error.code !== 'invalid-ref') resetSelfConnection()
      return result
    },
    disconnect: async (): Promise<void> => {
      resetSelfConnection()
    },
  }

  Object.defineProperty(facade, 'admitSsh', { enumerable: false, configurable: false, writable: false })

  // Only failed rollback poisons this instance. Keep raw exceptions local to disposal.
  const startupFailures: unknown[] = []

  const shuttingDown = () => fail('authority-unavailable', 'the Authority Owner is shutting down')

  async function doStart(b: Budget, cause: { error?: unknown }): Promise<Result<{ gen: U64 }>> {
    const config = configCheck()
    if (config !== null) return { ok: false, error: config }
    const within = checkBudget(b)
    if (!within.ok) return within
    let lease: Lease | null = null
    let store: AuthorityStore | null = null
    try {
      if (o.disposing) return shuttingDown()
      const acquired = await options.leaseProvider.acquire(profile, b)
      if (!acquired.ok) return acquired
      lease = acquired.value
      if (o.disposing) return shuttingDown()
      if (lease.store !== profile.store) return fail('store-mismatch', 'the acquired lease belongs to another Store')
      let opened: Result<AuthorityStore>
      try {
        opened = await options.openStore(proof => options.proofs.resolve(proof), lease)
      } catch (error) {
        cause.error = error
        return fail('store-unavailable', 'opening the Store failed')
      }
      if (!opened.ok) return opened
      store = opened.value
      if (o.disposing) return shuttingDown()
      if (store.store !== profile.store) return fail('store-mismatch', 'the opened Store does not match the Profile Store')
      const binding = activeBinding(store)
      if (!binding.ok) return binding
      const prior = store.info(lease)
      if (!prior.ok) return prior
      if (prior.value.bindingEpoch !== profile.bindingEpoch) return fail('binding-stale', 'Store epoch changed before recovery')
      if (o.disposing) return shuttingDown()
      const recovered = await store.recover(lease, b)
      if (!recovered.ok) return recovered
      if (o.disposing) return shuttingDown()
      const gen = recovered.value.gen
      const info = store.info(lease)
      if (!info.ok) return info
      if (info.value.store !== profile.store) return fail('store-mismatch', 'the Store header belongs to another Store')
      if (info.value.bindingEpoch !== profile.bindingEpoch) return fail('binding-stale', 'the Store binding epoch does not match the Profile')
      if (info.value.gen !== gen) return fail('authority-changed', 'the recovered generation does not match the Store header')
      if (info.value.phase !== 'live') return fail('store-unavailable', 'the Store is not live after recovery')
      if (lease.ownerInstance !== undefined && info.value.ownerInstance !== lease.ownerInstance) {
        return fail('lease-lost', 'the Store header is owned by another instance')
      }
      if (lease.leaseNonce !== undefined && info.value.leaseNonce !== lease.leaseNonce) {
        return fail('lease-lost', 'the Store header carries another lease nonce')
      }
      const snapshot = store.snapshot(lease)
      if (!snapshot.ok) return snapshot
      const commits = store.commitsForGen(lease)
      if (!commits.ok) return commits
      const reconstruction = createAuthorityState({
        commits: commits.value,
        gen,
        aggregates: snapshot.value.aggregates,
        recoveredGen: gen,
      })
      if (!reconstruction.ok) return reconstruction
      // High-water verification runs on every Owner takeover before the Store
      // is served or any new commit can be made. A restored/rolled-back
      // registry database whose identity high-water mark is ahead, whose
      // same-revision digest conflicts, or whose chain has a gap is
      // quarantined here instead of being allowed to authorize or overwrite.
      if (o.disposing) return shuttingDown()
      const highWater = await verifyHighWater({ store, lease })
      if (!highWater.ok) {
        if (highWater.error.code === 'high-water-write-failed') {
          return fail('outcome-unknown', highWater.error.message)
        }
        return highWater
      }
      if (o.disposing) return shuttingDown()
      unanchored = false
      const marked = await store.mutate(lease, gen, tx => {
        if (tx.meta.gen !== gen || tx.meta.store !== profile.store
          || tx.meta.bindingEpoch !== profile.bindingEpoch || tx.meta.phase !== 'live') {
          return fail('authority-changed', 'the Store header changed during recovery')
        }
        for (const run of snapshot.value.hostRuns) {
          if (run.phase === 'retired') continue
          const current = tx.readHostRun(run.run)
          if (current === null || current.phase === 'retired') continue
          tx.putHostRun({ ...current, phase: 'uncertain', lastGen: gen })
        }
        return ok(true)
      }, b)
      if (!marked.ok) return marked
      if (o.disposing) return shuttingDown()
      const listener = await options.transport.listen(lease, (channel) => {
        handleAcceptedChannel(channel)
      }, b)
      if (!listener.ok) return listener
      o.listener = listener.value
      if (o.disposing) return shuttingDown()
      o.lease = lease
      o.store = store
      o.generation = gen
      o.reconstruction = reconstruction.value
      o.barriers = createBarrierRegistry()
      o.runtimes = new Map<Id, HostRuntime>()
      registrations.clear()
      pending.clear()
      o.started = true
      try {
        options.onGeneration?.(gen)
      } catch (error) {
        void messageOf(error)
      }
      return ok({ gen })
    } catch (error) {
      cause.error = error
      return fail('authority-unavailable', 'starting the Authority Owner failed')
    } finally {
      if (!o.started) {
        const listener = o.listener
        o.listener = null
        o.store = null
        o.lease = null
        o.generation = ZERO_U64
        o.reconstruction = null
        if (listener !== null) await collectDisposal(listener, startupFailures)
        if (store !== null) await collectDisposal(store, startupFailures)
        if (lease !== null) await collectDisposal(lease, startupFailures)
      }
    }
  }

  async function startAttempt(b: Budget): Promise<Result<{ gen: U64 }>> {
    const cause: { error?: unknown } = {}
    const result = await doStart(b, cause)
    if (!result.ok && startupFailures.length) {
      startupFailures.unshift('error' in cause ? cause.error : result.error)
      return { ok: false, error: { ...result.error, message: 'Authority startup failed and cleanup is incomplete' } }
    }
    return result
  }

  function configCheck(): Denial | null {
    if (o.configError !== null) return o.configError
    return null
  }

  async function start(b: Budget): Promise<Result<{ gen: U64 }>> {
    if (o.disposePromise !== null) return fail('authority-unavailable', 'the Authority Owner is disposed')
    if (o.disposing) return fail('authority-unavailable', 'the Authority Owner is shutting down')
    if (o.startPromise !== null) return o.startPromise
    if (startupFailures.length) return fail('authority-unavailable', 'the Authority Owner cleanup is incomplete')
    if (o.started && o.store !== null) return ok({ gen: o.generation })
    const promise = Promise.resolve().then(() => startAttempt(b))
    o.startPromise = promise
    try {
      return await promise
    } finally {
      if (o.startPromise === promise) o.startPromise = null
    }
  }

  function dispose(): Promise<void> {
    if (o.disposePromise !== null) return o.disposePromise
    o.disposing = true
    // Publish before any external release can synchronously reenter dispose.
    const retirement = Promise.withResolvers<void>()
    o.disposePromise = retirement.promise
    notifyRemote('lost')
    const drain = async (): Promise<void> => {
      // A start in flight may still be awaiting the lease, storage recovery or
      // listener creation; finish it before tearing down so no handle can be
      // installed after dispose() resolves.
      if (o.startPromise !== null) {
        try { await o.startPromise } catch { /* start resolves Result; be defensive */ }
      }
      const failures = [...startupFailures]
      const close = (owned: Owned) => collectDisposal(owned, failures)
      const listener = o.listener
      o.listener = null
      if (listener !== null) await close(listener)
      o.queue.close()
      await o.queue.drain()
      for (const connection of [...o.connections]) {
        connection.closed = true
        for (const planId of [...connection.plans.keys()]) dropPlan(connection, planId)
      }
      for (const channel of [...o.channelList]) await close(channel)
      o.channelList.clear()
      o.channels.clear()
      o.connections.clear()
      const store = o.store
      o.store = null
      if (store !== null) await close(store)
      const lease = o.lease
      o.lease = null
      if (lease !== null) await close(lease)
      o.started = false
      o.disposing = false
      o.reconstruction = null
      o.committedPlans.clear()
      for (const exit of draining.values()) exit.lost.resolve(false)
      draining.clear()
      registrations.clear()
      pending.clear()
      o.runtimes = new Map<Id, HostRuntime>()
      o.barriers = createBarrierRegistry()
      if (failures.length) throw new AggregateError(failures, 'Authority cleanup incomplete')
    }
    void drain().then(retirement.resolve, retirement.reject)
    return retirement.promise
  }

  return {
    facade,
    bindReminders(handler) {
      if (reminderHandler || typeof handler !== 'function') return false
      reminderHandler = handler
      return true
    },
    reminders: (ref, b, request) => doReminders(o.selfConnection, ref, b, request),
    proposeRestore: (selection, origin, b) => doPropose(o.selfConnection, { kind: 'restore', selection }, origin, b),
    proposeMigration: (selection, origin, b) => doPropose(o.selfConnection, { kind: 'migrate', selection }, origin, b),
    proposeWorktree: (change, guard, b) => {
      if (change.kind !== 'add' && change.kind !== 'remove') {
        return Promise.resolve(fail('invalid-ref', 'proposeWorktree requires an add or remove change'))
      }
      const snapshot = snapshotWorktreeGuard(guard)
      if (!snapshot.ok) return Promise.resolve(snapshot)
      if (snapshot.value.kind !== change.kind
        || (change.kind === 'remove' && snapshot.value.kind === 'remove' && change.member !== snapshot.value.member)) {
        return Promise.resolve(fail('plan-mismatch', 'the Worktree guard target does not match the change'))
      }
      return doPropose(o.selfConnection, structuredClone(change), null, b, snapshot.value)
    },
    takeWorktreeAddition(plan, receipt, origin, b) {
      const saved = o.committedPlans.get(plan)
      const original = saved?.worktree
      if (!saved || !original || !receipt
        || saved.request !== receipt.request
        || saved.receipt.id !== receipt.id
        || saved.receipt.digest !== receipt.digest
        || saved.receipt.rev !== receipt.rev) {
        return fail('plan-mismatch', 'original Worktree addition unavailable')
      }
      const live = liveBoundOrigin(o.selfConnection, origin)
      if (!live.ok || live.value !== original.origin) {
        return fail('session-stale', 'original Worktree session unavailable')
      }
      const valid = recheckBinding(o.selfConnection, original.origin, b)
      if (!valid.ok) return valid
      if (!o.lease?.assertHeld().ok) return fail('authority-unavailable', 'Owner lease unavailable')
      if (o.committedPlans.get(plan) !== saved
        || saved.worktree !== original
        || o.selfConnection.closed
        || o.selfConnection.origins.get(original.origin.session)?.origin !== original.origin) {
        return fail('plan-mismatch', 'original Worktree addition unavailable')
      }
      delete saved.worktree
      return ok(original.addition)
    },
    worktreeSnapshot: (origin, b, recheck, consume) => doReadView(o.selfConnection, origin, b, true, recheck, consume),
    captureConnection() {
      const connection = o.selfConnection
      return () => o.selfConnection === connection && !connection.closed
    },
    get businessReady() { return !unanchored && policyCurrent() && this.connected },
    get connected() { return ready().ok && o.lease?.assertHeld().ok === true },
    get generation(): U64 {
      return o.generation
    },
    start,
    dispose,
  }
}

export * from './legacy-json.ts'
export * from './migration.ts'
export * from './profile.ts'
export { prepareProfileReconfirmation, recoverProfilePublication } from './profile-plan.ts'
export { rollbackDraft, commitRollbackExport } from './rollback.ts'
