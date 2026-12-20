/** Host end of the installed protocol-1 Bridge. Each channel binds exactly one manifest. */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import type { Budget, Hash } from '@dsh-plugin-multi-root-workspace/application/ports'
import { SftpFailure } from './ssh-sftp.ts'
import { loadHostSshPackage, type HostSshPackage, type HostSshPackageOptions } from './host-ssh-package.ts'
import { parseKnownHostsCandidates, validateHostTarget } from './ssh-known-hosts.ts'
import type { TrustedSshHelperEndpoint } from './ssh-helper.ts'

type Row = Record<string, unknown>
export function check(value: unknown): asserts value {
  if (!value) throw new Error('invalid Bridge response')
}
export function row(value: unknown, keys?: string): Row {
  check(value !== null && typeof value === 'object' && !Array.isArray(value))
  if (keys !== undefined) check(Object.keys(value).sort().join(' ') === keys.split(' ').sort().join(' '))
  return value as Row
}
export function token(value: unknown): string {
  check(typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(value))
  return value
}
export function timed(budget?: Budget, max = 30_000): AbortSignal {
  const ms = budget ? Math.min(max, Math.floor(budget.deadlineMonoMs - performance.now())) : max
  if (ms <= 0 || budget?.signal.aborted) throw new SftpFailure(budget?.signal.aborted ? 'cancelled' : 'timeout', 'Bridge request expired')
  const timeout = AbortSignal.timeout(ms)
  return budget ? AbortSignal.any([budget.signal, timeout]) : timeout
}

export type GuestEndpoint = TrustedSshHelperEndpoint & {
  user: string
  alias: string
  primary: string
  namespace: string
  actions: readonly string[]
  transfer?: Readonly<{ maxBytes: number; timeoutMs: number; destinationIsolation?: 'chroot-sftp' }>
}
export type GuestChannel = {
  live(): boolean
  call(method: string, params: Row, signal: AbortSignal, keys?: string): Promise<Row>
  close(): void
}
export type GuestIdentity = { distribution: string; user: string }

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  const record = row(value)
  return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + canonical(record[key])).join(',') + '}'
}
const digest = (value: unknown): Hash => createHash('sha256').update(canonical(value)).digest('hex') as Hash

export async function bindGuest(channel: GuestChannel, identity: GuestIdentity, budget: Budget, endpoint?: GuestEndpoint) {
  const initiator = { kind: 'wsl', ...identity }
  const e = endpoint
  if (e) {
    check(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(e.alias) && validateHostTarget(e.host, e.port).ok)
    check(!e.helper || (e.helper.protocol === 3 && e.helper.integrity === 2 && e.helper.treeSha256 && e.nodePath && e.helperPath))
  }
  const environment = e && {
    environmentId: e.environmentId, account: e.user, platform: e.platform, namespace: e.namespace,
    hostKey: e.hostKey, credentialIsolation: 'unattested',
    personalIdentity: { hostname: e.host, port: e.port, initiator, credentialDigest: digest([e.connectionId, e.alias]) },
    connection: { host: e.alias, ...(e.helper ? { nodePath: e.nodePath, helperPath: e.helperPath } : {}) },
    transport: e.helper ? 'helper' : 'sftp', helper: e.helper ?? null,
    ...(e.transfer ? { transfer: e.transfer } : {}),
  }
  const manifest = {
    schemaVersion: 1, configVersion: e?.configVersion ?? 'management', personalInitiator: initiator,
    environments: environment ? [environment] : [],
    bindings: e ? [{ primary: e.primary, environmentId: e.environmentId, rootId: e.rootId, path: e.path, actions: e.actions }] : [],
  }
  const nonce = randomUUID()
  const hash = digest(manifest)
  const ack = await channel.call('bridge.manifest', {
    protocol: 1, release: '0.2.3-alpha.2', nonce, digest: hash, manifest: canonical(manifest),
  }, timed(budget), 'protocol release nonce digest')
  check(ack.protocol === 1 && ack.release === '0.2.3-alpha.2' && ack.nonce === nonce && ack.digest === hash)
  if (e) {
    const result = await channel.call('personal.identity', { alias: e.alias }, timed(budget), 'endpoint fingerprint')
    const remote = row(result.endpoint, 'hostname port user')
    check(remote.hostname === e.host && remote.port === e.port && remote.user === e.user && result.fingerprint === e.hostKey)
  }
  return environment ? digest(environment) : hash
}

export async function scanGuest(channel: GuestChannel, host: string, port: number, budget: Budget): Promise<string> {
  check(validateHostTarget(host, port).ok)
  const cap = await channel.call('personal.scan-capability', {}, timed(budget), 'version')
  check(cap.version === 1)
  const { keys } = await channel.call('personal.scan', { hostname: host, port }, timed(budget), 'keys')
  check(Array.isArray(keys) && keys.length >= 1 && keys.length <= 16)
  return keys.map(value => {
    const key = row(value, 'type fingerprint line')
    check(typeof key.line === 'string' && !/[\r\n]/u.test(key.line))
    const parsed = parseKnownHostsCandidates(key.line, host, port)
    check(parsed.ok && parsed.value.length === 1 && parsed.value[0]?.type === key.type && parsed.value[0]?.fingerprint === key.fingerprint)
    return key.line
  }).join('\n')
}

export async function launchGuest(file: string, args: string[], options: HostSshPackageOptions, budget: Budget): Promise<GuestChannel> {
  const loaded = await loadHostSshPackage(options)
  check(loaded.ok)
  timed(budget)
  const child = spawn(file, args, { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] })
  let live = true
  let peer: InstanceType<typeof loaded.value.protocol.SshRpcPeer> | undefined
  const close = () => {
    if (!live) return
    live = false
    peer?.close()
    child.stdin.end()
    const timer = setTimeout(() => { if (child.exitCode === null) child.kill() }, 2000)
    timer.unref()
    child.once('close', () => clearTimeout(timer))
  }
  child.once('error', close)
  child.once('exit', close)
  child.stdin.on('error', close)
  try {
    peer = new loaded.value.protocol.SshRpcPeer(child.stdout, child.stdin, 2 * 1024 * 1024, 32)
    peer.once('closed', close)
  } catch (error) { close(); throw error }
  return guestChannel(peer, () => live, close)
}

export function guestChannel(peer: InstanceType<HostSshPackage['protocol']['SshRpcPeer']>, live: () => boolean, close: () => void): GuestChannel {
  return {
    live,
    close,
    async call(method, params, signal, keys) {
      check(live())
      signal.throwIfAborted()
      try {
        const value = await peer.request(method, params, { parse: value => row(value, keys) }, signal)
        check(live())
        return row(value, keys)
      } catch (error) {
        const code = (error as { code?: unknown })?.code
        if (code === 'sftp-status:2') throw new SftpFailure('not-found', 'guest file not found')
        if (code === 'sftp-status:3') throw new SftpFailure('permission-denied', 'guest access denied')
        if (signal.aborted) throw new SftpFailure('cancelled', 'guest request cancelled')
        throw new SftpFailure('connection-lost', 'guest operation failed')
      }
    },
  }
}
