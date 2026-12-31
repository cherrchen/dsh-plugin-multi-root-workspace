/**
 * Real-process and raw-socket fixtures for the mrw-authority/2 IPC tests.
 *
 * The same module is both a test helper and a child-process entry: when run
 * directly it attaches to an authority listener or serves one over the real
 * Unix socket. The install key is always read from a private key file, never
 * passed through argv or the environment.
 */

import { protectedStorePaths } from '../../packages/adapters/src/platform/protected-store.ts'
import { windowsKey, windowsLayout, windowsNative } from '../../packages/adapters/src/platform/windows.ts'
import { windowsIpc } from '../../packages/adapters/src/ipc/windows.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Hash, Id, Profile, StoreId, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import type { Budget, Lease, Reply, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createNativeTransport,
  IPC_PROTOCOL,
  IPC_SCHEMA,
  nativeTransportEndpoint,
  type NativeTransportConfig,
} from '../../packages/adapters/src/ipc.ts'
import {
  FrameReader,
  canonicalJson,
  decodeStrictJson,
  encodeFrame,
  parseAcceptFrame,
  parseHelloFrame,
  parseRejectFrame,
  verifyFrameMac,
  type DecodedFrame,
  type Direction,
  type HelloFrame,
} from '../../packages/adapters/src/ipc/protocol.ts'
import {
  createNonce,
  deriveSessionKeys,
  deriveTermKey,
  handshakeProof,
  transcriptBytes,
  verifyHandshakeProof,
  type SessionKeys,
} from '../../packages/adapters/src/ipc/crypto.ts'
import { NODE_SOURCE_ARGS } from './node-ts.ts'

function success<T>(value: T): Result<T> {
  return { ok: true, value }
}

/** Store locator shared by every fixture in one test. */
export const IPC_STORE = 'store-ipc-fixture' as StoreId
/** Profile id used by fixture profiles. */
export const IPC_PROFILE_ID = '11111111-1111-4111-8111-111111111111' as Id
/** Host run id used by fixture profiles and configs. */
export const IPC_RUN_ID = '22222222-2222-4222-8222-222222222222' as Id
/** Default request id used by child attach fixtures. */
export const IPC_REQUEST_ID = '33333333-3333-4333-8333-333333333333' as Id
/** Profile anchor bound into the fixture handshake transcript. */
export const IPC_ANCHOR = 'a'.repeat(64) as Hash
/** Host health digest sent by fixture attachers. */
export const IPC_HEALTH = 'b'.repeat(64) as Hash
/** Running artifact digest bound by fixture transports. */
export const IPC_ARTIFACT = 'c'.repeat(64) as Hash
/** Install digest bound by fixture transports. */
export const IPC_INSTALL = 'd'.repeat(64) as Hash
/** Activation generation bound by fixture transports. */
export const IPC_ACTIVATION = '9' as U64
/** Default authority generation served by fixture listeners. */
export const IPC_GENERATION = '7' as U64
/** Default Profile binding epoch served by fixture listeners. */
export const IPC_BINDING_EPOCH = '3' as U64

/** One private temp directory with an install key file and endpoint directory. */
export type IpcFixture = {
  readonly base: string
  readonly endpointDirectory: string
  readonly installKeyPath: string
  readonly installKey: Buffer
  readonly store: StoreId
  cleanup(): void
}

/**
 * Creates the private directory layout for one IPC test.
 *
 * @param prefix temporary directory prefix
 * @returns fixture paths and key bytes
 */
export function createIpcFixture(prefix = 'mrw-ipc-'): IpcFixture {
  const base = mkdtempSync(join(tmpdir(), prefix))
  let installKey: Buffer
  let installKeyPath: string
  if (process.platform === 'win32') {
    const paths = protectedStorePaths({ root: join(base, 'private'), store: IPC_STORE })
    const prepared = windowsLayout(paths, true)
    if (!prepared.ok) throw new Error(prepared.error.code)
    installKeyPath = paths.installKey
    const read = windowsKey(installKeyPath)
    if (!read.ok) throw new Error(read.error.code)
    installKey = read.value
  } else {
    installKey = randomBytes(32)
    installKeyPath = join(base, 'install.key')
    writeFileSync(installKeyPath, installKey, { mode: 0o600 })
    chmodSync(installKeyPath, 0o600)
  }
  return {
    base,
    endpointDirectory: base,
    installKeyPath,
    installKey,
    store: IPC_STORE,
    cleanup: () => { rmSync(base, { recursive: true, force: true }) },
  }
}

/**
 * Builds a Profile for the fixture store.
 *
 * @param overrides fields to replace
 * @returns the profile
 */
export function ipcProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: IPC_PROFILE_ID,
    store: IPC_STORE,
    bindingEpoch: IPC_BINDING_EPOCH,
    anchor: IPC_ANCHOR,
    run: IPC_RUN_ID,
    ...overrides,
  }
}

/**
 * Builds a held-lease double for listen calls that only need store identity.
 *
 * @param store lease store
 * @returns lease port implementation
 */
export function ipcLease(store: StoreId = IPC_STORE): Lease {
  return { store, assertHeld: () => success(true), dispose: async () => {} }
}

/**
 * Builds one request budget on the monotonic clock.
 *
 * @param ms deadline offset in milliseconds
 * @param signal abort signal
 * @returns the budget
 */
export function ipcBudget(ms = 5000, signal: AbortSignal = new AbortController().signal): Budget {
  return { signal, deadlineMonoMs: performance.now() + ms }
}

/**
 * Builds a listener or attacher transport config for the fixture.
 *
 * @param fixture fixture paths
 * @param allowRestricted whether restricted same-uid peers are accepted
 * @param overrides fields to replace
 * @returns the transport config
 */
export function ipcConfig(
  fixture: IpcFixture,
  allowRestricted: boolean,
  overrides: Partial<NativeTransportConfig> = {},
): NativeTransportConfig {
  return {
    store: fixture.store,
    endpointDirectory: fixture.endpointDirectory,
    installKey: fixture.installKeyPath,
    generation: () => IPC_GENERATION,
    bindingEpoch: () => IPC_BINDING_EPOCH,
    hostRun: () => IPC_RUN_ID,
    artifact: IPC_ARTIFACT,
    activation: IPC_ACTIVATION,
    install: IPC_INSTALL,
    allowRestricted,
    ...overrides,
  }
}

/** One raw frame received by {@link RawIpcPeer}. */
export type RawPeerFrame = DecodedFrame

/**
 * Minimal raw client used to exercise framing and handshake rejection with
 * real bytes rather than the public transport API.
 */
export class RawIpcPeer {
  private readonly socket: Socket
  private readonly reader: FrameReader
  private readonly queue: DecodedFrame[] = []
  private readonly waiters: Array<() => void> = []
  private closedFlag = false
  private decodeError: Error | undefined

  private constructor(socket: Socket) {
    this.socket = socket
    this.reader = new FrameReader(2 * 1024 * 1024)
    socket.on('data', (chunk: Buffer) => {
      try {
        for (const frame of this.reader.push(chunk)) this.queue.push(frame)
      } catch (error) {
        this.decodeError = error instanceof Error ? error : new Error(String(error))
      }
      this.notify()
    })
    socket.on('error', () => { /* the close event ends the peer */ })
    socket.on('close', () => {
      this.closedFlag = true
      this.notify()
    })
  }

  /**
   * Connects to a real endpoint.
   *
   * @param endpoint Unix socket path
   * @returns the connected raw peer
   */
  static async connect(endpoint: string): Promise<RawIpcPeer> {
    const socket = connect({ path: endpoint })
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => { resolve() })
      socket.once('error', (error: Error) => { reject(error) })
    })
    // The named-pipe server consumes the version byte before peer attestation.
    if (process.platform === 'win32') socket.write(Buffer.of(2))
    return new RawIpcPeer(socket)
  }

  /** True after the socket closed. */
  get closed(): boolean {
    return this.closedFlag
  }

  private notify(): void {
    const waiters = this.waiters.splice(0)
    for (const wake of waiters) wake()
  }

  private waitForChange(timeoutMs: number): Promise<void> {
    return new Promise<void>(resolve => {
      let settled = false
      const wake = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(wake)
        if (index >= 0) this.waiters.splice(index, 1)
        wake()
      }, timeoutMs)
      this.waiters.push(wake)
    })
  }

  /**
   * Reads the next frame, or returns undefined when the peer closed.
   *
   * @param timeoutMs wait bound in milliseconds
   * @returns the next decoded frame
   */
  async nextFrame(timeoutMs = 3000): Promise<DecodedFrame | undefined> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const frame = this.queue.shift()
      if (frame !== undefined) return frame
      if (this.decodeError !== undefined) throw this.decodeError
      if (this.closedFlag) return undefined
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('raw peer timed out waiting for a frame')
      await this.waitForChange(remaining)
    }
  }

  /**
   * Waits until the server closes the connection.
   *
   * @param timeoutMs wait bound in milliseconds
   */
  async waitForClose(timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!this.closedFlag) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('raw peer timed out waiting for the server to close')
      await this.waitForChange(remaining)
    }
  }

  /**
   * Writes raw bytes without framing.
   *
   * @param bytes bytes to write
   */
  sendBytes(bytes: Buffer): void {
    this.socket.write(bytes)
  }

  /**
   * Frames and writes one payload under the given key and sequence.
   *
   * @param direction direction label
   * @param key term or session key
   * @param seq frame sequence
   * @param payload UTF-8 payload
   */
  sendFrame(direction: Direction, key: Buffer, seq: bigint, payload: Buffer): void {
    this.socket.write(encodeFrame(direction, key, seq, payload))
  }

  /** Destroys the raw socket. */
  close(): void {
    this.socket.destroy()
  }
}

/** Client-side inputs for one raw attach frame. */
export type RawAttachInput = {
  readonly store: string
  readonly profile: Profile
  readonly health: Hash
  readonly hostRun: string
  readonly processInstance: string
  readonly artifact?: Hash
  readonly activation?: U64
  readonly install?: Hash
}

/**
 * Builds one canonical attach object for a raw peer.
 *
 * @param hello server hello frame
 * @param input identity and profile values
 * @param nonceClient client nonce used to build the proof
 * @param proof client transcript proof
 * @returns wire attach object
 */
export function rawAttachObject(hello: HelloFrame, input: RawAttachInput, nonceClient: string, proof: string): Record<string, unknown> {
  return {
    kind: 'attach',
    protocol: IPC_PROTOCOL,
    schema: IPC_SCHEMA,
    store: input.store,
    gen: hello.gen,
    nonce: nonceClient,
    profile: {
      id: input.profile.id,
      store: input.profile.store,
      bindingEpoch: input.profile.bindingEpoch,
      anchor: input.profile.anchor,
      run: input.profile.run,
    },
    health: input.health,
    proof,
    hostRun: input.hostRun,
    processInstance: input.processInstance,
    artifact: input.artifact ?? null,
    activation: input.activation ?? null,
    install: input.install ?? null,
  }
}

/** Outcome of the raw client handshake. */
export type RawClientDecision =
  | { readonly kind: 'accept'; readonly proof: string }
  | { readonly kind: 'reject'; readonly code: string; readonly message: string }

/** Material produced by {@link rawClientHandshake}. */
export type RawClientHandshake = {
  readonly hello: HelloFrame
  readonly termKey: Buffer
  readonly nonceClient: string
  readonly transcript: Buffer
  readonly sessionKeys: SessionKeys | undefined
  readonly decision: RawClientDecision | undefined
}

/** Inputs and optional tamper hooks for {@link rawClientHandshake}. */
export type RawClientHandshakeOptions = {
  readonly installKey: Buffer
  readonly expectedStore: string
  readonly profile?: Profile
  readonly health?: Hash
  readonly hostRun?: string
  readonly artifact?: Hash | null
  readonly activation?: U64 | null
  readonly install?: Hash | null
  readonly nonceClient?: string
  /** Replace the computed transcript proof before it is placed in the attach payload. */
  readonly proofTransform?: (proof: string) => string
  /** Replace the canonical attach payload bytes while the frame MAC stays valid. */
  readonly payloadTransform?: (payload: Buffer, context: {
    readonly hello: HelloFrame
    readonly termKey: Buffer
    readonly nonceClient: string
    readonly transcript: Buffer
    readonly proof: string
  }) => Buffer
}

/**
 * Runs the raw client half of the mrw-authority/2 handshake against a real
 * listener. The in-process raw peer uses the server hello's attested process
 * instance as its own kernel identity, so a valid attach exercises the real
 * attestation comparison.
 *
 * @param peer connected raw peer
 * @param options identity values and optional tamper hooks
 * @returns handshake material and the server decision
 */
export async function rawClientHandshake(peer: RawIpcPeer, options: RawClientHandshakeOptions): Promise<RawClientHandshake> {
  const helloFrame = await peer.nextFrame()
  if (helloFrame === undefined) throw new Error('listener closed before the hello frame')
  if (helloFrame.seq !== 1n) throw new Error('hello frame did not use sequence 1')
  const hello = parseHelloFrame(decodeStrictJson(helloFrame.payload))
  const termKey = deriveTermKey(options.installKey, hello.store, hello.gen)
  if (!verifyFrameMac('server', termKey, helloFrame.seq, helloFrame.payload, helloFrame.mac)) {
    throw new Error('server hello MAC did not verify')
  }
  if (hello.store !== options.expectedStore) throw new Error('server hello store did not match the expected store')
  const nonceClient = options.nonceClient ?? createNonce()
  const profile = options.profile ?? ipcProfile()
  const health = options.health ?? IPC_HEALTH
  const hostRun = options.hostRun ?? IPC_RUN_ID
  const artifact = options.artifact === undefined ? IPC_ARTIFACT : options.artifact
  const activation = options.activation === undefined ? IPC_ACTIVATION : options.activation
  const install = options.install === undefined ? IPC_INSTALL : options.install
  const transcript = transcriptBytes({
    store: hello.store,
    gen: hello.gen,
    nonceClient,
    nonceServer: hello.nonce,
    profile: {
      id: profile.id,
      store: profile.store,
      bindingEpoch: profile.bindingEpoch,
      anchor: profile.anchor,
      run: profile.run,
    },
    health,
    client: {
      hostRun,
      processInstance: hello.processInstance,
      artifact,
      activation,
      install,
    },
    server: {
      hostRun: hello.hostRun,
      processInstance: hello.processInstance,
      artifact: hello.artifact,
      activation: hello.activation,
      install: hello.install,
    },
  })
  const rawProof = handshakeProof(termKey, 'client', transcript)
  const proof = options.proofTransform === undefined ? rawProof : options.proofTransform(rawProof)
  const attach = rawAttachObject(hello, {
    store: hello.store,
    profile,
    health,
    hostRun,
    processInstance: hello.processInstance,
    artifact,
    activation,
    install,
  }, nonceClient, proof)
  let payload = Buffer.from(canonicalJson(attach), 'utf8')
  if (options.payloadTransform !== undefined) {
    payload = options.payloadTransform(payload, { hello, termKey, nonceClient, transcript, proof })
  }
  peer.sendFrame('client', termKey, 1n, payload)
  const decisionFrame = await peer.nextFrame()
  if (decisionFrame === undefined) {
    return { hello, termKey, nonceClient, transcript, sessionKeys: undefined, decision: undefined }
  }
  if (decisionFrame.seq !== 2n) throw new Error('server decision frame did not use sequence 2')
  if (!verifyFrameMac('server', termKey, decisionFrame.seq, decisionFrame.payload, decisionFrame.mac)) {
    throw new Error('server decision MAC did not verify')
  }
  const value = decodeStrictJson(decisionFrame.payload)
  if (typeof value === 'object' && value !== null && !Array.isArray(value) && (value as Record<string, unknown>)['kind'] === 'reject') {
    const rejection = parseRejectFrame(value)
    return { hello, termKey, nonceClient, transcript, sessionKeys: undefined, decision: { kind: 'reject', code: rejection.code, message: rejection.message } }
  }
  const accept = parseAcceptFrame(value)
  if (!verifyHandshakeProof(termKey, 'server', transcript, accept.proof)) {
    return { hello, termKey, nonceClient, transcript, sessionKeys: undefined, decision: { kind: 'reject', code: 'transcript-proof-mismatch', message: 'server transcript proof did not verify' } }
  }
  const sessionKeys = deriveSessionKeys(termKey, nonceClient, hello.nonce)
  return {
    hello,
    termKey,
    nonceClient,
    transcript,
    sessionKeys,
    decision: { kind: 'accept', proof: accept.proof },
  }
}

/** Child-process configuration for an attaching follower. */
export type IpcChildAttachConfig = {
  readonly mode: 'attach'
  readonly endpointDirectory: string
  readonly store: string
  readonly installKeyPath: string
  readonly profile: Profile
  readonly health: Hash
  readonly hostRun: Id
  readonly allowRestricted: boolean
  readonly peerUid?: number
  readonly request?: { readonly kind: string; readonly body: unknown }
  readonly requestId?: string
  readonly budgetMs?: number
}

/** Child-process configuration for a listening authority. */
export type IpcChildListenConfig = {
  readonly mode: 'listen'
  readonly endpointDirectory: string
  readonly store: string
  readonly installKeyPath: string
  readonly hostRun: Id
  readonly generation: U64
  readonly bindingEpoch: U64
  readonly allowRestricted: boolean
  readonly peerUid?: number
  readonly handler: 'echo' | 'hang'
  readonly budgetMs?: number
}

/** Union of child-process modes. */
export type IpcChildConfig = IpcChildAttachConfig | IpcChildListenConfig
  | { readonly mode: 'restricted-windows-pipe'; readonly endpointDirectory: string }

function emit(event: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(event) + '\n')
}

async function runAttach(config: IpcChildAttachConfig): Promise<void> {
  const transport = createNativeTransport({
    store: config.store as StoreId,
    endpointDirectory: config.endpointDirectory,
    installKey: config.installKeyPath,
    generation: () => '0' as U64,
    bindingEpoch: () => '0' as U64,
    hostRun: () => config.hostRun,
    artifact: IPC_ARTIFACT,
    activation: IPC_ACTIVATION,
    install: IPC_INSTALL,
    allowRestricted: config.allowRestricted,
    ...(config.peerUid === undefined ? {} : { peerUid: config.peerUid }),
  })
  const budgetMs = config.budgetMs ?? 4000
  const attached = await transport.attach(config.profile, config.health, ipcBudget(budgetMs))
  if (!attached.ok) {
    emit({ event: 'attach-result', ok: false, code: attached.error.code, message: attached.error.message })
    return
  }
  const channel = attached.value
  const result: Record<string, unknown> = { event: 'attach-result', ok: true, generation: channel.generation }
  if (config.request !== undefined) {
    const reply = await channel.request({
      id: (config.requestId ?? IPC_REQUEST_ID) as Id,
      kind: config.request.kind,
      body: config.request.body,
    }, ipcBudget(budgetMs))
    result['request'] = reply.ok
      ? { ok: true, body: reply.value.body }
      : { ok: false, code: reply.error.code }
  }
  emit(result)
  await channel.dispose()
}

async function runListen(config: IpcChildListenConfig): Promise<void> {
  const transport = createNativeTransport({
    store: config.store as StoreId,
    endpointDirectory: config.endpointDirectory,
    installKey: config.installKeyPath,
    generation: () => config.generation,
    bindingEpoch: () => config.bindingEpoch,
    hostRun: () => config.hostRun,
    artifact: IPC_ARTIFACT,
    activation: IPC_ACTIVATION,
    install: IPC_INSTALL,
    allowRestricted: config.allowRestricted,
    ...(config.peerUid === undefined ? {} : { peerUid: config.peerUid }),
  })
  const listened = await transport.listen(ipcLease(config.store as StoreId), channel => {
    emit({
      event: 'accepted',
      generation: channel.generation,
      peer: channel.peer === undefined
        ? null
        : {
            profileId: channel.peer.profile.id,
            store: channel.peer.profile.store,
            bindingEpoch: channel.peer.profile.bindingEpoch,
            health: channel.peer.health,
            binding: channel.peer.binding,
            processInstance: channel.peer.processInstance,
          },
    })
    channel.serve(async (msg): Promise<Result<Reply>> => {
      emit({ event: 'request', id: msg.id, kind: msg.kind, body: msg.body })
      if (config.handler === 'hang') return new Promise<Result<Reply>>(() => {})
      return success({ request: msg.id, body: { kind: msg.kind, echo: msg.body } })
    })
  }, ipcBudget(config.budgetMs ?? 5000))
  if (!listened.ok) {
    emit({ event: 'listen-result', ok: false, code: listened.error.code, message: listened.error.message })
    process.exitCode = 1
    return
  }
  emit({
    event: 'listening',
    endpoint: nativeTransportEndpoint({ store: config.store as StoreId, endpointDirectory: config.endpointDirectory }),
  })
  const keepAlive = setInterval(() => {}, 1000)
  const stop = (): void => {
    clearInterval(keepAlive)
    void listened.value.dispose().finally(() => { process.exit(0) })
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  await new Promise<void>(() => {})
}

// As in windows-authority.spec.ts, narrow only this child's calling thread.
// Restrict to the existing user SID so the unmodified private pipe DACL can
// admit the connection. A DACL denial would never exercise server attestation.
function withRestrictedPipeToken(connectPeer: () => void): void {
  const win = windowsNative()
  const source = Buffer.alloc(8)
  const result = Buffer.alloc(8)
  const thread = Buffer.alloc(8)
  const user = Buffer.alloc(1024)
  const actual = Buffer.alloc(1024)
  const size = Buffer.alloc(4)
  const ptr = (value: Buffer) => Number(value.readBigUInt64LE())
  const get = win.a('int GetTokenInformation(intptr, int, void *, uint, void *)')
  const restrict = win.a('int CreateRestrictedToken(intptr, uint, uint, void *, uint, void *, uint, void *, void *)')
  const impersonate = win.a('int ImpersonateLoggedOnUser(intptr)')
  const current = win.a('int OpenThreadToken(intptr, uint, int, void *)')
  const restricted = win.a('int IsTokenRestricted(intptr)')
  const equal = win.a('int EqualSid(intptr, intptr)')
  const revert = win.a('int RevertToSelf()')
  function closeTokens(): void {
    let incomplete = false
    for (const out of [thread, result, source]) {
      const handle = ptr(out)
      if (!handle) continue
      try {
        if (!win.close(handle)) incomplete = true
      } catch { incomplete = true }
    }
    if (incomplete) throw new Error('child token cleanup incomplete')
  }
  try {
    if (!win.a('int OpenProcessToken(intptr, uint, void *)')(-1, 10, source)
      || !get(ptr(source), 1, user, user.length, size)) throw new Error('child token unavailable')
    // TOKEN_USER starts with the SID_AND_ATTRIBUTES for our own user.
    if (!restrict(ptr(source), 1, 0, null, 0, null, 1, user, result)
      || !impersonate(ptr(result))) throw new Error('child restriction failed')
    try {
      if (!current(-2, 8, 1, thread) || !restricted(ptr(thread))
        || !get(ptr(thread), 1, actual, actual.length, size)
        || !equal(ptr(user), ptr(actual))) throw new Error('restricted same-user thread required')
      // Capture the restricted identity synchronously at pipe open.
      connectPeer()
    } finally { if (!revert()) process.abort() }
  } finally { closeTokens() }
}

async function runRestrictedWindowsPipe(endpointDirectory: string): Promise<void> {
  const endpoint = nativeTransportEndpoint({ store: IPC_STORE, endpointDirectory })
  const pipe = windowsIpc()
  const fd = pipe.open()
  let peer: ReturnType<typeof pipe.attest> | undefined
  let received = 0
  try {
    withRestrictedPipeToken(() => {
      if (!pipe.connect(fd, endpoint)) throw new Error('private pipe connection failed')
    })
    // The client's pipe uses static security tracking. Pin the server and
    // send the preamble only after restoring the child's process access.
    peer = pipe.attest(fd)
    const socket = pipe.wrap(fd)
    socket.on('data', (bytes: Buffer) => { received += bytes.length })
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject)
      socket.once('close', resolve)
    })
  } finally {
    try { peer?.release() } finally {
      pipe.closeFd(fd)
      pipe.assertCleanup?.()
    }
  }
  emit({ event: 'restricted-pipe-closed', received })
}

async function runChildMain(): Promise<void> {
  try {
    const raw = process.argv[2]
    if (raw === undefined) throw new Error('missing IPC child configuration')
    const config = JSON.parse(raw) as IpcChildConfig
    if (config.mode === 'restricted-windows-pipe') await runRestrictedWindowsPipe(config.endpointDirectory)
    else if (config.mode === 'attach') await runAttach(config)
    else await runListen(config)
  } catch (error) {
    emit({ event: 'child-error', message: error instanceof Error ? error.message : String(error) })
    process.exitCode = 1
  }
}

const invokedPath = process.argv[1]
const isMain = invokedPath !== undefined
  && realpathSync(invokedPath) === realpathSync(fileURLToPath(import.meta.url))
if (isMain) await runChildMain()

/** One spawned child process with parsed JSON event lines. */
export class IpcChildHandle {
  readonly child: ChildProcess
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>
  private readonly events: Array<Record<string, unknown>> = []
  private readonly waiters: Array<() => void> = []
  private stdoutBuffer = ''
  private stdoutText = ''
  private stderrText = ''

  constructor(child: ChildProcess) {
    this.child = child
    this.exited = new Promise(resolve => {
      child.once('close', (code, signal) => { resolve({ code, signal }) })
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      this.stdoutText += chunk.toString('utf8')
      this.stdoutBuffer += chunk.toString('utf8')
      for (;;) {
        const newline = this.stdoutBuffer.indexOf('\n')
        if (newline < 0) break
        const line = this.stdoutBuffer.slice(0, newline).trim()
        this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1)
        if (!line.startsWith('{')) continue
        try {
          const event = JSON.parse(line) as Record<string, unknown>
          this.events.push(event)
          this.notify()
        } catch {
          /* non-JSON diagnostic output stays in stdoutText */
        }
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => { this.stderrText += chunk.toString('utf8') })
  }

  /** Complete captured stdout. */
  get stdout(): string {
    return this.stdoutText
  }

  /** Complete captured stderr. */
  get stderr(): string {
    return this.stderrText
  }

  /** Parsed JSON events received so far. */
  get parsed(): readonly Record<string, unknown>[] {
    return this.events
  }

  private notify(): void {
    const waiters = this.waiters.splice(0)
    for (const wake of waiters) wake()
  }

  /**
   * Waits for one event matching the predicate.
   *
   * @param predicate event matcher
   * @param timeoutMs wait bound
   * @returns the matching event
   */
  async waitForEvent(predicate: (event: Record<string, unknown>) => boolean, timeoutMs = 8000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = this.events.find(predicate)
      if (found !== undefined) return found
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new Error('child event timed out; stdout=' + this.stdoutText + ' stderr=' + this.stderrText)
      }
      await new Promise<void>(resolve => {
        let settled = false
        const wake = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          const index = this.waiters.indexOf(wake)
          if (index >= 0) this.waiters.splice(index, 1)
          wake()
        }, remaining)
        this.waiters.push(wake)
      })
    }
  }

  /**
   * Sends a signal to the child and waits for it to exit.
   *
   * @param signal signal name
   * @returns exit status
   */
  async kill(signal: NodeJS.Signals = 'SIGKILL'): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill(signal)
    return this.exited
  }
}

/**
 * Spawns one real child process running this module.
 *
 * @param config child mode and inputs
 * @param options optional sandbox wrapper
 * @returns the child handle
 */
export function spawnIpcChild(
  config: IpcChildConfig,
  options: { readonly sandboxed?: boolean } = {},
): IpcChildHandle {
  const childPath = fileURLToPath(new URL('./ipc-peer-child.ts', import.meta.url))
  const nodeArgs = [process.execPath, ...NODE_SOURCE_ARGS, childPath, JSON.stringify(config)]
  const command = options.sandboxed === true && process.platform === 'darwin'
    ? '/usr/bin/sandbox-exec'
    : process.execPath
  const args = options.sandboxed === true && process.platform === 'darwin'
    ? ['-p', '(version 1)(allow default)(deny file-write* (subpath "/registry-peer-denial-probe"))', ...nodeArgs]
    : nodeArgs.slice(1)
  const child = spawn(command, args, { cwd: process.cwd(), env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] })
  return new IpcChildHandle(child)
}

/** Result of running one child to completion. */
export type IpcChildResult = {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly events: readonly Record<string, unknown>[]
}

/**
 * Runs one child to completion with a bounded wait.
 *
 * @param config child mode and inputs
 * @param options optional sandbox wrapper and timeout
 * @returns exit status and parsed events
 */
export async function runIpcChild(
  config: IpcChildConfig,
  options: { readonly sandboxed?: boolean; readonly timeoutMs?: number } = {},
): Promise<IpcChildResult> {
  const handle = spawnIpcChild(config, options)
  const timeoutMs = options.timeoutMs ?? 10_000
  const outcome = await Promise.race([
    handle.exited,
    new Promise<'timeout'>(resolve => { setTimeout(() => { resolve('timeout') }, timeoutMs) }),
  ])
  if (outcome === 'timeout') {
    await handle.kill('SIGKILL')
    throw new Error('IPC child timed out; stdout=' + handle.stdout + ' stderr=' + handle.stderr)
  }
  return {
    code: outcome.code,
    signal: outcome.signal,
    stdout: handle.stdout,
    stderr: handle.stderr,
    events: handle.parsed,
  }
}

/**
 * Attempts a real Darwin sandbox-exec child probe.
 *
 * @returns true when sandbox-exec can launch a trivial child
 */
export async function sandboxExecAvailable(): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  return new Promise(resolve => {
    const child = spawn('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { stdio: 'ignore' })
    child.once('error', () => { resolve(false) })
    child.once('close', code => { resolve(code === 0) })
  })
}
