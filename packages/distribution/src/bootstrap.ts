/**
 * S6-2 Authority composition root.
 *
 * Wires the real SQLite Store, platform kernel lease / protected layout /
 * physical identity, authenticated IPC transport and the Owner/Follower
 * implementations into one `AuthorityControlFacade`. Owner self-use and
 * Followers share the same business entry; only the Owner path opens the
 * Store database. This module is the S6-2 integration surface, not the future
 * production DSH host entry (S6-4).
 *
 * @module @dsh-plugin-multi-root-workspace/distribution/bootstrap
 */

import { randomUUID } from 'node:crypto'
import { verifyInstalledMigration } from '@dsh-plugin-multi-root-workspace/authority/owner'
import { provisionAuthorityStore } from './internal/provision.ts'
import { inspectProfileDirectory, withInstallationResources } from './internal/profile-authority.ts'
export { takeInheritedAuthority } from './internal/boot.ts'
import { liveBoots } from './internal/boot.ts'
import { childExitPort } from './internal/managed-exit.ts'
import { sshHostPlatform, supervisedSshSource } from './internal/managed-ssh.ts'
import { dispatchCallId, fileBoundary } from './internal/managed-call-ids.ts'
import { attachContextReads } from './internal/managed-context.ts'
import { dispatchHandlers, type InstalledDispatch } from './internal/managed-dispatch.ts'
import type { FeatureComposition } from './internal/feature-composition.ts'
import { managedFiles } from './internal/managed-files.ts'
import { managedWorktreeDiscovery, attachReminders, type ReminderConsumer, type TranslateReminderOrigin, type SupervisedWorktreeDiscovery } from './internal/managed-worktrees.ts'
import type { ManagedOpsSource } from './internal/managed-ops.ts'
import { requireFeatureAdmission } from './internal/feature-gate.ts'
import { authorizeLaunch, claimEvidence, mandatory, matchesEvidence, type issueEvidence } from './internal/launch-evidence.ts'
import type {
  AuthorityControlFacade,
  AuthorityStore,
  BoundSelection,
  Budget,
  Hash,
  HostRegistration,
  Id,
  IdentityBinding,
  Invocation,
  Lease,
  Opaque,
  PlanExecution,
  Profile,
  PhysicalIdentity,
  Protection,
  Result,
  RootEdit,
  Task,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, LocalReferenceTable, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Platform, ProtectedBoundary, WorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import { createAuthorityFollower } from '@dsh-plugin-multi-root-workspace/authority/follower'
import { createAuthorityOwner } from '@dsh-plugin-multi-root-workspace/authority/owner'
import { createNativeTransport, type AttachPeer } from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import {
  consumeLeaseContention,
  createPhysicalIdentity,
  createPlatformLeaseProvider,
  PLATFORM_ERROR_CODES,
  verifyProtectedStore,
  protectedStorePaths,
  type ProtectedStorePaths,
} from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { openSqliteIdentityIndex, openSqliteStore } from '@dsh-plugin-multi-root-workspace/adapters/sqlite'
import {
  createRunBinding,
  classifyInstallationVersions,
  type InstallationInput,
  createCapabilityResolver,
  deriveCompositionState,
  gateManagedCall,
  validateProviderPair,
  type CapabilityCatalog,
  type CapabilityResolver,
  type CompositionState,
  type LifecycleInput,
  type ManagedCallInput,
  type RunBinding,
  type StampExpectation,
} from '@dsh-plugin-multi-root-workspace/adapters/dsh'
import {
  createEnforcement,
  createProcessFence,
  installProcessFence,
  type ExecutionEnforcement,
  type HostServiceBag,
  type InstalledProcessFence,
  type ProcessFence,
  type ProcessFenceOptions,
  type ScopeResolver,
} from '@dsh-plugin-multi-root-workspace/execution/runtime'
import {
  createEnhancedProviders,
  validateEnhancedPair,
  type ConfinedArgvLike,
  type EnhancedFileSystemOptions,
  type EnhancedProviders,
  type SandboxPolicy,
} from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import {
  createNativePlanA,
  developmentNativeProfile,
  rc5NativeProfile,
  type NativeCapabilityProfile,
  type NativePlanA,
  type NativePlanAOptions,
} from '@dsh-plugin-multi-root-workspace/execution/native'
import type {
  HostSession,
  HostContribution,
  HostControlPort,
  HostPlanConfirmationOutcome,
  HostPlanConfirmationRequest,
  HostRequestContext,
  HostSettingsView,
  HostKind,
  PanelEndpoint,
} from '@dsh-plugin-multi-root-workspace/hosts/commands'
import type { OpsGuardInput } from '@dsh-plugin-multi-root-workspace/features/ops'
import { createWebHost } from '@dsh-plugin-multi-root-workspace/hosts/web'
import { createDesktopHost, type DesktopHostOptions } from '@dsh-plugin-multi-root-workspace/hosts/desktop'
import { createTuiHost } from '@dsh-plugin-multi-root-workspace/hosts/tui'
import { createCommandsHost, type CommandRequest } from '@dsh-plugin-multi-root-workspace/hosts/commands'
import {
  applySettingsPatch,
  createInitialSettings,
  createSettingsView,
  validateSettingsField,
  type SettingsState,
} from '@dsh-plugin-multi-root-workspace/hosts/settings'
import { createLifecycleStatusView, type LifecycleStatusView, type RevealView, type RootsView } from '@dsh-plugin-multi-root-workspace/application/views'
import type { Fact, Mode } from '@dsh-plugin-multi-root-workspace/domain'
import type { CapabilityId, CapabilityNeed, OriginRef } from '@dsh-plugin-multi-root-workspace/domain'
import {
  evaluateColdRecovery,
  evaluateRetirement,
  type ColdRecoveryInput,
  type RetirementRecord,
  type RetirementRequest,
} from './launcher.ts'

/** Host-local reference tables shared by the management plane and the Authority. */
export type AuthorityReferences = {
  readonly candidates: LocalReferenceTable<string>
  readonly edits: LocalReferenceTable<RootEdit>
  readonly selections: LocalReferenceTable<BoundSelection>
}

/** Create empty Host-local reference tables for one Authority host. */
export function createAuthorityReferences(): AuthorityReferences {
  return {
    candidates: new LocalReferenceTable<string>(),
    edits: new LocalReferenceTable<RootEdit>(),
    selections: new LocalReferenceTable<BoundSelection>(),
  }
}

/** Inputs for starting one Authority host (Owner or Follower). */
export type AuthorityHostOptions = {
  /** Trusted launcher's lexical Profile locator, distinct from its physical anchor. */
  readonly locator: Hash
  /** Only the elected Owner holds the original writer lock. A supervised
   * Follower never acquires it: `peer` is the read-only medium observation —
   * the same pinned installation medium and protected boundaries, without the
   * exclusive lock the Owner proves through `current`. */
  readonly mediumGuard?: {
    digest: Hash
    acquire(): Promise<boolean>
    current(): boolean
    peer?(): boolean
  }
  readonly profileOperation?: Parameters<typeof createAuthorityOwner>[0]['profileOperation']
  readonly migrationSource?: Parameters<typeof createAuthorityOwner>[0]['migrationSource']
  readonly bindClosureLookup?: Parameters<typeof createAuthorityOwner>[0]['bindClosureLookup']
  readonly profile: Profile
  /** Protected root directory that owns the store layout. */
  readonly root: string
  /** Private directory holding the Authority endpoint. */
  readonly endpointDirectory: string
  readonly budget: Budget
  readonly platform?: Platform
  /** Optional physical identity adapter; production uses the platform implementation. */
  readonly physical?: PhysicalIdentity
  readonly references?: AuthorityReferences
  /** Non-strict local test mode; never enable for a support claim in production. */
  readonly allowRestricted?: boolean
  /** Raw installation key bytes; when omitted the protected install key file is used. */
  readonly installKey?: Uint8Array
  readonly artifact?: Hash
  readonly activation?: U64
  readonly install?: Hash
  readonly health?: Hash
  readonly now?: () => number
  readonly newId?: () => Id
  readonly protectedPaths?: readonly ProtectedBoundary[]
  readonly policyCurrent?: () => boolean
  readonly boundariesCurrent?: () => boolean
  readonly primaryDirectory?: (spelling: string) => Result<string>
  readonly maxAdditionalRoots?: number
  readonly planTtlMs?: number
}

const reminderPeers = new WeakMap<AuthorityHost, OwnerInstance | FollowerInstance>()

/** Pair the original channel with one live Host observation. The supervised
 * Host has a fixed peer until disposal. Its getters already check generation
 * and protected paths. Never retain their result between calls. */
export function observeAuthorityChannel(host: AuthorityHost) {
  const peer = reminderPeers.get(host)
  const same = (peer ?? host).captureConnection()
  return (business = false) => {
    const live = business ? host.businessReady && (!!peer || host.connected) : host.connected
    if (!live) return 'unavailable'
    return same() ? 'current' : 'replaced'
  }
}

export function captureLiveAuthority(host: AuthorityHost, business = false): () => boolean {
  const observe = observeAuthorityChannel(host)
  return () => observe(business) === 'current'
}

/** One running Authority host and its unified business entry. */
export type AuthorityHost = {
  readonly role: 'owner' | 'follower'
  readonly profile: Profile
  readonly facade: AuthorityControlFacade
  readonly proposeRestore?: OwnerInstance['proposeRestore'] | undefined
  readonly proposeMigration?: OwnerInstance['proposeMigration'] | undefined
  readonly proposeWorktree?: OwnerInstance['proposeWorktree'] | undefined
  readonly takeWorktreeAddition?: OwnerInstance['takeWorktreeAddition'] | undefined
  readonly worktreeSnapshot?: OwnerInstance['worktreeSnapshot'] | undefined
  /** Receipt transport may remain connected after business use is fenced. */
  readonly businessReady: boolean
  readonly connected: boolean
  captureConnection(): () => boolean
  readonly generation: U64
  readonly references: AuthorityReferences
  dispose(): Promise<void>
}

type OwnerInstance = ReturnType<typeof createAuthorityOwner>
type FollowerInstance = ReturnType<typeof createAuthorityFollower>

type HostState = {
  owner: OwnerInstance | undefined
  follower: FollowerInstance | undefined
  generation: U64
}

const ZERO_U64 = '0' as U64

function hostPlatform(value: Platform | undefined): Platform {
  if (value !== undefined) return value
  if (process.platform === 'darwin') return 'darwin'
  if (process.platform === 'linux') return 'linux'
  if (process.platform === 'win32') return 'win32'
  return 'linux'
}

/**
 * Derive the protected layout locations without creating or writing anything.
 * @param root - protected root directory.
 * @param store - Store identity.
 * @returns the exact paths expected by the platform creation helper.
 */
export function authorityStorePaths(root: string, store: Profile['store']): ProtectedStorePaths {
  return protectedStorePaths({ root, store })
}

type PeerClaim = {
  readonly profile: Profile
  readonly binding: Hash
  readonly health: Hash
}

function verifyPeerBinding(
  store: AuthorityStore | undefined,
  ownerProfile: Profile,
  locator: Hash,
  peer: PeerClaim,
): Result<true> {
  if (store === undefined) return fail('authority-unavailable', 'the Authority is not ready for attachments')
  if (peer.profile.store !== ownerProfile.store) {
    return fail('store-mismatch', 'the peer names a different Store')
  }
  const current = store.identity.binding(peer.profile.id)
  if (!current.ok) return current
  if (current.value === null) return fail('profile-mismatch', 'the peer Profile is not bound to this Store')
  const binding = current.value
  if (binding.store !== peer.profile.store) return fail('store-mismatch', 'the peer Profile binding names a different Store')
  if (binding.phase !== 'active') return fail('profile-mismatch', 'the peer Profile binding is not active')
  if (binding.epoch !== peer.profile.bindingEpoch) return fail('binding-stale', 'the peer Profile binding epoch is stale')
  if (binding.locator !== locator || binding.anchor !== peer.profile.anchor) return fail('profile-mismatch', 'the peer Profile anchor differs from the bound anchor')
  return ok(true)
}

export { inspectProfileDirectory, planProfileInstallation, type ProfileReservation } from './internal/profile-authority.ts'

/** Only inherited launcher facts are accepted on the managed Host path. */
export type InstalledAuthority = Required<Pick<AuthorityHostOptions,
  'profile' | 'locator' | 'root' | 'endpointDirectory' | 'budget' | 'artifact' | 'install' | 'health' | 'activation'>>

// A cold installation without a supervised ticket has no executable
// dispatch. Only this module can observe that exact composition's cleanup.
type ColdOwnerExit = Readonly<{
  owner: AuthorityHost
  managed: ManagedHost
  signal: AbortSignal
  version: U64
  processInstance: Hash
  domains: HostRegistration['domains']
}>
const inactiveOwners = new WeakMap<ManagedHost, Readonly<{
  original: RunBinding
  signal: AbortSignal
  closed(): boolean
}>>()

// Install before Owner startup. Publish the replacement before aborting so
// synchronous observers can never recapture the superseded generation.
function createRemoteEpoch(ticket: ReturnType<typeof issueEvidence>) {
  let current: AbortController | undefined = new AbortController()
  const epoch = {
    ticket,
    signal: () => current?.signal,
    checkPorts: undefined as (() => void) | undefined,
    change(event: 'changed' | 'lost') {
      const previous = current
      if (!previous) return
      current = event === 'changed' ? new AbortController() : undefined
      if (!current) epoch.checkPorts = undefined
      previous.abort()
    },
  }
  return epoch
}
// Session installation wraps propose. The original bindOrigin port survives that projection.
const ownerEpochs = new WeakMap<AuthorityControlFacade['bindOrigin'], {
  epoch: ReturnType<typeof createRemoteEpoch>
  facade: AuthorityControlFacade
  bind: AuthorityControlFacade['bindOrigin']
  read: AuthorityControlFacade['readRemoteGrants']
  admit: AuthorityControlFacade['admitSsh']
}>()

type OrderedDispatch = Readonly<{
  remoteEpoch?: () => AbortSignal | undefined
  withdrawRemote?: () => void
  binding: RunBinding
  digest: Hash
  phase(): 'serving' | 'disposed' | undefined
  matches(request: HostRegistration): boolean
  precheck: ManagedHost['precheck']
}>

// Only claimEvidence can associate the original inherited ticket with the
// live dispatch. Neither row configuration nor startAuthorityHost supplies it.
const supervisedDispatch = new WeakMap<ReturnType<typeof issueEvidence>, OrderedDispatch>()
const followerExits = new WeakMap<AuthorityHost, Readonly<{
  instance: Hash
  defer(version: U64, binding: Hash): Promise<void>
}>>()

/** Internal runtime adapter only. A prepared exit is never a retirement receipt. */
export function supervisedFollowerExit(host: AuthorityHost) {
  return followerExits.get(host)
}

/** Strict attachment. No test transport, synthetic physical identity or caller-supplied key. */
export async function attachInstalledAuthority(dir: string, launch: InstalledAuthority, installation?: {
  operation: Id
  recover?: boolean
  reserve?: Parameters<typeof provisionAuthorityStore>[0]['reserve']
  legacy?: Parameters<typeof provisionAuthorityStore>[0]['legacy']
  verify(): boolean
}, mediumGuard?: AuthorityHostOptions['mediumGuard'],
  boundaries?: Required<Pick<AuthorityHostOptions, 'protectedPaths' | 'primaryDirectory' | 'maxAdditionalRoots' | 'boundariesCurrent' | 'policyCurrent'>> &
    { coldOwnerExit?(): ColdOwnerExit | undefined },
): Promise<Result<AuthorityHost>> {
  const { profile, locator, root, endpointDirectory, budget, artifact, install, health, activation } = launch
  const observed = await inspectProfileDirectory(dir, budget)
  if (!observed.ok) return observed
  if (observed.value.locator !== locator || observed.value.anchor !== profile.anchor) {
    return fail('profile-mismatch', 'Profile directory does not match the controlled installation')
  }
  const legacy = installation?.legacy
  const verified = () => {
    try { return installation?.verify() === true && (!mediumGuard || mediumGuard.current() === true) } catch { return false }
  }
  let published: IdentityBinding | undefined
  const invalidate = async (): Promise<Result<never>> => {
    if (published) {
      // Only retire this exact publication. A replacement binding is never ours.
      const { identityDirectory } = authorityStorePaths(root, profile.store)
      const index = await openSqliteIdentityIndex({ identityDirectory, createIfMissing: false, requireInitialized: true })
      if (!index.ok) return index
      try {
        const retired = index.value.update({ ...published, phase: 'retired' }, published)
        if (!retired.ok) return retired
      } finally { await index.value.dispose() }
    }
    return fail('legacy-writer-not-isolated', 'installation proof expired')
  }
  if (installation) {
    if (!verified()) return fail('legacy-writer-not-isolated', 'installation proof unavailable')
    const prepared = await provisionAuthorityStore({
      profile, root, locator, budget, operation: installation.operation, verifyInstallation: verified,
      ...(installation.reserve && { reserve: installation.reserve }),
      ...(installation.recover !== undefined ? { recover: installation.recover } : {}),
      ...(mediumGuard ? { medium: mediumGuard.digest } : {}), ...(legacy ? { legacy } : {}),
      onPublished(binding) { published = binding },
    })
    if (!prepared.ok) return prepared
    if (!verified()) return invalidate()
  }
  const ticket = (launch as InstalledAuthority & { ticket?: ReturnType<typeof issueEvidence> }).ticket
  const control = ticket && childExitPort(ticket)
  const supervised = ticket && mediumGuard && boundaries ? () => {
    const dispatch = supervisedDispatch.get(ticket)
    if (!dispatch || !boundaries.boundariesCurrent() || dispatch.binding.install !== install ||
      dispatch.binding.artifact !== artifact || canonicalJson(dispatch.binding.profile) !== canonicalJson(profile)) return
    return dispatch
  } : undefined
  let originalOwner: AuthorityHost | undefined
  const readExit = boundaries?.coldOwnerExit
  const coldExit = !ticket && mediumGuard && readExit ? () => {
    const exit = readExit()
    if (!exit || !originalOwner || exit.owner !== originalOwner || !originalOwner.connected ||
      originalOwner.role !== 'owner' || exit.managed.profile !== profile ||
      exit.managed.authority?.propose !== originalOwner.facade.propose) return
    const runtime = inactiveOwners.get(exit.managed)
    if (!runtime || runtime.signal !== exit.signal || !runtime.closed()) return
    const binding = runtime.original
    if (binding !== exit.managed.binding || binding.role !== 'owner' || binding.install !== install ||
      binding.artifact !== artifact || binding.authorityGeneration !== originalOwner.generation ||
      canonicalJson(binding.profile) !== canonicalJson(profile)) return
    return { profile, gen: binding.authorityGeneration, install, binding: sha256Hex(canonicalJson(binding)),
      phase: 'disposed' as const, inactive: { version: exit.version, processInstance: exit.processInstance,
        roster: sha256Hex(canonicalJson([...exit.domains].sort((a, b) => a.scope.localeCompare(b.scope)))) } }
  } : undefined
  const attached = await openAuthorityHost({
    profile, locator, root, endpointDirectory, budget, artifact, install, health, activation,
    ...(legacy ? { migrationSource: legacy.read } : {}),
    ...(mediumGuard ? { mediumGuard } : {}),
    ...(boundaries && { policyCurrent: boundaries.policyCurrent, boundariesCurrent: boundaries.boundariesCurrent, protectedPaths: boundaries.protectedPaths, primaryDirectory: boundaries.primaryDirectory,
      maxAdditionalRoots: boundaries.maxAdditionalRoots }),
  }, supervised, control, coldExit, ticket)
  if (!attached.ok) return installation && !verified() ? invalidate() : attached
  return withInstallationResources<Result<AuthorityHost>>(async own => {
    let transferred = false
    own('Authority Host', { async dispose() {
      if (!transferred) await attached.value.dispose()
    } })
    const current = await inspectProfileDirectory(dir, budget)
    if (installation && (attached.value.role !== 'owner' || !verified())) return invalidate()
    if (!current.ok || current.value.anchor !== profile.anchor || current.value.locator !== locator) {
      return fail('profile-mismatch', 'Profile changed while attaching')
    }
    if (coldExit && attached.value.role === 'owner') originalOwner = attached.value
    if (supervised) {
      const host = attached.value
      const valid = () => {
        const dispatch = supervised()
        return dispatch && host.connected && dispatch.binding.role === host.role &&
          dispatch.binding.authorityGeneration === host.generation ? dispatch : undefined
      }
      const api = host.facade
      const register = api.register.bind(api)
      const retire = api.retire.bind(api)
      let registered: { dispatch: OrderedDispatch; version: U64; roster: Hash } | undefined
      api.register = async (request, b) => {
        const current = valid()
        const snapshot = structuredClone(request)
        if (!current?.matches(snapshot) || (control && host.role === 'follower' && snapshot.runtime.processInstance !== control.instance)) {
          return fail('registration-required', 'the supervised dispatch is unavailable')
        }
        const result = await register(snapshot, b)
        if (result.ok) {
          const domains = snapshot.domains.map(domain => domain.version === ZERO_U64 ? { ...domain, version: result.value } : domain)
          const roster = sha256Hex(canonicalJson(domains.sort((a, b) => a.scope.localeCompare(b.scope))))
          registered = { dispatch: current, version: result.value, roster }
        }
        return result
      }
      api.retire = async (request, b) => {
        if (!registered || registered.version !== request.version || valid() !== registered.dispatch ||
          registered.dispatch.phase() !== 'disposed') {
          return fail('retirement-incomplete', 'supervised dispatch cleanup was not established')
        }
        return retire(request, b)
      }
      if (control && host.role === 'follower') {
        followerExits.set(host, Object.freeze({
          instance: control.instance,
          async defer(version: U64, binding: Hash) {
            const current = valid()
            if (!current || current.digest !== binding || current.phase() !== 'disposed' ||
              (registered ? registered.version !== version || registered.dispatch !== current : version !== ZERO_U64)) {
              throw new Error('retirement-incomplete')
            }
            const roster = registered?.roster ?? sha256Hex(canonicalJson([]))
            if (!await control.ask({ version, binding, gen: host.generation, roster })) throw new Error('retirement-incomplete')
          },
        }))
      }
    }
    transferred = true
    return attached
  })
}

export { provisionAuthorityStore } from './internal/provision.ts'

async function cleanupComplete(task: () => Promise<void>): Promise<boolean> {
  try {
    await task()
    return true
  } catch {
    return false
  }
}

function incompleteStartup(code: string): Result<never> {
  return fail(code, 'Authority startup failed and cleanup is incomplete')
}

/**
 * Start one Authority host for a Profile: try to hold the Store kernel lease and
 * become Owner; when another live process holds it, attach as Follower through
 * the authenticated transport and the same `AuthorityControlFacade`.
 * @param options - Profile, storage root, endpoint directory and identity inputs.
 * @returns the started host, or a structured denial when neither role can start.
 */
export async function startAuthorityHost(options: AuthorityHostOptions): Promise<Result<AuthorityHost>> {
  return openAuthorityHost(options)
}

async function openAuthorityHost(
  options: AuthorityHostOptions,
  supervised?: () => OrderedDispatch | undefined,
  control?: ReturnType<typeof childExitPort>,
  coldExit?: Parameters<typeof createAuthorityOwner>[0]['orderedInstallation'],
  ticket?: ReturnType<typeof issueEvidence>,
): Promise<Result<AuthorityHost>> {
  const { profile } = options
  const platform = hostPlatform(options.platform)
  const references = options.references ?? createAuthorityReferences()
  const now = options.now ?? (() => Date.now())
  const newId = options.newId ?? (() => randomUUID() as Id)
  const artifact = options.artifact ?? sha256Hex('mrw-s6-2-artifact:' + profile.anchor)
  const install = options.install ?? sha256Hex('mrw-s6-2-install:' + profile.anchor)
  const activation = options.activation ?? ('1' as U64)
  const health = options.health ?? profile.anchor
  const profileBinding = sha256Hex(canonicalJson({
    profile: profile.id, epoch: profile.bindingEpoch, locator: options.locator, anchor: profile.anchor, store: profile.store,
    ...(options.mediumGuard ? { medium: options.mediumGuard.digest } : {}),
    ...(options.primaryDirectory ? { protectedPaths: options.protectedPaths, limit: options.maxAdditionalRoots } : {}),
  }))
  const state: HostState = { owner: undefined, follower: undefined, generation: ZERO_U64 }

  const stateView = (): { role: 'owner' | 'follower'; facade: AuthorityControlFacade } => {
    if (state.owner !== undefined) return { role: 'owner', facade: state.owner.facade }
    if (state.follower !== undefined) return { role: 'follower', facade: state.follower.facade }
    throw new Error('authority host is not started')
  }
  const valid = () => !options.boundariesCurrent || options.boundariesCurrent()
  const epoch = supervised && ticket ? createRemoteEpoch(ticket) : undefined
  let shutdown: Promise<void> | undefined
  const makeHost = (): AuthorityHost => ({
    get role() { return stateView().role },
    profile,
    get facade() { return stateView().facade },
    get proposeRestore() { return (state.owner ?? state.follower)?.proposeRestore },
    get proposeMigration() { return state.owner?.proposeMigration },
    get proposeWorktree() { return state.owner?.proposeWorktree },
    get takeWorktreeAddition() { return state.owner?.takeWorktreeAddition },
    get worktreeSnapshot() { return state.owner?.worktreeSnapshot },
    captureConnection() {
      const peer = state.owner ?? state.follower
      if (!peer) return () => false
      const current = peer.captureConnection()
      return () => {
        epoch?.checkPorts?.()
        return peer === (state.owner ?? state.follower) && current() && valid()
      }
    },
    get businessReady() {
      const peer = state.owner ?? state.follower
      return peer !== undefined && peer.generation === state.generation && peer.businessReady && valid() && (!options.policyCurrent || options.policyCurrent())
    },
    get connected() {
      const peer = state.owner ?? state.follower
      return peer !== undefined && peer.generation === state.generation && peer.connected && valid()
    },
    get generation() { return state.generation },
    references,
    dispose(): Promise<void> {
      if (shutdown) return shutdown
      const peer = state.owner ?? state.follower
      state.owner = undefined
      state.follower = undefined
      shutdown = Promise.resolve().then(() => peer?.dispose())
      epoch?.change('lost')
      return shutdown
    },
  })

  const host = () => {
    const result = makeHost()
    const peer = state.owner ?? state.follower
    if (peer && supervised) reminderPeers.set(result, peer)
    return result
  }

  let paths: ProtectedStorePaths
  try {
    paths = authorityStorePaths(options.root, profile.store)
  } catch {
    return fail('store-path-unsafe', 'invalid protected Store location')
  }
  const prepared = verifyProtectedStore(paths)
  if (!prepared.ok) return prepared
  const leaseProvider = createPlatformLeaseProvider({ directory: paths.directory, store: profile.store, platform })
  const proofs = new LocalReferenceTable<PlanExecution>()
  const physical = options.physical ?? createPhysicalIdentity({
    resolveCandidate: (reference: Opaque) => references.candidates.resolve(reference),
    platform,
  })
  let openedStore: AuthorityStore | undefined
  let heldLease: Lease | undefined
  let listenGeneration: U64 = ZERO_U64
  const supervisedPeers = supervised && control
    ? new WeakMap<Readonly<AttachPeer>, Readonly<{ pid: number; binding: Hash; processInstance: Hash }>>() : undefined
  const transport = createNativeTransport({
    profileBinding,
    store: profile.store,
    endpointDirectory: options.endpointDirectory,
    installKey: options.installKey ?? paths.installKey,
    generation: () => (state.owner !== undefined ? state.owner.generation : listenGeneration),
    bindingEpoch: () => profile.bindingEpoch,
    hostRun: () => profile.run,
    artifact,
    activation,
    install,
    verifyAttach: peer => {
      if (options.mediumGuard && !options.mediumGuard.current()) return fail('legacy-writer-not-isolated', 'installation medium changed')
      if (!heldLease || !openedStore) return fail('authority-unavailable', 'Store lease unavailable')
      const meta = openedStore.info(heldLease)
      if (!meta.ok) return meta
      if (meta.value.phase !== 'live' || meta.value.gen !== owner.generation ||
        meta.value.bindingEpoch !== profile.bindingEpoch) return fail('binding-stale', 'Store term changed')
      return verifyPeerBinding(openedStore, profile, options.locator, peer)
    },
    allowRestricted: options.allowRestricted === true,
    platform,
  }, supervisedPeers ? (peer, pid, closed) => {
    if (!Number.isSafeInteger(pid) || pid < 1 || supervisedPeers.has(peer)) throw new Error('invalid supervised peer')
    const identity = Object.freeze({ pid, binding: peer.binding, processInstance: peer.processInstance })
    supervisedPeers.set(peer, identity)
    const forget = () => { supervisedPeers.delete(peer) }
    void closed.then(forget, forget)
  } : undefined)
  const openStore = async (resolveProof: (proof: Opaque) => PlanExecution | undefined, lease: Lease): Promise<Result<AuthorityStore>> => {
    if (options.mediumGuard && !await options.mediumGuard.acquire()) {
      return fail('legacy-writer-not-isolated', 'the original writer lock is not held')
    }
    const opened = await openSqliteStore({
      ...(options.mediumGuard ? { mediumCurrent: options.mediumGuard.current } : {}),
      attach: { profile: profile.id, epoch: profile.bindingEpoch, anchor: profile.anchor, locator: options.locator },
      store: profile.store,
      directory: paths.directory,
      identityDirectory: paths.identityDirectory,
      resolveProof,
      platform,
      id: newId,
    })
    if (!opened.ok) return opened
    // Until validation succeeds the Owner only owns the Lease.
    const validate = (): Result<true> => {
      const bound = opened.value.identity.binding(profile.id)
      if (!bound.ok) return bound
      if (!bound.value) return fail('binding-stale', 'missing Profile binding')
      const operation = bound.value.operation
      const guard = options.mediumGuard
      if (guard ? !operation?.startsWith('medium-v1:' + guard.digest + ':') : operation?.startsWith('medium-v1:')) {
        return fail('legacy-writer-not-isolated', 'installation medium does not match the published binding')
      }
      if (!operation?.includes('legacy-v1:')) return ok(true)
      const records = opened.value.installationMigrations(lease)
      return records.ok ? verifyInstalledMigration(operation, records.value) : records
    }
    let checked: Result<true>
    try {
      checked = validate()
    } catch {
      checked = fail('store-unavailable', 'opening the Store failed')
    }
    if (!checked.ok) {
      return await cleanupComplete(() => opened.value.dispose()) ? checked : incompleteStartup(checked.error.code)
    }
    heldLease = lease
    openedStore = opened.value
    return opened
  }
  const owner = createAuthorityOwner({
    ...(epoch ? { remoteEpochChanged: epoch.change } : {}),
    ...(options.mediumGuard ? { mediumCurrent: options.mediumGuard.current } : {}),
    locator: options.locator,
    ...(options.profileOperation ? { profileOperation: options.profileOperation } : {}),
    ...(options.migrationSource ? { migrationSource: options.migrationSource } : {}),
    ...(options.bindClosureLookup ? { bindClosureLookup: options.bindClosureLookup } : {}),
    ...(supervisedPeers && control ? {
      observeManagedExits(accept) { control.accept = accept },
      managedPeer(peer) { return supervisedPeers.get(peer) },
    } : {}),
    ...(supervised || coldExit ? { orderedInstallation() {
      if (!openedStore || !heldLease || !valid() || !options.mediumGuard?.current()) return
      if (!supervised) return coldExit?.()
      const dispatch = supervised()
      if (!dispatch || dispatch.binding.role !== 'owner') return
      const phase = dispatch.phase()
      if (!phase) return
      return { profile: dispatch.binding.profile, gen: dispatch.binding.authorityGeneration,
        install: dispatch.binding.install, binding: dispatch.digest, phase }
    } } : {}),
    profile,
    leaseProvider,
    openStore,
    proofs,
    transport,
    physical,
    candidates: references.candidates,
    edits: references.edits,
    selections: references.selections,
    now,
    newId,
    ...(options.maxAdditionalRoots === undefined ? {} : { maxAdditionalRoots: options.maxAdditionalRoots }),
    ...(options.primaryDirectory ? { primaryDirectory: options.primaryDirectory } : {}),
    ...(options.policyCurrent ? { policyCurrent: options.policyCurrent } : {}),
    ...(options.protectedPaths === undefined ? {} : { protectedPaths: options.protectedPaths }),
    ...(options.planTtlMs === undefined ? {} : { planTtlMs: options.planTtlMs }),
    platform,
  })
  state.owner = owner
  const started = await owner.start(options.budget)
  if (started.ok) {
    if (epoch) {
      const facade = owner.facade
      const bind = facade.bindOrigin
      ownerEpochs.set(bind, { epoch, facade, bind, read: facade.readRemoteGrants, admit: facade.admitSsh })
    }
    state.generation = owner.generation
    listenGeneration = owner.generation
    return ok(host())
  }
  state.owner = undefined
  openedStore = undefined
  if (!await cleanupComplete(() => owner.dispose())) return incompleteStartup(started.error.code)
  if (started.error.code !== 'registry-contended' || !consumeLeaseContention(leaseProvider, started)) return started

  // Another live process holds the Store lease: attach as Follower, never open the DB.
  const followerTransport = createNativeTransport({
    profileBinding,
    store: profile.store,
    endpointDirectory: options.endpointDirectory,
    installKey: options.installKey ?? paths.installKey,
    generation: () => ZERO_U64,
    bindingEpoch: () => profile.bindingEpoch,
    hostRun: () => profile.run,
    artifact,
    activation,
    install,
    allowRestricted: options.allowRestricted === true,
    platform,
  })
  const follower = createAuthorityFollower({
    profile,
    transport: followerTransport,
    health,
    now,
    newId,
    ...(supervised && control && options.mediumGuard ? (() => {
      const registrationCurrent = (registration: HostRegistration, medium: () => boolean | undefined): boolean => {
        const active = state.follower
        const dispatch = supervised()
        return !!active && !state.owner && !!dispatch && active.connected && active.businessReady &&
          active.generation === state.generation && dispatch.binding.authorityGeneration === state.generation &&
          dispatch.binding.role === 'follower' && registration.runtime.processInstance === control.instance &&
          valid() && medium() === true && options.policyCurrent?.() === true &&
          dispatch.matches(registration) && state.follower === active && supervised() === dispatch
      }
      return {
        // SSH admission still requires the exclusive writer lock the Owner
        // proves through `current`; only the private reminder port reads the
        // same pinned medium as a peer.
        sshRegistrationCurrent: (registration: HostRegistration) =>
          registrationCurrent(registration, () => options.mediumGuard?.current()),
        reminderRegistrationPeer: (registration: HostRegistration) =>
          registrationCurrent(registration, () => options.mediumGuard?.peer?.()),
      }
    })() : {}),
    resolveCandidate: (reference: Opaque) => references.candidates.resolve(reference),
    resolveEdit: (reference: Opaque) => references.edits.resolve(reference),
    resolveSelection: (reference: Opaque) => references.selections.resolve(reference),
  })
  const connected = await follower.connect(options.budget)
  if (!connected.ok) {
    return await cleanupComplete(() => follower.dispose()) ? connected : incompleteStartup(connected.error.code)
  }
  state.follower = follower
  state.generation = follower.generation
  return ok(host())
}

/** Re-export the composition error code set for callers that classify startup denials. */
export { PLATFORM_ERROR_CODES }

/** Convenience typing alias for a WorkspaceKey used by composition callers. */
export type { WorkspaceKey }

/* -------------------------------------------------------------------------- */
/* S6-4 Managed Host composition                                              */
/* -------------------------------------------------------------------------- */

/** Host context bridges supplied by the concrete DSH Host integration. */
export type ManagedHostBridge = Readonly<{
  windowId?: string
  nativeProbes?: DesktopHostOptions['nativeProbes']
  sessions?: () => readonly HostSession[]
  kernelTrusted?: boolean
  rootsView?: (context: HostRequestContext) => Promise<Result<RootsView>>
  refresh?: (context: HostRequestContext) => Promise<Result<RootsView>>
  action?: (input: HostRequestContext & { endpoint: PanelEndpoint; body: unknown; interaction?: Opaque }) => Promise<Result<unknown>>
  reveal?: (input: HostRequestContext & { member: Id }) => Promise<Result<RevealView>>
  chooseDirectory?: () => Promise<Result<{ path: string; reference: Opaque }>>
  requestRestart?: (input: HostRequestContext & { interaction: Opaque }) => Promise<Result<{ accepted: true; intent: Id }>>
  interactionProvider?: (planId: Id) => Opaque | undefined
  execute?: (context: HostRequestContext, command: CommandRequest) => Promise<Result<unknown>>
  settingsState?: () => SettingsState
  /** Feature-owned panel surface routed through the same live Session binding. */
  featureRequest?: HostControlPort['featureRequest']
  /** Trusted Settings-only surface; never reachable through panel envelopes. */
  protectedRequest?: HostControlPort['protectedRequest']
  /** Show a pending plan for completion via the same contribution’s protected Settings port. */
  presentRemoteBinding?: (request: HostPlanConfirmationRequest) => Promise<void>
  /** Trusted user plan confirmation channel supplied by the DSH Host UI. */
  confirmFeaturePlan?: (request: HostPlanConfirmationRequest) => Promise<Result<HostPlanConfirmationOutcome>>
}>

export type ManagedOpsGuard = (
  input: OpsGuardInput,
  budget: Budget,
  body: () => Promise<Result<unknown>>,
) => Promise<Result<unknown>>

export type ManagedEnhancedOptions = Readonly<{
  sandboxBase: (argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal) => ConfinedArgvLike | Promise<ConfinedArgvLike>
  resolveInvocation: EnhancedFileSystemOptions['resolveInvocation']
  applyHunks?: EnhancedFileSystemOptions['applyHunks']
  hooks?: EnhancedFileSystemOptions['hooks']
  platform?: Platform
  boot?: object
  activation?: Id
  generation?: U64
}>

export type ManagedNativeOptions = Readonly<{
  writeDelegate?: NativePlanAOptions['writeDelegate']
  editDelegate?: NativePlanAOptions['editDelegate']
  patchDelegate?: NativePlanAOptions['patchDelegate']
  deleteDelegate?: NativePlanAOptions['deleteDelegate']
  moveDelegate?: NativePlanAOptions['moveDelegate']
  capability?: 'development' | 'rc5' | NativeCapabilityProfile
  resolveLive: NativePlanAOptions['resolveLive']
  resolveInvocation: NativePlanAOptions['resolveInvocation']
  verifyDispatch: NativePlanAOptions['verifyDispatch']
  verifyProvider?: NativePlanAOptions['verifyProvider']
  platform?: Platform
  nowMonoMs?: () => number
}>

export type ManagedCapabilityState = Readonly<{
  context: Hash | null
  capabilityEpoch: U64
  enabled: readonly string[]
  missingMandatory?: readonly string[]
  missingOptional?: readonly string[]
}>

/** Inputs for the frozen composition root of one real Host Run. */
export type ManagedHostOptions = Readonly<{
  profile: Profile
  hostKind: HostKind
  mode: Mode
  coreDigest?: Hash
  overlayDigest?: Hash
  desired?: Readonly<{ mode: Mode; version: U64; explicit: boolean }>
  providers?: Readonly<{ fs: unknown; sandbox: unknown }>
  enhanced?: ManagedEnhancedOptions
  native?: ManagedNativeOptions
  artifact: Hash
  install: Hash
  config?: Hash
  connection?: Hash
  authority?: AuthorityControlFacade
  authorityGeneration?: U64
  authorityConnected?: boolean
  /** Recheck on every lifecycle read. A prior connection never proves a later one. */
  authorityLive?: () => boolean
  mandatoryCapabilities?: readonly string[]
  role?: 'owner' | 'follower' | 'none'
  scopeResolver?: ScopeResolver
  budget: Budget
  boot?: object
  activation?: Id
  generation?: U64
  managed?: boolean
  pendingRestart?: boolean
  effective?: Mode | null
  running?: LifecycleInput['running']
  protection?: readonly Protection[]
  capabilities?: ManagedCapabilityState
  ticket?: ReturnType<typeof issueEvidence>
  capabilityCatalog?: CapabilityCatalog
  capabilityContext?: Id
  capabilityBaseline?: Readonly<Record<string, string>>
  approvedCapabilities?: readonly string[]
  lastObserved?: LifecycleInput['lastObserved']
  bridge?: ManagedHostBridge
}>

export type ManagedHostCallOptions = Readonly<{
  stamp?: ManagedCallInput['stamp']
  expectation?: StampExpectation
  need?: CapabilityNeed
  catalog?: CapabilityCatalog
  context?: Id
  facts?: Readonly<Partial<Record<Fact, boolean>>>
  probes?: ManagedCallInput['probes']
  correlation?: Id
}>

export type ManagedHostChange = Readonly<{
  install?: Hash
  artifact?: Hash
  config?: Hash
  connection?: Hash
  authorityGeneration?: U64
  providers?: Readonly<{ fs: unknown; sandbox: unknown }>
  guardIntact?: boolean
  activation?: Id
  generation?: U64
  boot?: object
  desired?: Readonly<{ mode: Mode; version: U64; explicit: boolean }>
  effective?: Mode | null
  activationState?: 'absent' | 'pending' | 'assembling' | 'active' | 'refused' | 'inert'
  running?: LifecycleInput['running']
  protection?: readonly Protection[]
  capabilities?: ManagedCapabilityState
  authorityConnected?: boolean
  managed?: boolean
  pendingRestart?: boolean
}>

export type ManagedHost = Readonly<{
  readonly authority?: AuthorityControlFacade
  readonly profile: Profile
  readonly hostKind: HostKind
  readonly binding: RunBinding
  readonly enforcement: ExecutionEnforcement
  readonly providers: Readonly<{ fs: unknown; sandbox: unknown }>
  readonly enhanced?: EnhancedProviders
  readonly nativePlanA?: NativePlanA
  readonly capabilityResolver: CapabilityResolver | undefined
  currentState(): CompositionState
  lifecycleView(): LifecycleStatusView
  settingsView(): HostSettingsView
  gateCall(options?: ManagedHostCallOptions): Result<CompositionState>
  precheck(options?: ManagedHostCallOptions): Result<CompositionState>
  /** Display only. Dispatch must repeat the live precheck and obtain admission. */
  canOffer(operation: string, facts: NonNullable<ManagedHostCallOptions['facts']>): boolean
  runManaged<T>(invocation: Invocation, budget: Budget, body: (handle: Opaque) => Task<T>, options?: ManagedHostCallOptions): Task<T>
  bindDispatch(check: () => boolean): Result<() => void>
  ownDispatch(close: () => void): void
  setAuthorityConnected(connected: boolean): void
  applyChange(change: ManagedHostChange): Result<RunBinding>
  host(kind?: HostKind, bridge?: ManagedHostBridge): HostContribution
  createProcessFence(options: Omit<ProcessFenceOptions, 'enforcement'>): ProcessFence
  installProcessFence(host: HostServiceBag, options: Omit<ProcessFenceOptions, 'enforcement'>): InstalledProcessFence
  confirmFeaturePlan(request: HostPlanConfirmationRequest): Promise<Result<HostPlanConfirmationOutcome>>
  bindOpsGuard(guard: ManagedOpsGuard): () => void
  opsDispatchGuard(): ManagedOpsGuard | undefined
  retire(request: RetirementRequest): RetirementRecord
  coldRecover(input: ColdRecoveryInput): Result<Readonly<{ accepted: true; explicit: true }>>
  dispose(): Promise<void>
}>

function composeLifecycleView(state: CompositionState): LifecycleStatusView {
  return createLifecycleStatusView({
    desired: { mode: state.desired.mode, version: state.desired.version, explicit: state.desired.explicit },
    effective: state.effective,
    activation: state.activation,
    health: state.health,
    pendingRestart: state.pendingRestart,
    running: state.running === null
      ? null
      : {
        run: state.running.run,
        generation: state.running.generation,
        ...(state.running.activation === undefined ? {} : { activation: state.running.activation }),
        artifact: state.running.artifact,
        compositionEpoch: state.running.compositionEpoch,
      },
    providers: {
      fs: {
        kind: 'fs',
        implementation: state.providers.fs.implementation,
        branded: state.providers.fs.branded,
        generation: state.providers.fs.generation,
        intact: state.providers.fs.intact,
        ...(state.providers.fs.reason === undefined ? {} : { reason: state.providers.fs.reason }),
      },
      sandbox: {
        kind: 'sandbox',
        implementation: state.providers.sandbox.implementation,
        branded: state.providers.sandbox.branded,
        generation: state.providers.sandbox.generation,
        intact: state.providers.sandbox.intact,
        ...(state.providers.sandbox.reason === undefined ? {} : { reason: state.providers.sandbox.reason }),
      },
    },
    protection: state.protection.map(row => ({
      key: `${row.key.store}:${row.key.primarySpelling}`,
      state: row.state,
      restriction: row.restriction,
      ...(row.reason === undefined ? {} : { reason: row.reason }),
    })),
    verified: {
      context: state.verified.context,
      capabilityEpoch: state.verified.capabilityEpoch,
      enabled: [...state.verified.enabled],
    },
    authority: {
      role: state.authority.role,
      connected: state.authority.connected,
      ...(state.authority.gen === undefined ? {} : { gen: state.authority.gen }),
    },
    ready: state.ready,
    diagnostics: state.diagnostics.map(row => ({ code: row.code, message: row.message })),
    ...(state.refusal === undefined
      ? {}
      : {
        refusal: {
          code: state.refusal.code,
          message: state.refusal.message,
          ...(state.refusal.missing === undefined ? {} : { missing: state.refusal.missing }),
          ...(state.refusal.scope === undefined ? {} : { scope: state.refusal.scope }),
          ...(state.refusal.remedy === undefined ? {} : { remedy: state.refusal.remedy }),
        },
      }),
    ...(state.health === 'unavailable' ? { unavailable: state.health } : {}),
  })
}

// This check can only veto a Session event. It grants no execution rights.
type TransitionCheck = (origin: OriginRef, enteringFull: () => boolean) => Result<true>
const transitionChecks = new WeakMap<ManagedHost, TransitionCheck>()

export function checkFullTransition(host: ManagedHost, origin: OriginRef, enteringFull: () => boolean): Result<true> {
  const check = transitionChecks.get(host)
  return check ? check(origin, enteringFull) : fail('host-disposed', 'no active transition check')
}

/**
 * Create the S6-4 composition root for one Host Run. It verifies the live
 * provider pair, assembles the Enhanced pair or wire Native Plan A, creates
 * the Authority-backed enforcement frame and Host contributions, and exposes
 * retirement/recovery hooks without owning grants.
 */
export function createManagedHost(options: ManagedHostOptions): Result<ManagedHost> {
  const authority = options.authority
  const unavailableAuthority = {
    async admit() {
      return fail<never>('authority-unavailable', 'the Authority is not connected for this Host')
    },
  }
  const frames = createEnforcement({
    authority: authority ?? unavailableAuthority,
    resolveScope: options.scopeResolver ?? (() => fail('authority-unavailable', 'scope resolution is not attached to this Host')),
  })
  // All adapters enter through the same lifecycle check, including direct
  // Native mutations and process fences that do not call runManaged.
  const restrictions = new Set<OriginRef>()
  const operations: ExecutionEnforcement = {
    ...frames,
    async withOperation<T>(invocation: Invocation, budget: Budget, body: (handle: Opaque) => Task<T>): Task<T> {
      const admittedBinding = binding
      return await frames.withOperation(invocation, budget, async handle => {
        const after = precheck()
        if (!after.ok) return after
        if (admittedBinding !== binding) return fail('stale-composition', 'the binding changed during admission')
        const { scope, invocation: admitted } = frames.assertActive(handle)
        if (!scope.deniedRoots.length && scope.protectedHome === undefined) return await body(handle)
        // Distinct tokens keep overlapping operations protected until the last exit.
        const token = { ...admitted.origin }
        restrictions.add(token)
        try { return await body(handle) } finally { restrictions.delete(token) }
      })
    },
  }
  // The trusted dispatch calls operations privately. Installed providers
  // must present a separate one-use mutation before reaching those frames.
  const { enforcement, resolve: fileResolver } = fileBoundary(operations, () => attested ? hostObject : undefined, () => precheck())
  let providers: { fs: unknown; sandbox: unknown }
  let enhancedProviders: EnhancedProviders | undefined
  let meta: { boot?: object; activation?: Id; generation?: U64; artifact: Hash } = { artifact: options.artifact }
  if (options.mode === 'enhanced') {
    const boot = options.enhanced?.boot ?? options.boot
    const activation = options.enhanced?.activation ?? options.activation
    const generation = options.enhanced?.generation ?? options.generation
    const launch = boot && liveBoots.get(boot)
    if (!boot || !launch || launch.consumed || launch.host !== options.hostKind
      || launch.store !== options.profile.store || launch.artifact !== options.artifact
      || launch.profile !== options.profile.id || launch.epoch !== options.profile.bindingEpoch
      || launch.claim.run !== options.profile.run || launch.claim.install !== options.install
      || launch.claim.coreDigest !== options.coreDigest || launch.claim.overlayDigest !== options.overlayDigest
      || launch.claim.activation !== activation
      || launch.claim.generation !== generation) {
      return fail('invalid-composition', 'Enhanced assembly requires a fresh matching coordinator boot reference')
    }
    launch.consumed = true
    if (options.enhanced !== undefined && options.providers === undefined) {
      const built = createEnhancedProviders({
        file: {
          enforcement,
          resolveInvocation: fileResolver(options.enhanced.resolveInvocation),
          ...(options.enhanced.applyHunks === undefined ? {} : { applyHunks: options.enhanced.applyHunks }),
          ...(options.enhanced.hooks === undefined ? {} : { hooks: options.enhanced.hooks }),
          ...(options.enhanced.platform === undefined ? {} : { platform: options.enhanced.platform }),
        },
        sandbox: {
          base: options.enhanced.sandboxBase,
          ...(options.enhanced.platform === undefined ? {} : { platform: options.enhanced.platform }),
        },
        boot,
        activation,
        generation,
        artifact: options.artifact,
      })
      if (!built.ok) return built
      enhancedProviders = built.value
      providers = { fs: built.value.fs, sandbox: built.value.sandbox }
      meta = {
        boot: built.value.pair.boot,
        activation: built.value.pair.activation,
        generation: built.value.pair.generation,
        artifact: built.value.pair.artifact,
      }
    } else if (options.providers !== undefined) {
      providers = { fs: options.providers.fs, sandbox: options.providers.sandbox }
      const checked = validateEnhancedPair(providers.fs, providers.sandbox)
      if (!checked.ok) return checked
      if (checked.value.boot !== boot || checked.value.activation !== activation
        || checked.value.generation !== generation || checked.value.artifact !== options.artifact) {
        return fail('provider-brand-mismatch', 'the Enhanced pair belongs to a different launch')
      }
      meta = { boot, activation, generation, artifact: options.artifact }
    } else {
      return fail('invalid-composition', 'Enhanced mode requires either assembled providers or provider options', {
        contract: 'TGT-LOCAL-AUTH',
        scope: 'host',
      })
    }
  } else {
    if (options.providers === undefined) {
      return fail('invalid-composition', 'Native mode requires real native provider references', {
        contract: 'TGT-LOCAL-AUTH',
        scope: 'host',
      })
    }
    providers = { fs: options.providers.fs, sandbox: options.providers.sandbox }
    const checked = validateProviderPair(providers.fs, providers.sandbox)
    if (!checked.ok) return checked
    if (checked.value.kind !== 'native') return fail('invalid-composition', 'Native assembly requires native providers')
  }

  const role = authority?.role ?? options.role ?? 'none'
  let connected = options.authorityConnected ?? authority !== undefined
  let authorityGeneration = options.authorityGeneration ?? authority?.generation ?? ('1' as U64)
  let bindingResult = createRunBinding({
    profile: options.profile,
    hostRun: options.profile.run,
    role,
    install: options.install,
    artifact: options.artifact,
    config: options.config ?? sha256Hex('config:' + options.profile.id),
    connection: options.connection ?? sha256Hex('connection:' + options.profile.id),
    authorityGeneration,
    providers,
    guardIntact: true,
    ...(meta.activation === undefined ? {} : { activation: meta.activation }),
    ...(meta.generation === undefined ? {} : { generation: meta.generation }),
  })
  if (!bindingResult.ok) return bindingResult
  let binding: RunBinding = bindingResult.value
  let expected = { ...meta }
  let desired = options.desired ?? {
    mode: options.mode,
    version: '1' as U64,
    explicit: options.mode === 'enhanced' || options.managed === true,
  }
  let managed = options.managed ?? true
  let activationState: NonNullable<ManagedHostChange['activationState']> = options.activation !== undefined
    ? (options.effective === undefined && options.running === undefined && options.managed === false ? 'absent' : 'active')
    : options.mode === 'enhanced' ? 'active' : managed ? 'active' : 'absent'
  let effective: Mode | null = options.effective === undefined ? options.mode : options.effective
  const defaultRunning = (): LifecycleInput['running'] => {
    if (options.running !== undefined) return options.running
    if (options.mode === 'enhanced') {
      return {
        run: options.profile.run,
        generation: meta.generation ?? ('1' as U64),
        ...(meta.activation === undefined ? {} : { activation: meta.activation }),
        artifact: meta.artifact,
        compositionEpoch: binding.compositionEpoch,
      }
    }
    if (managed && activationState !== 'absent') {
      return {
        run: options.profile.run,
        generation: options.generation ?? ('1' as U64),
        artifact: options.artifact,
        compositionEpoch: binding.compositionEpoch,
        install: options.install,
      }
    }
    return null
  }
  let running: LifecycleInput['running'] = defaultRunning()
  let protection: readonly Protection[] = options.protection ?? []
  let verified: ManagedCapabilityState = options.capabilities ?? {
    context: null,
    capabilityEpoch: binding.capabilityEpoch,
    enabled: [],
  }
  const ticket = options.ticket
  const attested = ticket ? claimEvidence(ticket, {
    mode: options.mode, profile: binding.profile, hostKind: options.hostKind, install: binding.install, artifact: binding.artifact,
    config: binding.config, connection: binding.connection,
  }) : undefined
  if (ticket && (!attested || (options.mode === 'enhanced' && !enhancedProviders) || options.capabilities || options.capabilityCatalog)) {
    return fail('invalid-composition', 'installation evidence is absent, replayed or mixed')
  }
  const candidateEpoch = attested && ticket && options.mode === 'enhanced' && authority && role === 'owner'
    ? ownerEpochs.get(authority.bindOrigin) : undefined
  const remoteEpoch = candidateEpoch && candidateEpoch.epoch.ticket === ticket ? candidateEpoch.epoch : undefined
  const originalBinding = binding
  const sourceCatalog = attested?.catalog ?? options.capabilityCatalog
  const context = attested?.context ?? options.capabilityContext ?? binding.profile.id
  // Retain the original reference only for compatibility checks. Later edits to
  // a caller's catalog or baseline cannot change the installation evidence.
  const evidence = sourceCatalog === undefined ? undefined : structuredClone({
    catalog: sourceCatalog, context,
    ...(options.capabilityBaseline === undefined ? {} : { baseline: options.capabilityBaseline }),
    ...(options.approvedCapabilities === undefined ? {} : { approvedChanges: options.approvedCapabilities }),
  })
  const bindCapabilities = (): CapabilityResolver | undefined => evidence === undefined
    ? undefined : createCapabilityResolver({ ...evidence, binding })
  let capabilityResolver = bindCapabilities()
  let lastObserved = options.lastObserved
  let disposed = false
  let cleanupComplete = false
  let cleanup: Promise<void> | undefined
  let invalidated = false
  let dispatchCheck: (() => boolean) | undefined
  const hostContributions: HostContribution[] = []
  const fenceRestores: Array<() => void> = []
  const retirements: RetirementRecord[] = []
  let nativePlanA: NativePlanA | undefined
  let opsGuard: ManagedOpsGuard | undefined

  const required = [...(attested ? mandatory : options.mandatoryCapabilities ?? [])]
  const authorityLive = options.authorityLive
  const connectionAvailable = () => {
    if (disposed || !connected) return false
    try { return !authorityLive || authorityLive() === true } catch { return false }
  }
  const live = (): LifecycleInput => {
    if (dispatchCheck && !invalidated) {
      try { invalidated = !dispatchCheck() } catch { invalidated = true }
    }
    if (invalidated) remoteEpoch?.change('lost')
    // The mandatory capability projection and the Authority axis describe
    // one synchronous observation. Each call still probes the live connection.
    const approved = attested?.approved()
    const available = connectionAvailable()
    if (attested) {
      // A static certificate cannot stand in for the live dispatch guard.
      const attached = approved && binding === originalBinding && (!!nativePlanA || !!enhancedProviders) && !!dispatchCheck && mountedDispatch.has(hostObject) &&
        !invalidated && !disposed && !retirements.length && available
      verified = { context: attested.digest, capabilityEpoch: originalBinding.capabilityEpoch,
        enabled: attached ? [...mandatory] : [] }
    }
    const missing = required.filter(id => verified.context === null || verified.capabilityEpoch !== binding.capabilityEpoch ||
      !verified.enabled.includes(id))
    const liveRole = authority?.role ?? options.role ?? 'none'
    const liveGeneration = authority?.generation ?? authorityGeneration
    return {
      desired,
      effective,
      guardIntact: binding.guardIntact && !invalidated
        && (meta.boot === undefined || liveBoots.has(meta.boot)),
      expectedRun: binding.hostRun,
      activation: activationState,
      running,
      providers: { fs: providers.fs, sandbox: providers.sandbox },
      protection,
      verified: {
        ...verified, capabilityEpoch: verified.capabilityEpoch ?? binding.capabilityEpoch,
        ...(missing.length ? { missingMandatory: [...new Set([...(verified.missingMandatory ?? []), ...missing])] } : {}),
      },
      authority: {
        role: liveRole,
        gen: liveGeneration,
        connected: available,
      },
      managed,
      ...(activationState === 'pending' ? { pendingRestart: true } : {}),
      ...(expected.boot === undefined ? {} : { expectedBoot: expected.boot }),
      ...(expected.activation === undefined ? {} : { expectedActivation: expected.activation }),
      ...(expected.generation === undefined ? {} : { expectedGeneration: expected.generation }),
      expectedArtifact: expected.artifact,
      compositionEpoch: binding.compositionEpoch,
      ...(lastObserved === undefined ? {} : { lastObserved }),
    }
  }

  const currentState = (): CompositionState => {
    const derived = deriveCompositionState(live())
    if (derived.health === 'invalid-composition') {
      invalidated = true
      remoteEpoch?.change('lost')
    }
    if (derived.effective === null && derived.lastObserved === undefined && effective !== null) {
      lastObserved = { effective, health: derived.health }
    }
    return { ...derived, compositionEpoch: binding.compositionEpoch }
  }

  const callInput = (callOptions: ManagedHostCallOptions = {}, authorization?: ManagedCallInput['authorization'], invocationCall?: Id): ManagedCallInput => ({
    live: live(),
    binding,
    ...(capabilityResolver && sourceCatalog ? {
      boundCapabilities: {
        catalog: sourceCatalog, resolver: capabilityResolver, context,
        ...(attested ? { requirements: attested.requirements } : {}),
        correlation: callOptions.correlation ?? invocationCall ?? randomUUID() as Id,
      },
    } : {}),
    ...(callOptions.stamp === undefined ? {} : { stamp: callOptions.stamp }),
    ...(callOptions.expectation === undefined ? {} : { expectation: callOptions.expectation }),
    ...(callOptions.need === undefined ? {} : { need: callOptions.need }),
    ...(callOptions.catalog === undefined ? {} : { catalog: callOptions.catalog }),
    ...(callOptions.context === undefined ? {} : { context: callOptions.context }),
    ...(callOptions.facts === undefined ? {} : { facts: callOptions.facts }),
    ...(callOptions.probes === undefined ? {} : { probes: callOptions.probes }),
    ...(callOptions.correlation === undefined ? {} : { correlation: callOptions.correlation }),
    ...(authorization === undefined ? {} : { authorization }),
    ...(invocationCall === undefined ? {} : { invocationCall }),
  })

  const gateCall = (callOptions: ManagedHostCallOptions = {}): Result<CompositionState> => {
    const result = gateManagedCall(callInput(callOptions))
    return result.ok ? ok(result.value.state) : result
  }

  const precheck = (callOptions?: ManagedHostCallOptions): Result<CompositionState> => {
    if (disposed) return fail('host-disposed', 'the managed host composition is disposed')
    const input = callInput(callOptions)
    const result = gateManagedCall(input)
    if (result.ok) return ok(result.value.state)
    // A bare health projection has no external operation resolver. Retain
    // the post-resolution check whenever the caller supplied any options.
    if (result.error.code === 'admission-required') {
      return ok(callOptions === undefined ? deriveCompositionState(input.live) : currentState())
    }
    return result
  }

  if (options.mode === 'native' && options.native !== undefined) {
    const nativeFs = providers.fs
    const capability = options.native.capability === 'rc5'
      ? rc5NativeProfile(nativeFs as object)
      : options.native.capability === 'development' || options.native.capability === undefined
        ? developmentNativeProfile(nativeFs as object)
        : options.native.capability
    nativePlanA = createNativePlanA({
      enforcement,
      capability,
      ...(attested && options.native.capability === 'development' && options.native.editDelegate
        ? { editDelegate: options.native.editDelegate } : {}),
      ...(attested && options.native.capability === 'development' && options.native.patchDelegate &&
        options.native.deleteDelegate && options.native.moveDelegate ? {
          patchDelegate: options.native.patchDelegate, deleteDelegate: options.native.deleteDelegate,
          moveDelegate: options.native.moveDelegate,
        } : {}),
      ...(attested && options.native.writeDelegate ? { writeDelegate: options.native.writeDelegate } : {}),
      resolveLive: options.native.resolveLive,
      resolveInvocation: fileResolver(options.native.resolveInvocation),
      verifyDispatch: options.native.verifyDispatch,
      verifyProvider: options.native.verifyProvider ?? (candidate => candidate === nativeFs),
      ...(options.native.platform === undefined ? {} : { platform: options.native.platform }),
      ...(options.native.nowMonoMs === undefined ? {} : { nowMonoMs: options.native.nowMonoMs }),
    })
  }

  const settingsState = (bridge?: ManagedHostBridge): SettingsState => bridge?.settingsState?.() ?? createInitialSettings({
    desiredMode: desired.mode,
    effectiveMode: currentState().effective,
  })

  const makeBridge = (bridge: ManagedHostBridge = {}): HostControlPort => ({
    async rootsView(context) {
      if (bridge.rootsView === undefined) return fail('authority-unavailable', 'the Host has no Registry view provider attached')
      return await bridge.rootsView(context)
    },
    async lifecycleView() {
      return ok(composeLifecycleView(currentState()))
    },
    async settingsView() {
      return ok(createSettingsView(settingsState(bridge)))
    },
    ...(bridge.refresh === undefined ? {} : { refresh: bridge.refresh }),
    ...(bridge.action === undefined ? {} : { action: bridge.action }),
    ...(bridge.reveal === undefined ? {} : { reveal: bridge.reveal }),
    ...(bridge.chooseDirectory === undefined ? {} : { chooseDirectory: bridge.chooseDirectory }),
     ...(bridge.requestRestart === undefined ? {} : { requestRestart: bridge.requestRestart }),
     ...(bridge.featureRequest === undefined ? {} : { featureRequest: bridge.featureRequest }),
     ...(bridge.protectedRequest === undefined ? {} : { protectedRequest: bridge.protectedRequest }),
   })

  const createContribution = (kind: HostKind, bridge: ManagedHostBridge = {}): HostContribution => {
    const merged: ManagedHostBridge = { ...(options.bridge ?? {}), ...bridge }
    const base = {
      kernelTrusted: merged.kernelTrusted === true && !disposed && retirements.length === 0,
      run: options.profile.run,
      sessions: merged.sessions ?? (() => []),
      port: makeBridge(merged),
      ...(merged.interactionProvider === undefined ? {} : { interactionProvider: merged.interactionProvider }),
    }
    const contribution = kind === 'web'
      ? createWebHost(base)
      : kind === 'desktop'
        ? createDesktopHost({
            ...base,
            ...(merged.windowId === undefined ? {} : { windowId: merged.windowId }),
            ...(merged.nativeProbes === undefined ? {} : { nativeProbes: merged.nativeProbes }),
          })
        : kind === 'tui'
          ? createTuiHost({
              ...base,
              execute: merged.execute ?? (async () => fail('invalid-arguments', 'no TUI command executor is attached')),
            })
          : createCommandsHost({
              ...base,
              execute: merged.execute ?? (async () => fail('invalid-arguments', 'no command executor is attached')),
            })
    hostContributions.push(contribution)
    return contribution
  }

  async function runManaged<T>(
    invocation: Invocation,
    budget: Budget,
    body: (handle: Opaque) => Task<T>,
    callOptions: ManagedHostCallOptions = {},
  ): Task<T> {
    if (attested && invocation.tool !== callOptions.need?.operation) {
      return fail('capability-condition-unavailable', 'tool does not match the installed requirement')
    }
    const selected = capabilityResolver
    const request = { ...callOptions, correlation: invocation.call }
    const preview = precheck(request)
    if (!preview.ok) return fail(preview.error.code, preview.error.message, preview.error) as Result<T>
    if (selected && !request.need) {
      return fail('capability-condition-unavailable', 'the bound Host requires operation capabilities')
    }
    const before = precheck()
    if (!before.ok) return before
    return await operations.withOperation(invocation, budget, async handle => {
      const view = enforcement.assertActive(handle)
      if (selected !== capabilityResolver) return fail('stale-composition', 'capability binding changed during admission')
      const post = gateManagedCall(callInput(request, view.admission, invocation.call))
      if (!post.ok) return fail(post.error.code, post.error.message, post.error) as Result<T>
      return await body(handle)
    })
  }

  const hostObject: ManagedHost = {
    ...(authority === undefined ? {} : { authority }),
    profile: options.profile,
    hostKind: options.hostKind,
    get binding() { return binding },
    enforcement,
    get providers() { return providers },
    ...(enhancedProviders === undefined ? {} : {
      get enhanced() { return enhancedProviders },
    }),
    ...(nativePlanA === undefined ? {} : {
      get nativePlanA() { return nativePlanA },
    }),
    get capabilityResolver() { return capabilityResolver },
    currentState,
    lifecycleView: () => composeLifecycleView(currentState()),
    settingsView: () => createSettingsView(settingsState(options.bridge)),
    gateCall,
    precheck,
    canOffer(operation, facts) {
      const need = attested?.requirements.find(row => row.operation === operation)
      return !!need && precheck({ need, facts }).ok
    },
    // An installed Host admits calls only from its own private composition.
    // A public caller cannot turn an approved row and self-reported facts into A.
    runManaged: attested ? async (invocation, _budget, _body, callOptions = {}) => {
      if (invocation.tool === callOptions.need?.operation) {
        const checked = precheck({ ...callOptions, correlation: invocation.call })
        if (!checked.ok) return checked
      }
      return fail('capability-condition-unavailable', 'a live installed operation binding is required')
    } : runManaged,
    bindDispatch(check) {
      if (dispatchCheck || disposed || invalidated) return fail('invalid-composition', 'dispatch cannot be rebound')
      dispatchCheck = check
      return ok(() => {
        invalidated = true
        dispatchCheck = undefined
        remoteEpoch?.change('lost')
      })
    },
     ownDispatch(close) { fenceRestores.push(close) },
     setAuthorityConnected(next) {
       connected = next
       if (!next) remoteEpoch?.change('lost')
     },
     async confirmFeaturePlan(request) {
       const provider = options.bridge?.confirmFeaturePlan
       if (provider === undefined) {
         return fail('confirmation-required', 'the Host has no trusted plan confirmation provider')
       }
       try {
         return await provider(request)
       } catch {
         return fail('host-request-failed', 'the Host plan confirmation failed')
       }
     },
     bindOpsGuard(guard) {
       opsGuard = guard
       return () => {
         if (opsGuard === guard) opsGuard = undefined
       }
     },
     opsDispatchGuard: () => opsGuard,
    applyChange(change) {
      if (disposed || retirements.length > 0) return fail('host-disposed', 'the HostRun has ended')
      if (currentState().health === 'invalid-composition') {
        return fail('invalid-composition', 'recovery requires a new HostRun')
      }
      const previousBinding = binding
      const previousExpected = expected
      const nextProviders = change.providers === undefined ? providers : { fs: change.providers.fs, sandbox: change.providers.sandbox }
      const nextExpected: typeof expected = {
        ...previousExpected,
        ...(change.boot === undefined ? {} : { boot: change.boot }),
        ...(change.activation === undefined ? {} : { activation: change.activation }),
        ...(change.generation === undefined ? {} : { generation: change.generation }),
        ...(change.artifact === undefined ? {} : { artifact: change.artifact }),
      }
      const nextAuthorityGeneration = change.authorityGeneration ?? authorityGeneration
      const next = createRunBinding({
        profile: options.profile,
        hostRun: options.profile.run,
        role: authority?.role ?? options.role ?? 'none',
        install: change.install ?? previousBinding.install,
        artifact: nextExpected.artifact,
        config: change.config ?? previousBinding.config,
        connection: change.connection ?? previousBinding.connection,
        authorityGeneration: authority?.generation ?? nextAuthorityGeneration,
        providers: nextProviders,
        guardIntact: change.guardIntact ?? previousBinding.guardIntact,
        ...(nextExpected.activation === undefined ? {} : { activation: nextExpected.activation }),
        ...(nextExpected.generation === undefined ? {} : { generation: nextExpected.generation }),
      }, previousBinding)
      if (!next.ok) return next
      if (providers.fs !== nextProviders.fs || providers.sandbox !== nextProviders.sandbox) invalidated = true
      providers = nextProviders
      expected = nextExpected
      authorityGeneration = nextAuthorityGeneration
      if (change.authorityConnected !== undefined) connected = change.authorityConnected
      if (change.desired !== undefined) desired = change.desired
      if (change.effective !== undefined) effective = change.effective
      if (change.activationState !== undefined) activationState = change.activationState
      if (change.running !== undefined) running = change.running
      if (change.protection !== undefined) protection = change.protection
      if (change.capabilities !== undefined) verified = change.capabilities
      if (change.managed !== undefined) managed = change.managed
      capabilityResolver?.invalidate('binding-change')
      binding = next.value
      remoteEpoch?.change('lost')
      capabilityResolver = bindCapabilities()
      currentState()
      return ok(binding)
    },
    host(kind = options.hostKind, bridge = {}) {
      return createContribution(kind, bridge)
    },
    createProcessFence(fenceOptions) {
      return createProcessFence({ ...fenceOptions, enforcement })
    },
    installProcessFence(host, fenceOptions) {
      const installed = installProcessFence(host, { ...fenceOptions, enforcement })
      const restore = installed.restore
      fenceRestores.push(restore)
      return {
        fence: installed.fence,
        restore() {
          restore()
          const index = fenceRestores.indexOf(restore)
          if (index !== -1) fenceRestores.splice(index, 1)
        },
      }
    },
    retire(request) {
      const record = evaluateRetirement(request)
      retirements.push(record)
      capabilityResolver?.invalidate('binding-change')
      activationState = 'inert'
      effective = null
      running = null
      protection = protection.map(row => ({
        ...row,
        state: record.status === 'retired' ? 'inactive' as const : 'unknown' as const,
        ...(record.status === 'retired' ? {} : { reason: 'retirement-incomplete' }),
      }))
      return record
    },
    coldRecover(input) {
      return evaluateColdRecovery({ ...input, healthyAssembly: input.healthyAssembly && currentState().ready })
    },
    dispose() {
      if (cleanup) return cleanup
      disposed = true
      activationState = 'inert'
      effective = null
      running = null
      cleanup = Promise.resolve().then(async () => {
        const failures: unknown[] = []
        try { capabilityResolver?.invalidate('binding-change') } catch (error) { failures.push(error) }
        // disposed blocks new admissions synchronously. Keep both the
        // refusal hooks and process services until DSH has delivered the
        // outstanding batches and the provider has confirmed range exit.
        const drain = bashDrains.get(hostObject)
        if (drain) {
          bashDrains.delete(hostObject)
          try { await drain() } catch (error) { failures.push(error) }
        }
        for (const restore of fenceRestores.splice(0).reverse()) {
          try { restore() } catch (error) { failures.push(error) }
        }
        for (const host of hostContributions.splice(0).reverse()) {
          try { await host.dispose() } catch (error) { failures.push(error) }
        }
        if (failures.length) throw new AggregateError(failures, 'managed Host cleanup incomplete')
        cleanupComplete = true
      })
      remoteEpoch?.change('lost')
      return cleanup
    },
  }
  if (!ticket && !attested && authority && role === 'owner' && options.mode === 'native' &&
    !options.capabilities && !capabilityResolver && !nativePlanA && !enhancedProviders &&
    required.length === mandatory.length && mandatory.every(id => required.includes(id))) {
    const initial = verified
    const digest = sha256Hex(canonicalJson(originalBinding))
    const signal = options.budget.signal
    inactiveOwners.set(hostObject, { original: originalBinding, signal, closed() {
      return signal.aborted && disposed && cleanupComplete && binding === originalBinding &&
        digest === sha256Hex(canonicalJson(binding)) && !mountedDispatch.has(hostObject) &&
        !dispatchCheck && !invalidated && !retirements.length && !fenceRestores.length && !hostContributions.length &&
        !capabilityResolver && verified === initial && verified.context === null && !verified.enabled.length &&
        running === null && activationState === 'inert' && effective === null
    } })
  }
  if (attested && ticket) {
    const resolver = capabilityResolver
    const requireNeed = resolver?.require
    // This private check consumes only the verdict. The installed row is
    // frozen and the resolver operates on cloned data without outside probes.
    // Do not build a second display state or retain a verdict for another turn.
    const checkNeed = (need: CapabilityNeed) => {
      if (disposed || !resolver || resolver !== capabilityResolver || resolver.require !== requireNeed ||
        hostObject.precheck !== precheck || !attested.requirements.includes(need)) return false
      const result = gateManagedCall(callInput({ need }))
      return !result.ok && result.error.code === 'admission-required' &&
        !disposed && resolver === capabilityResolver && resolver.require === requireNeed
    }
    certifiedDispatch.set(hostObject, Object.freeze({
      requirements: attested.requirements, release: attested.release, run: runManaged, checkNeed,
      ops: () => supervisedOps.get(hostObject),
    }))
    requireFeatureAdmission(hostObject)
    attested.attach(hostObject)
    const digest = sha256Hex(canonicalJson(originalBinding))
    const phase = () => {
      if (binding !== originalBinding || sha256Hex(canonicalJson(binding)) !== digest || !process.connected) return
      if (!disposed) return attested.approved() && mountedDispatch.has(hostObject) && !invalidated ? 'serving' : undefined
      if (cleanupComplete && !mountedDispatch.has(hostObject) && !ticket.supervised() &&
        running === null && activationState === 'inert' && effective === null) {
        return 'disposed'
      }
    }
    if (remoteEpoch && candidateEpoch) {
      const { facade, bind, read, admit } = candidateEpoch
      // Recheck both sides of the projection even on a reader checkpoint
      // where no new metadata lease is being acquired.
      remoteEpoch.checkPorts = () => {
        try {
          if (authority && hostObject.authority === authority && authority.bindOrigin === bind &&
            facade.bindOrigin === bind && facade.readRemoteGrants === read && facade.admitSsh === admit &&
            ownerEpochs.get(bind) === candidateEpoch) return
        } catch { /* inaccessible ports lose their evidence */ }
        remoteEpoch.change('lost')
      }
      remoteEpoch.checkPorts()
    }
    supervisedDispatch.set(ticket, {
      binding: originalBinding, digest, phase, precheck,
      ...(remoteEpoch ? { withdrawRemote: () => remoteEpoch.change('lost'), remoteEpoch() {
        remoteEpoch.checkPorts?.()
        if (!connectionAvailable() || effective !== 'enhanced') return undefined
        return remoteEpoch.signal()
      } } : {}),
      matches(request) {
        const runtime = request.runtime
        const state = currentState()
        return phase() === 'serving' && state.ready && request.binding === digest && runtime.mode === state.effective &&
          runtime.run === originalBinding.hostRun && runtime.install === originalBinding.install &&
          runtime.bindingEpoch === originalBinding.profile.bindingEpoch && runtime.composition === originalBinding.compositionHash &&
          runtime.compositionEpoch === originalBinding.compositionEpoch && runtime.capabilityEpoch === originalBinding.capabilityEpoch &&
          runtime.capabilities === sha256Hex(canonicalJson(state.verified))
      },
    })
  }
  transitionChecks.set(hostObject, (origin, enteringFull) => {
    const matches = (ref: OriginRef) => ref.hostRun === origin.hostRun &&
      ref.session === origin.session && ref.epoch === origin.epoch
    if (!protection.some(row => row.state !== 'inactive' && row.state !== 'pending' && matches(row.origin)) &&
        !Array.from(restrictions).some(matches)) return ok(true)
    const veto = () => fail<never>('session-full-veto', 'session protection cannot be maintained in Full')
    try {
      if (!enteringFull()) return ok(true)
      const need = attested?.requirements.find(row => row.operation === 'protect.transition')
      const facts = { 'targets.pinned': true, 'target.unrestricted': true }
      if (origin.hostRun !== originalBinding.hostRun || !need || !precheck({ need, facts }).ok) return veto()
      const caps = capabilityResolver?.narrow({ facts })
      return caps?.ok && caps.value.has('grant.deny.full' as CapabilityId) &&
        caps.value.has('home.protect.full' as CapabilityId) ? ok(true) : veto()
    } catch { return veto() }
  })
  return ok(hostObject)
}

/** Parse a settings field through the shared Host settings validation. */
export function editManagedSettings(state: SettingsState, key: string, value: unknown, rawPatch?: unknown): Result<SettingsState> {
  if (rawPatch !== undefined) {
    const applied = applySettingsPatch(state, rawPatch)
    return applied.ok ? ok(applied.value.state) : applied
  }
  const validated = validateSettingsField(key, value)
  if (!validated.ok) return validated
  const applied = applySettingsPatch(state, {
    baseVersion: state.version,
    values: { [key]: validated.value },
  })
  return applied.ok ? ok(applied.value.state) : applied
}

/** Structural subset shared by both supported DSH dispatch generations. */
export async function authorizeNativeDispatch(ticket: ReturnType<typeof issueEvidence>, host: ManagedHost) {
  if (!mountedDispatch.has(host) || !host.nativePlanA) throw new Error('invalid-composition')
  await authorizeLaunch(ticket, host)
}

export async function authorizeEnhancedDispatch(ticket: ReturnType<typeof issueEvidence>, host: ManagedHost) {
  if (!mountedDispatch.has(host) || !host.enhanced || host.nativePlanA ||
    !validateEnhancedPair(host.providers.fs, host.providers.sandbox).ok) throw new Error('invalid-composition')
  await authorizeLaunch(ticket, host)
}

const certifiedDispatch = new WeakMap<ManagedHost, InstalledDispatch>()
const supervisedOps = new WeakMap<ManagedHost, ManagedOpsSource>()
const supervisedCompositions = new WeakMap<ManagedHost, FeatureComposition>()
const boundFileReaders = new WeakSet<ManagedHost>()

/** Only the approved, installed Host can bind its composition to the
 * private tool path. Retirement cannot be followed by a second attachment. */
export function attachSupervisedOps(
  ticket: ReturnType<typeof issueEvidence>, host: ManagedHost, composition: FeatureComposition,
  live: () => boolean, observe: ManagedOpsSource['observe'],
): Result<true> {
  const dispatch = supervisedDispatch.get(ticket)
  const guard = host.opsDispatchGuard()
  if (!dispatch || !guard || !certifiedDispatch.has(host) || supervisedOps.has(host) ||
    !matchesEvidence(ticket, host) || dispatch.binding !== host.binding || dispatch.phase() !== 'serving') {
    return fail('authority-unavailable', 'the installed OPS composition is unavailable')
  }
  const { ops: feature, gate } = composition
  const guardMethod = feature.runGuarded
  const gateMethod = gate.run
  const source: ManagedOpsSource = Object.freeze({
    feature, guard, gate, observe,
    current: () => !composition.disposed && composition.ops === feature && composition.gate === gate &&
      feature.runGuarded === guardMethod && gate.run === gateMethod && host.opsDispatchGuard() === guard &&
      supervisedDispatch.get(ticket) === dispatch && matchesEvidence(ticket, host) &&
      dispatch.binding === host.binding && dispatch.phase() === 'serving' && live(),
  })
  supervisedOps.set(host, source)
  supervisedCompositions.set(host, composition)
  host.ownDispatch(() => { supervisedOps.delete(host); supervisedCompositions.delete(host) })
  return ok(true)
}

/** Only the original supervised Host exposes a narrow Files and Skills port. It
 * returns the port or undefined and never hands the raw run to a caller. */
export function supervisedFiles(
  ticket: ReturnType<typeof issueEvidence>,
  host: ManagedHost,
  composition: FeatureComposition,
  resolve: Parameters<typeof managedFiles>[4],
  observe: Parameters<typeof managedFiles>[5],
): ReturnType<typeof managedFiles> | undefined {
  const dispatch = supervisedDispatch.get(ticket)
  const certified = certifiedDispatch.get(host)
  const ops = supervisedOps.get(host)
  if (!dispatch || !certified || !ops || supervisedCompositions.get(host) !== composition ||
    composition.gate !== ops.gate || composition.managedHost !== host || supervisedOps.get(host) !== ops ||
    boundFileReaders.has(host) ||
    !matchesEvidence(ticket, host) || dispatch.binding !== host.binding || dispatch.phase() !== 'serving') {
    return undefined
  }
  boundFileReaders.add(host)
  const serving = () => supervisedDispatch.get(ticket) === dispatch && certifiedDispatch.get(host) === certified &&
    !!ops && supervisedCompositions.get(host) === composition && composition.gate === ops.gate &&
    composition.managedHost === host && supervisedOps.get(host) === ops &&
    matchesEvidence(ticket, host) &&
    dispatch.binding === host.binding && dispatch.phase() === 'serving'
  const epoch = dispatch.remoteEpoch
  const remoteEpoch = epoch && (() => {
    try {
      const signal = serving() && epoch()
      if (signal && !signal.aborted) return signal
    } catch { /* lost evidence is terminal */ }
    dispatch.withdrawRemote?.()
    return undefined
  })
  attachContextReads(host, composition, certified, serving, resolve, observe)
  return managedFiles(host, composition, certified, serving, resolve, observe, remoteEpoch)
}

const boundWorktreeReaders = new WeakSet<ManagedHost>()

export type { ReminderRequest, ReminderView } from '@dsh-plugin-multi-root-workspace/authority/owner'

export function bindManagedReminders(host: AuthorityHost, discovery: SupervisedWorktreeDiscovery,
  consume: ReminderConsumer, translate: TranslateReminderOrigin): boolean {
  const peer = reminderPeers.get(host)
  return !!peer && attachReminders(discovery, host, peer, consume, translate)
}

export type { SupervisedWorktreeDiscovery } from './internal/managed-worktrees.ts'

/** Both supervised roles may discover after Files binding. Only the Owner
 * can obtain an add guard. The raw dispatch stays private. */
export function supervisedWorktreeDiscovery(
  ticket: ReturnType<typeof issueEvidence>,
  host: ManagedHost,
  composition: FeatureComposition,
  resolve: Parameters<typeof managedFiles>[4],
  observe: Parameters<typeof managedFiles>[5],
): SupervisedWorktreeDiscovery | undefined {
  const dispatch = supervisedDispatch.get(ticket)
  const certified = certifiedDispatch.get(host)
  const ops = supervisedOps.get(host)
  if (!dispatch || !certified || !ops || !boundFileReaders.has(host) ||
    (host.binding.role !== 'owner' && host.binding.role !== 'follower') || boundWorktreeReaders.has(host)) {
    return undefined
  }
  const serving = () => supervisedDispatch.get(ticket) === dispatch && certifiedDispatch.get(host) === certified &&
    supervisedCompositions.get(host) === composition && composition.gate === ops.gate &&
    composition.managedHost === host && supervisedOps.get(host) === ops &&
    matchesEvidence(ticket, host) &&
    dispatch.binding === host.binding && dispatch.phase() === 'serving'
  if (!serving()) return undefined
  boundWorktreeReaders.add(host)
  return managedWorktreeDiscovery(host, composition, certified, serving, resolve, observe)
}

// Reserve only for an original, still-serving Host. The remote adapter
// receives no allocator, installation ticket or authority result.
export function reserveSupervisedSshCall(ticket: ReturnType<typeof issueEvidence>, host: ManagedHost, name: Id): Result<Id> {
  const source = supervisedSshSource(ticket, host, supervisedDispatch.get(ticket), certifiedDispatch.get(host))
  return source.ok ? dispatchCallId(host, name) : source
}

/** Internal read-only prerequisite for the original supervisor. No authority
 * result or invocation is issued here. A display offer is insufficient. */
export function requireSupervisedSsh(
  ticket: ReturnType<typeof issueEvidence>, host: ManagedHost, invocation: 'attach' | Invocation,
): Result<true> {
  const source = supervisedSshSource(ticket, host, supervisedDispatch.get(ticket), certifiedDispatch.get(host))
  if (!source.ok) return source
  const { requirements, precheck } = source.value
  if (invocation === 'attach') {
    const checked = precheck()
    return checked.ok ? ok(true) : checked
  }
  const { tool, kind } = invocation
  if (host.binding.hostRun !== invocation.origin.hostRun || invocation.env.kind !== 'ssh' || invocation.targets.length || !(
    (tool === 'remote_list' && kind === 'list') || (tool === 'remote_search' && kind === 'search') ||
    (tool === 'remote_preview' && kind === 'preview') || (tool === 'remote_download' && kind === 'read') ||
    (tool === 'remote_bash' && kind === 'execute') ||
    (tool === 'remote_copy' && (kind === 'transfer' || kind === 'read')))) {
    return fail('capability-unsupported', 'unsupported SSH operation')
  }
  // All seven intents need the actual selected B or C backend on Windows.
  // No trusted selector is attached yet. Never infer it from an OS or tool.
  if (sshHostPlatform() === 'win32') {
    return fail('capability-condition-unavailable', 'the verified Windows SSH initiator is unavailable')
  }
  const need = requirements.find(row => row.operation === tool)
  if (!need) return fail('capability-condition-unavailable', 'the installed SSH requirement is unavailable')
  const checked = precheck({ need, correlation: invocation.call })
  return checked.ok ? ok(true) : checked
}
const bashDrains = new WeakMap<ManagedHost, () => Promise<void>>()
const mountedDispatch = new WeakSet<ManagedHost>()
export type DispatchExecution = Readonly<{ name: string; callId: string; environment?: unknown; agent?: unknown; arguments?: unknown }>
export type DispatchPort = {
  tools: { guard(callback: (exec: DispatchExecution) => string | undefined): () => void }
  on(name: 'tools/execute', callback: (exec: DispatchExecution, next: () => Promise<unknown>) => Promise<unknown>, options: { global: true }): () => void
}
export type DispatchBinding = {
  /** HostRun-owned context independent of the replaceable provider graph. */
  hostContext: DispatchPort
  installation: () => InstallationInput
  /** Return the current unwrapped services, not a cached registration snapshot. */
  services(): { fs: unknown; sandbox: unknown; tools: object }
  native: { fs: Function; sandbox: Function }
  catalog?: CapabilityCatalog
  context?: Id
  drainBash?(): Promise<void>
  boundBash?(exec: DispatchExecution): boolean
  preserveRead?(exec: DispatchExecution): boolean
  prepare?(exec: DispatchExecution): Promise<void>
  around?(exec: DispatchExecution, body: () => Promise<unknown>, current: () => boolean): Promise<unknown>
  resolve(exec: DispatchExecution): Result<{
    invocation: Invocation
    budget: Budget
    need?: CapabilityNeed
    facts: NonNullable<ManagedHostCallOptions['facts']>
  }>
}

/** Install before publishing the contribution. No tool definition is registered here. */
export function mountManagedDispatch(host: ManagedHost, port: DispatchBinding): Result<() => void> {
  const { hostContext: ctx } = port
  const installed = certifiedDispatch.get(host)
  if (installed ? (port.catalog !== undefined || port.context !== undefined) : (!port.catalog || !port.context)) {
    return fail('stale-composition', 'dispatch must use the installed capability source')
  }
  // Retain prototype methods and their original receiver. A different adapter
  // cannot take over a mounted Host by replacing callbacks on the same object.
  const { services, installation, resolve, prepare, around, boundBash, drainBash, preserveRead, catalog, context } = port
  if (typeof services !== 'function' || typeof installation !== 'function' || typeof resolve !== 'function' ||
    (!!boundBash !== !!drainBash || (drainBash && typeof drainBash !== 'function')) ||
    (installed && (typeof prepare !== 'function' || typeof around !== 'function'))) {
    return fail('native-contract-unsupported', 'the dispatch adapter is incomplete')
  }
  const { tools } = port.services()
  const { fs, sandbox } = port.native
  const release = classifyInstallationVersions(port.installation())
  if (release.verdict !== 'supported' || (installed && release.release !== installed.release) ||
    typeof ctx.tools.guard !== 'function') {
    return fail('native-contract-unsupported', 'the loaded tool runtime lacks a verified guard')
  }
  const verify = () => {
    if (port.services !== services || port.installation !== installation || port.hostContext !== ctx ||
      port.resolve !== resolve || port.prepare !== prepare || port.around !== around || port.boundBash !== boundBash ||
      port.drainBash !== drainBash || port.preserveRead !== preserveRead ||
      port.native.fs !== fs || port.native.sandbox !== sandbox || port.catalog !== catalog || port.context !== context) return false
    const live = port.services()
    const current = classifyInstallationVersions(port.installation())
    if (current.verdict !== 'supported' || current.release !== release.release
      || live.tools !== tools || live.fs !== host.providers.fs || live.sandbox !== host.providers.sandbox) return false
    return host.enhanced !== undefined || host.binding.providers.fs.branded === true
      ? validateEnhancedPair(live.fs, live.sandbox).ok
      : live.fs instanceof port.native.fs && live.sandbox instanceof port.native.sandbox
  }
  if (!verify()) return fail('invalid-composition', 'live services do not match the expected installation')
  const bound = host.bindDispatch(verify)
  if (!bound.ok) return bound
  const handlers = dispatchHandlers(host, port, installed)
  const removers: Array<() => void> = []
  const close = () => {
    mountedDispatch.delete(host)
    const failures: unknown[] = []
    for (const remove of [bound.value, ...removers.splice(0).reverse()]) {
      try { remove() } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, 'dispatch cleanup incomplete')
  }
  try {
    removers.push(ctx.tools.guard(handlers.guard))
    removers.push(ctx.on('tools/execute', handlers.execute, { global: true }))
    if (installed && drainBash) bashDrains.set(host, () => drainBash.call(port))
    mountedDispatch.add(host)
    host.ownDispatch(close)
    // Provider scope withdrawal invalidates the run but must not remove the
    // refusal hooks while upstream tools can still dispatch on this Host.
    return ok(bound.value)
  } catch {
    close()
    return fail('invalid-composition', 'could not install both tool dispatch hooks')
  }
}

export {
  CERTIFICATION_ARTIFACTS,
  CERTIFICATION_SCHEMA,
  CertificationError,
  assessCertificationCoverage,
  certificationDigest,
  certificationRequirementKey,
  createCertificationRecord,
  normalizeCertificationVersion,
  sealCertificationRecord,
  verifyCertificationRecord,
  type CertificationArchive,
  type CertificationArtifact,
  type CertificationArtifactName,
  type CertificationBuild,
  type CertificationCheck,
  type CertificationCheckKind,
  type CertificationCoverageOptions,
  type CertificationCoverageRequirement,
  type CertificationEnvironment,
  type CertificationHost,
  type CertificationMode,
  type CertificationPlatform,
  type CertificationRecord,
  type CertificationRecordInput,
  type CertificationStatus,
  type CertificationTarget,
  type CertificationVerdict,
  type CertificationVerificationOptions,
} from './internal/certification.ts'

export {
  createFeatureComposition,
  type FeatureComposition,
  type FeatureCompositionOptions,
  type FeatureFilesOptions,
  type FeatureContextOptions,
  type FeatureWorktreeOptions,
  type FeatureReviewOptions,
  type FeatureOpsOptions,
  type FeatureRemoteOptions,
} from './internal/feature-composition.ts'
