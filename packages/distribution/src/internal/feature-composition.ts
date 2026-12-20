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

import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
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
  type HostRequestContext,
  type HostSession,
} from '@dsh-plugin-multi-root-workspace/hosts/commands'
import type { SettingsState } from '@dsh-plugin-multi-root-workspace/hosts/settings'
import {
  createContextFeature,
  createLspRouter,
  createSkillsFeature,
  type ContextFeature,
  type LspQueryPort,
  type LspRouter,
  type SkillsFeature,
} from '@dsh-plugin-multi-root-workspace/features/context'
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
import { createOpenSshPort, createWindowsInitiatorPorts, type OpenSshPort, type OpenSshPortOptions } from '@dsh-plugin-multi-root-workspace/adapters/ssh'
import type { FeatureGate } from './feature-gate.ts'
import { createManagedFeatureGate } from './feature-gate.ts'
import {
  createFileRemoteStore,
  createNodeFeatureAdapters,
  createOpenSshHostKeyPort,
  createOpenSshTransportPort,
  createRemoteFilesBridge,
  createFileWindowsInitiatorStore,
  createNodeRemoteLocalIo,
  createUnavailableRemoteStore,
  createWorktreeInventoryPort,
  createWorktreeSidecarStore,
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
  newId?: () => string
  newToken?: () => unknown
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
  confirmBinding?: (origin: OriginRef, plan: Plan, record: RemoteGrantRecord, budget: Budget) => Promise<boolean>
  openHelper?: import('./feature-adapters.ts').OpenSshTransportOptions['openHelper']
  openSsh?: OpenSshPort
  openSshOptions?: OpenSshPortOptions
  resolveConnection?: (environmentId: string) => Promise<RemoteConnectionRecord | undefined> | RemoteConnectionRecord | undefined
  identityFileFor?: (connection: RemoteConnectionRecord) => string | undefined
  nowMonoMs?: () => number
  newId?: () => Id
  windows?: Readonly<{
    manager?: WindowsInitiatorManager
    ports?: WindowsInitiatorPorts
    artifacts?: Pick<import('@dsh-plugin-multi-root-workspace/adapters/ssh').WindowsInitiatorPortsOptions, 'helper' | 'verifyWslDeployment'>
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
  /** Optional adapter override for LspRouter queries. */
  lsp?: Readonly<{ query?: LspQueryPort; hasProvider?: () => boolean | Promise<boolean>; configAvailable?: boolean; hasConfig?: () => boolean | Promise<boolean> }>
  featureRequestTimeoutMs?: number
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

function plainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function bodyRecord(value: unknown): Result<Record<string, unknown>> {
  if (value === undefined) return ok({})
  if (!plainRecord(value)) return fail('invalid-arguments', 'the feature request body must be an object')
  return ok(value)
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

export async function createFeatureComposition(
  options: FeatureCompositionOptions,
): Promise<Result<FeatureComposition>> {
  const adapters = createNodeFeatureAdapters()
  const platform = platformOf(options.platform)
  let currentSettings = options.settings()
  let disposed = false
  let disposedPromise: Promise<void> | undefined
  const release = options.release
  const dataDirectory = options.dataDirectory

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
  opsFeature = createOpsCompatibilityFeature({
    gate,
    ...(opsOptions.release ?? release) === undefined ? {} : { release: (opsOptions.release ?? release) as string },
    settingsAvailable: true,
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
  const context = createContextFeature({
    gate,
    fs: contextFs,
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
    gate,
    fs: contextFs,
    ...(options.context?.nowMonoMs === undefined ? {} : { nowMonoMs: options.context.nowMonoMs }),
    ...(options.context?.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: options.context.defaultTimeoutMs }),
    globalEnabled: () => currentSettings.values.skillsGlobal !== false,
  })
  const lsp = createLspRouter({
    gate,
    fs: contextFs,
    platform,
    ...(options.lsp?.query === undefined ? {} : { query: options.lsp.query }),
    ...(options.lsp?.hasProvider === undefined ? {} : { hasProvider: options.lsp.hasProvider }),
    ...(options.lsp?.configAvailable === undefined ? {} : { configAvailable: options.lsp.configAvailable }),
    ...(options.lsp?.hasConfig === undefined ? {} : { hasConfig: options.lsp.hasConfig }),
    ...(options.context?.nowMonoMs === undefined ? {} : { nowMonoMs: options.context.nowMonoMs }),
  })

  /* Remote feature and its transport/store adapters. */
  const remoteOptions = options.remote ?? {}
  const openSsh = remoteOptions.openSsh ?? createOpenSshPort(remoteOptions.openSshOptions ?? {})
  const remoteStoreAvailable = remoteOptions.store !== undefined || remoteOptions.storeDirectory !== undefined
    || (dataDirectory !== undefined && dataDirectory.length > 0)
  const remoteStore: RemoteSettingsStore = remoteOptions.store
    ?? (remoteOptions.storeDirectory ?? (dataDirectory === undefined ? undefined : join(dataDirectory, 'remote'))) !== undefined
      ? (remoteOptions.store ?? createFileRemoteStore(remoteOptions.storeDirectory ?? join(dataDirectory!, 'remote')))
      : createUnavailableRemoteStore()
  const remoteTransport: RemoteTransportPort = remoteOptions.transport ?? createOpenSshTransportPort({
    ssh: openSsh,
    ...(remoteOptions.openHelper === undefined ? {} : { openHelper: remoteOptions.openHelper }),
    resolveConnection: remoteOptions.resolveConnection ?? (async environmentId => {
      const metadata = await remoteStore.load()
      if (!metadata.ok) return undefined
      return metadata.value.connections.find(connection => connection.environmentId === environmentId)
    }),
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
  const remoteFeature = createRemoteFeature({
    store: remoteStore,
    liveSettings: () => remoteSettingsFrom(currentSettings, remoteOptions.environment),
    grants: {
      async read(origin, budget) {
        const authority = options.host.authority
        if (!authority?.readRemoteGrants) return fail('authority-unavailable', 'remote grants require a live Authority')
        return authority.readRemoteGrants(origin, budget)
      },
      async replace(origin, record, expected, budget) {
        const authority = options.host.authority
        if (!authority?.readRemoteGrants) return fail('authority-unavailable', 'remote grants require a live Authority')
        const selection = await authority.bindSelection({ kind: 'remote-bind', origin, record, expected }, budget)
        if (!selection.ok) return selection
        const plan = await authority.propose({ kind: 'remote-bind', selection: selection.value }, budget)
        if (!plan.ok) return plan
        if (record.state === 'registered') {
          const confirmed = await remoteOptions.confirmBinding?.(structuredClone(origin), structuredClone(plan.value), structuredClone(record), budget)
          if (confirmed !== true) return fail('admission-denied', 'remote binding requires a trusted confirmation')
        }
        const interaction = await authority.bindInteraction(plan.value.id, budget)
        if (!interaction.ok) return interaction
        const token = await authority.approve(plan.value.id, interaction.value, budget)
        if (!token.ok) return token
        const receipt = await authority.submit(plan.value.id, token.value, randomUUID() as Id, budget)
        return receipt.ok ? ok(true) : receipt
      },
    },
    transport: remoteTransport,
    hostKeys: remoteHostKeys,
    gate,
    localIo: remoteLocalIo,
    toolRegistry,
    ...(remoteOptions.manifest === undefined ? {} : { manifest: remoteOptions.manifest }),
    ...(remoteOptions.nowMonoMs === undefined ? {} : { nowMonoMs: remoteOptions.nowMonoMs }),
    ...(remoteOptions.newId === undefined ? {} : { newId: remoteOptions.newId }),
  })

  /* Files feature. */
  const filesBridge = createRemoteFilesBridge(remoteFeature, remoteTransport)
  const filesLocal = options.files?.local ?? adapters.localFiles
  const filesRemoteIo = options.files?.remote ?? filesBridge.io
  const filesAuthorization = options.files?.authorization ?? filesBridge.authorization
  const files = createFilesFeature({
    gate,
    local: filesLocal,
    remote: filesRemoteIo,
    authorization: filesAuthorization,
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
    : await (async (): Promise<WorktreeRegistryPort> => {
        const application = worktreeOptions.application!
        const { createApplicationWorktreeRegistryPort } = await import('./feature-adapters.ts')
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

  /* Windows initiator manager over the real OS ports and protected store. */
  const windowsStoreDirectory = remoteOptions.windows?.directory
    ?? (dataDirectory === undefined ? undefined : join(dataDirectory, 'windows-initiator'))
  const windowsPorts = remoteOptions.windows?.ports ?? createWindowsInitiatorPorts(remoteOptions.windows?.artifacts)
  const windowsInitiator: WindowsInitiatorManager = remoteOptions.windows?.manager
    ?? createWindowsInitiatorManager({
      ...(remoteOptions.windows?.options ?? {}),
      ports: windowsPorts,
      platform: remoteOptions.windows?.options?.platform ?? platform,
      arch: remoteOptions.windows?.options?.arch ?? process.arch,
      ...(windowsStoreDirectory === undefined ? {} : { store: createFileWindowsInitiatorStore(windowsStoreDirectory, options.host.profile) }),
    })

  const disposedFeatures = async (): Promise<void> => {
    disposed = true
    try { await files.dispose() } catch { /* fixed cleanup */ }
    try { await filesBridge.dispose() } catch { /* fixed cleanup */ }
    try { await worktrees.dispose() } catch { /* fixed cleanup */ }
    try { await review.close() } catch { /* fixed cleanup */ }
    try { opsFeature?.close() } catch { /* fixed cleanup */ }
    try { await remoteFeature.dispose() } catch { /* fixed cleanup */ }
    try { await windowsInitiator?.dispose() } catch { /* fixed cleanup */ }
    try { skills.dispose() } catch { /* fixed cleanup */ }
    try { lsp.dispose() } catch { /* fixed cleanup */ }
    try { context.dispose() } catch { /* fixed cleanup */ }
    try { await (remoteStore as RemoteSettingsStore & { dispose?(): Promise<void> }).dispose?.() } catch { /* fixed cleanup */ }
    try { await openSsh.dispose() } catch { /* fixed cleanup */ }
  }

  const dispose = async (): Promise<void> => {
    if (disposedPromise !== undefined) return await disposedPromise
    disposedPromise = disposedFeatures()
    await disposedPromise
  }

  const applySettings = async (state: SettingsState): Promise<Result<SettingsState>> => {
    if (disposed) return fail('host-disposed', 'the feature composition is disposed')
    currentSettings = state
    opsFeature!.updateSettings({
      enabled: state.values.opsCompatibility === true,
      settingsAvailable: true,
      ...((opsOptions.release ?? release) === undefined ? {} : { release: (opsOptions.release ?? release) as string }),
    })
    const reviewSettings = reviewSettingsFrom(state, reviewOptions)
    const reviewResult = await review.applySettings(reviewSettings, reviewRelease)
    if (!reviewResult.ok) {
      return fail(reviewResult.error.code, reviewResult.error.message)
    }
    if (state.values.remoteEnvironments === true && !remoteStoreAvailable) {
      return fail('storage-failed', 'remote environments are enabled but no protected remote metadata store is configured')
    }
    if (remoteStoreAvailable) {
      let updated
      try {
        updated = await remoteStore.update(existing => ok({
          ...existing,
          settings: remoteSettingsFrom(state, remoteOptions.environment),
        }))
      } catch {
        return fail('storage-failed', 'the remote metadata update failed')
      }
      if (!updated.ok) return fail(updated.error.code, updated.error.message)
      const refreshed = await remoteFeature.refresh()
      if (!refreshed.ok) return fail(refreshed.error.code, refreshed.error.message)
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
            readOpsEpoch: () => {
              const current = opsFeature!.status()
              return current.enabled ? `gen:${current.generation}` : undefined
            },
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
      case 'remote.windows.prepare': {
        const body = clientBody(rawBody, ['selection', 'request'])
        if (!body.ok) return body
        if (windowsInitiator === undefined) return fail('windows-initiator-unavailable', 'the Windows initiator manager is unavailable')
        return await gate.run({ origin, operation: 'remote.windows.prepare', kind: 'write' }, budget, async () =>
          await windowsInitiator!.prepare(body.value.selection, body.value.request, { origin }))
      }
      case 'remote.windows.confirm': {
        const body = clientBody(rawBody, ['selectionId', 'confirmed'])
        if (!body.ok) return body
        if (windowsInitiator === undefined) return fail('windows-initiator-unavailable', 'the Windows initiator manager is unavailable')
        const selectionId = body.value.selectionId
        const confirmed = body.value.confirmed
        if (typeof selectionId !== 'string' || typeof confirmed !== 'boolean') {
          return fail('invalid-arguments', 'selectionId and confirmed are required')
        }
        return await gate.run({ origin, operation: 'remote.windows.confirm', kind: 'write' }, budget, async () =>
          await windowsInitiator!.confirmSwitch(selectionId as Id, confirmed, { origin }))
      }
      case 'remote.windows.resolve': {
        const body = clientBody(rawBody, ['selection'])
        if (!body.ok) return body
        if (windowsInitiator === undefined) return fail('windows-initiator-unavailable', 'the Windows initiator manager is unavailable')
        return await gate.run({ origin, operation: 'remote.windows.resolve', kind: 'read' }, budget, async () =>
          await windowsInitiator!.resolveSelection(body.value.selection, { origin }))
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

  const host = (
    kind: import('@dsh-plugin-multi-root-workspace/hosts/commands').HostKind = options.host.hostKind,
    bridge: import('../bootstrap.ts').ManagedHostBridge = {},
  ): HostContribution => {
    const merged = {
      sessions: options.sessions,
      rootsView: options.rootsView,
      settingsState: () => currentSettings,
      ...bridge,
      featureRequest,
    }
    return options.host.host(kind, merged)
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
    ...(windowsInitiator === undefined ? {} : { windowsInitiator }),
    filesRemoteBridge: filesBridge,
    get disposed() { return disposed },
    settings: () => currentSettings,
    applySettings,
    runGuardedOps: async (input, budget, body) => await opsFeature!.runGuarded(input, budget, body),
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
  options.host.ownDispatch(() => { void dispose() })
  return ok(composition)
}
