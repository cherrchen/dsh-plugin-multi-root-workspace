/** Windows-side WSL Bridge initiator runtime. Dedicated child stdio is the only transport. */
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { SshRpcPeer } from '@deepseek-ai/dsh-ssh/protocol'
import type { z } from 'zod'
import { deploymentManifestCanonicalJson, environmentDigest, ManifestError, manifestDigest, type DeploymentManifest } from '../manifest.ts'
import { SftpConnectionLost, SftpInvalidContent, SftpStatusError, type SftpClient, type SftpVersion } from '../sftp.ts'
import { REMOTE_FILE_PREVIEW_LIMITS, REMOTE_FILES_DOWNLOAD_LIMITS } from '../files-contract.ts'
import type { RemoteFilesManager } from '../files-service.ts'
import { HelperInstallError } from '../personal/helper-error.ts'
import { helperInstallUnexpectedError, managementHelperMessage } from './management-helper-install.ts'
import { validateManagementAccessKey } from './management-access-key.ts'
import { SshEnvironmentError, type SftpEnvironment, type SshEnvironment } from '../ssh-environment.ts'
import { sameInitiatorIdentity } from './identity.ts'
import { WSL_BRIDGE_RELEASE, wslBridgeLaunch, type WslBridgePin } from './wsl-deployment.ts'
import type { WslRuntimeFacts } from './wsl-runtime.ts'
import type { SshInitiatorBackend, SshInitiatorRuntime, WslPersonalManagement, WslPersonalManagementOperation } from './contract.ts'
import { BRIDGE_MAX_FRAME, BRIDGE_MAX_REQUESTS, wslBridgeAckSchema, wslBridgeSchemas, wslBridgeSpawnSpecSchema, type WslBridgeSpawnSpec } from './wsl-bridge-wire.ts'

const unavailableManifest: DeploymentManifest = Object.freeze({ schemaVersion: 1, configVersion: 'unavailable', environments: [], bindings: [] })
const lostError = (): Error => new Error('WSL Bridge connection lost')

export interface WslBridgeRunner {
  readonly input: Readable
  readonly output: Writable
  close(): void
}

/** One checked stdio protocol channel. Tests inject paired streams; production uses child stdout/stdin. */
export class WslBridgeChannel {
  private readonly peer: SshRpcPeer
  readonly runner: WslBridgeRunner
  private readonly lost: () => void
  private terminal = false

  constructor(runner: WslBridgeRunner, lost: () => void) {
    this.runner = runner
    this.lost = lost
    try {
      this.peer = new SshRpcPeer(runner.input, runner.output, BRIDGE_MAX_FRAME, BRIDGE_MAX_REQUESTS)
    } catch (error) {
      try { runner.close() } catch {}
      throw error
    }
    this.peer.once('closed', () => {
      if (this.terminal) return
      this.terminal = true
      try { this.runner.close() } catch {}
      try { this.lost() } catch {}
    })
  }

  async request<T>(method: string, params: unknown, schema: z.ZodType<T>, timeoutMs = 60_000, callerSignal?: AbortSignal): Promise<T> {
    if (this.terminal) throw lostError()
    callerSignal?.throwIfAborted()
    const signal = callerSignal === undefined
      ? AbortSignal.timeout(timeoutMs)
      : AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)])
    try {
      return await (this.peer as unknown as { request<Result>(method: string, params: unknown, schema: unknown, signal?: AbortSignal): Promise<Result> }).request<T>(method, params, schema, signal)
    } catch (error) {
      const code = (error as { code?: unknown })?.code
      if (typeof code === 'string' && code.startsWith('sftp-status:')) {
        const numeric = Number(code.slice('sftp-status:'.length))
        throw new SftpStatusError(Number.isInteger(numeric) ? numeric : 255, 'SFTP status failure')
      }
      if (code === 'sftp-invalid-content') throw new SftpInvalidContent()
      if (code === 'sftp-connection-lost') throw new SftpConnectionLost('SFTP connection lost')
      if (typeof code === 'string') throw Object.assign(new Error('WSL Bridge operation failed'), { code })
      if (callerSignal?.aborted === true) throw error
      throw lostError()
    }
  }

  close(): void {
    if (this.terminal) return
    this.terminal = true
    try { this.peer.close() } catch {}
    try { this.runner.close() } catch {}
  }
}

interface HelperRecord {
  readonly key: string
  readonly token: string
  readonly generation: string
  environment: SshEnvironment
  alive: boolean
  disposeStarted: boolean
}

interface SftpRecord {
  readonly token: string
  readonly generation: string
  client: SftpClient
  environment?: SftpEnvironment
  alive: boolean
  disposeStarted: boolean
}

interface ReadySlot {
  readonly manifest: DeploymentManifest
  readonly wire: string
  readonly digest: string
  channel: WslBridgeChannel
  ready: boolean
  retired: boolean
  activation: Promise<void> | undefined
  readonly helpers: Map<string, HelperRecord>
  readonly helperOpenings: Map<string, Promise<HelperRecord>>
  readonly sftps: Map<string, SftpRecord>
  readonly sftpOpenings: Map<string, Promise<SftpRecord>>
  filesAvailable: boolean
}

interface WslOptions {
  readonly facts: WslRuntimeFacts
  readonly pin: WslBridgePin
  readonly logger: { debug(message: string): void; warn(message: string): void }
  readonly onLoss?: () => void
  readonly start?: (file: string, args: readonly string[], options: { readonly stdio: ['pipe', 'pipe', 'pipe']; readonly windowsHide: true }) => ChildProcessWithoutNullStreams
  readonly runner?: WslBridgeRunner
  readonly runnerFor?: () => WslBridgeRunner
}

const asOffset = (value: number | bigint): string => typeof value === 'bigint' ? value.toString(10) : String(value)
const bindingChanged = (): SshEnvironmentError => new SshEnvironmentError('binding-changed', 'the connection changed after admission')

function verifyExpectedDigest(slot: ReadySlot, environmentId: string, expectedDigest: string | undefined): void {
  if (expectedDigest === undefined) return
  const environment = slot.manifest.environments.find(entry => entry.environmentId === environmentId)
  if (environment === undefined || environmentDigest(environment) !== expectedDigest) throw bindingChanged()
}

function sanitizeSpawnSpec(spec: unknown): WslBridgeSpawnSpec {
  const value = spec as { env?: NodeJS.ProcessEnv | undefined }
  const normalized = value.env === undefined ? spec : {
    ...(spec as Record<string, unknown>),
    env: Object.fromEntries(Object.entries(value.env).map(([key, entry]) => [key, entry ?? null])),
  }
  return wslBridgeSpawnSpecSchema.parse(normalized)
}

type BridgeSftpSurface = Pick<SftpClient, 'realpath' | 'lstat' | 'open' | 'write' | 'read' | 'close' | 'remove' | 'hardlink' | 'fsync' | 'dispose'>

function bridgeSftpClient(slot: ReadySlot, record: SftpRecord): SftpClient {
  const current = (): void => {
    if (!record.alive || slot.retired || !slot.ready) throw new SftpConnectionLost('SFTP connection lost')
  }
  const retire = (): void => {
    if (!record.alive) return
    record.alive = false
    if (!record.disposeStarted) {
      record.disposeStarted = true
      if (!slot.retired) void slot.channel.request('sftp.dispose', { token: record.token }, wslBridgeSchemas.unitResult, 3_000).catch(() => {})
    }
  }
  const call = async <T>(method: string, params: object, schema: z.ZodType<T>): Promise<T> => {
    current()
    try {
      return await slot.channel.request(method, { token: record.token, ...params }, schema)
    } catch (error) {
      if (error instanceof SftpStatusError) throw error
      retire()
      throw new SftpConnectionLost('the SFTP operation acknowledgement was lost')
    }
  }
  const surface: BridgeSftpSurface = {
    realpath: async path => (await call('sftp.realpath', { path }, wslBridgeSchemas.sftpRealpathResult)).path,
    lstat: async path => (await call('sftp.lstat', { path }, wslBridgeSchemas.sftpLstatResult)).attrs as Awaited<ReturnType<SftpClient['lstat']>>,
    open: async (path, pflags, permissions) => Buffer.from((await call('sftp.openfile', {
      path, pflags, ...(permissions === undefined ? {} : { permissions }),
    }, wslBridgeSchemas.sftpOpenFileResult)).handle, 'base64'),
    write: async (handle, offset, data) => {
      await call('sftp.write', { handle: Buffer.from(handle).toString('base64'), offset: asOffset(offset), data: Buffer.from(data).toString('base64') }, wslBridgeSchemas.unitResult)
    },
    read: async (handle, offset, length) => Buffer.from((await call('sftp.read', {
      handle: Buffer.from(handle).toString('base64'), offset: asOffset(offset), length,
    }, wslBridgeSchemas.sftpReadResult)).data, 'base64'),
    close: async handle => { await call('sftp.closefile', { handle: Buffer.from(handle).toString('base64') }, wslBridgeSchemas.unitResult) },
    remove: async path => { await call('sftp.remove', { path }, wslBridgeSchemas.unitResult) },
    hardlink: async (oldPath, newPath) => { await call('sftp.hardlink', { oldPath, newPath }, wslBridgeSchemas.unitResult) },
    fsync: async handle => { await call('sftp.fsync', { handle: Buffer.from(handle).toString('base64') }, wslBridgeSchemas.unitResult) },
    dispose: () => { retire() },
  }
  return surface as SftpClient
}

type BridgeFilesSurface = Pick<SftpClient, 'realpath' | 'lstat' | 'readdirBounded' | 'openPreview' | 'fstatPreview' | 'readPreview' | 'readDownload' | 'closePreview' | 'dispose'>

function bridgeFilesClient(slot: ReadySlot, token: string, live: () => boolean, dispose: () => Promise<void>, signal: AbortSignal): SftpClient {
  const call = async <T>(method: string, params: object, schema: z.ZodType<T>, callerSignal = signal): Promise<T> => {
    if (!live()) throw new SftpConnectionLost('SFTP connection lost')
    const result = await slot.channel.request(method, { token, ...params }, schema, 30_000, callerSignal)
    if (!live()) throw new SftpConnectionLost('SFTP connection lost')
    return result
  }
  const read = async (handle: Buffer, offset: number, length: number, maxOffset: number): Promise<Buffer | undefined> => {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > maxOffset
      || !Number.isSafeInteger(length) || length < 1 || length > REMOTE_FILE_PREVIEW_LIMITS.blockBytes) throw new SftpInvalidContent()
    const result = await call('files.read', { handle: Buffer.from(handle).toString('base64'), offset, length }, wslBridgeSchemas.filesReadResult)
    if (result.data === null) return undefined
    const bytes = Buffer.from(result.data, 'base64')
    if (bytes.byteLength === 0 || bytes.byteLength > length) throw new SftpInvalidContent()
    return bytes
  }
  const surface: BridgeFilesSurface = {
    realpath: async path => (await call('files.realpath', { path }, wslBridgeSchemas.filesPathResult)).path,
    lstat: async path => (await call('files.lstat', { path }, wslBridgeSchemas.sftpLstatResult)).attrs as Awaited<ReturnType<SftpClient['lstat']>>,
    readdirBounded: async (path, listingSignal) => await call('files.list', { path }, wslBridgeSchemas.filesListingResult, AbortSignal.any([signal, listingSignal])),
    openPreview: async path => Buffer.from((await call('files.openfile', { path }, wslBridgeSchemas.filesHandleResult)).handle, 'base64'),
    fstatPreview: async handle => (await call('files.fstat', { handle: Buffer.from(handle).toString('base64') }, wslBridgeSchemas.sftpLstatResult)).attrs as Awaited<ReturnType<SftpClient['fstatPreview']>>,
    readPreview: async (handle, offset, length) => await read(handle, offset, length, REMOTE_FILE_PREVIEW_LIMITS.bytes),
    readDownload: async (handle, offset, length) => await read(handle, offset, length, REMOTE_FILES_DOWNLOAD_LIMITS.bytes),
    closePreview: async handle => { await call('files.closefile', { handle: Buffer.from(handle).toString('base64') }, wslBridgeSchemas.unitResult) },
    dispose: () => { void dispose().catch(() => {}) },
  }
  return surface as SftpClient
}

const personalConflict = (): SshEnvironmentError =>
  new SshEnvironmentError('personal-config-conflict', 'the effective SSH initiator configuration changed; reload and retry')
const personalUnavailable = (): SshEnvironmentError =>
  new SshEnvironmentError('remote-personal-unavailable', 'the selected WSL Bridge does not provide personal SSH management')
const personalIdentityFailure = (): SshEnvironmentError =>
  new SshEnvironmentError('host-identity-unverifiable', 'the SSH host identity could not be verified')
const personalListingFailure = (): SshEnvironmentError =>
  new SshEnvironmentError('remote-path-listing-failed', 'the SSH directory listing could not be completed')
const personalScanFailure = (): SshEnvironmentError =>
  new SshEnvironmentError('host-key-scan-failed', 'OpenSSH could not obtain a usable SSH host key')
const personalAccessKeyReconcile = (): SshEnvironmentError =>
  new SshEnvironmentError('access-key-reconcile-required', 'the WSL access-key edit outcome is uncertain')
const personalLinkFailure = (): ManifestError =>
  new ManifestError('ssh-config-link-failed', 'the WSL personal SSH configuration could not be linked')

const personalStableMessages = {
  'account-mismatch': 'the SSH alias resolves a different account',
  'host-key-mismatch': 'the SSH alias resolves a different host key',
  'host-identity-unverifiable': 'the SSH host identity could not be verified',
  'remote-path-listing-failed': 'the SSH directory listing could not be completed',
  'environment-not-found': 'the SSH environment is not saved',
  'host-key-scan-failed': 'OpenSSH could not obtain a usable SSH host key',
  'ssh-connect-host-key': 'OpenSSH could not complete the request.',
  'ssh-connect-auth': 'OpenSSH could not complete the request.',
  'ssh-connect-unreachable': 'OpenSSH could not complete the request.',
  'ssh-connect-timeout': 'The SSH process exceeded its time limit.',
  'ssh-connect-interrupted': 'OpenSSH could not complete the request.',
  'ssh-connect-unknown': 'OpenSSH could not complete the request.',
  'ssh-client-missing': 'The local ssh executable is unavailable.',
  'credential-not-found': 'the SSH credential was not found',
} as const

type PersonalStableCode = keyof typeof personalStableMessages
type PersonalTestDiagnosticCode = 'ssh-connect-host-key' | 'ssh-connect-auth' | 'ssh-connect-unreachable' | 'ssh-connect-timeout' | 'ssh-connect-interrupted' | 'ssh-connect-unknown' | 'ssh-client-missing'
type PersonalMethod = 'personal.aliases' | 'personal.identity' | 'personal.browse' | 'personal.scan' | 'personal.test' | 'personal.helper-install' | 'personal.access-key' | 'personal.link-publish' | 'personal.link-status'
type PersonalCapabilityMethod = 'personal.capabilities' | 'personal.scan-capability' | 'personal.test-capability' | 'personal.helper-install-capability' | 'personal.access-key-capability' | 'personal.link-capability'

const personalMethodFailure = (method: PersonalMethod): Error =>
  method === 'personal.helper-install' ? helperInstallUnexpectedError() : method === 'personal.browse' ? personalListingFailure() : method === 'personal.identity' ? personalIdentityFailure() : method === 'personal.scan' ? personalScanFailure() : method === 'personal.link-publish' || method === 'personal.link-status' ? personalLinkFailure() : personalUnavailable()

const mapPersonalError = (method: PersonalMethod, error: unknown): Error => {
  const code = (error as { code?: unknown })?.code
  if (method === 'personal.link-publish' || method === 'personal.link-status') {
    if (code === 'personal-config-conflict') return personalConflict()
    return personalLinkFailure()
  }
  if (method === 'personal.access-key') {
    if (typeof code === 'string' && ['account-mismatch', 'host-key-mismatch', 'host-identity-unverifiable', 'environment-not-found', 'credential-not-found'].includes(code)) {
      return new SshEnvironmentError(code, personalStableMessages[code as PersonalStableCode])
    }
    return personalAccessKeyReconcile()
  }
  if (method === 'personal.helper-install') {
    if (typeof code === 'string' && ['account-mismatch', 'host-key-mismatch', 'host-identity-unverifiable', 'environment-not-found', 'credential-not-found'].includes(code)) {
      return new SshEnvironmentError(code, personalStableMessages[code as PersonalStableCode])
    }
    return helperInstallUnexpectedError()
  }
  const allowed: readonly PersonalStableCode[] = method === 'personal.browse'
    ? ['account-mismatch', 'host-key-mismatch', 'host-identity-unverifiable', 'remote-path-listing-failed', 'environment-not-found']
    : method === 'personal.identity'
      ? ['account-mismatch', 'host-key-mismatch', 'host-identity-unverifiable']
      : method === 'personal.scan'
        ? ['host-key-scan-failed']
        : method === 'personal.test'
          ? ['account-mismatch', 'host-key-mismatch', 'host-identity-unverifiable', 'environment-not-found', 'ssh-connect-host-key', 'ssh-connect-auth', 'ssh-connect-unreachable', 'ssh-connect-timeout', 'ssh-connect-interrupted', 'ssh-connect-unknown', 'ssh-client-missing']
          : []
  if (typeof code === 'string' && (allowed as readonly string[]).includes(code)) {
    if (method === 'personal.test' && code.startsWith('ssh-')) {
      const diagnostic = code as PersonalTestDiagnosticCode
      const missing = diagnostic === 'ssh-client-missing'
      const authOrKey = diagnostic === 'ssh-connect-auth' || diagnostic === 'ssh-connect-host-key'
      const remediation = missing ? 'host' : authOrKey ? diagnostic === 'ssh-connect-auth' ? 'authentication' : 'host-key' : 'connection'
      return new HelperInstallError(diagnostic, personalStableMessages[diagnostic], {
        stage: missing ? 'host-preflight' : 'ssh-connect', retryable: !missing && !authOrKey, remediation,
      })
    }
    return new SshEnvironmentError(code, personalStableMessages[code as PersonalStableCode])
  }
  return personalMethodFailure(method)
}

class WslInitiatorRuntime implements SshInitiatorRuntime {
  private slot: ReadySlot | undefined
  private retired = false
  private readonly drains = new Set<Promise<void>>()
  private readonly options: WslOptions

  readonly personalManagement: WslPersonalManagement = {
    aliases: async operation => await this.personalRequest('personal.aliases', {}, wslBridgeSchemas.personalAliasesResult, operation, 5_000),
    resolveIdentity: async (alias, operation) => await this.personalRequest('personal.identity', { alias }, wslBridgeSchemas.personalIdentityResult, operation, 30_000),
    listDirectories: async (input, operation) => await this.personalRequest('personal.browse', input, wslBridgeSchemas.personalBrowseResult, operation, 45_000),
    scanHostKeys: async (hostname, port, operation) => (await this.personalRequest('personal.scan', { hostname, port }, wslBridgeSchemas.personalScanResult, operation, 35_000, 'personal.scan-capability')).keys,
    testConnection: async (input, operation) => await this.personalRequest('personal.test', input, wslBridgeSchemas.personalTestResult, operation, 40_000, 'personal.test-capability'),
    installHelper: async (input, operation) => {
      const result = await this.personalRequest('personal.helper-install', input, wslBridgeSchemas.personalInstallHelperResult, operation, 480_000, 'personal.helper-install-capability')
      if (result.ok) return result.helper
      throw new HelperInstallError(result.code, managementHelperMessage(result.code), result.details)
    },
    editAccessKey: async (input, operation) => {
      let wire
      try {
        wire = wslBridgeSchemas.personalAccessKeyParams.parse(input)
        validateManagementAccessKey(wire.accessKey.publicKey, wire.accessKey.id)
      } catch {
        throw new SshEnvironmentError('credential-generation-failed', 'the SSH access key could not be generated or validated')
      }
      await this.personalRequest('personal.access-key', wire, wslBridgeSchemas.unitResult, operation, 45_000, 'personal.access-key-capability')
    },
    publishLink: async (input, operation) => {
      let wire
      try {
        wire = wslBridgeSchemas.personalLinkPublishParams.parse(input)
      } catch {
        throw personalLinkFailure()
      }
      const receipt = await this.personalRequest('personal.link-publish', wire, wslBridgeSchemas.personalLinkReceipt, operation, 120_000, 'personal.link-capability')
      if (receipt.store !== wire.store || receipt.digest !== wire.digest) throw personalLinkFailure()
      return receipt
    },
    linkStatus: async (input, operation) => {
      let wire
      try {
        wire = wslBridgeSchemas.personalLinkStatusParams.parse(input)
      } catch {
        throw personalLinkFailure()
      }
      const result = await this.personalRequest('personal.link-status', wire, wslBridgeSchemas.personalLinkStatusResult, operation, 10_000, 'personal.link-capability')
      return result.linked
    },
    proveLink: async (input, operation) => {
      if (input.toolEnvironmentId === undefined) throw personalLinkFailure()
      let wire
      try {
        wire = wslBridgeSchemas.personalLinkStatusParams.parse(input)
      } catch {
        throw personalLinkFailure()
      }
      const result = await this.personalRequest('personal.link-status', wire, wslBridgeSchemas.personalLinkStatusResult, operation, 3_500, 'personal.link-capability')
      return result.linked ? result.stamp : undefined
    },
  }

  constructor(options: WslOptions) {
    this.options = options
  }

  get deployment(): DeploymentManifest {
    return this.slot?.ready === true && !this.slot.retired ? this.slot.manifest : unavailableManifest
  }

  get capability(): { readonly eligible: boolean; readonly reason?: string } {
    return this.slot?.ready === true && !this.slot.retired && !this.retired ? { eligible: true } : { eligible: false, reason: 'wsl-bridge-unavailable' }
  }

  get filesAvailable(): boolean {
    const slot = this.slot
    return slot !== undefined && this.current(slot) && slot.filesAvailable
  }

  private current(slot: ReadySlot): boolean {
    return !this.retired && this.slot === slot && slot.ready && !slot.retired
  }

  private trackClose(slot: ReadySlot, graceful: boolean): void {
    const drain = (async () => {
      let outcome = 'wsl-bridge-close-local-unknown'
      try {
        if (graceful) {
          await slot.channel.request('close', {}, wslBridgeSchemas.closeResult, 3_000)
          outcome = 'wsl-bridge-close-local-acknowledged'
        }
      } catch {
        // The ACK only confirms the bounded Linux runtime close flow, not remote Helper cleanup.
      } finally {
        slot.channel.close()
        try { this.options.logger.debug(outcome) } catch {}
      }
    })()
    this.drains.add(drain)
    void drain.finally(() => this.drains.delete(drain))
  }

  private invalidate(slot: ReadySlot, notify: boolean, graceful = true): void {
    if (slot.retired) return
    const wasReady = slot.ready
    slot.retired = true
    slot.ready = false
    if (this.slot === slot) this.slot = undefined
    for (const record of slot.helpers.values()) record.alive = false
    for (const record of slot.sftps.values()) record.alive = false
    slot.helpers.clear()
    slot.helperOpenings.clear()
    slot.sftps.clear()
    slot.sftpOpenings.clear()
    this.trackClose(slot, graceful && wasReady)
    if (notify) {
      try { this.options.onLoss?.() } catch {}
    }
  }

  private launchRunner(): WslBridgeRunner {
    if (this.options.runnerFor !== undefined) return this.options.runnerFor()
    if (this.options.runner !== undefined) return this.options.runner
    if (process.platform !== 'win32' && this.options.start === undefined) throw new Error('wsl-initiator-platform')
    const launch = wslBridgeLaunch(this.options.facts, this.options.pin)
    const options = { stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], windowsHide: true as const }
    const child = (this.options.start ?? ((file, args, spawnOptions) => spawn(file, [...args], spawnOptions)))(launch.file, launch.args, options)
    child.stderr.on('data', () => {})
    child.stderr.resume()
    child.once('error', () => { child.stdout.destroy(lostError()) })
    child.once('exit', () => { child.stdout.destroy(lostError()) })
    return { input: child.stdout, output: child.stdin, close: () => { child.kill() } }
  }

  rebind(manifest: DeploymentManifest | undefined): void | Promise<void> {
    if (this.retired) return
    if (manifest === undefined) {
      const existing = this.slot
      if (existing !== undefined) this.invalidate(existing, false)
      return
    }
    if (!sameInitiatorIdentity(manifest.personalInitiator, this.options.facts.identity)) {
      this.retireInitiator()
      return
    }
    const wire = deploymentManifestCanonicalJson(manifest)
    const digest = manifestDigest(manifest)
    const existing = this.slot
    if (existing !== undefined && !existing.retired && existing.digest === digest) return existing.activation
    if (existing !== undefined) this.invalidate(existing, false)
    const owned = JSON.parse(wire) as DeploymentManifest
    const runner = this.launchRunner()
    const slot: ReadySlot = {
      manifest: owned,
      wire,
      digest,
      channel: undefined as never,
      ready: false,
      retired: false,
      activation: undefined,
      helpers: new Map(),
      helperOpenings: new Map(),
      sftps: new Map(),
      sftpOpenings: new Map(),
      filesAvailable: false,
    }
    try {
      slot.channel = new WslBridgeChannel(runner, () => {
        if (this.slot === slot) this.invalidate(slot, true, false)
      })
    } catch (error) {
      try { runner.close() } catch {}
      throw error
    }
    this.slot = slot
    slot.activation = this.activate(slot)
    return slot.activation
  }

  private async activate(slot: ReadySlot): Promise<void> {
    try {
      const nonce = randomUUID()
      const ack = await slot.channel.request('bridge.manifest', {
        protocol: 1,
        release: WSL_BRIDGE_RELEASE,
        nonce,
        digest: slot.digest,
        manifest: slot.wire,
      }, wslBridgeAckSchema, 30_000)
      if (this.slot !== slot || slot.retired) return
      if (ack.protocol !== 1 || ack.release !== WSL_BRIDGE_RELEASE || ack.nonce !== nonce || ack.digest !== slot.digest) throw new Error('wsl-bridge-protocol-invalid')
      if (slot.manifest.bindings.some(binding => binding.directoryListing === 'stable-path')) {
        slot.filesAvailable = await slot.channel.request('files.capability', {}, wslBridgeSchemas.filesCapabilityResult, 1_000).then(() => true, () => false)
        if (this.slot !== slot || slot.retired) return
      }
      slot.ready = true
      this.options.logger.debug('WSL Bridge runtime ACKed')
    } catch {
      if (this.slot === slot) this.invalidate(slot, true, false)
      this.options.logger.warn('the WSL Bridge runtime is unavailable')
    }
  }

  private assertPersonalCurrent(slot: ReadySlot, operation: WslPersonalManagementOperation): void {
    operation.assertCurrent()
    if (!this.current(slot)) throw personalConflict()
  }

  private async personalRequest<T>(method: PersonalMethod, params: unknown, schema: z.ZodType<T>, operation: WslPersonalManagementOperation, timeoutMs: number, capabilityMethod: PersonalCapabilityMethod = 'personal.capabilities'): Promise<T> {
    let slot: ReadySlot
    try {
      slot = this.requireSlot()
    } catch {
      operation.assertCurrent()
      throw personalUnavailable()
    }
    this.assertPersonalCurrent(slot, operation)
    const capabilitySchema = capabilityMethod === 'personal.scan-capability' ? wslBridgeSchemas.personalScanCapabilityResult
      : capabilityMethod === 'personal.test-capability' ? wslBridgeSchemas.personalTestCapabilityResult
        : capabilityMethod === 'personal.helper-install-capability' ? wslBridgeSchemas.personalInstallHelperCapabilityResult
          : capabilityMethod === 'personal.access-key-capability' ? wslBridgeSchemas.personalAccessKeyCapabilityResult
            : capabilityMethod === 'personal.link-capability' ? wslBridgeSchemas.personalLinkCapabilityResult
              : wslBridgeSchemas.personalCapabilitiesResult
    try {
      await slot.channel.request(capabilityMethod, {}, capabilitySchema, 3_000, operation.signal)
    } catch {
      this.assertPersonalCurrent(slot, operation)
      throw personalUnavailable()
    }
    this.assertPersonalCurrent(slot, operation)
    operation.signal.throwIfAborted()
    if (method === 'personal.helper-install' || method === 'personal.access-key') operation.onRemoteStart?.()
    try {
      const result = await slot.channel.request(method, params, schema, timeoutMs, operation.signal)
      this.assertPersonalCurrent(slot, operation)
      return result
    } catch (error) {
      this.assertPersonalCurrent(slot, operation)
      throw mapPersonalError(method, error)
    }
  }

  private requireSlot(): ReadySlot {
    const slot = this.slot
    if (slot === undefined || !this.current(slot)) throw new Error('WSL Bridge runtime unavailable')
    return slot
  }

  private invalidateHelper(slot: ReadySlot, record: HelperRecord): void {
    if (!record.alive && record.disposeStarted) return
    record.alive = false
    if (slot.helpers.get(record.key) === record) slot.helpers.delete(record.key)
    if (!record.disposeStarted) {
      record.disposeStarted = true
      if (!slot.retired) void slot.channel.request('helper.dispose', { token: record.token }, wslBridgeSchemas.unitResult, 3_000).catch(() => {})
    }
  }

  private makeHelperEnvironment(slot: ReadySlot, key: string, environmentId: string, opened: { token: string; generation: string; hello: Readonly<Record<string, unknown>> }): HelperRecord {
    // The caller carries this exact argv through final admission. Abandoned preparations can be collected.
    const tickets = new WeakMap<readonly string[], string>()
    const record = {
      key,
      token: opened.token,
      generation: opened.generation,
      alive: true,
      disposeStarted: false,
      environment: undefined as never,
    } as HelperRecord
    const current = (): void => {
      if (!record.alive || !this.current(slot)) throw lostError()
    }
    const environment: SshEnvironment = {
      environmentId,
      generation: opened.generation,
      hello: opened.hello,
      fs: undefined,
      sandbox: {
        confine: async (argv, policy, signal) => {
          current()
          const result = await slot.channel.request('helper.confine', { token: record.token, argv, policy }, wslBridgeSchemas.helperConfineResult, 30_000, signal)
          Object.freeze(result.argv)
          tickets.set(result.argv, result.ticket)
          return { argv: result.argv, enforcement: result.enforcement }
        },
      },
      subprocess: {
        spawn: (spec: unknown) => {
          current()
          const parsed = sanitizeSpawnSpec(spec)
          // Schema parsing clones argv. Look up the original preparation object.
          const { argv } = spec as { argv: readonly string[] }
          const ticket = tickets.get(argv)
          if (ticket === undefined) throw new Error('spawn was not preceded by a matching confinement')
          tickets.delete(argv)
          return this.spawnBridgeProcess(slot, record.token, ticket, parsed)
        },
      },
      assertAlive: () => current(),
      dispose: async () => { this.invalidateHelper(slot, record) },
    }
    record.environment = environment
    return record
  }

  private async openHelperFresh(slot: ReadySlot, key: string, environmentId: string, workspace: string | undefined, expectedDigest: string | undefined): Promise<HelperRecord> {
    const opening = slot.channel.request('helper.open', {
      environmentId,
      ...(workspace === undefined ? {} : { workspace }),
      ...(expectedDigest === undefined ? {} : { expectedDigest }),
    }, wslBridgeSchemas.helperOpenResult).then(opened => {
      if (!this.current(slot)) {
        void slot.channel.request('helper.dispose', { token: opened.token }, wslBridgeSchemas.unitResult, 3_000).catch(() => {})
        throw lostError()
      }
      const record = this.makeHelperEnvironment(slot, key, environmentId, opened)
      slot.helpers.set(key, record)
      return record
    }).finally(() => {
      if (slot.helperOpenings.get(key) === opening) slot.helperOpenings.delete(key)
    })
    slot.helperOpenings.set(key, opening)
    return await opening
  }

  async open(environmentId: string, workspace?: string, expectedDigest?: string): Promise<SshEnvironment> {
    const slot = this.requireSlot()
    verifyExpectedDigest(slot, environmentId, expectedDigest)
    const key = `${environmentId}\0${workspace ?? ''}`
    for (let attempt = 0; attempt < 2; attempt++) {
      const cached = slot.helpers.get(key)
      const record = cached ?? await (slot.helperOpenings.get(key) ?? this.openHelperFresh(slot, key, environmentId, workspace, expectedDigest))
      try {
        await slot.channel.request('helper.health', { token: record.token }, wslBridgeSchemas.helperHealthResult, 10_000)
        if (!this.current(slot) || !record.alive) throw lostError()
        return record.environment
      } catch (error) {
        this.invalidateHelper(slot, record)
        if (cached === undefined) throw error
      }
    }
    throw lostError()
  }

  generationOf(environmentId: string, workspace?: string): string {
    const slot = this.slot
    if (slot === undefined || !slot.ready || slot.retired) return 'stale'
    const record = slot.helpers.get(`${environmentId}\0${workspace ?? ''}`)
    return record?.alive === true ? record.generation : 'stale'
  }

  markStale(environmentId: string, workspace?: string, generation?: string): void {
    const slot = this.slot
    if (slot === undefined) return
    const key = `${environmentId}\0${workspace ?? ''}`
    const record = slot.helpers.get(key)
    if (record === undefined || (generation !== undefined && record.generation !== generation)) return
    this.invalidateHelper(slot, record)
  }

  private spawnBridgeProcess(slot: ReadySlot, helperToken: string, ticket: string, spec: WslBridgeSpawnSpec): {
    readonly started: Promise<void>
    readonly done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
    waitForExit(signal?: AbortSignal): Promise<boolean>
    terminate(): void
    readonly collected: Record<string, { readFrom(offset: number): { text: string; nextOffset: number; lossy?: boolean } }>
  } {
    const launched = slot.channel.request('helper.spawn', { token: helperToken, ticket, spec }, wslBridgeSchemas.helperSpawnResult).then(result => result.process)
    void launched.catch(() => {})
    const snapshots: Record<'stdout' | 'stderr', { text: string; nextOffset: number; lossy: boolean }> = {
      stdout: { text: '', nextOffset: 0, lossy: false },
      stderr: { text: '', nextOffset: 0, lossy: false },
    }
    const drain = async (token: string, stream: 'stdout' | 'stderr'): Promise<void> => {
      let cursor = 0
      let text = ''
      let totalBytes = 0
      let lossy = false
      for (;;) {
        const part = await slot.channel.request('process.output', { token, stream, cursor }, wslBridgeSchemas.processOutputResult, 30_000)
        if (part.nextCursor !== cursor + part.text.length || part.nextCursor > spec.stdio[stream].maxBytes || (!part.done && part.nextCursor === cursor)) throw lostError()
        text += part.text
        cursor = part.nextCursor
        totalBytes = part.totalBytes
        lossy ||= part.lossy
        if (part.done) break
      }
      snapshots[stream] = { text, nextOffset: totalBytes, lossy }
    }
    // The token is released as soon as both facts are known: the final output
    // snapshot was collected and the exit confirmation was answered. A retained
    // token is not a live remote process, so it must neither consume the
    // Bridge's process budget nor pin the collected buffers for 30 seconds;
    // the fallback only covers callers that never ask for a confirmation.
    let token: string | undefined
    let settled = false
    let confirmed = false
    let released = false
    let exitConfirmed: boolean | undefined
    const release = (): void => {
      if (released || !settled || !confirmed || token === undefined) return
      released = true
      void slot.channel.request('process.dispose', { token }, wslBridgeSchemas.unitResult, 3_000).catch(() => {})
    }
    const started = launched.then(async opened => {
      token = opened
      await slot.channel.request('process.started', { token: opened }, wslBridgeSchemas.processStartedResult, 30_000)
    })
    void started.catch(() => {})
    const done = launched.then(async opened => {
      token = opened
      try {
        const outcome = await slot.channel.request('process.done', { token: opened }, wslBridgeSchemas.processDoneResult, 3_600_000 + spec.graceMs + 60_000)
        await Promise.all([drain(opened, 'stdout'), drain(opened, 'stderr')])
        return { exitCode: outcome.exitCode, signal: outcome.signal as NodeJS.Signals | null }
      } finally {
        settled = true
        const timer = setTimeout(() => { confirmed = true; release() }, 30_000)
        timer.unref()
        release()
      }
    })
    void done.catch(() => {})
    const collectedFor = (stream: 'stdout' | 'stderr') => ({
      readFrom: (offset: number) => {
        if (offset !== 0) throw new Error('WSL Bridge output reads are zero-offset final snapshots')
        return snapshots[stream]
      },
    })
    return {
      started,
      done,
      collected: { stdout: collectedFor('stdout'), stderr: collectedFor('stderr') },
      waitForExit: async signal => {
        if (released) {
          // The recorded confirmation answers every later call, but a caller
          // that cancels the call in the same turn still observes false.
          await Promise.resolve()
          return signal?.aborted === true ? false : exitConfirmed ?? false
        }
        try {
          const opened = await launched
          const result = await slot.channel.request('process.wait', { token: opened, timeoutMs: 60_000 }, wslBridgeSchemas.processWaitResult, 65_000, signal)
          exitConfirmed = result.exited
          confirmed = true
          release()
          return result.exited
        } catch (error) {
          confirmed = true
          release()
          if (signal?.aborted === true) return false
          throw error
        }
      },
      terminate: () => {
        void launched.then(async token => { await slot.channel.request('process.terminate', { token }, wslBridgeSchemas.unitResult, 3_000) }).catch(() => {})
      },
    }
  }

  private invalidateSftp(slot: ReadySlot, key: string | undefined, record: SftpRecord): void {
    if (!record.alive && record.disposeStarted) return
    record.alive = false
    if (key !== undefined && slot.sftps.get(key) === record) slot.sftps.delete(key)
    if (!record.disposeStarted) {
      record.disposeStarted = true
      if (!slot.retired) void slot.channel.request('sftp.dispose', { token: record.token }, wslBridgeSchemas.unitResult, 3_000).catch(() => {})
    }
  }

  private makeSftpRecord(slot: ReadySlot, opened: { token: string; generation: string }): SftpRecord {
    const record: SftpRecord = { token: opened.token, generation: opened.generation, client: undefined as never, alive: true, disposeStarted: false }
    record.client = bridgeSftpClient(slot, record)
    return record
  }

  private async openSharedSftpFresh(slot: ReadySlot, environmentId: string, expectedDigest: string | undefined): Promise<SftpRecord> {
    const opening = slot.channel.request('sftp.open', {
      environmentId,
      ...(expectedDigest === undefined ? {} : { expectedDigest }),
    }, wslBridgeSchemas.sftpOpenResult).then(opened => {
      if (!this.current(slot)) {
        void slot.channel.request('sftp.dispose', { token: opened.token }, wslBridgeSchemas.unitResult, 3_000).catch(() => {})
        throw lostError()
      }
      const record = this.makeSftpRecord(slot, opened)
      slot.sftps.set(environmentId, record)
      return record
    }).finally(() => {
      if (slot.sftpOpenings.get(environmentId) === opening) slot.sftpOpenings.delete(environmentId)
    })
    slot.sftpOpenings.set(environmentId, opening)
    return await opening
  }

  async openSftp(environmentId: string, signal?: AbortSignal, expectedDigest?: string): Promise<SftpEnvironment> {
    const slot = this.requireSlot()
    signal?.throwIfAborted()
    verifyExpectedDigest(slot, environmentId, expectedDigest)
    const record = slot.sftps.get(environmentId) ?? await (slot.sftpOpenings.get(environmentId) ?? this.openSharedSftpFresh(slot, environmentId, expectedDigest))
    signal?.throwIfAborted()
    if (!record.alive || !this.current(slot)) throw lostError()
    if (record.environment !== undefined) return record.environment
    const environment: SftpEnvironment = {
      environmentId,
      generation: record.generation,
      client: record.client,
      version: { version: 3, extensions: {} } as SftpVersion,
      dispose: async () => { this.invalidateSftp(slot, environmentId, record) },
    }
    record.environment = environment
    return environment
  }

  sftpGenerationOf(environmentId: string): string {
    const slot = this.slot
    if (slot === undefined || !slot.ready || slot.retired) return 'stale'
    const record = slot.sftps.get(environmentId)
    return record?.alive === true ? record.generation : 'stale'
  }

  markSftpStale(environmentId: string, generation?: string): void {
    const slot = this.slot
    if (slot === undefined) return
    const record = slot.sftps.get(environmentId)
    if (record === undefined || (generation !== undefined && record.generation !== generation)) return
    this.invalidateSftp(slot, environmentId, record)
  }

  async disposeSftp(environment: SftpEnvironment): Promise<void> {
    await environment.dispose()
  }

  async openFilesSftp(environmentId: string, signal: AbortSignal, expectedDigest: string): Promise<SftpEnvironment & { live(): boolean }> {
    const slot = this.requireSlot()
    signal.throwIfAborted()
    if (!slot.filesAvailable) throw new SshEnvironmentError('capability-unsupported', 'the selected WSL Bridge does not provide Files SFTP')
    verifyExpectedDigest(slot, environmentId, expectedDigest)
    const token = randomUUID()
    let closing: Promise<void> | undefined
    const live = (): boolean => closing === undefined && !signal.aborted && this.current(slot)
    const dispose = (): Promise<void> => closing ??= (async () => {
      signal.removeEventListener('abort', abort)
      if (!slot.retired) await slot.channel.request('files.dispose', { token }, wslBridgeSchemas.unitResult, 3_000)
    })()
    const abort = (): void => { void dispose().catch(() => {}) }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const opened = await slot.channel.request('files.open', { token, environmentId, expectedDigest }, wslBridgeSchemas.sftpOpenResult, 30_000, signal)
      if (!live() || opened.token !== token) throw lostError()
      if (opened.version.version !== 3) throw new SshEnvironmentError('capability-unsupported', 'Files requires SFTP v3')
      const client = bridgeFilesClient(slot, token, live, dispose, signal)
      return { environmentId, generation: opened.generation, version: opened.version, client, live, dispose }
    } catch (error) {
      await dispose().catch(() => {})
      throw error
    }
  }

  async openTransferSftp(environmentId: string, signal: AbortSignal, expectedDigest?: string): Promise<{ client: SftpClient; generation: string; live(): boolean; dispose(): Promise<void> }> {
    const slot = this.requireSlot()
    signal.throwIfAborted()
    verifyExpectedDigest(slot, environmentId, expectedDigest)
    const opened = await slot.channel.request('sftp.open', {
      environmentId,
      ...(expectedDigest === undefined ? {} : { expectedDigest }),
    }, wslBridgeSchemas.sftpOpenResult, 30_000, signal)
    if (signal.aborted || !this.current(slot)) {
      await slot.channel.request('sftp.dispose', { token: opened.token }, wslBridgeSchemas.unitResult, 3_000).catch(() => {})
      throw lostError()
    }
    const record = this.makeSftpRecord(slot, opened)
    const release = (): void => { this.invalidateSftp(slot, undefined, record) }
    const abort = (): void => release()
    if (signal.aborted) release()
    else signal.addEventListener('abort', abort, { once: true })
    return {
      client: record.client,
      generation: record.generation,
      live: () => record.alive && this.current(slot),
      dispose: async () => {
        signal.removeEventListener('abort', abort)
        this.invalidateSftp(slot, undefined, record)
      },
    }
  }

  retireInitiator(): void {
    if (this.retired) return
    this.retired = true
    const slot = this.slot
    if (slot !== undefined) this.invalidate(slot, false)
  }

  async disposeAll(): Promise<void> {
    this.retireInitiator()
    await Promise.allSettled([...this.drains])
  }
}

export function createWslInitiator(options: WslOptions): SshInitiatorBackend & {
  readonly kind: 'wsl'
  readonly runtime: SshInitiatorRuntime & RemoteFilesManager
} {
  return { kind: 'wsl', runtime: new WslInitiatorRuntime(options) }
}
