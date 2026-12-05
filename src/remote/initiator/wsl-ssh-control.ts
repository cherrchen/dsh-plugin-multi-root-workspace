/**
 * Guest-side private Helper I/O for the WSL Bridge.
 *
 * The WSL Bridge runs inside the selected Linux distribution and owns the SSH
 * connection to the remote Helper. The user-visible Link projection for a
 * managed alias deliberately keeps `ClearAllForwardings yes`,
 * `ControlMaster no` and no multiplexing; the upstream POSIX connection
 * implementation builds every Helper stream through
 * `ssh -S <master> -O forward -L …`, and OpenSSH honours the configured
 * `ClearAllForwardings yes` for that control command — it exits 0 without
 * creating the local socket. That conflation is exactly what this adapter
 * removes: it never asks OpenSSH to forward anything.
 *
 * Instead each Helper stream is carried by one dedicated `ssh` child whose
 * remote command is the fixed Node relay
 * ({@link sshHelperRelayCommand}), authenticated by the Helper's per-stream
 * TLS-PSK handshake ({@link openSshChildStream}). The Helper's main stdio
 * channel runs on a second direct `ssh` child with no ControlMaster at all,
 * so the whole Helper I/O story needs no forwarding permission, no multiplex
 * socket and no temporary listener. The server-side posture therefore stays
 * exactly as narrow as the Link declares.
 *
 * This is the guest twin of {@link openWindowsOpenSshControl}: same
 * hello/heartbeat/close state machine, same loss semantics, fixed errors.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/remote/initiator/wsl-ssh-control
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { TLSSocket } from 'node:tls'
import { z } from 'zod'
import { openSshChildStream } from './ssh-child-stream.ts'
import { sshHelperRelayCommand } from './ssh-helper-relay.ts'

type OfficialProtocol = Pick<typeof import('@deepseek-ai/dsh-ssh/protocol'), 'SshRpcPeer' | 'SSH_PROTOCOL_VERSION'>
type OfficialSchemas = Pick<typeof import('@deepseek-ai/dsh-ssh/schemas'), 'helloSchema'>
type Hello = z.infer<OfficialSchemas['helloSchema']>

/** What the guest Bridge knows about one verified Helper opening. */
export interface WslSshControlOptions {
  /** Absolute guest OpenSSH executable; PATH lookup is never used. */
  readonly ssh: string
  /** Managed alias from the manifest; its generated config pins target/key/known_hosts. */
  readonly alias: string
  /** Absolute remote Node executable from the verified Helper launch. */
  readonly node: string
  /** Absolute remote Helper entry. */
  readonly helper: string
  /** Lowercase SHA-256 of the Helper entry that `hello` must report. */
  readonly digest: string
  /** Absolute remote workspace the Helper must report. */
  readonly workspace: string
  readonly platform: 'linux' | 'darwin'
}

/** Spawn one `ssh` child; injectable so the adapter is testable off a Linux guest. */
export type SpawnGuestSsh = (file: string, args: string[]) => ChildProcessWithoutNullStreams

/** Production spawn: stdio pipes only, no shell, no window. */
export const spawnGuestSsh: SpawnGuestSsh = (file, args) => spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] })

const leaseMs = 30_000
const helloMs = 15_000
const closeMs = 5_000
const MAX_RELAYS = 32

/**
 * The one fixed OpenSSH argv every guest Helper child uses: non-interactive,
 * strict host key, no forwarding, no multiplexing, no local command. Target,
 * account, key and known_hosts come from the managed alias's generated config.
 * @param alias - managed alias validated by the Link projection.
 * @returns the fixed option prefix ending with the alias.
 */
export function wslSshSessionArgs(alias: string): string[] {
  if (!/^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,127}$/u.test(alias)) throw new Error('Invalid SSH alias')
  return [
    '-T',
    '-o', 'BatchMode=yes', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'KnownHostsCommand=none', '-o', 'VerifyHostKeyDNS=no',
    '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'UpdateHostKeys=no',
    '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none', '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no', alias,
  ]
}

/** The `ssh` service shape the upstream provider packages consume. */
export interface WslSshControl {
  readonly ready: Promise<Hello>
  request<T>(method: string, params: unknown, result: z.ZodType<T>, signal?: AbortSignal, wait?: boolean): Promise<T>
  connectStream(endpoint: { readonly path: string; readonly capability: string }, signal?: AbortSignal): Promise<TLSSocket>
  assertOpen(): void
  dispose(): Promise<void>
}

/**
 * Open one private Helper generation.
 * @param options - verified Helper coordinates.
 * @param protocol - official `@deepseek-ai/dsh-ssh/protocol` resolved from the deployment tree.
 * @param schemas - official `@deepseek-ai/dsh-ssh/schemas` from the same package copy.
 * @param start - child spawn (injected in tests).
 * @param onLoss - invalidates the owning generation on an unexpected loss.
 * @returns the control handle mounted as `ssh` in the isolated Context.
 */
export function openWslSshControl(
  options: WslSshControlOptions,
  protocol: OfficialProtocol,
  schemas: OfficialSchemas,
  start: SpawnGuestSsh = spawnGuestSsh,
  onLoss: () => void = () => {},
): WslSshControl {
  const { ssh, alias, node, helper, digest, workspace, platform } = options
  if (start === spawnGuestSsh && process.platform !== 'linux') throw new Error('the WSL Bridge Helper transport requires a Linux guest')
  if (protocol.SSH_PROTOCOL_VERSION !== 3) throw new Error('unsupported WSL Bridge Helper protocol')
  if (!/^[a-f0-9]{64}$/u.test(digest) || !workspace.startsWith('/') || workspace.includes('\0')) throw new Error('the WSL Bridge Helper requires an explicit identity')
  if (!node.startsWith('/') || !helper.startsWith('/')) throw new Error('the WSL Bridge Helper requires absolute remote paths')
  const session = wslSshSessionArgs(alias)
  const command = [node, '--disable-sigusr1', helper].map(part => `'${part.replaceAll("'", "'" + String.fromCharCode(92) + "''")}'`).join(' ')
  let lossReported = false
  const reportLoss = (): void => {
    if (lossReported) return
    lossReported = true
    try { onLoss() } catch { /* loss invalidation must not mask transport teardown */ }
  }
  const child = start(ssh, [...session, command])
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
    failure = new Error('WSL Bridge Helper disconnected; remote outcomes and cleanup are unknown')
    if (!stopping) reportLoss()
    life.abort(failure); stopHeartbeat(); peer.close(failure); if (!stopping) detach()
  }
  child.on('error', fail); child.once('close', fail)
  child.stdin.on('error', fail); child.stdout.on('error', fail); child.stdout.once('end', fail); child.stdout.once('close', fail); peer.once('closed', fail)
  const assertOpen = (): void => { if (failure !== undefined) throw failure; if (stopping) throw new Error('WSL Bridge Helper is closed') }
  const ready: Promise<Hello> = peer.request('hello', { protocol: protocol.SSH_PROTOCOL_VERSION, workspace, leaseMs }, schemas.helloSchema, AbortSignal.any([life.signal, AbortSignal.timeout(helloMs)]))
    .catch(() => { throw failure ?? new Error('WSL Bridge Helper handshake failed') })
    .then(hello => {
      if (failure !== undefined) throw failure
      if (hello.protocol !== protocol.SSH_PROTOCOL_VERSION || hello.kind !== 'node-script' || hello.hash !== digest || hello.executable !== node || hello.workspace !== workspace || hello.platform !== platform || hello.bootstrapHash !== undefined) throw new Error('WSL Bridge Helper identity mismatch')
      if (!stopping) {
        heartbeat = setInterval(() => {
          // The SSH package's zod copy differs from this bundle's; runtime
          // parsing is version-agnostic, so only the compile-time brand crosses.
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
    if (!/^[a-f0-9]{64}$/u.test(capability)) throw new Error('WSL Bridge Helper returned an invalid stream capability')
    if (relays.size >= MAX_RELAYS) throw new Error('too many WSL Bridge Helper stream relays')
    // The relay command is fixed code plus one verified path: no shell, no
    // model-provided argv, no persistent forwarding channel.
    const relay = start(ssh, [...session, sshHelperRelayCommand({ node, root: hello.root, path })])
    const relayClosed = new Promise<void>(resolve => relay.once('close', () => { relays.delete(relay); resolve() }))
    relays.set(relay, relayClosed)
    return await openSshChildStream(relay, capability, combined, () => { if (!combined.aborted && !stopping) fail() })
  }
  async function disposeOnce(): Promise<void> {
    stopping = true; stopHeartbeat()
    try {
      if (failure !== undefined) throw failure
      // If startup was not established, do not extend cleanup beyond the close budget.
      let timer: NodeJS.Timeout | undefined
      try { await Promise.race([ready, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('WSL Bridge Helper did not become ready during shutdown')), closeMs) })]) }
      finally { clearTimeout(timer) }
      if (failure !== undefined) throw failure
      // A failed close acknowledgement is not a clean remote shutdown.
      try { await peer.request('close', {}, z.null() as never, AbortSignal.timeout(closeMs)) }
      catch { throw failure ?? new Error('WSL Bridge Helper did not acknowledge close; remote cleanup is unknown') }
    } finally {
      life.abort(); peer.close(); detach()
      let timer: NodeJS.Timeout | undefined
      try { await Promise.race([Promise.all([closed, ...relays.values()]), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('WSL Bridge Helper child did not close')), closeMs) })]) }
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
