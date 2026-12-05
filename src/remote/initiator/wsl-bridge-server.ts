/** Linux-side WSL Bridge RPC server. It owns only manager-issued environment, process, and SFTP tokens. */
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { SshRpcPeer } from '@deepseek-ai/dsh-ssh/protocol'
import type { SftpEnvironment, SshEnvironment, SshEnvironmentManager } from '../ssh-environment.ts'
import { SftpConnectionLost } from '../sftp.ts'
import type { RemoteEnvironment } from '../manifest.ts'
import type { RemoteDirectoryListing } from '../personal/remote-paths.ts'
import type { ConnectionTest, ScannedHostKey } from '../personal/operations.ts'
import { HELPER_INSTALL_FAILURE_CODES } from './management-helper-install.ts'
import { HelperInstallError } from '../personal/helper-error.ts'
import type { ManagementHelperRecord } from './management-helper-install.ts'
import { encodeWslBridgeError, wslBridgeManifestParamsSchema, wslBridgeProtocolError, BRIDGE_MAX_FRAME, BRIDGE_MAX_REQUESTS, wslBridgeSchemas, type WslPersonalAccessKey, type WslPersonalBrowse, type WslPersonalIdentity, type WslPersonalInstallHelper, type WslPersonalLinkPublish, type WslPersonalLinkStatus, type WslPersonalTest } from './wsl-bridge-wire.ts'
import { validateManagementAccessKey } from './management-access-key.ts'
import type { WslLinkReceipt } from './wsl-personal-link.ts'

interface Ticket { readonly argv: readonly string[]; readonly expires: number }
interface HelperEntry { readonly environment: SshEnvironment; readonly generation: string; readonly workspace: string | undefined; readonly tickets: Map<string, Ticket> }
interface ProcessHandle {
  readonly done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
  terminate(): void | Promise<void>
  waitForExit?(signal?: AbortSignal): Promise<boolean>
  readonly collected: Record<string, { readFrom(offset: number): { text: string; nextOffset: number; lossy?: boolean } }>
}
interface ProcessEntry { readonly handle: ProcessHandle; readonly helper: string; doneSettled: boolean; settledOrder?: number }
interface SftpEntry { readonly environment: SftpEnvironment; readonly generation: string }
interface FilesEntry {
  readonly abort: AbortController
  opening: Promise<void>
  environment?: SftpEnvironment & { live(): boolean }
  closing?: Promise<void>
}

/** Guest-provided read-only personal management implementation. Secrets may enter only through the bounded private browse params. */
export interface WslGuestPersonalManagement {
  aliases(signal: AbortSignal): Promise<{ aliases: string[] }>
  resolveIdentity(alias: string, signal: AbortSignal): Promise<WslPersonalIdentity>
  listDirectories(environment: RemoteEnvironment, params: WslPersonalBrowse, signal: AbortSignal): Promise<RemoteDirectoryListing>
  scanHostKeys(hostname: string, port: number, signal: AbortSignal): Promise<readonly ScannedHostKey[]>
  testConnection(environment: RemoteEnvironment, params: WslPersonalTest, signal: AbortSignal): Promise<ConnectionTest>
  installHelper?(environment: RemoteEnvironment, params: WslPersonalInstallHelper, signal: AbortSignal): Promise<ManagementHelperRecord>
  editAccessKey?(environment: RemoteEnvironment, params: WslPersonalAccessKey, signal: AbortSignal): Promise<void>
  publishLink?(environments: readonly RemoteEnvironment[], params: WslPersonalLinkPublish, signal: AbortSignal): Promise<WslLinkReceipt>
  linkStatus?(environments: readonly RemoteEnvironment[], params: WslPersonalLinkStatus, signal: AbortSignal): Promise<{ linked: boolean; stamp?: string }>
}

const fixed = (error: unknown): never => { throw encodeWslBridgeError(error) }
const unit = { ok: true as const }

function personalResult<T>(value: unknown, schema: { parse(input: unknown): T }, code: string): T {
  try {
    const parsed = schema.parse(value)
    if (Buffer.byteLength(JSON.stringify(parsed)) > 1_800_000) throw new Error('personal result too large')
    return parsed
  } catch {
    throw Object.assign(new Error('WSL Bridge operation failed'), { code })
  }
}

const helperInstallUncertainty = () => ({
  ok: false as const,
  code: 'helper-stage-unexpected' as const,
  details: { stage: 'remote-install' as const, retryable: false, remediation: 'verify' as const, remoteState: 'may-have-changed' as const },
})

function helperInstallFailure(error: HelperInstallError): unknown {
  if (!(HELPER_INSTALL_FAILURE_CODES as readonly string[]).includes(error.code)) return helperInstallUncertainty()
  const candidate = {
    ok: false as const,
    code: error.code,
    details: {
      stage: error.details.stage,
      remediation: error.details.remediation,
      retryable: error.details.retryable,
      ...(error.details.exitCode === undefined ? {} : { exitCode: error.details.exitCode }),
      ...(error.details.remoteState === undefined ? {} : { remoteState: error.details.remoteState }),
    },
  }
  const parsed = wslBridgeSchemas.personalInstallHelperResult.safeParse(candidate)
  return parsed.success ? parsed.data : helperInstallUncertainty()
}

const MAX_HELPERS = 32
const MAX_PROCESSES = 32
/** Exited processes stay addressable for the Host's post-exit confirmation until it disposes them. */
const MAX_RETAINED_PROCESSES = MAX_PROCESSES * 4
const MAX_SFTP = 32
const MAX_FILES_SFTP = 8
const MAX_TICKETS = 32
const TICKET_TTL_MS = 30_000

async function bounded<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('WSL Bridge close timed out')), timeoutMs) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export class WslBridgeServer {
  private readonly peer: SshRpcPeer
  private readonly prepare: (params: unknown) => Promise<SshEnvironmentManager>
  private manager: SshEnvironmentManager | undefined
  private handshakeRequested = false
  private handshakeDone = false
  private readonly helpers = new Map<string, HelperEntry>()
  private readonly processes = new Map<string, ProcessEntry>()
  private processSequence = 0
  private readonly sftps = new Map<string, SftpEntry>()
  private readonly files = new Map<string, FilesEntry>()
  private closed = false
  private closing: Promise<{ closed: true }> | undefined
  private readonly managementLifetime = new AbortController()
  private readonly managementTasks = new Set<Promise<unknown>>()

  private async runPersonal<T>(signal: AbortSignal, use: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const scope = AbortSignal.any([signal, this.managementLifetime.signal])
    scope.throwIfAborted()
    const task = (async () => {
      const result = await use(scope)
      scope.throwIfAborted()
      return result
    })()
    this.managementTasks.add(task)
    try { return await task } finally { this.managementTasks.delete(task) }
  }

  constructor(input: Readable, output: Writable, prepare: (params: unknown) => Promise<SshEnvironmentManager>, private readonly management?: WslGuestPersonalManagement) {
    this.prepare = prepare
    this.peer = new SshRpcPeer(input, output, BRIDGE_MAX_FRAME, BRIDGE_MAX_REQUESTS, (method, params, signal) => this.handle(method, params, signal))
    this.peer.once('closed', () => { void this.beginClose().catch(() => {}) })
  }

  private helper(tokenValue: unknown): HelperEntry {
    const entry = this.helpers.get(String(tokenValue))
    if (entry === undefined) throw new Error('unknown helper token')
    return entry
  }

  private processEntry(tokenValue: unknown): ProcessEntry {
    const entry = this.processes.get(String(tokenValue))
    if (entry === undefined) throw new Error('unknown process token')
    return entry
  }

  /** Only remote processes that have not exited consume the concurrency budget. */
  private activeProcesses(): number {
    let active = 0
    for (const entry of this.processes.values()) if (!entry.doneSettled) active += 1
    return active
  }

  /** Bound the exited entries the Host has not disposed yet; earliest exit first. */
  private retainCompletedProcesses(): void {
    const completed = [...this.processes].filter(([, entry]) => entry.doneSettled)
    if (completed.length <= MAX_RETAINED_PROCESSES) return
    completed.sort((left, right) => (left[1].settledOrder ?? Number.MAX_SAFE_INTEGER) - (right[1].settledOrder ?? Number.MAX_SAFE_INTEGER))
    for (const [token] of completed.slice(0, completed.length - MAX_RETAINED_PROCESSES)) this.processes.delete(token)
  }

  private sftpEntry(tokenValue: unknown): SftpEntry {
    const entry = this.sftps.get(String(tokenValue))
    if (entry === undefined) throw new Error('unknown SFTP token')
    return entry
  }

  private filesClient(token: string): SftpEnvironment['client'] {
    const entry = this.files.get(token)
    if (entry?.environment === undefined || entry.abort.signal.aborted || !entry.environment.live()) throw new SftpConnectionLost('SFTP connection lost')
    return entry.environment.client
  }

  private async disposeFiles(token: string): Promise<void> {
    const entry = this.files.get(token)
    if (entry === undefined) return
    entry.abort.abort()
    return await (entry.closing ??= (async () => {
      try {
        await entry.opening.catch(() => {})
        await entry.environment?.dispose()
      } finally { this.files.delete(token) }
    })())
  }

  private pruneTickets(entry: HelperEntry): void {
    const now = Date.now()
    for (const [ticket, record] of entry.tickets) if (record.expires <= now) entry.tickets.delete(ticket)
  }

  private async terminateHelperProcesses(token: string): Promise<void> {
    const endings: Promise<unknown>[] = []
    for (const entry of this.processes.values()) {
      if (entry.helper !== token) continue
      endings.push(Promise.resolve(entry.handle.terminate()).catch(() => {}))
    }
    await Promise.allSettled(endings)
  }

  private async handle(method: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
    try {
      if (method === 'close') return await this.beginClose()
      if (this.closed) throw new Error('WSL Bridge is closed')
      if (method === 'bridge.manifest') {
        if (this.handshakeRequested) throw new Error('WSL Bridge manifest is already bound')
        this.handshakeRequested = true
        const params = wslBridgeManifestParamsSchema.parse(raw)
        const manager = await this.prepare(params)
        if (this.closed || signal.aborted) {
          await manager.disposeAll().catch(() => {})
          throw new Error('manifest bind cancelled')
        }
        this.manager = manager
        this.handshakeDone = true
        return { protocol: params.protocol, release: params.release, nonce: params.nonce, digest: params.digest }
      }
      if (!this.handshakeDone || this.manager === undefined) throw wslBridgeProtocolError()
      const manager = this.manager
      const management = this.management
      switch (method) {
        case 'personal.capabilities': {
          wslBridgeSchemas.empty.parse(raw)
          if (management === undefined) throw wslBridgeProtocolError()
          return personalResult({ version: 1 as const }, wslBridgeSchemas.personalCapabilitiesResult, 'remote-personal-unavailable')
        }
        case 'personal.scan-capability': {
          wslBridgeSchemas.empty.parse(raw)
          if (management === undefined) throw wslBridgeProtocolError()
          return personalResult({ version: 1 as const }, wslBridgeSchemas.personalScanCapabilityResult, 'remote-personal-unavailable')
        }
        case 'personal.scan': {
          const params = wslBridgeSchemas.personalScanParams.parse(raw)
          if (management === undefined) throw wslBridgeProtocolError()
          const keys = await this.runPersonal(signal, scope => management.scanHostKeys(params.hostname, params.port, scope))
          return personalResult({ keys }, wslBridgeSchemas.personalScanResult, 'host-key-scan-failed')
        }
        case 'personal.test-capability': {
          wslBridgeSchemas.empty.parse(raw)
          if (management === undefined) throw wslBridgeProtocolError()
          return personalResult({ version: 1 as const }, wslBridgeSchemas.personalTestCapabilityResult, 'remote-personal-unavailable')
        }
        case 'personal.test': {
          const params = wslBridgeSchemas.personalTestParams.parse(raw)
          if (management === undefined) throw wslBridgeProtocolError()
          const environment = manager.deployment.environments.find(entry => entry.environmentId === params.environmentId)
          if (environment === undefined) throw Object.assign(new Error('WSL Bridge operation failed'), { code: 'environment-not-found' })
          const result = await this.runPersonal(signal, scope => management.testConnection(environment, params, scope))
          return personalResult(result, wslBridgeSchemas.personalTestResult, 'ssh-connect-unknown')
        }
        case 'personal.helper-install-capability': {
          wslBridgeSchemas.empty.parse(raw)
          if (management?.installHelper === undefined) throw wslBridgeProtocolError()
          return personalResult({ version: 1 as const }, wslBridgeSchemas.personalInstallHelperCapabilityResult, 'remote-personal-unavailable')
        }
        case 'personal.helper-install': {
          const params = wslBridgeSchemas.personalInstallHelperParams.parse(raw)
          if (management?.installHelper === undefined) throw wslBridgeProtocolError()
          const environment = manager.deployment.environments.find(entry => entry.environmentId === params.environmentId)
          if (environment === undefined) throw Object.assign(new Error('WSL Bridge operation failed'), { code: 'environment-not-found' })
          try {
            const result = await this.runPersonal(signal, scope => management.installHelper!(environment, params, scope))
            return personalResult({ ok: true as const, helper: result }, wslBridgeSchemas.personalInstallHelperResult, 'helper-stage-unexpected')
          } catch (error) {
            if (error instanceof HelperInstallError) {
              return personalResult(helperInstallFailure(error), wslBridgeSchemas.personalInstallHelperResult, 'helper-stage-unexpected')
            }
            throw error
          }
        }
        case 'personal.access-key-capability': {
          wslBridgeSchemas.empty.parse(raw)
          if (management?.editAccessKey === undefined) throw wslBridgeProtocolError()
          return personalResult({ version: 1 as const }, wslBridgeSchemas.personalAccessKeyCapabilityResult, 'remote-personal-unavailable')
        }
        case 'personal.access-key': {
          const params = wslBridgeSchemas.personalAccessKeyParams.parse(raw)
          if (management?.editAccessKey === undefined) throw wslBridgeProtocolError()
          validateManagementAccessKey(params.accessKey.publicKey, params.accessKey.id)
          const environment = manager.deployment.environments.find(entry => entry.environmentId === params.environmentId)
          if (environment === undefined) throw Object.assign(new Error('WSL Bridge operation failed'), { code: 'environment-not-found' })
          await this.runPersonal(signal, scope => management.editAccessKey!(environment, params, scope))
          return unit
        }
        case 'personal.link-capability': {
          wslBridgeSchemas.empty.parse(raw)
          if (management?.publishLink === undefined || management.linkStatus === undefined) throw wslBridgeProtocolError()
          return personalResult({ version: 1 as const }, wslBridgeSchemas.personalLinkCapabilityResult, 'remote-personal-unavailable')
        }
        case 'personal.link-publish': {
          const params = wslBridgeSchemas.personalLinkPublishParams.parse(raw)
          if (management?.publishLink === undefined || management.linkStatus === undefined) throw wslBridgeProtocolError()
          const environments = params.targets.map(target => {
            const environment = manager.deployment.environments.find(entry => entry.environmentId === target.environmentId)
            if (environment === undefined) throw Object.assign(new Error('WSL Bridge operation failed'), { code: 'environment-not-found' })
            return environment
          })
          const result = await this.runPersonal(signal, scope => management.publishLink!(environments, params, scope))
          return personalResult(result, wslBridgeSchemas.personalLinkReceipt, 'ssh-config-link-failed')
        }
        case 'personal.link-status': {
          const params = wslBridgeSchemas.personalLinkStatusParams.parse(raw)
          if (management?.publishLink === undefined || management.linkStatus === undefined) throw wslBridgeProtocolError()
          const environments = params.environmentIds.map(environmentId => {
            const environment = manager.deployment.environments.find(entry => entry.environmentId === environmentId)
            if (environment === undefined) throw Object.assign(new Error('WSL Bridge operation failed'), { code: 'environment-not-found' })
            return environment
          })
          const linked = await this.runPersonal(signal, scope => management.linkStatus!(environments, params, scope))
          return personalResult(linked, wslBridgeSchemas.personalLinkStatusResult, 'ssh-config-link-failed')
        }
        case 'personal.aliases': {
          wslBridgeSchemas.empty.parse(raw)
          if (management === undefined) throw wslBridgeProtocolError()
          const result = await this.runPersonal(signal, scope => management.aliases(scope))
          return personalResult(result, wslBridgeSchemas.personalAliasesResult, 'remote-personal-unavailable')
        }
        case 'personal.identity': {
          const params = wslBridgeSchemas.personalIdentityParams.parse(raw)
          if (management === undefined) throw wslBridgeProtocolError()
          const result = await this.runPersonal(signal, scope => management.resolveIdentity(params.alias, scope))
          return personalResult(result, wslBridgeSchemas.personalIdentityResult, 'host-identity-unverifiable')
        }
        case 'personal.browse': {
          const params = wslBridgeSchemas.personalBrowseParams.parse(raw)
          if (management === undefined) throw wslBridgeProtocolError()
          const environment = manager.deployment.environments.find(entry => entry.environmentId === params.environmentId)
          if (environment === undefined) throw Object.assign(new Error('WSL Bridge operation failed'), { code: 'environment-not-found' })
          const result = await this.runPersonal(signal, scope => management.listDirectories(environment, params, scope))
          return personalResult(result, wslBridgeSchemas.personalBrowseResult, 'remote-path-listing-failed')
        }
        case 'helper.open': {
          if (this.helpers.size >= MAX_HELPERS) throw new Error('too many active helpers')
          const params = wslBridgeSchemas.helperOpenParams.parse(raw)
          const environment = await manager.open(params.environmentId, params.workspace, params.expectedDigest)
          if (signal.aborted || this.closed) { void environment.dispose().catch(() => {}); throw new Error('open cancelled') }
          if (this.helpers.size >= MAX_HELPERS) { void environment.dispose().catch(() => {}); throw new Error('too many active helpers') }
          const id = randomUUID()
          this.helpers.set(id, { environment, generation: environment.generation, workspace: params.workspace, tickets: new Map() })
          return { token: id, generation: environment.generation, hello: environment.hello }
        }
        case 'helper.dispose': {
          const params = wslBridgeSchemas.helperTokenParams.parse(raw)
          const entry = this.helpers.get(params.token)
          if (entry !== undefined) {
            this.helpers.delete(params.token)
            await this.terminateHelperProcesses(params.token)
            await entry.environment.dispose().catch(() => {})
          }
          return unit
        }
        case 'helper.health': {
          const params = wslBridgeSchemas.helperTokenParams.parse(raw)
          this.helper(params.token).environment.assertAlive()
          return unit
        }
        case 'helper.confine': {
          const params = wslBridgeSchemas.helperConfineParams.parse(raw)
          const entry = this.helper(params.token)
          if (entry.workspace === undefined || params.policy.workspaceRoot !== entry.workspace) throw new Error('confinement workspace does not match the helper binding')
          this.pruneTickets(entry)
          if (entry.tickets.size >= MAX_TICKETS) throw new Error('too many pending confinement tickets')
          const confined = await entry.environment.sandbox.confine(params.argv, params.policy, signal)
          if (signal.aborted) throw new Error('confinement cancelled')
          const ticket = randomUUID()
          entry.tickets.set(ticket, { argv: Object.freeze([...confined.argv]), expires: Date.now() + TICKET_TTL_MS })
          return { argv: confined.argv, enforcement: confined.enforcement, ticket }
        }
        case 'helper.spawn': {
          const params = wslBridgeSchemas.helperSpawnParams.parse(raw)
          const entry = this.helper(params.token)
          this.retainCompletedProcesses()
          if (this.activeProcesses() >= MAX_PROCESSES) throw Object.assign(new Error('too many active processes'), { code: 'too-many-active-processes' })
          this.pruneTickets(entry)
          const ticket = entry.tickets.get(params.ticket)
          if (ticket === undefined) throw new Error('unknown or consumed spawn ticket')
          entry.tickets.delete(params.ticket)
          if (ticket.argv.length !== params.spec.argv.length || ticket.argv.some((part, index) => part !== params.spec.argv[index])) throw new Error('spawn argv does not match its confinement ticket')
          if (entry.workspace === undefined) throw new Error('helper workspace is unavailable')
          const relative = posix.relative(entry.workspace, params.spec.cwd)
          if (relative === '..' || relative.startsWith('../') || posix.isAbsolute(relative)) throw new Error('spawn cwd escapes the helper workspace')
          if (this.activeProcesses() >= MAX_PROCESSES) throw Object.assign(new Error('too many active processes'), { code: 'too-many-active-processes' })
          const spec = {
            ...params.spec,
            env: params.spec.env === undefined ? undefined : Object.fromEntries(Object.entries(params.spec.env).map(([key, value]) => [key, value ?? undefined])),
          } as never
          const handle = entry.environment.subprocess.spawn(spec) as ProcessHandle
          const id = randomUUID()
          const processEntry: ProcessEntry = { handle, helper: params.token, doneSettled: false }
          this.processes.set(id, processEntry)
          const settle = (): void => { processEntry.doneSettled = true; processEntry.settledOrder = ++this.processSequence }
          void Promise.resolve(handle.done).then(settle, settle)
          return { process: id }
        }
        case 'process.started': {
          const params = wslBridgeSchemas.helperTokenParams.parse(raw)
          const entry = this.processEntry(params.token)
          await (entry.handle as { started?: Promise<void> }).started
          signal.throwIfAborted()
          return { started: true as const }
        }
        case 'process.done': {
          const params = wslBridgeSchemas.helperTokenParams.parse(raw)
          const outcome = await this.processEntry(params.token).handle.done
          return { exitCode: outcome.exitCode, signal: outcome.signal }
        }
        case 'process.output': {
          const params = wslBridgeSchemas.processOutputParams.parse(raw)
          const entry = this.processEntry(params.token)
          if (!entry.doneSettled) throw new Error('process output is not final')
          const collected = entry.handle.collected[params.stream]
          if (collected === undefined) throw new Error('process stream is not collected')
          const snapshot = collected.readFrom(0)
          if (params.cursor > snapshot.text.length) throw new Error('process output cursor is outside the final snapshot')
          const text = snapshot.text.slice(params.cursor, params.cursor + 65_536)
          const nextCursor = params.cursor + text.length
          return { text, nextCursor, done: nextCursor >= snapshot.text.length, totalBytes: snapshot.nextOffset, lossy: snapshot.lossy ?? false }
        }
        case 'process.terminate': {
          const params = wslBridgeSchemas.helperTokenParams.parse(raw)
          await this.processEntry(params.token).handle.terminate()
          return unit
        }
        case 'process.wait': {
          const params = wslBridgeSchemas.processWaitParams.parse(raw)
          const entry = this.processEntry(params.token)
          if (entry.handle.waitForExit === undefined) return { exited: false }
          try {
            const waitSignal = AbortSignal.any([signal, AbortSignal.timeout(params.timeoutMs)])
            return { exited: await entry.handle.waitForExit(waitSignal) }
          } catch (error) {
            if (signal.aborted) return { exited: false }
            throw error
          }
        }
        case 'process.dispose': {
          const params = wslBridgeSchemas.helperTokenParams.parse(raw)
          const entry = this.processes.get(params.token)
          if (entry === undefined) return unit
          try {
            if (!entry.doneSettled) await entry.handle.terminate()
          } finally {
            this.processes.delete(params.token)
          }
          return unit
        }

        case 'files.capability': {
          wslBridgeSchemas.empty.parse(raw)
          return { version: 1 }
        }
        case 'files.open': {
          const params = wslBridgeSchemas.filesOpenParams.parse(raw)
          if (this.files.size >= MAX_FILES_SFTP || this.files.has(params.token)) throw new Error('too many active Files SFTP endpoints or duplicate token')
          const entry: FilesEntry = { abort: new AbortController(), opening: Promise.resolve() }
          this.files.set(params.token, entry)
          const scope = AbortSignal.any([entry.abort.signal, signal])
          entry.opening = (async () => {
            entry.environment = await manager.openFilesSftp(params.environmentId, scope, params.expectedDigest)
            scope.throwIfAborted()
          })()
          try {
            await entry.opening
            return { token: params.token, generation: entry.environment!.generation, version: entry.environment!.version }
          } catch (error) {
            await this.disposeFiles(params.token).catch(() => {})
            throw error
          }
        }
        case 'files.dispose': {
          const params = wslBridgeSchemas.sftpTokenParams.parse(raw)
          await this.disposeFiles(params.token)
          return unit
        }
        case 'files.realpath': {
          const params = wslBridgeSchemas.filesPathParams.parse(raw)
          return { path: await this.filesClient(params.token).realpath(params.path) }
        }
        case 'files.lstat': {
          const params = wslBridgeSchemas.filesPathParams.parse(raw)
          return { attrs: await this.filesClient(params.token).lstat(params.path) }
        }
        case 'files.list': {
          const params = wslBridgeSchemas.filesPathParams.parse(raw)
          return await this.filesClient(params.token).readdirBounded(params.path, signal)
        }
        case 'files.openfile': {
          const params = wslBridgeSchemas.filesPathParams.parse(raw)
          const handle = await this.filesClient(params.token).openPreview(params.path)
          return { handle: handle.toString('base64') }
        }
        case 'files.fstat': {
          const params = wslBridgeSchemas.filesHandleParams.parse(raw)
          return { attrs: await this.filesClient(params.token).fstatPreview(Buffer.from(params.handle, 'base64')) }
        }
        case 'files.closefile': {
          const params = wslBridgeSchemas.filesHandleParams.parse(raw)
          await this.filesClient(params.token).closePreview(Buffer.from(params.handle, 'base64'))
          return unit
        }
        case 'files.read': {
          const params = wslBridgeSchemas.filesReadParams.parse(raw)
          const data = await this.filesClient(params.token).readDownload(Buffer.from(params.handle, 'base64'), params.offset, params.length)
          return { data: data?.toString('base64') ?? null }
        }
        case 'sftp.open': {
          if (this.sftps.size >= MAX_SFTP) throw new Error('too many active SFTP endpoints')
          const params = wslBridgeSchemas.sftpOpenParams.parse(raw)
          const environment = await manager.openTransferSftp(params.environmentId, signal, params.expectedDigest)
          if (signal.aborted || this.closed) { void environment.dispose().catch(() => {}); throw new Error('open cancelled') }
          if (this.sftps.size >= MAX_SFTP) { void environment.dispose().catch(() => {}); throw new Error('too many active SFTP endpoints') }
          const id = randomUUID()
          this.sftps.set(id, { environment, generation: environment.generation })
          return { token: id, generation: environment.generation, version: environment.version }
        }
        case 'sftp.dispose': {
          const params = wslBridgeSchemas.sftpTokenParams.parse(raw)
          const entry = this.sftps.get(params.token)
          if (entry !== undefined) {
            this.sftps.delete(params.token)
            await entry.environment.dispose().catch(() => {})
          }
          return unit
        }
        case 'sftp.realpath': {
          const params = wslBridgeSchemas.sftpRealpathParams.parse(raw)
          return { path: await this.sftpEntry(params.token).environment.client.realpath(params.path) }
        }
        case 'sftp.lstat': {
          const params = wslBridgeSchemas.sftpLstatParams.parse(raw)
          return { attrs: await this.sftpEntry(params.token).environment.client.lstat(params.path) }
        }
        case 'sftp.openfile': {
          const params = wslBridgeSchemas.sftpOpenFileParams.parse(raw)
          const handle = await this.sftpEntry(params.token).environment.client.open(params.path, params.pflags, params.permissions)
          return { handle: Buffer.from(handle).toString('base64') }
        }
        case 'sftp.read': {
          const params = wslBridgeSchemas.sftpReadParams.parse(raw)
          const data = await this.sftpEntry(params.token).environment.client.read(Buffer.from(params.handle, 'base64'), BigInt(params.offset), params.length)
          return { data: Buffer.from(data).toString('base64') }
        }
        case 'sftp.write': {
          const params = wslBridgeSchemas.sftpWriteParams.parse(raw)
          await this.sftpEntry(params.token).environment.client.write(Buffer.from(params.handle, 'base64'), BigInt(params.offset), Buffer.from(params.data, 'base64'))
          return unit
        }
        case 'sftp.closefile': {
          const params = wslBridgeSchemas.sftpHandleParams.parse(raw)
          await this.sftpEntry(params.token).environment.client.close(Buffer.from(params.handle, 'base64'))
          return unit
        }
        case 'sftp.remove': {
          const params = wslBridgeSchemas.sftpRemoveParams.parse(raw)
          await this.sftpEntry(params.token).environment.client.remove(params.path)
          return unit
        }
        case 'sftp.hardlink': {
          const params = wslBridgeSchemas.sftpHardlinkParams.parse(raw)
          await this.sftpEntry(params.token).environment.client.hardlink(params.oldPath, params.newPath)
          return unit
        }
        case 'sftp.fsync': {
          const params = wslBridgeSchemas.sftpHandleParams.parse(raw)
          await this.sftpEntry(params.token).environment.client.fsync(Buffer.from(params.handle, 'base64'))
          return unit
        }
        default:
          throw wslBridgeProtocolError()
      }
    } catch (error) {
      fixed(error)
    }
  }

  private beginClose(): Promise<{ closed: true }> {
    if (this.closing !== undefined) return this.closing
    this.closed = true
    this.managementLifetime.abort()
    const processes = [...this.processes.values()]
    const helpers = [...this.helpers.values()].map(entry => entry.environment)
    const sftps = [...this.sftps.values()].map(entry => entry.environment)
    const files = [...this.files.keys()]
    const manager = this.manager
    this.processes.clear()
    this.helpers.clear()
    this.sftps.clear()
    const work = (async (): Promise<{ closed: true }> => {
      const cleanup = (async () => {
        await Promise.allSettled(processes.map(entry => Promise.resolve(entry.handle.terminate())))
        await Promise.allSettled([
          ...this.managementTasks,
          ...helpers.map(environment => environment.dispose()),
          ...sftps.map(environment => environment.dispose()),
          ...files.map(token => this.disposeFiles(token)),
          manager?.disposeAll() ?? Promise.resolve(),
        ])
      })()
      await bounded(cleanup, 2_500)
      return { closed: true as const }
    })()
    this.closing = work
    return work
  }

  async close(): Promise<void> {
    await this.beginClose().catch(() => {})
  }
}

export function serveWslBridge(input: Readable, output: Writable, prepare: (params: unknown) => Promise<SshEnvironmentManager>, management?: WslGuestPersonalManagement): WslBridgeServer {
  return new WslBridgeServer(input, output, prepare, management)
}
