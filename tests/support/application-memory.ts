/**
 * Deterministic in-memory implementations of the application ports.
 *
 * Test-only: this file is never a platform certificate. It exercises the real
 * domain decisions and application plan/confirmation primitives so contract
 * tests cover the shared logic without touching a filesystem, database,
 * process or clock.
 */

import {
  classifyRoots,
  createStoreId,
  createWorkspaceKey,
  isSamePath,
  reservedRootBoundary,
  validateAccessChange,
  validateRootGeometry,
  validateRevive,
  validateRootLimit,
  type Access,
  type ClassifiedRoot,
  type DomainResult,
  type EffectiveScope,
  type Hash,
  type Id,
  type Invocation,
  type Mode,
  type Opaque,
  type Origin,
  type OriginRef,
  workspaceKeyEquals,
  type Platform,
  type Profile,
  type ProtectedBoundary,
  type RootObservation,
  type SessionMode,
  type Stamp,
  type StoreId,
  type RootAggregate,
  type U64,
  type WorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'
import type {
  AuthorityLease,
  Budget,
  Change,
  Confirmation,
  EditReferencePort,
  HostContext,
  Lease,
  Plan,
  Receipt,
  Result,
  RootEdit,
  View,
} from '../../packages/application/src/ports.ts'
import { fail, ok } from '../../packages/application/src/ports.ts'
import {
  DEFAULT_MAX_ADDITIONAL_ROOTS,
  buildPlanDraft,
  sha256Hex,
  canonicalJson,
  checkBudget,
  verifyPlanDigest,
  sameStamp,
  createConfirmationBinding,
  normalizeRootAlias,
  validateConfirmationSubmission,
  validateRootAliasId,
  validateRootSkillsEnabled,
  type CanonicalPlanPayload,
  type ConfirmationBinding,
  type RootManagementDependencies,
  type RootManagementSession,
} from '../../packages/application/src/use-cases.ts'
import { createView } from '../../packages/application/src/views.ts'

/* -------------------------------------------------------------------------- */
/* Deterministic identity helpers                                             */
/* -------------------------------------------------------------------------- */

function mustDomain<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  return result.value
}

function makeUuid(counter: number): Id {
  return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}` as Id
}

export const asId = (value: string): Id => value as Id
export const asStoreId = (value: string): StoreId => value as StoreId
export const asHash = (value: string): Hash => value as Hash
export const asU64 = (value: string): U64 => value as U64
export const asOpaque = (value: string): Opaque => value as Opaque

export const MEMORY_STORE_ID: StoreId = mustDomain(createStoreId('store-0001'))
export const MEMORY_KEY: WorkspaceKey = mustDomain(createWorkspaceKey(MEMORY_STORE_ID, '/workspace/primary'))
export const MEMORY_PROFILE_ID = makeUuid(1)
export const MEMORY_RUN_ID = makeUuid(2)
export const MEMORY_SESSION_ID = makeUuid(3)
export const MEMORY_SESSION_EPOCH = makeUuid(4)
export const MEMORY_AGENT_ID = makeUuid(5)
export const MEMORY_COMPOSITION = asHash('0'.repeat(64))
export const MEMORY_ANCHOR = asHash('a'.repeat(64))
export const MEMORY_POLICY = asHash('b'.repeat(64))
export const MEMORY_NAMESPACE = asHash('c'.repeat(64))
export const MEMORY_ARGS = asHash('d'.repeat(64))
export const MEMORY_LIMITS = asHash('e'.repeat(64))
export const MEMORY_TIMESTAMP = '2026-01-01T00:00:00.000Z'
export const MEMORY_NOW_MS = Date.parse(MEMORY_TIMESTAMP)
export const MEMORY_PRIMARY_ROOT = '/workspace/primary'

export const MEMORY_STAMP: Stamp = {
  hostRun: MEMORY_RUN_ID,
  composition: MEMORY_COMPOSITION,
  compositionEpoch: asU64('0'),
  capabilityEpoch: asU64('0'),
  registration: asU64('1'),
  gen: asU64('1'),
  rev: asU64('0'),
  incarnations: [],
}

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

export function memoryProfile(): Profile {
  return {
    id: MEMORY_PROFILE_ID,
    store: MEMORY_STORE_ID,
    bindingEpoch: asU64('1'),
    anchor: MEMORY_ANCHOR,
    run: MEMORY_RUN_ID,
  }
}

export function cloneMemoryProfile(profile: Profile): Profile {
  return {
    id: profile.id,
    store: profile.store,
    bindingEpoch: profile.bindingEpoch,
    anchor: profile.anchor,
    run: profile.run,
  }
}

export function memoryOrigin(key: WorkspaceKey = MEMORY_KEY): Origin {
  return {
    session: MEMORY_SESSION_ID,
    epoch: MEMORY_SESSION_EPOCH,
    hostRun: MEMORY_RUN_ID,
    key,
    agent: MEMORY_AGENT_ID,
    cwd: key.primarySpelling,
    policy: MEMORY_POLICY,
  }
}

/* -------------------------------------------------------------------------- */
/* HostContext                                                               */
/* -------------------------------------------------------------------------- */

export type MemoryHostOptions = {
  profile?: Profile
  key?: WorkspaceKey
  run?: Opaque
  live?: Opaque
  sessionId?: Id
  sessionEpoch?: Id
  agent?: Id
  cwd?: string
  policy?: Hash
  dispatch?: Opaque
}

export class MemoryHostContext implements HostContext {
  profileValue: Profile
  readonly key: WorkspaceKey
  readonly agent: Id
  readonly runToken: Opaque
  readonly currentDispatch: Opaque
  private originByLive = new Map<Opaque, Origin>()
  private dispatchTokens = new Set<Opaque>()
  private currentLive: Opaque
  private currentSessionId: Id
  private sessionEpoch: Id
  private policy: Hash
  private liveCounter = 1
  private epochCounter = 0
  private runRetired = false

  constructor(options: MemoryHostOptions = {}) {
    this.key = options.key ?? MEMORY_KEY
    this.profileValue = cloneMemoryProfile(options.profile ?? memoryProfile())
    this.agent = options.agent ?? MEMORY_AGENT_ID
    this.runToken = options.run ?? asOpaque('run-1')
    this.currentLive = options.live ?? asOpaque('live-1')
    this.currentSessionId = options.sessionId ?? MEMORY_SESSION_ID
    this.sessionEpoch = options.sessionEpoch ?? MEMORY_SESSION_EPOCH
    this.currentDispatch = options.dispatch ?? asOpaque('dispatch-1')
    this.policy = options.policy ?? MEMORY_POLICY
    const origin: Origin = {
      session: this.currentSessionId,
      epoch: this.sessionEpoch,
      hostRun: this.profileValue.run,
      key: this.key,
      agent: this.agent,
      cwd: options.cwd ?? this.key.primarySpelling,
      policy: this.policy,
    }
    this.originByLive.set(this.currentLive, origin)
    this.dispatchTokens.add(this.currentDispatch)
  }

  get live(): Opaque {
    return this.currentLive
  }

  get sessionId(): Id {
    return this.currentSessionId
  }

  get run(): Opaque {
    return this.runToken
  }

  get currentOrigin(): Origin {
    const origin = this.originByLive.get(this.currentLive)
    if (origin === undefined) throw new Error('the memory session has been disposed')
    return { ...origin }
  }

  profile(run: Opaque): Result<Profile> {
    if (this.runRetired || run !== this.runToken) {
      return fail('run-stale', 'the run handle is no longer current')
    }
    return ok(cloneMemoryProfile(this.profileValue))
  }

  rebindProfile(overrides: Partial<Profile> = {}): Profile {
    this.profileValue = cloneMemoryProfile({ ...this.profileValue, ...overrides })
    for (const [live, origin] of this.originByLive) {
      this.originByLive.set(live, { ...origin, hostRun: this.profileValue.run })
    }
    return cloneMemoryProfile(this.profileValue)
  }

  setPolicy(policy: Hash): void {
    this.policy = policy
    for (const [live, origin] of this.originByLive) {
      this.originByLive.set(live, { ...origin, policy })
    }
  }

  origin(live: Opaque, sessionId: Id): Result<Origin> {
    const origin = this.originByLive.get(live)
    if (this.runRetired) return fail('run-stale', 'the run handle is no longer current')
    if (origin === undefined) return fail('session-stale', 'the live session handle is no longer valid')
    if (origin.session !== sessionId) {
      return fail('session-stale', 'the session id does not match the live session')
    }
    return ok({ ...origin })
  }

  invocation(dispatch: Opaque, origin: Origin): Result<Invocation> {
    const live = this.origin(this.live, origin.session)
    if (!live.ok) return live
    if (!this.dispatchTokens.has(dispatch) || canonicalJson(live.value) !== canonicalJson(origin)) {
      return fail('dispatch-stale', 'the dispatch handle is no longer current')
    }
    return ok({
      call: makeUuid(0x500),
      origin: { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun },
      env: { kind: 'local', namespace: MEMORY_NAMESPACE },
      tool: 'read_file',
      kind: 'tool',
      args: MEMORY_ARGS,
      policy: origin.policy,
      limits: MEMORY_LIMITS,
      targets: [],
    })
  }

  issueDispatch(dispatch: Opaque = asOpaque(`dispatch-${this.dispatchTokens.size + 1}`)): Opaque {
    this.dispatchTokens.add(dispatch)
    return dispatch
  }

  revokeDispatch(dispatch: Opaque): void {
    this.dispatchTokens.delete(dispatch)
  }

  rotateSession(): { run: Opaque; live: Opaque; sessionId: Id } {
    this.originByLive.delete(this.currentLive)
    this.dispatchTokens.clear()
    this.liveCounter += 1
    this.epochCounter += 1
    this.currentLive = asOpaque(`live-${this.liveCounter}`)
    this.sessionEpoch = makeUuid(0x100 + this.epochCounter)
    const previous = this.sessionEpoch
    const origin: Origin = {
      session: this.currentSessionId,
      epoch: previous,
      hostRun: this.profileValue.run,
      key: this.key,
      agent: this.agent,
      cwd: this.key.primarySpelling,
      policy: this.policy,
    }
    this.originByLive.set(this.currentLive, origin)
    return { run: this.runToken, live: this.currentLive, sessionId: this.currentSessionId }
  }

  disposeSession(): void {
    this.originByLive.delete(this.currentLive)
  }

  retireRun(): void {
    this.runRetired = true
  }
}

/* -------------------------------------------------------------------------- */
/* Leases                                                                     */
/* -------------------------------------------------------------------------- */

export class MemoryLease implements Lease {
  readonly store: StoreId
  private held = true
  private disposeAttempts = 0

  constructor(store: StoreId = MEMORY_STORE_ID) {
    this.store = store
  }

  get isHeld(): boolean {
    return this.held
  }

  get disposeCalls(): number {
    return this.disposeAttempts
  }

  assertHeld(): Result<true> {
    if (!this.held) return fail('lease-lost', 'the authority lease is no longer held')
    return ok(true)
  }

  async dispose(): Promise<void> {
    if (!this.held) return
    this.disposeAttempts += 1
    this.held = false
  }
}

export class MemoryAuthorityLease implements AuthorityLease {
  readonly store: StoreId
  readonly leases: MemoryLease[] = []
  private currentLease: MemoryLease | null = null
  private disposed = false
  acquireCalls = 0

  constructor(store: StoreId = MEMORY_STORE_ID) {
    this.store = store
  }

  get current(): MemoryLease | null {
    return this.currentLease
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  async acquire(profile: Profile, b: Budget): Promise<Result<Lease>> {
    return this.elect(profile, b)
  }

  elect(profile: Profile, b: Budget): Result<Lease> {
    this.acquireCalls += 1
    if (b.signal.aborted) return fail('cancelled', 'the operation was cancelled')
    if (this.disposed) {
      return fail('authority-unavailable', 'the authority lease provider has been disposed')
    }
    if (this.currentLease !== null && this.currentLease.isHeld) {
      return fail('registry-contended', 'the store authority lease is already held')
    }
    const lease = new MemoryLease(profile.store)
    this.currentLease = lease
    this.leases.push(lease)
    return ok(lease)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.currentLease !== null && this.currentLease.isHeld) {
      await this.currentLease.dispose()
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Workspace state                                                            */
/* -------------------------------------------------------------------------- */

export type MemoryWorkspaceData = {
  key: WorkspaceKey
  primaryRoot: string
  records: RootAggregate[]
}

export type MemoryCandidateGeometry = {
  canonical: string
  exists: boolean
  isDirectory: boolean
}

export type MemorySeedRootOptions = {
  id?: Id
  canonical: string
  path?: string
  access?: Access
  alias?: string
  aliasId?: string
  skillsEnabled?: boolean
  addedAt?: string
  observe?: boolean
  observation?: RootObservation
}

export type MemoryStateOptions = {
  actor?: Id
  platform?: Platform
  limit?: number
  timestamp?: string
  version?: Stamp
  protectedPaths?: readonly ProtectedBoundary[]
}

function isRecordIdListed(records: readonly RootAggregate[], id: Id): number[] {
  const indexes: number[] = []
  for (let index = 0; index < records.length; index += 1) {
    if (records[index]?.membership.memberId === id) indexes.push(index)
  }
  return indexes
}

export class MemoryWorkspaceState {
  readonly workspaces = new Map<string, MemoryWorkspaceData>()
  readonly observations = new Map<string, RootObservation>()
  readonly candidates = new Map<string, MemoryCandidateGeometry>()
  readonly protectedPaths: ProtectedBoundary[] = []
  readonly receipts = new Map<string, Receipt>()
  readonly receiptsByRequest = new Map<string, Receipt>()
  actor: Id
  platform: Platform
  limit: number
  timestamp: string
  version: Stamp
  private uuidCounter = 0x1000
  private candidateCounter = 0

  constructor(options: MemoryStateOptions = {}) {
    this.actor = options.actor ?? MEMORY_AGENT_ID
    this.platform = options.platform ?? 'linux'
    this.limit = options.limit ?? DEFAULT_MAX_ADDITIONAL_ROOTS
    this.timestamp = options.timestamp ?? MEMORY_TIMESTAMP
    this.version = cloneStamp(options.version ?? MEMORY_STAMP)
    if (options.protectedPaths !== undefined) {
      this.protectedPaths.push(...options.protectedPaths)
    }
  }

  keyId(key: WorkspaceKey): string {
    return JSON.stringify([key.store, key.primarySpelling])
  }

  workspace(key: WorkspaceKey): MemoryWorkspaceData {
    const id = this.keyId(key)
    let workspace = this.workspaces.get(id)
    if (workspace === undefined) {
      workspace = { key, primaryRoot: key.primarySpelling, records: [] }
      this.workspaces.set(id, workspace)
    }
    return workspace
  }

  setPrimaryRoot(key: WorkspaceKey, primaryRoot: string): void {
    this.workspace(key).primaryRoot = primaryRoot
  }

  records(key: WorkspaceKey): readonly RootAggregate[] {
    return this.workspace(key).records
  }

  setRecords(key: WorkspaceKey, records: readonly RootAggregate[]): void {
    this.workspace(key).records = records.map((row, position) => ({
      ...row, membership: { ...row.membership, position },
    }))
  }

  seedObservation(recordId: Id, observation: RootObservation): void {
    this.observations.set(recordId, { ...observation })
  }

  seedObservationForPath(recordId: Id, canonical: string, overrides: Partial<RootObservation> = {}): void {
    this.observations.set(recordId, {
      canonical,
      status: 'present',
      identity: 'same',
      isDirectory: true,
      ...overrides,
    })
  }

  seedCandidate(token: Opaque, geometry: MemoryCandidateGeometry): void {
    this.candidates.set(token, { ...geometry })
  }

  makeCandidate(canonical: string, options: { exists?: boolean; isDirectory?: boolean } = {}): Opaque {
    this.candidateCounter += 1
    const token = asOpaque(`candidate:${this.candidateCounter}`)
    this.seedCandidate(token, {
      canonical,
      exists: options.exists ?? true,
      isDirectory: options.isDirectory ?? true,
    })
    return token
  }

  geometryOf(token: Opaque): MemoryCandidateGeometry | undefined {
    const seeded = this.candidates.get(token)
    if (seeded !== undefined) return seeded
    if (token.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(token)) {
      return { canonical: token, exists: true, isDirectory: true }
    }
    return undefined
  }

  aggregate(key: WorkspaceKey, options: MemorySeedRootOptions, position: number): RootAggregate {
    const canonical = options.canonical
    const memberId = options.id ?? this.nextId()
    const rootRef = this.nextId()
    const anchor = {
      kind: 'verified' as const, canonical, volume: MEMORY_NAMESPACE,
      object: sha256Hex(canonical), reuse: MEMORY_ANCHOR,
    }
    return {
      root: { ref: rootRef, anchor },
      membership: {
        memberId, rootRef, key, position, spelling: options.path ?? canonical,
        ...(options.alias === undefined ? {} : { alias: options.alias }),
        ...(options.aliasId === undefined ? {} : { aliasId: options.aliasId }),
        skillsEnabled: options.skillsEnabled ?? options.access !== 'read-only',
        addedAt: options.addedAt ?? this.timestamp,
      },
      grant: {
        memberId, rootRef, key, canonical, anchor, access: options.access ?? 'inherit',
        grantEpoch: asU64('1'), availabilityEpoch: asU64('1'), incarnation: this.nextId(),
      },
    }
  }

  seedRoot(key: WorkspaceKey, options: MemorySeedRootOptions): { id: Id } {
    const records = this.workspace(key).records
    const record = this.aggregate(key, options, records.length)
    const id = record.membership.memberId
    const canonical = options.canonical
    records.push(record)
    if (options.observation !== undefined) {
      this.seedObservation(id, options.observation)
    } else if (options.observe !== false) {
      this.seedObservationForPath(id, canonical)
    }
    return { id }
  }

  addProtectedPath(boundary: ProtectedBoundary): void {
    this.protectedPaths.push(boundary)
  }

  setProtectedPaths(boundaries: readonly ProtectedBoundary[]): void {
    this.protectedPaths.length = 0
    this.protectedPaths.push(...boundaries)
  }

  classify(key: WorkspaceKey): readonly ClassifiedRoot[] {
    const workspace = this.workspace(key)
    const observations: Record<string, RootObservation> = Object.fromEntries(this.observations.entries())
    return classifyRoots({
      key,
      aggregates: workspace.records,
      observations,
      primaryRoot: workspace.primaryRoot,
      protectedPaths: this.protectedPaths,
      platform: this.platform,
    })
  }

  nextId(): Id {
    this.uuidCounter += 1
    return makeUuid(this.uuidCounter)
  }

  bumpRevision(): U64 {
    const next = (BigInt(this.version.rev) + 1n).toString() as U64
    this.version = { ...this.version, rev: next }
    return next
  }

  bumpGeneration(): U64 {
    const next = (BigInt(this.version.gen) + 1n).toString() as U64
    this.version = { ...this.version, gen: next }
    return next
  }

  private receiptKey(actor: Id, request: Id): string {
    return JSON.stringify([actor, request])
  }

  recordReceipt(actor: Id, request: Id, receipt: Receipt): void {
    this.receipts.set(this.receiptKey(actor, request), receipt)
    this.receiptsByRequest.set(request, receipt)
  }

  receiptFor(actor: Id, request: Id): Receipt | null {
    return this.receipts.get(this.receiptKey(actor, request)) ?? null
  }
}

/* -------------------------------------------------------------------------- */
/* Edit reference connection table                                            */
/* -------------------------------------------------------------------------- */

export class MemoryEditReferencePort implements EditReferencePort {
  private readonly edits = new Map<string, RootEdit>()
  private counter = 0
  readonly issued: Opaque[] = []

  bindEdit(edit: RootEdit): Opaque {
    this.counter += 1
    const token = asOpaque(`edit:${this.counter}`)
    this.edits.set(token, cloneEdit(edit))
    this.issued.push(token)
    return token
  }

  resolve(token: Opaque): RootEdit | undefined {
    const edit = this.edits.get(token)
    return edit === undefined ? undefined : cloneEdit(edit)
  }
}

function cloneEdit(edit: RootEdit): RootEdit {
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

/* -------------------------------------------------------------------------- */
/* RegistryStorage                                                            */
/* -------------------------------------------------------------------------- */

export class MemoryRegistryStorage {
  private disposed = false
  commitCalls = 0

  constructor(readonly state: MemoryWorkspaceState) {}

  async dispose(): Promise<void> {
    this.disposed = true
  }

  private ensureLease(lease: Lease): Result<true> {
    if (this.disposed) {
      return fail('storage-unavailable', 'the memory registry storage has been disposed')
    }
    return lease.assertHeld()
  }

  async recover(lease: Lease, b: Budget): Promise<Result<{ gen: U64; rev: U64 }>> {
    if (b.signal.aborted) return fail('cancelled', 'the operation was cancelled')
    const held = this.ensureLease(lease)
    if (!held.ok) return held
    return ok({ gen: this.state.version.gen, rev: this.state.version.rev })
  }

  read(key: WorkspaceKey, lease: Lease): Result<View> {
    const held = this.ensureLease(lease)
    if (!held.ok) return held
    const classified = this.state.classify(key)
    return ok(createView(key, cloneStamp(this.state.version), classified))
  }

  commit(lease: Lease, gen: U64, request: Id, plan: Plan, proof: Opaque): Result<Receipt> {
    const held = this.ensureLease(lease)
    if (!held.ok) return held
    if (gen !== this.state.version.gen) {
      return fail('authority-changed', 'the registry generation has changed')
    }
    void proof
    this.commitCalls += 1
    const rev = this.state.bumpRevision()
    const receipt: Receipt = { request, id: this.state.nextId(), rev, digest: plan.digest }
    this.state.recordReceipt(this.state.actor, request, receipt)
    return ok(receipt)
  }

  receipt(lease: Lease, actor: Id, request: Id): Result<Receipt | null> {
    const held = this.ensureLease(lease)
    if (!held.ok) return held
    return ok(this.state.receiptFor(actor, request))
  }
}

/* -------------------------------------------------------------------------- */
/* Confirmation                                                               */
/* -------------------------------------------------------------------------- */

export type MemoryPlanRecord = {
  plan: Plan
  canonical: CanonicalPlanPayload
  change: Change
  binding: ConfirmationBinding | null
  token: Opaque | null
  consumed: boolean
}

export type MemoryConfirmationOptions = {
  profile?: Profile
  key?: WorkspaceKey
  actor?: Id
  host: MemoryHostContext
  lease: Lease
  nowMonoMs: () => number
  references?: MemoryEditReferencePort
  ttlMs?: number
  now?: () => number
}

function targetOf(change: Change): Opaque {
  if ('candidate' in change) return change.candidate
  if ('member' in change) return change.member as unknown as Opaque
  if ('edit' in change) return change.edit
  return change.selection
}

function sameMemoryProfile(left: Profile, right: Profile): boolean {
  return left.id === right.id
    && left.store === right.store
    && left.bindingEpoch === right.bindingEpoch
    && left.anchor === right.anchor
    && left.run === right.run
}

export class MemoryConfirmation implements Confirmation {
  readonly state: MemoryWorkspaceState
  readonly profile: Profile
  readonly key: WorkspaceKey
  readonly actor: Id
  readonly host: MemoryHostContext
  readonly lease: Lease
  readonly nowMonoMs: () => number
  readonly references: MemoryEditReferencePort
  readonly plans = new Map<string, MemoryPlanRecord>()
  readonly tokens = new Map<string, Id>()
  ttlMs: number
  clockMs: number
  proposalCount = 0
  approvalCount = 0
  private nowProvider: (() => number) | undefined
  private readonly usedNonces = new Set<string>()
  private readonly trustedInteractions = new Map<string, { id: Id; digest: Hash }>()
  private interactionCounter = 0
  private tokenCounter = 0

  constructor(state: MemoryWorkspaceState, options: MemoryConfirmationOptions) {
    this.state = state
    this.key = options.key ?? MEMORY_KEY
    this.profile = cloneMemoryProfile(options.profile ?? memoryProfile())
    this.actor = options.actor ?? state.actor
    this.host = options.host
    this.lease = options.lease
    this.nowMonoMs = options.nowMonoMs
    this.references = options.references ?? new MemoryEditReferencePort()
    this.ttlMs = options.ttlMs ?? 60_000
    this.clockMs = MEMORY_NOW_MS
    this.nowProvider = options.now
  }

  nowMs(): number {
    return this.nowProvider === undefined ? this.clockMs : this.nowProvider()
  }

  setClock(ms: number): void {
    this.clockMs = ms
  }

  advance(ms: number): void {
    this.clockMs += ms
  }

  issueInteraction(planId: Id): Opaque {
    this.interactionCounter += 1
    const token = asOpaque(`interaction:${this.interactionCounter}`)
    const plan = this.plans.get(planId)?.plan
    if (plan) this.trustedInteractions.set(token, { id: plan.id, digest: plan.digest })
    return token
  }

  trustInteraction(planId: Id): Opaque {
    return this.issueInteraction(planId)
  }

  planRecord(planId: Id): MemoryPlanRecord | undefined {
    return this.plans.get(planId)
  }

  live(b: Budget, expected?: OriginRef): Result<Origin> {
    const ready = checkBudget(b, this.nowMonoMs)
    if (!ready.ok) return ready
    const lease = this.lease.assertHeld()
    if (!lease.ok) return lease
    const profile = this.host.profile(this.host.run)
    if (!profile.ok) return profile
    const origin = this.host.origin(this.host.live, this.host.sessionId)
    if (!origin.ok) return origin
    const current = origin.value
    if (!sameMemoryProfile(profile.value, this.profile)
      || current.agent !== this.actor || !workspaceKeyEquals(current.key, this.key)
      || current.session !== this.host.sessionId
      || current.hostRun !== profile.value.run || current.key.store !== this.lease.store
      || profile.value.store !== this.lease.store || profile.value.store !== this.key.store
      || this.key.store !== this.lease.store
      || (expected && (current.session !== expected.session
        || current.epoch !== expected.epoch || current.hostRun !== expected.hostRun))) {
      return fail('session-stale', 'the Host binding has changed')
    }
    return origin
  }

  private draft(change: Change, planId: Id, origin: OriginRef) {
    const target = targetOf(change)
    if (!target) return fail('invalid-ref', 'the change has no target')
    const edit = 'edit' in change ? this.references.resolve(change.edit) : undefined
    if ('edit' in change && edit?.kind !== change.kind) return fail('invalid-ref', 'unknown edit')
    const candidate = 'candidate' in change ? this.state.geometryOf(change.candidate) : undefined
    if ('candidate' in change && !candidate) return fail('invalid-ref', 'unknown candidate')
    const member = 'member' in change ? change.member : edit?.member
    const current = this.state.records(this.key).find(row => row.membership.memberId === member)
    const beforeAccess = current?.grant.access ?? null
    const afterAccess = 'access' in change ? change.access : edit ? beforeAccess : null
    const detail = candidate?.canonical ?? (edit ? canonicalJson(edit) : current?.membership.spelling ?? target)
    return buildPlanDraft({
      planId, target, profile: this.profile,
      operation: change.kind, actor: this.actor, origin, key: this.key,
      beforeAccess, afterAccess, version: cloneStamp(this.state.version),
      anchor: candidate || current ? sha256Hex(canonicalJson(candidate ?? current)) : null,
      selectionBoundary: 'selection' in change ? sha256Hex(change.selection) : null,
      consequences: [change.kind + ' root change'],
      summary: [change.kind, detail, this.key.primarySpelling, beforeAccess ?? 'none', afterAccess ?? 'none'],
    })
  }

  private recheck(record: MemoryPlanRecord, b: Budget): Result<true> {
    if (record.plan.version.gen !== this.state.version.gen) {
      return fail('authority-changed', 'the generation changed')
    }
    const origin = this.live(b, record.canonical.origin)
    if (!origin.ok) return origin
    const rebuilt = this.draft(record.change, record.plan.id, origin.value)
    if (!rebuilt.ok || !verifyPlanDigest(record.plan, rebuilt.value.canonical)
      || !verifyPlanDigest(record.plan, record.canonical)) {
      return fail('plan-mismatch', 'the Owner plan or concrete target changed')
    }
    return checkBudget(b, this.nowMonoMs)
  }

  async propose(change: Change, b: Budget): Promise<Result<Plan>> {
    const origin = this.live(b, 'origin' in change ? change.origin : undefined)
    if (!origin.ok) return origin
    this.proposalCount += 1
    const planId = this.state.nextId()
    const draft = this.draft(change, planId, origin.value)
    if (!draft.ok) return draft
    const record: MemoryPlanRecord = {
      plan: draft.value.plan,
      canonical: draft.value.canonical,
      change: structuredClone(change),
      binding: null,
      token: null,
      consumed: false,
    }
    this.plans.set(draft.value.plan.id, record)
    return ok(structuredClone(draft.value.plan))
  }

  async approve(planId: Id, interaction: Opaque, b: Budget): Promise<Result<Opaque>> {
    const ready = checkBudget(b, this.nowMonoMs)
    if (!ready.ok) return ready
    const record = this.plans.get(planId)
    if (record === undefined) return fail('plan-not-found', 'the plan is not known to this confirmation port')
    if (!this.trustedInteractions.has(interaction)) {
      return fail('capability-invalid', 'the interaction token was not issued by a trusted interaction')
    }
    const boundPlan = this.trustedInteractions.get(interaction)
    if (boundPlan?.id !== planId || boundPlan.digest !== record.plan.digest) {
      return fail('capability-invalid', 'the interaction token is bound to a different plan')
    }
    this.trustedInteractions.delete(interaction)
    if (record.binding !== null || record.token !== null) {
      return fail('capability-used', 'the plan has already been approved')
    }
    const checked = this.recheck(record, b)
    if (!checked.ok) return checked
    const expiresAt = new Date(this.nowMs() + this.ttlMs).toISOString()
    const target = targetOf(record.change)
    const binding = createConfirmationBinding({
      plan: record.plan,
      canonical: record.canonical,
      profile: this.profile,
      generation: this.state.version.gen,
      operation: record.change.kind,
      target,
      expiresAt,
      nonce: this.state.nextId(),
    })
    if (!binding.ok) return binding
    this.approvalCount += 1
    this.tokenCounter += 1
    const token = asOpaque(`token:${record.plan.id}:${this.tokenCounter}`)
    record.binding = binding.value
    record.token = token
    this.tokens.set(token, planId)
    return ok(token)
  }

  async submit(planId: Id, token: Opaque, request: Id, b: Budget): Promise<Result<Receipt>> {
    const ready = checkBudget(b, this.nowMonoMs)
    if (!ready.ok) return ready
    const record = this.plans.get(planId)
    if (record === undefined) return fail('plan-not-found', 'the plan is not known to this confirmation port')
    const tokenPlan = this.tokens.get(token)
    if (tokenPlan === undefined) {
      return fail('capability-invalid', 'the confirmation token is not recognized')
    }
    if (tokenPlan !== planId || record.token !== token) {
      return fail('capability-mismatch', 'the confirmation token belongs to a different plan')
    }
    const binding = record.binding
    if (binding === null) {
      return fail('capability-invalid', 'the plan has not been approved')
    }
    const live = this.live(b, record.canonical.origin)
    if (!live.ok) return live
    if (record.plan.version.gen !== this.state.version.gen) return fail('authority-changed', 'the generation changed')
    if (this.state.receiptsByRequest.has(request)) {
      const previous = this.state.receiptFor(this.actor, request)
      return previous?.digest === record.plan.digest
        ? ok(previous)
        : fail('request-conflict', 'this request was already used for another plan')
    }
    const consumed = record.consumed || this.usedNonces.has(binding.nonce)
    const now = new Date(this.nowMs()).toISOString()
    const target = targetOf(record.change)
    const validation = validateConfirmationSubmission({
      binding,
      plan: record.plan,
      canonical: record.canonical,
      profile: this.profile,
      store: this.profile.store,
      generation: this.state.version.gen,
      operation: record.change.kind,
      target,
      now,
      consumed,
    })
    if (!validation.ok) {
      return fail(validation.error.code, validation.error.message)
    }
    const checked = this.recheck(record, b)
    if (!checked.ok) return checked
    const applied = this.applyChange(record.change)
    if (!applied.ok) return applied
    record.consumed = true
    this.usedNonces.add(binding.nonce)
    this.state.bumpRevision()
    const receipt: Receipt = {
      request,
      id: this.state.nextId(),
      rev: this.state.version.rev,
      digest: record.plan.digest,
    }
    this.state.recordReceipt(this.actor, request, receipt)
    return ok(receipt)
  }

  private applyChange(change: Change): Result<true> {
    const workspace = this.state.workspace(this.key)
    switch (change.kind) {
      case 'add':
        return this.applyAdd(workspace, change)
      case 'remove':
      case 'revoke': {
        const indexes = isRecordIdListed(workspace.records, change.member)
        if (indexes.length === 0) {
          return fail('not-found', `no registered root matches id "${change.member}"`)
        }
        if (indexes.length > 1) {
          return fail('invalid-ref', `the member id "${change.member}" is ambiguous`)
        }
        const index = indexes[0]!
        const next = workspace.records.filter((_, position) => position !== index)
        this.state.setRecords(this.key, next)
        this.state.observations.delete(change.member)
        return ok(true)
      }
      case 'access': {
        const classified = this.state.classify(this.key)
        const current = classified.find(row => row.id === change.member)
        if (current === undefined) {
          return fail('not-found', `no registered root matches id "${change.member}"`)
        }
        const indexes = isRecordIdListed(workspace.records, change.member)
        if (indexes.length > 1) {
          return fail('invalid-ref', `the member id "${change.member}" is ambiguous`)
        }
        const index = indexes[0]!
        const validated = validateAccessChange(current, change.access)
        if (!validated.ok) return fail(validated.error.code, validated.error.message)
        const record = workspace.records[index]!
        const updated: RootAggregate = {
          root: record.root,
          membership: { ...record.membership, skillsEnabled: validated.value.access !== 'read-only' },
          grant: {
            ...record.grant,
            access: validated.value.access,
            grantEpoch: asU64(String(BigInt(record.grant.grantEpoch) + 1n)),
            incarnation: this.state.nextId(),
          },
        }
        const next = [...workspace.records]
        next[index] = updated
        this.state.setRecords(this.key, next)
        return ok(true)
      }
      case 'alias':
      case 'alias-id':
      case 'skills':
      case 'order':
        return this.applyEdit(change.edit)
      case 'restore': {
        if (typeof change.selection !== 'string' || change.selection.length === 0) {
          return fail('invalid-ref', 'the restore selection must be a non-empty local reference')
        }
        return ok(true)
      }
      default:
        return fail('unsupported-operation', `memory confirmation cannot apply ${String(change.kind)}`)
    }
  }

  private applyAdd(workspace: MemoryWorkspaceData, change: Extract<Change, { kind: 'add' }>): Result<true> {
    const geometry = this.state.geometryOf(change.candidate)
    if (geometry === undefined) {
      return fail('invalid-ref', 'the add candidate reference is unknown')
    }
    const classified = this.state.classify(this.key)
    const reviveIndex = classified.findIndex(row => {
      if (row.state === 'available') return false
      const recorded = row.recordedPath
      const canonical = row.canonical
      return (recorded !== undefined && isSamePath(recorded, geometry.canonical, this.state.platform))
        || (canonical !== undefined && isSamePath(canonical, geometry.canonical, this.state.platform))
    })
    if (reviveIndex !== -1) {
      const revived = classified[reviveIndex]!
      const probe = validateRevive(revived, geometry.canonical, this.state.platform)
      if (!probe.ok) return fail(probe.error.code, probe.error.message)
    }
    const limit = validateRootLimit({
      count: workspace.records.length,
      limit: this.state.limit,
      revive: reviveIndex !== -1,
    })
    if (!limit.ok) return fail(limit.error.code, limit.error.message)
    const existingBoundaries = classified.flatMap((row, index) => {
      if (index === reviveIndex) return []
      const boundary = reservedRootBoundary(row)
      return boundary === undefined ? [] : [boundary]
    })
    const geometryResult = validateRootGeometry({
      candidate: {
        canonical: geometry.canonical,
        exists: geometry.exists,
        isDirectory: geometry.isDirectory,
      },
      primaryRoot: workspace.primaryRoot,
      existingBoundaries,
      protectedPaths: this.state.protectedPaths,
      platform: this.state.platform,
    })
    if (!geometryResult.ok) return fail(geometryResult.error.code, geometryResult.error.message)
    const canonical = geometryResult.value.canonical
    if (reviveIndex !== -1) {
      const oldRow = classified[reviveIndex]!
      const oldRecord = workspace.records[reviveIndex]!
      const revised = this.state.aggregate(this.key, {
        ...oldRecord.membership,
        id: oldRecord.membership.memberId,
        canonical,
        access: change.access,
        ...(oldRow.access !== change.access ? { skillsEnabled: change.access !== 'read-only' } : {}),
        addedAt: this.state.timestamp,
      }, reviveIndex)
      const next = [...workspace.records]
      next[reviveIndex] = revised
      this.state.setRecords(this.key, next)
      this.state.seedObservationForPath(oldRecord.membership.memberId, canonical)
      return ok(true)
    }
    this.state.seedRoot(this.key, { canonical, access: change.access })
    return ok(true)
  }

  private applyEdit(reference: Opaque): Result<true> {
    const edit = this.references.resolve(reference)
    if (edit === undefined) return fail('invalid-ref', 'the edit reference is unknown')
    const workspace = this.state.workspace(this.key)
    const indexes = isRecordIdListed(workspace.records, edit.member)
    if (indexes.length === 0) {
      return fail('not-found', `no registered root matches id "${edit.member}"`)
    }
    if (indexes.length > 1) {
      return fail('invalid-ref', `the member id "${edit.member}" is ambiguous`)
    }
    const index = indexes[0]!
    const record = workspace.records[index]!
    switch (edit.kind) {
      case 'alias': {
        const normalized = normalizeRootAlias(edit.alias)
        if (!normalized.ok) return normalized
        const { alias: _previousAlias, ...rest } = record.membership
        void _previousAlias
        const updated = normalized.value === undefined
          ? rest
          : { ...rest, alias: normalized.value }
        const next = [...workspace.records]
        next[index] = { ...record, membership: updated }
        this.state.setRecords(this.key, next)
        return ok(true)
      }
      case 'alias-id': {
        const taken = workspace.records
          .filter((_, position) => position !== index)
          .map(row => (row.membership.aliasId ?? ''))
          .filter(value => value !== '')
        const validated = validateRootAliasId(edit.aliasId, taken)
        if (!validated.ok) return validated
        const { aliasId: _previousAliasId, ...rest } = record.membership
        void _previousAliasId
        const updated = { ...rest, aliasId: validated.value }
        const next = [...workspace.records]
        next[index] = { ...record, membership: updated }
        this.state.setRecords(this.key, next)
        return ok(true)
      }
      case 'skills': {
        const validated = validateRootSkillsEnabled(edit.skillsEnabled)
        if (!validated.ok) return validated
        const updated = { ...record.membership, skillsEnabled: validated.value }
        const next = [...workspace.records]
        next[index] = { ...record, membership: updated }
        this.state.setRecords(this.key, next)
        return ok(true)
      }
      case 'order': {
        const moving = record
        const remaining = workspace.records.filter((_, position) => position !== index)
        let insertAt = remaining.length
        if (edit.before !== null) {
          const anchor = remaining.findIndex(row => row.membership.memberId === edit.before)
          if (anchor === -1) {
            return fail('not-found', `no registered root matches id "${edit.before}"`)
          }
          insertAt = anchor
        }
        const next = [...remaining.slice(0, insertAt), moving, ...remaining.slice(insertAt)]
        this.state.setRecords(this.key, next)
        return ok(true)
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Wired stack helper                                                         */
/* -------------------------------------------------------------------------- */

export type MemoryApplicationOptions = {
  profile?: Profile
  key?: WorkspaceKey
  primaryRoot?: string
  actor?: Id
  platform?: Platform
  limit?: number
  ttlMs?: number
  now?: () => number
  nowMonoMs?: () => number
  protectedPaths?: readonly ProtectedBoundary[]
}

export interface MemoryApplication {
  state: MemoryWorkspaceState
  host: MemoryHostContext
  leases: MemoryAuthorityLease
  storage: MemoryRegistryStorage
  confirmation: MemoryConfirmation
  references: MemoryEditReferencePort
  profile: Profile
  key: WorkspaceKey
  origin: Origin
  budget: Budget
  deps: RootManagementDependencies
  session(): RootManagementSession
  interaction(planId: Id): Opaque
  candidate(canonical: string, options?: { exists?: boolean; isDirectory?: boolean }): Opaque
  rotate(): RootManagementSession
  disposeSession(): void
  abort(): void
  dispose(): Promise<void>
}

/** Build one deterministic wired stack of memory ports and use-case dependencies. */
export function createMemoryApplication(options: MemoryApplicationOptions = {}): MemoryApplication {
  const key = options.key ?? MEMORY_KEY
  const profile = cloneMemoryProfile(options.profile ?? {
    ...memoryProfile(),
    store: key.store,
    run: MEMORY_RUN_ID,
  })
  const state = new MemoryWorkspaceState({
    actor: options.actor ?? MEMORY_AGENT_ID,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(options.protectedPaths === undefined ? {} : { protectedPaths: options.protectedPaths }),
  })
  if (options.primaryRoot !== undefined) state.setPrimaryRoot(key, options.primaryRoot)
  const host = new MemoryHostContext({
    profile,
    key,
    agent: state.actor,
    ...(options.primaryRoot === undefined ? {} : { cwd: options.primaryRoot }),
  })
  const leases = new MemoryAuthorityLease(profile.store)
  const storage = new MemoryRegistryStorage(state)
  const references = new MemoryEditReferencePort()
  const hostOrigin = host.currentOrigin
  const controller = new AbortController()
  const budget: Budget = { signal: controller.signal, deadlineMonoMs: Number.POSITIVE_INFINITY }
  const nowMonoMs = options.nowMonoMs ?? (() => 0)
  // Fixture setup stands in for election. A single Lease lives through Owner shutdown.
  const elected = leases.elect(profile, budget)
  if (!elected.ok) throw new Error(elected.error.code)
  const lease = elected.value
  const confirmation = new MemoryConfirmation(state, {
    profile: cloneMemoryProfile(profile), key, actor: state.actor, host, lease, nowMonoMs, references,
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  const displayed = new Map<Id, Plan>()
  const deps: RootManagementDependencies = {
    host, references, nowMonoMs,
    authority: {
      async list(origin, b) {
        const live = confirmation.live(b, origin)
        if (!live.ok) return live
        return storage.read(live.value.key, lease)
      },
      async receipt(origin, request, b) {
        const live = confirmation.live(b, origin)
        if (!live.ok) return live
        return storage.receipt(lease, live.value.agent, request)
      },
      async propose(change, b) {
        const plan = await confirmation.propose(change, b)
        if (plan.ok) displayed.set(plan.value.id, structuredClone(plan.value))
        return plan
      },
      matchesPlan(plan) {
        const expected = displayed.get(plan.id)
        return expected && expected.digest === plan.digest && sameStamp(expected.version, plan.version)
          && canonicalJson(expected.summary) === canonicalJson(plan.summary)
          ? ok(true) : fail('plan-mismatch', 'the displayed plan differs from the proposal')
      },
      approve: (id, interaction, b) => confirmation.approve(id, interaction, b),
      submit: (id, token, request, b) => confirmation.submit(id, token, request, b),
    },
  }
  const currentPreRoot = options.primaryRoot
  const origin: Origin = currentPreRoot === undefined
    ? { ...hostOrigin }
    : { ...hostOrigin, cwd: currentPreRoot }
  const session = (): RootManagementSession => ({
    run: host.run,
    live: host.live,
    sessionId: host.sessionId,
    budget,
  })
  return {
    state,
    host,
    leases,
    storage,
    confirmation,
    references,
    profile,
    key,
    origin,
    budget,
    deps,
    session,
    interaction: planId => confirmation.issueInteraction(planId),
    candidate: (canonical, candidateOptions) => state.makeCandidate(canonical, candidateOptions),
    rotate: () => {
      host.rotateSession()
      return session()
    },
    disposeSession: () => {
      host.disposeSession()
    },
    abort: () => {
      controller.abort()
    },
    dispose: async () => {
      await storage.dispose()
      await leases.dispose()
    },
  }
}

// Re-export handy domain types for tests that build scope projections.
export type { EffectiveScope, Mode, SessionMode }
