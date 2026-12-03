/** W4 scope 1: Windows remote-2 transport authentication across real Host processes. */
import { randomUUID } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { connectNative, nativeHostAvailability, storeIdentity } from '../src/authority/native.ts'
import { receive, send } from '../src/authority/protocol.ts'
import { RemoteClient } from '../src/remote/protocol.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { RemoteHost } from './support/remote-host.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

const availability = process.platform === 'win32' ? await nativeHostAvailability() : undefined
if (availability?.available === false) console.info(`Windows remote native tests unavailable: ${availability.reason}`)
const windowsTest = it.skipIf(process.platform !== 'win32' || availability?.available !== true)
const B = { kind: 'windows-openssh' as const }
const REF = { environmentId: 'build-01', rootId: 'app' }

interface TransportProjection {
  readonly epoch?: string
  readonly digest?: string
}
interface Diagnostics {
  readonly authorityState: { readonly kind: string }
  readonly epoch?: string
}

let fixture: FixtureWorkspace, hosts: RemoteHost[]
beforeEach(() => { fixture = createFixtureWorkspace('windows-remote-multiprocess'); hosts = [] })
afterEach(async () => { await Promise.allSettled(hosts.map(host => host.kill())); fixture.dispose() })

async function selectedPersonalPath(): Promise<string> {
  const personalPath = join(fixture.base, 'private', 'remote-personal.json')
  await saveWindowsInitiatorSelection(personalPath, 0, B)
  return personalPath
}
async function mount(personalPath: string, options?: { backgroundRecovery?: boolean }): Promise<RemoteHost> {
  const host = new RemoteHost(join(fixture.base, 'store'), fixture.workspace, { personalPath, ...options })
  hosts.push(host)
  await host.ready
  return host
}
async function transport(host: RemoteHost): Promise<TransportProjection> {
  return await host.request<TransportProjection>('remote-transport')
}
async function diagnostics(host: RemoteHost): Promise<Diagnostics> {
  return await host.request<Diagnostics>('diagnostics')
}
async function connect(endpoint: string, store: string, digest: string): Promise<RemoteClient> {
  return await RemoteClient.connect(endpoint, store, digest, () => {})
}
async function expectConnectRefused(endpoint: string, store: string, digest: string, code: string): Promise<void> {
  let client: RemoteClient | undefined
  try {
    client = await connect(endpoint, store, digest)
  } catch (error) {
    expect(error).toMatchObject({ code })
    return
  }
  client.close()
  throw new Error(`remote-2 hello unexpectedly succeeded; expected ${code}`)
}
async function until<T>(read: () => Promise<T | undefined>, label: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  while (Date.now() < deadline) {
    try {
      const value = await read()
      if (value !== undefined) return value
    } catch (error) { last = error }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for ${label}${last === undefined ? '' : `: ${String(last)}`}`)
}

async function bounded<T>(promise: Promise<T>, label: string, timeoutMs = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs)
  })
  try { return await Promise.race([promise, timeout]) } finally { clearTimeout(timer!) }
}

function expectDistinctPids(...processes: RemoteHost[]): void {
  const pids = [process.pid, ...processes.map(host => host.child.pid)]
  expect(pids.every(pid => typeof pid === 'number' && pid > 0)).toBe(true)
  expect(new Set(pids).size).toBe(pids.length)
}

windowsTest('owner and follower share an authenticated remote-2 hello and admission opens', async () => {
  const personalPath = await selectedPersonalPath()
  const owner = await mount(personalPath), follower = await mount(personalPath)
  expectDistinctPids(owner, follower)

  const ownerDiagnostics = await diagnostics(owner), followerDiagnostics = await diagnostics(follower)
  expect(ownerDiagnostics.authorityState.kind).toBe('active')
  expect(followerDiagnostics.authorityState.kind).toBe('follower')
  expect(followerDiagnostics.epoch).toBe(ownerDiagnostics.epoch)

  const ownerProjection = await transport(owner), followerProjection = await transport(follower)
  expect(ownerProjection.digest).toMatch(/^[0-9a-f]{64}$/)
  expect(followerProjection.digest).toBe(ownerProjection.digest)
  expect(followerProjection.epoch).toBe(followerDiagnostics.epoch)
  await expect(owner.request('remote-status')).resolves.toMatchObject({ state: 'ready', code: 'windows-initiator-runtime-wired' })
  await expect(follower.request('remote-status')).resolves.toMatchObject({ state: 'ready', code: 'windows-initiator-runtime-wired' })

  const medium = storeIdentity(join(fixture.base, 'store'))
  const endpoint = medium.remoteEndpoint!
  const digest = ownerProjection.digest!
  const wrongDigest = `${digest[0] === '0' ? '1' : '0'}${digest.slice(1)}`
  await expectConnectRefused(endpoint, medium.id, wrongDigest, 'config-digest-mismatch')

  const direct = await connect(endpoint, medium.id, digest)
  try {
    expect(direct.epoch).toBe(ownerDiagnostics.epoch)
    await expect(direct.request('remote-snapshot', [fixture.workspace], digest)).resolves.toMatchObject({ grants: [], manifestDigest: digest })
  } finally {
    direct.close()
  }
  await expect(follower.request('remote-op', ['read', [REF]])).rejects.toMatchObject({ code: 'endpoint-not-registered' })

  await owner.request('add', [fixture.outside])
  expect(await follower.request('list')).toHaveLength(1)
}, 60_000)

windowsTest('protected publication movement retires remote-2 peers and takeover re-hellos a new epoch', async () => {
  const personalPath = await selectedPersonalPath()
  const owner = await mount(personalPath), follower = await mount(personalPath, { backgroundRecovery: false })
  expectDistinctPids(owner, follower)

  const initialChildPids = [owner.child.pid, follower.child.pid]
  const firstDiagnostics = await diagnostics(owner)
  const firstEpoch = firstDiagnostics.epoch!
  const firstDigest = (await transport(owner)).digest!
  const medium = storeIdentity(join(fixture.base, 'store'))
  const endpoint = medium.remoteEndpoint!
  const stale = await connect(endpoint, medium.id, firstDigest)
  try {
    expect(stale.epoch).toBe(firstEpoch)
    expect(stale.isClosed).toBe(false)

    // B -> unset -> B without an intervening Host refresh: even though the final
    // manifest bytes and digest are the same, the protected revision moved. The
    // owner event-loop hold is harness-only: the real hello bytes are posted to
    // the real pipe before the CAS, then authenticated only after it.
    const holdName = randomUUID()
    const entered = join(fixture.base, `hold-${holdName}.entered`)
    const release = join(fixture.base, `hold-${holdName}.release`)
    const hold = owner.request('hold-event-loop', [entered, release])
    const holdOutcome = hold.then(value => value === true ? undefined : new Error('event loop hold did not return true'), error => error)
    let raw: Awaited<ReturnType<typeof connectNative>> | undefined
    try {
      let id: string | undefined, replyPromise: Promise<unknown> | undefined
      try {
        await until(async () => existsSync(entered) ? true : undefined, 'the owner to enter the event-loop hold', 3_000)
        raw = await connectNative(endpoint)
        const inflight = Promise.withResolvers<unknown>()
        replyPromise = inflight.promise
        void replyPromise.catch(() => undefined)
        receive(raw, value => inflight.resolve(value))
        raw.on('close', () => inflight.reject(new Error('the in-flight hello channel closed before a reply')))
        id = randomUUID()
        expect(send(raw, {
          protocol: 'remote-2', domain: 'remote', store: medium.id, id, epoch: null, method: 'hello', args: [firstDigest],
        })).toBe(true)
        await saveWindowsInitiatorSelection(personalPath, 1, null)
        await saveWindowsInitiatorSelection(personalPath, 2, B)
      } finally {
        if (!existsSync(release)) writeFileSync(release, '')
      }
      const reply = await bounded(replyPromise!, 'the in-flight hello reply')
      expect(reply).toMatchObject({ type: 'error', id, code: 'config-digest-mismatch' })
      expect(await bounded(holdOutcome, 'the event-loop hold to settle')).toBeUndefined()
      await expectConnectRefused(endpoint, medium.id, firstDigest, 'config-digest-mismatch')
      expect(stale.isClosed).toBe(false)
    } finally {
      raw?.destroy()
      await bounded(holdOutcome, 'the event-loop hold to settle during cleanup').catch(() => undefined)
    }

    await owner.request('list')
    await follower.request('list')
    const ownerProjection = await transport(owner), followerProjection = await transport(follower)
    expect(ownerProjection.digest).toBe(firstDigest)
    expect(followerProjection.digest).toBe(ownerProjection.digest)
    const followerDiagnostics = await diagnostics(follower)
    expect(followerDiagnostics.epoch).toBe(firstEpoch)
    expect(followerProjection.epoch).toBe(firstEpoch)
    await until(async () => stale.isClosed ? true : undefined, 'the pre-movement remote-2 peer to close')
  } finally {
    stale.close()
  }

  await owner.kill()
  const successorEpoch = await until(async () => {
    // Elect via a local operation; a separate remote refresh must not be needed.
    await follower.request('authority-operation').catch(() => undefined)
    const state = await diagnostics(follower)
    return state.authorityState.kind === 'active' ? state.epoch : undefined
  }, 'the follower to take the v1 lease', 30_000)
  expect(successorEpoch).not.toBe(firstEpoch)

  await until(async () => (await follower.request('remote-status')).state === 'ready' ? true : undefined, 'the successor owner to open admission')
  const successorDigest = (await transport(follower)).digest!
  expect(successorDigest).toBe(firstDigest)
  const direct = await connect(endpoint, medium.id, successorDigest)
  try {
    expect(direct.epoch).toBe(successorEpoch)
    await expect(direct.request('remote-snapshot', [fixture.workspace], successorDigest)).resolves.toMatchObject({ grants: [], manifestDigest: successorDigest })
  } finally {
    direct.close()
  }

  const secondFollower = await mount(personalPath)
  expectDistinctPids(follower, secondFollower)
  expect(initialChildPids).not.toContain(secondFollower.child.pid)
  const adoptedEpoch = await until(async () => {
    const projection = await transport(secondFollower)
    return projection.epoch === successorEpoch ? projection.epoch : undefined
  }, 'the second follower to adopt the successor remote-2 epoch')
  expect(adoptedEpoch).toBe(successorEpoch)
  expect((await transport(secondFollower)).digest).toBe(successorDigest)
}, 90_000)
