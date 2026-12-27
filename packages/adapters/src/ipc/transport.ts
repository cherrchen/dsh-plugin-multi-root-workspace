/**
 * Native authenticated IPC transport for mrw-authority/2.
 *
 * The adapter implements {@link AuthorityTransport} over Unix domain sockets in
 * a private endpoint directory. Endpoints derive from the Store locator, peers
 * are kernel-attested before any frame, both sides prove a canonical handshake
 * transcript with directional HMAC-SHA256, and all post-handshake frames are
 * sequence-checked and MACed under directional session keys.
 *
 * Windows uses a local named pipe with the same authenticated frame protocol.
 */

import { windowsKey } from '../platform/windows.ts'
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  type BigIntStats,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { connect, type Socket } from 'node:net'
import {
  isLosslessText,
  isSha256Hex,
  parseCanonicalU64,
  type Hash,
  type Id,
  type Platform,
  type Profile,
  type StoreId,
  type U64,
} from '@dsh-plugin-multi-root-workspace/domain'
import {
  fail,
  ok,
  type AuthorityTransport,
  type Budget,
  type Channel,
  type ChannelPeer,
  type Lease,
  type Owned,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { NativeChannel, FramePump } from './channel.ts'
import {
  createNonce,
  deriveSessionKeys,
  deriveTermKey,
  handshakeProof,
  transcriptBinding,
  transcriptBytes,
  verifyHandshakeProof,
} from './crypto.ts'
import {
  loadNativeIpc,
  NativeUnavailableError,
  PeerRejectedError,
  type AttestedPeer,
  type NativeIpc,
  type PeerPolicy,
} from './native.ts'
import {
  HANDSHAKE_TIMEOUT_MS,
  IPC_PROTOCOL,
  IPC_SCHEMA,
  MAX_ID_LENGTH,
  MAX_MESSAGE_LENGTH,
  ProtocolError,
  canonicalJson,
  decodeStrictJson,
  expectHealthHash,
  parseAcceptFrame,
  parseAttachFrame,
  parseHelloFrame,
  parseRejectFrame,
  profileFromWire,
  profileToWire,
  verifyFrameMac,
  type AcceptFrame,
  type AttachFrame,
  type HelloFrame,
  type WireIdentity,
  type WireProfile,
} from './protocol.ts'

/** Peer identity passed to {@link NativeTransportConfig.verifyAttach}. */
export type AttachPeer = {
  readonly profile: Profile
  readonly health: Hash
  readonly binding: Hash
  readonly processInstance: Hash
}

/**
 * Configuration of one native mrw-authority/2 transport.
 *
 * Listener and attacher use the same endpoint derivation: the Store locator and
 * endpoint directory identify the socket. `generation`, `bindingEpoch`,
 * `hostRun`, `artifact`, `activation`, `install` and `verifyAttach` are read
 * by the listener at connection time; the attacher ignores `generation` and
 * learns the current generation from the handshake, and reads `profile` and
 * `health` from the attach arguments.
 */
export type NativeTransportConfig = {
  /** Shared Profile identity digest for the term key, independent of Host health. */
  readonly profileBinding?: Hash
  /** Store locator this transport serves or attaches to. */
  readonly store: StoreId
  /** Private directory that holds the derived Unix socket endpoint. */
  readonly endpointDirectory: string
  /** Protected install key bytes, or the path of a private install key file. */
  readonly installKey: Uint8Array | string
  /** Wire protocol version; only 2 (mrw-authority/2) is accepted. */
  readonly protocol?: number
  /** Current authority generation; read by the listener at accept time. */
  readonly generation: () => U64
  /** Current Profile binding epoch; read by the listener at attach time. */
  readonly bindingEpoch: () => U64
  /** Host run id of this process; read by the listener at hello time and by the attacher for its own identity. */
  readonly hostRun: () => Id
  /** Running artifact digest bound into the transcript. */
  readonly artifact?: Hash
  /** Activation generation bound into the transcript. */
  readonly activation?: U64
  /** Install digest bound into the transcript. */
  readonly install?: Hash
  /** Listener-side attach admission check after kernel attestation and proof verification. */
  readonly verifyAttach?: (peer: AttachPeer) => Result<true>
  /** Accept sandboxed or NoNewPrivs peers; defaults to false and must stay false in production. */
  readonly allowRestricted?: boolean
  /** Uid the peer must report; defaults to this process's uid. */
  readonly peerUid?: number
  /** Platform override; must match the running host or the operation fails closed. */
  readonly platform?: Platform
  /** Maximum simultaneously connected peers (default 32). */
  readonly maxPeers?: number
  /** Maximum pending requests per channel (default 32). */
  readonly maxPending?: number
  /** Maximum frame length field, payload plus MAC (default 1 MiB). */
  readonly maxFrameBytes?: number
}

type InstallKeySource =
  | { readonly kind: 'bytes'; readonly bytes: Buffer }
  | { readonly kind: 'path'; readonly path: string }

type ResolvedConfig = {
  readonly profileBinding: Hash | null
  readonly store: StoreId
  readonly endpointDirectory: string
  readonly installKey: InstallKeySource
  readonly generation: () => U64
  readonly bindingEpoch: () => U64
  readonly hostRun: () => Id
  readonly artifact: Hash | null
  readonly activation: U64 | null
  readonly install: Hash | null
  readonly verifyAttach: ((peer: AttachPeer) => Result<true>) | undefined
  readonly allowRestricted: boolean
  readonly peerUid: number | undefined
  readonly platform: Platform | undefined
  readonly maxPeers: number
  readonly maxPending: number
  readonly maxFrameBytes: number
}

type EndpointIdentity = { readonly dev: bigint; readonly ino: bigint }

type ListenerRuntime = {
  readonly native: NativeIpc
  readonly channels: Set<NativeChannel>
  readonly handshakeAborters: Set<() => void>
  readonly peers: Set<Promise<void>>
  active: number
  disposed: boolean
}

const MAX_INPUT_LIMITS = { maxPeers: 1024, maxPending: 1024, maxFrameBytes: 16 * 1024 * 1024 } as const
const MIN_FRAME_BYTES = 1024

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function budgetFailure(b: Budget): Result<never> | undefined {
  if (b.signal.aborted) return fail('cancelled', 'the operation was cancelled')
  if (!(performance.now() < b.deadlineMonoMs)) return fail('timeout', 'the operation deadline has elapsed')
  return undefined
}

function operationFailure(error: unknown, fallback: string): Result<never> {
  if (error instanceof ProtocolError) return fail(error.code, error.message)
  if (error instanceof NativeUnavailableError) return fail('native-unavailable', error.message)
  if (error instanceof PeerRejectedError) return fail('peer-rejected', error.message)
  return fail(fallback, errorMessage(error))
}

function handshakeFailure(error: unknown): Result<never> {
  if (error instanceof ProtocolError
    && (error.code === 'peer-rejected' || error.code === 'store-mismatch' || error.code === 'profile-mismatch'
      || error.code === 'authority-unavailable' || error.code === 'authority-changed')) {
    return fail(error.code, error.message)
  }
  return fail('peer-rejected', errorMessage(error))
}

function optionalHash(value: unknown, field: string): Hash | null {
  if (value === undefined) return null
  if (typeof value !== 'string' || !isSha256Hex(value)) {
    throw new TypeError('config.' + field + ' must be 64 lowercase hexadecimal digits')
  }
  return value as Hash
}

function optionalU64(value: unknown, field: string): U64 | null {
  if (value === undefined) return null
  if (typeof value !== 'string') throw new TypeError('config.' + field + ' must be a canonical u64 string')
  const parsed = parseCanonicalU64(value)
  if (!parsed.ok) throw new TypeError('config.' + field + ' must be a canonical u64 string')
  return parsed.value
}

function boundedInteger(value: unknown, field: string, minimum: number, maximum: number, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError('config.' + field + ' must be an integer between ' + String(minimum) + ' and ' + String(maximum))
  }
  return value
}

function resolveConfig(config: NativeTransportConfig): ResolvedConfig {
  if (typeof config !== 'object' || config === null) throw new TypeError('native transport config must be an object')
  const store = config.store
  if (typeof store !== 'string' || store.length === 0 || store.length > MAX_ID_LENGTH || !isLosslessText(store)) {
    throw new TypeError('config.store must be a non-empty lossless StoreId')
  }
  const endpointDirectory = config.endpointDirectory
  if (typeof endpointDirectory !== 'string' || endpointDirectory.length === 0 || endpointDirectory.includes('\0') || !isAbsolute(endpointDirectory)) {
    throw new TypeError('config.endpointDirectory must be an absolute path')
  }
  if (config.protocol !== undefined && config.protocol !== IPC_PROTOCOL) {
    throw new RangeError('mrw-authority/2 is the only supported protocol; protocol ' + String(config.protocol) + ' is rejected')
  }
  if (typeof config.generation !== 'function' || typeof config.bindingEpoch !== 'function' || typeof config.hostRun !== 'function') {
    throw new TypeError('config.generation, config.bindingEpoch and config.hostRun must be functions')
  }
  if (config.verifyAttach !== undefined && typeof config.verifyAttach !== 'function') {
    throw new TypeError('config.verifyAttach must be a function when supplied')
  }
  if (config.allowRestricted !== undefined && typeof config.allowRestricted !== 'boolean') {
    throw new TypeError('config.allowRestricted must be a boolean when supplied')
  }
  let peerUid: number | undefined
  if (config.peerUid !== undefined) {
    if (typeof config.peerUid !== 'number' || !Number.isInteger(config.peerUid) || config.peerUid < 0 || config.peerUid > 0xffffffff) {
      throw new RangeError('config.peerUid must be a non-negative integer uid')
    }
    peerUid = config.peerUid
  }
  let platform: Platform | undefined
  if (config.platform !== undefined) {
    if (config.platform !== 'darwin' && config.platform !== 'linux' && config.platform !== 'win32') {
      throw new TypeError('config.platform must be darwin, linux or win32')
    }
    platform = config.platform
  }
  let installKey: InstallKeySource
  if (typeof config.installKey === 'string') {
    if (config.installKey.length === 0 || config.installKey.includes('\0')) throw new TypeError('config.installKey path must be a non-empty path')
    installKey = { kind: 'path', path: config.installKey }
  } else if (config.installKey instanceof Uint8Array) {
    installKey = { kind: 'bytes', bytes: Buffer.from(config.installKey) }
  } else {
    throw new TypeError('config.installKey must be key bytes or a key-file path')
  }
  return {
    store,
    endpointDirectory,
    installKey,
    generation: config.generation,
    bindingEpoch: config.bindingEpoch,
    hostRun: config.hostRun,
    profileBinding: optionalHash(config.profileBinding, 'profileBinding'),
    artifact: optionalHash(config.artifact, 'artifact'),
    activation: optionalU64(config.activation, 'activation'),
    install: optionalHash(config.install, 'install'),
    verifyAttach: config.verifyAttach,
    allowRestricted: config.allowRestricted ?? false,
    peerUid,
    platform,
    maxPeers: boundedInteger(config.maxPeers, 'maxPeers', 1, MAX_INPUT_LIMITS.maxPeers, 32),
    maxPending: boundedInteger(config.maxPending, 'maxPending', 1, MAX_INPUT_LIMITS.maxPending, 32),
    maxFrameBytes: boundedInteger(config.maxFrameBytes, 'maxFrameBytes', MIN_FRAME_BYTES, MAX_INPUT_LIMITS.maxFrameBytes, 1024 * 1024),
  }
}

function ownUidOrThrow(): number {
  if (process.platform === 'win32') return -1
  const uid = process.getuid?.()
  if (uid === undefined) throw new NativeUnavailableError('the host does not expose a POSIX uid for peer attestation')
  return uid
}

function peerPolicy(config: ResolvedConfig, ownUid: number): PeerPolicy {
  return { expectedUid: config.peerUid ?? ownUid, allowRestricted: config.allowRestricted }
}

function endpointFileName(store: string): string {
  // 17 bytes keeps the full path inside Darwin's 104-byte sockaddr_un limit even
  // when endpointDirectory is a canonical nested temp path; the a2- prefix keeps
  // mrw-authority/2 endpoints disjoint from legacy v1 sockets.
  const digest = createHash('sha256').update('mrw-authority/2 endpoint\0').update(store, 'utf8').digest('hex')
  return 'a2-' + digest.slice(0, 14)
}

/**
 * Derives the mrw-authority/2 Unix socket path for one Store inside the
 * configured private endpoint directory.
 *
 * The endpoint file name is 17 characters so the full path fits the 104-byte
 * Unix socket address limit; callers must keep endpointDirectory short enough
 * for the derived path (at most 85 bytes on Darwin and 92 bytes on Linux).
 *
 * @param config Store locator and endpoint directory
 * @returns absolute endpoint path
 */
export function nativeTransportEndpoint(config: Pick<NativeTransportConfig, 'store' | 'endpointDirectory'>): string {
  const store = config.store
  const directory = config.endpointDirectory
  if (typeof store !== 'string' || store.length === 0 || store.length > MAX_ID_LENGTH || !isLosslessText(store)) {
    throw new TypeError('nativeTransportEndpoint requires a non-empty lossless StoreId')
  }
  if (typeof directory !== 'string' || directory.length === 0 || directory.includes('\0') || !isAbsolute(directory)) {
    throw new TypeError('nativeTransportEndpoint requires an absolute endpointDirectory')
  }
  if (process.platform === 'win32') {
    return '\\\\.\\pipe\\mrw-authority-2-' + createHash('sha256').update(JSON.stringify([directory, store])).digest('hex')
  }
  return join(directory, endpointFileName(store))
}

function lstatBigInt(path: string): BigIntStats | undefined {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false })
}

function ensurePrivateDirectory(directory: string, ownUid: number): void {
  let info = lstatBigInt(directory)
  if (info === undefined) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
    } catch (error) {
      throw new ProtocolError('endpoint-unsafe', 'cannot create the endpoint directory: ' + errorMessage(error))
    }
    info = lstatBigInt(directory)
  }
  if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) {
    throw new ProtocolError('endpoint-unsafe', 'the endpoint directory must be a real directory, not a symlink')
  }
  if (info.uid !== BigInt(ownUid)) throw new ProtocolError('endpoint-unsafe', 'the endpoint directory is owned by another user')
  if ((info.mode & 0o077n) !== 0n) throw new ProtocolError('endpoint-unsafe', 'the endpoint directory must not grant group or other access')
  if ((info.mode & 0o700n) !== 0o700n) throw new ProtocolError('endpoint-unsafe', 'the endpoint directory is not accessible to its owner')
  let fd: number
  try {
    fd = openSync(directory, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0))
  } catch (error) {
    throw new ProtocolError('endpoint-unsafe', 'cannot open the endpoint directory without following symlinks: ' + errorMessage(error))
  }
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (!opened.isDirectory() || opened.dev !== info.dev || opened.ino !== info.ino || opened.uid !== info.uid) {
      throw new ProtocolError('endpoint-unsafe', 'the endpoint directory changed while it was inspected')
    }
  } finally {
    closeSync(fd)
  }
}

function inspectEndpoint(path: string, ownUid: number): { readonly identity: EndpointIdentity } | undefined {
  const info = lstatBigInt(path)
  if (info === undefined) return undefined
  if (info.isSymbolicLink() || !info.isSocket()) throw new ProtocolError('endpoint-unsafe', 'the endpoint path exists but is not a Unix socket')
  if (info.uid !== BigInt(ownUid)) throw new ProtocolError('endpoint-unsafe', 'an existing endpoint is owned by another user')
  if (info.nlink !== 1n) throw new ProtocolError('endpoint-unsafe', 'an existing endpoint has multiple hard links')
  if ((info.mode & 0o077n) !== 0n) throw new ProtocolError('endpoint-unsafe', 'an existing endpoint is accessible to other users')
  return { identity: { dev: info.dev, ino: info.ino } }
}

function unlinkOwnEndpoint(path: string, identity: EndpointIdentity): void {
  const info = lstatBigInt(path)
  if (info === undefined) return
  if (info.dev !== identity.dev || info.ino !== identity.ino) return
  try {
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function verifyBoundEndpoint(path: string, ownUid: number): EndpointIdentity {
  const info = lstatBigInt(path)
  if (info === undefined || info.isSymbolicLink() || !info.isSocket() || info.uid !== BigInt(ownUid)) {
    throw new ProtocolError('endpoint-unsafe', 'the bound endpoint is not a Unix socket owned by this user')
  }
  if ((info.mode & 0o777n) !== 0o600n || info.nlink !== 1n) {
    try {
      unlinkSync(path)
    } catch {
      /* the unexpected endpoint is left in place for inspection */
    }
    throw new ProtocolError('endpoint-unsafe', 'the bound endpoint is not a private 0600 socket with one link')
  }
  return { dev: info.dev, ino: info.ino }
}

async function endpointIsLive(endpoint: string): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const socket = connect({ path: endpoint })
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (live: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      socket.destroy()
      resolve(live)
    }
    timer = setTimeout(() => { finish(true) }, 250)
    socket.once('connect', () => { finish(true) })
    socket.on('error', () => { finish(false) })
  })
}

function resolveInstallKey(source: InstallKeySource, ownUid: number): Buffer {
  if (source.kind === 'bytes') {
    if (source.bytes.length === 0) throw new ProtocolError('install-key-unavailable', 'the install key is empty')
    return Buffer.from(source.bytes)
  }
  if (process.platform === 'win32') {
    const key = windowsKey(source.path)
    if (!key.ok) throw new ProtocolError('install-key-unavailable', key.error.message)
    return key.value
  }
  const path = source.path
  const info = lstatBigInt(path)
  if (info === undefined) throw new ProtocolError('install-key-unavailable', 'the install key file is missing')
  if (info.isSymbolicLink() || !info.isFile()) throw new ProtocolError('install-key-unavailable', 'the install key must be a regular file, not a symlink')
  if (info.uid !== BigInt(ownUid)) throw new ProtocolError('install-key-unavailable', 'the install key file is owned by another user')
  if ((info.mode & 0o077n) !== 0n) throw new ProtocolError('install-key-unavailable', 'the install key file must not grant group or other permissions')
  if (info.nlink !== 1n) throw new ProtocolError('install-key-unavailable', 'the install key file must have exactly one hard link')
  if (info.size <= 0n || info.size > 4096n) throw new ProtocolError('install-key-unavailable', 'the install key file must contain between 1 and 4096 bytes')
  let fd: number
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  } catch (error) {
    throw new ProtocolError('install-key-unavailable', 'cannot open the install key file: ' + errorMessage(error))
  }
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (!opened.isFile() || opened.uid !== info.uid || opened.dev !== info.dev || opened.ino !== info.ino
      || (opened.mode & 0o077n) !== 0n || opened.nlink !== 1n || opened.size !== info.size) {
      throw new ProtocolError('install-key-unavailable', 'the install key file changed while it was opened')
    }
    const bytes = Buffer.alloc(Number(opened.size))
    let offset = 0
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (read <= 0) break
      offset += read
    }
    if (offset !== bytes.length) throw new ProtocolError('install-key-unavailable', 'the install key file could not be read completely')
    return bytes
  } finally {
    closeSync(fd)
  }
}

function readU64Value(read: () => U64, name: string): U64 {
  let value: unknown
  try {
    value = read()
  } catch (error) {
    throw new ProtocolError('authority-unavailable', 'config.' + name + '() threw: ' + errorMessage(error))
  }
  if (typeof value !== 'string') throw new ProtocolError('authority-unavailable', 'config.' + name + '() did not return a canonical u64')
  const parsed = parseCanonicalU64(value)
  if (!parsed.ok) throw new ProtocolError('authority-unavailable', 'config.' + name + '() did not return a canonical u64')
  return parsed.value
}

function readIdValue(read: () => Id, name: string): string {
  let value: unknown
  try {
    value = read()
  } catch (error) {
    throw new ProtocolError('authority-unavailable', 'config.' + name + '() threw: ' + errorMessage(error))
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH || !isLosslessText(value)) {
    throw new ProtocolError('authority-unavailable', 'config.' + name + '() did not return a non-empty lossless id')
  }
  return value
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeRejectCode(code: string): string {
  return /^[a-z][a-z0-9-]{0,63}$/u.test(code) ? code : 'profile-mismatch'
}

// Internal management observation only. No process facts are added to a
// frame, to ChannelPeer or to the public transport configuration.
type ObserveAcceptedPeer = (peer: Readonly<ChannelPeer>, pid: number, closed: Channel['closed']) => void

/**
 * Native mrw-authority/2 transport over Unix domain sockets.
 */
class NativeTransport implements AuthorityTransport {
  private readonly config: ResolvedConfig

  private readonly observe: ObserveAcceptedPeer | undefined

  constructor(config: NativeTransportConfig, observe?: ObserveAcceptedPeer) {
    this.config = resolveConfig(config)
    this.observe = observe
  }

  /**
   * Starts the Store listener on the derived private endpoint.
   *
   * @param lease held Store lease; its store must match the transport store
   * @param accept callback receiving each authenticated channel
   * @param b listener budget
   * @returns an owned handle that closes the listener and drains channels
   */
  async listen(lease: Lease, accept: (peer: Channel) => void, b: Budget): Promise<Result<Owned>> {
    try {
      const early = budgetFailure(b)
      if (early !== undefined) return early
      const config = this.config
      if (lease.store !== config.store) return fail('store-mismatch', 'the lease store does not match the transport store')
      let held: Result<true>
      try {
        held = lease.assertHeld()
      } catch (error) {
        return operationFailure(error, 'lease-lost')
      }
      if (!held.ok) return held
      const ownUid = ownUidOrThrow()
      const installKey = resolveInstallKey(config.installKey, ownUid)
      const native = await loadNativeIpc(config.platform, peerPolicy(config, ownUid))
      const endpoint = nativeTransportEndpoint(config)
      if (process.platform === 'win32') {
        const listenerFd = native.open()
        try {
          if (!native.listen(listenerFd, endpoint, config.maxPeers)) throw new Error('pipe listener unavailable')
          return ok(this.startListening({ listenerFd, endpoint, native, installKey, accept }))
        } catch (error) { native.closeFd(listenerFd); throw error }
      }
      ensurePrivateDirectory(config.endpointDirectory, ownUid)
      const existing = inspectEndpoint(endpoint, ownUid)
      if (existing !== undefined) {
        if (await endpointIsLive(endpoint)) {
          return fail('endpoint-in-use', 'another authority listener is active at the endpoint')
        }
        unlinkOwnEndpoint(endpoint, existing.identity)
      }
      const listenerFd = native.open()
      let listening = false
      try {
        listening = native.listen(listenerFd, endpoint, Math.max(config.maxPeers, 16))
      } catch (error) {
        native.closeFd(listenerFd)
        throw error
      }
      if (!listening) {
        native.closeFd(listenerFd)
        return fail('endpoint-in-use', 'cannot bind the authority endpoint')
      }
      let identity: EndpointIdentity
      try {
        identity = verifyBoundEndpoint(endpoint, ownUid)
      } catch (error) {
        native.closeFd(listenerFd)
        throw error
      }
      return ok(this.startListening({ listenerFd, endpoint, identity, native, installKey, accept }))
    } catch (error) {
      return operationFailure(error, 'native-unavailable')
    }
  }

  private startListening(args: {
    readonly listenerFd: number
    readonly endpoint: string
    readonly identity?: EndpointIdentity
    readonly native: NativeIpc
    readonly installKey: Buffer
    readonly accept: (peer: Channel) => void
  }): Owned {
    const config = this.config
    const runtime: ListenerRuntime = {
      native: args.native,
      channels: new Set<NativeChannel>(),
      handshakeAborters: new Set<() => void>(),
      peers: new Set(),
      active: 0,
      disposed: false,
    }
    let disposed = false
    let disposePromise: Promise<void> | undefined
    const timer = setInterval(() => {
      if (disposed) return
      for (let index = 0; index < 8; index += 1) {
        if (disposed) return
        let clientFd: number | undefined
        try {
          clientFd = args.native.accept(args.listenerFd)
        } catch {
          return
        }
        if (clientFd === undefined) return
        if (runtime.active >= config.maxPeers) {
          args.native.closeFd(clientFd)
          continue
        }
        runtime.active += 1
        void this.serveConnection(clientFd, runtime, args.installKey, args.accept).catch(() => {
          /* each peer teardown is isolated from the listener loop */
        })
      }
    }, 10)
    const dispose = (): Promise<void> => {
      if (disposePromise !== undefined) return disposePromise
      disposePromise = (async () => {
        if (disposed) return
        disposed = true
        runtime.disposed = true
        clearInterval(timer)
        let incomplete = false
        try {
          args.native.closeFd(args.listenerFd)
        } catch {
          incomplete = true
        }
        try {
          if (args.identity) unlinkOwnEndpoint(args.endpoint, args.identity)
        } catch {
          incomplete = true
        }
        for (const abort of [...runtime.handshakeAborters]) {
          try { abort() } catch { incomplete = true }
        }
        runtime.handshakeAborters.clear()
        const channels = [...runtime.channels]
        const closed = await Promise.allSettled(channels.map(async channel => channel.dispose()))
        await Promise.all(runtime.peers)
        args.native.assertCleanup?.()
        if (incomplete || closed.some(result => result.status === 'rejected')) throw new Error('Authority listener cleanup incomplete')
      })()
      return disposePromise
    }
    return { dispose }
  }

  private async serveConnection(clientFd: number, runtime: ListenerRuntime, installKey: Buffer, accept: (peer: Channel) => void): Promise<void> {
    const native = runtime.native
    let released = false
    const releaseSlot = (): void => {
      if (released) return
      released = true
      runtime.active -= 1
    }
    if (runtime.disposed) {
      native.closeFd(clientFd)
      releaseSlot()
      return
    }
    let attested: AttestedPeer
    try {
      attested = native.attest(clientFd)
    } catch {
      native.closeFd(clientFd)
      releaseSlot()
      return
    }
    let socket: Socket
    try {
      socket = native.wrap(clientFd)
    } catch {
      attested.release()
      native.closeFd(clientFd)
      releaseSlot()
      return
    }
    let attestationReleased = false
    const releaseAll = (): void => {
      if (!attestationReleased) {
        attestationReleased = true
        attested.release()
      }
      releaseSlot()
    }
    const peer = Promise.withResolvers<void>()
    runtime.peers.add(peer.promise)
    socket.once('close', () => {
      try { releaseAll() } finally {
        runtime.peers.delete(peer.promise)
        peer.resolve()
      }
    })
    try {
      await this.runServerHandshake(socket, attested, runtime, installKey, accept)
    } catch {
      socket.destroy()
    }
  }

  private async runServerHandshake(
    socket: Socket,
    attested: AttestedPeer,
    runtime: ListenerRuntime,
    installKey: Buffer,
    accept: (peer: Channel) => void,
  ): Promise<void> {
    const config = this.config
    let gen: U64
    let hostRun: string
    try {
      gen = readU64Value(config.generation, 'generation')
      hostRun = readIdValue(config.hostRun, 'hostRun')
    } catch {
      socket.destroy()
      return
    }
    const termKey = deriveTermKey(installKey, config.store, gen, config.profileBinding)
    const nonceServer = createNonce()
    const serverIdentity: WireIdentity = {
      hostRun,
      processInstance: runtime.native.selfProcessInstance(),
      artifact: config.artifact,
      activation: config.activation,
      install: config.install,
    }
    const pump = new FramePump(socket, 'server', config.maxFrameBytes, termKey, termKey)
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      runtime.handshakeAborters.delete(abort)
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }
    const abort = (): void => {
      if (settled) return
      settled = true
      pump.destroy()
    }
    runtime.handshakeAborters.add(abort)
    void pump.closed.then(cleanup)
    timer = setTimeout(abort, HANDSHAKE_TIMEOUT_MS)
    timer.unref()
    const reject = (code: string, message: string): void => {
      if (settled) return
      settled = true
      const payload = Buffer.from(canonicalJson({
        kind: 'reject',
        code: normalizeRejectCode(code),
        message: message.slice(0, MAX_MESSAGE_LENGTH),
      }), 'utf8')
      try {
        pump.send(payload)
        pump.endGracefully()
      } catch {
        pump.destroy()
      }
    }
    pump.setHandler(frame => {
      if (settled) return
      let attach: AttachFrame
      try {
        attach = parseAttachFrame(decodeStrictJson(frame.payload))
      } catch (error) {
        reject('peer-rejected', errorMessage(error))
        return
      }
      if (attach.store !== config.store) {
        reject('profile-mismatch', 'the attach store does not match the endpoint store')
        return
      }
      if (attach.gen !== gen) {
        reject('peer-rejected', 'the attach generation does not match the current authority generation')
        return
      }
      if (attach.profile.store !== config.store) {
        reject('profile-mismatch', 'the profile store does not match the endpoint store')
        return
      }
      let currentEpoch: U64
      try {
        currentEpoch = readU64Value(config.bindingEpoch, 'bindingEpoch')
      } catch (error) {
        reject('authority-unavailable', errorMessage(error))
        return
      }
      if (attach.profile.bindingEpoch !== currentEpoch) {
        reject('profile-mismatch', 'the profile binding epoch does not match the current binding epoch')
        return
      }
      const clientIdentity: WireIdentity = {
        hostRun: attach.hostRun,
        processInstance: attach.processInstance,
        artifact: attach.artifact,
        activation: attach.activation,
        install: attach.install,
      }
      let transcript: Buffer
      try {
        transcript = transcriptBytes({
          store: config.store,
          gen,
          nonceClient: attach.nonce,
          nonceServer,
          profile: attach.profile,
          health: attach.health,
          client: clientIdentity,
          server: serverIdentity,
        })
      } catch (error) {
        reject('peer-rejected', errorMessage(error))
        return
      }
      if (!verifyHandshakeProof(termKey, 'client', transcript, attach.proof)) {
        reject('peer-rejected', 'the client transcript proof did not verify')
        return
      }
      if (attach.processInstance !== attested.processInstance) {
        reject('peer-rejected', 'the reported process instance does not match the kernel-attested peer')
        return
      }
      const binding = transcriptBinding(transcript)
      const peer: ChannelPeer = {
        profile: profileFromWire(attach.profile),
        binding,
        health: attach.health as Hash,
        processInstance: attach.processInstance as Hash,
      }
      if (config.verifyAttach !== undefined) {
        let verdict: Result<true>
        try {
          verdict = config.verifyAttach(peer)
        } catch (error) {
          reject('peer-rejected', 'attach verification threw: ' + errorMessage(error))
          return
        }
        if (!verdict.ok) {
          reject(verdict.error.code, verdict.error.message)
          return
        }
      }
      if (runtime.disposed) {
        pump.destroy()
        return
      }
      const session = deriveSessionKeys(termKey, attach.nonce, nonceServer)
      const serverProof = handshakeProof(termKey, 'server', transcript)
      try {
        pump.send(Buffer.from(canonicalJson({ kind: 'accept', proof: serverProof }), 'utf8'))
      } catch {
        pump.destroy()
        return
      }
      settled = true
      cleanup()
      pump.setSendKey(session.serverToClient)
      pump.setReceiveKey(session.clientToServer)
      let channel: NativeChannel
      try {
        channel = new NativeChannel({
          pump,
          role: 'server',
          generation: gen,
          peer,
          maxPending: config.maxPending,
          maxFrameBytes: config.maxFrameBytes,
        })
      } catch {
        pump.destroy()
        return
      }
      runtime.channels.add(channel)
      void channel.closed.then(() => { runtime.channels.delete(channel) })
      try {
        accept(channel)
        // Only after kernel and transcript verification, verifyAttach,
        // successful channel creation and acceptance by this listener.
        this.observe?.(peer, attested.pid, channel.closed)
      } catch {
        pump.destroy()
        runtime.channels.delete(channel)
      }
    })
    const helloPayload = Buffer.from(canonicalJson({
      kind: 'hello',
      protocol: IPC_PROTOCOL,
      schema: IPC_SCHEMA,
      store: config.store,
      gen,
      nonce: nonceServer,
      ...serverIdentity,
    }), 'utf8')
    try {
      pump.send(helloPayload)
    } catch {
      pump.destroy()
    }
  }

  /**
   * Connects to the Store listener, authenticates both sides and returns the
   * attached channel carrying the server-attested generation.
   *
   * @param profile Profile used for the attach transcript
   * @param health Host health digest
   * @param b attach budget
   * @returns the authenticated channel or a structured denial
   */
  async attach(profile: Profile, health: Hash, b: Budget): Promise<Result<Channel>> {
    let socket: Socket | undefined
    try {
      const early = budgetFailure(b)
      if (early !== undefined) return early
      const config = this.config
      let wire: WireProfile
      try {
        wire = profileToWire(profile)
      } catch (error) {
        return fail('profile-mismatch', 'the attach profile is invalid: ' + errorMessage(error))
      }
      if (wire.store !== config.store) {
        return fail('store-mismatch', 'the profile store does not match the transport store')
      }
      let healthHash: Hash
      try {
        healthHash = expectHealthHash(health)
      } catch (error) {
        return fail('invalid-request', errorMessage(error))
      }
      const ownUid = ownUidOrThrow()
      const installKey = resolveInstallKey(config.installKey, ownUid)
      const native = await loadNativeIpc(config.platform, peerPolicy(config, ownUid))
      const endpoint = nativeTransportEndpoint(config)
      const fd = native.open()
      let connected = false
      try {
        connected = native.connect(fd, endpoint)
      } catch (error) {
        native.closeFd(fd)
        throw error
      }
      if (!connected) {
        native.closeFd(fd)
        return fail('authority-unavailable', 'the authority endpoint is not reachable')
      }
      let attested: AttestedPeer
      try {
        attested = native.attest(fd)
      } catch (error) {
        native.closeFd(fd)
        throw error
      }
      let wrapped: Socket
      try {
        wrapped = native.wrap(fd)
      } catch (error) {
        attested.release()
        native.closeFd(fd)
        throw error
      }
      socket = wrapped
      wrapped.once('close', () => { attested.release() })
      const result = await this.runClientHandshake(wrapped, attested, native, { installKey, profile: wire, health: healthHash }, b)
      if (!result.ok) {
        wrapped.destroy()
        return result
      }
      return ok(result.value)
    } catch (error) {
      if (socket !== undefined) socket.destroy()
      return operationFailure(error, 'native-unavailable')
    }
  }

  private async runClientHandshake(
    socket: Socket,
    attested: AttestedPeer,
    native: NativeIpc,
    args: { readonly installKey: Buffer; readonly profile: WireProfile; readonly health: Hash },
    b: Budget,
  ): Promise<Result<NativeChannel>> {
    const config = this.config
    const nonceClient = createNonce()
    let hostRun: string
    try {
      hostRun = readIdValue(config.hostRun, 'hostRun')
    } catch (error) {
      return operationFailure(error, 'authority-unavailable')
    }
    const clientIdentity: WireIdentity = {
      hostRun,
      processInstance: native.selfProcessInstance(),
      artifact: config.artifact,
      activation: config.activation,
      install: config.install,
    }
    const pump = new FramePump(socket, 'client', config.maxFrameBytes, Buffer.alloc(32), undefined)
    const outcome = Promise.withResolvers<Result<NativeChannel>>()
    let done = false
    let stage: 'hello' | 'accept' = 'hello'
    let timer: ReturnType<typeof setTimeout> | undefined
    let context: { readonly termKey: Buffer; readonly transcript: Buffer; readonly serverNonce: string; readonly gen: U64 } | undefined
    let finish: (result: Result<NativeChannel>) => void = () => {}
    const onAbort = (): void => { finish(fail('cancelled', 'the authority attach was cancelled')) }
    finish = (result: Result<NativeChannel>): void => {
      if (done) return
      done = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      b.signal.removeEventListener('abort', onAbort)
      if (!result.ok) pump.destroy()
      outcome.resolve(result)
    }
    pump.setHandler(frame => {
      if (done) return
      if (stage === 'hello') {
        let hello: HelloFrame
        let termKey: Buffer
        try {
          hello = parseHelloFrame(decodeStrictJson(frame.payload))
          termKey = deriveTermKey(args.installKey, hello.store, hello.gen, config.profileBinding)
          if (!verifyFrameMac('server', termKey, frame.seq, frame.payload, frame.mac)) {
            throw new ProtocolError('peer-rejected', 'the server hello MAC did not verify')
          }
        } catch (error) {
          finish(handshakeFailure(error))
          return
        }
        if (hello.store !== config.store) {
          finish(fail('store-mismatch', 'the authority endpoint belongs to a different store'))
          return
        }
        if (hello.processInstance !== attested.processInstance) {
          finish(fail('peer-rejected', 'the server process instance does not match kernel attestation'))
          return
        }
        const serverIdentity: WireIdentity = {
          hostRun: hello.hostRun,
          processInstance: hello.processInstance,
          artifact: hello.artifact,
          activation: hello.activation,
          install: hello.install,
        }
        let transcript: Buffer
        try {
          transcript = transcriptBytes({
            store: config.store,
            gen: hello.gen,
            nonceClient,
            nonceServer: hello.nonce,
            profile: args.profile,
            health: args.health,
            client: clientIdentity,
            server: serverIdentity,
          })
        } catch (error) {
          finish(handshakeFailure(error))
          return
        }
        const proof = handshakeProof(termKey, 'client', transcript)
        context = { termKey, transcript, serverNonce: hello.nonce, gen: hello.gen }
        stage = 'accept'
        pump.setSendKey(termKey)
        pump.setReceiveKey(termKey)
        try {
          pump.send(Buffer.from(canonicalJson({
            kind: 'attach',
            protocol: IPC_PROTOCOL,
            schema: IPC_SCHEMA,
            store: config.store,
            gen: hello.gen,
            nonce: nonceClient,
            profile: args.profile,
            health: args.health,
            proof,
            ...clientIdentity,
          }), 'utf8'))
        } catch (error) {
          finish(handshakeFailure(error))
        }
        return
      }
      let value: unknown
      try {
        value = decodeStrictJson(frame.payload)
      } catch (error) {
        finish(handshakeFailure(error))
        return
      }
      if (isJsonRecord(value) && value['kind'] === 'reject') {
        try {
          const rejection = parseRejectFrame(value)
          finish(fail(rejection.code, rejection.message))
        } catch (error) {
          finish(handshakeFailure(error))
        }
        return
      }
      let accept: AcceptFrame
      try {
        accept = parseAcceptFrame(value)
      } catch (error) {
        finish(handshakeFailure(error))
        return
      }
      if (context === undefined) {
        finish(fail('peer-rejected', 'the server accepted before the transcript was established'))
        return
      }
      if (!verifyHandshakeProof(context.termKey, 'server', context.transcript, accept.proof)) {
        finish(fail('peer-rejected', 'the server transcript proof did not verify'))
        return
      }
      let channel: NativeChannel
      try {
        const session = deriveSessionKeys(context.termKey, nonceClient, context.serverNonce)
        pump.setSendKey(session.clientToServer)
        pump.setReceiveKey(session.serverToClient)
        channel = new NativeChannel({
          pump,
          role: 'client',
          ...(native.assertCleanup && { assertCleanup: () => native.assertCleanup!() }),
          generation: context.gen,
          maxPending: config.maxPending,
          maxFrameBytes: config.maxFrameBytes,
        })
      } catch (error) {
        finish(handshakeFailure(error))
        return
      }
      finish(ok(channel))
    })
    void pump.closed.then(reason => {
      if (done) return
      finish(fail('peer-rejected', reason === 'invalid'
        ? 'the peer violated mrw-authority/2 during the handshake'
        : 'the peer closed before the handshake completed'))
    })
    const remaining = b.deadlineMonoMs - performance.now()
    if (!(remaining > 0)) {
      finish(fail('timeout', 'the attach deadline elapsed before the handshake started'))
      return outcome.promise
    }
    const timeoutMs = Number.isFinite(remaining) ? Math.max(1, Math.min(HANDSHAKE_TIMEOUT_MS, Math.floor(remaining))) : HANDSHAKE_TIMEOUT_MS
    timer = setTimeout(() => { finish(fail('timeout', 'the authority handshake timed out')) }, timeoutMs)
    b.signal.addEventListener('abort', onAbort, { once: true })
    if (b.signal.aborted) onAbort()
    return outcome.promise
  }
}

/**
 * Creates the native authenticated IPC transport for one Store.
 *
 * @param config transport configuration; invalid static options throw
 * @param observe private listener for the supervised installation manager
 * @returns the {@link AuthorityTransport} implementation
 */
export function createNativeTransport(config: NativeTransportConfig, observe: ObserveAcceptedPeer | undefined = undefined): AuthorityTransport {
  return new NativeTransport(config, observe)
}
