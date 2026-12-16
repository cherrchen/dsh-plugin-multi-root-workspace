/**
 * POSIX socket primitives and kernel peer attestation for mrw-authority/2.
 *
 * The adapter adapts the proven legacy authority transport: Unix sockets are
 * created through Koffi-supplied libc, the peer is attested before any frame is
 * exchanged (Darwin LOCAL_PEERTOKEN plus sandbox_check_by_audit_token; Linux
 * SO_PEERCRED plus a pinned SO_PEERPIDFD with /proc status, namespace and
 * liveness checks), and the Linux pidfd stays open until the connection closes.
 *
 * The package never imports Koffi statically; the host supplies it through the
 * internal loader. Unsupported platforms fail closed with an explicit reason.
 */

import { closeSync, readFileSync, readlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { windowsIpc } from './windows.ts'
import { Socket } from 'node:net'
import type { Hash, Platform } from '@dsh-plugin-multi-root-workspace/domain'
import { loadHostKoffi, type KoffiCallable, type KoffiLibrary } from './koffi.ts'

/** Which peers the kernel attestation accepts. */
export type PeerPolicy = {
  /** The uid the peer must report. */
  readonly expectedUid: number
  /** Accept sandboxed or NoNewPrivs peers; never set in production. */
  readonly allowRestricted: boolean
}

/** Kernel-attested identity of one connected peer. */
export type AttestedPeer = {
  /** Stable hash of the kernel process identity (audit token or pid+starttime). */
  readonly processInstance: Hash
  /** Effective uid attested by the kernel. */
  readonly uid: number
  /** Peer pid attested by the kernel. */
  readonly pid: number
  /** Releases pinned kernel state (the Linux pidfd). */
  release(): void
}

/** Availability diagnostic for tests and callers that must report limitations. */
export type TransportAvailability = {
  /** True when the kernel peer attestation primitives work on this host. */
  readonly available: boolean
  /** True when this very process runs under a sandbox or NoNewPrivs policy. */
  readonly hostRestricted: boolean
  /** Bounded reason when available is false. */
  readonly reason?: string
}

/** Platform kernel primitives are unavailable or not implemented. */
export class NativeUnavailableError extends Error {
  readonly code = 'native-unavailable'

  /** @param message bounded reason */
  constructor(message: string) {
    super(message)
    this.name = 'NativeUnavailableError'
  }
}

/** The kernel refused the peer or the peer identity could not be verified. */
export class PeerRejectedError extends Error {
  readonly code = 'peer-rejected'

  /** @param message bounded reason */
  constructor(message: string) {
    super(message)
    this.name = 'PeerRejectedError'
  }
}

/** Bound native operations for one transport instance. */
export interface NativeIpc {
  /** Creates a non-inheritable non-blocking AF_UNIX stream socket. */
  open(): number
  /** Connects a socket to an endpoint; returns true on success. */
  connect(fd: number, endpoint: string): boolean
  /** Binds and listens on an endpoint under a private umask. */
  listen(fd: number, endpoint: string, backlog: number): boolean
  /** Accepts one pending connection, or returns undefined when none waits. */
  accept(fd: number): number | undefined
  /** Attests the peer of one connected socket before any frame is read or sent. */
  attest(fd: number): AttestedPeer
  /** Wraps an attested descriptor in a Node socket. */
  wrap(fd: number): Socket
  /** Hash of this process's kernel identity, matching peers' view of it. */
  selfProcessInstance(): Hash
  /** Closes a raw descriptor. */
  closeFd(fd: number): void
}

/** Native POSIX platform supported by this implementation. */
type PosixPlatform = 'darwin' | 'linux'

function posixPlatform(requested: Platform | undefined): PosixPlatform {
  const runtime = process.platform
  if (runtime !== 'darwin' && runtime !== 'linux') {
    throw new NativeUnavailableError('native peer attestation is not implemented for ' + runtime)
  }
  const effective: Platform = requested ?? runtime
  if (effective === 'win32') throw new NativeUnavailableError('Windows named-pipe transport is not implemented')
  if (effective !== runtime) {
    throw new NativeUnavailableError('platform ' + effective + ' does not match the running ' + runtime + ' host; no native fallback')
  }
  return runtime
}

type RawBindings = {
  readonly platform: PosixPlatform
  readonly koffi: Awaited<ReturnType<typeof loadHostKoffi>>
  readonly libc: KoffiLibrary
  readonly socket: KoffiCallable
  readonly connectCall: KoffiCallable
  readonly bindCall: KoffiCallable
  readonly listenCall: KoffiCallable
  readonly acceptCall: KoffiCallable
  readonly getsockopt: KoffiCallable
  readonly socketpair: KoffiCallable
  readonly fcntlCall: KoffiCallable
  readonly nonblockFlag: number
  readonly sandboxCheck?: KoffiCallable
  readonly auditCheck?: KoffiCallable
  readonly taskInfo?: KoffiCallable
  readonly machTaskSelf?: KoffiCallable
  readonly poll?: KoffiCallable
  readonly tokenStruct?: ReturnType<Awaited<ReturnType<typeof loadHostKoffi>>['struct']>
}

async function loadRawBindings(platform: PosixPlatform): Promise<RawBindings> {
  let koffi: Awaited<ReturnType<typeof loadHostKoffi>>
  try {
    koffi = await loadHostKoffi()
  } catch (error) {
    throw new NativeUnavailableError(error instanceof Error ? error.message : 'the host Koffi copy is unavailable')
  }
  const libc = koffi.load(platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6')
  const socket = libc.func('int socket(int domain, int type, int protocol)')
  const connectCall = libc.func('int connect(int fd, void *address, uint length)')
  const bindCall = libc.func('int bind(int fd, void *address, uint length)')
  const listenCall = libc.func('int listen(int fd, int backlog)')
  const acceptCall = libc.func('int accept(int fd, void *address, void *length)')
  const getsockopt = libc.func('int getsockopt(int fd, int level, int name, void *value, void *length)')
  const socketpair = libc.func('int socketpair(int domain, int type, int protocol, void *descriptors)')
  const fcntlCall = libc.func('int fcntl(int fd, int command, ...)')
  const common = {
    platform,
    koffi,
    libc,
    socket,
    connectCall,
    bindCall,
    listenCall,
    acceptCall,
    getsockopt,
    socketpair,
    fcntlCall,
    nonblockFlag: platform === 'darwin' ? 4 : 2048,
  }
  if (platform === 'darwin') {
    const sandboxLib = koffi.load('/usr/lib/libsandbox.dylib')
    const sandboxCheck = sandboxLib.func('int sandbox_check(int pid, const char *operation, int filter)')
    const tokenArray = koffi.array('uint32', 8)
    const tokenStruct = koffi.struct({ val: tokenArray })
    const auditCheck = sandboxLib.func('sandbox_check_by_audit_token', 'int', [tokenStruct, 'void *', 'int'])
    const taskInfo = libc.func('int task_info(uint task, int flavor, void *info, void *count)')
    const machTaskSelf = libc.func('uint mach_task_self()')
    return { ...common, sandboxCheck, auditCheck, taskInfo, machTaskSelf, tokenStruct }
  }
  const poll = libc.func('int poll(void *descriptors, uint count, int timeout)')
  return { ...common, poll }
}

function addressOf(platform: PosixPlatform, endpoint: string): Buffer {
  const data = Buffer.from(endpoint, 'utf8')
  const limit = platform === 'darwin' ? 104 : 108
  if (data.length === 0 || data.includes(0)) throw new NativeUnavailableError('endpoint path is empty or contains NUL')
  if (data.length >= limit) throw new NativeUnavailableError('endpoint path is too long for a Unix socket')
  const bytes = Buffer.alloc(data.length + 3)
  if (platform === 'darwin') {
    bytes[0] = bytes.length
    bytes[1] = 1
  } else {
    bytes.writeUInt16LE(1, 0)
  }
  data.copy(bytes, 2)
  return bytes
}

function option(bindings: RawBindings, fd: number, level: number, name: number, size: number): Buffer {
  const bytes = Buffer.alloc(size)
  const length = Buffer.alloc(4)
  length.writeUInt32LE(size)
  const rc = Number(bindings.getsockopt(fd, level, name, bytes, length))
  if (rc !== 0 || length.readUInt32LE(0) !== size) {
    throw new Error('getsockopt failed for level ' + String(level) + ' name ' + String(name))
  }
  return bytes
}

function sha256Text(parts: readonly string[], binary?: Buffer): Hash {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part, 'utf8')
  if (binary !== undefined) hash.update(binary)
  return hash.digest('hex') as Hash
}

function setNonInheritableNonBlocking(bindings: RawBindings, fd: number): void {
  if (Number(bindings.fcntlCall(fd, 2, 'int', 1)) !== 0) throw new NativeUnavailableError('cannot mark IPC descriptor close-on-exec')
  if (Number(bindings.fcntlCall(fd, 4, 'int', bindings.nonblockFlag)) !== 0) throw new NativeUnavailableError('cannot mark IPC descriptor non-blocking')
}

function selfTokenDarwin(bindings: RawBindings): Buffer {
  if (bindings.taskInfo === undefined || bindings.machTaskSelf === undefined) {
    throw new NativeUnavailableError('Darwin audit token primitives are unavailable')
  }
  const count = Buffer.alloc(4)
  count.writeUInt32LE(8)
  const token = Buffer.alloc(32)
  const port = Number(bindings.machTaskSelf())
  if (Number(bindings.taskInfo(port, 15, token, count)) !== 0 || count.readUInt32LE(0) !== 8) {
    throw new NativeUnavailableError('cannot read this process audit token')
  }
  return token
}

function tokenWords(token: Buffer): number[] {
  const words: number[] = []
  for (let offset = 0; offset < 32; offset += 4) words.push(token.readUInt32LE(offset))
  return words
}

function darwinProcessInstance(token: Buffer): Hash {
  return sha256Text(['mrw-authority/2 process\0darwin\0'], token)
}

function readDarwinToken(bindings: RawBindings, fd: number): Buffer {
  try {
    const token = option(bindings, fd, 0, 6, 32)
    if (token.length !== 32) throw new Error('short audit token')
    return token
  } catch (error) {
    throw new NativeUnavailableError('the kernel did not return a LOCAL_PEERTOKEN audit token: ' + (error instanceof Error ? error.message : String(error)))
  }
}

function darwinSandboxed(bindings: RawBindings, token: Buffer): boolean {
  if (bindings.auditCheck === undefined) throw new NativeUnavailableError('sandbox_check_by_audit_token is unavailable')
  return Number(bindings.auditCheck({ val: tokenWords(token) }, null, 0)) !== 0
}

function selfProcessInstanceFor(bindings: RawBindings): Hash {
  if (bindings.platform === 'darwin') return darwinProcessInstance(selfTokenDarwin(bindings))
  return linuxProcessInstance(process.pid, readLinuxStartTime(process.pid))
}

function readLinuxStartTime(pid: number): string {
  const stat = readFileSync('/proc/' + String(pid) + '/stat', 'utf8')
  const close = stat.lastIndexOf(')')
  if (close < 0) throw new Error('process stat has no command terminator')
  const fields = stat.slice(close + 2).split(' ')
  const starttime = fields[19]
  if (starttime === undefined || !/^[0-9]+$/u.test(starttime)) throw new Error('process stat has no start time')
  return starttime
}

function linuxProcessInstance(pid: number, starttime: string): Hash {
  return sha256Text(['mrw-authority/2 process\0linux\0', String(pid), '\0', starttime])
}

function linuxStatus(pid: number): { readonly uid: readonly string[]; readonly noNewPrivs: string } {
  let status: string
  try {
    status = readFileSync('/proc/' + String(pid) + '/status', 'utf8')
  } catch {
    throw new PeerRejectedError('peer process status is unavailable')
  }
  const uid = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/mu.exec(status)
  const noNewPrivs = /^NoNewPrivs:\s+(\d+)/mu.exec(status)
  if (uid === null || noNewPrivs === null) throw new PeerRejectedError('peer process status is incomplete')
  return { uid: [uid[1] ?? '', uid[2] ?? '', uid[3] ?? '', uid[4] ?? ''], noNewPrivs: noNewPrivs[1] ?? '' }
}

function namespaceMatches(pid: number): string | undefined {
  for (const name of ['pid', 'mnt', 'user', 'net'] as const) {
    let peer: string
    try {
      peer = readlinkSync('/proc/' + String(pid) + '/ns/' + name)
      const self = readlinkSync('/proc/self/ns/' + name)
      if (peer !== self) return name
    } catch {
      return name
    }
  }
  return undefined
}

function linuxPollAlive(bindings: RawBindings, pidfd: number): boolean {
  if (bindings.poll === undefined) return false
  const descriptor = Buffer.alloc(8)
  descriptor.writeInt32LE(pidfd, 0)
  descriptor.writeInt16LE(1, 4)
  return Number(bindings.poll(descriptor, 1, 0)) === 0
}

function attestDarwin(bindings: RawBindings, policy: PeerPolicy, fd: number): AttestedPeer {
  const token = readDarwinToken(bindings, fd)
  const uid = token.readUInt32LE(4)
  const pid = token.readUInt32LE(20)
  const restricted = !policy.allowRestricted && darwinSandboxed(bindings, token)
  if (uid !== policy.expectedUid || restricted) {
    throw new PeerRejectedError(uid !== policy.expectedUid
      ? 'peer uid ' + String(uid) + ' does not match the expected uid'
      : 'peer is sandboxed; strict peer attestation refuses restricted processes')
  }
  return {
    processInstance: darwinProcessInstance(token),
    uid,
    pid,
    release: () => {},
  }
}

function attestLinux(bindings: RawBindings, policy: PeerPolicy, fd: number): AttestedPeer {
  let cred: Buffer
  let pidfd: number
  try {
    cred = option(bindings, fd, 1, 17, 12)
    pidfd = option(bindings, fd, 1, 77, 4).readInt32LE(0)
  } catch (error) {
    throw new NativeUnavailableError('kernel peer attestation is unavailable: ' + (error instanceof Error ? error.message : String(error)))
  }
  if (pidfd < 0) throw new NativeUnavailableError('the kernel did not return a SO_PEERPIDFD descriptor')
  try {
    const pid = cred.readInt32LE(0)
    const uid = cred.readUInt32LE(4)
    if (pid <= 0 || uid !== policy.expectedUid) {
      throw new PeerRejectedError('peer uid does not match the expected uid')
    }
    const { uid: statusUid, noNewPrivs } = linuxStatus(pid)
    for (const value of statusUid) {
      if (value !== String(policy.expectedUid)) throw new PeerRejectedError('peer process uid set does not match the expected uid')
    }
    if (!policy.allowRestricted && noNewPrivs !== '0') {
      throw new PeerRejectedError('peer has NoNewPrivs; strict peer attestation refuses restricted processes')
    }
    if (!linuxPollAlive(bindings, pidfd)) throw new PeerRejectedError('peer process is not alive')
    if (!policy.allowRestricted) {
      const namespace = namespaceMatches(pid)
      if (namespace !== undefined) throw new PeerRejectedError('peer ' + namespace + ' namespace differs from the authority process')
    }
    const starttime = readLinuxStartTime(pid)
    return { processInstance: linuxProcessInstance(pid, starttime), uid, pid, release: () => { closeSync(pidfd) } }
  } catch (error) {
    closeSync(pidfd)
    if (error instanceof PeerRejectedError || error instanceof NativeUnavailableError) throw error
    throw new PeerRejectedError('peer process identity could not be verified: ' + (error instanceof Error ? error.message : String(error)))
  }
}

function socketPairProbe(bindings: RawBindings): { fd: number; peer: number } {
  const pair = Buffer.alloc(8)
  if (Number(bindings.socketpair(1, 1, 0, pair)) !== 0) throw new NativeUnavailableError('cannot create a probe socket pair')
  return { fd: pair.readInt32LE(0), peer: pair.readInt32LE(4) }
}

/**
 * Loads the native POSIX primitives for one peer policy and verifies them with
 * a local socket-pair probe before any endpoint is touched.
 *
 * @param requestedPlatform configured platform override, if any
 * @param policy peer acceptance policy
 * @returns bound native operations
 */
export async function loadNativeIpc(requestedPlatform: Platform | undefined, policy: PeerPolicy): Promise<NativeIpc> {
  if (process.platform === 'win32' && (requestedPlatform ?? 'win32') === 'win32') {
    if (policy.expectedUid !== -1) throw new NativeUnavailableError('Windows peers require SID matching')
    return windowsIpc()
  }
  const platform = posixPlatform(requestedPlatform)
  const api = await loadRawBindings(platform)
  const probe = socketPairProbe(api)
  const probePolicy: PeerPolicy = { expectedUid: process.getuid?.() ?? 0, allowRestricted: true }
  try {
    const attested = platform === 'darwin' ? attestDarwin(api, probePolicy, probe.fd) : attestLinux(api, probePolicy, probe.peer)
    try {
      const self = selfProcessInstanceFor(api)
      if (attested.processInstance !== self) throw new NativeUnavailableError('kernel peer identity does not match the local process identity')
    } finally {
      attested.release()
    }
  } catch (error) {
    if (error instanceof NativeUnavailableError) throw error
    throw new NativeUnavailableError('kernel peer attestation probe failed: ' + (error instanceof Error ? error.message : String(error)))
  } finally {
    closeSync(probe.fd)
    closeSync(probe.peer)
  }
  const self = selfProcessInstanceFor(api)
  return {
    open(): number {
      const fd = Number(api.socket(1, 1, 0))
      if (fd < 0) throw new NativeUnavailableError('cannot create a Unix socket')
      try {
        setNonInheritableNonBlocking(api, fd)
      } catch (error) {
        closeSync(fd)
        throw error
      }
      return fd
    },
    connect(fd: number, endpoint: string): boolean {
      const address = addressOf(platform, endpoint)
      return Number(api.connectCall(fd, address, address.length)) === 0
    },
    listen(fd: number, endpoint: string, backlog: number): boolean {
      const address = addressOf(platform, endpoint)
      const previous = process.umask(0o177)
      try {
        if (Number(api.bindCall(fd, address, address.length)) !== 0) return false
      } finally {
        process.umask(previous)
      }
      return Number(api.listenCall(fd, backlog)) === 0
    },
    accept(fd: number): number | undefined {
      const client = Number(api.acceptCall(fd, null, null))
      if (client < 0) return undefined
      try {
        setNonInheritableNonBlocking(api, client)
      } catch (error) {
        closeSync(client)
        throw error
      }
      return client
    },
    attest(fd: number): AttestedPeer {
      return platform === 'darwin' ? attestDarwin(api, policy, fd) : attestLinux(api, policy, fd)
    },
    wrap(fd: number): Socket {
      const socket = new Socket({ fd, readable: true, writable: true })
      socket.on('error', () => {})
      return socket
    },
    selfProcessInstance(): Hash {
      return self
    },
    closeFd(fd: number): void {
      closeSync(fd)
    },
  }
}

/**
 * Reports whether kernel peer attestation works on this host and whether this
 * process itself is restricted. Strict peers require `hostRestricted === false`.
 *
 * @param options optional platform override
 * @returns availability diagnostic with a bounded reason when unavailable
 */
export async function nativeTransportAvailability(options: { readonly platform?: Platform } = {}): Promise<TransportAvailability> {
  if (process.platform === 'win32' && (options.platform ?? 'win32') === 'win32') {
    try {
      windowsIpc().selfProcessInstance()
      return { available: true, hostRestricted: false }
    } catch (error) {
      return { available: false, hostRestricted: true, reason: String(error) }
    }
  }
  let platform: PosixPlatform
  try {
    platform = posixPlatform(options.platform)
  } catch (error) {
    return { available: false, hostRestricted: false, reason: error instanceof Error ? error.message : 'native transport unavailable' }
  }
  const api = await loadRawBindings(platform)
  let hostRestricted = false
  if (platform === 'darwin') {
    try {
      const token = selfTokenDarwin(api)
      hostRestricted = api.sandboxCheck !== undefined && Number(api.sandboxCheck(process.pid, null, 0)) !== 0
      darwinSandboxed(api, token)
    } catch (error) {
      return { available: false, hostRestricted, reason: error instanceof Error ? error.message : 'audit token attestation is unavailable' }
    }
  } else {
    try {
      const status = readFileSync('/proc/self/status', 'utf8')
      hostRestricted = !/^NoNewPrivs:\s+0$/mu.test(status)
    } catch {
      return { available: false, hostRestricted: false, reason: 'cannot read /proc/self/status for peer attestation' }
    }
  }
  const probe = socketPairProbe(api)
  try {
    const policy: PeerPolicy = { expectedUid: process.getuid?.() ?? 0, allowRestricted: true }
    const attested = platform === 'darwin' ? attestDarwin(api, policy, probe.fd) : attestLinux(api, policy, probe.peer)
    try {
      if (attested.processInstance !== selfProcessInstanceFor(api)) {
        return { available: false, hostRestricted, reason: 'kernel peer identity does not match the local process identity' }
      }
    } finally {
      attested.release()
    }
  } catch (error) {
    return { available: false, hostRestricted, reason: error instanceof Error ? error.message : 'kernel peer attestation probe failed' }
  } finally {
    closeSync(probe.fd)
    closeSync(probe.peer)
  }
  return { available: true, hostRestricted }
}
