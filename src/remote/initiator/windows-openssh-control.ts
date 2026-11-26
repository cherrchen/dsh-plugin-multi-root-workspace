import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { TLSSocket } from 'node:tls'
import { z } from 'zod'
import { spawnWindowsOpenSsh, windowsOpenSshCommands, windowsOpenSshFixtureOptions, windowsOpenSshHelperArgs, windowsOpenSshRelayArgs } from './windows-openssh.ts'
import { openWindowsSshStream } from './windows-openssh-stream.ts'

type OfficialProtocol = Pick<typeof import('@deepseek-ai/dsh-ssh/protocol'), 'SshRpcPeer' | 'SSH_PROTOCOL_VERSION'>
type OfficialSchemas = Pick<typeof import('@deepseek-ai/dsh-ssh/schemas'), 'helloSchema'>
type Hello = z.infer<OfficialSchemas['helloSchema']>

export interface WindowsOpenSshControlOptions {
  readonly config?: string | undefined
  readonly alias: string
  readonly node: string
  readonly helper: string
  readonly digest: string
  readonly workspace: string
  readonly platform: 'linux' | 'darwin'
  /** Isolate automatic identities for the dedicated developer fixture. */
  readonly fixture?: boolean
}

const leaseMs = 30_000
const helloMs = 15_000
const closeMs = 5_000

export function openWindowsOpenSshControl(options: WindowsOpenSshControlOptions, protocol: OfficialProtocol, schemas: OfficialSchemas, start: typeof spawnWindowsOpenSsh = spawnWindowsOpenSsh, onLoss: () => void = () => {}) {
  const { config, alias, node, helper, digest, workspace, platform, fixture } = options
  if (start === spawnWindowsOpenSsh && process.platform !== 'win32') throw new Error('Windows OpenSSH requires a native Windows host')
  if (protocol.SSH_PROTOCOL_VERSION !== 3) throw new Error('unsupported Windows SSH Helper protocol')
  if (fixture === true && config === undefined) throw new Error('Windows SSH fixture requires an explicit configuration')
  if (!/^[a-f0-9]{64}$/u.test(digest) || !workspace.startsWith('/') || workspace.includes('\0')) throw new Error('Windows SSH Helper requires an explicit identity')
  const commands = windowsOpenSshCommands()
  const args = windowsOpenSshHelperArgs({ alias, node, helper, config })
  if (fixture) args.unshift(...windowsOpenSshFixtureOptions)
  let lossReported = false
  const reportLoss = (): void => {
    if (lossReported) return
    lossReported = true
    try { onLoss() } catch { /* loss invalidation must not mask transport teardown */ }
  }
  const child = start(commands.ssh, args)
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  const relays = new Map<ChildProcessWithoutNullStreams, Promise<void>>()
  child.stderr.resume()
  const life = new AbortController()
  let heartbeat: NodeJS.Timeout | undefined
  let pendingBeat: Promise<void> | undefined
  let stopping = false
  let failure: Error | undefined
  let disposal: Promise<void> | undefined
  const peer = new protocol.SshRpcPeer(child.stdout, child.stdin, 64 * 1024 * 1024, 128)
  const stopHeartbeat = (): void => { if (heartbeat !== undefined) clearInterval(heartbeat) }
  const detach = (): void => { child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); child.kill() }
  const fail = (): void => {
    if (failure !== undefined) return
    failure = new Error('Windows SSH Helper disconnected; remote outcomes and cleanup are unknown')
    if (!stopping) reportLoss()
    life.abort(failure); stopHeartbeat(); peer.close(failure); if (!stopping) detach()
  }
  child.on('error', fail); child.once('close', fail)
  child.stdin.on('error', fail); child.stdout.on('error', fail); child.stdout.once('end', fail); child.stdout.once('close', fail); peer.once('closed', fail)
  const assertOpen = (): void => { if (failure !== undefined) throw failure; if (stopping) throw new Error('Windows SSH Helper is closed') }
  const ready: Promise<Hello> = peer.request('hello', { protocol: protocol.SSH_PROTOCOL_VERSION, workspace, leaseMs }, schemas.helloSchema, AbortSignal.any([life.signal, AbortSignal.timeout(helloMs)]))
    .catch(() => { throw failure ?? new Error('Windows SSH Helper handshake failed') })
    .then(hello => {
      if (failure !== undefined) throw failure
      if (hello.protocol !== protocol.SSH_PROTOCOL_VERSION || hello.kind !== 'node-script' || hello.hash !== digest || hello.executable !== node || hello.workspace !== workspace || hello.platform !== platform || hello.bootstrapHash !== undefined) throw new Error('Windows SSH Helper identity mismatch')
      if (!stopping) {
        heartbeat = setInterval(() => {
          // The injected peer's request signature brands schemas with the zod copy the SSH package resolved; this package's zod minor differs, so `as never` crosses only this call boundary — runtime parse is version-agnostic.
          pendingBeat ??= peer.request('heartbeat', {}, z.null() as never, AbortSignal.any([life.signal, AbortSignal.timeout(leaseMs / 2)])).then(() => {}).catch(() => { if (!stopping) fail() }).finally(() => { pendingBeat = undefined })
        }, leaseMs / 3)
        heartbeat.unref()
      }
      return hello
    })
  void ready.catch(() => { if (!stopping) fail() })
  async function awaitReady(signal: AbortSignal): Promise<Hello> {
    signal.throwIfAborted()
    const aborted = Promise.withResolvers<never>()
    const onAbort = (): void => { aborted.reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([ready, aborted.promise])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
  async function request<T>(method: string, params: unknown, schema: z.ZodType<T>, signal?: AbortSignal, wait = false): Promise<T> {
    assertOpen()
    const signals = [life.signal, ...(signal === undefined ? [] : [signal]), ...(wait ? [] : [AbortSignal.timeout(30_000)])]
    const requestSignal = AbortSignal.any(signals)
    requestSignal.throwIfAborted()
    // Upstream open() obtains ready before returning; this check also bounds pre-ready requests.
    await awaitReady(requestSignal)
    assertOpen(); requestSignal.throwIfAborted()
    return await peer.request(method, params, schema as never, requestSignal)
  }
  async function connectStream(endpoint: { readonly path: string; readonly capability: string }, signal?: AbortSignal): Promise<TLSSocket> {
    assertOpen()
    const { path, capability } = endpoint
    const combined = signal === undefined ? life.signal : AbortSignal.any([life.signal, signal])
    const hello = await awaitReady(combined)
    assertOpen(); combined.throwIfAborted()
    if (!/^[a-f0-9]{64}$/u.test(capability)) throw new Error('Windows SSH Helper returned an invalid stream capability')
    if (relays.size >= 32) throw new Error('too many Windows SSH stream relays')
    const options = windowsOpenSshRelayArgs({ config, alias, node, root: hello.root, path })
    if (fixture) options.unshift(...windowsOpenSshFixtureOptions)
    const relay = start(commands.ssh, options)
    const relayClosed = new Promise<void>(resolve => relay.once('close', () => { relays.delete(relay); resolve() }))
    relays.set(relay, relayClosed)
    return await openWindowsSshStream(relay, capability, combined, () => { if (!combined.aborted && !stopping) fail() })
  }
  async function disposeOnce(): Promise<void> {
    stopping = true; stopHeartbeat()
    try {
      if (failure !== undefined) throw failure
      // If startup was not established, do not extend cleanup beyond the close budget.
      let timer: NodeJS.Timeout | undefined
      try { await Promise.race([ready, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Windows SSH Helper did not become ready during shutdown')), closeMs) })]) }
      finally { clearTimeout(timer) }
      if (failure !== undefined) throw failure
      // A failed close acknowledgement is not a clean remote shutdown.
      try { await peer.request('close', {}, z.null() as never, AbortSignal.timeout(closeMs)) }
      catch { throw failure ?? new Error('Windows SSH Helper did not acknowledge close; remote cleanup is unknown') }
    } finally {
      life.abort(); peer.close(); detach()
      let timer: NodeJS.Timeout | undefined
      try { await Promise.race([Promise.all([closed, ...relays.values()]), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Windows OpenSSH child did not close')), closeMs) })]) }
      finally { clearTimeout(timer) }
    }
  }
  return {
    ready, request, connectStream, assertOpen,
    dispose: (): Promise<void> => {
      // Direct disposal retires this generation immediately. Only a close ACK
      // is confirmed remote cleanup; absence of one is still a loss report.
      if (disposal === undefined) {
        disposal = disposeOnce()
        reportLoss()
      }
      return disposal
    },
  }
}
