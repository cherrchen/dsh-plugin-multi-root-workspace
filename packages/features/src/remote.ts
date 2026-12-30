/**
 * S6-5F Remote personal SSH feature entry (universal, ports-injected).
 *
 * This module owns the remote persona's pure protocol state machine: mount
 * gating, strict manifest/tool/management parsing, bindings and independent
 * Files authorization opt-ins, bounded metadata leases, staged no-overwrite
 * copy, bounded remote execution, protected host-key management and the
 * Windows initiator manager. No Node builtins, transport implementation,
 * second Registry or local root authority are introduced here: every effect
 * enters through the injected store, transport, host-key, local-I/O and
 * FeatureGate ports.
 */
import type {
  Budget,
  Hash,
  Id,
  Key,
  Opaque,
  OriginRef,
  Owned,
  RemoteAction,
  RemoteGrantRecord,
  Result,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  defaultNewId,
  defaultNowMonoMs,
  defaultScheduler,
  digestValue,
  hasExactKeys,
  hasOnlyKeys,
  isHashText,
  isRecord,
  sameOrigin,
  withinRoot,
  type FeatureGate,
  type FeatureScheduler,
  type FeatureScope,
} from './internal/contracts.ts'
import {
  bindingOptIns,
  evaluateRemoteMount,
  failRemote,
  fixedFail,
  isRemoteErrorCode,
  isSafeLabelValue,
  isValidEnvironmentId,
  isValidRootId,
  mapRemoteFailure,
  optInsSatisfy,
  parseHostKeyCandidate,
  parseRemoteManagementRequest,
  parseRemoteManifest,
  parseRemoteToolArguments,
  REMOTE_FILES_REQUIRED_OPT_INS,
  REMOTE_HOST_KEY_SCAN_LIMIT,
  REMOTE_LIMITS,
  REMOTE_OPT_IN_KEYS,
  REMOTE_TOOL_NAMES,
  remoteFilesOptInsFor,
  sanitizeRemoteFailure,
  validateRemoteHost,
  validateRemotePath,
  validateRemotePort,
  REMOTE_ERROR_MESSAGES,
  type RemoteBinding,
  type RemoteEnvironment,
  type RemoteTransferSpec,
  type RemoteErrorCode,
  type RemoteFilesPurpose,
  type RemoteHostKeyCandidate,
  type RemoteManagementRequest,
  type RemoteManifest,
  type RemoteMountDecision,
  type RemoteOptInKey,
  type RemoteOptIns,
  type RemoteParsedBashArguments,
  type RemoteParsedCopyArguments,
  type RemoteParsedCopyEndpoint,
  type RemoteSettings,
  type RemoteToolName,
} from './internal/remote-support.ts'
import { createStreamingSha256 } from './internal/remote-hash.ts'
import {
  createWindowsInitiatorManager,
  type WindowsInitiatorKind,
  type WindowsInitiatorManager,
  type WindowsInitiatorOptions,
  type WindowsInitiatorPrepared,
  type WindowsInitiatorProof,
  type WindowsInitiatorProbeResult,
  type WindowsInitiatorState,
  type WindowsInitiatorStore,
  type WindowsInitiatorPorts,
  type WindowsInitiatorSelection,
  type WindowsInitiatorStage,
} from './internal/remote-windows.ts'

export * from './internal/remote-support.ts'
export { createWindowsInitiatorManager }
export type {
  WindowsInitiatorKind,
  WindowsInitiatorManager,
  WindowsInitiatorOptions,
  WindowsInitiatorPrepared,
  WindowsInitiatorProof,
  WindowsInitiatorProbeResult,
  WindowsInitiatorState,
  WindowsInitiatorStore,
  WindowsInitiatorPorts,
  WindowsInitiatorSelection,
  WindowsInitiatorStage,
}

/* -------------------------------------------------------------------------- */
/* Public state and port types                                                */
/* -------------------------------------------------------------------------- */

export type RemoteVerifiedTarget = Readonly<{
  kind: 'object' | 'path'
  value: string
}>

export type RemoteGrantState = 'registered' | 'withheld' | 'revoked'

export type RemoteConnectionRecord = Readonly<{
  connectionId: Id
  environmentId: string
  host: string
  port: number
  user: string
  platform: 'linux' | 'darwin'
  hostKeyFingerprint: string
  /** Opaque Host-owned reference; never secret material. */
  credentialRef: string
  helperDigest?: Hash
  /** Active Windows initiator backend/generation at connection registration. */
  initiator?: Readonly<{ backend: 'windows-openssh' | 'wsl-bridge'; generation: Id }>
}>

export type RemoteWindowsBinding =
  | Readonly<{ state: 'active'; backend: 'windows-openssh' | 'wsl-bridge'; generation: Id }>
  | Readonly<{ state: 'switching' }>
  | Readonly<{ state: 'unavailable' }>

export type RemoteWindowsBindingProvider = (purpose?: 'mount') =>
  | Promise<Result<RemoteWindowsBinding | null>>
  | Result<RemoteWindowsBinding | null>

export type RemoteHostKeyRecord = Readonly<{
  host: string
  port: number
  type: string
  fingerprint: string
  digest: Hash
}>

export type RemoteAuthorizationGrant = Readonly<{
  key: Key
  origin: OriginRef
  environmentId: string
  rootId: string
  bindingId: Id
  bindingDigest: Hash
  path: string
  verifiedTarget: RemoteVerifiedTarget | null
  incarnation: Id
  state: RemoteGrantState
  actions: readonly RemoteAction[]
  optIns: RemoteOptIns
  digest: Hash
  reason?: RemoteErrorCode
}>

export type RemoteStoredState = Readonly<{
  settings: RemoteSettings
  connections: readonly RemoteConnectionRecord[]
  hostKeys: readonly RemoteHostKeyRecord[]
  grants: readonly RemoteAuthorizationGrant[]
}>

/** Protected connection/key/binding metadata store; atomic updates, no secrets. */
export interface RemoteSettingsStore {
  load(): Promise<Result<RemoteStoredState>>
  update(mutator: (state: RemoteStoredState) => Result<RemoteStoredState>): Promise<Result<RemoteStoredState>>
}

export type RemoteTransportEndpoint = Readonly<{
  /** Supplied only by the admitted connection and manifest, never the panel. */
  initiator?: NonNullable<RemoteConnectionRecord['initiator']>
  guest?: Readonly<{ account: string; primary: string; actions: readonly RemoteAction[]; namespace: string; transfer?: RemoteTransferSpec }>
  helper?: RemoteEnvironment['helper']
  origin: OriginRef
  environmentId: string
  rootId: string
  connectionId: Id
  host: string
  port: number
  path: string
  hostKey: string
  configVersion: string
  /** Host-declared target platform and verified Helper launch coordinates. */
  platform?: 'linux' | 'darwin'
  nodePath?: string
  helperPath?: string
}>

function initiatorFields(connection: RemoteConnectionRecord, binding: RemoteBinding, environment: RemoteEnvironment) {
  const { initiator } = connection
  if (!initiator) return {}
  if (initiator.backend !== 'wsl-bridge') return { initiator }
  const { account, namespace, transfer } = environment
  return {
    initiator,
    guest: { primary: binding.primary, actions: binding.actions, account, namespace, ...(transfer ? { transfer } : {}) },
  }
}

export type RemoteTransportCapabilities = Readonly<{
  read?: boolean
  write?: boolean
  list?: boolean
  publishNew?: boolean
  verifyDigest?: boolean
  exec?: boolean
  'sftp-search-v1'?: boolean
  'sftp-download-v1'?: boolean
  'sftp-binary-v1'?: boolean
}>

export type RemoteTransportStat = Readonly<{
  kind: 'file' | 'dir' | 'absent'
  size: U64
}>

export type RemoteTransportStream = Owned & Readonly<{
  pull(offset: U64, limit: number, budget: Budget): Promise<Result<Uint8Array>>
  finish(budget: Budget): Promise<Result<Readonly<{ size: U64; sha256: Hash }>>>
}>

export type RemoteTransportStage = Owned & Readonly<{
  readonly stageId: Id
  write(chunk: Uint8Array, budget: Budget): Promise<Result<true>>
  cleanup(): Promise<void>
}>

export type RemoteTransportHandle = Owned & Readonly<{
  readonly handle: Opaque
  readonly canPublishNew?: boolean
}>

export type RemoteProcessExit = Readonly<{
  exitCode: number | null
  signal: string | null
}>

export type RemoteOutputListener = (stream: 'stdout' | 'stderr', chunk: Uint8Array) => void

export type RemoteSpawnRequest = Readonly<{
  callId: Id
  environmentId: string
  rootId: string
  argv: readonly string[]
  cwdRelative: string
  timeoutMs: number
  policy: Hash
  configVersion: string
  env?: Readonly<Record<string, string>>
  graceMs?: number
}>

export type RemoteSpawnHandle = Owned & Readonly<{
  readonly callId: Id
  readonly reconcileId: Id
  readonly started: Promise<Result<true>>
  readonly exited: Promise<Result<RemoteProcessExit>>
  onOutput(listener: RemoteOutputListener): () => void
  terminate(): void
  waitForExit(timeoutMs: number): Promise<boolean>
}>

export interface RemoteTransportPort {
  capabilities(endpoint: Readonly<{
    origin: OriginRef
    environmentId: string
    rootId: string
  }>): Promise<Result<RemoteTransportCapabilities>>
  pinHost(request: Readonly<{
    host: string
    port: number
    environmentId?: string
  }>, budget: Budget): Promise<Result<readonly RemoteHostKeyCandidate[]>>
  open(endpoint: RemoteTransportEndpoint, budget: Budget): Promise<Result<RemoteTransportHandle>>
  probe(handle: Opaque, path: string, budget: Budget): Promise<Result<RemoteVerifiedTarget>>
  stat(handle: Opaque, relativePath: string, budget: Budget): Promise<Result<RemoteTransportStat>>
  list(handle: Opaque, relativePath: string, budget: Budget): Promise<Result<readonly Readonly<{ name: string; dir: boolean }>[]>>
  read(
    handle: Opaque,
    relativePath: string,
    purpose: 'preview' | 'search' | 'download' | 'copy',
    budget: Budget,
  ): Promise<Result<RemoteTransportStream>>
  stage(handle: Opaque, relativePath: string, budget: Budget): Promise<Result<RemoteTransportStage>>
  publishNew(handle: Opaque, stageId: Id, digest: Hash, budget: Budget): Promise<Result<Hash>>
  spawnBound(handle: Opaque, request: RemoteSpawnRequest, budget: Budget): Promise<Result<RemoteSpawnHandle>>
  close(handle: Opaque): Promise<void>
}

export interface RemoteHostKeyPort {
  scanCandidates(host: string, port: number, budget: Budget): Promise<Result<readonly RemoteHostKeyCandidate[]>>
  parseKnownHosts(pin: string): Result<readonly RemoteHostKeyCandidate[]>
  saveKnownHosts(
    host: string,
    port: number,
    key: RemoteHostKeyCandidate,
    budget: Budget,
  ): Promise<Result<true>>
  currentPin(host: string, port: number, budget: Budget): Promise<Result<string | undefined>>
}

export type RemoteLocalStat = Readonly<{
  kind: 'file' | 'dir' | 'absent'
  size: U64
}>

export type RemoteLocalReadStream = Owned & Readonly<{
  readonly size: U64
  pull(offset: U64, limit: number, budget: Budget): Promise<Result<Uint8Array>>
}>

export type RemoteLocalWriteStage = Owned & Readonly<{
  write(chunk: Uint8Array, budget: Budget): Promise<Result<true>>
  publishNew(digest: Hash, budget: Budget): Promise<Result<Hash>>
}>

/** Root context resolved by the feature before a local copy I/O effect. */
export type RemoteLocalRootContext = Readonly<{
  rootPath: string
  platform: 'darwin' | 'linux' | 'win32'
  writable: boolean
  deniedRoots: readonly string[]
  protectedHome?: string
}>

/** Injected local filesystem port for copies touching a local workspace root. */
export interface RemoteLocalIoPort {
  stat(rootId: string, relativePath: string, budget: Budget, context?: RemoteLocalRootContext): Promise<Result<RemoteLocalStat>>
  readStream(rootId: string, relativePath: string, budget: Budget, context?: RemoteLocalRootContext): Promise<Result<RemoteLocalReadStream>>
  writeNoReplace(rootId: string, relativePath: string, budget: Budget, context?: RemoteLocalRootContext): Promise<Result<RemoteLocalWriteStage>>
}

export type RemoteToolCallContext = Readonly<{
  origin: OriginRef
  callId?: Id
  signal?: AbortSignal
  budget?: Budget
}>

export type RemoteToolDefinition = Readonly<{
  name: RemoteToolName
  description: string
  parameters: unknown
  execute(input: unknown, context: RemoteToolCallContext): Promise<Result<unknown>>
}>

export interface RemoteToolRegistry {
  register(tool: RemoteToolDefinition): void
  unregister(name: string): void
}

export type RemoteBindingRequest = Readonly<{
  origin: OriginRef
  environmentId: string
  rootId: string
  path: string
  actions: readonly RemoteAction[]
  optIns: RemoteOptIns
  bindingId?: Id
  budget?: Budget
}>

export type RemoteBindingRevokeRequest = Readonly<{
  origin: OriginRef
  environmentId: string
  rootId: string
}>

export type RemoteHostKeyScanRequest = Readonly<{
  host: string
  port: number
  budget?: Budget
}>

export type RemoteHostKeySaveRequest = Readonly<{
  host: string
  port: number
  selected: RemoteHostKeyCandidate
  confirmed: boolean
  budget?: Budget
}>

export type RemoteConnectionSaveRequest = Readonly<{
  environmentId: string
  host: string
  port: number
  user: string
  platform: 'linux' | 'darwin'
  hostKeyFingerprint: string
  credentialRef: string
  helperDigest?: Hash
  connectionId?: Id
}>

export type RemoteConnectionRemoveRequest = Readonly<{
  environmentId: string
}>

export type RemoteCopyEndpointInput = Readonly<{
  environmentId?: string
  rootId: string
  relativePath: string
}>

export type RemoteCopyInput = Readonly<{
  origin: OriginRef
  from: RemoteCopyEndpointInput
  to: RemoteCopyEndpointInput
  signal?: AbortSignal
  budget?: Budget
}>

export type RemoteCopyResult = Readonly<{
  status: 'committed' | 'denied' | 'outcome-unknown'
  code: RemoteErrorCode
  from: string
  to: string
  bytes: number
  sha256: Hash | null
  digest?: Hash
  cleanup: 'done' | 'failed' | 'none'
  reconcileId?: Id
  cause?: RemoteErrorCode
  message: string
}>

export type RemoteBashInput = Readonly<{
  origin: OriginRef
  environmentId: string
  rootId: string
  command?: string
  argv?: readonly string[]
  cwdRelative?: string
  timeoutMs: number
  maxOutputBytes?: number
  signal?: AbortSignal
  budget?: Budget
}>

export type RemoteExecOutcome = Readonly<{
  status: 'exited' | 'timeout' | 'cancelled' | 'outcome-unknown'
  code: RemoteErrorCode
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  stdoutBytes: number
  stderrBytes: number
  truncated: Readonly<{ stdout: boolean; stderr: boolean }>
  timeoutMs: number
  reconcileId?: Id
  cleanup: 'done' | 'failed' | 'none'
  message: string
}>

export type RemoteFilesBindingGrant = Readonly<{
  origin: OriginRef
  environmentId: string
  rootId: string
  purpose: RemoteFilesPurpose
  bindingId: Id
  incarnation: Id
  bindingDigest: Hash
  grantDigest: Hash
  path: string
  verifiedTarget: RemoteVerifiedTarget
  requiredOptIns: readonly RemoteOptInKey[]
  capabilities: RemoteTransportCapabilities
  digest: Hash
}>

export type RemoteFilesAuthorizeRequest = Readonly<{
  origin: OriginRef
  environmentId: string
  rootId: string
  purpose: RemoteFilesPurpose
  budget: Budget
}>

export type RemoteFilesBindingProbe = Readonly<{
  grant: RemoteAuthorizationGrant
  verified: boolean
  optIns: Readonly<Record<RemoteFilesPurpose, ReturnType<typeof remoteFilesOptInsFor>>>
  digest: Hash
}>

export type RemoteAuthorizationWaitRequest = Readonly<{
  origin: OriginRef
  environmentId?: string
  rootId?: string
  budget: Budget
  leaseMs?: number
}>

export type RemoteAuthorizationWaitResult = Readonly<{ changed: boolean }>

/** Duck-typed metadata authorization surface consumed by the Files feature. */
export interface RemoteFilesAuthorizationPortShape {
  authorize(request: RemoteFilesAuthorizeRequest): Promise<Result<RemoteFilesBindingGrant>>
  listBindings(request?: Readonly<{ origin?: OriginRef }>): Promise<Result<readonly RemoteAuthorizationGrant[]>>
  probe(request: Readonly<{
    origin: OriginRef
    environmentId: string
    rootId: string
  }>): Promise<Result<RemoteFilesBindingProbe>>
  waitForAuthorizationChange(request: RemoteAuthorizationWaitRequest): Promise<Result<RemoteAuthorizationWaitResult>>
}

// This private association is made before the installed reader escapes.
// A copied record, a replacement reader or an old Host has no verifier.
type FilesCheck = (row: RemoteGrantRecord, request: RemoteFilesAuthorizeRequest, deployment: Id) => Promise<Result<true>>
const filesChecks = new WeakMap<object, FilesCheck>()
export function supervisedRemoteReader(read: RemoteGrantPort['read'], check: FilesCheck): RemoteGrantPort['read'] {
  const reader: RemoteGrantPort['read'] = (origin, budget) => read(origin, budget)
  filesChecks.set(reader, check)
  return reader
}

export type RemoteGrantPort = Readonly<{
  /** The original installed reader identity. Null means required but absent. */
  supervisedReader?: object | null
  /** Additional restriction only. Never supplies reader identity or authorization. */
  filesOnlyCurrent?: () => boolean
  read(origin: OriginRef, budget: Budget): Promise<Result<readonly RemoteGrantRecord[]>>
  replace(origin: OriginRef, record: RemoteGrantRecord, expected: Hash | null, budget: Budget): Promise<Result<true>>
}>

export type RemoteFeatureOptions = Readonly<{
  grants?: RemoteGrantPort
  liveSettings?: () => RemoteSettings
  store: RemoteSettingsStore
  transport: RemoteTransportPort
  hostKeys: RemoteHostKeyPort
  gate: FeatureGate
  manifest?: unknown
  localIo?: RemoteLocalIoPort
  toolRegistry?: RemoteToolRegistry
  onToolFailure?: (event: Readonly<{ tool: RemoteToolName; code: RemoteErrorCode; message: string }>) => void
  scheduler?: FeatureScheduler
  nowMonoMs?: () => number
  clock?: () => number
  newId?: () => Id
  leaseTtlMs?: number
  leaseConcurrency?: number
  copyConcurrency?: number
  windowsBinding?: RemoteWindowsBindingProvider
}>

export type RemoteFilesEndpointRequest = Readonly<{
  origin: OriginRef
  environmentId: string
  rootId: string
  authorization?: string
  budget: Budget
}>

export type RemoteFilesEndpoint = Readonly<{
  endpoint: RemoteTransportEndpoint
  target: RemoteVerifiedTarget
  grantDigest: Hash
  configVersion: string
}>

export interface RemoteFeature {
  readonly filesAuthorization: RemoteFilesAuthorizationPortShape
  filesEndpoint(request: RemoteFilesEndpointRequest): Promise<Result<RemoteFilesEndpoint>>
  readonly generation: number
  readonly disposed: boolean
  mountDecision(): RemoteMountDecision
  registeredTools(): readonly RemoteToolName[]
  refresh(): Promise<Result<RemoteMountDecision>>
  invokeTool(tool: string, raw: unknown, context: RemoteToolCallContext): Promise<Result<unknown>>
  remoteCopy(input: RemoteCopyInput): Promise<Result<RemoteCopyResult>>
  remoteBash(input: RemoteBashInput): Promise<Result<RemoteExecOutcome>>
  bindRoot(request: RemoteBindingRequest): Promise<Result<RemoteAuthorizationGrant>>
  invalidateInitiator(): Promise<void>
  revokeBinding(request: RemoteBindingRevokeRequest): Promise<Result<RemoteAuthorizationGrant>>
  listGrants(request?: Readonly<{ origin?: OriginRef }>): Promise<Result<readonly RemoteAuthorizationGrant[]>>
  scanHostKeys(request: RemoteHostKeyScanRequest): Promise<Result<readonly RemoteHostKeyCandidate[]>>
  saveHostKey(request: RemoteHostKeySaveRequest): Promise<Result<RemoteHostKeyRecord>>
  saveConnection(request: RemoteConnectionSaveRequest): Promise<Result<RemoteConnectionRecord>>
  removeConnection(request: RemoteConnectionRemoveRequest): Promise<Result<readonly RemoteAuthorizationGrant[]>>
  manage(op: string, raw: unknown): Promise<Result<unknown>>
  waitForAuthorizationChange(request: RemoteAuthorizationWaitRequest): Promise<Result<RemoteAuthorizationWaitResult>>
  dispose(): Promise<void>
}

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                               */
/* -------------------------------------------------------------------------- */

const INVALID_ORIGIN = 'an origin with session, epoch and hostRun is required'

function parseOrigin(value: unknown): Result<OriginRef> {
  if (!isRecord(value)
    || typeof value.session !== 'string' || value.session.length === 0
    || typeof value.epoch !== 'string' || value.epoch.length === 0
    || typeof value.hostRun !== 'string' || value.hostRun.length === 0) {
    return fail('invalid-arguments', INVALID_ORIGIN)
  }
  return ok({ session: value.session as Id, epoch: value.epoch as Id, hostRun: value.hostRun as Id })
}

function combineSignals(signals: readonly (AbortSignal | undefined)[]): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController()
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  const abort = (): void => { controller.abort() }
  for (const signal of active) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', abort, { once: true })
  }
  return {
    signal: controller.signal,
    dispose() {
      for (const signal of active) signal.removeEventListener('abort', abort)
    },
  }
}

function makeBudget(
  base: Budget | undefined,
  extra: AbortSignal | undefined,
  timeoutMs: number,
  nowMono: () => number,
): { budget: Budget; dispose(): void } {
  const combined = combineSignals([base?.signal, extra])
  const baseDeadline = base?.deadlineMonoMs ?? Number.POSITIVE_INFINITY
  const deadlineMonoMs = Math.min(baseDeadline, nowMono() + timeoutMs)
  return { budget: { signal: combined.signal, deadlineMonoMs }, dispose: combined.dispose }
}

function budgetFailure(budget: Budget, nowMono: () => number): RemoteErrorCode | null {
  if (budget.signal.aborted) return 'cancelled'
  if (!(nowMono() < budget.deadlineMonoMs)) return 'timeout'
  return null
}

function parseU64Big(value: unknown): bigint | null {
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/u.test(value)) return BigInt(value)
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  return null
}

function asU64(value: bigint): U64 {
  return value.toString() as U64
}

function authorityEnvironment(environment: RemoteEnvironment): unknown {
  const { displayName: _displayName, ...authority } = environment
  return authority
}

function computeBindingDigest(
  manifest: RemoteManifest,
  environment: RemoteEnvironment,
  binding: RemoteBinding,
  grantedActions: readonly RemoteAction[],
  optIns: RemoteOptIns,
  bindingId: Id,
  path: string,
): Hash {
  return digestValue({
    configVersion: manifest.configVersion,
    environment: authorityEnvironment(environment),
    binding,
    actions: [...grantedActions].sort(),
    optIns,
    bindingId,
    path,
  })
}

function grantDigestOf(grant: Omit<RemoteAuthorizationGrant, 'digest'>): Hash {
  return digestValue({
    key: grant.key,
    origin: grant.origin,
    environmentId: grant.environmentId,
    rootId: grant.rootId,
    bindingId: grant.bindingId,
    bindingDigest: grant.bindingDigest,
    path: grant.path,
    verifiedTarget: grant.verifiedTarget,
    incarnation: grant.incarnation,
    state: grant.state,
    actions: [...grant.actions].sort(),
    optIns: grant.optIns,
    reason: grant.reason ?? null,
  })
}

function makeGrant(input: Omit<RemoteAuthorizationGrant, 'digest'>): RemoteAuthorizationGrant {
  return { ...input, digest: grantDigestOf(input) }
}

function withGrantState(
  grant: RemoteAuthorizationGrant,
  state: RemoteGrantState,
  reason: RemoteErrorCode | undefined,
  verifiedTarget: RemoteVerifiedTarget | null,
): RemoteAuthorizationGrant {
  return makeGrant({
    key: grant.key,
    origin: grant.origin,
    environmentId: grant.environmentId,
    rootId: grant.rootId,
    bindingId: grant.bindingId,
    bindingDigest: grant.bindingDigest,
    path: grant.path,
    verifiedTarget,
    incarnation: grant.incarnation,
    state,
    actions: grant.actions,
    optIns: grant.optIns,
    ...(reason === undefined ? {} : { reason }),
  })
}

interface ValidatedEndpoint {
  grant: RemoteAuthorizationGrant
  environment: RemoteEnvironment
  binding: RemoteBinding
  connection: RemoteConnectionRecord
}

function connectionMatchesWindows(
  connection: RemoteConnectionRecord,
  binding: RemoteWindowsBinding | null,
): boolean {
  if (binding === null) return true
  if (binding.state !== 'active') return false
  return connection.initiator?.backend === binding.backend
    && connection.initiator?.generation === binding.generation
}

function revalidateEndpointGrant(input: Readonly<{
  state: RemoteStoredState
  manifest: RemoteManifest
  origin: OriginRef
  environmentId: string
  rootId: string
  actions: readonly RemoteAction[]
  optIns?: readonly RemoteOptInKey[]
}>): Result<ValidatedEndpoint> {
  const grant = input.state.grants.find(entry =>
    entry.environmentId === input.environmentId
    && entry.rootId === input.rootId
    && entry.origin.session === input.origin.session
    && entry.origin.epoch === input.origin.epoch
    && entry.origin.hostRun === input.origin.hostRun)
  if (grant === undefined) return fixedFail('endpoint-not-registered')
  if (!sameOrigin(grant.origin, input.origin)) return fixedFail('endpoint-not-registered')
  if (grant.state === 'revoked') return fixedFail('endpoint-revoked')
  const environment = input.manifest.environments.find(entry => entry.environmentId === input.environmentId)
  if (environment === undefined) return fixedFail('endpoint-not-registered')
  if (input.manifest.revocations.some(entry => entry.environmentId === input.environmentId)) {
    return fixedFail('endpoint-revoked')
  }
  const binding = input.manifest.bindings.find(entry =>
    entry.primary === grant.key.primarySpelling && entry.environmentId === input.environmentId && entry.rootId === input.rootId)
  if (binding === undefined) return fixedFail('endpoint-not-registered')
  if (grant.state === 'withheld') return fixedFail('endpoint-withheld')
  if (grant.verifiedTarget === null) return fixedFail('endpoint-withheld')
  if (grant.environmentId !== input.environmentId || grant.rootId !== input.rootId) return fixedFail('endpoint-withheld')
  if (grant.path !== binding.path) return fixedFail('endpoint-withheld')
  if (binding.bindingId !== undefined && binding.bindingId !== grant.bindingId) return fixedFail('endpoint-withheld')
  if (grantDigestOf(grant) !== grant.digest) return fixedFail('endpoint-withheld')
  const expectedBindingDigest = computeBindingDigest(
    input.manifest,
    environment,
    binding,
    grant.actions,
    grant.optIns,
    grant.bindingId,
    grant.path,
  )
  if (expectedBindingDigest !== grant.bindingDigest) return fixedFail('endpoint-withheld')
  // The manifest binding must still cover every granted action/opt-in.
  if (!grant.actions.every(action => binding.actions.includes(action))) return fixedFail('endpoint-withheld')
  if (!optInsSatisfy(bindingOptIns(binding), grant.optIns === undefined ? [] : REMOTE_OPT_IN_KEYS.filter(key => grant.optIns[key] === 'stable-path'))) {
    return fixedFail('endpoint-withheld')
  }
  for (const action of input.actions) {
    if (!grant.actions.includes(action)) return fixedFail('action-not-allowed')
  }
  for (const key of input.optIns ?? []) {
    if (grant.optIns[key] !== 'stable-path') return fixedFail('capability-missing')
    if (binding[key] !== 'stable-path') return fixedFail('capability-missing')
  }
  const connection = input.state.connections.find(entry => entry.environmentId === input.environmentId)
  if (connection === undefined) return fixedFail('endpoint-not-registered')
  if (connection.hostKeyFingerprint !== environment.hostKey) return fixedFail('host-key-mismatch')
  if (connection.host !== environment.connection.host || connection.port !== environment.connection.port) {
    return fixedFail('endpoint-not-registered')
  }
  return ok({ grant, environment, binding, connection })
}

function containsSecretMaterial(value: unknown, depth = 0): boolean {
  if (depth > 10) return true
  if (typeof value === 'string') return value.includes('-----BEGIN')
  if (Array.isArray(value)) return value.some(entry => containsSecretMaterial(entry, depth + 1))
  if (!isRecord(value)) return false
  const forbiddenKeys = new Set([
    'privateKey', 'private_key', 'password', 'passphrase', 'secret', 'secrets', 'credential', 'credentials',
    'hostKey', 'hostKeyLine', 'knownHosts', 'knownHostsLine', 'known_hosts', 'rawKey', 'rawPrivateKey',
    'authorizedKey', 'keyMaterial', 'token', 'socketTicket', 'pin', 'deployed',
  ])
  for (const [key, entry] of Object.entries(value)) {
    if (forbiddenKeys.has(key)) return true
    if (key === 'credentialRef') continue
    if (containsSecretMaterial(entry, depth + 1)) return true
  }
  return false
}

function validateOriginValue(value: unknown): value is OriginRef {
  return isRecord(value)
    && typeof value.session === 'string' && value.session.length > 0
    && typeof value.epoch === 'string' && value.epoch.length > 0
    && typeof value.hostRun === 'string' && value.hostRun.length > 0
}

function validateOptInsValue(value: unknown): Result<RemoteOptIns> {
  if (!isRecord(value) || !hasOnlyKeys(value, REMOTE_OPT_IN_KEYS)) return fixedFail('storage-failed')
  for (const key of REMOTE_OPT_IN_KEYS) {
    if (value[key] !== undefined && value[key] !== 'stable-path') return fixedFail('storage-failed')
  }
  return ok({
    ...(value.directoryListing === 'stable-path' ? { directoryListing: 'stable-path' as const } : {}),
    ...(value.filePreview === 'stable-path' ? { filePreview: 'stable-path' as const } : {}),
    ...(value.fileSearch === 'stable-path' ? { fileSearch: 'stable-path' as const } : {}),
    ...(value.fileDownload === 'stable-path' ? { fileDownload: 'stable-path' as const } : {}),
  })
}

function validateConnectionRecord(raw: unknown): Result<RemoteConnectionRecord> {
  if (!isRecord(raw)) return fixedFail('storage-failed')
  const allowed = ['connectionId', 'environmentId', 'host', 'port', 'user', 'platform', 'hostKeyFingerprint', 'credentialRef', 'helperDigest', 'initiator']
  if (!hasOnlyKeys(raw, allowed)) return fixedFail('storage-failed')
  if (!isSafeLabelValue(raw.connectionId) || !isSafeLabelValue(raw.environmentId)) return fixedFail('storage-failed')
  const host = validateRemoteHost(raw.host)
  if (!host.ok) return fixedFail('storage-failed')
  const port = validateRemotePort(raw.port)
  if (!port.ok) return fixedFail('storage-failed')
  if (typeof raw.user !== 'string' || raw.user.length === 0 || raw.user.length > 64 || raw.user.startsWith('-')
    || /\s/u.test(raw.user) || raw.user.includes('\0')) {
    return fixedFail('storage-failed')
  }
  if (raw.platform !== 'linux' && raw.platform !== 'darwin') return fixedFail('storage-failed')
  if (typeof raw.hostKeyFingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/u.test(raw.hostKeyFingerprint)) {
    return fixedFail('storage-failed')
  }
  if (!isSafeLabelValue(raw.credentialRef)) return fixedFail('storage-failed')
  if (raw.helperDigest !== undefined && !isHashText(raw.helperDigest)) return fixedFail('storage-failed')
  let initiator: RemoteConnectionRecord['initiator']
  if (raw.initiator !== undefined) {
    if (!isRecord(raw.initiator) || !hasExactKeys(raw.initiator, ['backend', 'generation'])) return fixedFail('storage-failed')
    if (raw.initiator.backend !== 'windows-openssh' && raw.initiator.backend !== 'wsl-bridge') return fixedFail('storage-failed')
    if (!isSafeLabelValue(raw.initiator.generation)) return fixedFail('storage-failed')
    initiator = { backend: raw.initiator.backend, generation: raw.initiator.generation as Id }
  }
  return ok({
    connectionId: raw.connectionId as Id,
    environmentId: raw.environmentId,
    host: host.value,
    port: port.value,
    user: raw.user,
    platform: raw.platform,
    hostKeyFingerprint: raw.hostKeyFingerprint,
    credentialRef: raw.credentialRef,
    ...(raw.helperDigest === undefined ? {} : { helperDigest: raw.helperDigest }),
    ...(initiator === undefined ? {} : { initiator }),
  })
}

function validateHostKeyRecord(raw: unknown): Result<RemoteHostKeyRecord> {
  if (!isRecord(raw) || !hasExactKeys(raw, ['host', 'port', 'type', 'fingerprint', 'digest'])) {
    return fixedFail('storage-failed')
  }
  const host = validateRemoteHost(raw.host)
  if (!host.ok) return fixedFail('storage-failed')
  const port = validateRemotePort(raw.port)
  if (!port.ok) return fixedFail('storage-failed')
  const candidate = parseHostKeyCandidate({ type: raw.type, fingerprint: raw.fingerprint })
  if (!candidate.ok) return fixedFail('storage-failed')
  const expectedDigest = digestValue({ host: host.value, port: port.value, type: candidate.value.type, fingerprint: candidate.value.fingerprint })
  if (!isHashText(raw.digest) || raw.digest !== expectedDigest) return fixedFail('storage-failed')
  return ok({
    host: host.value,
    port: port.value,
    type: candidate.value.type,
    fingerprint: candidate.value.fingerprint,
    digest: raw.digest,
  })
}

function validateGrantRecord(raw: unknown, fromAuthority = false): Result<RemoteAuthorizationGrant> {
  if (!isRecord(raw)) return fixedFail('storage-failed')
  const allowed = [
    'key', 'origin', 'environmentId', 'rootId', 'bindingId', 'bindingDigest', 'path', 'verifiedTarget',
    'incarnation', 'state', 'actions', 'optIns', 'digest', 'reason',
  ]
  if (!hasOnlyKeys(raw, allowed)) return fixedFail('storage-failed')
  if (!isRecord(raw.key) || typeof raw.key.store !== 'string' || typeof raw.key.primarySpelling !== 'string') {
    return fixedFail('storage-failed')
  }
  if (!validateOriginValue(raw.origin)) return fixedFail('storage-failed')
  if (!isValidEnvironmentId(raw.environmentId) || !isValidRootId(raw.rootId)) return fixedFail('storage-failed')
  if (!isSafeLabelValue(raw.bindingId) || !isSafeLabelValue(raw.incarnation)) return fixedFail('storage-failed')
  if (!isHashText(raw.bindingDigest) || (!fromAuthority && !isHashText(raw.digest))) return fixedFail('storage-failed')
  const path = validateRemotePath(raw.path, 'absolute')
  if (!path.ok) return fixedFail('storage-failed')
  let verifiedTarget: RemoteVerifiedTarget | null = null
  if (raw.verifiedTarget !== null) {
    if (!isRecord(raw.verifiedTarget) || !hasExactKeys(raw.verifiedTarget, ['kind', 'value'])) return fixedFail('storage-failed')
    if (raw.verifiedTarget.kind !== 'object' && raw.verifiedTarget.kind !== 'path') return fixedFail('storage-failed')
    if (typeof raw.verifiedTarget.value !== 'string' || raw.verifiedTarget.value.length === 0 || raw.verifiedTarget.value.includes('\0')) {
      return fixedFail('storage-failed')
    }
    verifiedTarget = { kind: raw.verifiedTarget.kind, value: raw.verifiedTarget.value }
  }
  if (raw.state !== 'registered' && raw.state !== 'withheld' && raw.state !== 'revoked') return fixedFail('storage-failed')
  if (!Array.isArray(raw.actions) || raw.actions.length < 1) return fixedFail('storage-failed')
  const actions: RemoteAction[] = []
  for (const action of raw.actions) {
    if (action !== 'read' && action !== 'write' && action !== 'exec') return fixedFail('storage-failed')
    if (actions.includes(action)) return fixedFail('storage-failed')
    actions.push(action)
  }
  const optIns = validateOptInsValue(raw.optIns)
  if (!optIns.ok) return optIns
  if (raw.reason !== undefined && !isRemoteErrorCode(raw.reason)) return fixedFail('storage-failed')
  const grant = makeGrant({
    key: { store: raw.key.store as Key['store'], primarySpelling: raw.key.primarySpelling },
    origin: raw.origin,
    environmentId: raw.environmentId,
    rootId: raw.rootId,
    bindingId: raw.bindingId as Id,
    bindingDigest: raw.bindingDigest,
    path: path.value,
    verifiedTarget,
    incarnation: raw.incarnation as Id,
    state: raw.state,
    actions,
    optIns: optIns.value,
    ...(raw.reason === undefined ? {} : { reason: raw.reason }),
  })
  if (!fromAuthority && grant.digest !== raw.digest) return fixedFail('storage-failed')
  return ok(grant)
}

function validateStoredState(raw: unknown): Result<RemoteStoredState> {
  if (!isRecord(raw) || containsSecretMaterial(raw)) return fixedFail('storage-failed')
  const settings = raw.settings === undefined ? {} : raw.settings
  if (!isRecord(settings)) return fixedFail('storage-failed')
  const rawConnections = raw.connections === undefined ? [] : raw.connections
  const rawHostKeys = raw.hostKeys === undefined ? [] : raw.hostKeys
  const rawGrants = raw.grants === undefined ? [] : raw.grants
  if (!Array.isArray(rawConnections) || !Array.isArray(rawHostKeys) || !Array.isArray(rawGrants)) {
    return fixedFail('storage-failed')
  }
  const connections: RemoteConnectionRecord[] = []
  for (const entry of rawConnections) {
    const parsed = validateConnectionRecord(entry)
    if (!parsed.ok) return parsed
    connections.push(parsed.value)
  }
  const hostKeys: RemoteHostKeyRecord[] = []
  for (const entry of rawHostKeys) {
    const parsed = validateHostKeyRecord(entry)
    if (!parsed.ok) return parsed
    hostKeys.push(parsed.value)
  }
  const grants: RemoteAuthorizationGrant[] = []
  for (const entry of rawGrants) {
    const parsed = validateGrantRecord(entry)
    if (!parsed.ok) return parsed
    grants.push(parsed.value)
  }
  return ok({
    settings: settings as RemoteSettings,
    connections,
    hostKeys,
    grants,
  })
}

/* -------------------------------------------------------------------------- */
/* Feature implementation                                                     */
/* -------------------------------------------------------------------------- */

interface TrackedHandle {
  readonly handle: RemoteTransportHandle
  readonly environmentId: string
  readonly rootId: string
  inFlight: number
  closeRequested: boolean
  closed: boolean
  closing?: Promise<'done' | 'failed'>
}

interface AuthWaiter {
  readonly origin: OriginRef
  readonly environmentId: string | undefined
  readonly rootId: string | undefined
  readonly finish: (result: Result<RemoteAuthorizationWaitResult>) => void
}

interface PreviewSink {
  stdout(chunk: Uint8Array): void
  stderr(chunk: Uint8Array): void
  result(): Readonly<{
    stdout: string
    stderr: string
    stdoutBytes: number
    stderrBytes: number
    truncated: { stdout: boolean; stderr: boolean }
  }>
}

function trimUtf8Tail(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 0) return bytes
  let index = bytes.length - 1
  let continuation = 0
  while (index >= 0 && continuation < 3 && (bytes[index]! & 0xc0) === 0x80) {
    index -= 1
    continuation += 1
  }
  if (index < 0) return bytes
  const lead = bytes[index]!
  let expected = 1
  if ((lead & 0x80) === 0) expected = 1
  else if ((lead & 0xe0) === 0xc0) expected = 2
  else if ((lead & 0xf0) === 0xe0) expected = 3
  else if ((lead & 0xf8) === 0xf0) expected = 4
  else return bytes
  const available = bytes.length - index
  return available < expected ? bytes.subarray(0, index) : bytes
}

function createPreviewSink(stdoutCap: number, stderrCap: number): PreviewSink {
  const stdoutChunks: Uint8Array[] = []
  const stderrChunks: Uint8Array[] = []
  let stdoutRetained = 0
  let stderrRetained = 0
  let stdoutObserved = 0
  let stderrObserved = 0
  let stdoutTruncated = false
  let stderrTruncated = false

  const append = (chunks: Uint8Array[], chunk: Uint8Array, retained: number, cap: number): { retained: number; truncated: boolean } => {
    const remaining = cap - retained
    if (remaining <= 0) return { retained, truncated: chunk.length > 0 }
    const take = Math.min(remaining, chunk.length)
    if (take > 0) chunks.push(chunk.slice(0, take))
    return { retained: retained + take, truncated: chunk.length > take }
  }

  const decode = (chunks: readonly Uint8Array[]): string => {
    let total = 0
    for (const chunk of chunks) total += chunk.length
    if (total === 0) return ''
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.length
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(trimUtf8Tail(merged))
  }

  return {
    stdout(chunk) {
      stdoutObserved += chunk.length
      const result = append(stdoutChunks, chunk, stdoutRetained, stdoutCap)
      stdoutRetained = result.retained
      if (result.truncated) stdoutTruncated = true
    },
    stderr(chunk) {
      stderrObserved += chunk.length
      const result = append(stderrChunks, chunk, stderrRetained, stderrCap)
      stderrRetained = result.retained
      if (result.truncated) stderrTruncated = true
    },
    result() {
      return {
        stdout: decode(stdoutChunks),
        stderr: decode(stderrChunks),
        stdoutBytes: stdoutObserved,
        stderrBytes: stderrObserved,
        truncated: { stdout: stdoutTruncated, stderr: stderrTruncated },
      }
    },
  }
}

function parseOptInsInput(raw: unknown): Result<RemoteOptIns> {
  if (raw === undefined) return ok({})
  if (!isRecord(raw) || !hasOnlyKeys(raw, REMOTE_OPT_IN_KEYS)) {
    return fail('invalid-arguments', 'optIns contains unknown fields')
  }
  for (const key of REMOTE_OPT_IN_KEYS) {
    if (raw[key] !== undefined && raw[key] !== 'stable-path') {
      return fail('invalid-arguments', 'optIns values must be stable-path')
    }
  }
  return ok({
    ...(raw.directoryListing === 'stable-path' ? { directoryListing: 'stable-path' as const } : {}),
    ...(raw.filePreview === 'stable-path' ? { filePreview: 'stable-path' as const } : {}),
    ...(raw.fileSearch === 'stable-path' ? { fileSearch: 'stable-path' as const } : {}),
    ...(raw.fileDownload === 'stable-path' ? { fileDownload: 'stable-path' as const } : {}),
  })
}

function parseActionsInput(raw: unknown): Result<readonly RemoteAction[]> {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 3) {
    return fail('invalid-arguments', 'actions must contain 1..3 actions')
  }
  const actions: RemoteAction[] = []
  for (const action of raw) {
    if (action !== 'read' && action !== 'write' && action !== 'exec') {
      return fail('invalid-arguments', 'actions must be read, write or exec')
    }
    if (actions.includes(action)) return fail('invalid-arguments', 'actions must be unique')
    actions.push(action)
  }
  return ok(actions)
}

function validateRequestOptIns(optIns: RemoteOptIns, actions: readonly RemoteAction[]): Result<true> {
  const any = REMOTE_OPT_IN_KEYS.some(key => optIns[key] !== undefined)
  if (!any) return ok(true)
  if (!actions.includes('read')) return fail('invalid-arguments', 'file opt-ins require the read action')
  for (const key of ['filePreview', 'fileSearch', 'fileDownload'] as const) {
    if (optIns[key] !== undefined && optIns.directoryListing !== 'stable-path') {
      return fail('invalid-arguments', 'file preview/search/download require directoryListing')
    }
  }
  return ok(true)
}

function parseVerifiedTarget(raw: unknown): RemoteVerifiedTarget | null {
  if (!isRecord(raw) || !hasExactKeys(raw, ['kind', 'value'])) return null
  if (raw.kind !== 'object' && raw.kind !== 'path') return null
  if (typeof raw.value !== 'string' || raw.value.length === 0 || raw.value.length > 4096 || raw.value.includes('\0')) return null
  return { kind: raw.kind, value: raw.value }
}

function sameVerifiedTarget(left: RemoteVerifiedTarget | null, right: RemoteVerifiedTarget | null): boolean {
  if (left === null || right === null) return left === right
  return left.kind === right.kind && left.value === right.value
}

function safeEndpointLabel(endpoint: RemoteParsedCopyEndpoint): string {
  const env = endpoint.environmentId === 'local' ? 'local' : endpoint.environmentId.slice(0, 64)
  const root = endpoint.rootId.slice(0, 64)
  const path = endpoint.relativePath.slice(0, 96)
  return `${env}/${root}:${path}`
}

function copyResult(
  status: RemoteCopyResult['status'],
  code: RemoteErrorCode,
  from: string,
  to: string,
  extra: Partial<RemoteCopyResult> = {},
): RemoteCopyResult {
  return {
    status,
    code,
    from,
    to,
    bytes: extra.bytes ?? 0,
    sha256: extra.sha256 ?? null,
    cleanup: extra.cleanup ?? 'none',
    message: extra.message ?? REMOTE_ERROR_MESSAGES[code],
    ...(extra.digest === undefined ? {} : { digest: extra.digest }),
    ...(extra.reconcileId === undefined ? {} : { reconcileId: extra.reconcileId }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  }
}

function execOutcome(
  status: RemoteExecOutcome['status'],
  code: RemoteErrorCode,
  timeoutMs: number,
  extra: Partial<RemoteExecOutcome> = {},
): RemoteExecOutcome {
  return {
    status,
    code,
    exitCode: extra.exitCode ?? null,
    signal: extra.signal ?? null,
    stdout: extra.stdout ?? '',
    stderr: extra.stderr ?? '',
    stdoutBytes: extra.stdoutBytes ?? 0,
    stderrBytes: extra.stderrBytes ?? 0,
    truncated: extra.truncated ?? { stdout: false, stderr: false },
    timeoutMs: extra.timeoutMs ?? timeoutMs,
    cleanup: extra.cleanup ?? 'none',
    message: extra.message ?? REMOTE_ERROR_MESSAGES[code],
    ...(extra.reconcileId === undefined ? {} : { reconcileId: extra.reconcileId }),
  }
}

const NON_COMMIT_COPY_CODES: ReadonlySet<RemoteErrorCode> = new Set([
  'destination-exists',
  'destination-read-only',
  'action-not-allowed',
  'capability-missing',
  'no-overwrite-missing',
  'invalid-path',
  'verification-failed',
])

/**
 * Create the remote personal SSH feature entry. The returned feature owns
 * only protocol state; callers refresh after external settings changes and
 * every tool/operation is admitted through the injected FeatureGate.
 */
export function createRemoteFeature(options: RemoteFeatureOptions): RemoteFeature {
  const store = options.store
  const transport = options.transport
  const hostKeys = options.hostKeys
  const gate = options.gate
  const localIo = options.localIo
  const toolRegistry = options.toolRegistry
  const nowMono = options.nowMonoMs ?? defaultNowMonoMs
  const newId = options.newId ?? defaultNewId
  const scheduler = options.scheduler ?? defaultScheduler
  const leaseTtlMs = Math.min(60_000, Math.max(1, options.leaseTtlMs ?? REMOTE_LIMITS.authLeaseTtlMs))
  const leaseConcurrency = Math.min(16, Math.max(1, options.leaseConcurrency ?? REMOTE_LIMITS.authLeaseConcurrent))
  const copyConcurrency = Math.max(1, options.copyConcurrency ?? REMOTE_LIMITS.copyConcurrent)
  const manifestResult = parseRemoteManifest(options.manifest)

  let decision: RemoteMountDecision = evaluateRemoteMount(undefined, options.manifest)
  let mounted = false
  let registered: RemoteToolName[] = []
  let generation = 0
  let disposedFlag = false
  let disposePromise: Promise<void> | undefined
  let lastAuthFingerprint: string | undefined
  let activeCopies = 0
  const tracked = new Set<TrackedHandle>()
  const waiters = new Set<AuthWaiter>()

  const fixedFailure = <T = never>(code: RemoteErrorCode): Result<T> => fail(code, REMOTE_ERROR_MESSAGES[code])

  const supervised = options.grants?.supervisedReader
  const verifyFiles = supervised && filesChecks.get(supervised)
  const filesOnly = options.grants?.filesOnlyCurrent
  const available = (): boolean => {
    if (filesOnly === undefined) return true
    try { return !disposedFlag && !!verifyFiles && filesOnly() === true } catch { return false }
  }
  const grantSnapshots = new WeakMap<RemoteStoredState, readonly RemoteGrantRecord[]>()

  const readWindowsBinding = async (purpose?: 'mount'): Promise<Result<RemoteWindowsBinding | null>> => {
    if (options.windowsBinding === undefined) return ok(null)
    try {
      const result = await options.windowsBinding(purpose)
      if (!result.ok) return fixedFailure('windows-initiator-unavailable')
      const binding = result.value
      if (binding === null) return ok(null)
      if (binding.state === 'active') {
        if ((binding.backend !== 'windows-openssh' && binding.backend !== 'wsl-bridge')
          || !isSafeLabelValue(binding.generation)) {
          return fixedFailure('windows-initiator-unavailable')
        }
      }
      return ok(binding)
    } catch {
      return fixedFailure('windows-initiator-unavailable')
    }
  }

  // Production grants are read from the Owner for a live origin. The
  // connection store never supplies authorization, even after a restart.
  const loadStored = async (
    origin?: OriginRef, budget?: Budget, checkProbe?: () => RemoteErrorCode | null,
  ): Promise<Result<RemoteStoredState>> => {
    try {
      if (!available()) return fixedFailure('remote-disabled')
      const loaded = await store.load()
      if (!available()) return fixedFailure('remote-disabled')
      const afterLoad = checkProbe?.()
      if (afterLoad) return fixedFailure(afterLoad)
      if (!loaded.ok) return fixedFailure('storage-failed')
      if (!options.grants) {
        const validated = validateStoredState(loaded.value)
        if (!validated.ok) return validated
        const windows = await readWindowsBinding()
        if (!windows.ok) return windows
        if (windows.value === null) return validated
        const grants = validated.value.grants.map(grant => {
          if (grant.state !== 'registered') return grant
          const current = validated.value.connections.find(item => item.environmentId === grant.environmentId)
          return current === undefined || !connectionMatchesWindows(current, windows.value)
            ? withGrantState(grant, 'withheld', 'endpoint-withheld', null)
            : grant
        })
        return ok({ ...validated.value, grants })
      }
      const metadata = validateStoredState({ ...loaded.value, settings: options.liveSettings?.() ?? loaded.value.settings, grants: [] })
       if (!metadata.ok || !origin) return metadata
       const windows = await readWindowsBinding()
       if (!windows.ok) return windows
       if (!available()) return fixedFailure('remote-disabled')
       const beforeRead = checkProbe?.()
       if (beforeRead) return fixedFailure(beforeRead)
       const records = await options.grants.read(origin, budget ?? { signal: AbortSignal.timeout(15000), deadlineMonoMs: nowMono() + 15000 })
      if (!available()) return fixedFailure('remote-disabled')
      if (!records.ok) return fixedFailure('admission-denied')
      const grants: RemoteAuthorizationGrant[] = []
      for (const row of records.value) {
        // Prior migration targets do not contain a verified S6-5 binding.
        if (!row.target.startsWith('binding-v1:')) continue
        const details: unknown = JSON.parse(row.target.slice('binding-v1:'.length))
        if (!isRecord(details) || typeof details.connection !== 'string') return fixedFailure('storage-failed')
        const { connection, deployment, ...fields } = details
        if (typeof deployment !== 'string') return fixedFailure('storage-failed')
        const { digest, target, ...identity } = row
        if (digestValue({ ...identity, target }) !== digest) return fixedFailure('storage-failed')
        const checked = validateGrantRecord({ ...fields, ...identity, origin }, true)
        if (!checked.ok) return checked
         const current = metadata.value.connections.find(item => item.environmentId === row.environmentId)
         const connectionAllowed = current !== undefined && connectionMatchesWindows(current, windows.value)
         const connectionInvalid = !current || digestValue(current) !== connection || !manifestResult.ok
           || deployment !== manifestResult.value.configVersion || !connectionAllowed
         grants.push(row.state === 'registered' && connectionInvalid
           ? withGrantState(checked.value, 'withheld', 'endpoint-withheld', null) : checked.value)
      }
      const snapshot = { ...metadata.value, grants }
      grantSnapshots.set(snapshot, records.value)
      return ok(snapshot)
    } catch (error) {
      return failRemote(error, 'storage-failed')
    }
  }

  const sshFrame = (state: RemoteStoredState, grant: RemoteAuthorizationGrant) => {
    const rows = grantSnapshots.get(state)?.filter(item =>
      item.environmentId === grant.environmentId && item.rootId === grant.rootId)
    const row = rows?.[0]
    if (!row || rows?.length !== 1 || row.incarnation !== grant.incarnation ||
      row.state !== 'registered' || !manifestResult.ok) return {}
    return { ssh: { environment: row.environmentId, binding: row.digest, deployment: manifestResult.value.configVersion as Id } }
  }

  const saveGrant = async (
    grant: RemoteAuthorizationGrant, before: RemoteStoredState, budget: Budget,
    fallback: (state: RemoteStoredState) => Result<RemoteStoredState>,
  ): Promise<Result<RemoteStoredState>> => {
    if (!options.grants) return updateStored(fallback)
    const { origin, key, environmentId, rootId, incarnation, state, actions, bindingId, bindingDigest, path, verifiedTarget, optIns, reason } = grant
    const same = (row: { environmentId: string; rootId: string }) => row.environmentId === environmentId && row.rootId === rootId
    const connection = before.connections.find(item => item.environmentId === environmentId)
    if (!manifestResult.ok) return fixedFailure('deployment-invalid')
    const target = 'binding-v1:' + JSON.stringify({ deployment: manifestResult.value.configVersion, bindingId, bindingDigest, path, verifiedTarget, optIns, reason, connection: digestValue(connection ?? null) })
    const record = { key, environmentId: environmentId as Id, rootId: rootId as Id, incarnation, state, actions, target }
    const snapshot = grantSnapshots.get(before)
    if (!snapshot) return fixedFailure('admission-denied')
    const current = snapshot.find(same)
    const saved = await options.grants.replace(origin, { ...record, digest: digestValue(record) }, current?.digest ?? null, budget)
    if (!saved.ok) {
      return fixedFailure(isRemoteErrorCode(saved.error.code) ? saved.error.code : 'admission-denied')
    }
    return ok({ ...before, grants: [...before.grants.filter(item => !same(item)), grant] })
  }

  const updateStored = async (
    mutator: (state: RemoteStoredState) => Result<RemoteStoredState>,
  ): Promise<Result<RemoteStoredState>> => {
    let mutatedCode: RemoteErrorCode | undefined
    try {
      const updated = await store.update(current => {
        const validated = validateStoredState(current)
        if (!validated.ok) return validated
        const next = mutator(validated.value)
        if (!next.ok) {
          mutatedCode = isRemoteErrorCode(next.error.code) ? next.error.code : 'storage-failed'
          return fixedFailure(mutatedCode)
        }
        return validateStoredState(next.value)
      })
      if (!updated.ok) {
        if (mutatedCode !== undefined) return fixedFailure(mutatedCode)
        const code = isRemoteErrorCode(updated.error.code) ? updated.error.code : 'storage-failed'
        return fixedFailure(code)
      }
      return validateStoredState(updated.value)
    } catch (error) {
      return failRemote(error, 'storage-failed')
    }
  }

  const authFingerprintOf = (state: RemoteStoredState): string => {
    const manifest = manifestResult.ok ? manifestResult.value : null
    try {
      return digestValue({
        settings: state.settings,
        connections: state.connections,
        hostKeys: state.hostKeys,
        grants: state.grants,
        manifest,
      })
    } catch {
      return digestValue({
        settingsKeys: Object.keys(state.settings).sort(),
        connections: state.connections,
        hostKeys: state.hostKeys,
        grants: state.grants,
        manifest: manifest === null ? null : manifest.configVersion,
      })
    }
  }

  const syncAuthFingerprint = (state: RemoteStoredState): void => {
    lastAuthFingerprint = authFingerprintOf(state)
  }

  const finishWaiter = (waiter: AuthWaiter, result: Result<RemoteAuthorizationWaitResult>): void => {
    waiter.finish(result)
  }

  const notifyWaiters = (event?: Readonly<{ environmentId?: string; rootId?: string }>): void => {
    for (const waiter of [...waiters]) {
      if (event !== undefined) {
        if (waiter.environmentId !== undefined && event.environmentId !== undefined && waiter.environmentId !== event.environmentId) continue
        if (waiter.rootId !== undefined && event.rootId !== undefined && waiter.rootId !== event.rootId) continue
      }
      finishWaiter(waiter, ok({ changed: true }))
    }
  }

  const closeTrackedNow = (entry: TrackedHandle): Promise<'done' | 'failed'> => {
    if (entry.closing) return entry.closing
    entry.closed = true
    entry.closing = Promise.resolve().then(async () => {
      let failed = false
      try { await transport.close(entry.handle.handle) } catch { failed = true }
      try { await entry.handle.dispose() } catch { failed = true }
      tracked.delete(entry)
      return failed ? 'failed' as const : 'done' as const
    })
    return entry.closing
  }

  const finishTracked = async (entry: TrackedHandle): Promise<'done' | 'failed'> => {
    if (entry.closing) return entry.closing
    entry.inFlight -= 1
    return entry.inFlight > 0 ? 'done' : closeTrackedNow(entry)
  }

  const closeTrackedFor = async (
    predicate: (entry: TrackedHandle) => boolean,
    immediate: boolean,
  ): Promise<void> => {
    for (const entry of [...tracked]) {
      if (!predicate(entry)) continue
      if (immediate) {
        await closeTrackedNow(entry)
      } else {
        entry.closeRequested = true
        if (entry.inFlight <= 0) await closeTrackedNow(entry)
      }
    }
  }

  const markGrantWithheld = async (
    origin: OriginRef,
    environmentId: string,
    rootId: string,
    reason: RemoteErrorCode,
  ): Promise<void> => {
    const budget = { signal: AbortSignal.timeout(15000), deadlineMonoMs: nowMono() + 15000 }
    const loaded = await loadStored(origin, budget)
    if (!loaded.ok) return
    const previous = loaded.value.grants.find(entry => entry.environmentId === environmentId && entry.rootId === rootId && sameOrigin(entry.origin, origin))
    if (!previous || previous.state !== 'registered') return
    const updated = await saveGrant(withGrantState(previous, 'withheld', reason, null), loaded.value, budget, state => {
      const index = state.grants.findIndex(entry =>
        entry.environmentId === environmentId && entry.rootId === rootId && sameOrigin(entry.origin, origin))
      if (index < 0) return ok(state)
      const current = state.grants[index]!
      if (current.state === 'revoked') return ok(state)
      const next = withGrantState(current, 'withheld', reason, null)
      const grants = [...state.grants]
      grants[index] = next
      return ok({ ...state, grants })
    })
    if (updated.ok) {
      syncAuthFingerprint(updated.value)
      notifyWaiters({ environmentId, rootId })
    }
  }

  const revalidateOrMark = async (
    state: RemoteStoredState,
    manifest: RemoteManifest,
    origin: OriginRef,
    environmentId: string,
    rootId: string,
    actions: readonly RemoteAction[],
    optIns?: readonly RemoteOptInKey[],
  ): Promise<Result<ValidatedEndpoint>> => {
    const revalidated = revalidateEndpointGrant({
      state,
      manifest,
      origin,
      environmentId,
      rootId,
      actions,
      ...(optIns === undefined ? {} : { optIns }),
    })
    if (!filesOnly && !revalidated.ok && revalidated.error.code === 'endpoint-withheld') {
      await markGrantWithheld(origin, environmentId, rootId, 'endpoint-withheld')
    }
    return revalidated
  }

  const verifyHostKeyPin = async (
    host: string,
    port: number,
    expectedFingerprint: string,
    budget: Budget,
  ): Promise<Result<'verified' | 'unverifiable'>> => {
    let pinResult: Result<string | undefined>
    try {
      pinResult = await hostKeys.currentPin(host, port, budget)
    } catch (error) {
      const code = sanitizeRemoteFailure(error).code
      if (code === 'cancelled' || code === 'timeout') return fixedFailure(code)
      return ok('unverifiable')
    }
    if (!pinResult.ok) {
      const code = sanitizeRemoteFailure(pinResult.error).code
      if (code === 'cancelled' || code === 'timeout') return fixedFailure(code)
      return ok('unverifiable')
    }
    if (pinResult.value === undefined) return ok('unverifiable')
    const parsed = hostKeys.parseKnownHosts(pinResult.value)
    if (!parsed.ok || parsed.value.length !== 1) return ok('unverifiable')
    const candidate = parseHostKeyCandidate(parsed.value[0])
    if (!candidate.ok) return ok('unverifiable')
    if (candidate.value.fingerprint !== expectedFingerprint) return fixedFailure('host-key-mismatch')
    return ok('verified')
  }

  const verifyStoredHostKeyBeforePort = (
    state: RemoteStoredState,
    host: string,
    port: number,
    expectedFingerprint: string,
  ): Result<true> => {
    const stored = state.hostKeys.find(entry => entry.host === host && entry.port === port)
    if (stored !== undefined && stored.fingerprint !== expectedFingerprint) return fixedFailure('host-key-mismatch')
    return ok(true)
  }

  const localRootPath = (scope: FeatureScope, rootId: string): { path: string; additional?: FeatureScope['roots'][number] } | undefined => {
    if (rootId === 'primary') return { path: scope.primaryRoot }
    const root = scope.roots.find(entry => entry.id === rootId || entry.aliasId === rootId)
    return root === undefined ? undefined : { path: root.path, additional: root }
  }

  const localCandidatePath = (rootPath: string, relativePath: string, platform: FeatureScope['platform']): string | undefined => {
    if (relativePath.length === 0) return rootPath
    if (relativePath.includes('\\') || relativePath.includes('\0')) return undefined
    const segments = relativePath.split('/')
    if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return undefined
    const separator = platform === 'win32'
      ? (rootPath.includes('/') && !rootPath.includes('\\') ? '/' : '\\')
      : '/'
    const trimmed = rootPath.replace(/[\\/]+$/u, '') || rootPath
    const candidate = `${trimmed}${separator}${segments.join(separator)}`
    return withinRoot(rootPath, candidate, platform) ? candidate : undefined
  }

  const localBoundaryBlocked = (scope: FeatureScope, candidate: string): boolean => {
    if (scope.deniedRoots.some(boundary => withinRoot(boundary, candidate, scope.platform))) return true
    return scope.protectedHome !== undefined && withinRoot(scope.protectedHome, candidate, scope.platform)
  }

  const localToolWriteCapped = (scope: FeatureScope): boolean => {
    if (scope.toolAccessInvalid === true) return true
    if (scope.toolAccess?.['remote_copy'] === 'read-only') return true
    return scope.activeTool !== undefined && scope.toolAccess?.[scope.activeTool] === 'read-only'
  }

  const checkLocalSourceRoot = (
    scope: FeatureScope,
    rootId: string,
    relativePath: string,
  ): Result<RemoteLocalRootContext> => {
    if (scope.authority !== 'available') return fixedFailure('admission-denied')
    const resolved = localRootPath(scope, rootId)
    if (resolved === undefined) return fixedFailure('endpoint-not-registered')
    const candidate = localCandidatePath(resolved.path, relativePath, scope.platform)
    if (candidate === undefined || !withinRoot(resolved.path, candidate, scope.platform)) {
      return fixedFailure('invalid-path')
    }
    return ok({
      rootPath: resolved.path,
      platform: scope.platform,
      writable: false,
      deniedRoots: scope.deniedRoots,
      ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
    })
  }

  const checkLocalDestinationRoot = (
    scope: FeatureScope,
    rootId: string,
    relativePath: string,
  ): Result<RemoteLocalRootContext> => {
    if (scope.authority !== 'available') return fixedFailure('admission-denied')
    if (scope.sessionMode === 'read-only' || localToolWriteCapped(scope)) return fixedFailure('destination-read-only')
    const resolved = localRootPath(scope, rootId)
    if (resolved === undefined) return fixedFailure('endpoint-not-registered')
    if (resolved.additional !== undefined) {
      if (resolved.additional.effective === 'read-only' || resolved.additional.access === 'read-only') {
        return fixedFailure('destination-read-only')
      }
      if (!scope.writableRoots.includes(resolved.path)) return fixedFailure('destination-read-only')
    }
    const candidate = localCandidatePath(resolved.path, relativePath, scope.platform)
    if (candidate === undefined || !withinRoot(resolved.path, candidate, scope.platform)) {
      return fixedFailure('invalid-path')
    }
    if (localBoundaryBlocked(scope, candidate)) return fixedFailure('destination-read-only')
    return ok({
      rootPath: resolved.path,
      platform: scope.platform,
      writable: true,
      deniedRoots: scope.deniedRoots,
      ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
    })
  }

  const toolDefinitions = (): readonly RemoteToolDefinition[] => [
    {
      name: 'remote_copy',
      description: 'Copy one regular file between local and registered remote roots without overwriting.',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'object', properties: { environmentId: { type: 'string' }, rootId: { type: 'string' }, relativePath: { type: 'string' } }, required: ['rootId', 'relativePath'], additionalProperties: false },
          to: { type: 'object', properties: { environmentId: { type: 'string' }, rootId: { type: 'string' }, relativePath: { type: 'string' } }, required: ['rootId', 'relativePath'], additionalProperties: false },
        },
        required: ['from', 'to'],
        additionalProperties: false,
      },
      execute: (input, context) => invokeToolInternal('remote_copy', input, context),
    },
    {
      name: 'remote_bash',
      description: 'Run one bounded command on a registered remote root through the admitted connection.',
      parameters: {
        type: 'object',
        properties: {
          environmentId: { type: 'string' },
          rootId: { type: 'string' },
          cwdRelative: { type: 'string' },
          command: { type: 'string' },
          argv: { type: 'array', items: { type: 'string' } },
          timeoutMs: { type: 'integer' },
          maxOutputBytes: { type: 'integer' },
        },
        required: ['environmentId', 'rootId', 'timeoutMs'],
        additionalProperties: false,
      },
      execute: (input, context) => invokeToolInternal('remote_bash', input, context),
    },
  ]

  const registerTools = (): void => {
    for (const definition of toolDefinitions()) {
      toolRegistry?.register(definition)
    }
    registered = [...REMOTE_TOOL_NAMES]
  }

  const unregisterTools = (): void => {
    for (const name of [...REMOTE_TOOL_NAMES].reverse()) {
      toolRegistry?.unregister(name)
    }
    registered = []
  }

  const applyDecision = (next: RemoteMountDecision): void => {
    const shouldMount = next.mounted && !disposedFlag
    if (shouldMount && !mounted) {
      generation += 1
      mounted = true
      registerTools()
    } else if (!shouldMount && mounted) {
      // Unmount tools first, then close the control plane (in-flight ops finish).
      unregisterTools()
      mounted = false
      void closeTrackedFor(() => true, false)
      notifyWaiters()
    }
    decision = shouldMount
      ? next
      : {
          ...next,
          mounted: false,
          tools: [],
          ...(next.missing.length === 0
            ? { missing: ['enabled-and-confirmed'], missingReasons: ['remote-disabled'], code: 'remote-disabled' }
            : {}),
        }
  }

  const initialNext = () => evaluateRemoteMount(undefined, options.manifest)
  decision = initialNext()

  const refreshInternal = async (): Promise<Result<RemoteMountDecision>> => {
    if (disposedFlag) {
      const closed: RemoteMountDecision = {
        mounted: false,
        mode: null,
        tools: [],
        missing: ['enabled-and-confirmed', 'ssh-compatibility', 'provider-brand', 'control-plane-ready', 'deployment-verified'],
        missingReasons: ['remote-disabled'],
        code: 'remote-disabled',
      }
      decision = closed
      return ok(closed)
    }
    const loaded = await loadStored()
    if (!loaded.ok) {
      const failed: RemoteMountDecision = {
        mounted: false,
        mode: null,
        tools: [],
        missing: ['enabled-and-confirmed', 'ssh-compatibility', 'provider-brand', 'control-plane-ready', 'deployment-verified'],
        missingReasons: ['storage-failed'],
        code: 'storage-failed',
      }
      applyDecision(failed)
      return ok(failed)
    }
    const next = evaluateRemoteMount(loaded.value.settings, options.manifest)
    if (next.mounted && options.windowsBinding) {
      const windows = await readWindowsBinding('mount')
      if (!windows.ok || (windows.value !== null && windows.value.state !== 'active')) {
        applyDecision({
          ...next, mounted: false, tools: [], missing: ['deployment-verified'],
          missingReasons: ['windows-initiator-unavailable'], code: 'windows-initiator-unavailable',
        })
        return ok(decision)
      }
    }
    // Only the private Files path consumes this eligibility result.
    if (filesOnly) return available() ? ok(next) : fixedFailure('remote-disabled')
    applyDecision(next)
    const fingerprint = authFingerprintOf(loaded.value)
    if (lastAuthFingerprint !== undefined && lastAuthFingerprint !== fingerprint) {
      notifyWaiters()
    }
    lastAuthFingerprint = fingerprint
    return ok(decision)
  }

  const ensureMounted = async (tool: RemoteToolName): Promise<Result<RemoteMountDecision>> => {
    if (disposedFlag) return fixedFailure('tool-not-found')
    const refreshed = await refreshInternal()
    if (!refreshed.ok) return refreshed
    if (!mounted || !registered.includes(tool) || decision.tools.length === 0) {
      return fixedFailure('tool-not-found')
    }
    return refreshed
  }

  const runBindRoot = async (request: RemoteBindingRequest): Promise<Result<RemoteAuthorizationGrant>> => {
    if (!isRecord(request)) return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    const allowed = ['origin', 'environmentId', 'rootId', 'path', 'actions', 'optIns', 'bindingId', 'budget']
    if (!hasOnlyKeys(request, allowed)) return fail('invalid-arguments', 'bindRoot request contains unknown fields')
    const original = request.origin
    const origin = parseOrigin(original)
    if (!origin.ok) return origin
    if (!isValidEnvironmentId(request.environmentId)) return fail('invalid-arguments', 'environmentId is invalid')
    if (!isValidRootId(request.rootId)) return fail('invalid-arguments', 'rootId is invalid')
    const path = validateRemotePath(request.path, 'absolute')
    if (!path.ok) return fail('invalid-path', REMOTE_ERROR_MESSAGES['invalid-path'])
    const actions = parseActionsInput(request.actions)
    if (!actions.ok) return actions
    const optIns = parseOptInsInput(request.optIns)
    if (!optIns.ok) return optIns
    const optChecked = validateRequestOptIns(optIns.value, actions.value)
    if (!optChecked.ok) return optChecked
    if (request.bindingId !== undefined && !isSafeLabelValue(request.bindingId)) {
      return fail('invalid-arguments', 'bindingId is invalid')
    }
    if (disposedFlag) return fixedFailure('remote-disabled')
    if (!manifestResult.ok) return fixedFailure(mapRemoteFailure(manifestResult.error.code) === 'operation-failed' ? 'deployment-invalid' : mapRemoteFailure(manifestResult.error.code))
    const manifest = manifestResult.value
    const environment = manifest.environments.find(entry => entry.environmentId === request.environmentId)
    if (environment === undefined) return fixedFailure('endpoint-not-registered')
    if (manifest.revocations.some(entry => entry.environmentId === request.environmentId)) {
      return fixedFailure('endpoint-revoked')
    }
    const candidates = manifest.bindings.filter(entry =>
      entry.environmentId === request.environmentId && entry.rootId === request.rootId)
    if (!candidates.length) return fixedFailure('endpoint-not-registered')
    if (!candidates.some(entry => entry.path === path.value)) return fail('invalid-path', REMOTE_ERROR_MESSAGES['invalid-path'])
    const initialLoaded = await loadStored()
    if (!initialLoaded.ok) return initialLoaded
    const settings = initialLoaded.value.settings
    if (('team' in settings && settings.team !== undefined) || ('broker' in settings && settings.broker !== undefined)
      || ('legacyBroker' in settings && settings.legacyBroker !== undefined)) {
      return fixedFailure('legacy-broker-rejected')
    }
    if (settings.mode !== undefined && settings.mode !== 'personal') return fixedFailure('unsupported-mode')
    if (settings.enabled !== true) return fixedFailure('remote-disabled')
    if (settings.riskConfirmed !== true) return fixedFailure('confirmation-required')
    const mount = evaluateRemoteMount(settings, options.manifest)
    if (!mount.mounted) return fixedFailure(mount.missingReasons[0] ?? 'remote-disabled')
    const timeoutMs = 30_000
    const budgetHandle = makeBudget(request.budget, undefined, timeoutMs, nowMono)
    try {
      const admission = await gate.run({
        origin: origin.value,
        operation: 'remote.bindRoot',
        kind: 'write',
        argsHash: digestValue({
          environmentId: request.environmentId,
          rootId: request.rootId,
          path: path.value,
          actions: actions.value,
          optIns: optIns.value,
          bindingId: request.bindingId ?? null,
        }),
      }, budgetHandle.budget, async context => {
        if (context.scope.authority !== 'available') return fail('admission-denied', REMOTE_ERROR_MESSAGES['admission-denied'])
        const manifestBinding = candidates.find(entry => entry.primary === context.scope.key.primarySpelling)
        if (!manifestBinding) return fixedFailure('endpoint-not-registered')
        if (manifestBinding.path !== path.value) return fixedFailure('invalid-path')
        if (manifestBinding.bindingId !== undefined && request.bindingId !== undefined && manifestBinding.bindingId !== request.bindingId) {
          return fail('invalid-arguments', 'bindingId differs from the declared binding')
        }
        if (!actions.value.every(action => manifestBinding.actions.includes(action))) {
          return fail('action-not-allowed', REMOTE_ERROR_MESSAGES['action-not-allowed'])
        }
        for (const key of REMOTE_OPT_IN_KEYS) {
          if (optIns.value[key] !== undefined && manifestBinding[key] !== 'stable-path') {
            return fail('capability-missing', REMOTE_ERROR_MESSAGES['capability-missing'])
          }
        }
        const loaded = await loadStored(verifyFiles ? original : origin.value, budgetHandle.budget)
        if (!loaded.ok) return loaded
        const state = loaded.value
        if (disposedFlag || !evaluateRemoteMount(state.settings, options.manifest).mounted) return fixedFailure('remote-disabled')
        if (manifest.revocations.some(entry => entry.environmentId === request.environmentId)) {
          return fixedFailure('endpoint-revoked')
        }
         const connection = state.connections.find(entry => entry.environmentId === request.environmentId)
         if (connection === undefined) return fixedFailure('endpoint-not-registered')
         const windows = await readWindowsBinding()
         if (!windows.ok) return windows
         if (!connectionMatchesWindows(connection, windows.value)) {
           return fixedFailure(windows.value !== null && windows.value.state !== 'active' ? 'windows-initiator-unavailable' : 'endpoint-withheld')
         }
         if (connection.hostKeyFingerprint !== environment.hostKey) return fixedFailure('host-key-mismatch')
        if (connection.host !== environment.connection.host || connection.port !== environment.connection.port) {
          return fixedFailure('endpoint-not-registered')
        }
        const preKeyCheck = verifyStoredHostKeyBeforePort(state, environment.connection.host, environment.connection.port, environment.hostKey)
        if (!preKeyCheck.ok) return preKeyCheck
        let verifiedTarget: RemoteVerifiedTarget | null = null
        let grantState: RemoteGrantState = 'withheld'
        let reason: RemoteErrorCode | undefined = 'host-identity-unverifiable'
        const pinCheck = await verifyHostKeyPin(
          environment.connection.host,
          environment.connection.port,
          environment.hostKey,
          budgetHandle.budget,
        )
        if (!pinCheck.ok) return pinCheck
        if (pinCheck.value === 'verified') {
          let opened: RemoteTransportHandle | undefined
          try {
            const openResult = await transport.open({
              origin: origin.value,
              environmentId: request.environmentId,
              rootId: request.rootId,
              ...initiatorFields(connection, manifestBinding, environment),
              connectionId: connection.connectionId,
              host: connection.host,
              port: connection.port,
              path: path.value,
              hostKey: environment.hostKey,
              helper: environment.helper,
              configVersion: manifest.configVersion,
              platform: environment.platform,
              ...(environment.connection.nodePath === undefined ? {} : { nodePath: environment.connection.nodePath }),
              ...(environment.connection.helperPath === undefined ? {} : { helperPath: environment.connection.helperPath }),
            }, budgetHandle.budget)
            if (!openResult.ok) {
              reason = mapRemoteFailure(openResult.error) === 'operation-failed'
                ? 'connection-failed'
                : mapRemoteFailure(openResult.error)
            } else {
              opened = openResult.value
              const probeResult = await transport.probe(opened.handle, path.value, budgetHandle.budget)
              if (!probeResult.ok) {
                const mapped = mapRemoteFailure(probeResult.error)
                reason = mapped === 'operation-failed' ? 'connection-failed' : mapped
              } else {
                const target = parseVerifiedTarget(probeResult.value)
                if (target !== null && (environment.transport === 'helper'
                  ? target.kind === 'object' : target.kind === 'path' && target.value === path.value)) {
                  verifiedTarget = target
                  grantState = 'registered'
                  reason = undefined
                } else {
                  reason = 'host-identity-unverifiable'
                }
              }
            }
          } catch (error) {
            reason = sanitizeRemoteFailure(error).code === 'operation-failed' ? 'connection-failed' : sanitizeRemoteFailure(error).code
          } finally {
            if (opened !== undefined) {
              try { await transport.close(opened.handle) } catch { /* fixed cleanup */ }
              try { await opened.dispose() } catch { /* fixed cleanup */ }
            }
          }
        } else {
          reason = 'host-identity-unverifiable'
        }
        const bindingId = (request.bindingId ?? manifestBinding.bindingId ?? newId()) as Id
        if (!isSafeLabelValue(bindingId)) return fail('invalid-arguments', 'bindingId is invalid')
        const bindingDigest = computeBindingDigest(
          manifest,
          environment,
          manifestBinding,
          actions.value,
          optIns.value,
          bindingId,
          path.value,
        )
        const incarnation = newId()
        const grant = makeGrant({
          key: context.scope.key,
          origin: verifyFiles ? original : origin.value,
          environmentId: request.environmentId,
          rootId: request.rootId,
          bindingId,
          bindingDigest,
          path: path.value,
          verifiedTarget: grantState === 'registered' ? verifiedTarget : null,
          incarnation,
          state: grantState,
          actions: actions.value,
          optIns: optIns.value,
          ...(reason === undefined ? {} : { reason }),
        })
        const updated = await saveGrant(grant, state, budgetHandle.budget, current => {
          const grants = current.grants.filter(entry => !(
            entry.environmentId === request.environmentId
            && entry.rootId === request.rootId
            && sameOrigin(entry.origin, origin.value)))
          return ok({ ...current, grants: [...grants, grant] })
        })
        if (!updated.ok) return updated
        syncAuthFingerprint(updated.value)
        notifyWaiters({ environmentId: request.environmentId, rootId: request.rootId })
        return ok(grant)
      })
      if (!admission.ok) return fixedFailure(isRemoteErrorCode(admission.error.code) ? admission.error.code : 'admission-denied')
      return ok(admission.value)
    } finally {
      budgetHandle.dispose()
    }
  }

  const revokeBindingInternal = async (request: RemoteBindingRevokeRequest): Promise<Result<RemoteAuthorizationGrant>> => {
    if (!isRecord(request) || !hasOnlyKeys(request, ['origin', 'environmentId', 'rootId'])) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    const original = request.origin
    const origin = parseOrigin(original)
    if (!origin.ok) return origin
    if (!isValidEnvironmentId(request.environmentId) || !isValidRootId(request.rootId)) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    const budgetHandle = makeBudget(undefined, undefined, 15_000, nowMono)
    try {
      const admitted = await gate.run({
        origin: origin.value,
        operation: 'remote.revokeBinding',
        kind: 'write',
        argsHash: digestValue({ environmentId: request.environmentId, rootId: request.rootId }),
      }, budgetHandle.budget, async context => {
        if (context.scope.authority !== 'available') {
          return fail('admission-denied', REMOTE_ERROR_MESSAGES['admission-denied'])
        }
        const loaded = await loadStored(verifyFiles ? original : origin.value, budgetHandle.budget)
        if (!loaded.ok) return loaded
        const existing = loaded.value.grants.find(entry =>
          entry.environmentId === request.environmentId && entry.rootId === request.rootId && sameOrigin(entry.origin, origin.value))
        if (existing === undefined) return fixedFailure('endpoint-not-registered')
        const revoked = withGrantState(existing, 'revoked', 'endpoint-revoked', null)
        const updated = await saveGrant(revoked, loaded.value, budgetHandle.budget, state => {
          const index = state.grants.findIndex(entry =>
            entry.environmentId === request.environmentId && entry.rootId === request.rootId && sameOrigin(entry.origin, origin.value))
          if (index < 0) return fixedFailure('endpoint-not-registered')
          const grants = [...state.grants]
          grants[index] = revoked
          return ok({ ...state, grants })
        })
        if (!updated.ok) return updated
        await closeTrackedFor(entry => entry.environmentId === request.environmentId && entry.rootId === request.rootId, true)
        syncAuthFingerprint(updated.value)
        notifyWaiters({ environmentId: request.environmentId, rootId: request.rootId })
        return ok(revoked)
      })
      if (!admitted.ok) return fixedFailure(isRemoteErrorCode(admitted.error.code) ? admitted.error.code : 'admission-denied')
      return ok(admitted.value)
    } finally {
      budgetHandle.dispose()
    }
  }
  const saveHostKeyInternal = async (request: RemoteHostKeySaveRequest): Promise<Result<RemoteHostKeyRecord>> => {
    if (!isRecord(request) || !hasOnlyKeys(request, ['host', 'port', 'selected', 'confirmed', 'budget'])) {
      return fail('invalid-request', REMOTE_ERROR_MESSAGES['invalid-request'])
    }
    if (typeof request.selected === 'string' || !isRecord(request.selected)) {
      return fail('client-authority-rejected', REMOTE_ERROR_MESSAGES['client-authority-rejected'])
    }
    const host = validateRemoteHost(request.host)
    if (!host.ok) return fixedFailure('host-key-scan-rejected')
    const port = validateRemotePort(request.port)
    if (!port.ok) return fixedFailure('host-key-scan-rejected')
    const selected = parseHostKeyCandidate(request.selected)
    if (!selected.ok) return fixedFailure('host-key-scan-rejected')
    if (request.confirmed !== true) return fixedFailure('confirmation-required')
    if (disposedFlag) return fixedFailure('remote-disabled')
    const windows = await readWindowsBinding()
    if (!windows.ok || (windows.value !== null && windows.value.state !== 'active')) {
      return fixedFailure('windows-initiator-unavailable')
    }
    const loaded = await loadStored()
    if (!loaded.ok) return loaded
    const state = loaded.value
    if (manifestResult.ok) {
      for (const environment of manifestResult.value.environments) {
        if (environment.connection.host === host.value && environment.connection.port === port.value
          && environment.hostKey !== selected.value.fingerprint) {
          return fixedFailure('host-key-mismatch')
        }
      }
    }
    const existingRecord = state.hostKeys.find(entry => entry.host === host.value && entry.port === port.value)
    if (existingRecord !== undefined && existingRecord.fingerprint !== selected.value.fingerprint) {
      return fixedFailure('host-key-mismatch')
    }
    const budgetHandle = makeBudget(request.budget, undefined, 30_000, nowMono)
    try {
      const recordFor = (): RemoteHostKeyRecord => ({
        host: host.value,
        port: port.value,
        type: selected.value.type,
        fingerprint: selected.value.fingerprint,
        digest: digestValue({
          host: host.value,
          port: port.value,
          type: selected.value.type,
          fingerprint: selected.value.fingerprint,
        }),
      })
      let currentPin: Result<string | undefined>
      try {
        currentPin = await hostKeys.currentPin(host.value, port.value, budgetHandle.budget)
      } catch (error) {
        return failRemote(error, 'connection-failed')
      }
      if (!currentPin.ok) {
        const code = sanitizeRemoteFailure(currentPin.error).code
        return fixedFailure(code === 'operation-failed' ? 'connection-failed' : code)
      }
      if (currentPin.value !== undefined) {
        let parsed: Result<readonly RemoteHostKeyCandidate[]>
        try {
          parsed = hostKeys.parseKnownHosts(currentPin.value)
        } catch {
          return fixedFailure('host-key-mismatch')
        }
        if (!parsed.ok || parsed.value.length !== 1) return fixedFailure('host-key-mismatch')
        const candidate = parseHostKeyCandidate(parsed.value[0])
        if (!candidate.ok) return fixedFailure('host-key-mismatch')
        if (candidate.value.type !== selected.value.type || candidate.value.fingerprint !== selected.value.fingerprint) {
          return fixedFailure('host-key-mismatch')
        }
        if (existingRecord !== undefined) return ok(existingRecord)
        const record = recordFor()
        const updated = await updateStored(current => {
          const hostKeys = current.hostKeys.filter(entry => !(entry.host === host.value && entry.port === port.value))
          return ok({ ...current, hostKeys: [...hostKeys, record] })
        })
        if (!updated.ok) return updated
        syncAuthFingerprint(updated.value)
        notifyWaiters()
        return ok(record)
      }
      let saved: Result<true>
      try {
        saved = await hostKeys.saveKnownHosts(host.value, port.value, selected.value, budgetHandle.budget)
      } catch (error) {
        return failRemote(error, 'connection-failed')
      }
      if (!saved.ok) {
        const code = sanitizeRemoteFailure(saved.error).code
        return fixedFailure(code === 'operation-failed' ? 'connection-failed' : code)
      }
      let readBack: Result<string | undefined>
      try {
        readBack = await hostKeys.currentPin(host.value, port.value, budgetHandle.budget)
      } catch (error) {
        return failRemote(error, 'connection-failed')
      }
      if (!readBack.ok || readBack.value === undefined) return fixedFailure('host-identity-unverifiable')
      let parsedBack: Result<readonly RemoteHostKeyCandidate[]>
      try {
        parsedBack = hostKeys.parseKnownHosts(readBack.value)
      } catch {
        return fixedFailure('host-key-mismatch')
      }
      if (!parsedBack.ok || parsedBack.value.length !== 1) return fixedFailure('host-key-mismatch')
      const verifiedBack = parseHostKeyCandidate(parsedBack.value[0])
      if (!verifiedBack.ok || verifiedBack.value.type !== selected.value.type
        || verifiedBack.value.fingerprint !== selected.value.fingerprint) {
        return fixedFailure('host-key-mismatch')
      }
      const record = recordFor()
      const updated = await updateStored(current => {
        const hostKeys = current.hostKeys.filter(entry => !(entry.host === host.value && entry.port === port.value))
        const connections = current.connections
        const affectedEnvs = new Set(connections
          .filter(entry => entry.host === host.value && entry.port === port.value && entry.hostKeyFingerprint !== selected.value.fingerprint)
          .map(entry => entry.environmentId))
        const grants = current.grants.map(entry => {
          if (!affectedEnvs.has(entry.environmentId) || entry.state === 'revoked') return entry
          return withGrantState(entry, 'withheld', 'host-key-mismatch', null)
        })
        return ok({ ...current, hostKeys: [...hostKeys, record], grants })
      })
      if (!updated.ok) return updated
      syncAuthFingerprint(updated.value)
      notifyWaiters()
      return ok(record)
    } finally {
      budgetHandle.dispose()
    }
  }

  const scanHostKeysInternal = async (request: RemoteHostKeyScanRequest): Promise<Result<readonly RemoteHostKeyCandidate[]>> => {
    if (!isRecord(request) || !hasOnlyKeys(request, ['host', 'port', 'budget'])) {
      return fixedFailure('host-key-scan-rejected')
    }
    const host = validateRemoteHost(request.host)
    if (!host.ok) return fixedFailure('host-key-scan-rejected')
    const port = validateRemotePort(request.port)
    if (!port.ok) return fixedFailure('host-key-scan-rejected')
    if (disposedFlag) return fixedFailure('remote-disabled')
    const windows = await readWindowsBinding()
    if (!windows.ok || (windows.value !== null && windows.value.state !== 'active')) {
      return fixedFailure('windows-initiator-unavailable')
    }
    const budgetHandle = makeBudget(request.budget, undefined, 15_000, nowMono)
    try {
      let scanned: Result<readonly RemoteHostKeyCandidate[]>
      try {
        scanned = await hostKeys.scanCandidates(host.value, port.value, budgetHandle.budget)
      } catch (error) {
        return failRemote(error, 'connection-failed')
      }
      if (!scanned.ok) return failRemote(scanned.error, 'connection-failed')
      const candidates = scanned.value
      if (!Array.isArray(candidates) || candidates.length === 0) return fixedFailure('host-key-scan-rejected')
      if (candidates.length > REMOTE_HOST_KEY_SCAN_LIMIT) return fixedFailure('host-key-scan-limit')
      const sanitized: RemoteHostKeyCandidate[] = []
      for (const candidate of candidates) {
        if (!isRecord(candidate)) return fixedFailure('host-key-scan-rejected')
        const parsed = parseHostKeyCandidate({ type: candidate.type, fingerprint: candidate.fingerprint })
        if (!parsed.ok) return fixedFailure('host-key-scan-rejected')
        sanitized.push({ type: parsed.value.type, fingerprint: parsed.value.fingerprint })
      }
      return ok(sanitized)
    } finally {
      budgetHandle.dispose()
    }
  }

  const saveConnectionInternal = async (request: RemoteConnectionSaveRequest): Promise<Result<RemoteConnectionRecord>> => {
    if (!isRecord(request)) return fail('invalid-request', REMOTE_ERROR_MESSAGES['invalid-request'])
    const parsed = parseRemoteManagementRequest('connection.save', {
      channel: '/multi-root-workspace-ssh-settings',
      protected: true,
      connection: request,
    })
    if (!parsed.ok) return parsed
    if (parsed.value.op !== 'connection.save') return fail('invalid-request', REMOTE_ERROR_MESSAGES['invalid-request'])
    const payload = parsed.value.connection
    if (disposedFlag) return fixedFailure('remote-disabled')
    const loaded = await loadStored()
    if (!loaded.ok) return loaded
    const state = loaded.value
    if (manifestResult.ok) {
      const environment = manifestResult.value.environments.find(entry => entry.environmentId === payload.environmentId)
      if (environment === undefined) return fixedFailure('endpoint-not-registered')
      if (manifestResult.value.revocations.some(entry => entry.environmentId === payload.environmentId)) {
        return fixedFailure('endpoint-revoked')
      }
      if (payload.hostKeyFingerprint !== environment.hostKey) return fixedFailure('host-key-mismatch')
      if (payload.host !== environment.connection.host || payload.port !== environment.connection.port
        || payload.platform !== environment.platform) {
        return fail('invalid-arguments', 'connection does not match the declared environment')
      }
    }
    const hostKeyRecord = state.hostKeys.find(entry =>
      entry.host === payload.host && entry.port === payload.port && entry.fingerprint === payload.hostKeyFingerprint)
    if (hostKeyRecord === undefined) return fixedFailure('host-identity-unverifiable')
     const existing = state.connections.find(entry => entry.environmentId === payload.environmentId)
     // Authority grants bind the entire connection digest. Never let a recreated
     // connection replay a previous identity supplied by Settings. Identical
     // saves below return the existing record without rotating its identity.
     const connectionId = options.grants ? newId() : payload.connectionId ?? existing?.connectionId ?? newId()
     if (!isSafeLabelValue(connectionId)) return fail('invalid-request', 'connectionId is invalid')
     const windows = await readWindowsBinding()
     if (!windows.ok) return windows
     if (windows.value !== null && windows.value.state !== 'active') return fixedFailure('windows-initiator-unavailable')
     const initiator = windows.value === null
       ? undefined
       : { backend: windows.value.backend, generation: windows.value.generation }
     const record: RemoteConnectionRecord = {
       connectionId,
       environmentId: payload.environmentId,
       host: payload.host,
       port: payload.port,
       user: payload.user,
       platform: payload.platform,
       hostKeyFingerprint: payload.hostKeyFingerprint,
       credentialRef: payload.credentialRef,
       ...(payload.helperDigest === undefined ? {} : { helperDigest: payload.helperDigest }),
       ...(initiator === undefined ? {} : { initiator }),
     }
     if (existing !== undefined
       && existing.host === record.host && existing.port === record.port && existing.user === record.user
       && existing.platform === record.platform && existing.hostKeyFingerprint === record.hostKeyFingerprint
       && existing.credentialRef === record.credentialRef && existing.helperDigest === record.helperDigest
       && existing.initiator?.backend === record.initiator?.backend
       && existing.initiator?.generation === record.initiator?.generation) {
       return ok(existing)
     }
    const updated = await updateStored(current => {
      if (options.grants && current.connections.some(entry => entry.connectionId === connectionId)) {
        return fixedFailure('storage-failed')
      }
      const connections = current.connections.filter(entry =>
        entry.environmentId !== payload.environmentId && entry.connectionId !== connectionId)
      const grants = existing === undefined
        ? current.grants
        : current.grants.map(entry => entry.environmentId === payload.environmentId && entry.state !== 'revoked'
            ? withGrantState(entry, 'withheld', 'endpoint-withheld', null)
            : entry)
      return ok({ ...current, connections: [...connections, record], grants })
    })
    if (!updated.ok) return updated
    if (existing !== undefined) await closeTrackedFor(entry => entry.environmentId === payload.environmentId, true)
    syncAuthFingerprint(updated.value)
    notifyWaiters({ environmentId: payload.environmentId })
    return ok(record)
  }

  const removeConnectionInternal = async (request: RemoteConnectionRemoveRequest): Promise<Result<readonly RemoteAuthorizationGrant[]>> => {
    if (!isRecord(request) || !hasOnlyKeys(request, ['environmentId'])) {
      return fail('invalid-request', REMOTE_ERROR_MESSAGES['invalid-request'])
    }
    if (!isSafeLabelValue(request.environmentId)) return fail('invalid-request', 'environmentId is invalid')
    const updated = await updateStored(current => {
      const connections = current.connections.filter(entry => entry.environmentId !== request.environmentId)
      const grants = current.grants.map(entry => entry.environmentId === request.environmentId && entry.state !== 'revoked'
        ? withGrantState(entry, 'revoked', 'endpoint-revoked', null)
        : entry)
      return ok({ ...current, connections, grants })
    })
    if (!updated.ok) return updated
    await closeTrackedFor(entry => entry.environmentId === request.environmentId, true)
    syncAuthFingerprint(updated.value)
    notifyWaiters({ environmentId: request.environmentId })
    return ok(updated.value.grants.filter(entry => entry.environmentId === request.environmentId))
  }


  const remoteCopyInternal = async (
    parsed: RemoteParsedCopyArguments,
    origin: OriginRef,
    baseBudget?: Budget,
    extraSignal?: AbortSignal,
  ): Promise<Result<RemoteCopyResult>> => {
    const startedGeneration = generation
    const from = parsed.from
    const to = parsed.to
    const fromLabel = safeEndpointLabel(from)
    const toLabel = safeEndpointLabel(to)
    const sourceLocal = from.environmentId === 'local'
    const destinationLocal = to.environmentId === 'local'
    if (sourceLocal && destinationLocal) {
      return ok(copyResult('denied', 'direction-unsupported', fromLabel, toLabel))
    }
    // The installed SSH verifier represents one endpoint and carries no local
    // rights. Two independent checks cannot establish an ordered pair.
    if (supervised !== undefined) return fixedFailure('admission-denied')
    if (activeCopies >= copyConcurrency) {
      return ok(copyResult('denied', 'resource-budget', fromLabel, toLabel))
    }
    activeCopies += 1
    const initialBudget = makeBudget(baseBudget, extraSignal, REMOTE_LIMITS.copyTimeoutMs, nowMono)
    try {
      const admission = await gate.run({
        origin,
        operation: 'remote_copy',
        kind: 'transfer',
        tool: 'remote_copy',
        argsHash: digestValue({ from, to }),
      }, initialBudget.budget, async context => {
        const budget0 = initialBudget.budget
        const denied = async (code: RemoteErrorCode, extra: Partial<RemoteCopyResult> = {}): Promise<Result<RemoteCopyResult>> => {
          return ok(copyResult('denied', code, fromLabel, toLabel, extra))
        }
        let budget = budget0
        const upfrontFailure = budgetFailure(budget, nowMono)
        if (upfrontFailure !== null) return denied(upfrontFailure)
        if (context.scope.authority !== 'available') {
          return fail('admission-denied', REMOTE_ERROR_MESSAGES['admission-denied'])
        }
        if (!destinationLocal && (context.scope.sessionMode === 'read-only' || localToolWriteCapped(context.scope))) return denied('destination-read-only')
        const stateResult = await loadStored(origin, budget)
        if (!stateResult.ok) return denied(isRemoteErrorCode(stateResult.error.code) ? stateResult.error.code : 'storage-failed')
        if (!manifestResult.ok) {
          const code = mapRemoteFailure(manifestResult.error.code)
          return denied(code === 'operation-failed' ? 'deployment-invalid' : code)
        }
        const manifest = manifestResult.value
        const state = stateResult.value
        let sourceLocalContext: RemoteLocalRootContext | undefined
        let destinationLocalContext: RemoteLocalRootContext | undefined
        if (sourceLocal) {
          const check = checkLocalSourceRoot(context.scope, from.rootId, from.relativePath)
          if (!check.ok) return denied(check.error.code as RemoteErrorCode)
          sourceLocalContext = check.value
          if (localIo === undefined) return denied('capability-missing')
        }
        if (destinationLocal) {
          const check = checkLocalDestinationRoot(context.scope, to.rootId, to.relativePath)
          if (!check.ok) return denied(check.error.code as RemoteErrorCode)
          destinationLocalContext = check.value
          if (localIo === undefined) return denied('capability-missing')
        }
        let sourceValidated: ValidatedEndpoint | undefined
        let destinationValidated: ValidatedEndpoint | undefined
        if (!sourceLocal) {
          const sourceCheck = await revalidateOrMark(state, manifest, origin, from.environmentId, from.rootId, ['read'])
          if (!sourceCheck.ok) return denied(sourceCheck.error.code as RemoteErrorCode)
          sourceValidated = sourceCheck.value
        }
        if (!destinationLocal) {
          const destinationCheck = await revalidateOrMark(state, manifest, origin, to.environmentId, to.rootId, ['write'])
          if (!destinationCheck.ok) {
            const code = destinationCheck.error.code === 'action-not-allowed'
              ? 'destination-read-only'
              : destinationCheck.error.code as RemoteErrorCode
            return denied(code)
          }
          destinationValidated = destinationCheck.value
        }
        if (sourceValidated !== undefined) {
          const peer = destinationLocal
            ? { environmentId: 'local', rootId: to.rootId }
            : { environmentId: to.environmentId, rootId: to.rootId }
          const allowed = (sourceValidated.binding.transfers ?? []).some(rule =>
            rule.direction === 'export' && rule.peer.environmentId === peer.environmentId && rule.peer.rootId === peer.rootId)
          if (!allowed) return denied('transfer-pair-not-allowed')
        }
        if (destinationValidated !== undefined) {
          const peer = sourceLocal
            ? { environmentId: 'local', rootId: from.rootId }
            : { environmentId: from.environmentId, rootId: from.rootId }
          const allowed = (destinationValidated.binding.transfers ?? []).some(rule =>
            rule.direction === 'import' && rule.peer.environmentId === peer.environmentId && rule.peer.rootId === peer.rootId)
          if (!allowed) return denied('transfer-pair-not-allowed')
        }
        const pair = (snapshot: RemoteStoredState) => {
          const source = sourceValidated && sshFrame(snapshot, sourceValidated.grant).ssh
          const destination = destinationValidated && sshFrame(snapshot, destinationValidated.grant).ssh
          if (options.grants && ((!sourceLocal && !source) || (!destinationLocal && !destination))) return
          return { source, destination }
        }
        const initial = pair(state)
        if (!initial) return denied('admission-denied')
        const publishTarget = initial.destination ?? initial.source
        // Capability metadata is checked before any content byte is staged.
        if (sourceValidated !== undefined) {
          let caps: Result<RemoteTransportCapabilities>
          try {
            caps = await transport.capabilities({
              origin,
              environmentId: from.environmentId,
              rootId: from.rootId,
            })
          } catch (error) {
            return denied(sanitizeRemoteFailure(error).code === 'operation-failed' ? 'connection-failed' : sanitizeRemoteFailure(error).code)
          }
          if (!caps.ok) {
            const code = sanitizeRemoteFailure(caps.error).code
            return denied(code === 'operation-failed' ? 'connection-failed' : code)
          }
          if (caps.value.read !== true) return denied('capability-missing')
          if (caps.value.verifyDigest !== true) return denied('capability-missing')
        }
        if (destinationValidated !== undefined) {
          let caps: Result<RemoteTransportCapabilities>
          try {
            caps = await transport.capabilities({
              origin,
              environmentId: to.environmentId,
              rootId: to.rootId,
            })
          } catch (error) {
            return denied(sanitizeRemoteFailure(error).code === 'operation-failed' ? 'connection-failed' : sanitizeRemoteFailure(error).code)
          }
          if (!caps.ok) {
            const code = sanitizeRemoteFailure(caps.error).code
            return denied(code === 'operation-failed' ? 'connection-failed' : code)
          }
          if (caps.value.publishNew !== true) return denied('no-overwrite-missing')
          if (caps.value.verifyDigest !== true) return denied('capability-missing')
        }
        const transferBlocks: Array<{ maxBytes: number; timeoutMs: number }> = []
        if (sourceValidated !== undefined) {
          if (sourceValidated.environment.transfer === undefined) return denied('capability-missing')
          transferBlocks.push(sourceValidated.environment.transfer)
        }
        if (destinationValidated !== undefined) {
          if (destinationValidated.environment.transfer === undefined) return denied('capability-missing')
          transferBlocks.push(destinationValidated.environment.transfer)
        }
        const maxBytes = transferBlocks.length === 0
          ? REMOTE_LIMITS.copyMaxBytes
          : Math.min(...transferBlocks.map(block => block.maxBytes))
        const timeoutMs = transferBlocks.length === 0
          ? REMOTE_LIMITS.copyTimeoutMs
          : Math.min(...transferBlocks.map(block => block.timeoutMs))
        budget = { signal: budget.signal, deadlineMonoMs: Math.min(budget.deadlineMonoMs, nowMono() + timeoutMs) }
        const checkTimed = (): RemoteErrorCode | null => budgetFailure(budget, nowMono)
        const timeoutNow = checkTimed()
        if (timeoutNow !== null) return denied(timeoutNow)

        interface CopySource {
          pull(offset: U64, limit: number, b: Budget): Promise<Result<Uint8Array>>
          finish(b: Budget): Promise<Result<Readonly<{ size: U64; sha256?: Hash }>>>
          dispose(): Promise<void>
        }
        interface CopyDest {
          write(chunk: Uint8Array, b: Budget): Promise<Result<true>>
          publishNew(digest: Hash, b: Budget): Promise<Result<Hash>>
          cleanup(): Promise<void>
        }
        let sourceTracked: TrackedHandle | undefined
        let destinationTracked: TrackedHandle | undefined
        let sourceHandle: Opaque | undefined
        let destinationHandle: Opaque | undefined
        let sourceStream: CopySource | undefined
        let destinationStage: CopyDest | undefined
        let stageCleaned = false
        let hadResources = false
        const safeRun = async (fn: () => Promise<void>): Promise<boolean> => {
          try {
            await fn()
            return true
          } catch {
            return false
          }
        }
        const finalize = async (result: RemoteCopyResult): Promise<Result<RemoteCopyResult>> => {
          let failed = false
          if (destinationStage !== undefined && !stageCleaned) {
            stageCleaned = true
            if (!(await safeRun(() => destinationStage!.cleanup()))) failed = true
          }
          if (sourceStream !== undefined) {
            const stream = sourceStream
            sourceStream = undefined
            if (!(await safeRun(() => stream.dispose()))) failed = true
          }
          if (sourceTracked !== undefined) {
            const entry = sourceTracked
            sourceTracked = undefined
            if ((await finishTracked(entry)) === 'failed') failed = true
          }
          if (destinationTracked !== undefined) {
            const entry = destinationTracked
            destinationTracked = undefined
            if ((await finishTracked(entry)) === 'failed') failed = true
          }
          const cleanup: RemoteCopyResult['cleanup'] = hadResources
            ? (failed ? 'failed' : 'done')
            : 'none'
          return ok({ ...result, cleanup })
        }
        const stageSourceHandle = (handle: RemoteTransportHandle, environmentId: string, rootId: string): TrackedHandle => {
          const entry: TrackedHandle = {
            handle,
            environmentId,
            rootId,
            inFlight: 1,
            closeRequested: false,
            closed: false,
          }
          tracked.add(entry)
          return entry
        }
        const openRemote = async (
          validated: ValidatedEndpoint,
          environmentId: string,
          rootId: string,
        ): Promise<Result<{ handle: Opaque; trackedHandle: TrackedHandle }>> => {
          const env = validated.environment
          const connection = validated.connection
          const opened = await transport.open({
            origin,
            environmentId,
            rootId,
            ...initiatorFields(connection, validated.binding, env),
            connectionId: connection.connectionId,
            host: connection.host,
            port: connection.port,
            path: validated.binding.path,
            hostKey: env.hostKey,
            helper: env.helper,
            configVersion: manifest.configVersion,
            platform: env.platform,
            ...(env.connection.nodePath === undefined ? {} : { nodePath: env.connection.nodePath }),
            ...(env.connection.helperPath === undefined ? {} : { helperPath: env.connection.helperPath }),
          }, budget)
          if (!opened.ok) return failRemote(opened.error, 'connection-failed')
          hadResources = true
          const trackedHandle = stageSourceHandle(opened.value, environmentId, rootId)
          try {
            const target = await transport.probe(opened.value.handle, validated.binding.path, budget)
            if (!target.ok || !sameVerifiedTarget(parseVerifiedTarget(target.value), validated.grant.verifiedTarget)) {
              await finishTracked(trackedHandle)
              if (!target.ok) return failRemote(target.error, 'connection-failed')
              return fixedFailure('endpoint-withheld')
            }
          } catch (error) {
            await finishTracked(trackedHandle)
            return failRemote(error, 'connection-failed')
          }
          return ok({ handle: opened.value.handle, trackedHandle })
        }
        try {
          const sourceStat = sourceLocal
            ? await localIo!.stat(from.rootId, from.relativePath, budget, sourceLocalContext)
            : undefined
          let sourceSize: bigint
          if (sourceValidated !== undefined) {
            const opened = await openRemote(sourceValidated, from.environmentId, from.rootId)
            if (!opened.ok) return finalize(copyResult('denied', opened.error.code as RemoteErrorCode, fromLabel, toLabel, { message: opened.error.message }))
            sourceTracked = opened.value.trackedHandle
            sourceHandle = opened.value.handle
            let statResult: Result<RemoteTransportStat>
            try {
              statResult = await transport.stat(sourceHandle, from.relativePath, budget)
            } catch (error) {
              const code = sanitizeRemoteFailure(error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            if (!statResult.ok) {
              const code = sanitizeRemoteFailure(statResult.error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            if (statResult.value.kind !== 'file') {
              return finalize(copyResult('denied', 'source-unavailable', fromLabel, toLabel))
            }
            const parsedSize = parseU64Big(statResult.value.size)
            if (parsedSize === null) return finalize(copyResult('denied', 'source-unavailable', fromLabel, toLabel))
            sourceSize = parsedSize
          } else {
            if (!sourceStat!.ok) {
              const code = sanitizeRemoteFailure(sourceStat!.error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            if (sourceStat!.value.kind !== 'file') {
              return finalize(copyResult('denied', 'source-unavailable', fromLabel, toLabel))
            }
            const parsedSize = parseU64Big(sourceStat!.value.size)
            if (parsedSize === null) return finalize(copyResult('denied', 'source-unavailable', fromLabel, toLabel))
            sourceSize = parsedSize
          }
          if (sourceSize > BigInt(maxBytes)) {
            return finalize(copyResult('denied', 'copy-too-large', fromLabel, toLabel))
          }
          // Destination must be absent before content transmission.
          if (destinationValidated !== undefined) {
            const opened = await openRemote(destinationValidated, to.environmentId, to.rootId)
            if (!opened.ok) return finalize(copyResult('denied', opened.error.code as RemoteErrorCode, fromLabel, toLabel, { message: opened.error.message }))
            destinationTracked = opened.value.trackedHandle
            if (destinationTracked.handle.canPublishNew === false) {
              return finalize(copyResult('denied', 'no-overwrite-missing', fromLabel, toLabel))
            }
            destinationHandle = opened.value.handle
            let destStat: Result<RemoteTransportStat>
            try {
              destStat = await transport.stat(destinationHandle, to.relativePath, budget)
            } catch (error) {
              const code = sanitizeRemoteFailure(error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            if (!destStat.ok) {
              const code = sanitizeRemoteFailure(destStat.error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            if (destStat.value.kind !== 'absent') {
              return finalize(copyResult('denied', 'destination-exists', fromLabel, toLabel))
            }
          } else {
            const destStat = await localIo!.stat(to.rootId, to.relativePath, budget, destinationLocalContext)
            if (!destStat.ok) {
              const code = sanitizeRemoteFailure(destStat.error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            if (destStat.value.kind !== 'absent') {
              return finalize(copyResult('denied', 'destination-exists', fromLabel, toLabel))
            }
          }
          const beforeContent = checkTimed()
          if (beforeContent !== null) return finalize(copyResult('denied', beforeContent, fromLabel, toLabel))
          // Open the bounded source stream.
          if (sourceValidated !== undefined) {
            let streamResult: Result<RemoteTransportStream>
            try {
              streamResult = await transport.read(sourceHandle!, from.relativePath, 'copy', budget)
            } catch (error) {
              const code = sanitizeRemoteFailure(error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            if (!streamResult.ok) {
              const code = sanitizeRemoteFailure(streamResult.error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            const stream = streamResult.value
            hadResources = true
            const finishesRemote = true
            sourceStream = {
              pull: (offset, limit, b) => stream.pull(offset, limit, b),
              finish: async b => {
                const finished = await stream.finish(b)
                if (!finished.ok) return finished
                return ok({
                  size: finished.value.size,
                  ...(finished.value.sha256 === undefined ? {} : { sha256: finished.value.sha256 }),
                })
              },
              dispose: () => stream.dispose(),
            }
            void finishesRemote
          } else {
            const streamResult = await localIo!.readStream(from.rootId, from.relativePath, budget, sourceLocalContext)
            if (!streamResult.ok) {
              const code = sanitizeRemoteFailure(streamResult.error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            const stream = streamResult.value
            hadResources = true
            sourceStream = {
              pull: (offset, limit, b) => stream.pull(offset, limit, b),
              finish: async () => ok({ size: stream.size }),
              dispose: () => stream.dispose(),
            }
          }
          // Open the destination staging area (remote owned temp or local no-replace stage).
          if (destinationValidated !== undefined) {
            let stageResult: Result<RemoteTransportStage>
            try {
              stageResult = await transport.stage(destinationHandle!, to.relativePath, budget)
            } catch (error) {
              const code = sanitizeRemoteFailure(error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            if (!stageResult.ok) {
              const code = sanitizeRemoteFailure(stageResult.error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            const stage = stageResult.value
            hadResources = true
            destinationStage = {
              write: (chunk, b) => stage.write(chunk, b),
              publishNew: async (digest, b) => {
                let published: Result<Hash>
                try {
                  published = await transport.publishNew(destinationHandle!, stage.stageId, digest, b)
                } catch (error) {
                  return failRemote(error, 'connection-failed')
                }
                return published
              },
              cleanup: async () => {
                try { await stage.cleanup() } finally { await stage.dispose() }
              },
            }
          } else {
            const stageResult = await localIo!.writeNoReplace(to.rootId, to.relativePath, budget, destinationLocalContext)
            if (!stageResult.ok) {
              const code = sanitizeRemoteFailure(stageResult.error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel))
            }
            const stage = stageResult.value
            hadResources = true
            destinationStage = {
              write: (chunk, b) => stage.write(chunk, b),
              publishNew: async (digest, b) => {
                try {
                  return await stage.publishNew(digest, b)
                } catch (error) {
                  return failRemote(error, 'connection-failed')
                }
              },
              cleanup: () => stage.dispose(),
            }
          }
          const hasher = createStreamingSha256()
          let offset = 0n
          let total = 0
          for (;;) {
            const paused = checkTimed()
            if (paused !== null) {
              return finalize(copyResult('denied', paused, fromLabel, toLabel, { bytes: total }))
            }
            let pulled: Result<Uint8Array>
            try {
              pulled = await sourceStream!.pull(asU64(offset), REMOTE_LIMITS.copyChunkBytes, budget)
            } catch (error) {
              const code = sanitizeRemoteFailure(error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel, { bytes: total }))
            }
            if (!pulled.ok) {
              const code = sanitizeRemoteFailure(pulled.error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel, { bytes: total }))
            }
            const chunk = pulled.value
            if (chunk.length === 0) break
            if (chunk.length > REMOTE_LIMITS.copyChunkBytes) {
              return finalize(copyResult('denied', 'budget-exceeded', fromLabel, toLabel, { bytes: total }))
            }
            total += chunk.length
            if (total > maxBytes) {
              return finalize(copyResult('denied', 'copy-too-large', fromLabel, toLabel, { bytes: total }))
            }
            hasher.update(chunk)
            let written: Result<true>
            try {
              written = await destinationStage!.write(chunk, budget)
            } catch (error) {
              const code = sanitizeRemoteFailure(error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel, { bytes: total }))
            }
            if (!written.ok) {
              const code = sanitizeRemoteFailure(written.error).code
              return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel, { bytes: total }))
            }
            offset += BigInt(chunk.length)
          }
          const sourceDigest = hasher.digest()
          let finishedSource: Result<Readonly<{ size: U64; sha256?: Hash }>>
          try {
            finishedSource = await sourceStream!.finish(budget)
          } catch (error) {
            const code = sanitizeRemoteFailure(error).code
            return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
          }
          if (!finishedSource.ok) {
            const code = sanitizeRemoteFailure(finishedSource.error).code
            return finalize(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
          }
          const finishedSize = parseU64Big(finishedSource.value.size)
          if (finishedSize === null || finishedSize !== BigInt(total) || finishedSize !== sourceSize) {
            return finalize(copyResult('denied', 'verification-failed', fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
          }
          if (finishedSource.value.sha256 !== undefined && finishedSource.value.sha256 !== sourceDigest) {
            return finalize(copyResult('denied', 'verification-failed', fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
          }
          // Final ordered admission revalidates grants, probes targets and
          // rechecks cancellation before the no-overwrite publish.
          const publishAdmission = await gate.run({
            origin,
            operation: 'remote_copy.publish',
            ...(publishTarget ? { ssh: publishTarget } : {}),
            kind: destinationLocal ? 'read' : 'transfer',
            tool: 'remote_copy',
            argsHash: digestValue({ from, to, digest: sourceDigest }),
            policyHash: sourceDigest,
          }, budget, async publishContext => {
            const cancelled = checkTimed()
            if (cancelled !== null) {
              return ok(copyResult('denied', cancelled, fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
            }
            if (publishContext.scope.authority !== 'available') {
              return fail('admission-denied', REMOTE_ERROR_MESSAGES['admission-denied'])
            }
            const fresh = await loadStored(origin, budget)
            if (!fresh.ok) {
              return ok(copyResult('denied', isRemoteErrorCode(fresh.error.code) ? fresh.error.code : 'storage-failed', fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
            }
            if (!manifestResult.ok) {
              return ok(copyResult('denied', 'deployment-invalid', fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
            }
            if (!mounted || generation !== startedGeneration || !evaluateRemoteMount(fresh.value.settings, options.manifest).mounted
              || context.scope.incarnation !== publishContext.scope.incarnation) {
              return ok(copyResult('denied', 'admission-changed', fromLabel, toLabel))
            }
            if (!destinationLocal && (publishContext.scope.sessionMode === 'read-only' || localToolWriteCapped(publishContext.scope))) {
              return ok(copyResult('denied', 'destination-read-only', fromLabel, toLabel))
            }
            if (destinationLocal) {
              const current = checkLocalDestinationRoot(publishContext.scope, to.rootId, to.relativePath)
              if (!current.ok) return ok(copyResult('denied', current.error.code as RemoteErrorCode, fromLabel, toLabel))
              if (current.value.rootPath !== destinationLocalContext?.rootPath) return ok(copyResult('denied', 'admission-changed', fromLabel, toLabel))
            }
            if (sourceLocal) {
              const current = checkLocalSourceRoot(publishContext.scope, from.rootId, from.relativePath)
              if (!current.ok || current.value.rootPath !== sourceLocalContext?.rootPath) return ok(copyResult('denied', 'admission-changed', fromLabel, toLabel))
            }
            const currentPair = pair(fresh.value)
            if (!currentPair || currentPair.source?.binding !== initial.source?.binding ||
              currentPair.destination?.binding !== initial.destination?.binding) {
              return ok(copyResult('denied', 'admission-changed', fromLabel, toLabel))
            }
            const freshManifest = manifestResult.value
            let freshSource: ValidatedEndpoint | undefined
            let freshDestination: ValidatedEndpoint | undefined
            if (!sourceLocal) {
              const check = await revalidateOrMark(fresh.value, freshManifest, origin, from.environmentId, from.rootId, ['read'])
              if (!check.ok) {
                return ok(copyResult('denied', check.error.code as RemoteErrorCode, fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
              }
              freshSource = check.value
              if (sourceValidated === undefined
                || check.value.grant.incarnation !== sourceValidated.grant.incarnation
                || check.value.grant.digest !== sourceValidated.grant.digest
                || !sameVerifiedTarget(check.value.grant.verifiedTarget, sourceValidated.grant.verifiedTarget)) {
                return ok(copyResult('denied', 'admission-changed', fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
              }
            }
            if (!destinationLocal) {
              const check = await revalidateOrMark(fresh.value, freshManifest, origin, to.environmentId, to.rootId, ['write'])
              if (!check.ok) {
                const code = check.error.code === 'action-not-allowed' ? 'destination-read-only' : check.error.code as RemoteErrorCode
                return ok(copyResult('denied', code, fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
              }
              freshDestination = check.value
              if (destinationValidated === undefined
                || check.value.grant.incarnation !== destinationValidated.grant.incarnation
                || check.value.grant.digest !== destinationValidated.grant.digest
                || !sameVerifiedTarget(check.value.grant.verifiedTarget, destinationValidated.grant.verifiedTarget)) {
                return ok(copyResult('denied', 'admission-changed', fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
              }
            }
            if (freshSource !== undefined && sourceValidated !== undefined) {
              let probeResult: Result<RemoteVerifiedTarget>
              try {
                probeResult = await transport.probe(sourceHandle!, sourceValidated.binding.path, budget)
              } catch (error) {
                const code = sanitizeRemoteFailure(error).code
                return ok(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
              }
              if (!probeResult.ok) {
                await markGrantWithheld(origin, from.environmentId, from.rootId, 'endpoint-withheld')
                return ok(copyResult('denied', 'endpoint-withheld', fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
              }
              const probed = parseVerifiedTarget(probeResult.value)
              if (!sameVerifiedTarget(probed, sourceValidated.grant.verifiedTarget)) {
                await markGrantWithheld(origin, from.environmentId, from.rootId, 'endpoint-withheld')
                return ok(copyResult('denied', 'endpoint-withheld', fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
              }
            }
            if (freshDestination !== undefined && destinationValidated !== undefined) {
              let probeResult: Result<RemoteVerifiedTarget>
              try {
                probeResult = await transport.probe(destinationHandle!, destinationValidated.binding.path, budget)
              } catch (error) {
                const code = sanitizeRemoteFailure(error).code
                return ok(copyResult('denied', code === 'operation-failed' ? 'connection-failed' : code, fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
              }
              if (!probeResult.ok) {
                await markGrantWithheld(origin, to.environmentId, to.rootId, 'endpoint-withheld')
                return ok(copyResult('denied', 'endpoint-withheld', fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
              }
              const probed = parseVerifiedTarget(probeResult.value)
              if (!sameVerifiedTarget(probed, destinationValidated.grant.verifiedTarget)) {
                await markGrantWithheld(origin, to.environmentId, to.rootId, 'endpoint-withheld')
                return ok(copyResult('denied', 'endpoint-withheld', fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
              }
            }
            if (!mounted || generation !== startedGeneration || sourceTracked?.closed || sourceTracked?.closeRequested ||
              destinationTracked?.closed || destinationTracked?.closeRequested) return ok(copyResult('denied', 'admission-changed', fromLabel, toLabel))
            const finalCancel = checkTimed()
            if (finalCancel !== null) {
              return ok(copyResult('denied', finalCancel, fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
            }
            let published: Result<Hash>
            try {
              published = await destinationStage!.publishNew(sourceDigest, budget)
            } catch (error) {
              const code = sanitizeRemoteFailure(error).code
              return ok(copyResult('outcome-unknown', 'outcome-unknown', fromLabel, toLabel, {
                bytes: total,
                sha256: sourceDigest,
                reconcileId: newId(),
                cause: code === 'operation-failed' ? 'connection-failed' : code,
              }))
            }
            if (!published.ok) {
              const code = sanitizeRemoteFailure(published.error).code === 'operation-failed'
                ? 'connection-failed'
                : sanitizeRemoteFailure(published.error).code
              if (NON_COMMIT_COPY_CODES.has(code)) {
                return ok(copyResult('denied', code, fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
              }
              return ok(copyResult('outcome-unknown', 'outcome-unknown', fromLabel, toLabel, {
                bytes: total,
                sha256: sourceDigest,
                reconcileId: newId(),
                cause: code,
              }))
            }
            if (published.value !== sourceDigest) {
              return ok(copyResult('outcome-unknown', 'verification-failed', fromLabel, toLabel, {
                bytes: total,
                sha256: sourceDigest,
                reconcileId: newId(),
                cause: 'verification-failed',
              }))
            }
            return ok(copyResult('committed', 'ok', fromLabel, toLabel, {
              bytes: total,
              sha256: sourceDigest,
              digest: published.value,
            }))
          })
          if (!publishAdmission.ok) {
            const code = isRemoteErrorCode(publishAdmission.error.code) ? publishAdmission.error.code : 'admission-denied'
            return finalize(copyResult('denied', code, fromLabel, toLabel, { bytes: total, sha256: sourceDigest }))
          }
          return finalize(publishAdmission.value)
        } catch (error) {
          const sanitized = sanitizeRemoteFailure(error)
          const code = sanitized.code === 'operation-failed' ? 'connection-failed' : sanitized.code
          return finalize(copyResult('denied', code, fromLabel, toLabel))
        }
      })
      if (!admission.ok) {
        const code = isRemoteErrorCode(admission.error.code) ? admission.error.code : 'admission-denied'
        return fail(code, REMOTE_ERROR_MESSAGES[code])
      }
      return ok(admission.value)
    } catch (error) {
      return failRemote(error, 'operation-failed')
    } finally {
      activeCopies -= 1
      initialBudget.dispose()
    }
  }


  const remoteBashInternal = async (
    parsed: RemoteParsedBashArguments,
    origin: OriginRef,
    baseBudget?: Budget,
    extraSignal?: AbortSignal,
  ): Promise<Result<RemoteExecOutcome>> => {
    // A Files source cannot stand in for the original tool dispatch.
    if (supervised !== undefined) return fixedFailure('admission-denied')
    const startedGeneration = generation
    const initialBudget = makeBudget(baseBudget, extraSignal, parsed.timeoutMs, nowMono)
    const execDenied = (scope: FeatureScope) => scope.sessionMode === 'read-only'
      || scope.toolAccessInvalid === true || scope.toolAccess?.['remote_bash'] === 'read-only'
      || (scope.activeTool !== undefined && scope.toolAccess?.[scope.activeTool] === 'read-only')
    let prepared: {
      frame: ReturnType<typeof sshFrame>
      entry: TrackedHandle
      handle: RemoteTransportHandle
      callId: Id
      argv: readonly string[]
      cwdRelative: string
      timeoutMs: number
      policyHash: Hash
      stdoutCap: number
      stderrCap: number
      grantDigest: Hash
      bindingDigest: Hash
      bindingId: Id
      incarnation: Id
      connectionId: Id
      environmentId: string
      rootId: string
      host: string
      port: number
      hostKey: string
    } | undefined
    let spawnHandle: RemoteSpawnHandle | undefined
    let detachOutput: (() => void) | undefined
    let entryFinished = false
    let hadResources = false
    let processExited = false
    const cleanupResources = async (): Promise<'done' | 'failed' | 'none'> => {
      let failed = false
      if (detachOutput !== undefined) {
        const detach = detachOutput
        detachOutput = undefined
        try { detach() } catch { failed = true }
      }
      if (spawnHandle !== undefined) {
        const handle = spawnHandle
        spawnHandle = undefined
        if (!processExited) {
          try { handle.terminate() } catch { failed = true }
        }
        try { await handle.dispose() } catch { failed = true }
      }
      if (prepared !== undefined && !entryFinished) {
        entryFinished = true
        try {
          if ((await finishTracked(prepared.entry)) === 'failed') failed = true
        } catch {
          failed = true
        }
      }
      if (!hadResources) return 'none'
      return failed ? 'failed' : 'done'
    }
    try {
      const admission = await gate.run({
        origin,
        operation: 'remote_bash',
        kind: 'execute',
        tool: 'remote_bash',
        argsHash: digestValue({
          environmentId: parsed.environmentId,
          rootId: parsed.rootId,
          cwdRelative: parsed.cwdRelative,
          command: parsed.command ?? null,
          argv: parsed.argv ?? null,
          timeoutMs: parsed.timeoutMs,
          maxOutputBytes: parsed.maxOutputBytes ?? null,
        }),
      }, initialBudget.budget, async context => {
        const budget = initialBudget.budget
        const early = budgetFailure(budget, nowMono)
        if (early !== null) return fail(early, REMOTE_ERROR_MESSAGES[early])
        if (context.scope.authority !== 'available') return fail('admission-denied', REMOTE_ERROR_MESSAGES['admission-denied'])
        if (execDenied(context.scope)) return fixedFailure('action-not-allowed')
        const loaded = await loadStored(origin, budget)
        if (!loaded.ok) return loaded
        if (!manifestResult.ok) {
          const code = mapRemoteFailure(manifestResult.error.code)
          return fail(code === 'operation-failed' ? 'deployment-invalid' : code, REMOTE_ERROR_MESSAGES[code === 'operation-failed' ? 'deployment-invalid' : code])
        }
        const manifest = manifestResult.value
        const environment = manifest.environments.find(entry => entry.environmentId === parsed.environmentId)
        if (environment === undefined) return fixedFailure('endpoint-not-registered')
        if (manifest.revocations.some(entry => entry.environmentId === parsed.environmentId)) {
          return fixedFailure('endpoint-revoked')
        }
        const revalidated = await revalidateOrMark(loaded.value, manifest, origin, parsed.environmentId, parsed.rootId, ['exec'])
        if (!revalidated.ok) return fixedFailure(isRemoteErrorCode(revalidated.error.code) ? revalidated.error.code : 'admission-denied')
        if (environment.exec === undefined) return fixedFailure('capability-missing')
        const keyCheck = verifyStoredHostKeyBeforePort(
          loaded.value,
          environment.connection.host,
          environment.connection.port,
          environment.hostKey,
        )
        if (!keyCheck.ok) return keyCheck
        const pinCheck = await verifyHostKeyPin(
          environment.connection.host,
          environment.connection.port,
          environment.hostKey,
          budget,
        )
        if (!pinCheck.ok) return pinCheck
        if (pinCheck.value !== 'verified') return fixedFailure('host-identity-unverifiable')
        const timeoutMs = Math.min(parsed.timeoutMs, environment.exec.maxTimeoutMs)
        const stdoutCap = Math.max(1, Math.min(REMOTE_LIMITS.stdoutBytes, environment.exec.stdoutLimit, parsed.maxOutputBytes ?? REMOTE_LIMITS.stdoutBytes))
        const stderrCap = Math.max(1, Math.min(REMOTE_LIMITS.stderrBytes, environment.exec.stderrLimit, parsed.maxOutputBytes ?? REMOTE_LIMITS.stderrBytes))
        const argv = parsed.argv !== undefined ? [...parsed.argv] : [...environment.exec.shell, parsed.command!]
        const cwdRelative = parsed.cwdRelative
        const callId = newId()
        const grant = revalidated.value.grant
        const connection = revalidated.value.connection
        const policyHash = digestValue({
          configVersion: manifest.configVersion,
          environmentId: parsed.environmentId,
          rootId: parsed.rootId,
          bindingId: grant.bindingId,
          bindingDigest: grant.bindingDigest,
          incarnation: grant.incarnation,
          argv,
          cwdRelative,
          timeoutMs,
        })
        let opened: Result<RemoteTransportHandle>
        try {
          opened = await transport.open({
            origin,
            environmentId: parsed.environmentId,
            rootId: parsed.rootId,
            ...initiatorFields(connection, revalidated.value.binding, environment),
            connectionId: connection.connectionId,
            host: connection.host,
            port: connection.port,
            path: revalidated.value.binding.path,
            hostKey: environment.hostKey,
            helper: environment.helper,
            configVersion: manifest.configVersion,
            platform: environment.platform,
            ...(environment.connection.nodePath === undefined ? {} : { nodePath: environment.connection.nodePath }),
            ...(environment.connection.helperPath === undefined ? {} : { helperPath: environment.connection.helperPath }),
          }, budget)
        } catch (error) {
          return failRemote(error, 'connection-failed')
        }
        if (!opened.ok) return failRemote(opened.error, 'connection-failed')
        const entry: TrackedHandle = {
          handle: opened.value,
          environmentId: parsed.environmentId,
          rootId: parsed.rootId,
          inFlight: 1,
          closeRequested: false,
          closed: false,
        }
        tracked.add(entry)
        hadResources = true
        let probeResult: Result<RemoteVerifiedTarget>
        try {
          probeResult = await transport.probe(opened.value.handle, revalidated.value.binding.path, budget)
        } catch (error) {
          entry.inFlight -= 1
          await closeTrackedNow(entry)
          entryFinished = true
          return failRemote(error, 'connection-failed')
        }
        if (!probeResult.ok) {
          entry.inFlight -= 1
          await closeTrackedNow(entry)
          entryFinished = true
          return failRemote(probeResult.error, 'connection-failed')
        }
        const target = parseVerifiedTarget(probeResult.value)
        if (!sameVerifiedTarget(target, grant.verifiedTarget)) {
          entry.inFlight -= 1
          await closeTrackedNow(entry)
          entryFinished = true
          await markGrantWithheld(origin, parsed.environmentId, parsed.rootId, 'endpoint-withheld')
          return fixedFailure('endpoint-withheld')
        }
        prepared = {
          frame: sshFrame(loaded.value, grant),
          entry,
          handle: opened.value,
          callId,
          argv,
          cwdRelative,
          timeoutMs,
          policyHash,
          stdoutCap,
          stderrCap,
          grantDigest: grant.digest,
          bindingDigest: grant.bindingDigest,
          bindingId: grant.bindingId,
          incarnation: grant.incarnation,
          connectionId: connection.connectionId,
          environmentId: parsed.environmentId,
          rootId: parsed.rootId,
          host: connection.host,
          port: connection.port,
          hostKey: environment.hostKey,
        }
        return ok(true)
      })
      if (!admission.ok) {
        const code = isRemoteErrorCode(admission.error.code) ? admission.error.code : 'admission-denied'
        if (code === 'cancelled' || code === 'timeout') {
          const cleanup = await cleanupResources()
          return ok(execOutcome(code === 'timeout' ? 'timeout' : 'cancelled', code, parsed.timeoutMs, {
            cleanup: cleanup === 'none' ? 'none' : cleanup,
          }))
        }
        await cleanupResources()
        return fail(code, REMOTE_ERROR_MESSAGES[code])
      }
      if (prepared === undefined) {
        await cleanupResources()
        return fail('admission-denied', REMOTE_ERROR_MESSAGES['admission-denied'])
      }
      const preparedValue = prepared
      const sink = createPreviewSink(preparedValue.stdoutCap, preparedValue.stderrCap)
      const spawnBudget = {
        signal: initialBudget.budget.signal,
        deadlineMonoMs: Math.min(initialBudget.budget.deadlineMonoMs, nowMono() + preparedValue.timeoutMs),
      }
      const spawnAdmission = await gate.run({
        origin,
        operation: 'remote_bash.spawn',
        ...preparedValue.frame,
        kind: 'execute',
        tool: 'remote_bash',
        argsHash: digestValue({
          environmentId: preparedValue.environmentId,
          rootId: preparedValue.rootId,
          argv: preparedValue.argv,
          cwdRelative: preparedValue.cwdRelative,
          timeoutMs: preparedValue.timeoutMs,
          policyHash: preparedValue.policyHash,
          callId: preparedValue.callId,
        }),
        policyHash: preparedValue.policyHash,
        callId: preparedValue.callId,
      }, spawnBudget, async context => {
        const early = budgetFailure(spawnBudget, nowMono)
        if (early !== null) return fail(early, REMOTE_ERROR_MESSAGES[early])
        if (context.scope.authority !== 'available') return fail('admission-denied', REMOTE_ERROR_MESSAGES['admission-denied'])
        if (execDenied(context.scope)) return fixedFailure('action-not-allowed')
        const fresh = await loadStored(origin, spawnBudget)
        if (!fresh.ok) return fresh
        if (!manifestResult.ok) return fixedFailure('deployment-invalid')
        const manifest = manifestResult.value
        const revalidated = await revalidateOrMark(fresh.value, manifest, origin, preparedValue.environmentId, preparedValue.rootId, ['exec'])
        if (!revalidated.ok) return fixedFailure(isRemoteErrorCode(revalidated.error.code) ? revalidated.error.code : 'admission-denied')
        const grant = revalidated.value.grant
        const connection = revalidated.value.connection
        const execSpec = manifest.environments.find(entry => entry.environmentId === preparedValue.environmentId)?.exec
        if (execSpec === undefined) return fixedFailure('capability-missing')
        if (grant.incarnation !== preparedValue.incarnation
          || grant.digest !== preparedValue.grantDigest
          || grant.bindingDigest !== preparedValue.bindingDigest
          || grant.bindingId !== preparedValue.bindingId
          || grant.verifiedTarget === null
          || connection.connectionId !== preparedValue.connectionId
          || connection.host !== preparedValue.host
          || connection.port !== preparedValue.port) {
          return fail('admission-changed', REMOTE_ERROR_MESSAGES['admission-changed'])
        }
        if (!mounted || generation !== startedGeneration || !evaluateRemoteMount(fresh.value.settings, options.manifest).mounted
          || preparedValue.entry.closed || preparedValue.entry.closeRequested) return fail('admission-changed', REMOTE_ERROR_MESSAGES['admission-changed'])
        const keyCheck = verifyStoredHostKeyBeforePort(fresh.value, preparedValue.host, preparedValue.port, preparedValue.hostKey)
        if (!keyCheck.ok) return keyCheck
        const cancelled = budgetFailure(spawnBudget, nowMono)
        if (cancelled !== null) return fixedFailure(cancelled)
        let spawned: Result<RemoteSpawnHandle>
        try {
          spawned = await transport.spawnBound(preparedValue.handle.handle, {
            callId: preparedValue.callId,
            environmentId: preparedValue.environmentId,
            rootId: preparedValue.rootId,
            argv: preparedValue.argv,
            cwdRelative: preparedValue.cwdRelative,
            timeoutMs: preparedValue.timeoutMs,
            policy: preparedValue.policyHash,
            configVersion: manifest.configVersion,
            env: execSpec.env,
            graceMs: execSpec.terminateGraceMs,
          }, spawnBudget)
        } catch (error) {
          return failRemote(error, 'connection-failed')
        }
        if (!spawned.ok) return failRemote(spawned.error, 'connection-failed')
        spawnHandle = spawned.value
        try {
          detachOutput = spawned.value.onOutput((stream, chunk) => {
            if (stream === 'stdout') sink.stdout(chunk)
            else sink.stderr(chunk)
          })
        } catch {
          detachOutput = undefined
        }
        return ok(true)
      })
      if (!spawnAdmission.ok) {
        const code = isRemoteErrorCode(spawnAdmission.error.code) ? spawnAdmission.error.code : 'admission-denied'
        const cleanup = await cleanupResources()
        if (code === 'cancelled' || code === 'timeout') {
          return ok(execOutcome(code === 'timeout' ? 'timeout' : 'cancelled', code, preparedValue.timeoutMs, {
            cleanup: cleanup === 'none' ? 'none' : cleanup,
          }))
        }
        return fail(code, REMOTE_ERROR_MESSAGES[code])
      }
      if (spawnHandle === undefined) {
        await cleanupResources()
        return fail('admission-denied', REMOTE_ERROR_MESSAGES['admission-denied'])
      }
      const running = spawnHandle
      type WaitOutcome =
        | Readonly<{ kind: 'exited'; result: Result<RemoteProcessExit> }>
        | Readonly<{ kind: 'timeout' }>
        | Readonly<{ kind: 'cancelled' }>
      const waitOutcome = await new Promise<WaitOutcome>(resolve => {
        let settled = false
        let timer: unknown
        const finish = (outcome: WaitOutcome): void => {
          if (settled) return
          settled = true
          if (timer !== undefined) scheduler.clear(timer)
          spawnBudget.signal.removeEventListener('abort', onAbort)
          resolve(outcome)
        }
        const onAbort = (): void => {
          finish({ kind: initialBudget.budget.deadlineMonoMs <= nowMono() ? 'timeout' : 'cancelled' })
        }
        const remaining = Math.max(0, Math.min(preparedValue.timeoutMs, initialBudget.budget.deadlineMonoMs - nowMono()))
        timer = scheduler.set(remaining, () => finish({ kind: 'timeout' }))
        if (spawnBudget.signal.aborted) {
          finish({ kind: budgetFailure(spawnBudget, nowMono) === 'timeout' ? 'timeout' : 'cancelled' })
          return
        }
        spawnBudget.signal.addEventListener('abort', onAbort, { once: true })
        running.exited.then(
          result => finish({ kind: 'exited', result }),
          error => finish({ kind: 'exited', result: failRemote(error, 'outcome-unknown') }),
        )
      })
      let outcome: RemoteExecOutcome
      if (waitOutcome.kind === 'exited') {
        if (waitOutcome.result.ok) {
          processExited = true
          outcome = execOutcome('exited', 'ok', preparedValue.timeoutMs, {
            exitCode: waitOutcome.result.value.exitCode,
            signal: waitOutcome.result.value.signal,
          })
        } else {
          const code = sanitizeRemoteFailure(waitOutcome.result.error).code
          if (code === 'timeout') {
            outcome = execOutcome('timeout', 'timeout', preparedValue.timeoutMs, { message: REMOTE_ERROR_MESSAGES.timeout })
          } else if (code === 'cancelled') {
            outcome = execOutcome('cancelled', 'cancelled', preparedValue.timeoutMs, { message: REMOTE_ERROR_MESSAGES.cancelled })
          } else {
            outcome = execOutcome('outcome-unknown', 'outcome-unknown', preparedValue.timeoutMs, {
              message: REMOTE_ERROR_MESSAGES['outcome-unknown'],
              reconcileId: running.reconcileId ?? newId(),
            })
          }
        }
      } else {
        const asking: 'timeout' | 'cancelled' = waitOutcome.kind
        let terminateError = false
        try {
          running.terminate()
        } catch {
          terminateError = true
        }
        let confirmed = false
        try {
          confirmed = await running.waitForExit(REMOTE_LIMITS.execTerminateGraceMs)
        } catch {
          confirmed = false
        }
        if (confirmed && !terminateError) {
          let exitResult: Result<RemoteProcessExit> | undefined
          try {
            exitResult = await running.exited
          } catch {
            exitResult = undefined
          }
          if (exitResult !== undefined && exitResult.ok) {
            processExited = true
            outcome = execOutcome(
              asking,
              asking,
              preparedValue.timeoutMs,
              {
                exitCode: exitResult.value.exitCode,
                signal: exitResult.value.signal,
                message: REMOTE_ERROR_MESSAGES[asking],
              },
            )
          } else {
            outcome = execOutcome('outcome-unknown', 'outcome-unknown', preparedValue.timeoutMs, {
              message: REMOTE_ERROR_MESSAGES['outcome-unknown'],
              reconcileId: running.reconcileId ?? newId(),
            })
          }
        } else {
          outcome = execOutcome('outcome-unknown', 'outcome-unknown', preparedValue.timeoutMs, {
            message: REMOTE_ERROR_MESSAGES['outcome-unknown'],
            reconcileId: running.reconcileId ?? newId(),
          })
        }
      }
      const preview = sink.result()
      const withPreview: RemoteExecOutcome = {
        ...outcome,
        stdout: preview.stdout,
        stderr: preview.stderr,
        stdoutBytes: preview.stdoutBytes,
        stderrBytes: preview.stderrBytes,
        truncated: preview.truncated,
      }
      const cleanup = await cleanupResources()
      return ok({ ...withPreview, cleanup: cleanup === 'none' ? 'none' : cleanup })
    } catch (error) {
      const sanitized = sanitizeRemoteFailure(error)
      const code = sanitized.code === 'operation-failed' ? 'connection-failed' : sanitized.code
      await cleanupResources()
      return fail(code, REMOTE_ERROR_MESSAGES[code])
    } finally {
      initialBudget.dispose()
    }
  }


  const sanitizeCapabilities = (raw: unknown): RemoteTransportCapabilities => {
    if (!isRecord(raw)) return {}
    const pick = (key: keyof RemoteTransportCapabilities): boolean | undefined =>
      raw[key] === true ? true : raw[key] === false ? false : undefined
    const result: RemoteTransportCapabilities = {}
    const assign = (key: keyof RemoteTransportCapabilities): void => {
      const value = pick(key)
      if (value !== undefined) (result as Record<string, boolean>)[key] = value
    }
    assign('read')
    assign('write')
    assign('list')
    assign('publishNew')
    assign('verifyDigest')
    assign('exec')
    assign('sftp-search-v1')
    assign('sftp-download-v1')
    assign('sftp-binary-v1')
    return result
  }

  const authorizeFiles = async (request: RemoteFilesAuthorizeRequest): Promise<Result<RemoteFilesBindingGrant>> => {
    if (!isRecord(request) || !hasOnlyKeys(request, ['origin', 'environmentId', 'rootId', 'purpose', 'budget'])) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    const original = request.origin
    const origin = parseOrigin(original)
    if (!origin.ok) return origin
    if (!isValidEnvironmentId(request.environmentId) || !isValidRootId(request.rootId)) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    const purpose = request.purpose
    if (filesOnly && purpose !== 'list' && purpose !== 'search') return fixedFailure('remote-disabled')
    if (purpose !== 'list' && purpose !== 'preview' && purpose !== 'search' && purpose !== 'download') {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    if (!isRecord(request.budget) || typeof request.budget.deadlineMonoMs !== 'number' || request.budget.signal === undefined) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    if (disposedFlag) return fixedFailure('remote-disabled')
    const mountedResult = await refreshInternal()
    if (!mountedResult.ok) return mountedResult
    if (!mountedResult.value.mounted) {
      const code = mountedResult.value.code ?? 'remote-disabled'
      return fixedFailure(code === 'ok' ? 'remote-disabled' : code)
    }
    if (supervised !== undefined && !verifyFiles) return fixedFailure('admission-denied')
    const startedGeneration = generation
    const stateResult = await loadStored(original, request.budget)
    if (!stateResult.ok) return stateResult
    if (!manifestResult.ok) {
      const code = mapRemoteFailure(manifestResult.error.code)
      return fixedFailure(code === 'operation-failed' ? 'deployment-invalid' : code)
    }
    const requiredOptIns = REMOTE_FILES_REQUIRED_OPT_INS[purpose]
    const revalidated = await revalidateOrMark(
      stateResult.value,
      manifestResult.value,
      verifyFiles ? original : origin.value,
      request.environmentId,
      request.rootId,
      ['read'],
      requiredOptIns,
    )
    if (!revalidated.ok) {
      const code = isRemoteErrorCode(revalidated.error.code) ? revalidated.error.code : 'operation-failed'
      return fixedFailure(code)
    }
    if (supervised !== undefined) {
      const grant = revalidated.value.grant
      const rows = grantSnapshots.get(stateResult.value)?.filter(row =>
        row.environmentId === grant.environmentId && row.rootId === grant.rootId)
      const row = rows?.[0]
      if (!verifyFiles || !row || rows?.length !== 1 || row.incarnation !== grant.incarnation ||
        row.state !== 'registered' || request.origin !== original || request.purpose !== purpose ||
        !sameOrigin(request.origin, origin.value)) return fixedFailure('admission-denied')
      if (!available()) return fixedFailure('remote-disabled')
      const checked = await verifyFiles(row, request, manifestResult.value.configVersion as Id)
      if (!checked.ok || disposedFlag || (filesOnly ? !available() : !mounted) || generation !== startedGeneration) return fixedFailure('admission-denied')
    }
    let capabilitiesResult: Result<RemoteTransportCapabilities>
    try {
      capabilitiesResult = await transport.capabilities({
        origin: origin.value,
        environmentId: request.environmentId,
        rootId: request.rootId,
      })
    } catch (error) {
      return failRemote(error, 'connection-failed')
    }
    if (!available()) return fixedFailure('remote-disabled')
    if (!capabilitiesResult.ok) return failRemote(capabilitiesResult.error, 'connection-failed')
    const capabilities = sanitizeCapabilities(capabilitiesResult.value)
    if (purpose === 'search' && capabilities['sftp-search-v1'] !== true) return fixedFailure('capability-missing')
    if (purpose === 'download' && capabilities['sftp-download-v1'] !== true) return fixedFailure('capability-missing')
    const grant = revalidated.value.grant
    if (grant.verifiedTarget === null) return fixedFailure('endpoint-withheld')
    const digest = digestValue({
      grantDigest: grant.digest,
      purpose,
      requiredOptIns,
      capabilities,
    })
    return ok({
      origin: origin.value,
      environmentId: request.environmentId,
      rootId: request.rootId,
      purpose,
      bindingId: grant.bindingId,
      incarnation: grant.incarnation,
      bindingDigest: grant.bindingDigest,
      grantDigest: grant.digest,
      path: grant.path,
      verifiedTarget: grant.verifiedTarget,
      requiredOptIns,
      capabilities,
      digest,
    })
  }

  const listFilesBindings = async (
    request?: Readonly<{ origin?: OriginRef }>,
  ): Promise<Result<readonly RemoteAuthorizationGrant[]>> => {
    if (request !== undefined && (!isRecord(request) || !hasOnlyKeys(request, ['origin']))) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    const original = request?.origin
    if (original === undefined) {
      const loaded = await loadStored()
      if (!loaded.ok) return loaded
      return ok(loaded.value.grants)
    }
    const origin = parseOrigin(original)
    if (!origin.ok) return origin
    const budgetHandle = makeBudget(undefined, undefined, 15_000, nowMono)
    try {
      const admitted = await gate.run({
        origin: origin.value,
        operation: 'remote.listBindings',
        kind: 'read',
      }, budgetHandle.budget, async context => {
        if (context.scope.authority !== 'available') {
          return fail('admission-denied', REMOTE_ERROR_MESSAGES['admission-denied'])
        }
        const loaded = await loadStored(verifyFiles ? original : origin.value, budgetHandle.budget)
        if (!loaded.ok) return loaded
        return ok(loaded.value.grants.filter(entry => sameOrigin(entry.origin, origin.value)))
      })
      if (!admitted.ok) return fixedFailure(isRemoteErrorCode(admitted.error.code) ? admitted.error.code : 'admission-denied') as Result<never>
      return ok(admitted.value)
    } finally {
      budgetHandle.dispose()
    }
  }
  const probeFilesBinding = async (
    request: Readonly<{ origin: OriginRef; environmentId: string; rootId: string }>,
    budget?: Budget,
  ): Promise<Result<RemoteFilesBindingProbe>> => {
    if (!isRecord(request) || !hasOnlyKeys(request, ['origin', 'environmentId', 'rootId'])) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    const original = request.origin
    const origin = parseOrigin(original)
    if (!origin.ok) return origin
    if (!isValidEnvironmentId(request.environmentId) || !isValidRootId(request.rootId)) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    const check = budget && (() => budgetFailure(budget, nowMono))
    const early = check?.()
    if (early) return fixedFailure(early)
    const loaded = await loadStored(original, budget, check)
    if (!loaded.ok) return loaded
    const grant = loaded.value.grants.find(entry =>
      entry.environmentId === request.environmentId
      && entry.rootId === request.rootId
      && sameOrigin(entry.origin, origin.value))
    if (grant === undefined) return fixedFailure('endpoint-not-registered')
    const bindingLike = {
      ...(grant.optIns.directoryListing === undefined ? {} : { directoryListing: grant.optIns.directoryListing }),
      ...(grant.optIns.filePreview === undefined ? {} : { filePreview: grant.optIns.filePreview }),
      ...(grant.optIns.fileSearch === undefined ? {} : { fileSearch: grant.optIns.fileSearch }),
      ...(grant.optIns.fileDownload === undefined ? {} : { fileDownload: grant.optIns.fileDownload }),
    }
    return ok({
      grant,
      verified: grant.state === 'registered' && grant.verifiedTarget !== null,
      optIns: {
        list: remoteFilesOptInsFor(bindingLike, 'list'),
        preview: remoteFilesOptInsFor(bindingLike, 'preview'),
        search: remoteFilesOptInsFor(bindingLike, 'search'),
        download: remoteFilesOptInsFor(bindingLike, 'download'),
      },
      digest: grant.digest,
    })
  }

  const waitForAuthorizationChangeInternal = async (
    request: RemoteAuthorizationWaitRequest,
  ): Promise<Result<RemoteAuthorizationWaitResult>> => {
    if (!isRecord(request) || !hasOnlyKeys(request, ['origin', 'environmentId', 'rootId', 'budget', 'leaseMs'])) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    const origin = parseOrigin(request.origin)
    if (!origin.ok) return origin
    if (request.environmentId !== undefined && !isValidEnvironmentId(request.environmentId)) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    if (request.rootId !== undefined && !isValidRootId(request.rootId)) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    if (!isRecord(request.budget) || typeof request.budget.deadlineMonoMs !== 'number' || request.budget.signal === undefined) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    if (request.leaseMs !== undefined && (typeof request.leaseMs !== 'number' || !Number.isInteger(request.leaseMs) || request.leaseMs < 1 || request.leaseMs > 60_000)) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    if (disposedFlag) return fixedFailure('remote-disabled')
    if (waiters.size >= leaseConcurrency) return fixedFailure('resource-budget')
    const budget = request.budget
    if (budget.signal.aborted) return fixedFailure('cancelled')
    const startedMono = nowMono()
    if (!(startedMono < budget.deadlineMonoMs)) return fixedFailure('timeout')
    const leaseMs = request.leaseMs ?? leaseTtlMs
    return await new Promise<Result<RemoteAuthorizationWaitResult>>(resolve => {
      let settled = false
      let timer: unknown
      let onAbort: (() => void) | undefined
      const waiter: AuthWaiter = {
        origin: origin.value,
        environmentId: request.environmentId,
        rootId: request.rootId,
        finish: result => {
          if (settled) return
          settled = true
          waiters.delete(waiter)
          if (timer !== undefined) scheduler.clear(timer)
          if (onAbort !== undefined) budget.signal.removeEventListener('abort', onAbort)
          resolve(result)
        },
      }
      waiters.add(waiter)
      const finiteDeadline = Number.isFinite(budget.deadlineMonoMs)
      const remaining = finiteDeadline ? Math.max(0, budget.deadlineMonoMs - startedMono) : leaseMs
      const waitMs = Math.max(0, Math.min(leaseMs, remaining))
      timer = scheduler.set(waitMs, () => {
        if (finiteDeadline && budget.deadlineMonoMs <= nowMono() && remaining < leaseMs) {
          waiter.finish(fixedFailure('timeout'))
          return
        }
        waiter.finish(ok({ changed: false }))
      })
      onAbort = () => waiter.finish(fixedFailure('cancelled'))
      if (budget.signal.aborted) {
        onAbort()
        return
      }
      budget.signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  const runTool = async (
    tool: string,
    raw: unknown,
    context: RemoteToolCallContext,
  ): Promise<Result<unknown>> => {
    if (disposedFlag) return fixedFailure('tool-not-found')
    if (tool !== 'remote_copy' && tool !== 'remote_bash') return fixedFailure('tool-not-found')
    const mountedResult = await ensureMounted(tool)
    if (!mountedResult.ok) return mountedResult
    const origin = parseOrigin(context.origin)
    if (!origin.ok) return origin
    const parsed = parseRemoteToolArguments(tool, raw)
    if (!parsed.ok) {
      const code = isRemoteErrorCode(parsed.error.code) ? parsed.error.code : 'invalid-arguments'
      return fixedFailure(code)
    }
    if (parsed.value.tool === 'remote_copy') {
      return await remoteCopyInternal(parsed.value.value, origin.value, context.budget, context.signal)
    }
    return await remoteBashInternal(parsed.value.value, origin.value, context.budget, context.signal)
  }

  const invokeToolInternal = async (tool: string, raw: unknown, context: RemoteToolCallContext): Promise<Result<unknown>> => {
    const result = await runTool(tool, raw, context)
    if (options.onToolFailure && (tool === 'remote_copy' || tool === 'remote_bash')) {
      const code = result.ok ? (isRecord(result.value) ? result.value.code : undefined) : result.error.code
      if (isRemoteErrorCode(code) && code !== 'ok') {
        // No args, transport errors, output, connection records or handles cross this boundary.
        try { options.onToolFailure({ tool, code, message: REMOTE_ERROR_MESSAGES[code] }) } catch { /* observation only */ }
      }
    }
    return result
  }

  const directRemoteCopy = async (input: RemoteCopyInput): Promise<Result<RemoteCopyResult>> => {
    if (!isRecord(input)) return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    if (disposedFlag) return fixedFailure('tool-not-found')
    const mountedResult = await ensureMounted('remote_copy')
    if (!mountedResult.ok) return mountedResult
    const parsed = parseRemoteToolArguments('remote_copy', { from: input.from, to: input.to })
    if (!parsed.ok || parsed.value.tool !== 'remote_copy') return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    const origin = parseOrigin(input.origin)
    if (!origin.ok) return origin
    return await remoteCopyInternal(parsed.value.value, origin.value, input.budget, input.signal)
  }

  const directRemoteBash = async (input: RemoteBashInput): Promise<Result<RemoteExecOutcome>> => {
    if (!isRecord(input)) return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    if (disposedFlag) return fixedFailure('tool-not-found')
    const mountedResult = await ensureMounted('remote_bash')
    if (!mountedResult.ok) return mountedResult
    const raw: Record<string, unknown> = {
      environmentId: input.environmentId,
      rootId: input.rootId,
      timeoutMs: input.timeoutMs,
    }
    if (input.cwdRelative !== undefined) raw.cwdRelative = input.cwdRelative
    if (input.command !== undefined) raw.command = input.command
    if (input.argv !== undefined) raw.argv = input.argv
    if (input.maxOutputBytes !== undefined) raw.maxOutputBytes = input.maxOutputBytes
    const parsed = parseRemoteToolArguments('remote_bash', raw)
    if (!parsed.ok || parsed.value.tool !== 'remote_bash') return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    const origin = parseOrigin(input.origin)
    if (!origin.ok) return origin
    return await remoteBashInternal(parsed.value.value, origin.value, input.budget, input.signal)
  }

  const manageInternal = async (op: string, raw: unknown): Promise<Result<unknown>> => {
    const parsed = parseRemoteManagementRequest(op, raw)
    if (!parsed.ok) {
      const code = isRemoteErrorCode(parsed.error.code) ? parsed.error.code : 'invalid-request'
      return fixedFailure(code)
    }
    const request: RemoteManagementRequest = parsed.value
    if (request.op === 'hostKey.scan') {
      return await scanHostKeysInternal({ host: request.host, port: request.port })
    }
    if (request.op === 'hostKey.save') {
      return await saveHostKeyInternal({
        host: request.host,
        port: request.port,
        selected: request.selected,
        confirmed: request.confirmed,
      })
    }
    if (request.op === 'connection.save') {
      return await saveConnectionInternal(request.connection)
    }
    return await removeConnectionInternal({ environmentId: request.environmentId })
  }

  const filesEndpoint = async (request: RemoteFilesEndpointRequest): Promise<Result<RemoteFilesEndpoint>> => {
    if (!isRecord(request) || !hasOnlyKeys(request, ['origin', 'environmentId', 'rootId', 'authorization', 'budget'])) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    const original = request.origin
    const origin = parseOrigin(original)
    if (!origin.ok) return origin
    if (!isValidEnvironmentId(request.environmentId) || !isValidRootId(request.rootId)) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    if (!isRecord(request.budget) || typeof request.budget.deadlineMonoMs !== 'number' || request.budget.signal === undefined) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    if (request.authorization !== undefined && (typeof request.authorization !== 'string' || !isHashText(request.authorization))) {
      return fail('invalid-arguments', REMOTE_ERROR_MESSAGES['invalid-arguments'])
    }
    if (disposedFlag) return fixedFailure('remote-disabled')
    const mountedResult = await refreshInternal()
    if (!mountedResult.ok) return mountedResult
    if (!mountedResult.value.mounted) {
      const code = mountedResult.value.code ?? 'remote-disabled'
      return fixedFailure(code === 'ok' ? 'remote-disabled' : code)
    }
    const stateResult = await loadStored(original, request.budget)
    if (!stateResult.ok) return stateResult
    if (!manifestResult.ok) {
      const code = mapRemoteFailure(manifestResult.error.code)
      return fixedFailure(code === 'operation-failed' ? 'deployment-invalid' : code)
    }
    const manifest = manifestResult.value
    const revalidated = revalidateEndpointGrant({
      state: stateResult.value,
      manifest,
      origin: origin.value,
      environmentId: request.environmentId,
      rootId: request.rootId,
      actions: ['read'],
    })
    if (!revalidated.ok) return fixedFailure(isRemoteErrorCode(revalidated.error.code) ? revalidated.error.code : 'endpoint-withheld')
    const { grant, environment, binding, connection } = revalidated.value
    if (request.authorization !== undefined && request.authorization !== grant.digest) {
      return fixedFailure('endpoint-withheld')
    }
    if (grant.verifiedTarget === null) return fixedFailure('endpoint-withheld')
    return ok({
      endpoint: {
        origin: origin.value,
        environmentId: request.environmentId,
        rootId: request.rootId,
        ...initiatorFields(connection, binding, environment),
        connectionId: connection.connectionId,
        host: connection.host,
        port: connection.port,
        path: binding.path,
        hostKey: environment.hostKey,
        helper: environment.helper,
        configVersion: manifest.configVersion,
        platform: environment.platform,
        ...(environment.connection.nodePath === undefined ? {} : { nodePath: environment.connection.nodePath }),
        ...(environment.connection.helperPath === undefined ? {} : { helperPath: environment.connection.helperPath }),
      },
      target: grant.verifiedTarget,
      grantDigest: grant.digest,
      configVersion: manifest.configVersion,
    })
  }

  const denied = async (): Promise<Result<never>> => fixedFailure('remote-disabled')
  const filesAuthorization: RemoteFilesAuthorizationPortShape = {
    authorize: authorizeFiles,
    listBindings: filesOnly ? denied : listFilesBindings,
    probe: probeFilesBinding,
    waitForAuthorizationChange: filesOnly ? denied : waitForAuthorizationChangeInternal,
  }

  const disposeInternal = async (): Promise<void> => {
    if (disposePromise !== undefined) return await disposePromise
    disposedFlag = true
    const running = (async () => {
      if (mounted) {
        unregisterTools()
        mounted = false
      }
      decision = {
        mounted: false,
        mode: null,
        tools: [],
        missing: ['enabled-and-confirmed', 'ssh-compatibility', 'provider-brand', 'control-plane-ready', 'deployment-verified'],
        missingReasons: ['remote-disabled'],
        code: 'remote-disabled',
      }
      await closeTrackedFor(() => true, true)
      for (const waiter of [...waiters]) finishWaiter(waiter, fixedFailure('cancelled'))
      await closeTrackedFor(() => true, true)
    })()
    disposePromise = running.catch(() => undefined)
    await disposePromise
  }

  const feature: RemoteFeature = {
    filesAuthorization,
    filesEndpoint,
    get generation() { return generation },
    get disposed() { return disposedFlag },
    mountDecision: () => decision,
    registeredTools: () => [...registered],
    refresh: filesOnly ? async () => ok(decision) : refreshInternal,
    invokeTool: filesOnly ? denied : invokeToolInternal,
    remoteCopy: filesOnly ? denied : directRemoteCopy,
    remoteBash: filesOnly ? denied : directRemoteBash,
     bindRoot: filesOnly ? denied : runBindRoot,
     async invalidateInitiator(): Promise<void> {
       await closeTrackedFor(() => true, true)
       notifyWaiters()
     },
     revokeBinding: filesOnly ? denied : revokeBindingInternal,
    listGrants: filesOnly ? denied : listFilesBindings,
    scanHostKeys: filesOnly ? denied : scanHostKeysInternal,
    saveHostKey: filesOnly ? denied : saveHostKeyInternal,
    saveConnection: filesOnly ? denied : saveConnectionInternal,
    removeConnection: filesOnly ? denied : removeConnectionInternal,
    manage: filesOnly ? denied : manageInternal,
    waitForAuthorizationChange: filesOnly ? denied : waitForAuthorizationChangeInternal,
    dispose: disposeInternal,
  }
  return feature
}
