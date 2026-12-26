/**
 * Real Unix-socket and Windows named-pipe protocol tests for the mrw-authority/2 IPC transport.
 *
 * These tests exercise the actual framing, strict canonical JSON codec,
 * directional MAC and sequence checks, v1/v2 endpoint separation, request/reply
 * correlation, bounded resources, serve-once dispatch, budget handling, pending
 * rejection on a real child disconnect and endpoint lifecycle cleanup. Malformed
 * and tampered frames are written as real bytes over the real socket.
 */

import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, symlinkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Hash, Id, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import {
  fail,
  ok,
  type Channel,
  type IncomingRequestHandler,
  type Owned,
  type Reply,
  type Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createNativeTransport,
  nativeTransportAvailability,
  nativeTransportEndpoint,
  type NativeTransportConfig,
} from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import {
  canonicalJson,
  decodeStrictJson,
  parseReplyFrame,
  verifyFrameMac,
} from '../../packages/adapters/src/ipc/protocol.ts'
import {
  IPC_BINDING_EPOCH,
  IPC_GENERATION,
  IPC_HEALTH,
  IPC_RUN_ID,
  IPC_STORE,
  RawIpcPeer,
  createIpcFixture,
  ipcBudget,
  ipcConfig,
  ipcLease,
  ipcProfile,
  rawClientHandshake,
  spawnIpcChild,
  type IpcChildListenConfig,
  type IpcFixture,
  type RawClientHandshake,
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

type SessionKeys = NonNullable<RawClientHandshake['sessionKeys']>

function makeFixture(prefix?: string): IpcFixture {
  const fixture = createIpcFixture(prefix)
  cleanups.push(() => { fixture.cleanup() })
  return fixture
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

const echoHandler: IncomingRequestHandler = async msg => ok({
  request: msg.id,
  body: { kind: msg.kind, echo: msg.body },
})

type ListenerHandle = {
  readonly accepted: Channel[]
  readonly endpoint: string
  readonly owned: Owned
}

async function startListener(
  fixture: IpcFixture,
  handler: IncomingRequestHandler = echoHandler,
  options: {
    readonly overrides?: Partial<NativeTransportConfig>
    readonly allowRestricted?: boolean
    readonly onAccept?: (channel: Channel) => void
  } = {},
): Promise<ListenerHandle> {
  const accepted: Channel[] = []
  const transport = createNativeTransport(ipcConfig(fixture, options.allowRestricted ?? allowRestricted, options.overrides))
  const result = await transport.listen(ipcLease(), channel => {
    accepted.push(channel)
    if (options.onAccept !== undefined) options.onAccept(channel)
    else channel.serve(handler)
  }, ipcBudget())
  if (!result.ok) throw new Error('listen failed: ' + result.error.code + ': ' + result.error.message)
  cleanups.push(() => result.value.dispose())
  return {
    accepted,
    endpoint: nativeTransportEndpoint({ store: fixture.store, endpointDirectory: fixture.endpointDirectory }),
    owned: result.value,
  }
}

async function attachClient(fixture: IpcFixture, overrides: Partial<NativeTransportConfig> = {}): Promise<Channel> {
  const transport = createNativeTransport(ipcConfig(fixture, allowRestricted, overrides))
  const attached = await transport.attach(ipcProfile(), IPC_HEALTH, ipcBudget())
  if (!attached.ok) throw new Error('attach failed: ' + attached.error.code + ': ' + attached.error.message)
  cleanups.push(() => attached.value.dispose())
  return attached.value
}

async function connectRaw(listener: ListenerHandle): Promise<RawIpcPeer> {
  const peer = await RawIpcPeer.connect(listener.endpoint)
  cleanups.push(() => { peer.close() })
  return peer
}

function requireSession(handshake: RawClientHandshake): SessionKeys {
  if (handshake.sessionKeys === undefined) {
    throw new Error('raw handshake was not accepted: ' + JSON.stringify(handshake.decision))
  }
  return handshake.sessionKeys
}

function requestFrame(id: Id, kind: string, body: unknown): Buffer {
  return Buffer.from(canonicalJson({ request: id, kind, body }), 'utf8')
}

async function readServerReply(peer: RawIpcPeer, session: SessionKeys, expectedSeq: bigint): Promise<Reply> {
  const frame = await peer.nextFrame()
  if (frame === undefined) throw new Error('server closed before the reply frame')
  expect(frame.seq).toBe(expectedSeq)
  expect(verifyFrameMac('server', session.serverToClient, frame.seq, frame.payload, frame.mac)).toBe(true)
  return parseReplyFrame(decodeStrictJson(frame.payload))
}

function lastAccepted(listener: ListenerHandle): Channel {
  const channel = listener.accepted.at(-1)
  if (channel === undefined) throw new Error('the listener did not accept a channel')
  return channel
}

describe.skipIf(!availability.available)('mrw-authority/2 strict framing and channel lifecycle', () => {
  it('checks caller budgets and lease identity before opening the listener', async () => {
    const fixture = makeFixture()
    const config = ipcConfig(fixture, allowRestricted)
    expect(() => createNativeTransport(null as never)).toThrow(TypeError)
    expect(() => createNativeTransport({ ...config, peerUid: -1 })).toThrow(RangeError)
    const transport = createNativeTransport(config)
    const listen = (lease = ipcLease(), budget = ipcBudget()) => transport.listen(lease, () => {}, budget)
    expect(await listen(ipcLease(), ipcBudget(-1))).toMatchObject({ error: { code: 'timeout' } })
    expect(await listen(ipcLease(), ipcBudget(100, AbortSignal.abort()))).toMatchObject({ error: { code: 'cancelled' } })
    expect(await listen(ipcLease('foreign' as typeof fixture.store))).toMatchObject({ error: { code: 'store-mismatch' } })
    expect(await listen({ ...ipcLease(), assertHeld() { throw new Error('released') } })).toMatchObject({
      error: { code: 'lease-lost' },
    })
    expect(await transport.attach(ipcProfile(), IPC_HEALTH, ipcBudget(-1))).toMatchObject({ error: { code: 'timeout' } })
  })

  it('recovers after an unreadable generation and a throwing connection handler', async () => {
    const fixture = makeFixture()
    let ready = false
    const listener = await startListener(fixture, echoHandler, {
      overrides: { generation: () => {
        if (!ready) throw new Error('offline')
        return IPC_GENERATION
      } },
      onAccept: () => { throw new Error('refuse channel') },
    })
    const transport = createNativeTransport(ipcConfig(fixture, allowRestricted))
    expect((await transport.attach(ipcProfile(), IPC_HEALTH, ipcBudget())).ok).toBe(false)
    expect(listener.accepted).toHaveLength(0)
    ready = true
    const client = await transport.attach(ipcProfile(), IPC_HEALTH, ipcBudget())
    if (client.ok) {
      cleanups.push(() => client.value.dispose())
      await client.value.closed
    }
    await lastAccepted(listener).closed
    expect(listener.accepted).toHaveLength(1)
  })

  it('preserves a request id across budget and role denials', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture)
    const client = await attachClient(fixture)
    const message = { id: randomUUID() as Id, kind: 'echo', body: 'alive' }
    expect(await lastAccepted(listener).request(message, ipcBudget())).toMatchObject({ error: { code: 'invalid-request' } })
    expect(await client.request(message, ipcBudget(-1))).toMatchObject({ error: { code: 'timeout' } })
    expect(await client.request(message, ipcBudget(500, AbortSignal.abort()))).toMatchObject({ error: { code: 'cancelled' } })
    expect(await client.request(message, ipcBudget())).toMatchObject({ ok: true, value: { request: message.id } })
  })

  it('rejects stale or unavailable binding epochs and failed verification without delivering a channel', async () => {
    const fixture = makeFixture()
    let mode = 'epoch'
    const listener = await startListener(fixture, echoHandler, { overrides: {
      bindingEpoch: () => {
        if (mode === 'epoch') throw new Error('unavailable')
        if (mode === 'malformed') return '01' as U64
        return ipcProfile().bindingEpoch
      },
      verifyAttach: () => {
        if (mode === 'throw') throw new Error('verification failed')
        return mode === 'reject' ? fail('profile-mismatch', 'not bound') : ok(true)
      },
    } })
    const transport = createNativeTransport(ipcConfig(fixture, allowRestricted))
    for (const [phase, code] of [
      ['epoch', 'authority-unavailable'], ['malformed', 'authority-unavailable'], ['stale', 'profile-mismatch'],
      ['throw', 'peer-rejected'], ['reject', 'profile-mismatch'],
    ] as const) {
      mode = phase
      const profile = phase === 'stale' ? ipcProfile({ bindingEpoch: '99' as U64 }) : ipcProfile()
      expect(await transport.attach(profile, IPC_HEALTH, ipcBudget())).toMatchObject({ error: { code } })
      expect(listener.accepted).toHaveLength(0)
    }
    mode = 'live'
    await attachClient(fixture)
    expect(listener.accepted).toHaveLength(1)
  })

  it.skipIf(process.platform === 'win32')('completes the mrw-authority/2 handshake, correlates request and reply, and cleans the endpoint', async () => {
    const fixture = makeFixture()
    const calls: string[] = []
    const listener = await startListener(fixture, async msg => {
      calls.push(msg.kind)
      return ok({ request: msg.id, body: { kind: msg.kind, echo: msg.body } })
    })
    const client = await attachClient(fixture)
    expect(client.generation).toBe(IPC_GENERATION)
    expect(client.peer).toBeUndefined()
    expect(listener.accepted).toHaveLength(1)
    const serverChannel = lastAccepted(listener)
    expect(serverChannel.generation).toBe(IPC_GENERATION)
    expect(serverChannel.peer?.profile.id).toBe(ipcProfile().id)
    expect(serverChannel.peer?.profile.store).toBe(IPC_STORE)
    expect(serverChannel.peer?.profile.bindingEpoch).toBe(IPC_BINDING_EPOCH)
    expect(serverChannel.peer?.health).toBe(IPC_HEALTH)
    expect(serverChannel.peer?.binding).toMatch(/^[0-9a-f]{64}$/u)
    expect(serverChannel.peer?.processInstance).toMatch(/^[0-9a-f]{64}$/u)

    const firstId = randomUUID() as Id
    const first = await client.request({ id: firstId, kind: 'ping', body: { nested: { value: 'one' } } }, ipcBudget())
    expect(first).toMatchObject({ ok: true, value: { request: firstId, body: { kind: 'ping', echo: { nested: { value: 'one' } } } } })
    const secondId = randomUUID() as Id
    const second = await client.request({ id: secondId, kind: 'echo', body: [1, 2, 3] }, ipcBudget())
    expect(second).toMatchObject({ ok: true, value: { request: secondId, body: { kind: 'echo', echo: [1, 2, 3] } } })
    expect(calls).toEqual(['ping', 'echo'])

    await client.dispose()
    expect(await client.closed).toBe('drained')
    expect(await serverChannel.closed).toBe('lost')
    expect(existsSync(listener.endpoint)).toBe(true)
    await listener.owned.dispose()
    await listener.owned.dispose()
    expect(existsSync(listener.endpoint)).toBe(false)
    expect(readdirSync(fixture.endpointDirectory).filter(name => name.startsWith('a2-'))).toEqual([])
  })

  it('closes a pending handshake on listener disposal before accepting a peer', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture)
    const peer = await connectRaw(listener)
    await peer.nextFrame()
    await listener.owned.dispose()
    await peer.waitForClose()
    expect(listener.accepted).toHaveLength(0)
  })

  it('refuses a different store or generation in an otherwise well-formed attach', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture)
    for (const [patch, code] of [[{ store: 'foreign-store' }, 'profile-mismatch'], [{ gen: '999' }, 'peer-rejected']] as const) {
      const peer = await connectRaw(listener)
      const result = await rawClientHandshake(peer, {
        installKey: fixture.installKey,
        expectedStore: fixture.store,
        payloadTransform: payload => Buffer.from(JSON.stringify({ ...JSON.parse(payload.toString()), ...patch })),
      })
      expect(result.decision).toMatchObject({ kind: 'reject', code })
      await peer.waitForClose()
    }
    expect(listener.accepted).toHaveLength(0)
  })

  it('rejects a legacy v1 NDJSON frame on the v2 endpoint without dispatch', async () => {
    const fixture = makeFixture()
    let calls = 0
    const listener = await startListener(fixture, async msg => {
      calls += 1
      return ok({ request: msg.id, body: {} })
    })
    const peer = await connectRaw(listener)
    peer.sendBytes(Buffer.from(JSON.stringify({
      protocol: 1,
      store: fixture.store,
      epoch: null,
      id: randomUUID(),
      method: 'snapshot',
      args: [],
    }) + '\n', 'utf8'))
    await peer.waitForClose()
    expect(listener.accepted).toHaveLength(0)
    expect(calls).toBe(0)
  })

  it('rejects duplicate keys, unknown fields, non-canonical integers and invalid UTF-8 in attach frames', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture)
    const transforms: Array<{ readonly label: string; readonly transform: (payload: Buffer) => Buffer }> = [
      {
        label: 'duplicate key',
        transform: payload => Buffer.from(payload.toString('utf8').slice(0, -1) + ',"store":"duplicate-store"}', 'utf8'),
      },
      {
        label: 'unknown field',
        transform: payload => Buffer.from(payload.toString('utf8').slice(0, -1) + ',"unexpected":true}', 'utf8'),
      },
      {
        label: 'non-canonical integer',
        transform: payload => Buffer.from(payload.toString('utf8').replace('"protocol":2', '"protocol":2.0'), 'utf8'),
      },
      {
        label: 'invalid UTF-8',
        transform: payload => {
          const text = payload.toString('utf8')
          const marker = '"hostRun":"'
          const index = text.indexOf(marker) + marker.length
          return Buffer.concat([Buffer.from(text.slice(0, index), 'utf8'), Buffer.from([0xff]), Buffer.from(text.slice(index), 'utf8')])
        },
      },
    ]
    for (const item of transforms) {
      const peer = await connectRaw(listener)
      const handshake = await rawClientHandshake(peer, {
        installKey: fixture.installKey,
        expectedStore: fixture.store,
        payloadTransform: item.transform,
      })
      expect(handshake.decision, item.label).toMatchObject({ kind: 'reject', code: 'peer-rejected' })
      expect(handshake.sessionKeys, item.label).toBeUndefined()
      await peer.waitForClose()
    }
    expect(listener.accepted).toHaveLength(0)
  })

  it('rejects non-canonical integers, unknown fields and invalid UTF-8 in authenticated request frames', async () => {
    const fixture = makeFixture()
    let calls = 0
    const listener = await startListener(fixture, async msg => {
      calls += 1
      return ok({ request: msg.id, body: {} })
    })
    const id = randomUUID() as Id
    const malformed: Array<{ readonly label: string; readonly payload: Buffer }> = [
      {
        label: 'non-canonical integer',
        payload: Buffer.from('{"request":"' + id + '","kind":"echo","body":{"n":1.0}}', 'utf8'),
      },
      {
        label: 'unknown field',
        payload: Buffer.from(canonicalJson({ request: id, kind: 'echo', body: {}, unexpected: true }), 'utf8'),
      },
      {
        label: 'invalid UTF-8',
        payload: Buffer.concat([
          Buffer.from('{"request":"' + id + '","kind":"echo","body":"', 'utf8'),
          Buffer.from([0xff]),
          Buffer.from('"}', 'utf8'),
        ]),
      },
    ]
    for (const item of malformed) {
      const peer = await connectRaw(listener)
      const handshake = await rawClientHandshake(peer, { installKey: fixture.installKey, expectedStore: fixture.store })
      const session = requireSession(handshake)
      peer.sendFrame('client', session.clientToServer, 2n, item.payload)
      const serverChannel = lastAccepted(listener)
      expect(await serverChannel.closed, item.label).toBe('invalid')
      await peer.waitForClose()
    }
    expect(calls).toBe(0)
  })

  it('rejects a tampered frame MAC and closes the channel as invalid', async () => {
    const fixture = makeFixture()
    let calls = 0
    const listener = await startListener(fixture, async msg => {
      calls += 1
      return ok({ request: msg.id, body: {} })
    })
    const peer = await connectRaw(listener)
    const handshake = await rawClientHandshake(peer, { installKey: fixture.installKey, expectedStore: fixture.store })
    requireSession(handshake)
    peer.sendFrame('client', Buffer.alloc(32, 7), 2n, requestFrame(randomUUID() as Id, 'echo', { tampered: true }))
    const serverChannel = lastAccepted(listener)
    expect(await serverChannel.closed).toBe('invalid')
    await peer.waitForClose()
    expect(calls).toBe(0)
  })

  it('rejects a frame sequence gap and a duplicate sequence number', async () => {
    const fixture = makeFixture()
    let calls = 0
    const listener = await startListener(fixture, async msg => {
      calls += 1
      return ok({ request: msg.id, body: { kind: msg.kind, echo: msg.body } })
    })
    const gapPeer = await connectRaw(listener)
    const gapHandshake = await rawClientHandshake(gapPeer, { installKey: fixture.installKey, expectedStore: fixture.store })
    const gapSession = requireSession(gapHandshake)
    gapPeer.sendFrame('client', gapSession.clientToServer, 3n, requestFrame(randomUUID() as Id, 'echo', { gap: true }))
    const gapChannel = lastAccepted(listener)
    expect(await gapChannel.closed).toBe('invalid')
    await gapPeer.waitForClose()
    expect(calls).toBe(0)

    const duplicatePeer = await connectRaw(listener)
    const duplicateHandshake = await rawClientHandshake(duplicatePeer, { installKey: fixture.installKey, expectedStore: fixture.store })
    const duplicateSession = requireSession(duplicateHandshake)
    const firstId = randomUUID() as Id
    duplicatePeer.sendFrame('client', duplicateSession.clientToServer, 2n, requestFrame(firstId, 'echo', { first: true }))
    const reply = await readServerReply(duplicatePeer, duplicateSession, 3n)
    expect(reply.request).toBe(firstId)
    expect(calls).toBe(1)
    duplicatePeer.sendFrame('client', duplicateSession.clientToServer, 2n, requestFrame(randomUUID() as Id, 'echo', { duplicateSeq: true }))
    const duplicateChannel = lastAccepted(listener)
    expect(await duplicateChannel.closed).toBe('invalid')
    await duplicatePeer.waitForClose()
    expect(calls).toBe(1)
  })

  it('rejects a duplicate request id from the peer and stops after one dispatch', async () => {
    const fixture = makeFixture()
    let calls = 0
    const listener = await startListener(fixture, async msg => {
      calls += 1
      return ok({ request: msg.id, body: { kind: msg.kind, echo: msg.body } })
    })
    const peer = await connectRaw(listener)
    const handshake = await rawClientHandshake(peer, { installKey: fixture.installKey, expectedStore: fixture.store })
    const session = requireSession(handshake)
    const reused = randomUUID() as Id
    peer.sendFrame('client', session.clientToServer, 2n, requestFrame(reused, 'echo', { attempt: 1 }))
    const reply = await readServerReply(peer, session, 3n)
    expect(reply.request).toBe(reused)
    peer.sendFrame('client', session.clientToServer, 3n, requestFrame(reused, 'echo', { attempt: 2 }))
    const serverChannel = lastAccepted(listener)
    expect(await serverChannel.closed).toBe('invalid')
    await peer.waitForClose()
    expect(calls).toBe(1)
  })

  it('rejects frames whose length exceeds the limit before allocation and truncated frames', async () => {
    const fixture = makeFixture()
    let calls = 0
    const listener = await startListener(fixture, async msg => {
      calls += 1
      return ok({ request: msg.id, body: {} })
    })
    const oversizedPeer = await connectRaw(listener)
    const oversizedHandshake = await rawClientHandshake(oversizedPeer, { installKey: fixture.installKey, expectedStore: fixture.store })
    requireSession(oversizedHandshake)
    const header = Buffer.alloc(12)
    header.writeUInt32BE(2 * 1024 * 1024, 0)
    header.writeBigUInt64BE(2n, 4)
    oversizedPeer.sendBytes(header)
    const oversizedChannel = lastAccepted(listener)
    expect(await oversizedChannel.closed).toBe('invalid')
    await oversizedPeer.waitForClose()

    const truncatedPeer = await connectRaw(listener)
    const truncatedHandshake = await rawClientHandshake(truncatedPeer, { installKey: fixture.installKey, expectedStore: fixture.store })
    requireSession(truncatedHandshake)
    const partialHeader = Buffer.alloc(12)
    partialHeader.writeUInt32BE(200, 0)
    partialHeader.writeBigUInt64BE(4n, 4)
    truncatedPeer.sendBytes(Buffer.concat([partialHeader, Buffer.alloc(10, 0x41)]))
    await delay(30)
    truncatedPeer.close()
    const truncatedChannel = lastAccepted(listener)
    expect(await truncatedChannel.closed).toBe('invalid')
    expect(calls).toBe(0)
  })

  it('rejects pending requests when the peer disconnects', async () => {
    const fixture = makeFixture()
    const childConfig: IpcChildListenConfig = {
      mode: 'listen',
      endpointDirectory: fixture.endpointDirectory,
      store: fixture.store,
      installKeyPath: fixture.installKeyPath,
      hostRun: IPC_RUN_ID,
      generation: IPC_GENERATION,
      bindingEpoch: IPC_BINDING_EPOCH,
      allowRestricted,
      handler: 'hang',
    }
    const child = spawnIpcChild(childConfig)
    cleanups.push(() => child.kill('SIGKILL'))
    await child.waitForEvent(event => event['event'] === 'listening')
    const client = await attachClient(fixture)
    await child.waitForEvent(event => event['event'] === 'accepted')
    const pending = client.request({ id: randomUUID() as Id, kind: 'hang', body: null }, ipcBudget(15_000))
    await child.waitForEvent(event => event['event'] === 'request')
    await child.kill('SIGKILL')
    const result = await pending
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('authority-disconnected')
    expect(await client.closed).toBe('lost')
    await client.dispose()
  })

  it('times out and cancels individual requests while keeping the channel open', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture, async msg => {
      if (msg.kind === 'delay') {
        await delay(220)
        return ok({ request: msg.id, body: { delayed: true, echo: msg.body } })
      }
      return ok({ request: msg.id, body: { kind: msg.kind, echo: msg.body } })
    })
    const client = await attachClient(fixture)
    let closedState: string | undefined
    void client.closed.then(value => { closedState = value })

    const timedOut = await client.request({ id: randomUUID() as Id, kind: 'delay', body: { which: 'timeout' } }, ipcBudget(70))
    expect(timedOut).toMatchObject({ ok: false, error: { code: 'timeout' } })
    const afterTimeout = await client.request({ id: randomUUID() as Id, kind: 'echo', body: 'still-open' }, ipcBudget())
    expect(afterTimeout).toMatchObject({ ok: true, value: { body: { kind: 'echo', echo: 'still-open' } } })
    await delay(280)
    const afterLateReply = await client.request({ id: randomUUID() as Id, kind: 'echo', body: 'after-late' }, ipcBudget())
    expect(afterLateReply).toMatchObject({ ok: true, value: { body: { kind: 'echo', echo: 'after-late' } } })

    const controller = new AbortController()
    const aborted = client.request({ id: randomUUID() as Id, kind: 'delay', body: { which: 'cancel' } }, ipcBudget(5000, controller.signal))
    await delay(30)
    controller.abort()
    expect(await aborted).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    const afterAbort = await client.request({ id: randomUUID() as Id, kind: 'echo', body: 'after-abort' }, ipcBudget())
    expect(afterAbort).toMatchObject({ ok: true, value: { body: { kind: 'echo', echo: 'after-abort' } } })
    await delay(40)
    expect(closedState).toBeUndefined()
    await client.dispose()
    expect(await client.closed).toBe('drained')
    expect(listener.accepted).toHaveLength(1)
  })

  it('rejects a second serve and serves each request once', async () => {
    const fixture = makeFixture()
    let serverChannel: Channel | undefined
    let firstCalls = 0
    let secondCalls = 0
    const first: IncomingRequestHandler = async msg => {
      firstCalls += 1
      return ok({ request: msg.id, body: { first: true, kind: msg.kind } })
    }
    const second: IncomingRequestHandler = async msg => {
      secondCalls += 1
      return ok({ request: msg.id, body: { second: true, kind: msg.kind } })
    }
    await startListener(fixture, echoHandler, {
      onAccept: channel => {
        serverChannel = channel
        channel.serve(first)
      },
    })
    const client = await attachClient(fixture)
    expect(serverChannel).toBeDefined()
    if (serverChannel === undefined) throw new Error('the listener did not accept a channel')
    expect(() => serverChannel?.serve(second)).toThrow(/already installed/u)
    expect(() => client.serve(second)).toThrow(/accepted authority channels/u)
    const reply = await client.request({ id: randomUUID() as Id, kind: 'once', body: null }, ipcBudget())
    expect(reply).toMatchObject({ ok: true, value: { body: { first: true, kind: 'once' } } })
    expect(firstCalls).toBe(1)
    expect(secondCalls).toBe(0)
  })

  it('bounds pending requests per channel', async () => {
    const fixture = makeFixture()
    const hang: IncomingRequestHandler = () => new Promise<Result<Reply>>(() => {})
    await startListener(fixture, hang)
    const client = await attachClient(fixture)
    const controllers = Array.from({ length: 32 }, () => new AbortController())
    const pending = controllers.map((controller, index) => client.request({
      id: randomUUID() as Id,
      kind: 'hang',
      body: { index },
    }, ipcBudget(10_000, controller.signal)))
    const overflow = await client.request({ id: randomUUID() as Id, kind: 'hang', body: null }, ipcBudget(1000))
    expect(overflow).toMatchObject({ ok: false, error: { code: 'authority-busy' } })
    for (const controller of controllers) controller.abort()
    const settled = await Promise.all(pending)
    expect(settled.every(result => !result.ok && result.error.code === 'cancelled')).toBe(true)
    await client.dispose()
    expect(await client.closed).toBe('drained')
  })

  it('bounds in-flight bytes, outbound frame size and duplicate local request ids', async () => {
    const fixture = makeFixture()
    const hang: IncomingRequestHandler = () => new Promise<Result<Reply>>(() => {})
    await startListener(fixture, hang)
    const client = await attachClient(fixture)
    const largeA = new AbortController()
    const body = 'x'.repeat(600_000)
    const firstLarge = client.request({ id: randomUUID() as Id, kind: 'hang', body }, ipcBudget(10_000, largeA.signal))
    const overflowBytes = await client.request({ id: randomUUID() as Id, kind: 'hang', body }, ipcBudget(1000))
    expect(overflowBytes).toMatchObject({ ok: false, error: { code: 'authority-busy' } })
    largeA.abort()
    expect(await firstLarge).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    const tooLarge = await client.request({ id: randomUUID() as Id, kind: 'hang', body: 'y'.repeat(1_200_000) }, ipcBudget(1000))
    expect(tooLarge).toMatchObject({ ok: false, error: { code: 'frame-too-large' } })
    const duplicateId = randomUUID() as Id
    const duplicateController = new AbortController()
    const firstWithId = client.request({ id: duplicateId, kind: 'hang', body: null }, ipcBudget(10_000, duplicateController.signal))
    const duplicate = await client.request({ id: duplicateId, kind: 'hang', body: null }, ipcBudget(1000))
    expect(duplicate).toMatchObject({ ok: false, error: { code: 'duplicate-request' } })
    duplicateController.abort()
    expect(await firstWithId).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    await client.dispose()
    expect(await client.closed).toBe('drained')
  })

  it.skipIf(process.platform === 'win32')('reports endpoint inspection failure on every disposal and still closes peers', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture)
    const client = await attachClient(fixture)
    const path = fixture.endpointDirectory
    const saved = path + '-held'
    renameSync(path, saved)
    try {
      symlinkSync(path, path)
      const closing = listener.owned.dispose()
      expect(listener.owned.dispose()).toBe(closing)
      await expect(closing).rejects.toThrow('Authority listener cleanup incomplete')
      expect(await client.closed).toBe('lost')
    } finally {
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(path)
      renameSync(saved, path)
    }
    expect(lstatSync(listener.endpoint).isSocket()).toBe(true)
    await expect(listener.owned.dispose()).rejects.toThrow('Authority listener cleanup incomplete')
  })

  it.skipIf(process.platform === 'win32')('removes its endpoint on dispose and unlinks only the inode it bound', async () => {
    const fixture = makeFixture()
    const first = await startListener(fixture)
    const endpoint = first.endpoint
    expect(existsSync(endpoint)).toBe(true)
    const socketInfo = lstatSync(endpoint)
    expect(socketInfo.isSocket()).toBe(true)
    expect(socketInfo.mode & 0o777).toBe(0o600)
    expect(socketInfo.uid).toBe(process.getuid?.())
    unlinkSync(endpoint)
    const second = await startListener(fixture)
    expect(existsSync(endpoint)).toBe(true)
    await first.owned.dispose()
    expect(existsSync(endpoint)).toBe(true)
    const client = await attachClient(fixture)
    const reply = await client.request({ id: randomUUID() as Id, kind: 'echo', body: 'second-listener' }, ipcBudget())
    expect(reply).toMatchObject({ ok: true, value: { body: { echo: 'second-listener' } } })
    await second.owned.dispose()
    await second.owned.dispose()
    expect(await client.closed).toBe('lost')
    await client.dispose()
    expect(existsSync(endpoint)).toBe(false)
    expect(readdirSync(fixture.endpointDirectory).filter(name => name.startsWith('a2-'))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('replaces a stale endpoint left by a crashed listener', async () => {
    const fixture = makeFixture()
    const childConfig: IpcChildListenConfig = {
      mode: 'listen',
      endpointDirectory: fixture.endpointDirectory,
      store: fixture.store,
      installKeyPath: fixture.installKeyPath,
      hostRun: IPC_RUN_ID,
      generation: IPC_GENERATION,
      bindingEpoch: IPC_BINDING_EPOCH,
      allowRestricted,
      handler: 'echo',
    }
    const child = spawnIpcChild(childConfig)
    cleanups.push(() => child.kill('SIGKILL'))
    await child.waitForEvent(event => event['event'] === 'listening')
    const endpoint = nativeTransportEndpoint({ store: fixture.store, endpointDirectory: fixture.endpointDirectory })
    expect(existsSync(endpoint)).toBe(true)
    await child.kill('SIGKILL')
    expect(existsSync(endpoint)).toBe(true)
    const listener = await startListener(fixture)
    const client = await attachClient(fixture)
    const reply = await client.request({ id: randomUUID() as Id, kind: 'echo', body: { afterStale: true } }, ipcBudget())
    expect(reply).toMatchObject({ ok: true, value: { body: { kind: 'echo', echo: { afterStale: true } } } })
    await client.dispose()
    await listener.owned.dispose()
    expect(existsSync(endpoint)).toBe(false)
  })

  it('authenticates with an in-memory install key configured identically on both sides', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture, echoHandler, { overrides: { installKey: fixture.installKey } })
    const client = await attachClient(fixture, { installKey: fixture.installKey })
    const id = randomUUID() as Id
    const reply = await client.request({ id, kind: 'echo', body: { inMemory: true } }, ipcBudget())
    expect(reply).toMatchObject({ ok: true, value: { request: id, body: { kind: 'echo', echo: { inMemory: true } } } })
    expect(listener.accepted).toHaveLength(1)
  })

  it('reads generation at accept time and binds run and artifact identity into the transcript', async () => {
    const fixture = makeFixture()
    let currentGeneration = '7' as U64
    const listener = await startListener(fixture, echoHandler, { overrides: { generation: () => currentGeneration } })
    const firstArtifact = '1'.repeat(64) as Hash
    const secondArtifact = '2'.repeat(64) as Hash
    const otherRun = '44444444-4444-4444-8444-444444444444' as Id
    const first = await attachClient(fixture, { generation: () => '0' as U64, artifact: firstArtifact })
    expect(first.generation).toBe('7')
    const firstBinding = lastAccepted(listener).peer?.binding
    currentGeneration = '8' as U64
    const second = await attachClient(fixture, { generation: () => '0' as U64, artifact: secondArtifact })
    expect(second.generation).toBe('8')
    const secondBinding = lastAccepted(listener).peer?.binding
    expect(secondBinding).not.toBe(firstBinding)
    expect(first.generation).toBe('7')
    const third = await attachClient(fixture, { generation: () => '0' as U64, artifact: firstArtifact, hostRun: () => otherRun })
    expect(third.generation).toBe('8')
    const thirdBinding = lastAccepted(listener).peer?.binding
    expect(thirdBinding).not.toBe(firstBinding)
    expect(thirdBinding).not.toBe(secondBinding)
    expect(listener.accepted).toHaveLength(3)
    const reply = await first.request({ id: randomUUID() as Id, kind: 'echo', body: 'old-generation-channel' }, ipcBudget())
    expect(reply).toMatchObject({ ok: true, value: { body: { kind: 'echo', echo: 'old-generation-channel' } } })
  })

  it.skipIf(process.platform === 'win32')('refuses a symlinked or group-accessible endpoint directory', async () => {
    const fixture = makeFixture()
    const real = join(fixture.base, 'real-endpoint')
    mkdirSync(real, { mode: 0o700 })
    chmodSync(real, 0o700)
    const link = join(fixture.base, 'link-endpoint')
    symlinkSync(real, link)
    const symlinked = createNativeTransport(ipcConfig(fixture, allowRestricted, { endpointDirectory: link }))
    expect(await symlinked.listen(ipcLease(), () => {}, ipcBudget())).toMatchObject({ ok: false, error: { code: 'endpoint-unsafe' } })
    chmodSync(real, 0o755)
    const loose = createNativeTransport(ipcConfig(fixture, allowRestricted, { endpointDirectory: real }))
    expect(await loose.listen(ipcLease(), () => {}, ipcBudget())).toMatchObject({ ok: false, error: { code: 'endpoint-unsafe' } })
    chmodSync(real, 0o700)
  })

  it('bounds peers with maxPeers and closes established channels on listener dispose', async () => {
    const fixture = makeFixture()
    const listener = await startListener(fixture, echoHandler, { overrides: { maxPeers: 1 } })
    const peerOne = await connectRaw(listener)
    const handshake = await rawClientHandshake(peerOne, { installKey: fixture.installKey, expectedStore: fixture.store })
    const session = requireSession(handshake)
    const firstId = randomUUID() as Id
    peerOne.sendFrame('client', session.clientToServer, 2n, requestFrame(firstId, 'echo', { one: true }))
    const firstReply = await readServerReply(peerOne, session, 3n)
    expect(firstReply.request).toBe(firstId)
    const peerTwo = await RawIpcPeer.connect(listener.endpoint)
    cleanups.push(() => { peerTwo.close() })
    await peerTwo.waitForClose()
    expect(listener.accepted).toHaveLength(1)
    const secondId = randomUUID() as Id
    peerOne.sendFrame('client', session.clientToServer, 3n, requestFrame(secondId, 'echo', { two: true }))
    const secondReply = await readServerReply(peerOne, session, 4n)
    expect(secondReply.request).toBe(secondId)
    await listener.owned.dispose()
    await listener.owned.dispose()
    expect(await lastAccepted(listener).closed).toBe('drained')
    await peerOne.waitForClose()
  })

  it.skipIf(process.platform === 'win32')('refuses to replace a live endpoint while another listener owns it', async () => {
    const fixture = makeFixture()
    const first = await startListener(fixture)
    const competing = createNativeTransport(ipcConfig(fixture, allowRestricted))
    const result = await competing.listen(ipcLease(), () => {}, ipcBudget())
    expect(result).toMatchObject({ ok: false, error: { code: 'endpoint-in-use' } })
    expect(existsSync(first.endpoint)).toBe(true)
    const client = await attachClient(fixture)
    const reply = await client.request({ id: randomUUID() as Id, kind: 'echo', body: 'original-listener' }, ipcBudget())
    expect(reply).toMatchObject({ ok: true, value: { body: { echo: 'original-listener' } } })
    await client.dispose()
    await first.owned.dispose()
    expect(existsSync(first.endpoint)).toBe(false)
  })
})
