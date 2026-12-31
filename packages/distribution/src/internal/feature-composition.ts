/**
 * S6-5 unified feature composition root.
 *
 * Assembles the six frozen private feature entries (`files`, `context`,
 * `worktrees`, `review`, `ops`, `remote`) over one S6-4 ManagedHost Run.
 * Every side effect enters through the shared feature gate, which asks the
 * Authority on each operation and re-derives a read-only FeatureScope from
 * the live Session and Registry view. Host surfaces only bind a live Session
 * and route a strict panel endpoint to this composition.
 */

import { validateEnhancedPair } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import { privateRemoteReads } from './managed-remote-files.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { join, win32 } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
  AuthorityControlFacade,
  Budget,
  HostContext,
  Id,
  OriginRef,
  Plan,
  RemoteGrantRecord,
  Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { RootsView } from '@dsh-plugin-multi-root-workspace/application/views'
import type { Platform } from '@dsh-plugin-multi-root-workspace/domain'
import {
  type HostContribution,
  type HostFeatureRequest,
  type HostPlanConfirmationOutcome,
  type HostPlanConfirmationRequest,
  type HostProtectedSettingsInput,
  type HostRequestContext,
  type HostSession,
} from '@dsh-plugin-multi-root-workspace/hosts/commands'
import { applySettingsPatch, createSettingsView, type SettingsState } from '@dsh-plugin-multi-root-workspace/hosts/settings'
import {
  createContextFeature,
  createLspRouter,
  createSkillsFeature,
  type ContextFeature,
  type ContextFsPort,
  type LspQueryPort,
  type LspRouter,
  type SkillsFeature,
} from '@dsh-plugin-multi-root-workspace/features/context'
import { createNodeContextFsPort } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import {
  createFilesFeature,
  type FilesFeature,
  type FilesFeatureLimitsInput,
  type LocalFilesPort,
  type RemoteFilesAuthorizationPort,
  type RemoteFilesIoPort,
  type ViewerCandidatesPort,
} from '@dsh-plugin-multi-root-workspace/features/files'
import {
  createAutoReviewFeature,
  type AutoReviewFeature,
  type AutoReviewSettings,
  type ReviewContextBuildInput,
  type ReviewForkGatePort,
  type ReviewInstructionSource,
  type ReviewLoaderPort,
} from '@dsh-plugin-multi-root-workspace/features/review'
import {
  OPS_ERROR_CODES,
  createOpsCompatibilityFeature,
  type OpsFeature,
  type OpsGuardInput,
} from '@dsh-plugin-multi-root-workspace/features/ops'
import {
  createRemoteFeature,
  createWindowsInitiatorManager,
  type RemoteConnectionRecord,
  type RemoteFeature,
  type RemoteHostKeyPort,
  type RemoteLocalIoPort,
  type RemoteSettings,
  type RemoteSettingsStore,
  type RemoteToolDefinition,
  type RemoteToolRegistry,
  type RemoteTransportPort,
  type RemoteWindowsBindingProvider,
  type WindowsInitiatorManager,
  type WindowsInitiatorOptions,
  type WindowsInitiatorPorts,
} from '@dsh-plugin-multi-root-workspace/features/remote'
import {
  createWorktreesFeature,
  parseWorktreeRequest,
  type WorktreeFeature,
  type WorktreeInventoryPort,
  type WorktreeRegistryPort,
  type WorktreeRegistryMember,
  type WorktreeSettingsSource,
  type WorktreeSidecarStore,
} from '@dsh-plugin-multi-root-workspace/features/worktrees'
import {
  createOpenSshPort,
  createWindowsInitiatorPorts,
  defaultSshCommandRunner,
  type OpenSshPort,
  type OpenSshPortOptions,
  type WindowsInitiatorPortsOptions,
} from '@dsh-plugin-multi-root-workspace/adapters/ssh'
import type { FeatureGate } from './feature-gate.ts'
import { createManagedFeatureGate, featureAdmissionRequired } from './feature-gate.ts'
import { privateContextGate } from './managed-context.ts'
import { registerRemoteReads, supervisedReadGate } from './managed-files.ts'
import {
  createDefaultOpenSshHelper,
  toTrustedSshHelperEndpoint,
  createFileRemoteStore,
  createNodeFeatureAdapters,
  createOpenSshHostKeyPort,
  createOpenSshTransportPort,
  createRemoteFilesBridge,
  createFileWindowsInitiatorDeploymentStore,
  createFileWindowsInitiatorStore,
  createNodeRemoteLocalIo,
  createUnavailableRemoteStore,
  createApplicationWorktreeRegistryPort,
  createWorktreeInventoryPort,
  createWorktreeSidecarStore,
  toTrustedSshHelperConnection,
  type RemoteFilesBridge,
} from './feature-adapters.ts'
import type { ManagedHost } from '../bootstrap.ts'

const FEATURE_NAMES = ['files', 'context', 'worktrees', 'review', 'ops', 'remote'] as const
export type FeatureName = typeof FEATURE_NAMES[number]

export type FeatureFilesOptions = Readonly<{
  local?: LocalFilesPort
  remote?: RemoteFilesIoPort
  authorization?: RemoteFilesAuthorizationPort
  viewerCandidates?: ViewerCandidatesPort
  limits?: FilesFeatureLimitsInput
  newId?: () => string
  nowMonoMs?: () => number
}>

export type FeatureContextOptions = Readonly<{
  /** Optional process-shared ContextFeature constructed over the live root gate. */
  prebuilt?: ContextFeature
  fs?: import('@dsh-plugin-multi-root-workspace/features/context').ContextFsPort
  dshHome?: string
  maxBytes?: number | (() => number)
  maxInstructionBytes?: number | (() => number)
  maxSourceBytes?: number
  instructionFileCandidates?: readonly string[]
  localInstructionFileCandidates?: readonly string[]
  excludedPaths?: readonly string[]
  excludedInstructionPaths?: readonly string[]
  nowMonoMs?: () => number
  defaultTimeoutMs?: number
}>

export type FeatureWorktreeOptions = Readonly<{
  inventory?: WorktreeInventoryPort
  registry?: WorktreeRegistryPort
  sidecar?: WorktreeSidecarStore
  sidecarDirectory?: string
  settings?: WorktreeSettingsSource
  nowMonoMs?: () => number
  newId?: () => string
  waitTimeoutMs?: number
  loaderEnabled?: boolean
  /** Optional application root-management wiring for real registry mutations. */
  application?: Readonly<{
    authority: AuthorityControlFacade
    host: HostContext
    sessionFor: (origin: OriginRef, budget: Budget) => Promise<Result<import('@dsh-plugin-multi-root-workspace/application/use-cases').RootManagementSession>>
    nowMonoMs?: () => number
    newRequestId?: () => Id
  }>
}>

export type FeatureReviewOptions = Readonly<{
  release?: string
  loader?: ReviewLoaderPort
  forkGate?: ReviewForkGatePort
  installer?: ReviewForkGatePort
  settings?: AutoReviewSettings
  loaderEnabled?: boolean
  officialConfiguredEnabled?: boolean
}>

export type FeatureOpsOptions = Readonly<{
  release?: string
  /** Live modern Settings service availability; absent means closed. */
  settingsAvailable?: boolean
  newId?: () => string
  newToken?: () => unknown
  /** Optional process-shared OpsFeature constructed over the live root gate. */
  prebuilt?: OpsFeature
}>

export type FeatureRemoteOptions = Readonly<{
  manifest?: unknown
  environment?: RemoteSettings
  store?: RemoteSettingsStore
  storeDirectory?: string
  transport?: RemoteTransportPort
  hostKeys?: RemoteHostKeyPort
  localIo?: RemoteRemoteLocalIoPort
  toolRegistry?: RemoteToolRegistry
  onToolFailure?: import('@dsh-plugin-multi-root-workspace/features/remote').RemoteFeatureOptions['onToolFailure']
  confirmBinding?: (origin: OriginRef, plan: Plan, record: RemoteGrantRecord, budget: Budget) => Promise<boolean | 'confirmed' | 'rejected' | 'expired'>
  confirmTtlMs?: number
  openHelper?: import('./feature-adapters.ts').OpenSshTransportOptions['openHelper']
  openSsh?: OpenSshPort
  openSshOptions?: OpenSshPortOptions
  resolveConnection?: (environmentId: string) => Promise<RemoteConnectionRecord | undefined> | RemoteConnectionRecord | undefined
  identityFileFor?: (connection: RemoteConnectionRecord) => string | undefined
  nowMonoMs?: () => number
  newId?: () => Id
  windows?: Readonly<{
    resolveGuestAlias?: (connection: RemoteConnectionRecord, distribution: string) => string | undefined
    manager?: WindowsInitiatorManager
    ports?: WindowsInitiatorPorts
    artifacts?: Omit<WindowsInitiatorPortsOptions, 'deploymentStore' | 'platform'>
    directory?: string
    options?: Omit<WindowsInitiatorOptions, 'ports'>
  }>
}>

// Keep the LocalIo port name local to this composition's public options.
type RemoteRemoteLocalIoPort = RemoteLocalIoPort

export type FeatureCompositionOptions = Readonly<{
  host: ManagedHost
  sessions: () => readonly HostSession[]
  rootsView: (context: HostRequestContext) => Promise<Result<RootsView>>
  settings: () => SettingsState
  release?: string
  platform?: Platform
  dataDirectory?: string
  files?: FeatureFilesOptions
  context?: FeatureContextOptions
  worktrees?: FeatureWorktreeOptions
  review?: FeatureReviewOptions
  ops?: FeatureOpsOptions
  remote?: FeatureRemoteOptions
  /** Installation-owned, single-generation input. May only restrict supervised Files. */
  supervisedRemoteFiles?: Readonly<{
    store: Pick<RemoteSettingsStore, 'load'>
    manifest: unknown
    environment: RemoteSettings
    signal: AbortSignal
    current(profile: ManagedHost['profile'], version: string): boolean
    enabled(): boolean
    riskConfirmed(): boolean
  }>
  /** Optional adapter override for LspRouter queries. */
  lsp?: Readonly<{ query?: LspQueryPort; hasProvider?: () => boolean | Promise<boolean>; configAvailable?: boolean; hasConfig?: () => boolean | Promise<boolean> }>
  featureRequestTimeoutMs?: number
  /**
   * Host settings keys whose authoritative writer is outside this composition.
   * Explicit patches for these keys fail closed instead of reporting a memory-only edit.
   */
  settingsWriteUnavailable?: readonly string[]
  /**
   * Write externally owned settings before the composition commits its desired-state view.
   * The writer must reject unsupported keys without writing any part of the patch.
   */
  settingsWrite?: (input: Readonly<{
    before: SettingsState
    after: SettingsState
    changedKeys: readonly string[]
    explicitKeys: readonly string[]
    explicitValues: Readonly<Record<string, unknown>>
  }>) => Promise<Result<void>>
  /** Apply the settings snapshot immediately during creation (default true). */
  applyInitialSettings?: boolean
}>

export type FeatureComposition = Readonly<{
  readonly managedHost: ManagedHost
  readonly gate: FeatureGate
  readonly files: FilesFeature
  readonly context: ContextFeature
  readonly skills: SkillsFeature
  readonly lsp: LspRouter
  readonly worktrees: WorktreeFeature
  readonly review: AutoReviewFeature
  readonly ops: OpsFeature
  readonly remote: RemoteFeature
  readonly windowsInitiator?: WindowsInitiatorManager
  readonly filesRemoteBridge?: RemoteFilesBridge
  readonly disposed: boolean
  settings(): SettingsState
  applySettings(state: SettingsState): Promise<Result<SettingsState>>
  runGuardedOps(input: OpsGuardInput, budget: Budget, body: () => Promise<Result<unknown>>): Promise<Result<unknown>>
  protectedRequest(input: HostProtectedSettingsInput): Promise<Result<unknown>>
  featureRequest(input: HostFeatureRequest): Promise<Result<unknown>>
  host(kind?: import('@dsh-plugin-multi-root-workspace/hosts/commands').HostKind, bridge?: import('../bootstrap.ts').ManagedHostBridge): HostContribution
  dispose(): Promise<void>
}>

type RouteContext = Readonly<{
  origin: OriginRef
  session: HostSession
  budget: Budget
  context: HostRequestContext
}>

type ConfirmationOwner = Readonly<{
  bridge: import('../bootstrap.ts').ManagedHostBridge
  available(): boolean
}>

type PendingBindConfirmation = Readonly<{
  owner: ConfirmationOwner
  planId: Id
  origin: OriginRef
  planDigest: string
  expiresAtMonoMs: number
  finish: (answer: 'confirmed' | 'rejected' | 'expired' | 'cancelled') => void
}>

function hasOnlyBodyKeys(value: Readonly<Record<string, unknown>>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function bodyRecord(value: unknown): Result<Record<string, unknown>> {
  if (value === undefined) return ok({})
  if (!plainRecord(value)) return fail('invalid-arguments', 'the feature request body must be an object')
  return ok(value)
}

function remoteGrantConfirmationDetails(record: RemoteGrantRecord): Readonly<Record<string, unknown>> {
  let target: unknown = null
  if (record.target.startsWith('binding-v1:')) {
    try { target = JSON.parse(record.target.slice('binding-v1:'.length)) } catch { target = null }
  }
  const parsed = plainRecord(target) ? target : {}
  return {
    workspace: { store: record.key.store, primarySpelling: record.key.primarySpelling },
    environmentId: record.environmentId,
    rootId: record.rootId,
    state: record.state,
    actions: [...record.actions],
    incarnation: record.incarnation,
    digest: record.digest,
    ...parsed,
    record: structuredClone(record),
  }
}

function mapRemotePlanFailure(error: Readonly<{ code: string; message: string }>): Result<never> {
  switch (error.code) {
    case 'plan-expired':
      return fail('admission-changed', 'the remote binding confirmation expired')
    case 'session-stale':
      return fail('admission-changed', 'the remote binding origin session changed')
    case 'plan-mismatch':
    case 'already-committed':
    case 'capability-used':
    case 'plan-not-found':
      return fail('admission-changed', 'the remote binding changed before commit')
    default:
      return fail('admission-denied', 'the remote binding could not be committed')
  }
}

const RESERVED_BODY_KEYS = new Set([
  'origin', 'session', 'sessionId', 'sessionEpoch', 'hostRun', 'budget', 'signal', 'interaction', 'interactionId',
])

function clientBody(
  value: unknown,
  allowed?: readonly string[],
): Result<Record<string, unknown>> {
  const parsed = bodyRecord(value)
  if (!parsed.ok) return parsed
  for (const key of Object.keys(parsed.value)) {
    if (RESERVED_BODY_KEYS.has(key)) return fail('invalid-arguments', `"${key}" is Host-bound and cannot be supplied by the client`)
    if (allowed !== undefined && !allowed.includes(key)) return fail('invalid-arguments', `"${key}" does not belong to this endpoint`)
  }
  return parsed
}

function platformOf(value: Platform | undefined): Platform {
  if (value !== undefined) return value
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

function reviewSettingsFrom(
  state: SettingsState,
  options: FeatureReviewOptions | undefined,
): AutoReviewSettings {
  const enabled = state.values.autoReview === true
  const base = options?.settings ?? {}
  return {
    ...base,
    settingsServiceAvailable: true,
    settingsAvailable: true,
    bundleSelected: enabled,
    loaderEnabled: enabled && options?.loaderEnabled !== false,
    componentRowEnabled: enabled,
    settingsCardEnabled: enabled,
    ...(options?.officialConfiguredEnabled === undefined
      ? {}
      : { officialConfiguredEnabled: options.officialConfiguredEnabled }),
  }
}

function remoteSettingsFrom(
  state: SettingsState,
  environment: RemoteSettings | undefined,
): RemoteSettings {
  return {
    ...(environment ?? {}),
    enabled: state.values.remoteEnvironments === true,
    riskConfirmed: state.values.remoteRiskConfirmed === true,
    mode: state.values.remoteMode,
  }
}

function makeBudget(timeoutMs: number): { budget: Budget; dispose(): void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  return {
    budget: { signal: controller.signal, deadlineMonoMs: performance.now() + timeoutMs },
    dispose() {
      clearTimeout(timer)
      controller.abort()
    },
  }
}

function changedSettingsKeys(before: SettingsState, after: SettingsState): readonly string[] {
  const changed: string[] = []
  if (before.desiredMode !== after.desiredMode) changed.push('mode')
  const beforeValues = before.values
  const afterValues = after.values
  const keys = new Set([...Object.keys(beforeValues), ...Object.keys(afterValues)])
  for (const key of keys) {
    if (!isDeepStrictEqual(beforeValues[key], afterValues[key])) changed.push(key)
  }
  return changed
}

export async function createFeatureComposition(
  options: FeatureCompositionOptions,
): Promise<Result<FeatureComposition>> {
  const adapters = createNodeFeatureAdapters({ supervisedFiles: featureAdmissionRequired(options.host) })
  const platform = platformOf(options.platform)
  let currentSettings = options.settings()
  const settingsWriteUnavailable = new Set(options.settingsWriteUnavailable ?? [])
  let disposed = false
  let disposedPromise: Promise<void> | undefined
  const release = options.release
  const dataDirectory = options.dataDirectory
  const confirmationOwner = new AsyncLocalStorage<ConfirmationOwner>()
  const pendingBindConfirmations = new Map<Id, PendingBindConfirmation>()
  const nowFeatureMono = options.remote?.nowMonoMs ?? (() => performance.now())
  const originStillLive = (origin: OriginRef): boolean =>
    origin.hostRun === options.host.binding.hostRun
    && options.sessions().some(session =>
      session.id === origin.session && session.epoch === origin.epoch && session.live !== false)

  const waitForProtectedBindConfirmation = async (
    owner: ConfirmationOwner,
    request: HostPlanConfirmationRequest,
    origin: OriginRef,
    plan: Plan,
    expiresAtMonoMs: number,
    budget: Budget,
  ): Promise<Result<'confirmed'>> => {
    if (pendingBindConfirmations.has(plan.id)) {
      return fail('admission-changed', 'a confirmation for this remote binding plan is already pending')
    }
    if (pendingBindConfirmations.size >= 64) {
      return fail('admission-denied', 'too many remote binding confirmations are pending')
    }
    return await new Promise<Result<'confirmed'>>(resolvePromise => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (answer: 'confirmed' | 'rejected' | 'expired' | 'cancelled'): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        budget.signal.removeEventListener('abort', onAbort)
        if (pendingBindConfirmations.get(plan.id) === entry) pendingBindConfirmations.delete(plan.id)
        if (answer === 'confirmed') resolvePromise(ok('confirmed'))
        else if (answer === 'expired') resolvePromise(fail('admission-changed', 'the remote binding confirmation expired'))
        else if (answer === 'cancelled') resolvePromise(fail('cancelled', 'the remote binding confirmation was cancelled'))
        else resolvePromise(fail('admission-denied', 'remote binding requires a trusted confirmation'))
      }
      const entry: PendingBindConfirmation = {
        owner,
        planId: plan.id,
        origin: structuredClone(origin),
        planDigest: plan.digest,
        expiresAtMonoMs,
        finish,
      }
      const onAbort = (): void => { finish('cancelled') }
      pendingBindConfirmations.set(plan.id, entry)
      const delay = Math.max(0, expiresAtMonoMs - nowFeatureMono())
      timer = setTimeout(() => { finish('expired') }, delay)
      timer.unref?.()
      if (budget.signal.aborted) finish('cancelled')
      else {
        budget.signal.addEventListener('abort', onAbort, { once: true })
        void Promise.resolve().then(async () => {
          if (!settled && owner.available()) await owner.bridge.presentRemoteBinding!(request)
          else finish('cancelled')
        }).catch(() => finish('rejected'))
      }
    })
  }

  const prebuiltOps = options.ops?.prebuilt
  const ownsOpsFeature = prebuiltOps === undefined
  let opsFeature: OpsFeature | undefined
  const gate = createManagedFeatureGate({
    host: options.host,
    sessions: options.sessions,
    rootsView: options.rootsView,
    platform,
    ...(options.remote?.nowMonoMs === undefined ? {} : { nowMonoMs: options.remote.nowMonoMs }),
    opsGeneration: () => {
      if (opsFeature === undefined) return undefined
      const status = opsFeature.status()
      return status.enabled ? String(status.generation) : undefined
    },
  })

  const opsOptions = options.ops ?? {}
  const opsRelease = opsOptions.release ?? release
  // The root Settings service owns its shared instance. An unrelated
  // preference update or rollback must not replace that live generation.
  // A service availability flag does not transfer configuration ownership.
  const missingOpsWriter = () => fail<never>(OPS_ERROR_CODES.settingsUnavailable, 'edit OPS through its independent Settings service')
  const missingSettingsWriter = (key: string) => key === 'opsCompatibility'
    ? missingOpsWriter()
    : fail<never>('settings-owner-unavailable', `edit ${key} through its authoritative Settings owner`)
  const opsSettingsAvailable = () => opsOptions.settingsAvailable === true
  opsFeature = prebuiltOps ?? createOpsCompatibilityFeature({
    gate,
    ...(opsRelease === undefined ? {} : { release: opsRelease }),
    settingsAvailable: opsSettingsAvailable(),
    enabled: currentSettings.values.opsCompatibility === true,
    ...(opsOptions.newId === undefined ? {} : { newId: opsOptions.newId }),
    ...(opsOptions.newToken === undefined ? {} : { newToken: opsOptions.newToken }),
  })

  const contextFs = options.context?.fs ?? adapters.contextFs
  const instructionsBudgetSetting = (): number => {
    const raw = currentSettings.values.instructionsBudget
    return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 1_048_576 ? raw : 65_536
  }
  const explicitContextBudget = options.context?.maxInstructionBytes !== undefined || options.context?.maxBytes !== undefined
  const installedContext = featureAdmissionRequired(options.host)
  // The prebuilt feature closes over the public, deliberately refusing
  // gate. An installed reader needs its own private gate and strict fs.
  const contextGate = installedContext ? privateContextGate(gate) : gate
  const privateFs = installedContext ? createNodeContextFsPort({ followSymlinks: false }) as unknown as ContextFsPort : contextFs
  const prebuiltContext = installedContext ? undefined : options.context?.prebuilt
  const ownsContextFeature = prebuiltContext === undefined
  const context = prebuiltContext ?? createContextFeature({
    gate: contextGate,
    fs: privateFs,
    platform,
    ...(explicitContextBudget ? {} : { maxInstructionBytes: instructionsBudgetSetting }),
    ...(options.context?.dshHome === undefined ? {} : { dshHome: options.context.dshHome }),
    ...(options.context?.maxBytes === undefined ? {} : { maxBytes: options.context.maxBytes }),
    ...(options.context?.maxInstructionBytes === undefined ? {} : { maxInstructionBytes: options.context.maxInstructionBytes }),
    ...(options.context?.maxSourceBytes === undefined ? {} : { maxSourceBytes: options.context.maxSourceBytes }),
    ...(options.context?.instructionFileCandidates === undefined ? {} : { instructionFileCandidates: options.context.instructionFileCandidates }),
    ...(options.context?.localInstructionFileCandidates === undefined ? {} : { localInstructionFileCandidates: options.context.localInstructionFileCandidates }),
    ...(options.context?.excludedPaths === undefined ? {} : { excludedPaths: options.context.excludedPaths }),
    ...(options.context?.excludedInstructionPaths === undefined ? {} : { excludedInstructionPaths: options.context.excludedInstructionPaths }),
    ...(options.context?.nowMonoMs === undefined ? {} : { nowMonoMs: options.context.nowMonoMs }),
    ...(options.context?.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: options.context.defaultTimeoutMs }),
  })
  const skills = createSkillsFeature({
    gate: featureAdmissionRequired(options.host) ? supervisedReadGate(gate, 'skills') : gate,
    fs: featureAdmissionRequired(options.host) ? createNodeContextFsPort({ followSymlinks: false }) as unknown as ContextFsPort : contextFs,
    ...(options.context?.nowMonoMs === undefined ? {} : { nowMonoMs: options.context.nowMonoMs }),
    ...(options.context?.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: options.context.defaultTimeoutMs }),
    globalEnabled: () => currentSettings.values.skillsGlobal !== false,
  })
  const lsp = createLspRouter({
    gate: contextGate,
    fs: privateFs,
    platform,
    ...(options.lsp?.query === undefined ? {} : { query: options.lsp.query }),
    ...(options.lsp?.hasProvider === undefined ? {} : { hasProvider: options.lsp.hasProvider }),
    ...(options.lsp?.configAvailable === undefined ? {} : { configAvailable: options.lsp.configAvailable }),
    ...(options.lsp?.hasConfig === undefined ? {} : { hasConfig: options.lsp.hasConfig }),
    ...(options.context?.nowMonoMs === undefined ? {} : { nowMonoMs: options.context.nowMonoMs }),
  })

  /* Remote feature and its transport/store adapters. */
  const restricted = options.supervisedRemoteFiles
  const hostPair = restricted && options.host.enhanced
  const profile = restricted && options.host.profile
  const protectedStore = restricted?.store
  const generationManifest = restricted?.manifest
  const version = plainRecord(generationManifest) ? generationManifest.configVersion : undefined
  const remoteOptions: FeatureRemoteOptions = restricted ? {
    ...options.remote, environment: restricted.environment, manifest: generationManifest,
  } : options.remote ?? {}
  const activeRead = new AsyncLocalStorage<() => boolean>()
  const generationSignal = restricted?.signal
  const installationCurrent = (): boolean => {
    if (!restricted) return true
    try {
      return !disposed && featureAdmissionRequired(options.host) && !!hostPair && !options.host.nativePlanA &&
        options.host.enhanced === hostPair && options.host.providers.fs === hostPair.fs &&
        options.host.providers.sandbox === hostPair.sandbox && validateEnhancedPair(hostPair.fs, hostPair.sandbox).ok &&
        !!profile && options.host.profile === profile && !!protectedStore && restricted.store === protectedStore &&
        restricted.manifest === generationManifest && plainRecord(generationManifest) &&
        typeof version === 'string' && generationManifest.configVersion === version &&
        restricted.environment === remoteOptions.environment &&
        generationSignal?.aborted === false && restricted.signal === generationSignal &&
        restricted.current(profile, version) === true &&
        restricted.enabled() === true && restricted.riskConfirmed() === true
    } catch { return false }
  }
  const readCurrent = () => installationCurrent() && activeRead.getStore()?.() === true
  const windowsArtifacts = remoteOptions.windows?.artifacts ?? {}
  const systemRoot = windowsArtifacts.systemRoot ?? process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows'
  const openSshOptions: OpenSshPortOptions = platform === 'win32'
    ? {
        ...remoteOptions.openSshOptions,
        async commandRunner(command, args, limits) {
          const active = await activeWindows()
          if (!active) return fail('windows-initiator-unavailable', 'no verified initiator')
          if (active.backend === 'windows-openssh') {
            return (remoteOptions.openSshOptions?.commandRunner ?? defaultSshCommandRunner)(command, args, limits)
          }
          const host = args.at(-1)
          if (!host || args.length !== 5 || args[2] !== '-p') return fail('invalid-input', 'invalid scan target')
          const result = await nativePorts.scanGuest(active.record, host, Number(args[3]), {
            signal: limits.signal ?? AbortSignal.timeout(limits.timeoutMs), deadlineMonoMs: performance.now() + limits.timeoutMs,
          })
          if (!result.ok) return result
          if ((await activeWindows())?.generation !== active.generation) return fail('admission-changed', 'initiator retired')
          return ok({ stdout: result.value, exitCode: 0 })
        },
        sshBinary: win32.join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe'),
        sshKeyscanBinary: win32.join(systemRoot, 'System32', 'OpenSSH', 'ssh-keyscan.exe'),
      }
    : remoteOptions.openSshOptions ?? {}
  const openSsh = remoteOptions.openSsh ?? createOpenSshPort(openSshOptions)
  const remoteStoreAvailable = !restricted && (remoteOptions.store !== undefined || remoteOptions.storeDirectory !== undefined
    || (dataDirectory !== undefined && dataDirectory.length > 0))
  const remoteStore: RemoteSettingsStore = restricted ? {
    async load() {
      if (!protectedStore || !readCurrent()) return fail('remote-disabled', 'remote Files unavailable')
      const result = await protectedStore.load()
      return readCurrent() ? result : fail('remote-disabled', 'remote Files unavailable')
    },
    async update() { return fail('remote-disabled', 'read-only remote metadata') },
  } : remoteOptions.store
    ?? (remoteOptions.storeDirectory ?? (dataDirectory === undefined ? undefined : join(dataDirectory, 'remote'))) !== undefined
      ? (remoteOptions.store ?? createFileRemoteStore(remoteOptions.storeDirectory ?? join(dataDirectory!, 'remote')))
      : createUnavailableRemoteStore()
  const resolveRemoteConnection = (restricted ? undefined : remoteOptions.resolveConnection) ?? (async (environmentId: string) => {
    const metadata = await remoteStore.load()
    if (!metadata.ok) return undefined
    return metadata.value.connections.find(connection => connection.environmentId === environmentId)
  })
  const configuredSshRelease = typeof remoteOptions.environment?.sshRelease === 'string'
    ? remoteOptions.environment.sshRelease
    : release
  const configuredSupportedSshReleases = Array.isArray(remoteOptions.environment?.supportedSshReleases)
    && remoteOptions.environment.supportedSshReleases.every((entry): entry is string => typeof entry === 'string')
    ? remoteOptions.environment.supportedSshReleases
    : undefined
  const defaultOpenHelper = createDefaultOpenSshHelper({
    ...(openSshOptions.sshBinary === undefined ? {} : { sshBinary: openSshOptions.sshBinary }),
    ...(openSshOptions.sshPrefixArgs === undefined ? {} : { sshPrefixArgs: openSshOptions.sshPrefixArgs }),
    ...(openSshOptions.credentialRoot === undefined ? {} : { credentialRoot: openSshOptions.credentialRoot }),
    ...(openSshOptions.configFile === undefined ? {} : { configFile: openSshOptions.configFile }),
    ...(openSshOptions.knownHostsFile === undefined ? {} : { knownHostsFile: openSshOptions.knownHostsFile }),
    ...(openSshOptions.identityFile === undefined ? {} : { identityFile: openSshOptions.identityFile }),
    ...(openSshOptions.user === undefined ? {} : { user: openSshOptions.user }),
    ...(configuredSshRelease === undefined ? {} : { expectedRelease: configuredSshRelease }),
    ...(configuredSupportedSshReleases === undefined ? {} : { supportedReleases: configuredSupportedSshReleases }),
    resolveConnection: async environmentId => {
      const connection = await resolveRemoteConnection(environmentId)
      return connection === undefined ? undefined : toTrustedSshHelperConnection(connection)
    },
    ...(remoteOptions.identityFileFor === undefined
      ? {}
      : { identityFileFor: connection => remoteOptions.identityFileFor!(connection as RemoteConnectionRecord) }),
  })
  const remoteTransport: RemoteTransportPort = remoteOptions.transport ?? createOpenSshTransportPort({
    ssh: openSsh,
    ...(restricted ? { filesOnlyCurrent: readCurrent } : {}),
    openHelper: remoteOptions.openHelper ?? defaultOpenHelper,
    resolveConnection: resolveRemoteConnection,
    async current(endpoint) {
      if (restricted && !readCurrent()) return false
      if (platform !== 'win32') return endpoint.initiator === undefined
      const active = await activeWindows()
      return !!active && endpoint.initiator?.backend === active.backend && endpoint.initiator.generation === active.generation
    },
    async openGuest(endpoint, connection, budget) {
      const active = await activeWindows()
      if (active?.backend !== 'wsl-bridge' || endpoint.initiator?.generation !== active.generation || !endpoint.guest
        || active.record.selection.kind !== 'wsl-bridge' || connection.platform !== endpoint.platform
        || connection.initiator?.backend !== active.backend || connection.initiator.generation !== active.generation
        || connection.user !== endpoint.guest.account || connection.hostKeyFingerprint !== endpoint.hostKey) return fail('endpoint-withheld', 'no verified guest')
      const alias = remoteOptions.windows?.resolveGuestAlias?.(connection, active.record.selection.distribution)
      if (!alias) return fail('endpoint-withheld', 'guest alias unavailable')
      return nativePorts.openGuest(active.record, {
        ...toTrustedSshHelperEndpoint(endpoint), ...endpoint.guest, alias, user: connection.user,
      }, budget)
    },
    ...(remoteOptions.identityFileFor === undefined ? {} : { identityFileFor: remoteOptions.identityFileFor }),
  })
  const remoteHostKeys: RemoteHostKeyPort = remoteOptions.hostKeys ?? createOpenSshHostKeyPort(openSsh)
  const registeredRemoteTools = new Map<string, RemoteToolDefinition>()
  const configuredToolRegistry = remoteOptions.toolRegistry
  const toolRegistry: RemoteToolRegistry = {
    register(definition) {
      registeredRemoteTools.set(definition.name, definition)
      configuredToolRegistry?.register(definition)
    },
    unregister(name) {
      registeredRemoteTools.delete(name)
      configuredToolRegistry?.unregister(name)
    },
  }
  const remoteLocalIo = remoteOptions.localIo ?? createNodeRemoteLocalIo()

  /* Windows initiator manager over the real OS ports and protected stores. */
  const windowsStoreDirectory = remoteOptions.windows?.directory
    ?? (dataDirectory === undefined ? undefined : join(dataDirectory, 'windows-initiator'))
  const windowsDeploymentStore = windowsStoreDirectory === undefined
    ? undefined
    : createFileWindowsInitiatorDeploymentStore(windowsStoreDirectory, options.host.profile)
  const nativePorts = createWindowsInitiatorPorts({
    ...windowsArtifacts,
    systemRoot,
    ...(windowsArtifacts.expectedRelease === undefined && configuredSshRelease !== undefined ? { expectedRelease: configuredSshRelease } : {}),
    ...(windowsArtifacts.supportedReleases === undefined && configuredSupportedSshReleases !== undefined ? { supportedReleases: configuredSupportedSshReleases } : {}),
    ...(windowsDeploymentStore === undefined ? {} : { deploymentStore: windowsDeploymentStore }),
  })
  const windowsPorts = remoteOptions.windows?.ports ?? nativePorts
  const windowsConfig = remoteOptions.windows?.options
  const guestEnabled = platform === 'win32' && process.arch === 'x64' && windowsConfig?.wslEnabled === true
    && windowsConfig.wslDeploymentAcked === true && windowsConfig.bridgeSupported === true
    && !!windowsDeploymentStore && !!remoteOptions.windows?.resolveGuestAlias && !remoteOptions.openSsh && !remoteOptions.transport && !remoteOptions.hostKeys
    && !remoteOptions.windows?.ports && !remoteOptions.windows?.manager
  const windowsInitiator: WindowsInitiatorManager = remoteOptions.windows?.manager
    ?? createWindowsInitiatorManager({
      ...(remoteOptions.windows?.options ?? {}),
      bridgeSupported: guestEnabled,
      ports: windowsPorts,
      platform: remoteOptions.windows?.options?.platform ?? platform,
      arch: remoteOptions.windows?.options?.arch ?? process.arch,
      ...(windowsStoreDirectory === undefined ? {} : { store: createFileWindowsInitiatorStore(windowsStoreDirectory, options.host.profile) }),
    })
  async function activeWindows(verifyGuest = false) {
    if (platform !== 'win32' || !windowsDeploymentStore) return
    const state = await windowsInitiator.status()
    if (!state.ok) return
    const current = state.value
    if (current.stage !== 'active' || !current.active || !current.backend
      || current.selection?.kind !== current.backend || !current.generation || current.retired.includes(current.generation)
      || !current.selectionId || !current.evidenceDigest) return
    const journal = await windowsDeploymentStore.load()
    if (!journal.ok) return
    const record = journal.value.records.find(entry => entry.selectionId === current.selectionId
      && entry.selection.kind === current.backend && entry.evidenceDigest === current.evidenceDigest)
    if (!record) return
    if (record.selection.kind === 'wsl-bridge') {
      // The guest rechecks the immutable tree in the bootstrap on every actual launch.
      if (!guestEnabled || current.selection.distribution !== record.selection.distribution
        || current.selection.user !== record.selection.user) return
    }
    if (record.selection.kind === 'windows-openssh' || verifyGuest) {
      const proof = await windowsPorts.prove({
        selectionId: record.selectionId, selection: record.selection, deployment: record, phase: 'confirm',
      })
      if (!proof.ok || !proof.value.proven || proof.value.proofDigest !== record.proofDigest) return
    }
    const fresh = await windowsInitiator.status()
    if (!fresh.ok || fresh.value.version !== current.version || fresh.value.generation !== current.generation
      || fresh.value.stage !== 'active') return
    return { backend: current.backend, generation: current.generation, record }
  }
  const windowsBinding: RemoteWindowsBindingProvider = async purpose => {
    if (platform !== 'win32') return ok(null)
    const active = await activeWindows(purpose === 'mount')
    return active ? ok({ state: 'active', backend: active.backend, generation: active.generation }) : ok({ state: 'unavailable' })
  }

  const remoteFeature = createRemoteFeature({
    store: remoteStore,
    liveSettings: restricted ? () => ({
      ...restricted.environment, mode: 'personal', enabled: readCurrent(), riskConfirmed: readCurrent(),
      expectedProviderBrand: undefined,
    }) : () => remoteSettingsFrom(currentSettings, remoteOptions.environment),
    grants: {
      ...(restricted ? { filesOnlyCurrent: readCurrent } : {}),
      ...(featureAdmissionRequired(options.host) ? { supervisedReader: options.host.authority?.readRemoteGrants ?? null } : {}),
      async read(origin, budget) {
        const authority = options.host.authority
        if (!authority?.readRemoteGrants) return fail('authority-unavailable', 'remote grants require a live Authority')
        return authority.readRemoteGrants(origin, budget)
      },
      async replace(origin, record, expected, budget) {
        if (restricted) return fail('remote-disabled', 'read-only remote binding')
        const authority = options.host.authority
        if (!authority?.readRemoteGrants) return fail('authority-unavailable', 'remote grants require a live Authority')
        if (!originStillLive(origin)) return fail('admission-changed', 'the remote binding origin session is no longer live')
        const selection = await authority.bindSelection({ kind: 'remote-bind', origin, record, expected }, budget)
        if (!selection.ok) {
          return selection.error.code === 'session-stale'
            ? fail('admission-changed', 'the remote binding origin session changed')
            : selection
        }
        const plan = await authority.propose({ kind: 'remote-bind', selection: selection.value }, budget)
        if (!plan.ok) {
          return plan.error.code === 'session-stale'
            ? fail('admission-changed', 'the remote binding origin session changed')
            : plan
        }
        const owner = confirmationOwner.getStore()
        const expiresAtMonoMs = record.state === 'registered'
          ? nowFeatureMono() + Math.max(1, remoteOptions.confirmTtlMs ?? 60_000)
          : Number.POSITIVE_INFINITY
        const canSubmit = () => !disposed && !budget.signal.aborted && (!owner || owner.available())
          && originStillLive(origin) && nowFeatureMono() < expiresAtMonoMs
        if (record.state === 'registered') {
          if (!canSubmit()) return fail('admission-changed', 'the confirming Host is unavailable')
          if (remoteOptions.confirmBinding !== undefined) {
            let answer: boolean | 'confirmed' | 'rejected' | 'expired'
            try {
              answer = await remoteOptions.confirmBinding(
                structuredClone(origin),
                structuredClone(plan.value),
                structuredClone(record),
                budget,
              )
            } catch {
              return fail('host-request-failed', 'the remote binding confirmation failed')
            }
            if (answer === 'expired' || nowFeatureMono() >= expiresAtMonoMs) {
              return fail('admission-changed', 'the remote binding confirmation expired')
            }
            if (answer !== true && answer !== 'confirmed') {
              return fail('admission-denied', 'remote binding requires a trusted confirmation')
            }
          } else {
            const request: HostPlanConfirmationRequest = {
              kind: 'remote-bind',
              sessionId: origin.session,
              origin: structuredClone(origin),
              planId: plan.value.id,
              planDigest: plan.value.digest,
              expiresAtMonoMs,
              summary: [...plan.value.summary],
              consequences: [
                'replace the selected remote binding for this workspace',
                'persist the listed actions for this workspace across sessions until revoked or invalidated',
                'each session must still pass live authorization checks',
              ],
              details: remoteGrantConfirmationDetails(record),
            }
            const bridge = owner?.bridge
            if (owner && bridge?.presentRemoteBinding && !bridge.confirmFeaturePlan) {
              if (!bridge.interactionProvider) return fail('confirmation-required', 'a trusted user interaction is required')
              const pending = await waitForProtectedBindConfirmation(owner, request, origin, plan.value, expiresAtMonoMs, budget)
              if (!pending.ok) return pending
            } else {
              let outcome: Result<HostPlanConfirmationOutcome>
              try {
                outcome = bridge?.confirmFeaturePlan
                  ? await bridge.confirmFeaturePlan(request)
                  : await options.host.confirmFeaturePlan(request)
              } catch {
                return fail('host-request-failed', 'the remote binding confirmation failed')
              }
              if (!outcome.ok) return outcome
              if (outcome.value === 'expired' || nowFeatureMono() >= expiresAtMonoMs) {
                return fail('admission-changed', 'the remote binding confirmation expired')
              }
              if (outcome.value !== 'confirmed') {
                return fail('admission-denied', 'remote binding requires a trusted confirmation')
              }
            }
          }
          if (!canSubmit()) {
            return fail('admission-changed', 'the remote binding origin session changed during confirmation')
          }
          if (nowFeatureMono() >= expiresAtMonoMs) {
            return fail('admission-changed', 'the remote binding confirmation expired')
          }
        }
        const interaction = await authority.bindInteraction(plan.value.id, budget)
        if (!interaction.ok) return mapRemotePlanFailure(interaction.error)
        if (!canSubmit()) return fail('admission-changed', 'the remote binding origin session changed')
        const token = await authority.approve(plan.value.id, interaction.value, budget)
        if (!token.ok) return mapRemotePlanFailure(token.error)
        if (!canSubmit()) return fail('admission-changed', 'the remote binding origin session changed')
        const receipt = await authority.submit(plan.value.id, token.value, randomUUID() as Id, budget)
        if (!receipt.ok) return mapRemotePlanFailure(receipt.error)
        return ok(true)
      },
    },
    transport: remoteTransport,
    hostKeys: remoteHostKeys,
    gate,
    localIo: remoteLocalIo,
    toolRegistry,
    ...(remoteOptions.onToolFailure ? { onToolFailure: remoteOptions.onToolFailure } : {}),
    ...(remoteOptions.manifest === undefined ? {} : { manifest: remoteOptions.manifest }),
    ...(remoteOptions.nowMonoMs === undefined ? {} : { nowMonoMs: remoteOptions.nowMonoMs }),
    ...(remoteOptions.newId === undefined ? {} : { newId: remoteOptions.newId }),
    windowsBinding,
  })

  /* Files feature. */
  const filesBridge = createRemoteFilesBridge(remoteFeature, remoteTransport, restricted ? readCurrent : undefined)
  const filesLocal = options.files?.local ?? adapters.localFiles
  const filesRemoteIo = restricted ? filesBridge.io : options.files?.remote ?? filesBridge.io
  const filesAuthorization = restricted ? filesBridge.authorization : options.files?.authorization ?? filesBridge.authorization
  const authority = options.host.authority
  const reader = authority?.readRemoteGrants
  const privateReads = featureAdmissionRequired(options.host) && reader &&
    filesRemoteIo === filesBridge.io && filesAuthorization === filesBridge.authorization
    ? privateRemoteReads(filesAuthorization, restricted ? { activeRead, signal: restricted.signal,
      manifest: generationManifest, authorizer: remoteFeature.filesAuthorization } : undefined) : undefined
  const files = createFilesFeature({
    // Only the installed composition narrows its Files gate to the private
    // supervised slot; every other path keeps the ordinary gate identity.
    gate: featureAdmissionRequired(options.host) ? supervisedReadGate(gate) : gate,
    local: filesLocal,
    remote: filesRemoteIo,
    authorization: privateReads?.authorization ?? filesAuthorization,
    ...(options.files?.viewerCandidates === undefined ? {} : { viewerCandidates: options.files.viewerCandidates }),
    ...(options.files?.limits === undefined ? {} : { limits: options.files.limits }),
    ...(options.files?.newId === undefined ? {} : { newId: options.files.newId }),
    ...(options.files?.nowMonoMs === undefined ? {} : { nowMonoMs: options.files.nowMonoMs }),
  })

  /* Worktree feature. */
  const worktreeOptions = options.worktrees ?? {}
  const worktreeInventory = worktreeOptions.inventory ?? createWorktreeInventoryPort(adapters.git)
  const worktreeSidecar = worktreeOptions.sidecar ?? createWorktreeSidecarStore(
    worktreeOptions.sidecarDirectory ?? (dataDirectory === undefined ? undefined : join(dataDirectory, 'worktrees')),
  )
  const worktreeSettings: WorktreeSettingsSource = worktreeOptions.settings ?? {
    enabled: () => worktreeOptions.loaderEnabled !== false && currentSettings.values.worktreeSuggestions === true,
  }
  const worktreeRegistry = worktreeOptions.registry ?? (worktreeOptions.application === undefined
    ? {
        // Without an injected root-management authority bridge the read port
        // still reflects the live Host view; every mutation fails closed.
        async list(origin: OriginRef, _budget: Budget): Promise<Result<readonly WorktreeRegistryMember[]>> {
          const session = options.sessions().find(entry => entry.id === origin.session && entry.epoch === origin.epoch)
          if (session === undefined) return fail('worktree/session-stale', 'the worktree session is no longer live')
          const context: HostRequestContext = {
            run: origin.hostRun,
            session,
            sessionEpoch: origin.epoch,
            primaryRoot: session.header.cwd,
            requestSeq: 0,
            incarnation: origin.epoch,
          }
          const view = await options.rootsView(context)
          if (!view.ok) return view
          return ok(view.value.rows.filter(row => row.state !== 'withheld').map(row => ({
            id: row.id,
            path: row.path,
            access: row.access,
            ...(row.addedAt === '' ? {} : { addedAt: row.addedAt }),
          })))
        },
        addNew: async () => fail('worktree/unavailable', 'no application root-management bridge is attached for worktree root additions'),
        removeTracked: async () => fail('worktree/unavailable', 'no application root-management bridge is attached for worktree root removal'),
      }
    : ((): WorktreeRegistryPort => {
        const application = worktreeOptions.application!
        return createApplicationWorktreeRegistryPort({
          authority: application.authority,
          host: application.host,
          sessionFor: application.sessionFor,
          ...((application.nowMonoMs ?? worktreeOptions.nowMonoMs) === undefined ? {} : { nowMonoMs: (application.nowMonoMs ?? worktreeOptions.nowMonoMs)! }),
          ...(application.newRequestId === undefined ? {} : { newRequestId: application.newRequestId }),
          list: async (origin, _budget) => {
            const session = options.sessions().find(entry => entry.id === origin.session && entry.epoch === origin.epoch)
            if (session === undefined) return fail('worktree/session-stale', 'the worktree session is no longer live')
            const context: HostRequestContext = {
              run: origin.hostRun,
              session,
              sessionEpoch: origin.epoch,
              primaryRoot: session.header.cwd,
              requestSeq: 0,
              incarnation: origin.epoch,
            }
            const view = await options.rootsView(context)
            if (!view.ok) return view
            return ok(view.value.rows.filter(row => row.state !== 'withheld').map(row => ({
              id: row.id,
              path: row.path,
              access: row.access,
              ...(row.addedAt === '' ? {} : { addedAt: row.addedAt }),
            })))
          },
        })
      })())
  const worktrees = createWorktreesFeature({
    gate,
    inventory: worktreeInventory,
    registry: worktreeRegistry,
    ...(worktreeSidecar === undefined ? {} : { sidecar: worktreeSidecar }),
    settings: worktreeSettings,
    ...(worktreeOptions.nowMonoMs === undefined ? {} : { clock: { nowMs: worktreeOptions.nowMonoMs } }),
    ...(worktreeOptions.newId === undefined ? {} : { newId: worktreeOptions.newId }),
    ...(worktreeOptions.waitTimeoutMs === undefined ? {} : { waitTimeoutMs: worktreeOptions.waitTimeoutMs }),
  })

  /* Auto Review feature. */
  const reviewOptions = options.review ?? {}
  const reviewRelease = reviewOptions.release ?? release
  const review = createAutoReviewFeature({
    ...(reviewRelease === undefined ? {} : { release: reviewRelease }),
    settings: reviewSettingsFrom(currentSettings, reviewOptions),
    ...(reviewOptions.loader === undefined ? {} : { loader: reviewOptions.loader }),
    ...(reviewOptions.forkGate === undefined ? {} : { forkGate: reviewOptions.forkGate }),
    ...(reviewOptions.installer === undefined ? {} : { installer: reviewOptions.installer }),
  })

  const unbindOpsGuard = options.host.bindOpsGuard(async (input, budget, body) => {
    if (opsFeature === undefined || !opsFeature.isEnabled()) return await body()
    const origin = input.origin ?? input.scope?.origin
    if (origin === undefined) {
      return fail('invalid-arguments', 'the OPS guarded call requires an admitted origin')
    }
    return await opsFeature.runGuarded({ ...input, origin }, budget, body)
  })

  const disposedFeatures = async (): Promise<void> => {
    disposed = true
    try { unbindOpsGuard() } catch { /* fixed cleanup */ }
    for (const entry of [...pendingBindConfirmations.values()]) entry.finish('cancelled')
    try { await files.dispose() } catch { /* fixed cleanup */ }
    try { await filesBridge.dispose() } catch { /* fixed cleanup */ }
    try { await worktrees.dispose() } catch { /* fixed cleanup */ }
    try { await review.close() } catch { /* fixed cleanup */ }
    if (ownsOpsFeature) {
      try { opsFeature?.close() } catch { /* fixed cleanup */ }
    }
    try { await remoteFeature.dispose() } catch { /* fixed cleanup */ }
    try { await windowsInitiator?.dispose() } catch { /* fixed cleanup */ }
    try { await windowsDeploymentStore?.dispose() } catch { /* fixed cleanup */ }
    try { skills.dispose() } catch { /* fixed cleanup */ }
    try { lsp.dispose() } catch { /* fixed cleanup */ }
    if (ownsContextFeature) {
      try { context.dispose() } catch { /* fixed cleanup */ }
    }
    try { await (remoteStore as RemoteSettingsStore & { dispose?(): Promise<void> }).dispose?.() } catch { /* fixed cleanup */ }
    try { await openSsh.dispose() } catch { /* fixed cleanup */ }
  }

  const dispose = async (): Promise<void> => {
    if (disposedPromise !== undefined) return await disposedPromise
    disposedPromise = disposedFeatures()
    await disposedPromise
  }

  const applySettings = async (
    state: SettingsState,
    explicitKeys: readonly string[] = [],
    explicitValues: Readonly<Record<string, unknown>> = {},
  ): Promise<Result<SettingsState>> => {
    if (disposed) return fail('host-disposed', 'the feature composition is disposed')
    const previousSettings = currentSettings
    const changedKeys = changedSettingsKeys(previousSettings, state)
    if (restricted && [...changedKeys, ...explicitKeys].some(key =>
      key === 'remoteEnvironments' || key === 'remoteMode' || key === 'remoteRiskConfirmed')) {
      return fail('remote-disabled', 'remote settings are installation-owned')
    }
    const liveKeys = new Set(previousSettings.liveKeys ?? [])
    const internalChangedKeys = changedKeys.filter(key => !liveKeys.has(key))
    const externalChangedKeys = changedKeys.filter(key => settingsWriteUnavailable.has(key))
    const externalExplicitKeys = explicitKeys.filter(key => settingsWriteUnavailable.has(key))
    const externalKeys = [...new Set([...externalChangedKeys, ...externalExplicitKeys])]
    if (!restricted && state.values.remoteEnvironments === true && !remoteStoreAvailable) {
      return fail('storage-failed', 'remote environments are enabled but no protected remote metadata store is configured')
    }
    if (!ownsOpsFeature && state.values.opsCompatibility !== currentSettings.values.opsCompatibility) return missingOpsWriter()
    if (externalKeys.length > 0) {
      const writer = options.settingsWrite
      if (writer === undefined) return missingSettingsWriter(externalKeys[0]!)
      const written = await writer({
        before: previousSettings,
        after: state,
        changedKeys: externalChangedKeys,
        explicitKeys: externalExplicitKeys,
        explicitValues,
      })
      if (!written.ok) return written
    }
    // On a live-backed state every requested change was delivered to its
    // authoritative owner, or the patch carried none. The live projection
    // already reflects the result, so no feature-owner sync runs and no
    // detached snapshot is adopted. Composition-owned memory states keep the
    // adopt-and-sync path below, and a caller re-applying the identical
    // settings object still runs it.
    if (state !== previousSettings && liveKeys.size > 0 && internalChangedKeys.length === 0) {
      return ok(previousSettings)
    }
    const previousReview = reviewSettingsFrom(previousSettings, reviewOptions)
    const opsInput = (settings: SettingsState) => ({
      enabled: settings.values.opsCompatibility === true,
      settingsAvailable: opsSettingsAvailable(),
      ...((opsOptions.release ?? release) === undefined ? {} : { release: (opsOptions.release ?? release) as string }),
    })
    const rollback = async (): Promise<void> => {
      currentSettings = previousSettings
      if (ownsOpsFeature) opsFeature!.updateSettings(opsInput(previousSettings))
      try { await review.applySettings(previousReview, reviewRelease) } catch { /* previous failure is surfaced */ }
      if (remoteStoreAvailable) {
        try {
          await remoteStore.update(existing => ok({
            ...existing,
            settings: remoteSettingsFrom(previousSettings, remoteOptions.environment),
          }))
        } catch { /* previous failure is surfaced */ }
        try { await remoteFeature.refresh() } catch { /* previous failure is surfaced */ }
      }
    }
    if (ownsOpsFeature) opsFeature!.updateSettings(opsInput(state))
    const reviewSettings = reviewSettingsFrom(state, reviewOptions)
    const reviewResult = await review.applySettings(reviewSettings, reviewRelease)
    if (!reviewResult.ok) {
      await rollback()
      return fail(reviewResult.error.code, reviewResult.error.message)
    }
    if (remoteStoreAvailable) {
      let updated
      try {
        updated = await remoteStore.update(existing => ok({
          ...existing,
          settings: remoteSettingsFrom(state, remoteOptions.environment),
        }))
      } catch {
        await rollback()
        return fail('storage-failed', 'the remote metadata update failed')
      }
      if (!updated.ok) {
        await rollback()
        return fail(updated.error.code, updated.error.message)
      }
      currentSettings = state
      const refreshed = await remoteFeature.refresh()
      if (!refreshed.ok) {
        await rollback()
        return fail(refreshed.error.code, refreshed.error.message)
      }
    } else {
      currentSettings = state
    }
    worktrees.syncSettings()
    skills.invalidate()
    return ok(state)
  }

  /* ---------------------------------------------------------------------- */
  /* Strict Host feature request router                                     */
  /* ---------------------------------------------------------------------- */

  const originOf = (context: HostRequestContext): Result<OriginRef> => {
    if (context.session.epoch !== context.sessionEpoch) {
      return fail('session-stale', 'the Host request session epoch does not match the bound context')
    }
    if (context.run !== options.host.binding.hostRun) {
      return fail('session-stale', 'the Host request belongs to another HostRun')
    }
    return ok({
      session: context.session.id,
      epoch: context.sessionEpoch,
      hostRun: context.run,
    })
  }

  const routeContext = (context: HostRequestContext): Result<RouteContext> => {
    const origin = originOf(context)
    if (!origin.ok) return origin
    const live = options.sessions().find(session => session.id === context.session.id && session.epoch === context.sessionEpoch && session.live !== false)
    if (live === undefined) return fail('session-stale', 'the Host request does not resolve to a live Session')
    return ok({ origin: origin.value, session: live, context, budget: { signal: new AbortController().signal, deadlineMonoMs: performance.now() } })
  }

  const routeFiles = async (endpoint: string, rawBody: unknown, route: RouteContext, budget: Budget): Promise<Result<unknown>> => {
    const localRootKeys = ['root', 'rootRef', 'paneId', 'tabId', 'components', 'relativePath', 'path', 'absolutePath', 'rowKind'] as const
    const remoteBaseKeys = ['environmentId', 'rootId', 'relativePath', 'components', 'path', 'authorization'] as const
    const baseLocal = () => ({ origin: route.origin, sessionId: route.session.id, budget })
    const baseRemote = (body: Record<string, unknown>) => ({
      ...body,
      origin: route.origin,
      sessionId: route.session.id,
      budget,
    })
    switch (endpoint) {
      case 'files.list': {
        const body = clientBody(rawBody, localRootKeys)
        if (!body.ok) return body
        return await files.list({ ...body.value, ...baseLocal() }, budget)
      }
      case 'files.stat': {
        const body = clientBody(rawBody, localRootKeys)
        if (!body.ok) return body
        return await files.stat({ ...body.value, ...baseLocal() }, budget)
      }
      case 'files.read': {
        const body = clientBody(rawBody, [...localRootKeys, 'maxBytes'])
        if (!body.ok) return body
        return await files.read({ ...body.value, ...baseLocal() }, budget)
      }
      case 'files.readBytes': {
        const body = clientBody(rawBody, [...localRootKeys, 'offset', 'limit', 'length', 'maxBytes', 'baseFile'])
        if (!body.ok) return body
        return await files.readBytes({ ...body.value, ...baseLocal() }, budget)
      }
      case 'files.readAll': {
        const body = clientBody(rawBody, localRootKeys)
        if (!body.ok) return body
        return await files.readAll({ ...body.value, ...baseLocal() }, budget)
      }
      case 'files.readRelated': {
        const body = clientBody(rawBody, [...localRootKeys, 'base', 'basePath', 'baseComponents', 'relatedPath'])
        if (!body.ok) return body
        return await files.readRelated({ ...body.value, ...baseLocal() }, budget)
      }
      case 'files.search': {
        const body = clientBody(rawBody, [...localRootKeys, 'query', 'excludedPaths', 'includeHidden', 'respectGitignore'])
        if (!body.ok) return body
        return await files.search({ ...body.value, ...baseLocal() } as never, budget)
      }
      case 'files.openTarget': {
        const body = clientBody(rawBody, localRootKeys)
        if (!body.ok) return body
        return await files.openTarget({ ...body.value, ...baseLocal() }, budget)
      }
      case 'files.selectRoot': {
        const body = clientBody(rawBody, ['root', 'rootRef', 'paneId', 'tabId'])
        if (!body.ok) return body
        return await files.selectRoot({ ...body.value, ...baseLocal() }, budget)
      }
      case 'files.expand':
      case 'files.collapse': {
        const body = clientBody(rawBody, ['root', 'rootRef', 'paneId', 'tabId', 'components', 'relativePath', 'path'])
        if (!body.ok) return body
        return endpoint === 'files.expand'
          ? await files.expand({ ...body.value, ...baseLocal() }, budget)
          : await files.collapse({ ...body.value, ...baseLocal() }, budget)
      }
      case 'files.treeState': {
        const body = clientBody(rawBody, ['paneId', 'tabId'])
        if (!body.ok) return body
        return files.treeState({ ...body.value, origin: route.origin, sessionId: route.session.id, budget })
      }
      case 'files.remote.list': {
        const body = clientBody(rawBody, remoteBaseKeys)
        if (!body.ok) return body
        return await files.remoteList(baseRemote(body.value) as never, budget)
      }
      case 'files.remote.search': {
        const body = clientBody(rawBody, [...remoteBaseKeys, 'query', 'excludedPaths', 'includeHidden', 'respectGitignore'])
        if (!body.ok) return body
        return await files.remoteSearch(baseRemote(body.value) as never, budget)
      }
      case 'files.remote.download': {
        const body = clientBody(rawBody, remoteBaseKeys)
        if (!body.ok) return body
        return await files.remoteDownload(baseRemote(body.value) as never, budget)
      }
      case 'files.remote.downloadCancel': {
        const body = clientBody(rawBody, [...remoteBaseKeys, 'transferId'])
        if (!body.ok) return body
        return await files.remoteDownloadCancel(baseRemote(body.value) as never, budget)
      }
      case 'files.remote.openPreview': {
        const body = clientBody(rawBody, [...remoteBaseKeys, 'rowKind'])
        if (!body.ok) return body
        return await files.openPreview(baseRemote(body.value) as never, budget)
      }
      case 'files.remote.readPreview': {
        const body = clientBody(rawBody, ['resource'])
        if (!body.ok) return body
        if (typeof body.value.resource !== 'string') return fail('invalid-arguments', 'resource must be a string')
        return await files.readPreview(body.value.resource, { origin: route.origin, sessionId: route.session.id, budget })
      }
      case 'files.remote.disposePreview': {
        const body = clientBody(rawBody, ['resource'])
        if (!body.ok) return body
        if (typeof body.value.resource !== 'string' || body.value.resource.length === 0) {
          return fail('invalid-arguments', 'resource must be a non-empty string')
        }
        return await files.disposePreview(body.value.resource, { origin: route.origin, sessionId: route.session.id, budget })
      }
      case 'files.remote.previewDestination': {
        const body = clientBody(rawBody, ['resource', 'destination'])
        if (!body.ok) return body
        if (typeof body.value.resource !== 'string' || (body.value.destination !== 'sidebar' && body.value.destination !== 'float')) {
          return fail('invalid-arguments', 'resource and destination are invalid')
        }
        return await files.previewDestination(body.value.resource, body.value.destination, { origin: route.origin, sessionId: route.session.id, budget })
      }
      case 'files.remote.previewDestinations': {
        const body = clientBody(rawBody, ['resource'])
        if (!body.ok) return body
        if (typeof body.value.resource !== 'string') return fail('invalid-arguments', 'resource must be a string')
        return await files.previewDestinations(body.value.resource, { origin: route.origin, sessionId: route.session.id, budget })
      }
      case 'files.remote.copyRemotePath': {
        const body = clientBody(rawBody, [...remoteBaseKeys, 'rowKind', 'kind', 'value'])
        if (!body.ok) return body
        return await files.copyRemotePath({ ...body.value, sessionId: route.session.id, origin: route.origin } as never)
      }
      case 'files.remote.rowMenuTarget': {
        const body = clientBody(rawBody, [...remoteBaseKeys, 'rowKind'])
        if (!body.ok) return body
        return files.rowMenuTarget({ ...body.value, sessionId: route.session.id } as never)
      }
      case 'files.remote.waitForAuthorizationChange': {
        const body = clientBody(rawBody, ['environmentId', 'rootId', 'authorization'])
        if (!body.ok) return body
        return await files.waitForAuthorizationChange({ ...body.value, sessionId: route.session.id, origin: route.origin, budget } as never)
      }
      default:
        return fail('invalid-request', `unknown files endpoint "${endpoint}"`)
    }
  }

  const routeContextFeature = async (endpoint: string, rawBody: unknown, route: RouteContext, budget: Budget): Promise<Result<unknown>> => {
    // A public request cannot attest tool activity, read cached bindings or
    // claim an installed Agent's delivery ledger using a copied Session ID.
    if (installedContext && ['context.recordToolCall', 'context.recordToolResult', 'lsp.bindings'].includes(endpoint)) {
      return fail('admission-required', 'installed context requires the original supervised Session')
    }
    const base = { origin: route.origin, sessionId: route.session.id, budget }
    switch (endpoint) {
      case 'context.topology': {
        const body = clientBody(rawBody, [])
        if (!body.ok) return body
        return await context.systemPromptContext(base)
      }
      case 'context.prepare': {
        const body = clientBody(rawBody, [])
        if (!body.ok) return body
        return await context.prepareStep(base)
      }
      case 'context.reviewSnapshot': {
        const body = clientBody(rawBody, ['targetPaths', 'paths', 'target', 'activePaths', 'activeChain', 'effectiveCwd', 'strict'])
        if (!body.ok) return body
        return await context.reviewSnapshot({ ...body.value, ...base })
      }
      case 'context.recordToolCall': {
        const body = clientBody(rawBody, ['callId', 'tool', 'args', 'arguments', 'path', 'filePath', 'cwd'])
        if (!body.ok) return body
        if (typeof body.value.callId !== 'string' || typeof body.value.tool !== 'string') return fail('invalid-arguments', 'callId and tool are required')
        return ok(context.recordToolCall({ ...body.value, ...base } as never))
      }
      case 'context.recordToolResult': {
        const body = clientBody(rawBody, ['callId', 'success', 'isError', 'failed', 'error', 'tool', 'args', 'arguments', 'path', 'filePath', 'cwd'])
        if (!body.ok) return body
        if (typeof body.value.callId !== 'string') return fail('invalid-arguments', 'callId is required')
        return ok(context.recordToolResult({ ...body.value, ...base } as never))
      }
      case 'skills.catalog': {
        const body = clientBody(rawBody, [])
        if (!body.ok) return body
        return await skills.listCatalog(base)
      }
      case 'skills.invoke': {
        const body = clientBody(rawBody, ['name'])
        if (!body.ok) return body
        if (typeof body.value.name !== 'string') return fail('invalid-arguments', 'name is required')
        return await skills.getInvocation({ ...body.value, ...base } as never)
      }
      case 'lsp.route': {
        const body = clientBody(rawBody)
        if (!body.ok) return body
        return await lsp.route({ ...body.value, ...base } as never)
      }
      case 'lsp.query': {
        const body = clientBody(rawBody)
        if (!body.ok) return body
        return await lsp.query({ ...body.value, ...base } as never)
      }
      case 'lsp.bindings': {
        const body = clientBody(rawBody, ['sessionId'])
        if (!body.ok) return body
        return ok(lsp.bindings({ sessionId: route.session.id, origin: route.origin }))
      }
      default:
        return fail('invalid-request', `unknown context endpoint "${endpoint}"`)
    }
  }

  const routeWorktrees = async (endpoint: string, rawBody: unknown, route: RouteContext, budget: Budget): Promise<Result<unknown>> => {
    const body = bodyRecord(rawBody)
    if (!body.ok) return body
    if (body.value.sessionId !== undefined && body.value.sessionId !== route.session.id) {
      return fail('worktree/session-stale', 'the worktree session does not match the Host request')
    }
    if (RESERVED_BODY_KEYS.has('origin') && Object.prototype.hasOwnProperty.call(body.value, 'origin')) {
      return fail('invalid-arguments', 'origin is Host-bound')
    }
    for (const key of Object.keys(body.value)) {
      if (key === 'sessionId') continue
      if (['origin', 'session', 'sessionEpoch', 'hostRun', 'budget', 'signal'].includes(key)) {
        return fail('invalid-arguments', `"${key}" is Host-bound`)
      }
    }
    const parsed = parseWorktreeRequest(endpoint, { ...body.value, sessionId: route.session.id })
    if (!parsed.ok) return parsed
    const contextBase = { origin: route.origin, sessionId: route.session.id as never, sessionEpoch: route.session.epoch, budget }
    switch (parsed.value.endpoint) {
      case 'worktreeList':
        return await worktrees.list(contextBase)
      case 'worktreePrompt':
        return await worktrees.prompt({ ...contextBase, ...(parsed.value.fresh === undefined ? {} : { fresh: parsed.value.fresh }) })
      case 'worktreePromptWait':
        return await worktrees.waitForPrompt({
          ...contextBase,
          ...(parsed.value.seenViewRevision === undefined ? {} : { seenViewRevision: parsed.value.seenViewRevision }),
        })
      case 'worktreePromptResolve':
        return await worktrees.resolve({ ...parsed.value, ...contextBase })
      case 'worktreeCleanup':
        return await worktrees.cleanup({ ...parsed.value, ...contextBase })
      default:
        return fail('worktree/bad-request', 'unknown worktree endpoint')
    }
  }

  const routeReview = async (endpoint: string, rawBody: unknown, route: RouteContext, budget: Budget): Promise<Result<unknown>> => {
    switch (endpoint) {
      case 'review.status':
        return ok(review.resolveIntegration())
      case 'review.close':
        return ok(await review.close())
      case 'review.context': {
        const body = clientBody(rawBody, ['activeChain', 'pendingTargets', 'targetPaths', 'paths', 'maxBytes', 'target'])
        if (!body.ok) return body
        let clientMaxBytes: number | undefined
        if (body.value.maxBytes !== undefined) {
          if (typeof body.value.maxBytes !== 'number' || !Number.isInteger(body.value.maxBytes)
            || body.value.maxBytes < 0 || body.value.maxBytes > 65_536) {
            return fail('invalid-arguments', 'maxBytes must be an integer between 0 and 65536')
          }
          clientMaxBytes = body.value.maxBytes
        }
        const admissionRequest = {
          origin: route.origin,
          operation: 'review.context.build',
          kind: 'read',
        } as const
        const generation = opsFeature!.status().generation
        const built = await gate.run(admissionRequest, budget, async (admitted) => {
          const scope = admitted.scope
          const scopeKey = JSON.stringify({
            origin: scope.origin,
            mode: scope.mode,
            sessionMode: scope.sessionMode,
            effectiveCwd: scope.effectiveCwd,
            incarnation: scope.incarnation,
            revision: scope.revision,
            authority: scope.authority,
            writableRoots: scope.writableRoots,
            deniedRoots: scope.deniedRoots,
            protectedHome: scope.protectedHome,
            toolAccess: scope.toolAccess,
            toolAccessInvalid: scope.toolAccessInvalid,
            activeTool: scope.activeTool,
            roots: scope.roots.map(root => [root.id, root.path, root.access, root.effective, root.incarnation]),
          })
          const activeChain = Array.isArray(body.value.activeChain) ? body.value.activeChain.filter((entry): entry is string => typeof entry === 'string') : []
          const pendingTargets = Array.isArray(body.value.pendingTargets)
            ? body.value.pendingTargets.filter((entry): entry is string => typeof entry === 'string')
            : Array.isArray(body.value.targetPaths)
              ? body.value.targetPaths.filter((entry): entry is string => typeof entry === 'string')
              : []
          const effectiveCwd = scope.effectiveCwd
          const registry = {
            async refresh(_originKey: string, _registryBudget: Budget) {
              return ok({ refreshed: true as const })
            },
            async view(_originKey: string, _registryBudget: Budget) {
              return ok(scope)
            },
          }
          const instructionSource = {
            async snapshot(query: { origin: OriginRef; sessionOrigin: string; effectiveCwd: string; activeChain: readonly string[]; pendingTargets: readonly string[]; budget: Budget }) {
              const snapshot = await context.reviewSnapshot({
                origin: query.origin,
                sessionId: route.session.id,
                targetPaths: query.pendingTargets,
                activeChain: query.activeChain,
                effectiveCwd: query.effectiveCwd,
                budget: query.budget,
              })
              if (!snapshot.ok) return snapshot
              const sources: ReviewInstructionSource[] = snapshot.value.instructions.map(instruction => ({
                path: instruction.path,
                text: instruction.text,
                digest: instruction.digest,
                root: instruction.root,
                relativeDirectory: instruction.relativeDirectory,
                ...(instruction.source === 'top-level' ? { chain: 'top-level' as const }
                  : activeChain.includes(instruction.path) ? { chain: 'active-chain' as const }
                    : pendingTargets.includes(instruction.path) ? { chain: 'pending-target' as const } : {}),
              }))
              return ok(sources)
            },
          }
          const opsStatus = opsFeature!.status()
          const input: ReviewContextBuildInput = {
            origin: route.origin,
            sessionId: route.session.id,
            sessionEpoch: route.session.epoch,
            agent: route.session as unknown as object,
            session: { header: { cwd: route.session.header.cwd } },
            effectiveCwd,
            mode: scope.mode,
            sessionMode: scope.sessionMode,
            policy: { mode: scope.sessionMode },
            environmentKind: 'local',
            opsToken: `ops:${opsStatus.enabled ? opsStatus.tokenId ?? opsStatus.generation : 'disabled'}`,
            readOpsToken: () => {
              const current = opsFeature!.status()
              return `ops:${current.enabled ? current.tokenId ?? current.generation : 'disabled'}`
            },
            readOpsEpoch: () => `gen:${opsFeature!.status().generation}`,
            registry,
            budget,
            nowMonoMs: () => performance.now(),
            gate: {
              run: gate.run,
              probe: async () => ok(scope),
            } as never,
            instructionSource,
            activeChain,
            pendingTargets,
            ...(clientMaxBytes === undefined ? {} : { maxBytes: clientMaxBytes }),
          }
          const snapshot = await review.buildContext(input)
          if (!snapshot.ok) return snapshot
          return ok({
            snapshot: snapshot.value,
            scopeKey,
          })
        })
        if (!built.ok) return built
        const delivered = await gate.run(admissionRequest, budget, async (context) => {
          const scope = context.scope
          const currentKey = JSON.stringify({
            origin: scope.origin,
            mode: scope.mode,
            sessionMode: scope.sessionMode,
            effectiveCwd: scope.effectiveCwd,
            incarnation: scope.incarnation,
            revision: scope.revision,
            authority: scope.authority,
            writableRoots: scope.writableRoots,
            deniedRoots: scope.deniedRoots,
            protectedHome: scope.protectedHome,
            toolAccess: scope.toolAccess,
            toolAccessInvalid: scope.toolAccessInvalid,
            activeTool: scope.activeTool,
            roots: scope.roots.map(root => [root.id, root.path, root.access, root.effective, root.incarnation]),
          })
          if (opsFeature!.status().generation !== generation) {
            return fail('review-context/ops-generation-changed', 'OPS compatibility changed before review delivery')
          }
          if (currentKey !== built.value.scopeKey) {
            return fail('session-stale', 'the review scope changed before delivery')
          }
          return ok(built.value.snapshot)
        })
        return delivered
      }
      default:
        return fail('invalid-request', `unknown review endpoint "${endpoint}"`)
    }
  }

  const routeOps = async (endpoint: string, rawBody: unknown, _route: RouteContext): Promise<Result<unknown>> => {
    switch (endpoint) {
      case 'ops.status': {
        const body = clientBody(rawBody, [])
        if (!body.ok) return body
        return ok(opsFeature!.status())
      }
      case 'ops.risk': {
        const body = clientBody(rawBody, [])
        if (!body.ok) return body
        return ok(opsFeature!.describeRisk())
      }
      case 'ops.guard': {
        const body = clientBody(rawBody, ['trustedDispatch', 'operation', 'tool', 'kind', 'argsHash', 'origin', 'callId', 'explicitDenyBoundary', 'explicitCapBoundary', 'protectionReady', 'capabilityProven', 'background', 'maintenance'])
        if (!body.ok) return body
        // A Host feature route is not the trusted tools/execute dispatcher;
        // client-supplied trustedDispatch is always ignored here.
        return ok(opsFeature!.guardBeforeBody({ ...body.value, trustedDispatch: false } as never))
      }
      default:
        return fail('invalid-request', `unknown ops endpoint "${endpoint}"`)
    }
  }

  const routeRemote = async (endpoint: string, rawBody: unknown, route: RouteContext, budget: Budget): Promise<Result<unknown>> => {
    const origin = route.origin
    switch (endpoint) {
      case 'remote.status': {
        const body = clientBody(rawBody, [])
        if (!body.ok) return body
        return ok({
          decision: remoteFeature.mountDecision(),
          tools: remoteFeature.registeredTools(),
          generation: remoteFeature.generation,
        })
      }
      case 'remote.refresh': {
        const body = clientBody(rawBody, [])
        if (!body.ok) return body
        return await remoteFeature.refresh()
      }
      case 'remote.list': {
        const body = clientBody(rawBody, [])
        if (!body.ok) return body
        return await remoteFeature.listGrants({ origin })
      }
      case 'remote.bind': {
        const body = clientBody(rawBody, ['environmentId', 'rootId', 'path', 'actions', 'optIns', 'bindingId'])
        if (!body.ok) return body
        return await remoteFeature.bindRoot({ ...body.value, origin, budget } as never)
      }
      case 'remote.revoke': {
        const body = clientBody(rawBody, ['environmentId', 'rootId'])
        if (!body.ok) return body
        return await remoteFeature.revokeBinding({ ...body.value, origin } as never)
      }
      case 'remote.wait': {
        const body = clientBody(rawBody, ['environmentId', 'rootId', 'leaseMs'])
        if (!body.ok) return body
        return await remoteFeature.waitForAuthorizationChange({ ...body.value, origin, budget } as never)
      }
      case 'remote.manage': {
        const body = clientBody(rawBody, ['op', 'request'])
        if (!body.ok) return body
        // Settings-channel management is a trusted non-session surface; a
        // live panel session must never be able to synthesize its markers.
        return fail('unprotected-channel', 'remote management is only available through the protected Settings channel')
      }
      case 'remote.invokeTool': {
        const body = clientBody(rawBody, ['tool', 'input'])
        if (!body.ok) return body
        if (typeof body.value.tool !== 'string') return fail('invalid-arguments', 'tool is required')
        const definition = registeredRemoteTools.get(body.value.tool)
        if (definition === undefined) return fail('tool-not-found', 'the remote tool is not mounted')
        return await definition.execute(body.value.input, { origin, budget })
      }
      case 'remote.copy': {
        const body = clientBody(rawBody, ['from', 'to'])
        if (!body.ok) return body
        return await remoteFeature.remoteCopy({ ...body.value, origin, budget } as never)
      }
      case 'remote.bash': {
        const body = clientBody(rawBody, ['environmentId', 'rootId', 'command', 'argv', 'cwdRelative', 'timeoutMs', 'maxOutputBytes'])
        if (!body.ok) return body
        return await remoteFeature.remoteBash({ ...body.value, origin, budget } as never)
      }
      case 'remote.windows.status': {
        const body = clientBody(rawBody, [])
        if (!body.ok) return body
        if (windowsInitiator === undefined) return fail('windows-initiator-unavailable', 'the Windows initiator manager is unavailable')
        return await gate.run({ origin, operation: 'remote.windows.status', kind: 'read' }, budget, async () =>
          await windowsInitiator!.status({ origin }))
      }
      case 'remote.windows.prepare':
      case 'remote.windows.confirm': {
        return fail('unprotected-channel', 'Windows initiator switches are only available through the protected Settings channel')
      }
      case 'remote.windows.resolve': {
        const body = clientBody(rawBody, ['selection'])
        if (!body.ok) return body
        if (windowsInitiator === undefined) return fail('windows-initiator-unavailable', 'the Windows initiator manager is unavailable')
        return await gate.run({ origin, operation: 'remote.windows.resolve', kind: 'read' }, budget, async () =>
          await windowsInitiator!.resolveSelection(body.value.selection, { origin }))
      }
      case 'remote.windows.cancel': {
        return fail('unprotected-channel', 'Windows initiator switches are only available through the protected Settings channel')
      }
      default:
        return fail('invalid-request', `unknown remote endpoint "${endpoint}"`)
    }
  }

  const dispatchFeature = async (
    feature: FeatureName,
    endpoint: string,
    rawBody: unknown,
    route: RouteContext,
    budget: Budget,
  ): Promise<Result<unknown>> => {
    switch (feature) {
      case 'files': return await routeFiles(endpoint, rawBody, route, budget)
      case 'context': return await routeContextFeature(endpoint, rawBody, route, budget)
      case 'worktrees': return await routeWorktrees(endpoint, rawBody, route, budget)
      case 'review': return await routeReview(endpoint, rawBody, route, budget)
      case 'ops': return await routeOps(endpoint, rawBody, route)
      case 'remote': return await routeRemote(endpoint, rawBody, route, budget)
      default: return fail('invalid-request', 'unknown feature name')
    }
  }

  const featureRequest = async (input: HostFeatureRequest): Promise<Result<unknown>> => {
    if (disposed) return fail('host-disposed', 'the feature composition is disposed')
    if (restricted && (input.feature === 'remote' || (typeof input.endpoint === 'string' && input.endpoint.startsWith('files.remote.')))) {
      return fail('remote-disabled', 'remote Files require supervised dispatch')
    }
    if (!FEATURE_NAMES.includes(input.feature)) return fail('invalid-request', 'unknown feature name')
    const route = routeContext(input.context)
    if (!route.ok) return route
    if (input.interaction !== undefined) {
      // No feature route accepts an opaque host interaction that is not
      // consumed by the feature's own confirmation path.
      return fail('invalid-arguments', 'this feature endpoint does not accept a host interaction')
    }
    const made = makeBudget(options.featureRequestTimeoutMs ?? 30_000)
    try {
      return await dispatchFeature(input.feature, input.endpoint, input.body, route.value, made.budget)
    } finally {
      made.dispose()
    }
  }

  const protectedRoute = (context: HostRequestContext | undefined, budget: Budget): Result<RouteContext> => {
    if (context === undefined) {
      return fail('invalid-session', 'this protected settings operation requires a live sessionId')
    }
    const route = routeContext(context)
    return route.ok ? ok({ ...route.value, budget }) : route
  }

  const protectedRequest = async (input: HostProtectedSettingsInput): Promise<Result<unknown>> => {
    if (disposed) return fail('host-disposed', 'the feature composition is disposed')
    if (!plainRecord(input) || typeof input.op !== 'string') {
      return fail('invalid-arguments', 'protected settings request is invalid')
    }
    if (input.op === 'settings.apply') {
      const applied = applySettingsPatch(currentSettings, input.body)
      if (!applied.ok) return applied
      // A shared Settings service can differ from the desired-state view.
      // Even an explicit same-value patch must reach its actual owner.
      const explicitKeys = plainRecord(input.body) && plainRecord(input.body.values) ? Object.keys(input.body.values) : []
      if (!ownsOpsFeature && explicitKeys.includes('opsCompatibility')) return missingOpsWriter()
      const explicitValues = plainRecord(input.body) && plainRecord(input.body.values) ? input.body.values : {}
      const saved = await applySettings(applied.value.state, explicitKeys, explicitValues)
      if (!saved.ok) return saved
      return ok({ requiresRestart: applied.value.requiresRestart, view: createSettingsView(saved.value) })
    }
    if (restricted && input.op.startsWith('remote.')) return fail('remote-disabled', 'remote management unavailable')
    if (input.op === 'remote.manage') {
      if (!plainRecord(input.body) || !hasOnlyBodyKeys(input.body, ['op', 'request'])) {
        return fail('invalid-arguments', 'remote.manage requires only op and request')
      }
      if (typeof input.body.op !== 'string' || input.body.op.length === 0 || input.body.op.length > 64) {
        return fail('invalid-arguments', 'remote.manage requires an operation name')
      }
      if (!plainRecord(input.body.request)) {
        return fail('invalid-arguments', 'remote.manage requires a request object')
      }
      const request: Record<string, unknown> = {
        ...input.body.request,
        channel: '/multi-root-workspace-ssh-settings',
        protected: true,
      }
      return await remoteFeature.manage(input.body.op, request)
    }
    const made = makeBudget(options.featureRequestTimeoutMs ?? 30_000)
    try {
      switch (input.op) {
        case 'remote.bind.confirm': {
          if (!plainRecord(input.body) || !hasOnlyBodyKeys(input.body, ['planId', 'planDigest', 'confirmed'])) {
            return fail('invalid-arguments', 'remote.bind.confirm accepts planId, optional planDigest and confirmed')
          }
          if (typeof input.body.planId !== 'string' || input.body.planId.length === 0) {
            return fail('invalid-arguments', 'remote.bind.confirm requires a planId')
          }
          if (input.body.planDigest !== undefined && typeof input.body.planDigest !== 'string') {
            return fail('invalid-arguments', 'planDigest must be a string')
          }
          if (input.body.confirmed !== undefined && input.body.confirmed !== true) {
            return fail('confirmation-required', 'remote binding requires an explicit confirmation')
          }
          if (input.interaction === undefined) {
            return fail('confirmation-required', 'a trusted user interaction is required to confirm the remote binding')
          }
          const route = protectedRoute(input.context, made.budget)
          if (!route.ok) return route
          const planId = input.body.planId as Id
          const entry = pendingBindConfirmations.get(planId)
          if (entry === undefined || entry.owner !== confirmationOwner.getStore() || !entry.owner.available()) {
            return fail('admission-changed', 'there is no pending remote binding confirmation for this plan')
          }
          if (entry.expiresAtMonoMs <= nowFeatureMono()) {
            entry.finish('expired')
            return fail('admission-changed', 'the remote binding confirmation expired')
          }
          if (entry.origin.session !== route.value.origin.session
            || entry.origin.epoch !== route.value.origin.epoch
            || entry.origin.hostRun !== route.value.origin.hostRun) {
            entry.finish('rejected')
            return fail('admission-changed', 'the remote binding confirmation belongs to another session')
          }
          if (input.context === undefined) return fail('invalid-session', 'this protected settings operation requires a live sessionId')
          const current = protectedRoute(input.context, made.budget)
          if (!current.ok) return current
          if (input.context.session.id !== entry.origin.session
            || input.context.session.epoch !== entry.origin.epoch
            || input.context.run !== entry.origin.hostRun) {
            entry.finish('rejected')
            return fail('admission-changed', 'the remote binding confirmation belongs to another session')
          }
          if (input.body.planDigest !== undefined && input.body.planDigest !== entry.planDigest) {
            return fail('admission-changed', 'the remote binding plan changed before confirmation')
          }
          if (!originStillLive(entry.origin)) {
            entry.finish('rejected')
            return fail('admission-changed', 'the remote binding origin session is no longer live')
          }
          entry.finish('confirmed')
          return ok({ planId, outcome: 'confirmed' })
        }
        case 'remote.bind.cancel': {
          if (!plainRecord(input.body) || !hasOnlyBodyKeys(input.body, ['planId'])
            || typeof input.body.planId !== 'string' || input.body.planId.length === 0) {
            return fail('invalid-arguments', 'remote.bind.cancel requires a planId')
          }
          const route = protectedRoute(input.context, made.budget)
          if (!route.ok) return route
          const planId = input.body.planId as Id
          const entry = pendingBindConfirmations.get(planId)
          if (entry === undefined || entry.owner !== confirmationOwner.getStore() || !entry.owner.available()) {
            return fail('admission-changed', 'there is no pending remote binding confirmation for this plan')
          }
          if (entry.origin.session !== route.value.origin.session
            || entry.origin.epoch !== route.value.origin.epoch
            || entry.origin.hostRun !== route.value.origin.hostRun) {
            entry.finish('rejected')
            return fail('admission-changed', 'the remote binding confirmation belongs to another session')
          }
          entry.finish('rejected')
          return ok({ planId, outcome: 'cancelled' })
        }
        case 'remote.windows.status': {
          const route = protectedRoute(input.context, made.budget)
          if (!route.ok) return route
          return await gate.run({ origin: route.value.origin, operation: 'remote.windows.status', kind: 'read' }, route.value.budget, async () =>
            await windowsInitiator.status({ origin: route.value.origin }))
        }
        case 'remote.windows.resolve': {
          const body = input.body
          if (!plainRecord(body) || !hasOnlyBodyKeys(body, ['selection'])) {
            return fail('invalid-arguments', 'remote.windows.resolve accepts only selection')
          }
          const route = protectedRoute(input.context, made.budget)
          if (!route.ok) return route
          return await gate.run({ origin: route.value.origin, operation: 'remote.windows.resolve', kind: 'read' }, route.value.budget, async () =>
            await windowsInitiator.resolveSelection(body.selection, { origin: route.value.origin }))
        }
        case 'remote.windows.prepare': {
          const body = input.body
          if (!plainRecord(body) || !hasOnlyBodyKeys(body, ['selection', 'request'])) {
            return fail('invalid-arguments', 'remote.windows.prepare accepts only selection and request')
          }
          const route = protectedRoute(input.context, made.budget)
          if (!route.ok) return route
          return await gate.run({ origin: route.value.origin, operation: 'remote.windows.prepare', kind: 'write' }, route.value.budget, async () =>
            await windowsInitiator.prepare(body.selection, body.request, { origin: route.value.origin }))
        }
        case 'remote.windows.confirm': {
          const body = input.body
          if (!plainRecord(body) || !hasOnlyBodyKeys(body, ['selectionId', 'confirmed'])
            || typeof body.selectionId !== 'string' || body.selectionId.length === 0) {
            return fail('invalid-arguments', 'remote.windows.confirm requires a selectionId')
          }
          if (body.confirmed !== undefined && body.confirmed !== true) {
            return fail('confirmation-required', 'the Windows switch requires an explicit confirmation')
          }
          if (input.interaction === undefined) {
            return fail('confirmation-required', 'a trusted user interaction is required to confirm the Windows switch')
          }
          const route = protectedRoute(input.context, made.budget)
          if (!route.ok) return route
          const switched = await gate.run(
            { origin: route.value.origin, operation: 'remote.windows.confirm', kind: 'write' },
            route.value.budget,
            async () => await windowsInitiator.confirmSwitch(body.selectionId as Id, true, { origin: route.value.origin }),
          )
          if (switched.ok) {
            await remoteFeature.invalidateInitiator()
            await remoteFeature.refresh()
          }
          return switched
        }
        case 'remote.windows.cancel': {
          const body = input.body
          if (!plainRecord(body) || !hasOnlyBodyKeys(body, ['selectionId'])
            || typeof body.selectionId !== 'string' || body.selectionId.length === 0) {
            return fail('invalid-arguments', 'remote.windows.cancel requires a selectionId')
          }
          const route = protectedRoute(input.context, made.budget)
          if (!route.ok) return route
          return await gate.run(
            { origin: route.value.origin, operation: 'remote.windows.cancel', kind: 'write' },
            route.value.budget,
            async () => await windowsInitiator.cancelSwitch(body.selectionId as Id, { origin: route.value.origin }),
          )
        }
        default:
          return fail('invalid-arguments', 'the protected settings operation is unknown')
      }
    } finally {
      made.dispose()
    }
  }

  const host = (
    kind: import('@dsh-plugin-multi-root-workspace/hosts/commands').HostKind = options.host.hostKind,
    bridge: import('../bootstrap.ts').ManagedHostBridge = {},
  ): HostContribution => {
    const owner: ConfirmationOwner = { bridge, available: () => contribution.available && !disposed }
    const merged = {
      sessions: options.sessions,
      rootsView: options.rootsView,
      settingsState: () => currentSettings,
      ...bridge,
      featureRequest: (input: HostFeatureRequest) => confirmationOwner.run(owner, featureRequest, input),
      protectedRequest: (input: HostProtectedSettingsInput) => confirmationOwner.run(owner, protectedRequest, input),
    }
    const contribution = options.host.host(kind, merged)
    const disposeContribution = contribution.dispose.bind(contribution)
    contribution.dispose = async () => {
      for (const entry of pendingBindConfirmations.values()) {
        if (entry.owner === owner) entry.finish('cancelled')
      }
      await disposeContribution()
    }
    return contribution
  }

  const composition: FeatureComposition = {
    managedHost: options.host,
    gate,
    files,
    context,
    skills,
    lsp,
    worktrees,
    review,
    ops: opsFeature,
    remote: remoteFeature,
    ...(restricted || windowsInitiator === undefined ? {} : { windowsInitiator }),
    filesRemoteBridge: filesBridge,
    get disposed() { return disposed },
    settings: () => currentSettings,
    applySettings,
    runGuardedOps: async (input, budget, body) => await opsFeature!.runGuarded(input, budget, body),
    protectedRequest,
    featureRequest,
    host,
    dispose,
  }

  if (options.applyInitialSettings !== false) {
    const applied = await applySettings(currentSettings)
    if (!applied.ok) {
      await dispose()
      return fail(applied.error.code, applied.error.message)
    }
  }
  if (privateReads) {
    const bind = privateReads.bind(files)
    const { authorize } = filesAuthorization
    const { list, read } = filesRemoteIo
    const { filesEndpoint, filesAuthorization: authorizer } = remoteFeature
    const verify = authorizer.authorize
    const probe = authorizer.probe
    registerRemoteReads(composition, (current, resolve, observe) => bind(
      () => !disposed && installationCurrent() && current() && composition.files === files && composition.remote === remoteFeature &&
        composition.filesRemoteBridge === filesBridge && options.host.authority === authority &&
        authority?.readRemoteGrants === reader && filesBridge.authorization === filesAuthorization &&
        filesAuthorization.authorize === authorize && filesBridge.io === filesRemoteIo &&
        filesRemoteIo.list === list && filesRemoteIo.read === read &&
        remoteFeature.filesEndpoint === filesEndpoint && remoteFeature.filesAuthorization === authorizer &&
        authorizer.authorize === verify && authorizer.probe === probe,
      origin => {
        const check = resolve(origin)
        return check && (() => originStillLive(origin) && check())
      },
      observe,
    ))
  }
  options.host.ownDispatch(() => { void dispose() })
  return ok(composition)
}
