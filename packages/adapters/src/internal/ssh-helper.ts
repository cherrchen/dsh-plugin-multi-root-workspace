/**
 * Production trusted OpenSSH Helper session for the S6-5 remote feature.
 *
 * The session launches the exact Host-pinned upstream helper over an isolated
 * OpenSSH configuration, verifies its protocol v3 hello/identity, carries each
 * helper stream through a dedicated direct SSH relay authenticated with the
 * helper-issued TLS-PSK capability, and performs confined probes, sandbox
 * confinement and process lifecycle over that same verified RPC session.
 * No raw/shell exec or SFTP operation is used for remote execution.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/internal/ssh-helper
 */

import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Duplex } from 'node:stream'
import { connect, getCiphers, type ConnectionOptions, type TLSSocket } from 'node:tls'
import {
  fail,
  ok,
  type Budget,
  type Denial,
  type Hash,
  type Id,
  type Owned,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { buildSshConnectionConfig, shellQuote, type SshConnectionConfig } from './ssh-args.ts'
import { validateHostTarget, verifyKnownHostsFile } from './ssh-known-hosts.ts'
import { loadHostSshPackage, type HostSshPackage } from './host-ssh-package.ts'

const UPSTREAM_PSK_CIPHER = 'PSK-AES256-GCM-SHA384'
const FALLBACK_PSK_CIPHER = 'ECDHE-PSK-CHACHA20-POLY1305'
const HELPER_PROTOCOL_VERSION = 3
const DEFAULT_LEASE_MS = 30_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_HELLO_TIMEOUT_MS = 15_000
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000
const MAX_FRAME_BYTES = 64 * 1024 * 1024
const MAX_PENDING = 128
const MAX_RELAYS = 32
const MAX_PROBE_STDOUT = 32 * 1024
const MAX_PROBE_STDERR = 16 * 1024
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

const RELAY_SOURCE = [
  "const { createConnection } = require('node:net')",
  'const socket = createConnection({ path: process.argv[1], allowHalfOpen: true })',
  'const fail = () => { socket.destroy(); process.stdin.destroy(); process.exitCode = 1 }',
  "socket.on('error', fail); process.stdin.on('error', fail); process.stdout.on('error', fail)",
  "socket.once('end', () => process.stdout.end()); socket.once('close', () => process.stdin.destroy())",
  'process.stdin.pipe(socket); socket.pipe(process.stdout)',
].join('; ')

export const PROBE_SCRIPT = [
  "const fs = require('node:fs')",
  'const s = fs.statSync(process.argv[1], { bigint: true })',
  'process.stdout.write(JSON.stringify({ real: fs.realpathSync(process.argv[1]), dev: String(s.dev), ino: String(s.ino), isDirectory: s.isDirectory() }))',
].join('; ')

const PASSTHROUGH_SCHEMA = Object.freeze({ parse(value: unknown): unknown { return value } })
const BOOLEAN_SCHEMA = Object.freeze({
  parse(value: unknown): boolean {
    if (typeof value !== 'boolean') throw new Error('the helper response is not a boolean')
    return value
  },
})

class HelperOperationError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'HelperOperationError'
  }
}

export type TrustedSshHelperEndpoint = Readonly<{
  origin: Readonly<{ session: string }>
  environmentId: string
  rootId: string
  connectionId: string
  host: string
  port: number
  path: string
  hostKey: string
  configVersion: string
  helper?: Readonly<{ sha256: Hash; protocol: number; integrity?: 1 | 2; treeSha256?: Hash }> | null
  platform?: 'linux' | 'darwin'
  nodePath?: string
  helperPath?: string
}>

export type TrustedSshHelperConfinePolicy = Readonly<{
  mode: 'read-only' | 'workspace-write'
  workspaceRoot: string
  sessionId: string
}>

export type TrustedSshHelperSpawnRequest = Readonly<{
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

export type TrustedSshHelperProcessExit = Readonly<{
  exitCode: number | null
  signal: string | null
}>

export type TrustedSshHelperOutputListener = (stream: 'stdout' | 'stderr', chunk: Uint8Array) => void

export type TrustedSshHelperSpawnHandle = Owned & Readonly<{
  readonly reconcileId: Id
  readonly started: Promise<Result<true>>
  readonly exited: Promise<Result<TrustedSshHelperProcessExit>>
  onOutput(listener: TrustedSshHelperOutputListener): () => void
  terminate(): void
  waitForExit(timeoutMs: number): Promise<boolean>
}>

export type TrustedSshHelperSession = Readonly<{
  readonly generation: string
  readonly digest: Hash
  readonly protocol: number
  currentGeneration(): string
  probe(path: string, budget: Budget): Promise<Result<{ kind: 'object'; value: string }>>
  confine(
    argv: readonly string[],
    policy: TrustedSshHelperConfinePolicy,
    signal: AbortSignal,
  ): Promise<{ enforcement: string; argv: readonly string[] }>
  spawn(request: TrustedSshHelperSpawnRequest, budget: Budget): Promise<Result<TrustedSshHelperSpawnHandle>>
  dispose(): Promise<void>
}>

export type TrustedSshHelperConnection = Readonly<{
  connectionId: string
  environmentId: string
  host: string
  port: number
  user: string
  platform?: string
  hostKeyFingerprint: string
}>

export type TrustedSshHelperPortOptions = Readonly<{
  hostAnchor?: string
  expectedRelease?: string
  supportedReleases?: readonly string[]
  sshBinary?: string
  sshPrefixArgs?: readonly string[]
  credentialRoot?: string
  configFile?: string
  knownHostsFile?: string
  identityFile?: string
  user?: string
  leaseMs?: number
  requestTimeoutMs?: number
  closeTimeoutMs?: number
  helloTimeoutMs?: number
  resolveConnection?: (environmentId: string) => Promise<TrustedSshHelperConnection | undefined> | TrustedSshHelperConnection | undefined
  identityFileFor?: (connection: TrustedSshHelperConnection) => string | undefined
}>

export type OpenTrustedSshHelper = (
  endpoint: TrustedSshHelperEndpoint,
  budget: Budget,
) => Promise<Result<TrustedSshHelperSession>>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Normalized absolute POSIX path without `.`/`..`, backslashes or control characters. */
export function normalizedAbsolutePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false
  if (!value.startsWith('/') || value.includes('\\') || hasControlCharacter(value)) return false
  if (value === '/') return true
  return value.split('/').slice(1).every(part => part !== '' && part !== '.' && part !== '..')
}

function pathWithin(root: string, candidate: string): boolean {
  if (root === '/') return candidate.startsWith('/')
  return candidate === root || candidate.startsWith(`${root}/`)
}

function resolveCwdRelative(root: string, relativePath: string): string | undefined {
  if (typeof relativePath !== 'string') return undefined
  if (relativePath === '') return root
  if (relativePath.startsWith('/') || relativePath.includes('\\') || hasControlCharacter(relativePath)) return undefined
  const segments = relativePath.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return undefined
  }
  const resolved = root === '/' ? `/${segments.join('/')}` : `${root}/${segments.join('/')}`
  return normalizedAbsolutePath(resolved) ? resolved : undefined
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function remainingBudgetMs(budget: Budget): number | undefined {
  if (!Number.isFinite(budget.deadlineMonoMs)) return undefined
  return budget.deadlineMonoMs - performance.now()
}

function checkBudget(budget: Budget): Denial | undefined {
  if (budget.signal.aborted) return { code: 'cancelled', message: 'the remote operation was cancelled' }
  const remaining = remainingBudgetMs(budget)
  if (remaining !== undefined && remaining <= 0) return { code: 'timeout', message: 'the remote operation deadline elapsed' }
  return undefined
}

function timedSignal(budget: Budget, extra?: AbortSignal, capMs?: number): AbortSignal {
  const signals: AbortSignal[] = [budget.signal]
  if (extra !== undefined) signals.push(extra)
  const remaining = remainingBudgetMs(budget)
  if (remaining !== undefined) signals.push(AbortSignal.timeout(Math.max(1, Math.ceil(remaining))))
  if (capMs !== undefined) signals.push(AbortSignal.timeout(Math.max(1, Math.ceil(capMs))))
  return AbortSignal.any(signals)
}

function signalError(signal: AbortSignal): HelperOperationError {
  if (signal.reason instanceof Error && (signal.reason.name === 'TimeoutError' || signal.reason.message.includes('deadline'))) {
    return new HelperOperationError('timeout', 'the remote operation deadline elapsed')
  }
  return new HelperOperationError('cancelled', 'the remote operation was cancelled')
}

function mapError(error: unknown, fallback: HelperOperationError): HelperOperationError {
  if (error instanceof HelperOperationError) return error
  if (error instanceof Error && error.name === 'TimeoutError') {
    return new HelperOperationError('timeout', 'the remote operation deadline elapsed')
  }
  return fallback
}

function pskCipher(): string {
  const available = new Set(getCiphers().map(name => name.toLowerCase()))
  if (available.has(UPSTREAM_PSK_CIPHER.toLowerCase())) return UPSTREAM_PSK_CIPHER
  if (available.has(FALLBACK_PSK_CIPHER.toLowerCase())) return FALLBACK_PSK_CIPHER
  throw new HelperOperationError('capability-missing', 'SSH helper stream TLS-PSK is unsupported on this runtime')
}

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
const WRITE_ONLY = fsConstants.O_WRONLY ?? 1
const CREATE_EXCLUSIVE = (fsConstants.O_CREAT ?? 64) | (fsConstants.O_EXCL ?? 128)

async function writeProtectedConfigFile(file: string, content: string): Promise<Result<void>> {
  if (!isAbsolute(file) || file.includes('\0') || hasControlCharacters(file)) {
    return fail('invalid-config', 'the isolated SSH config path is invalid')
  }
  const directory = dirname(file)
  try {
    const info = await lstat(directory)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return fail('store-path-unsafe', 'the SSH credential directory is not a real directory')
    }
  } catch {
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') await chmod(directory, 0o700)
    } catch {
      return fail('store-path-unsafe', 'the SSH credential directory cannot be created')
    }
  }
  const temporary = join(directory, `.${randomUUID()}.ssh_config.tmp`)
  let handle: FileHandle | undefined
  try {
    handle = await open(temporary, WRITE_ONLY | CREATE_EXCLUSIVE | NO_FOLLOW, 0o600)
    const bytes = Buffer.from(content, 'utf8')
    let offset = 0
    while (offset < bytes.length) {
      const written = await handle.write(bytes, offset, bytes.length - offset, offset)
      if (written.bytesWritten <= 0) return fail('io-error', 'the SSH config write made no progress')
      offset += written.bytesWritten
    }
    if (process.platform !== 'win32') await handle.chmod(0o600)
    await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temporary, file)
    return ok(undefined)
  } catch {
    if (handle !== undefined) await handle.close().catch(() => {})
    await unlink(temporary).catch(() => {})
    return fail('store-path-unsafe', 'the isolated SSH config could not be written')
  }
}

type HelperHandleState = {
  readonly id: string
  readonly stdout: TLSSocket
  readonly stderr: TLSSocket
  closed: boolean
  exited: boolean
  terminateRequested: boolean
  detachOutput: (() => void) | undefined
}

function helloOf(value: unknown): {
  protocol: number
  hash: string
  kind: string
  platform: string
  nodeVersion: string
  executable: string
  root: string
  workspace: string
  bootstrapHash?: string
} {
  if (!isRecord(value)) throw new HelperOperationError('endpoint-withheld', 'the SSH helper hello is malformed')
  const { protocol, hash, kind, platform, nodeVersion, executable, root, workspace, bootstrapHash } = value
  if (typeof protocol !== 'number' || typeof hash !== 'string' || typeof kind !== 'string'
    || typeof platform !== 'string' || typeof nodeVersion !== 'string'
    || typeof executable !== 'string' || typeof root !== 'string' || typeof workspace !== 'string'
    || (bootstrapHash !== undefined && typeof bootstrapHash !== 'string')) {
    throw new HelperOperationError('endpoint-withheld', 'the SSH helper hello is malformed')
  }
  return {
    protocol,
    hash,
    kind,
    platform,
    nodeVersion,
    executable,
    root,
    workspace,
    ...(bootstrapHash === undefined ? {} : { bootstrapHash }),
  }
}

function preparedOf(value: unknown): {
  id: string
  streams: { stdout?: { path: string; capability: string }; stderr?: { path: string; capability: string } }
} {
  if (!isRecord(value) || typeof value.id !== 'string' || !isRecord(value.streams)) {
    throw new HelperOperationError('connection-failed', 'the SSH helper process reservation is malformed')
  }
  const streams: { stdout?: { path: string; capability: string }; stderr?: { path: string; capability: string } } = {}
  for (const name of ['stdout', 'stderr'] as const) {
    const entry = value.streams[name]
    if (entry === undefined) continue
    if (!isRecord(entry) || typeof entry.path !== 'string' || typeof entry.capability !== 'string') {
      throw new HelperOperationError('connection-failed', 'the SSH helper stream endpoint is malformed')
    }
    streams[name] = { path: entry.path, capability: entry.capability }
  }
  return { id: value.id, streams }
}

function doneOf(value: unknown): { exitCode: number | null; signal: string | null } {
  if (!isRecord(value) || !isRecord(value.outcome)) {
    throw new HelperOperationError('connection-failed', 'the SSH helper process result is malformed')
  }
  const { exitCode, signal } = value.outcome
  if (!(exitCode === null || (typeof exitCode === 'number' && Number.isInteger(exitCode)))) {
    throw new HelperOperationError('connection-failed', 'the SSH helper process exit code is malformed')
  }
  if (!(signal === null || typeof signal === 'string')) {
    throw new HelperOperationError('connection-failed', 'the SSH helper process signal is malformed')
  }
  return { exitCode, signal }
}

function confineResultOf(value: unknown): { enforcement: string; argv: readonly string[] } {
  if (!isRecord(value) || typeof value.enforcement !== 'string' || !Array.isArray(value.argv)
    || value.argv.length === 0 || value.argv.some(entry => typeof entry !== 'string')) {
    throw new HelperOperationError('connection-failed', 'the SSH helper confinement result is malformed')
  }
  return { enforcement: value.enforcement, argv: value.argv as string[] }
}

/** Open one authenticated TLS-PSK stream over a dedicated direct SSH relay child. */
async function authenticateRelayStream(
  child: ChildProcessWithoutNullStreams,
  capability: string,
  signal: AbortSignal,
  onLoss: () => void,
): Promise<TLSSocket> {
  let duplex: Duplex | undefined
  let locallyClosing = false
  let lossReported = false
  const reportLoss = (): void => {
    if (lossReported || locallyClosing || signal.aborted) return
    lossReported = true
    try { onLoss() } catch { /* loss notification must not alter teardown */ }
  }
  child.on('error', () => { reportLoss(); duplex?.destroy(new Error('SSH stream relay disconnected')) })
  child.once('exit', code => { if (code !== 0) reportLoss() })
  child.stderr.resume()
  try {
    signal.throwIfAborted()
    const ciphers = pskCipher()
    duplex = Duplex.from({ readable: child.stdout, writable: child.stdin })
    duplex.on('error', () => {})
    const stream = connect({
      socket: duplex,
      allowHalfOpen: true,
      ciphers,
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
      rejectUnauthorized: true,
      pskCallback: () => ({ identity: 'dsh-stream', psk: Buffer.from(capability, 'hex') }),
      checkServerIdentity: () => undefined,
    } as ConnectionOptions & { allowHalfOpen?: boolean })
    stream.on('error', () => { reportLoss() })
    const closable = stream as unknown as { end: (...args: unknown[]) => unknown; destroy: (error?: Error) => unknown }
    const end = closable.end.bind(stream)
    closable.end = (...args: unknown[]) => { locallyClosing = true; return end(...args) }
    const destroy = closable.destroy.bind(stream)
    closable.destroy = (error?: Error) => {
      if (error === undefined) locallyClosing = true
      return destroy(error)
    }
    const abort = (): void => { destroy(new Error('SSH stream relay disconnected')) }
    signal.addEventListener('abort', abort, { once: true })
    stream.once('close', hadError => {
      signal.removeEventListener('abort', abort)
      // TLS completion only flushes ciphertext to the local pipe. SSH can
      // still be forwarding the last records when the peer half-closes first.
      if (!hadError && stream.readableEnded && stream.writableFinished && !signal.aborted) {
        if (child.exitCode !== null || child.signalCode !== null) return
        const timer = setTimeout(() => child.kill(), 5_000)
        timer.unref()
        child.once('close', () => clearTimeout(timer))
        return
      }
      duplex?.destroy()
      child.kill()
    })
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = (): void => {
        stream.off('secureConnect', secured)
        stream.off('error', failed)
        stream.off('close', failed)
        clearTimeout(timer)
      }
      const secured = (): void => {
        if (settled) return
        settled = true
        cleanup()
        stream.disableRenegotiation()
        stream.pause()
        resolve()
      }
      const failed = (): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(new HelperOperationError('connection-failed', 'the SSH helper stream authentication failed'))
      }
      const timer = setTimeout(failed, 10_000)
      timer.unref?.()
      stream.once('secureConnect', secured)
      stream.once('error', failed)
      stream.once('close', failed)
    })
    return stream
  } catch (error) {
    duplex?.destroy()
    child.kill()
    if (error instanceof HelperOperationError) throw error
    if (signal.aborted) throw signalError(signal)
    throw new HelperOperationError('connection-failed', 'the SSH helper stream authentication failed')
  }
}

async function openSession(input: {
  readonly endpoint: TrustedSshHelperEndpoint
  readonly package: HostSshPackage
  readonly config: SshConnectionConfig
  readonly prefixArgs: readonly string[]
  readonly nodePath: string
  readonly helperPath: string
  readonly workspace: string
  readonly leaseMs: number
  readonly requestTimeoutMs: number
  readonly closeTimeoutMs: number
  readonly helloTimeoutMs: number
}): Promise<Result<TrustedSshHelperSession>> {
  const { endpoint, package: hostPackage, config, prefixArgs, nodePath, helperPath, workspace } = input
  const { protocol, schemas } = hostPackage
  const generation = randomUUID()
  const digest = endpoint.helper!.sha256
  const sshArgsPrefix = [
    ...prefixArgs,
    '-T',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no',
    '-o', 'RemoteCommand=none',
  ]

  const spawnSsh = (command: string): ChildProcessWithoutNullStreams => {
    const args = [...sshArgsPrefix, ...config.baseArgs, config.destination, command]
    return nodeSpawn(config.sshBinary, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })
  }

  const command = [nodePath, '--disable-sigusr1', helperPath].map(shellQuote).join(' ')
  let child: ChildProcessWithoutNullStreams
  try {
    child = spawnSsh(command)
  } catch {
    return fail('connection-failed', 'the SSH helper process could not be started')
  }

  let stopping = false
  let failure: Error | undefined
  let ready = false
  let heartbeat: NodeJS.Timeout | undefined
  let pendingBeat: Promise<void> | undefined
  let relayCount = 0
  const relays = new Set<ChildProcessWithoutNullStreams>()
  const liveStreams = new Set<TLSSocket>()
  const handles = new Set<HelperHandleState>()
  const life = new AbortController()
  let childClosed = false
  const closed = new Promise<void>(resolve => {
    child.once('close', () => { childClosed = true; resolve() })
  })

  const peer = new protocol.SshRpcPeer(child.stdout, child.stdin, MAX_FRAME_BYTES, MAX_PENDING)
  const stopHeartbeat = (): void => {
    if (heartbeat !== undefined) clearInterval(heartbeat)
    heartbeat = undefined
  }
  const detachLocal = (): void => {
    child.stdin.destroy()
    child.stdout.destroy()
    child.stderr.destroy()
    if (!childClosed) {
      try { child.kill('SIGTERM') } catch { /* already exited */ }
    }
  }
  const destroyRelays = (): void => {
    for (const relay of [...relays]) {
      try { relay.kill() } catch { /* already exited */ }
    }
    relays.clear()
  }
  const destroyAllStreams = (): void => {
    for (const stream of [...liveStreams]) {
      try { stream.destroy() } catch { /* already destroyed */ }
    }
    liveStreams.clear()
  }
  const markFailed = (reason?: string): void => {
    if (failure !== undefined) return
    failure = new Error(reason ?? 'SSH helper disconnected; remote outcomes are unknown')
    life.abort(failure)
    stopHeartbeat()
    peer.close(failure)
    destroyAllStreams()
    destroyRelays()
    detachLocal()
    for (const handle of handles) handle.closed = true
  }
  const reportUnexpected = (): void => {
    if (!stopping) markFailed()
  }

  child.on('error', reportUnexpected)
  child.once('close', reportUnexpected)
  child.stdin.on('error', reportUnexpected)
  child.stdout.on('error', reportUnexpected)
  child.stdout.once('end', reportUnexpected)
  peer.once('closed', reportUnexpected)
  child.stderr.resume()

  const assertOpen = (): void => {
    if (failure !== undefined) throw failure
    if (stopping) throw new HelperOperationError('connection-lost', 'the SSH helper is closed')
  }
  const currentGeneration = (): string => (failure !== undefined || stopping || !ready ? 'stale' : generation)

  async function awaitReady(signal?: AbortSignal): Promise<void> {
    if (!ready) {
      if (failure !== undefined) throw failure
      throw new HelperOperationError('connection-failed', 'the SSH helper is not ready')
    }
    if (signal !== undefined) signal.throwIfAborted()
    assertOpen()
  }

  async function request<T>(
    method: string,
    params: unknown,
    schema: { parse(value: unknown): T } = PASSTHROUGH_SCHEMA as { parse(value: unknown): T },
    signal?: AbortSignal,
    wait = false,
  ): Promise<T> {
    assertOpen()
    await awaitReady(signal)
    const signals: AbortSignal[] = [life.signal, ...(signal === undefined ? [] : [signal])]
    if (!wait) signals.push(AbortSignal.timeout(input.requestTimeoutMs))
    const combined = AbortSignal.any(signals)
    combined.throwIfAborted()
    const raw = await peer.request(method, params, schema as never, combined)
    return schema.parse(raw)
  }

  const closeStream = (stream: TLSSocket): void => {
    liveStreams.delete(stream)
    try { stream.destroy() } catch { /* already closed */ }
  }

  async function connectStream(
    streamEndpoint: { readonly path: string; readonly capability: string },
    root: string,
    signal?: AbortSignal,
  ): Promise<TLSSocket> {
    assertOpen()
    if (!normalizedAbsolutePath(streamEndpoint.path) || !streamEndpoint.path.startsWith(`${root}/`)
      || !/^[0-9a-f]{64}$/u.test(streamEndpoint.capability)) {
      throw new HelperOperationError('connection-failed', 'the SSH helper returned an invalid stream endpoint')
    }
    if (relayCount >= MAX_RELAYS) {
      throw new HelperOperationError('resource-budget', 'too many SSH helper stream relays')
    }
    const relayCommand = [nodePath, '--disable-sigusr1', '-e', RELAY_SOURCE, '--', streamEndpoint.path].map(shellQuote).join(' ')
    const combined = signal === undefined ? life.signal : AbortSignal.any([life.signal, signal])
    combined.throwIfAborted()
    let relay: ChildProcessWithoutNullStreams
    try {
      relay = spawnSsh(relayCommand)
    } catch {
      throw new HelperOperationError('connection-failed', 'the SSH helper stream relay could not be started')
    }
    relayCount += 1
    relays.add(relay)
    const released = (): void => {
      relays.delete(relay)
      relayCount = Math.max(0, relayCount - 1)
    }
    relay.once('close', released)
    relay.once('error', released)
    const stream = await authenticateRelayStream(relay, streamEndpoint.capability, combined, () => {
      if (!combined.aborted && !stopping) markFailed()
    })
    liveStreams.add(stream)
    stream.once('close', () => liveStreams.delete(stream))
    return stream
  }

  let hello: ReturnType<typeof helloOf> | undefined
  try {
    const helloSignal = AbortSignal.any([life.signal, AbortSignal.timeout(input.helloTimeoutMs)])
    const rawHello = await peer.request(
      'hello',
      { protocol: HELPER_PROTOCOL_VERSION, workspace, leaseMs: input.leaseMs },
      schemas.helloSchema as never,
      helloSignal,
    )
    const parsedHello = helloOf(rawHello)
    if (parsedHello.protocol !== HELPER_PROTOCOL_VERSION || parsedHello.kind !== 'node-script'
      || parsedHello.hash !== digest
      || parsedHello.platform !== endpoint.platform
      || parsedHello.executable !== nodePath
      || parsedHello.workspace !== workspace
      || parsedHello.bootstrapHash !== undefined
      || !normalizedAbsolutePath(parsedHello.root)
      || !parsedHello.root.startsWith('/tmp/dsh-ssh-')) {
      throw new HelperOperationError('endpoint-withheld', 'the SSH helper identity does not match the pinned endpoint')
    }
    if (failure !== undefined) throw failure
    hello = parsedHello
    ready = true
    heartbeat = setInterval(() => {
      if (failure !== undefined || stopping) return
      pendingBeat ??= peer.request(
        'heartbeat',
        {},
        PASSTHROUGH_SCHEMA as never,
        AbortSignal.any([life.signal, AbortSignal.timeout(Math.floor(input.leaseMs / 2))]),
      ).then(() => undefined).catch(() => { if (!stopping) markFailed() }).finally(() => { pendingBeat = undefined })
    }, Math.max(1_000, Math.floor(input.leaseMs / 3)))
    heartbeat.unref?.()
  } catch (error) {
    stopping = true
    stopHeartbeat()
    life.abort(error instanceof Error ? error : new Error('SSH helper opening failed'))
    try { peer.close() } catch { /* fixed cleanup */ }
    destroyRelays()
    destroyAllStreams()
    detachLocal()
    if (error instanceof HelperOperationError) return fail(error.code, error.message)
    if (child.exitCode !== null) return fail('connection-failed', 'the SSH helper process exited before verification')
    return fail('connection-failed', 'the SSH helper handshake failed')
  }

  const rootPath = workspace
  const helperRoot = hello.root
  const sandboxSessionId = endpoint.origin.session.length > 890 ? endpoint.origin.session.slice(0, 890) : endpoint.origin.session

  async function confineInternal(
    argv: readonly string[],
    policy: TrustedSshHelperConfinePolicy,
    signal?: AbortSignal,
  ): Promise<{ enforcement: string; argv: readonly string[] }> {
    assertOpen()
    if (signal?.aborted === true) throw signalError(signal)
    if (!Array.isArray(argv) || argv.length === 0 || argv.some(entry => typeof entry !== 'string' || entry.includes('\0'))) {
      throw new HelperOperationError('invalid-arguments', 'the remote command argv is invalid')
    }
    if ((policy.mode !== 'read-only' && policy.mode !== 'workspace-write')
      || policy.workspaceRoot !== rootPath
      || typeof policy.sessionId !== 'string' || policy.sessionId.length === 0) {
      throw new HelperOperationError('invalid-arguments', 'the remote confinement policy is invalid')
    }
    const result = await request(
      'sandbox',
      {
        argv: [...argv],
        policy: {
          mode: policy.mode,
          workspaceRoot: policy.workspaceRoot,
          sessionId: policy.sessionId,
        },
      },
      PASSTHROUGH_SCHEMA as never,
      signal,
    )
    return confineResultOf(result)
  }

  async function terminatePrepared(id: string): Promise<void> {
    if (failure !== undefined || stopping) return
    try {
      await request('process.terminate', { id }, PASSTHROUGH_SCHEMA, AbortSignal.timeout(Math.min(input.closeTimeoutMs, 5_000)))
    } catch {
      /* Reservation cleanup is best effort; helper close/lease reclaims it. */
    }
  }

  async function runProbeIdentity(path: string, signal: AbortSignal): Promise<{ dev: string; ino: string }> {
    const confined = await confineInternal(
      [nodePath, '-e', PROBE_SCRIPT, path],
      { mode: 'read-only', workspaceRoot: rootPath, sessionId: sandboxSessionId },
      signal,
    )
    if (confined.enforcement !== 'full' || confined.argv.length === 0) {
      throw new HelperOperationError('capability-missing', 'full read-only confinement is required for the remote endpoint probe')
    }
    let preparedId: string | undefined
    let stdout: TLSSocket | undefined
    let stderr: TLSSocket | undefined
    const stdoutChunks: Uint8Array[] = []
    const stderrChunks: Uint8Array[] = []
    const counters = { stdout: 0, stderr: 0 }
    const attach = (name: 'stdout' | 'stderr', stream: TLSSocket, sink: Uint8Array[], cap: number): void => {
      stream.on('data', (chunk: Buffer | Uint8Array) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        counters[name] += bytes.length
        if (counters[name] > cap) {
          try { stream.destroy() } catch { /* already closed */ }
          return
        }
        sink.push(Buffer.from(bytes))
      })
      stream.resume()
    }
    try {
      const preparedRaw = await request(
        'process.prepare',
        {
          argv: [...confined.argv],
          cwd: rootPath,
          graceMs: 500,
          stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        },
        schemas.preparedSchema as never,
        signal,
      )
      const prepared = preparedOf(preparedRaw)
      preparedId = prepared.id
      if (prepared.streams.stdout === undefined || prepared.streams.stderr === undefined) {
        throw new HelperOperationError('connection-failed', 'the SSH helper probe streams are unavailable')
      }
      const [out, err] = await Promise.all([
        connectStream(prepared.streams.stdout, helperRoot, signal),
        connectStream(prepared.streams.stderr, helperRoot, signal),
      ])
      stdout = out
      stderr = err
      attach('stdout', stdout, stdoutChunks, MAX_PROBE_STDOUT)
      attach('stderr', stderr, stderrChunks, MAX_PROBE_STDERR)
      signal.throwIfAborted()
      let doneValue: unknown
      try {
        await request('process.start', { id: preparedId }, PASSTHROUGH_SCHEMA, signal)
        doneValue = await request('process.done', { id: preparedId }, schemas.doneSchema as never, signal, true)
      } catch (error) {
        throw mapError(error, new HelperOperationError('connection-failed', 'the SSH helper endpoint probe failed'))
      }
      const outcome = doneOf(doneValue)
      if (outcome.exitCode !== 0) {
        throw new HelperOperationError(
          outcome.exitCode === null ? 'connection-failed' : 'endpoint-withheld',
          'the remote endpoint probe could not inspect the target directory',
        )
      }
      if (counters.stdout > MAX_PROBE_STDOUT || counters.stderr > MAX_PROBE_STDERR) {
        throw new HelperOperationError('resource-budget', 'the remote endpoint probe output exceeded its limit')
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(stdoutChunks))
      let parsed: unknown
      try { parsed = JSON.parse(text) } catch { parsed = undefined }
      if (!isRecord(parsed)
        || typeof parsed.real !== 'string'
        || typeof parsed.dev !== 'string'
        || typeof parsed.ino !== 'string'
        || parsed.isDirectory !== true) {
        throw new HelperOperationError('endpoint-withheld', 'the remote endpoint probe returned invalid evidence')
      }
      if (parsed.real !== path) {
        throw new HelperOperationError('endpoint-withheld', 'the remote target directory was redirected')
      }
      if (!/^[0-9]+$/u.test(parsed.dev) || !/^[0-9]+$/u.test(parsed.ino)) {
        throw new HelperOperationError('endpoint-withheld', 'the remote endpoint identity is malformed')
      }
      return { dev: parsed.dev, ino: parsed.ino }
    } catch (error) {
      if (preparedId !== undefined) await terminatePrepared(preparedId)
      throw error
    } finally {
      if (stdout !== undefined) closeStream(stdout)
      if (stderr !== undefined) closeStream(stderr)
    }
  }

  async function probe(path: string, budget: Budget): Promise<Result<{ kind: 'object'; value: string }>> {
    const denied = checkBudget(budget)
    if (denied !== undefined) return fail(denied.code, denied.message)
    if (!normalizedAbsolutePath(path) || !pathWithin(rootPath, path)) {
      return fail('invalid-path', 'the remote probe target is outside the verified workspace')
    }
    try {
      assertOpen()
      const identity = await runProbeIdentity(path, timedSignal(budget))
      return ok({ kind: 'object', value: `${identity.dev}:${identity.ino}` })
    } catch (error) {
      if (error instanceof HelperOperationError) return fail(error.code, error.message)
      return fail('connection-failed', 'the remote endpoint probe failed')
    }
  }

  async function spawnHandle(
    spawnRequest: TrustedSshHelperSpawnRequest,
    budget: Budget,
  ): Promise<TrustedSshHelperSpawnHandle> {
    const denied = checkBudget(budget)
    if (denied !== undefined) throw new HelperOperationError(denied.code, denied.message)
    assertOpen()
    if (spawnRequest.environmentId !== endpoint.environmentId
      || spawnRequest.rootId !== endpoint.rootId
      || spawnRequest.configVersion !== endpoint.configVersion) {
      throw new HelperOperationError('admission-changed', 'the SSH helper binding changed before spawn')
    }
    if (!Array.isArray(spawnRequest.argv) || spawnRequest.argv.length === 0
      || spawnRequest.argv.some(entry => typeof entry !== 'string' || entry.includes('\0'))) {
      throw new HelperOperationError('invalid-arguments', 'the remote command argv is invalid')
    }
    const cwd = resolveCwdRelative(rootPath, spawnRequest.cwdRelative)
    if (cwd === undefined) throw new HelperOperationError('invalid-path', 'the command directory leaves the granted root')
    const envEntries = spawnRequest.env === undefined ? undefined : Object.entries(spawnRequest.env)
    if (envEntries !== undefined) {
      if (envEntries.length > 128) throw new HelperOperationError('invalid-arguments', 'the remote command environment is too large')
      for (const [key, value] of envEntries) {
        if (key.length === 0 || key.length > 128 || /[\0=\s]/u.test(key) || typeof value !== 'string' || value.length > 4096 || value.includes('\0')) {
          throw new HelperOperationError('invalid-arguments', 'the remote command environment is invalid')
        }
      }
    }
    const grace = Math.min(2_147_483_647, Math.max(1, Math.trunc(spawnRequest.graceMs ?? 500)))
    const operationSignal = timedSignal(budget)
    operationSignal.throwIfAborted()
    const identityBefore = await runProbeIdentity(cwd, operationSignal)
    assertOpen()
    let preparedId: string | undefined
    let stdout: TLSSocket | undefined
    let stderr: TLSSocket | undefined
    try {
      const preparedRaw = await request(
        'process.prepare',
        {
          argv: [...spawnRequest.argv],
          cwd,
          ...(envEntries === undefined ? {} : { env: Object.fromEntries(envEntries) }),
          graceMs: grace,
          stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        },
        schemas.preparedSchema as never,
        operationSignal,
      )
      const prepared = preparedOf(preparedRaw)
      preparedId = prepared.id
      if (prepared.streams.stdout === undefined || prepared.streams.stderr === undefined) {
        throw new HelperOperationError('connection-failed', 'the SSH helper process streams are unavailable')
      }
      const [out, err] = await Promise.all([
        connectStream(prepared.streams.stdout, helperRoot, operationSignal),
        connectStream(prepared.streams.stderr, helperRoot, operationSignal),
      ])
      stdout = out
      stderr = err
      const identityAfter = await runProbeIdentity(cwd, operationSignal)
      if (identityAfter.dev !== identityBefore.dev || identityAfter.ino !== identityBefore.ino) {
        throw new HelperOperationError('invalid-path', 'the command directory changed before launch')
      }
      const finalDenial = checkBudget(budget)
      if (finalDenial !== undefined) throw new HelperOperationError(finalDenial.code, finalDenial.message)
      assertOpen()
      operationSignal.throwIfAborted()
      await request('process.start', { id: preparedId }, PASSTHROUGH_SCHEMA, operationSignal)
    } catch (error) {
      if (preparedId !== undefined) await terminatePrepared(preparedId)
      if (stdout !== undefined) closeStream(stdout)
      if (stderr !== undefined) closeStream(stderr)
      throw mapError(error, new HelperOperationError('connection-failed', 'the remote command could not be started'))
    }
    const id = preparedId!
    const outStream = stdout!
    const errStream = stderr!
    const handleReconcileId = randomUUID() as Id
    const listeners = new Set<TrustedSshHelperOutputListener>()
    const state: HelperHandleState = {
      id,
      stdout: outStream,
      stderr: errStream,
      closed: false,
      exited: false,
      terminateRequested: false,
      detachOutput: undefined,
    }
    handles.add(state)
    let outputAttached = false
    const onStdout = (chunk: Buffer | Uint8Array): void => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      for (const listener of [...listeners]) {
        try { listener('stdout', bytes) } catch { /* listener isolated */ }
      }
    }
    const onStderr = (chunk: Buffer | Uint8Array): void => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      for (const listener of [...listeners]) {
        try { listener('stderr', bytes) } catch { /* listener isolated */ }
      }
    }
    const attachOutput = (): void => {
      if (outputAttached) return
      outputAttached = true
      outStream.on('data', onStdout)
      errStream.on('data', onStderr)
      outStream.resume()
      errStream.resume()
    }
    const detachOutput = (): void => {
      if (!outputAttached) return
      outputAttached = false
      outStream.off('data', onStdout)
      errStream.off('data', onStderr)
      try { outStream.pause() } catch { /* closing */ }
      try { errStream.pause() } catch { /* closing */ }
    }
    state.detachOutput = detachOutput
    const finished = (): void => {
      state.exited = true
      handles.delete(state)
    }
    const exited: Promise<Result<TrustedSshHelperProcessExit>> = request(
      'process.done',
      { id },
      schemas.doneSchema as never,
      undefined,
      true,
    ).then(raw => {
      try {
        const outcome = doneOf(raw)
        finished()
        return ok(outcome)
      } catch {
        finished()
        return fail('connection-failed', 'the remote process outcome is unknown') as Result<TrustedSshHelperProcessExit>
      }
    }, () => {
      state.exited = true
      handles.delete(state)
      return fail('connection-failed', 'the remote process outcome is unknown') as Result<TrustedSshHelperProcessExit>
    })
    const sendTerminate = (): Promise<void> => {
      if (state.closed || state.exited || failure !== undefined || stopping) return Promise.resolve()
      state.terminateRequested = true
      return request(
        'process.terminate',
        { id },
        PASSTHROUGH_SCHEMA,
        AbortSignal.timeout(Math.min(input.closeTimeoutMs, 5_000)),
      ).then(() => undefined).catch(() => undefined)
    }
    const handle: TrustedSshHelperSpawnHandle = {
      reconcileId: handleReconcileId,
      started: Promise.resolve(ok(true as const)),
      exited,
      onOutput(listener: TrustedSshHelperOutputListener): () => void {
        if (state.closed) return () => undefined
        listeners.add(listener)
        attachOutput()
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0 && !state.exited && !state.closed) detachOutput()
        }
      },
      terminate(): void {
        state.terminateRequested = true
        void sendTerminate()
      },
      async waitForExit(timeoutMs: number): Promise<boolean> {
        if (state.exited) return true
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return false
        try {
          return await request('process.wait', { id }, BOOLEAN_SCHEMA, AbortSignal.timeout(timeoutMs))
        } catch {
          return false
        }
      },
      async dispose(): Promise<void> {
        if (state.closed) return
        detachOutput()
        if (!state.exited && !state.terminateRequested && failure === undefined && !stopping) {
          // Best effort after timeout/cancellation; helper close and lease reclaim otherwise.
          void sendTerminate()
        }
        state.closed = true
        listeners.clear()
        closeStream(outStream)
        closeStream(errStream)
        handles.delete(state)
      },
    }
    return handle
  }

  let disposal: Promise<void> | undefined
  const disposeSession = async (): Promise<void> => {
    if (disposal !== undefined) return disposal
    disposal = (async () => {
      stopping = true
      stopHeartbeat()
      for (const state of [...handles]) {
        state.closed = true
        state.detachOutput?.()
        try { state.stdout.destroy() } catch { /* fixed cleanup */ }
        try { state.stderr.destroy() } catch { /* fixed cleanup */ }
      }
      handles.clear()
      try {
        if (failure === undefined && ready) {
          await peer.request('close', {}, PASSTHROUGH_SCHEMA as never, AbortSignal.timeout(input.closeTimeoutMs))
        }
      } catch {
        /* Close acknowledgement is best effort; the helper lease also expires. */
      } finally {
        life.abort(new Error('SSH helper is closing'))
        try { peer.close() } catch { /* fixed cleanup */ }
        destroyAllStreams()
        destroyRelays()
        detachLocal()
      }
      if (!childClosed) {
        let timer: NodeJS.Timeout | undefined
        try {
          await Promise.race([
            closed,
            new Promise<void>(resolve => {
              timer = setTimeout(() => {
                if (!childClosed) {
                  try { child.kill('SIGKILL') } catch { /* gone */ }
                }
                resolve()
              }, input.closeTimeoutMs)
              timer.unref?.()
            }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      }
    })()
    return disposal
  }

  const session: TrustedSshHelperSession = {
    generation,
    digest,
    protocol: HELPER_PROTOCOL_VERSION,
    currentGeneration,
    probe,
    async confine(argv, policy, signal) {
      if (signal.aborted) throw signalError(signal)
      try {
        assertOpen()
        return await confineInternal(argv, policy, signal)
      } catch (error) {
        if (error instanceof HelperOperationError) throw error
        throw new HelperOperationError('connection-failed', 'the remote confinement failed')
      }
    },
    async spawn(spawnRequest, budget) {
      try {
        const handle = await spawnHandle(spawnRequest, budget)
        if (currentGeneration() !== generation) {
          handle.terminate()
          await handle.dispose()
          return fail('admission-changed', 'the SSH helper generation changed before launch')
        }
        return ok(handle)
      } catch (error) {
        if (error instanceof HelperOperationError) return fail(error.code, error.message)
        const denial = checkBudget(budget)
        if (denial !== undefined) return fail(denial.code, denial.message)
        return fail('connection-failed', 'the remote command could not be started')
      }
    },
    dispose: disposeSession,
  }
  return ok(session)
}

function verifyConnection(
  endpoint: TrustedSshHelperEndpoint,
  connection: TrustedSshHelperConnection | undefined,
): boolean {
  if (connection === undefined) return true
  return connection.connectionId === endpoint.connectionId
    && connection.environmentId === endpoint.environmentId
    && connection.host === endpoint.host
    && connection.port === endpoint.port
    && connection.hostKeyFingerprint === endpoint.hostKey
}

/** Create the production trusted Helper opener used by the composition root. */
export function createTrustedSshHelperPort(options: TrustedSshHelperPortOptions = {}): OpenTrustedSshHelper {
  const leaseMs = Math.min(600_000, Math.max(3_000, options.leaseMs ?? DEFAULT_LEASE_MS))
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS
  const helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS
  const prefixArgs = options.sshPrefixArgs ?? []

  const prepareConfig = async (
    endpoint: TrustedSshHelperEndpoint,
    connection: TrustedSshHelperConnection | undefined,
  ): Promise<Result<{ config: SshConnectionConfig; identityFile: string | undefined }>> => {
    const credentialRoot = options.credentialRoot
    const configFile = options.configFile ?? (credentialRoot === undefined ? undefined : join(credentialRoot, 'ssh_config'))
    const knownHostsFile = options.knownHostsFile ?? (credentialRoot === undefined ? undefined : join(credentialRoot, 'known_hosts'))
    if (configFile === undefined || knownHostsFile === undefined) {
      return fail('invalid-config', 'the SSH helper requires an isolated config and known_hosts file')
    }
    const user = connection?.user ?? options.user
    const identityFile = options.identityFile
      ?? (connection !== undefined && options.identityFileFor !== undefined ? options.identityFileFor(connection) : undefined)
    const built = buildSshConnectionConfig({
      host: endpoint.host,
      port: endpoint.port,
      ...(user === undefined ? {} : { user }),
      ...(identityFile === undefined ? {} : { identityFile }),
      knownHostsFile,
      configFile,
      ...(options.sshBinary === undefined ? {} : { sshBinary: options.sshBinary }),
    })
    if (!built.ok) return built
    if (options.configFile === undefined && credentialRoot !== undefined) {
      const written = await writeProtectedConfigFile(configFile, built.value.configText)
      if (!written.ok) return written
    }
    const pinned = await verifyKnownHostsFile({
      file: knownHostsFile,
      host: endpoint.host,
      port: endpoint.port,
      expectedFingerprint: endpoint.hostKey,
    })
    if (!pinned.ok) return pinned
    return ok({ config: built.value, identityFile })
  }

  return async (endpoint, budget) => {
    const denied = checkBudget(budget)
    if (denied !== undefined) return fail(denied.code, denied.message)
    const helper = endpoint.helper
    if (helper === undefined || helper === null) {
      return fail('capability-missing', 'the endpoint has no protected SSH helper identity')
    }
    if (helper.protocol !== HELPER_PROTOCOL_VERSION) {
      return fail('endpoint-withheld', 'the SSH helper protocol does not match the fixed protocol')
    }
    if (!/^[0-9a-f]{64}$/u.test(helper.sha256)) {
      return fail('endpoint-withheld', 'the SSH helper digest is malformed')
    }
    if (helper.integrity === 2 && (helper.treeSha256 === undefined || !/^[0-9a-f]{64}$/u.test(helper.treeSha256))) {
      return fail('endpoint-withheld', 'the SSH helper tree identity is missing')
    }
    if (endpoint.platform !== 'linux' && endpoint.platform !== 'darwin') {
      return fail('endpoint-withheld', 'the remote environment platform is not supported')
    }
    const workspace = endpoint.path
    if (!normalizedAbsolutePath(workspace)) return fail('invalid-path', 'the remote workspace path is invalid')
    if (endpoint.nodePath === undefined || !normalizedAbsolutePath(endpoint.nodePath)) {
      return fail('invalid-config', 'the Host Helper node path is unavailable')
    }
    if (endpoint.helperPath === undefined || !normalizedAbsolutePath(endpoint.helperPath)) {
      return fail('invalid-config', 'the Host Helper entry path is unavailable')
    }
    const target = validateHostTarget(endpoint.host, endpoint.port)
    if (!target.ok) return target
    let connection: TrustedSshHelperConnection | undefined
    try {
      connection = options.resolveConnection === undefined ? undefined : await options.resolveConnection(endpoint.environmentId)
    } catch {
      return fail('connection-failed', 'the SSH connection could not be resolved')
    }
    if (options.resolveConnection !== undefined && (connection === undefined || !verifyConnection(endpoint, connection))) {
      return fail('endpoint-withheld', 'the SSH connection identity changed')
    }
    if (connection?.platform !== undefined && connection.platform !== endpoint.platform) {
      return fail('endpoint-withheld', 'the SSH connection platform differs from the environment')
    }
    const configResult = await prepareConfig(endpoint, connection)
    if (!configResult.ok) return configResult
    const loaded = await loadHostSshPackage({
      ...(options.hostAnchor === undefined ? {} : { hostAnchor: options.hostAnchor }),
      ...(options.expectedRelease === undefined ? {} : { expectedRelease: options.expectedRelease }),
      ...(options.supportedReleases === undefined ? {} : { supportedReleases: options.supportedReleases }),
    })
    if (!loaded.ok) {
      const code = loaded.error.code === 'wrong-version' ? 'wrong-version' : 'missing-package'
      return fail(code, loaded.error.message)
    }
    return await openSession({
      endpoint,
      package: loaded.value,
      config: configResult.value.config,
      prefixArgs,
      nodePath: endpoint.nodePath,
      helperPath: endpoint.helperPath,
      workspace,
      leaseMs,
      requestTimeoutMs,
      closeTimeoutMs,
      helloTimeoutMs,
    })
  }
}

