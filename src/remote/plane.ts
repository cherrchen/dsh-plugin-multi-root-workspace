/**
 * The remote control plane: deployment manifest, remote grant domain, the
 * remote-2 listener/client, and the owner-side admission evaluation. One
 * object owned by `MultiRootRegistry`; it shares the registry's lease,
 * medium, and operation queue but never the v1 records.
 */
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { openAuthorityStorage } from '../compat/authority-storage.ts'
import type { storeIdentity } from '../authority/native.ts'
import type {
  AdmittedLocalRoot, AdmittedRemoteEndpoint, RemoteAdmission, RemoteEndpointRef, RemoteEndpointVerifier,
  RemoteGrant, RemotePurpose, RemoteSnapshotReply, RemoteStatus,
} from './contract.ts'
import { RemoteAdmissionError } from './contract.ts'
import { bindingDigest, environmentDigest, type loadDeploymentManifest, ManifestError, type DeploymentManifest } from './manifest.ts'
import { sameInitiatorIdentity, type WindowsInitiatorIdentity } from './initiator/identity.ts'
import { effectiveWslRuntimeRows, resolveWindowsInitiator, type WslRuntimePaths } from './initiator/windows-selection.ts'
import { loadWindowsBridgeDeployments, type WslDeploymentRecord } from './personal/windows-bridge-deployment.ts'
import { loadWindowsInitiatorSelection } from './personal/windows-initiator-selection.ts'
import { prepareWindowsPersonalStore } from './personal/windows-store-migration.ts'
import type { SshInitiatorBackend, SshInitiatorRuntime } from './initiator/contract.ts'
import type { SshCapability } from '../compat/dsh-version.ts'
import { loadPersonalManifest, loadWindowsPersonalConfigForSnapshot, type PersonalManifest } from './personal/config.ts'
import { findBinding, grantState, remoteDomainSpec, REMOTE_TABLE_NAME, type PersistedRemoteGrants } from './records.ts'
import { RemoteClient, RemoteServer, type RemoteRequestTimeouts } from './protocol.ts'

/** The three SSH custody modes (ADR-0049). */
export type RemoteMode = 'personal' | 'team' | 'hardened'

export interface RemoteConfig {
  readonly enabled?: boolean
  /** Initial custody mode; the live value always comes through configure(). */
  readonly mode?: RemoteMode
  readonly manifestPath?: string
  /** Personal-mode config file (user-owned); also enables personal mode. */
  readonly personalPath?: string
  /** Windows only: the previous default personal-config path, a migration source. */
  readonly legacyPersonalPath?: string
  /** Personal-mode credential root (0700, user-owned). */
  readonly credentialRoot?: string
  /**
   * Trusted per-distribution WSL Node/OpenSSH overrides, keyed by the exact
   * distribution name. Candidates are never saved to the sidecar; there is
   * no default distribution, profile, or PATH lookup.
   */
  readonly wslRuntimePaths?: Readonly<Record<string, WslRuntimePaths>>
}

/** One live re-evaluation of the plane (ADR-0049 §5). */
export interface RemoteLiveConfig {
  readonly enabled: boolean
  readonly mode: RemoteMode
  /** Live override for the manifest path; falls back to the row's. */
  readonly manifestPath?: string | undefined
  /** Host-resolved personal initiator identity; absence preserves POSIX. */
  readonly initiator?: WindowsInitiatorIdentity | undefined
}

export type WindowsManagedToolProofs = ReadonlyMap<string, () => string>

type Medium = ReturnType<typeof storeIdentity>

function remoteAuthorizationFingerprint(key: string, purpose: RemotePurpose, endpoints: readonly AdmittedRemoteEndpoint[], linkStamps: ReadonlyMap<string, string>): string {
  const identities = endpoints.map(endpoint => {
    const local = endpoint.localRoot
    if (local !== null) return [endpoint.environmentId, endpoint.rootId, local.path, local.access, local.incarnation]
    const stamp = linkStamps.get(endpoint.environmentId)
    return [endpoint.environmentId, endpoint.rootId, endpoint.incarnation, endpoint.bindingDigest, endpoint.verifiedTarget, ...(stamp === undefined ? [] : [stamp])]
  })
  return createHash('sha256').update(JSON.stringify([key, purpose, identities])).digest('hex')
}

/** Evaluate the row config once at construction; failures map to a remote-only state. */
export class RemoteControlPlane {
  /** The live switch; `remoteEnvironments.enabled` is only its initial value. */
  enabled: boolean
  /** The live custody mode (ADR-0049); personal is the default. */
  mode: RemoteMode = 'personal'
  /** The validated deployment manifest; undefined unless remote is enabled and valid. */
  manifest: DeploymentManifest | undefined
  manifestDigest: string | undefined
  /** The live manifest-path override in effect (for the same-config check). */
  liveManifestPath: string | undefined
  /** Personal mode: the config revision and file identity we loaded. */
  personalRevision = 0
  private personalSnapshot: PersonalManifest | undefined
  private liveInitiator: WindowsInitiatorIdentity | undefined
  /**
   * Windows only: the configure() generation token. A queued resolution
   * checks it at start, during the sidecar-read observation, and after every
   * await — a newer configure never resurrects an older refresh.
   */
  private windowsConfiguration = {}
  /** The sidecar selection revision the published initiator was resolved from. */
  private windowsRevision: number | undefined
  /** Serializes async Windows initiator resolutions (probes never overlap). */
  private windowsRefreshChain = Promise.resolve()
  private windowsBridge: { readonly runtime: SshInitiatorRuntime; readonly fingerprint: string } | undefined
  private windowsFollowerAttempt: object | undefined
  private windowsOwner: {
    readonly binding: object
    readonly generation: object
    readonly ctx: Context
    readonly medium: Medium
    readonly epoch: string
    readonly dispatch: (method: string, args: unknown[], manifestDigest?: string, signal?: AbortSignal) => Promise<unknown>
    readonly ownsV1: () => boolean
  } | undefined
  private windowsOwnerGeneration = {}
  private windowsOwnerChain: Promise<void> = Promise.resolve()
  private state: RemoteStatus
  private domain: { close(): Promise<void> } | undefined
  private table: KvTable<string, PersistedRemoteGrants> | undefined
  private server: RemoteServer | undefined
  client: RemoteClient | undefined
  private revision = 0
  verifier: RemoteEndpointVerifier | undefined
  /** Test hook: overrides for the remote-2 client's per-method request budgets. */
  requestTimeouts: RemoteRequestTimeouts | undefined

  constructor(
    private readonly config: RemoteConfig | undefined,
    private readonly logger: { debug?(message: string): unknown; warn(message: string): unknown },
    private readonly loadDeploymentForTesting?: typeof loadDeploymentManifest,
    private readonly windowsBridgeFactory?: (options: {
      readonly facts: import('./initiator/wsl-runtime.ts').WslRuntimeFacts
      readonly pin: import('./initiator/wsl-deployment.ts').WslBridgePin
      readonly logger: { debug(message: string): void; warn(message: string): void }
      readonly onLoss?: () => void
    }) => SshInitiatorBackend,
    private readonly windowsOpenSshFactory?: (options: {
      readonly manifest: DeploymentManifest | undefined
      readonly logger: { debug(message: string): void; warn(message: string): void }
      readonly initiator: Extract<WindowsInitiatorIdentity, { kind: 'windows-openssh' }>
      readonly gate?: SshCapability
    }) => SshInitiatorBackend,
    private readonly windowsSshGate?: () => SshCapability | undefined,
  ) {
    this.state = { state: 'disabled' }
    this.enabled = false
    this.configure({ enabled: config?.enabled === true, mode: this.profileMode() })
  }

  private profileMode(): RemoteMode {
    const mode = this.config?.mode
    if (mode !== undefined) return mode
    return this.config?.manifestPath === undefined ? 'personal' : 'hardened'
  }

  /** Resolve legacy profile configuration before comparing or opening the plane. */
  effectiveConfig(next: RemoteLiveConfig): RemoteLiveConfig {
    // Deployment fixtures inject their own loader in source tests. No profile
    // configuration or Settings value can supply that constructor dependency.
    // Windows never accepts a caller-supplied identity: the effective
    // initiator is resolved from the protected store only.
    const supplied = process.platform !== 'win32' && next.enabled && next.mode === 'personal' ? next.initiator : undefined
    const initiator = supplied === undefined ? undefined : Object.freeze({ ...supplied })
    if (this.loadDeploymentForTesting !== undefined) return { ...next, initiator }
    const enabled = next.enabled === true && next.mode === 'personal' && this.profileMode() === 'personal'
    return { enabled, mode: 'personal', initiator: enabled ? initiator : undefined }
  }

  /**
   * Re-evaluate the plane against new live facts: manifest and digest are
   * reparsed (or dropped) and the state is recomputed. The caller owns the
   * remote teardown and re-open — this method only rebinds the static facts.
   */
  configure(request: RemoteLiveConfig): void {
    const next = this.effectiveConfig(request)
    if (process.platform === 'win32') {
      this.dropWindowsBridge()
      // Rotate the resolution epoch and drop the resolved generation: a
      // queued refresh observing a stale token can no longer publish.
      this.windowsConfiguration = {}
      this.windowsRevision = undefined
    }
    this.enabled = next.enabled
    this.mode = next.mode
    this.liveManifestPath = next.manifestPath
    this.liveInitiator = next.initiator
    this.manifest = undefined
    this.manifestDigest = undefined
    this.personalRevision = 0
    this.personalSnapshot = undefined
    if (!next.enabled) { this.setState('disabled'); return }
    if (process.platform === 'win32') { this.setState('platform-deferred'); return }
    try {
      if (next.mode === 'personal') {
        const path = next.manifestPath ?? this.config?.personalPath
        if (path === undefined || path.trim() === '') throw new ManifestError('manifest-untrusted', 'remoteEnvironments.personalPath is required when personal custody is enabled')
        // A missing file is the empty manifest, not an error.
        const loaded = loadPersonalManifest(path, undefined, this.liveInitiator)
        this.manifest = loaded.manifest
        this.manifestDigest = loaded.digest
        this.personalRevision = loaded.revision
        this.personalSnapshot = loaded
      } else {
        const path = next.manifestPath ?? this.config?.manifestPath
        if (path === undefined || path.trim() === '') throw new ManifestError('manifest-untrusted', 'remoteEnvironments.manifestPath is required when the remote experiment is enabled')
        const load = this.loadDeploymentForTesting
        if (load === undefined) throw new ManifestError('manifest-untrusted', 'deployment manifests are unavailable in personal SSH')
        const loaded = load(path)
        this.manifest = loaded.manifest
        this.manifestDigest = loaded.digest
      }
      // Enabled and valid, but nothing remote has been connected/opened yet.
      this.setState('owner-without-remote-protocol')
    } catch (error) {
      this.setState('config-invalid', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Personal mode: check both protected stores before every remote operation.
   * A personal reload publishes facts synchronously and retains the grant
   * domain and IPC channel. Invalid facts immediately close admission.
   */
  refreshPersonal(path?: string): 'unchanged' | 'reloaded' | 'disabled' | 'invalid' {
    if (process.platform === 'win32') return 'disabled'
    if (!this.enabled || this.mode !== 'personal' || this.state.state === 'storage-failed') return 'disabled'
    const target = path ?? this.liveManifestPath ?? this.config?.personalPath
    if (target === undefined) return 'disabled'
    let loaded: PersonalManifest
    try {
      loaded = loadPersonalManifest(target, this.personalSnapshot, this.liveInitiator)
      if (loaded === this.personalSnapshot) return 'unchanged'
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      if (this.state.state === 'config-invalid' && this.state.reason === reason) return 'unchanged'
      this.manifest = undefined
      this.manifestDigest = undefined
      this.personalRevision = 0
      this.personalSnapshot = undefined
      this.setState('config-invalid', reason)
      return 'invalid'
    }
    const changed = loaded.digest !== this.manifestDigest
    this.manifest = loaded.manifest
    this.manifestDigest = loaded.digest
    this.personalRevision = loaded.revision
    this.personalSnapshot = loaded
    if (this.table !== undefined && this.state.state === 'config-invalid') this.setState('ready')
    return changed ? 'reloaded' : 'unchanged'
  }

  private dropWindowsBridge(): void {
    const bridge = this.windowsBridge
    if (bridge === undefined) return
    this.windowsBridge = undefined
    bridge.runtime.retireInitiator()
    void bridge.runtime.disposeAll().catch(() => {})
  }

  /** The ACKed WSL runtime owned by the current Windows plane slot, if any. */
  get wslInitiatorRuntime(): SshInitiatorRuntime | undefined {
    const bridge = this.windowsBridge
    return this.liveInitiator?.kind === 'wsl' && this.manifest !== undefined && bridge?.runtime.capability.eligible === true ? bridge.runtime : undefined
  }

  /** The bound Windows OpenSSH runtime owned by the current Windows plane slot, if any. */
  get windowsOpenSshInitiatorRuntime(): SshInitiatorRuntime | undefined {
    const bridge = this.windowsBridge
    return this.liveInitiator?.kind === 'windows-openssh' && this.manifest !== undefined && bridge?.runtime.capability.eligible === true ? bridge.runtime : undefined
  }

  /** Fresh join of the wired slot with protected personal and selection facts. */
  get windowsPersonalManagementDigest(): string | undefined {
    return this.windowsDigestForHello()
  }

  private windowsRuntimeFor(initiator: WindowsInitiatorIdentity): SshInitiatorRuntime | undefined {
    return initiator.kind === 'wsl' ? this.wslInitiatorRuntime : this.windowsOpenSshInitiatorRuntime
  }

  /**
   * Windows personal mode: resolve the effective initiator from the
   * protected sidecar — async because a WSL selection is probed. Serialized
   * on {@link windowsRefreshChain} so resolutions never overlap, and bound
   * to the configure() token so a newer configure never resurrects an older
   * refresh. A refusal remains deferred; only a wired outcome can reach
   * owner/follower readiness. The resolved facts reach the
   * manifest/digest/identity atomically through {@link publishWindowsPersonal}.
   */
  async refreshWindowsPersonal(changed: () => void): Promise<void> {
    if (process.platform !== 'win32') return
    if (!this.enabled || this.mode !== 'personal' || this.state.state === 'storage-failed') return
    const configuration = this.windowsConfiguration
    const current = () => this.windowsConfiguration === configuration && this.enabled && this.mode === 'personal'
    const run = this.windowsRefreshChain.then(async () => {
      if (!current()) return
      const target = this.liveManifestPath ?? this.config?.personalPath
      // Migrate a trusted legacy Windows store exactly once before resolving;
      // a legacy store that exists but cannot be trusted refuses migration
      // rather than silently adopting or replacing anything.
      const configuredPersonalPath = this.config?.personalPath
      const migrationTarget = configuredPersonalPath !== undefined
        && (this.liveManifestPath === undefined || this.liveManifestPath === configuredPersonalPath)
        ? configuredPersonalPath : undefined
      const preparation = await prepareWindowsPersonalStore({
        personalPath: migrationTarget,
        legacyPersonalPath: this.config?.legacyPersonalPath,
        logger: this.logger,
      })
      if (!current()) return
      if (preparation.state === 'refused') {
        this.dropWindowsBridge()
        this.publishWindowsPersonal(undefined, undefined, preparation.code, preparation.reason, changed, preparation.diagnostic)
        return
      }
      let deployments: Readonly<Record<string, WslDeploymentRecord>> = {}
      if (typeof target === 'string' && target.trim() !== '') {
        try {
          deployments = loadWindowsBridgeDeployments(target).deployments
        } catch (error) {
          this.dropWindowsBridge()
          this.publishWindowsPersonal(undefined, undefined,
            error instanceof ManifestError ? error.code : 'manifest-unreadable',
            'the WSL Bridge deployment record could not be read',
            changed,
            error instanceof ManifestError ? error.diagnostic : undefined)
          return
        }
      }
      const rows = effectiveWslRuntimeRows(this.config?.wslRuntimePaths, deployments)
      const result = await resolveWindowsInitiator(target, rows, requested => {
        // First-read observation: the requested selection is already a new
        // generation when its revision, backend, or distribution differs —
        // retire the published binding immediately, before the probe runs.
        if (!current() || this.liveInitiator === undefined) return
        const choice = requested.selection
        if (requested.revision !== this.windowsRevision
          || choice?.kind !== this.liveInitiator.kind
          || (choice?.kind === 'wsl' && this.liveInitiator.kind === 'wsl' && choice.distribution !== this.liveInitiator.distribution)) {
          this.dropWindowsBridge()
          this.publishWindowsPersonal(undefined, undefined,
            'windows-initiator-resolving', 'the Windows SSH initiator selection is being resolved', changed)
        }
      })
      if (!current()) return
      if (result.state === 'unset') {
        this.dropWindowsBridge()
        this.publishWindowsPersonal(undefined, undefined,
          'windows-initiator-unset', 'no Windows SSH initiator is selected', changed)
        return
      }
      if (result.state === 'refused') {
        this.dropWindowsBridge()
        this.publishWindowsPersonal(undefined, undefined, result.code, result.reason, changed, result.diagnostic)
        return
      }
      // An unchanged selection keeps the published references: the frozen
      // identity stays the same object so bound runtimes never see a move.
      const stable = this.windowsRevision === result.revision && this.matchesInitiator(result.identity)
      const initiator = stable ? this.liveInitiator! : result.identity
      let loaded: PersonalManifest
      try {
        loaded = loadPersonalManifest(target!, stable ? this.personalSnapshot : undefined, initiator)
      } catch (error) {
        this.dropWindowsBridge()
        this.publishWindowsPersonal(undefined, undefined,
          error instanceof ManifestError ? error.code : 'manifest-unreadable',
          'the protected personal SSH config could not be projected',
          changed,
          error instanceof ManifestError ? error.diagnostic : undefined)
        return
      }
      if (initiator.kind === 'wsl' && (result.pin === undefined || result.facts === undefined)) {
        this.dropWindowsBridge()
        this.publishWindowsPersonal(undefined, { identity: initiator, revision: result.revision },
          'windows-initiator-runtime-unavailable', 'the WSL Bridge deployment pin is unavailable; Windows SSH admission remains deferred', changed)
        return
      }

      const fingerprint = JSON.stringify({
        revision: result.revision, digest: loaded.digest, kind: initiator.kind,
        ...(initiator.kind === 'wsl' ? { pin: result.pin, facts: result.facts } : {}),
      })
      let bridge = this.windowsBridge
      const runtimeInitiator = bridge?.fingerprint === fingerprint ? initiator : result.identity
      if (bridge?.fingerprint === fingerprint && bridge.runtime.capability.eligible) {
        // Stable generation: keep the exact runtime object and digest.
      } else {
        this.dropWindowsBridge()
        bridge = undefined
        this.publishWindowsPersonal(undefined, { identity: result.identity, revision: result.revision },
          'windows-initiator-resolving', initiator.kind === 'wsl' ? 'the WSL Bridge runtime is being wired' : 'the Windows OpenSSH runtime is being wired', changed)
        let backend: SshInitiatorBackend
        let slot: { readonly runtime: SshInitiatorRuntime; readonly fingerprint: string } | undefined
        try {
          if (initiator.kind === 'windows-openssh') {
            let factory = this.windowsOpenSshFactory
            if (factory === undefined) {
              factory = (await import('./initiator/windows-openssh-runtime.ts')).createWindowsOpenSshInitiator as never
            }
            if (!current()) return
            if (factory === undefined) throw new Error('the Windows OpenSSH runtime is unavailable')
            backend = factory({
              manifest: loaded.manifest,
              logger: { debug: message => this.logger.debug?.(message), warn: message => this.logger.warn(message) },
              initiator,
              ...(this.config?.credentialRoot === undefined ? {} : { managedKnownHostsFile: join(this.config.credentialRoot, 'known_hosts').replaceAll('\\', '/') }),
              ...(this.windowsSshGate?.() === undefined ? {} : { gate: this.windowsSshGate()! }),
            })
          } else {
            let factory = this.windowsBridgeFactory
            if (factory === undefined) {
              try {
                factory = (await import('./initiator/wsl-bridge-runtime.ts')).createWslInitiator
              } catch {
                factory = undefined
              }
            }
            if (!current()) return
            if (factory === undefined) throw new Error('the WSL Bridge runtime is unavailable')
            backend = factory({
              facts: result.facts!,
              pin: result.pin!,
              logger: { debug: message => this.logger.debug?.(message), warn: message => this.logger.warn(message) },
              onLoss: () => {
                if (slot !== undefined && this.windowsBridge === slot && current()) {
                  this.dropWindowsBridge()
                  this.publishWindowsPersonal(undefined, undefined,
                    'windows-initiator-runtime-unavailable', 'the WSL Bridge runtime was lost; Windows SSH admission remains deferred', changed)
                }
              },
            })
          }
        } catch {
          if (!current()) return
          this.publishWindowsPersonal(undefined, undefined,
            'windows-initiator-runtime-unavailable', initiator.kind === 'wsl' ? 'the WSL Bridge runtime is unavailable; Windows SSH admission remains deferred' : 'the Windows OpenSSH runtime is unavailable; Windows SSH admission remains deferred', changed)
          return
        }
        try {
          const created = { runtime: backend.runtime, fingerprint }
          slot = created
          this.windowsBridge = created
          bridge = created
          await backend.runtime.rebind(loaded.manifest)
        } catch {
          if (!current()) return
          if (slot !== undefined && this.windowsBridge === slot) this.dropWindowsBridge()
          this.publishWindowsPersonal(undefined, undefined,
            'windows-initiator-runtime-unavailable', initiator.kind === 'wsl' ? 'the WSL Bridge runtime is unavailable; Windows SSH admission remains deferred' : 'the Windows OpenSSH runtime is unavailable; Windows SSH admission remains deferred', changed)
          return
        }
      }

      if (!current()) return
      if (bridge === undefined || this.windowsBridge !== bridge) return
      if (!bridge.runtime.capability.eligible) {
        this.dropWindowsBridge()
        this.publishWindowsPersonal(undefined, undefined,
          'windows-initiator-runtime-unavailable', initiator.kind === 'wsl' ? 'the WSL Bridge runtime did not acknowledge the current manifest; Windows SSH admission remains deferred' : 'the Windows OpenSSH runtime did not bind the current manifest; Windows SSH admission remains deferred', changed)
        return
      }
      try {
        const sidecar = loadWindowsInitiatorSelection(target!)
        const choice = sidecar.selection
        if (sidecar.revision !== result.revision || choice?.kind !== initiator.kind
          || (choice.kind === 'wsl' && (initiator.kind !== 'wsl' || choice.distribution !== initiator.distribution))) {
          throw new ManifestError('personal-config-conflict', 'the Windows SSH initiator selection changed during runtime binding')
        }
        const verified = loadPersonalManifest(target!, loaded, initiator)
        if (verified !== loaded) throw new ManifestError('personal-config-conflict', 'the protected personal SSH config changed during runtime binding')
      } catch {
        if (!current()) return
        if (this.windowsBridge !== bridge) return
        this.dropWindowsBridge()
        this.publishWindowsPersonal(undefined, undefined,
          'personal-config-conflict', 'the protected personal SSH state changed during runtime binding; reload and retry', changed)
        return
      }
      if (!current() || this.windowsBridge !== bridge || !bridge.runtime.capability.eligible) return
      this.publishWindowsPersonal(loaded, { identity: runtimeInitiator, revision: result.revision },
        'windows-initiator-runtime-wired', RemoteControlPlane.windowsWiredReason(initiator.kind), changed)
    })
    this.windowsRefreshChain = run.then(() => undefined, () => undefined)
    await run
    // Owner-side grant-domain opening is evidence-gated but asynchronous; a
    // refresh is not complete until that serialized opening has settled.
    await this.windowsOwnerChain
  }

  /**
   * Publish one Windows resolution outcome synchronously: manifest, digest,
   * snapshot, identity, and revision move together — there is no state in
   * which a new identity rides on old manifest bytes. `changed()` fires only
   * when the published facts actually moved (manifest reference, digest,
   * identity reference, or status code/reason).
   */
  private publishWindowsPersonal(
    loaded: PersonalManifest | undefined,
    binding: { readonly identity: Readonly<WindowsInitiatorIdentity>; readonly revision: number } | undefined,
    code: string,
    reason: string,
    changed: () => void,
    diagnostic?: string,
  ): void {
    const wired = code === 'windows-initiator-runtime-wired'
    const nextState = !wired ? 'platform-deferred'
      : this.table !== undefined || this.client !== undefined ? 'ready' : 'owner-without-remote-protocol'
    const moved = loaded?.manifest !== this.manifest || loaded?.digest !== this.manifestDigest
      || binding?.identity !== this.liveInitiator
      || this.state.state !== nextState || this.state.code !== code || this.state.reason !== reason
      || this.state.diagnostic !== diagnostic
    this.manifest = loaded?.manifest
    this.manifestDigest = loaded?.digest
    this.personalRevision = loaded?.revision ?? 0
    this.personalSnapshot = loaded
    this.liveInitiator = binding?.identity
    this.windowsRevision = binding?.revision
    this.setState(nextState, reason, code, diagnostic)
    if (moved && (code === 'manifest-untrusted' || code === 'migration-required' || code === 'migration-failed')) {
      // Structured, path-free diagnosis for operators; only genuine store or
      // migration refusals are logged (runtime resolution states are not).
      this.logger.warn(`multi-root remote: windows personal store refused code=${code} diagnostic=${diagnostic ?? 'unspecified'}`)
    }
    if (moved) {
      this.dropFollower()
      this.server?.disconnectPeers()
      changed()
    }
    if (wired) {
      const owner = this.windowsOwner
      if (owner !== undefined) void this.syncWindowsOwnerAdmission(owner, changed)
    }
  }

  /** The immutable effective identity also used for personal writes. */
  get initiator(): Readonly<WindowsInitiatorIdentity> | undefined { return this.liveInitiator }

  /** Whether the live effective initiator matches a requested one (absence preserves POSIX). */
  matchesInitiator(initiator: WindowsInitiatorIdentity | undefined): boolean {
    return sameInitiatorIdentity(this.liveInitiator, initiator)
  }

  get status(): RemoteStatus { return this.state }

  private setState(state: RemoteStatus['state'], reason?: string, code?: string, diagnostic?: string): void {
    this.state = {
      state,
      ...(reason === undefined ? {} : { reason }),
      ...(code === undefined ? {} : { code }),
      ...(diagnostic === undefined ? {} : { diagnostic }),
    }
  }

  private static windowsWiredReason(kind: WindowsInitiatorIdentity['kind']): string {
    return kind === 'wsl' ? 'the WSL Bridge runtime is wired for the current initiator generation' : 'the Windows OpenSSH runtime is wired for the current initiator generation'
  }

  private setWindowsReady(): void {
    if (process.platform === 'win32' && this.state.code === 'windows-initiator-runtime-wired') {
      this.setState('ready', RemoteControlPlane.windowsWiredReason(this.liveInitiator!.kind), this.state.code)
    } else {
      this.setState('ready')
    }
  }

  private static windowsManagedLinkRefusal(): RemoteAdmissionError {
    return new RemoteAdmissionError('ssh-config-not-linked', 'Windows managed SSH tools require the protected configuration link')
  }

  private static windowsManagedConfigMismatch(): RemoteAdmissionError {
    return new RemoteAdmissionError('config-digest-mismatch', 'the protected Windows personal SSH state no longer matches the admitted generation')
  }

  /**
   * Prepare bounded managed-Link proofs outside the registry operation queue.
   * Each closure is single-generation evidence: it re-checks the exact plane,
   * initiator, runtime, protected selection/config facts, and backend file or
   * guest proof stamp before surrendering only an opaque stamp.
   */
  async prepareWindowsManagedToolLinks(ids: readonly string[], signal: AbortSignal): Promise<WindowsManagedToolProofs | undefined> {
    if (process.platform !== 'win32' || !this.enabled || this.mode !== 'personal') return undefined
    const environmentIds = [...new Set(ids.filter(id => id !== 'local'))]
    const proofs = new Map<string, () => string>()
    if (environmentIds.length === 0) return proofs
    const snapshot = this.personalSnapshot
    const initiator = this.liveInitiator
    const credentialRoot = this.config?.credentialRoot
    const runtime = initiator === undefined ? undefined : this.windowsRuntimeFor(initiator)
    const refuse = (error?: unknown): (() => string) => () => {
      signal.throwIfAborted()
      if (error instanceof RemoteAdmissionError && error.code === 'config-digest-mismatch') throw error
      throw RemoteControlPlane.windowsManagedLinkRefusal()
    }
    if (snapshot === undefined || initiator === undefined || credentialRoot === undefined || runtime === undefined) {
      for (const id of environmentIds) proofs.set(id, refuse())
      return proofs
    }
    const assertPlaneCurrent = (): void => {
      signal.throwIfAborted()
      if (this.personalSnapshot !== snapshot || this.liveInitiator !== initiator || this.windowsRuntimeFor(initiator) !== runtime) {
        throw RemoteControlPlane.windowsManagedConfigMismatch()
      }
      this.validateWindowsAdmissionCurrent()
    }
    let config
    try {
      config = loadWindowsPersonalConfigForSnapshot(snapshot)
    } catch {
      for (const id of environmentIds) proofs.set(id, refuse(RemoteControlPlane.windowsManagedConfigMismatch()))
      return proofs
    }
    for (const id of environmentIds) {
      const record = config.environments.find(entry => entry.environmentId === id)
      if (record?.credential.kind !== 'managed') continue
      const environment = snapshot.manifest.environments.find(entry => entry.environmentId === id)
      if (environment === undefined) {
        proofs.set(id, refuse(RemoteControlPlane.windowsManagedConfigMismatch()))
        continue
      }
      try {
        assertPlaneCurrent()
        if (initiator.kind === 'windows-openssh') {
          const { proveWindowsOpenSshToolLink } = await import('./initiator/windows-openssh-runtime.ts')
          const proof = await proveWindowsOpenSshToolLink(config, record, environment, credentialRoot, { signal, assertCurrent: assertPlaneCurrent })
          proofs.set(id, () => {
            assertPlaneCurrent()
            try {
              proof.assertCurrent()
            } catch (error) {
              if (error instanceof RemoteAdmissionError) throw error
              throw RemoteControlPlane.windowsManagedLinkRefusal()
            }
            return proof.stamp
          })
        } else {
          const endpoints = await import('./personal/windows-endpoints.ts')
          const paths = { personalPath: snapshot.path, credentialRoot }
          const captured = endpoints.readWindowsWslLinkProjection(config, paths, initiator, false)
          if (!captured.environmentIds.includes(id)) throw RemoteControlPlane.windowsManagedLinkRefusal()
          const management = runtime.personalManagement
          if (management?.proveLink === undefined) throw RemoteControlPlane.windowsManagedLinkRefusal()
          const stamp = await management.proveLink({
            store: captured.store,
            digest: captured.digest,
            environmentIds: [...captured.environmentIds],
            toolEnvironmentId: id,
          }, { signal, assertCurrent: assertPlaneCurrent })
          if (stamp === undefined) throw RemoteControlPlane.windowsManagedLinkRefusal()
          proofs.set(id, () => {
            assertPlaneCurrent()
            try {
              endpoints.assertWindowsWslLinkProjectionCurrent(paths, initiator, captured)
            } catch {
              throw RemoteControlPlane.windowsManagedConfigMismatch()
            }
            return stamp
          })
        }
      } catch (error) {
        proofs.set(id, refuse(error))
      }
    }
    return proofs
  }

  /** Validate follower proofs against the owner-admitted fingerprint without probing after the ordered reply. */
  validateWindowsManagedFollowerAdmission(key: string, purpose: RemotePurpose, admission: RemoteAdmission, proofs: WindowsManagedToolProofs | undefined): void {
    this.validateWindowsAdmissionCurrent()
    const stamps = new Map<string, string>()
    for (const endpoint of admission.endpoints) {
      if (endpoint.environmentId === 'local') continue
      const stamp = this.requireWindowsManagedToolLink(endpoint.environmentId, proofs)
      if (stamp !== undefined) stamps.set(endpoint.environmentId, stamp)
    }
    if (stamps.size !== 0 && remoteAuthorizationFingerprint(key, purpose, admission.endpoints, stamps) !== admission.authorizationFingerprint) {
      throw RemoteControlPlane.windowsManagedConfigMismatch()
    }
  }

  /** Require fresh managed-Link evidence for a Windows managed-credential tool target; aliases remain unproven. */
  private requireWindowsManagedToolLink(environmentId: string, proofs?: WindowsManagedToolProofs): string | undefined {
    if (process.platform !== 'win32' || !this.enabled || this.mode !== 'personal') return undefined
    const snapshot = this.personalSnapshot
    if (snapshot === undefined) throw new RemoteAdmissionError('remote-unavailable', 'the protected Windows SSH configuration is unavailable')
    let managed: boolean
    try {
      const record = loadWindowsPersonalConfigForSnapshot(snapshot).environments.find(entry => entry.environmentId === environmentId)
      if (record === undefined) throw RemoteControlPlane.windowsManagedConfigMismatch()
      managed = record.credential.kind === 'managed'
    } catch {
      throw RemoteControlPlane.windowsManagedConfigMismatch()
    }
    this.validateWindowsAdmissionCurrent()
    if (!managed) return undefined
    const verified = proofs?.get(environmentId)
    if (verified === undefined) throw RemoteControlPlane.windowsManagedLinkRefusal()
    try {
      return verified()
    } catch (error) {
      if (error instanceof RemoteAdmissionError) throw error
      throw RemoteControlPlane.windowsManagedLinkRefusal()
    }
  }

  /** Revalidate the protected Windows facts at an owner admission/commit boundary. */
  validateWindowsAdmissionCurrent(): void {
    if (process.platform !== 'win32' || !this.enabled || this.mode !== 'personal') return
    if (this.manifestDigest === undefined || this.digestForHello() !== this.manifestDigest) {
      throw new RemoteAdmissionError('config-digest-mismatch', 'the protected Windows personal SSH state no longer matches the admitted generation')
    }
  }

  requireReady(): void {
    if (this.state.state !== 'ready') {
      throw new RemoteAdmissionError('remote-unavailable', `the remote control plane is ${this.state.state}${this.state.reason === undefined ? '' : `: ${this.state.reason}`}`)
    }
  }

  private requireOwner(): void {
    this.requireReady()
    if (this.table === undefined) throw new RemoteAdmissionError('remote-unavailable', 'the remote grant store is closed')
    this.validateWindowsAdmissionCurrent()
  }

  private grantsOf(key: string): readonly RemoteGrant[] {
    this.requireOwner()
    try {
      return this.table?.get(key)?.grants ?? []
    } catch (error) {
      this.setState('storage-failed', error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  private async persistGrants(key: string, grants: readonly RemoteGrant[]): Promise<void> {
    try {
      await this.table!.put(key, { grants: [...grants] })
      this.revision++
    } catch (error) {
      this.setState('storage-failed', `remote grant store write failed: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
  }

  /** Owner-side snapshot; called inside the registry's operation queue. */
  snapshot(key: string, epoch: string): RemoteSnapshotReply {
    this.requireReady()
    return {
      epoch, revision: this.revision, primary: key, manifestDigest: this.manifestDigest!,
      grants: this.grantsOf(key).map(grant => ({ ...grant, state: grantState(this.manifest!, key, grant) })),
    }
  }

  /**
   * Owner-side add; called inside the queue AFTER the verifier ran outside it.
   * Re-checks the binding against the current manifest: a manifest or record
   * change during the verify window is refused rather than written.
   */
  async commitAdd(key: string, ref: RemoteEndpointRef, digest: string, verifiedTarget: RemoteGrant['verifiedTarget'], epoch: string, proofs?: WindowsManagedToolProofs): Promise<RemoteSnapshotReply> {
    this.requireOwner()
    const found = findBinding(this.manifest!, key, ref)
    if (found === undefined || bindingDigest(found.environment, found.binding) !== digest) {
      throw new RemoteAdmissionError('binding-changed', 'the deployment binding changed while the endpoint was being verified; retry the add')
    }
    this.requireWindowsManagedToolLink(ref.environmentId, proofs)
    const grants = this.grantsOf(key)
    const existing = grants.findIndex(grant => grant.environmentId === ref.environmentId && grant.rootId === ref.rootId)
    const record: RemoteGrant = {
      environmentId: ref.environmentId, rootId: ref.rootId, displayPath: found.binding.path,
      verifiedTarget, configVersion: this.manifest!.configVersion, bindingDigest: digest, addedAt: new Date().toISOString(), grantId: randomUUID(),
    }
    if (existing !== -1) {
      const previous = grants[existing]!
      if (previous.bindingDigest === digest && previous.verifiedTarget.kind === verifiedTarget.kind
        && previous.verifiedTarget.value === verifiedTarget.value) return this.snapshot(key, epoch)
    }
    const next = [...grants]
    if (existing === -1) next.push(record)
    else next[existing] = record
    await this.persistGrants(key, next)
    return this.snapshot(key, epoch)
  }

  /** Retire the observed incarnation until an explicit add verifies it again. */
  async withhold(key: string, ref: RemoteEndpointRef, incarnation: string): Promise<void> {
    const grants = this.grantsOf(key)
    const withheldDigest = '0'.repeat(64)
    const matching = grants.find(grant => grant.environmentId === ref.environmentId && grant.rootId === ref.rootId
      && (grant.grantId ?? grant.addedAt) === incarnation)
    if (matching === undefined || matching.bindingDigest === withheldDigest) return
    // Keep the record and its verified identity. A reserved non-manifest digest
    // makes older readers withhold it too, without changing the stored schema.
    await this.persistGrants(key, grants.map(grant => grant === matching ? { ...grant, bindingDigest: withheldDigest } : grant))
  }

  /** Owner-side remove; called inside the queue. */
  async remove(key: string, ref: RemoteEndpointRef, epoch: string): Promise<RemoteSnapshotReply> {
    this.requireReady()
    const grants = this.grantsOf(key)
    const next = grants.filter(grant => !(grant.environmentId === ref.environmentId && grant.rootId === ref.rootId))
    if (next.length === grants.length) throw new RemoteAdmissionError('endpoint-not-registered', `no remote grant is registered for ${ref.environmentId}:${ref.rootId}`)
    await this.persistGrants(key, next)
    return this.snapshot(key, epoch)
  }

  /**
   * Owner-side admission; called inside the queue, same ordering point as
   * `captureSnapshot`/`admit` on the v1 side. `localRecord` resolves a `local`
   * endpoint through the owner's authoritative root state (ADR-0034), so a
   * removed or withheld local root refuses here, ordered with the remote end.
   */
  admit(
    key: string,
    request: { purpose: RemotePurpose; endpoints: readonly RemoteEndpointRef[]; manifestDigest: string },
    epoch: string,
    localRecord: (rootId: string) => AdmittedLocalRoot,
    proofs?: WindowsManagedToolProofs,
  ): RemoteAdmission {
    this.requireReady()
    if (request.manifestDigest !== this.manifestDigest) {
      throw new RemoteAdmissionError('config-digest-mismatch', 'the deployment manifest digest does not match the owner\'s')
    }
    const manifest = this.manifest!
    const grants = this.grantsOf(key)
    const linkStamps = new Map<string, string>()
    const admitted = (ref: RemoteEndpointRef): AdmittedRemoteEndpoint => {
      if (ref.environmentId === 'local') {
        const localRoot = localRecord(ref.rootId)
        return { environmentId: 'local', rootId: ref.rootId, displayPath: ref.rootId, verifiedTarget: null, bindingDigest: null, environmentDigest: null, configVersion: null, localRoot }
      }
      const grant = grants.find(candidate => candidate.environmentId === ref.environmentId && candidate.rootId === ref.rootId)
      if (grant === undefined) throw new RemoteAdmissionError('endpoint-not-registered', `no remote grant is registered for ${ref.environmentId}:${ref.rootId}`)
      const state = grantState(manifest, key, grant)
      if (state === 'revoked') throw new RemoteAdmissionError('endpoint-revoked', `the remote grant for ${ref.environmentId}:${ref.rootId} was revoked`)
      if (state === 'withheld') throw new RemoteAdmissionError('endpoint-withheld', `the remote grant for ${ref.environmentId}:${ref.rootId} is withheld pending re-registration`)
      const linkStamp = this.requireWindowsManagedToolLink(ref.environmentId, proofs)
      if (linkStamp !== undefined) linkStamps.set(ref.environmentId, linkStamp)
      return {
        environmentId: ref.environmentId, rootId: ref.rootId, displayPath: grant.displayPath,
        verifiedTarget: grant.verifiedTarget, bindingDigest: grant.bindingDigest, configVersion: grant.configVersion,
        environmentDigest: environmentDigest(findBinding(manifest, key, ref)!.environment),
        incarnation: grant.grantId ?? grant.addedAt,
        localRoot: null,
      }
    }
    let endpoints: AdmittedRemoteEndpoint[]
    if (request.purpose === 'transfer') {
      if (request.endpoints.length !== 2) throw new RemoteAdmissionError('invalid-arguments', 'a transfer requires exactly two endpoints')
      const [source, destination] = request.endpoints as [RemoteEndpointRef, RemoteEndpointRef]
      if (source.environmentId === 'local' && destination.environmentId === 'local') {
        throw new RemoteAdmissionError('transfer-pair-not-allowed', 'a remote transfer requires at least one remote endpoint')
      }
      // Registered-with-state before pairing, so a revoked endpoint wins over a pairing error.
      endpoints = [admitted(source), admitted(destination)]
      if (source.environmentId !== 'local' && !findBinding(manifest, key, source)!.binding.transfers?.some(
        transfer => transfer.direction === 'export' && transfer.peer.environmentId === destination.environmentId && transfer.peer.rootId === destination.rootId,
      )) throw new RemoteAdmissionError('transfer-pair-not-allowed', 'the source binding does not export to this destination')
      if (destination.environmentId !== 'local' && !findBinding(manifest, key, destination)!.binding.transfers?.some(
        transfer => transfer.direction === 'import' && transfer.peer.environmentId === source.environmentId && transfer.peer.rootId === source.rootId,
      )) throw new RemoteAdmissionError('transfer-pair-not-allowed', 'the destination binding does not import from this source')
      // The transfer contract is read/export on the source and create/import on
      // the destination: a declared pairing does not widen a binding that never
      // declared the matching action (ADR-0034, "双端准入").
      if (source.environmentId !== 'local' && !findBinding(manifest, key, source)!.binding.actions.includes('read')) {
        throw new RemoteAdmissionError('action-not-allowed', 'the source binding does not allow "read"')
      }
      if (destination.environmentId !== 'local' && !findBinding(manifest, key, destination)!.binding.actions.includes('write')) {
        throw new RemoteAdmissionError('action-not-allowed', 'the destination binding does not allow "write"')
      }
    } else {
      if (request.endpoints.length !== 1 || request.endpoints[0]!.environmentId === 'local') {
        throw new RemoteAdmissionError('invalid-arguments', `${request.purpose} requires exactly one remote endpoint`)
      }
      const ref = request.endpoints[0]!
      const binding = findBinding(manifest, key, ref)
      const endpoint = admitted(ref)
      if (!binding!.binding.actions.includes(request.purpose)) {
        throw new RemoteAdmissionError('action-not-allowed', `the binding for ${ref.environmentId}:${ref.rootId} does not allow "${request.purpose}"`)
      }
      endpoints = [endpoint]
    }
    const authorizationFingerprint = remoteAuthorizationFingerprint(key, request.purpose, endpoints, linkStamps)
    return { decision: 'admit', epoch, authorizationFingerprint, primary: key, endpoints }
  }

  /** Verify outside the queue; the queued recheck is {@link commitAdd}. */
  async verifiedAddTarget(
    key: string,
    ref: RemoteEndpointRef,
    signal: AbortSignal,
  ): Promise<{ digest: string; verifiedTarget: RemoteGrant['verifiedTarget']; proofs?: WindowsManagedToolProofs }> {
    this.requireOwner()
    const found = findBinding(this.manifest!, key, ref)
    if (found === undefined) throw new RemoteAdmissionError('binding-not-authorized', `no deployment binding authorizes ${ref.environmentId}:${ref.rootId} for this primary root`)
    const beforeProofs = process.platform === 'win32' ? await this.prepareWindowsManagedToolLinks([ref.environmentId], signal) : undefined
    const beforeStamp = this.requireWindowsManagedToolLink(ref.environmentId, beforeProofs)
    if (this.verifier === undefined) throw new RemoteAdmissionError('endpoint-unverifiable', 'no remote endpoint verifier is configured; remote endpoints cannot be registered')
    const verified = await this.verifier.verify(found.environment, found.binding, signal)
    if (verified.platform !== found.environment.platform) {
      throw new RemoteAdmissionError('platform-mismatch', `the endpoint reports platform "${verified.platform}" but the manifest declares "${found.environment.platform}"`)
    }
    if (verified.target === undefined || (verified.target.kind !== 'object' && verified.target.kind !== 'path') || typeof verified.target.value !== 'string' || verified.target.value === '' || verified.target.value.length > 512) {
      throw new RemoteAdmissionError('endpoint-unverifiable', 'the endpoint verifier did not return a usable target identity')
    }
    let proofs: WindowsManagedToolProofs | undefined
    if (beforeStamp !== undefined) {
      this.requireWindowsManagedToolLink(ref.environmentId, beforeProofs)
      proofs = await this.prepareWindowsManagedToolLinks([ref.environmentId], signal)
      const afterStamp = this.requireWindowsManagedToolLink(ref.environmentId, proofs)
      if (afterStamp !== beforeStamp) throw RemoteControlPlane.windowsManagedLinkRefusal()
    }
    return { digest: bindingDigest(found.environment, found.binding), verifiedTarget: verified.target, ...(proofs === undefined ? {} : { proofs }) }
  }

  /**
   * Open the remote domain and the remote-2 listener under the held lease.
   * Failures degrade the remote side only — the local registry commits normally.
   */
  async openOwner(ctx: Context, medium: Medium, epoch: string, dispatch: (method: string, args: unknown[], manifestDigest?: string, signal?: AbortSignal) => Promise<unknown>, ownsV1?: () => boolean): Promise<void> {
    if (process.platform === 'win32') {
      if (!this.enabled || this.mode !== 'personal' || ownsV1 === undefined) return
      await this.closeOwner()
      const generation = this.windowsOwnerGeneration
      const binding = {}
      const owner = { binding, generation, ctx, medium, epoch, dispatch, ownsV1 }
      this.windowsOwner = owner
      try {
        this.server = await RemoteServer.listen(medium.remoteEndpoint!, {
          store: medium.id, epoch, manifestDigest: () => ownsV1() ? this.windowsHelloProof() : undefined,
        }, dispatch)
      } catch {
        this.logger.warn('multi-root-workspace: Windows remote-2 listener failed; followers cannot reach the remote plane')
      }
      if (this.windowsOwner === owner) await this.syncWindowsOwnerAdmission(owner)
      return
    }
    if (!this.enabled || (this.manifest === undefined && !(this.mode === 'personal' && this.state.state === 'config-invalid'))) return
    // A retryable v1 failure keeps this handle open; never stack a second one.
    await this.closeOwner()
    try {
      const domain = await openAuthorityStorage(ctx, medium.root, remoteDomainSpec)
      try {
        this.server = await RemoteServer.listen(medium.remoteEndpoint!, { store: medium.id, epoch, manifestDigest: () => this.digestForHello() }, dispatch)
      } catch (error) {
        // The listener is for followers; a failure must not block owner-side ops.
        this.logger.warn(`multi-root-workspace: remote-2 listener failed (${error instanceof Error ? error.message : String(error)}); followers cannot reach the remote plane`)
      }
      this.domain = domain
      this.table = domain.table(REMOTE_TABLE_NAME) as KvTable<string, PersistedRemoteGrants>
      if (this.manifest !== undefined) this.setState('ready')
    } catch (error) {
      this.setState('storage-failed', error instanceof Error ? error.message : String(error))
    }
  }

  /**
   * Open the remote grant domain only after the Windows evidence chain has
   * produced a wired generation. The async open is serialized and bounded by
   * the owner binding/generation captured at openOwner; a stale opener closes
   * what it opened and publishes nothing.
   */
  private async syncWindowsOwnerAdmission(owner: NonNullable<RemoteControlPlane['windowsOwner']>, changed: () => void = () => {}): Promise<void> {
    const run = this.windowsOwnerChain.then(async () => {
      const bridge = this.windowsBridge
      const snapshot = this.personalSnapshot
      const digest = this.windowsDigestForHello()
      const current = () => this.windowsOwner === owner && this.windowsOwnerGeneration === owner.generation && owner.ownsV1()
        && this.windowsBridge === bridge && this.personalSnapshot === snapshot && this.windowsDigestForHello() === digest
      if (digest === undefined || !current()) return
      if (this.table !== undefined) {
        this.setWindowsReady()
        return
      }
      let domain: { close(): Promise<void> } | undefined
      try {
        domain = await openAuthorityStorage(owner.ctx, owner.medium.root, remoteDomainSpec)
        if (!current()) {
          await domain.close().catch(() => {})
          return
        }
        this.domain = domain
        this.table = (domain as unknown as { table(name: string): unknown }).table(REMOTE_TABLE_NAME) as KvTable<string, PersistedRemoteGrants>
        this.setWindowsReady()
        changed()
      } catch (error) {
        if (domain !== undefined) await domain.close().catch(() => {})
        if (current()) this.setState('storage-failed', error instanceof Error ? error.message : String(error))
      }
    })
    this.windowsOwnerChain = run.catch(() => {})
    await run
  }

  private digestForHello(): string | undefined {
    if (process.platform === 'win32') return this.windowsDigestForHello()
    if (this.mode !== 'personal') return this.manifestDigest
    const path = this.liveManifestPath ?? this.config?.personalPath
    if (path === undefined) return undefined
    try { return loadPersonalManifest(path, this.personalSnapshot, this.liveInitiator).digest } catch { return undefined }
  }

  private windowsDigestForHello(): string | undefined {
    const path = this.liveManifestPath ?? this.config?.personalPath
    const initiator = this.liveInitiator, snapshot = this.personalSnapshot, revision = this.windowsRevision
    if (!this.enabled || this.mode !== 'personal' || path === undefined || initiator === undefined || snapshot === undefined
      || revision === undefined || this.manifestDigest !== snapshot.digest || this.state.code !== 'windows-initiator-runtime-wired'
      || this.windowsRuntimeFor(initiator) === undefined) return undefined
    const stillSelected = () => {
      const { revision: currentRevision, selection } = loadWindowsInitiatorSelection(path)
      return currentRevision === revision && selection?.kind === initiator.kind
        && (selection.kind !== 'wsl' || (initiator.kind === 'wsl' && selection.distribution === initiator.distribution))
    }
    try {
      if (stillSelected() && loadPersonalManifest(path, snapshot, initiator) === snapshot && stillSelected()) return snapshot.digest
    } catch { /* inaccessible or shifted protected facts cannot authenticate hello */ }
    return undefined
  }

  // B keeps the legacy personal-manifest hello digest. C additionally binds the deterministic
  // revision/digest/kind/pin/facts fingerprint so two Hosts must prove the same selected deployment.
  private windowsHelloProof(): string | undefined {
    const digest = this.windowsDigestForHello()
    if (digest === undefined || this.liveInitiator?.kind !== 'wsl') return digest
    return createHash('sha256').update(this.windowsBridge!.fingerprint).digest('hex')
  }

  notifyFollowers(): void { this.server?.changed() }

  /** The v1 store failed: stop serving remote admission too. */
  ownerFailed(reason: string): void {
    this.server?.close(); this.server = undefined
    if (this.enabled) this.setState('storage-failed', reason)
  }

  async closeOwner(): Promise<void> {
    this.windowsOwner = undefined
    this.windowsOwnerGeneration = {}
    this.server?.close(); this.server = undefined
    const domain = this.domain
    this.domain = undefined; this.table = undefined
    if (domain !== undefined) { try { await domain.close() } catch { /* teardown must not throw */ } }
  }

  /**
   * Follower-side: adopt the remote-2 channel of the just-connected v1 epoch.
   * Never throws — failures become the remote state.
   */
  async connectFollower(medium: Medium, epoch: string, changed: () => void = () => {}, followsV1?: () => boolean): Promise<void> {
    if (process.platform === 'win32') {
      if (followsV1 !== undefined) await this.connectWindowsFollower(medium, epoch, changed, followsV1)
      return
    }
    if (!this.enabled || this.manifest === undefined) return
    try {
      const adopted: { client: RemoteClient | undefined } = { client: undefined }
      const client = await RemoteClient.connect(medium.remoteEndpoint!, medium.id, this.manifestDigest!, () => {
        if (adopted.client === undefined) return
        const current = this.client === adopted.client
        adopted.client = undefined
        if (current) {
          this.client = undefined
          if (this.state.state === 'ready') this.setState('owner-without-remote-protocol', 'the remote channel closed')
        }
      }, this.requestTimeouts, changed)
      adopted.client = client
      if (client.epoch !== epoch) { client.close(); adopted.client = undefined; this.setState('epoch-mismatch', 'the remote-2 epoch differs from the v1 authority epoch'); return }
      this.client = client
      this.setState('ready')
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      const message = error instanceof Error ? error.message : String(error)
      if (code === 'config-digest-mismatch') this.setState('config-digest-mismatch', 'the owner serves a different deployment manifest')
      else if (message === 'registry authority is not ready') {
        // The v1 lease is held by another Host, but that owner never opened
        // the remote-2 listener. This is the common "desktop host owns the
        // store, web host runs the SSH plugin" shape; a restart of the
        // follower cannot heal it. Surface an actionable diagnostic instead
        // of the raw socket-connect text.
        this.logger.warn('multi-root remote: the Registry owner does not serve the SSH remote plane; quit the other DSH instance or run the SSH-enabled profile as the only Host')
        this.setState('owner-without-remote-protocol', message, 'owner-without-remote-plane')
      } else this.setState('owner-without-remote-protocol', message)
    }
  }

  private async connectWindowsFollower(medium: Medium, epoch: string, changed: () => void, followsV1: () => boolean): Promise<void> {
    if (this.client !== undefined || this.windowsFollowerAttempt !== undefined || !followsV1()) return
    const digest = this.windowsHelloProof()
    const bridge = this.windowsBridge
    if (digest === undefined) return
    const attempt = {}
    this.windowsFollowerAttempt = attempt
    let adopted: RemoteClient | undefined
    try {
      const client = await RemoteClient.connect(medium.remoteEndpoint!, medium.id, digest, () => {
        if (adopted === undefined || this.client !== adopted) return
        this.client = undefined
        if (this.state.state === 'ready') this.setState('owner-without-remote-protocol', 'the remote channel closed', 'windows-initiator-runtime-wired')
        changed()
      }, this.requestTimeouts, () => { if (adopted !== undefined && this.client === adopted) changed() })
      if (client.isClosed || client.epoch !== epoch || this.windowsFollowerAttempt !== attempt || !followsV1() || this.windowsBridge !== bridge || this.windowsHelloProof() !== digest) {
        client.close()
        return
      }
      this.client = adopted = client
      this.setWindowsReady()
      changed()
    } catch (error) {
      if (this.windowsFollowerAttempt === attempt) {
        const code = (error as { code?: unknown })?.code
        const message = error instanceof Error ? error.message : String(error)
        if (code === 'config-digest-mismatch') this.setState('config-digest-mismatch', 'the owner serves a different Windows personal SSH generation')
        else this.setState('owner-without-remote-protocol', message, 'windows-initiator-runtime-wired')
      }
    }
    finally { if (this.windowsFollowerAttempt === attempt) this.windowsFollowerAttempt = undefined }
  }

  /** The v1 client died: the remote channel dies with it; a new epoch needs a new hello. */
  dropFollower(): void {
    this.windowsFollowerAttempt = undefined
    const client = this.client
    const hadClient = client !== undefined
    this.client = undefined
    client?.close()
    if (this.enabled && this.manifest !== undefined && this.state.state === 'ready' && (process.platform !== 'win32' || hadClient)) {
      if (process.platform === 'win32' && this.state.code === 'windows-initiator-runtime-wired') {
        this.setState('owner-without-remote-protocol', 'the remote channel closed with the registry connection', this.state.code)
      } else {
        this.setState('owner-without-remote-protocol', 'the remote channel closed with the registry connection')
      }
    }
  }

  /** Follower-side remote-2 request; AuthorityRpcError propagates with its code. */
  async remoteRequest(method: 'remote-snapshot' | 'remote-add' | 'remote-remove' | 'remote-admit' | 'remote-withhold', args: readonly unknown[]): Promise<unknown> {
    const client = this.client
    if (client === undefined) throw new RemoteAdmissionError('owner-without-remote-protocol', 'the remote control plane has no live remote-2 channel')
    try {
      return await client.request(method, args, this.manifestDigest)
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      throw new RemoteAdmissionError(typeof code === 'string' ? code : 'remote-unavailable', error instanceof Error ? error.message : String(error))
    }
  }
}
