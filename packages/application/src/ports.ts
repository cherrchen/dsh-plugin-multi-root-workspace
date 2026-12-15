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
  Hash,
  Id,
  Key,
  Mode,
  Opaque,
  OriginRef,
  Platform,
  Profile,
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
  Hash,
  Id,
  Key,
  Mode,
  Opaque,
  OriginRef,
  Platform,
  Profile,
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

export interface RegistryStorage extends Owned {
  recover(lease: Lease, b: Budget): Task<{ gen: U64; rev: U64 }>
  read(key: Key, lease: Lease): Result<View>
  commit(lease: Lease, gen: U64, request: Id, plan: Plan, proof: Opaque): Result<Receipt>
  receipt(lease: Lease, actor: Id, request: Id): Result<Receipt | null>
}

export interface Lease extends Owned {
  store: StoreId
  assertHeld(): Result<true>
}

export interface AuthorityLease {
  acquire(profile: Profile, b: Budget): Task<Lease>
}

export type Request = Readonly<{ id: Id; kind: string; body: unknown }>

export type Reply = Readonly<{ request: Id; body: unknown }>

export interface Channel extends Owned {
  request(msg: Request, b: Budget): Task<Reply>
  closed: Promise<'lost' | 'drained' | 'invalid'>
}

export interface AuthorityTransport {
  listen(lease: Lease, accept: (peer: Channel) => void, b: Budget): Task<Owned>
  attach(profile: Profile, health: Hash, b: Budget): Task<Channel>
}

export type Anchored = Owned & {
  canonical: string
  volume: Hash
  object: Hash
  reuse: Hash
}

export interface PhysicalIdentity {
  pin(candidate: Opaque, b: Budget): Task<Anchored>
  compare(fd: Anchored, recorded: Hash): Result<'same' | 'missing' | 'changed' | 'unprovable'>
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
