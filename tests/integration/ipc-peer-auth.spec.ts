/**
 * Real-process kernel peer attestation and handshake rejection tests for the
 * mrw-authority/2 IPC transport.
 *
 * The positive path uses a separate child process over the real Unix socket.
 * In the DSH agent session the harness process itself is Seatbelt-restricted,
 * so the strict positive test runs only on an unrestricted host; this session
 * proves strict rejection of a restricted child and runs the functional child
 * path with explicit allowRestricted. Every denial is produced by the real
 * kernel attestation or transcript proof, never simulated.
 */

import { chmodSync, linkSync, lstatSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as windows from '../../packages/adapters/src/ipc/windows.ts'
import type { Hash, StoreId, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import {
  fail,
  ok,
  type Channel,
  type ChannelPeer,
  type IncomingRequestHandler,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createNativeTransport,
  nativeTransportAvailability,
  nativeTransportEndpoint,
  type AttachPeer,
  type NativeTransportConfig,
} from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import {
  IPC_ANCHOR,
  IPC_BINDING_EPOCH,
  IPC_GENERATION,
  IPC_HEALTH,
  IPC_PROFILE_ID,
  IPC_RUN_ID,
  IPC_STORE,
  RawIpcPeer,
  createIpcFixture,
  ipcBudget,
  ipcConfig,
  ipcLease,
  ipcProfile,
  rawClientHandshake,
  runIpcChild,
  sandboxExecAvailable,
  type IpcChildAttachConfig,
  type IpcChildResult,
  type IpcFixture,
} from '../support/ipc-peer-child.ts'

const availability = await nativeTransportAvailability()
const hostRestricted = availability.hostRestricted
const allowRestricted = hostRestricted
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup()
    } catch {
      /* teardown failures must not mask the behaviour under test */
    }
  }
})

function makeFixture(prefix?: string): IpcFixture {
  const fixture = createIpcFixture(prefix)
  cleanups.push(() => { fixture.cleanup() })
  return fixture
}

const echoHandler: IncomingRequestHandler = async msg => ok({
  request: msg.id,
  body: { kind: msg.kind, echo: msg.body },
})

async function startListener(
  fixture: IpcFixture,
  handler: IncomingRequestHandler = echoHandler,
  options: { readonly overrides?: Partial<NativeTransportConfig>; readonly allowRestricted?: boolean } = {},
) {
  const accepted: Channel[] = []
  const observations: Array<{ peer: Readonly<ChannelPeer>; pid: number; closed: Channel['closed'] }> = []
  const transport = createNativeTransport(ipcConfig(fixture, options.allowRestricted ?? allowRestricted, options.overrides),
    (peer, pid, closed) => { observations.push({ peer, pid, closed }) })
  const result = await transport.listen(ipcLease(), channel => {
    accepted.push(channel)
    channel.serve(handler)
  }, ipcBudget())
  if (!result.ok) throw new Error('listen failed: ' + result.error.code + ': ' + result.error.message)
  const dispose = () => result.value.dispose()
  cleanups.push(dispose)
  const endpoint = nativeTransportEndpoint({ store: fixture.store, endpointDirectory: fixture.endpointDirectory })
  return { accepted, observations, endpoint, dispose }
}

function childAttachConfig(fixture: IpcFixture, overrides: Partial<IpcChildAttachConfig> = {}): IpcChildAttachConfig {
  return {
    mode: 'attach',
    endpointDirectory: fixture.endpointDirectory,
    store: fixture.store,
    installKeyPath: fixture.installKeyPath,
    profile: ipcProfile(),
    health: IPC_HEALTH,
    hostRun: IPC_RUN_ID,
    allowRestricted,
    ...overrides,
  }
}

function attachResult(result: IpcChildResult): Record<string, unknown> {
  const event = result.events.find(item => item['event'] === 'attach-result')
  if (event === undefined) {
    throw new Error('child produced no attach-result; stdout=' + result.stdout + ' stderr=' + result.stderr)
  }
  return event
}

describe.skipIf(!availability.available)('mrw-authority/2 kernel peer authentication', () => {
  it('accepts a separate child process over the real socket and serves its request', async () => {
    const fixture = makeFixture()
    const handlerKinds: string[] = []
    const verified: AttachPeer[] = []
    const listener = await startListener(fixture, async msg => {
      handlerKinds.push(msg.kind)
      return ok({ request: msg.id, body: { kind: msg.kind, echo: msg.body } })
    }, {
      overrides: {
        verifyAttach: peer => {
          verified.push(peer)
          return ok(true)
        },
      },
    })
    const child = await runIpcChild(childAttachConfig(fixture, {
      request: { kind: 'echo', body: { text: 'from-child', count: '2' } },
    }))
    expect(child.code, child.stderr).toBe(0)
    const result = attachResult(child)
    expect(result['ok']).toBe(true)
    expect(result['generation']).toBe(IPC_GENERATION)
    expect(result['request']).toEqual({ ok: true, body: { kind: 'echo', echo: { text: 'from-child', count: '2' } } })
    expect(handlerKinds).toEqual(['echo'])
    expect(verified).toHaveLength(1)
    expect(listener.accepted).toHaveLength(1)
    const peer: ChannelPeer | undefined = listener.accepted[0]?.peer
    expect(peer?.profile.id).toBe(IPC_PROFILE_ID)
    expect(peer?.profile.store).toBe(IPC_STORE)
    expect(peer?.profile.bindingEpoch).toBe(IPC_BINDING_EPOCH)
    expect(peer?.health).toBe(IPC_HEALTH)
    expect(peer?.binding).toMatch(/^[0-9a-f]{64}$/u)
    expect(peer?.processInstance).toMatch(/^[0-9a-f]{64}$/u)
    expect(peer?.binding).toBe(verified[0]?.binding)
    expect(peer?.processInstance).toBe(verified[0]?.processInstance)
    expect(listener.accepted[0]?.generation).toBe(IPC_GENERATION)
    expect(listener.observations).toHaveLength(1)
    const observation = listener.observations[0]!
    expect(observation.peer).toBe(peer)
    expect(observation.pid).toBeGreaterThan(0)
    expect(observation.pid).not.toBe(process.pid)
    expect(observation.closed).toBe(listener.accepted[0]!.closed)
    await observation.closed
  })

  it.runIf(!hostRestricted)('accepts a same-uid unrestricted child under the strict default peer policy', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture, echoHandler, { allowRestricted: false })
    const child = await runIpcChild(childAttachConfig(fixture, {
      allowRestricted: false,
      request: { kind: 'echo', body: 'strict' },
    }))
    const result = attachResult(child)
    expect(result['ok']).toBe(true)
    expect(result['request']).toEqual({ ok: true, body: { kind: 'echo', echo: 'strict' } })
    expect(listener.accepted).toHaveLength(1)
    expect(listener.observations).toHaveLength(1)
    expect(listener.observations[0]!.peer).toBe(listener.accepted[0]!.peer)
  })

  it.runIf(process.platform === 'win32')('rejects a Windows child with a restricted same-user pipe token before the first v2 frame', async () => {
    const fixture = makeFixture()
    const handled: string[] = []
    const verified: AttachPeer[] = []
    // Observe the actual listener. A client-side refusal or a broken connection
    // alone cannot establish that the server rejected the effective pipe token.
    const factory = vi.spyOn(windows, 'windowsIpc')
    cleanups.push(() => { factory.mockRestore() })
    const listener = await startListener(fixture, async msg => {
      handled.push(msg.kind)
      return ok({ request: msg.id, body: msg.body })
    }, {
      allowRestricted: false,
      overrides: { verifyAttach: peer => { verified.push(peer); return ok(true) } },
    })
    const created = factory.mock.results[0]
    if (created?.type !== 'return') throw new Error('Windows listener backend unavailable')
    const attest = vi.spyOn(created.value, 'attest')
    const wrap = vi.spyOn(created.value, 'wrap')
    cleanups.push(() => { wrap.mockRestore(); attest.mockRestore() })

    const denied = await runIpcChild({ mode: 'restricted-windows-pipe', endpointDirectory: fixture.endpointDirectory })
    expect(denied.events).toEqual([{ event: 'restricted-pipe-closed', received: 0 }])
    expect(denied.code).toBe(0)
    expect(attest).toHaveBeenCalledTimes(1)
    const rejected = attest.mock.results[0]
    expect(rejected?.type).toBe('throw')
    expect(rejected?.value).toMatchObject({ message: 'restricted token' })
    expect(wrap).not.toHaveBeenCalled()
    expect(verified).toHaveLength(0)
    expect(listener.accepted).toHaveLength(0)
    expect(listener.observations).toHaveLength(0)
    expect(handled).toHaveLength(0)

    const ordinary = await runIpcChild(childAttachConfig(fixture, {
      allowRestricted: false,
      request: { kind: 'echo', body: 'strict' },
    }))
    expect(ordinary.code).toBe(0)
    expect(attachResult(ordinary)).toMatchObject({ ok: true, request: { ok: true, body: 'strict' } })
    expect(attest.mock.results.map(call => call.type)).toEqual(['throw', 'return'])
    expect(wrap).toHaveBeenCalledTimes(1)
    expect(verified).toHaveLength(1)
    expect(listener.accepted).toHaveLength(1)
    expect(listener.observations).toHaveLength(1)
    expect(handled).toEqual(['echo'])
    await listener.observations[0]!.closed
    // afterEach is best-effort. Require successful native cleanup on this path.
    await listener.dispose()
    fixture.cleanup()
    expect(lstatSync(fixture.base, { throwIfNoEntry: false })).toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')('rejects a restricted child at kernel attestation before any frame', async context => {
    let sandboxed = false
    if (!hostRestricted) {
      if (!(await sandboxExecAvailable())) {
        context.skip('sandbox-exec cannot launch a restricted peer on this host')
        return
      }
      sandboxed = true
    }
    const fixture = makeFixture()
    let handlerCalls = 0
    const listener = await startListener(fixture, async msg => {
      handlerCalls += 1
      return ok({ request: msg.id, body: { kind: msg.kind, echo: msg.body } })
    }, { allowRestricted: false })
    const child = await runIpcChild(childAttachConfig(fixture, { allowRestricted: true }), { sandboxed })
    const result = attachResult(child)
    expect(result['ok']).toBe(false)
    expect(result['code']).toBe('peer-rejected')
    expect(listener.accepted).toHaveLength(0)
    expect(handlerCalls).toBe(0)
    expect(listener.observations).toHaveLength(0)
  })

  it.skipIf(process.platform === 'win32')('rejects a same-uid child when the listener expects another uid', async () => {
    const ownUid = process.getuid?.()
    expect(ownUid, 'kernel peer attestation requires a POSIX uid').toBeDefined()
    if (ownUid === undefined) return
    const fixture = makeFixture()
    const listener = await startListener(fixture, echoHandler, { overrides: { peerUid: ownUid + 1 } })
    const child = await runIpcChild(childAttachConfig(fixture, { allowRestricted: true }))
    const result = attachResult(child)
    expect(result['ok']).toBe(false)
    expect(result['code']).toBe('peer-rejected')
    expect(listener.accepted).toHaveLength(0)
  })

  it('rejects a stale profile binding epoch with profile-mismatch', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture)
    const child = await runIpcChild(childAttachConfig(fixture, {
      profile: ipcProfile({ bindingEpoch: '9' as U64 }),
    }))
    const result = attachResult(child)
    expect(result['ok']).toBe(false)
    expect(result['code']).toBe('profile-mismatch')
    expect(listener.accepted).toHaveLength(0)
  })

  it('rejects a copied profile through verifyAttach and records the attested peer', async () => {
    const fixture = makeFixture()
    const seen: AttachPeer[] = []
    const listener = await startListener(fixture, echoHandler, {
      overrides: {
        verifyAttach: peer => {
          seen.push(peer)
          return peer.profile.anchor === IPC_ANCHOR
            ? ok(true)
            : fail('profile-mismatch', 'copied profile is not bound to this store')
        },
      },
    })
    const child = await runIpcChild(childAttachConfig(fixture, {
      profile: ipcProfile({ anchor: 'e'.repeat(64) as Hash }),
    }))
    const result = attachResult(child)
    expect(result['ok']).toBe(false)
    expect(result['code']).toBe('profile-mismatch')
    expect(listener.accepted).toHaveLength(0)
    expect(seen).toHaveLength(1)
    expect(listener.observations).toHaveLength(0)
    expect(seen[0]?.profile.id).toBe(IPC_PROFILE_ID)
    expect(seen[0]?.profile.anchor).toBe('e'.repeat(64))
    expect(seen[0]?.health).toBe(IPC_HEALTH)
    expect(seen[0]?.binding).toMatch(/^[0-9a-f]{64}$/u)
    expect(seen[0]?.processInstance).toMatch(/^[0-9a-f]{64}$/u)
  })

  it('rejects a raw attach that claims another store or binding epoch', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture)
    const wrongStorePeer = await RawIpcPeer.connect(listener.endpoint)
    cleanups.push(() => { wrongStorePeer.close() })
    const wrongStore = await rawClientHandshake(wrongStorePeer, {
      installKey: fixture.installKey,
      expectedStore: fixture.store,
      profile: ipcProfile({ store: 'other-store' as StoreId }),
    })
    expect(wrongStore.decision).toMatchObject({ kind: 'reject', code: 'profile-mismatch' })
    expect(wrongStore.sessionKeys).toBeUndefined()
    await wrongStorePeer.waitForClose()
    const wrongEpochPeer = await RawIpcPeer.connect(listener.endpoint)
    cleanups.push(() => { wrongEpochPeer.close() })
    const wrongEpoch = await rawClientHandshake(wrongEpochPeer, {
      installKey: fixture.installKey,
      expectedStore: fixture.store,
      profile: ipcProfile({ bindingEpoch: '5' as U64 }),
    })
    expect(wrongEpoch.decision).toMatchObject({ kind: 'reject', code: 'profile-mismatch' })
    await wrongEpochPeer.waitForClose()
    expect(listener.accepted).toHaveLength(0)
  })

  it('rejects a tampered handshake transcript proof with peer-rejected', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture)
    const peer = await RawIpcPeer.connect(listener.endpoint)
    cleanups.push(() => { peer.close() })
    const handshake = await rawClientHandshake(peer, {
      installKey: fixture.installKey,
      expectedStore: fixture.store,
      proofTransform: proof => (proof.endsWith('0') ? proof.slice(0, -1) + '1' : proof.slice(0, -1) + '0'),
    })
    expect(handshake.decision).toMatchObject({ kind: 'reject', code: 'peer-rejected' })
    expect(handshake.sessionKeys).toBeUndefined()
    await peer.waitForClose()
    expect(listener.accepted).toHaveLength(0)
  })

  it('rejects a profile for another store before connecting', async () => {
    const fixture = makeFixture()
    const transport = createNativeTransport(ipcConfig(fixture, allowRestricted))
    const result = await transport.attach(ipcProfile({ store: 'other-store' as StoreId }), IPC_HEALTH, ipcBudget())
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('store-mismatch')
  })

  it('accepts only protocol 2 in the transport configuration', () => {
    const fixture = makeFixture()
    expect(() => createNativeTransport(ipcConfig(fixture, allowRestricted, { protocol: 1 }))).toThrow(/protocol/u)
    expect(() => createNativeTransport(ipcConfig(fixture, allowRestricted, { protocol: 2 }))).not.toThrow()
  })

  it.skipIf(process.platform === 'win32')('fails closed with install-key-unavailable for missing, loose, linked or empty install keys', async () => {
    const fixture = makeFixture()
    const listenWith = async (overrides: Partial<NativeTransportConfig> = {}) => createNativeTransport(ipcConfig(fixture, allowRestricted, overrides))
      .listen(ipcLease(), () => {}, ipcBudget())
    rmSync(fixture.installKeyPath)
    expect(await listenWith()).toMatchObject({ ok: false, error: { code: 'install-key-unavailable' } })
    const attachMissing = await createNativeTransport(ipcConfig(fixture, allowRestricted)).attach(ipcProfile(), IPC_HEALTH, ipcBudget())
    expect(attachMissing).toMatchObject({ ok: false, error: { code: 'install-key-unavailable' } })
    writeFileSync(fixture.installKeyPath, fixture.installKey, { mode: 0o644 })
    chmodSync(fixture.installKeyPath, 0o644)
    expect(await listenWith()).toMatchObject({ ok: false, error: { code: 'install-key-unavailable' } })
    const realKey = join(fixture.base, 'real.key')
    writeFileSync(realKey, fixture.installKey, { mode: 0o600 })
    chmodSync(realKey, 0o600)
    rmSync(fixture.installKeyPath)
    symlinkSync(realKey, fixture.installKeyPath)
    expect(await listenWith()).toMatchObject({ ok: false, error: { code: 'install-key-unavailable' } })
    rmSync(fixture.installKeyPath)
    writeFileSync(fixture.installKeyPath, fixture.installKey, { mode: 0o600 })
    chmodSync(fixture.installKeyPath, 0o600)
    linkSync(fixture.installKeyPath, join(fixture.base, 'second.key'))
    expect(await listenWith()).toMatchObject({ ok: false, error: { code: 'install-key-unavailable' } })
    expect(await listenWith({ installKey: new Uint8Array(0) })).toMatchObject({ ok: false, error: { code: 'install-key-unavailable' } })
  })

  it('reports host restriction and fails closed on foreign platforms', async () => {
    expect(availability.available).toBe(true)
    expect(typeof hostRestricted).toBe('boolean')
    const fixture = makeFixture()
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      if (platform === process.platform) continue
      const foreign = createNativeTransport(ipcConfig(fixture, allowRestricted, { platform }))
      expect(await foreign.listen(ipcLease(), () => {}, ipcBudget())).toMatchObject({ ok: false, error: { code: 'native-unavailable' } })
      expect(await foreign.attach(ipcProfile(), IPC_HEALTH, ipcBudget())).toMatchObject({ ok: false, error: { code: 'native-unavailable' } })
      const report = await nativeTransportAvailability({ platform })
      expect(report.available).toBe(false)
      expect(report.hostRestricted).toBe(false)
      expect(report.reason).toContain('platform ' + platform + ' does not match the running ' + process.platform + ' host')
    }
  })
})

it('rejects malformed transport policy and identity inputs before opening an endpoint', () => {
  const fixture = makeFixture()
  const config = ipcConfig(fixture, allowRestricted)
  for (const patch of [
    { store: '' }, { store: '\ud800' }, { endpointDirectory: 'relative' }, { generation: null },
    { bindingEpoch: 0 }, { hostRun: 'run' }, { verifyAttach: true }, { allowRestricted: 'true' },
    { peerUid: -1 }, { peerUid: 2 ** 32 }, { platform: 'unsupported' }, { installKey: '' },
    { installKey: null }, { artifact: 'invalid' }, { activation: '01' }, { install: 'bad' },
    { maxPeers: 0 }, { maxPending: 0.5 }, { maxFrameBytes: Number.POSITIVE_INFINITY },
  ]) {
    expect(() => createNativeTransport({ ...config, ...patch } as NativeTransportConfig)).toThrow()
  }
  expect(() => nativeTransportEndpoint({ ...config, endpointDirectory: 'relative' })).toThrow()
  expect(() => nativeTransportEndpoint({ ...config, store: '' as StoreId })).toThrow()
})
