/** Codec and channel contracts use a controlled stream. Transport tests use local sockets. */
import { randomBytes } from 'node:crypto'
import { linkSync, unlinkSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fail, ok, type Hash, type Id, type IncomingRequestHandler, type U64 } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createNativeTransport, nativeTransportAvailability, nativeTransportEndpoint, type NativeTransportConfig,
} from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import { loadHostKoffi } from '../../packages/adapters/src/ipc/koffi.ts'
import { FramePump, NativeChannel } from '../../packages/adapters/src/ipc/channel.ts'
import {
  canonicalJson, decodeStrictJson, encodeFrame, FrameReader, parseAcceptFrame, parseAttachFrame,
  parseHelloFrame, parseRejectFrame, parseStrictJson, ProtocolError, type Direction,
} from '../../packages/adapters/src/ipc/protocol.ts'
import {
  createIpcFixture, ipcBudget, ipcConfig, ipcLease, ipcProfile, rawClientHandshake, RawIpcPeer, IPC_GENERATION, IPC_HEALTH, IPC_REQUEST_ID,
} from '../support/ipc-peer-child.ts'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('IPC canonical payloads and streaming frame boundaries', () => {
  it('decodes every escape, including a paired surrogate, without replacing text', () => {
    const raw = String.raw`{"body":["\"\\\/\b\f\n\r\t\u001a\uD83D\ude80",0,-42,true,false,null]}`
    const expected = JSON.parse(raw)
    expect(parseStrictJson(raw)).toEqual(expected)
    expect(decodeStrictJson(Buffer.from(canonicalJson(expected)))).toEqual(expected)
    expect(parseStrictJson(canonicalJson({ value: 9007199254740991 }))).toEqual({ value: Number.MAX_SAFE_INTEGER })
  })

  it('rejects invalid escapes, ambiguous integers, truncated collections and non-JSON output', () => {
    for (const text of [
      '-', '-0', '-x', '01', '0.1', '2e9', '9007199254740992', 'null true', 'tru', '?', '[0 1]', '{"x":0 "y":1}',
      '{"a":0,"\\u0061":1}', '[', '{', '"\\u0', '"\\u0x00"', '"\\uDC00"', '"\\ud800"', '"\\uD800\\u0031"', '"\\q"', '"\\',
    ]) expect(() => parseStrictJson(text), text).toThrow(ProtocolError)
    for (const input of [-0, 0.5, Infinity, new Date(), 1n, undefined, { entry: undefined }]) {
      expect(() => canonicalJson(input)).toThrow(ProtocolError)
    }
  })

  it('decodes fragmented headers and payloads independently of chunk boundaries', () => {
    const key = randomBytes(32)
    const body = Buffer.from('["hello"]')
    const frames = [1n, 2n, 3n].map(seq => encodeFrame('client', key, seq, body))
    const bytes = Buffer.concat(frames)
    for (const width of [1, 3, 11, 12, 13, 17, 53, bytes.length]) {
      const reader = new FrameReader(128)
      const decoded = []
      for (let i = 0; i < bytes.length; i += width) decoded.push(...reader.push(bytes.subarray(i, i + width)))
      expect(decoded.map(item => item.seq)).toEqual([1n, 2n, 3n])
      for (const item of decoded) expect(item.payload).toEqual(body)
      expect(reader.isClean()).toBe(true)
      expect(reader.buffered).toBe(0)
    }
    expect(() => new FrameReader(128).push(Buffer.alloc(12))).toThrow(/smaller/)
  })

  it('checks identity, evidence formats and closed field sets for each handshake role', () => {
    const identity = {
      protocol: 2, schema: 1, store: ipcProfile().store, gen: IPC_GENERATION, nonce: IPC_HEALTH,
      processInstance: IPC_HEALTH, artifact: null, install: IPC_HEALTH, activation: '1', hostRun: ipcProfile().run,
    }
    const hello = { ...identity, kind: 'hello' }
    const attach = { ...identity, kind: 'attach', profile: ipcProfile(), health: IPC_HEALTH, proof: IPC_HEALTH }
    const reject = { kind: 'reject', code: 'peer-rejected', message: 'closed' }
    for (const [decode, valid] of [
      [parseHelloFrame, hello], [parseAttachFrame, attach], [parseAcceptFrame, { kind: 'accept', proof: IPC_HEALTH }],
      [parseRejectFrame, reject],
    ] as const) {
      expect(decode(valid)).toEqual(valid)
      for (const wrong of [null, { ...valid, extra: true }, { ...valid, kind: 'other' }]) expect(() => decode(wrong)).toThrow(ProtocolError)
    }
    for (const drift of [{ protocol: 1 }, { schema: 2 }, { gen: 1 }, { activation: '01' }, { processInstance: 'x' },
      { store: '' }, { nonce: 'bad' }, { profile: null }, { profile: { ...attach.profile, id: '' } }]) {
      expect(() => parseAttachFrame({ ...attach, ...drift })).toThrow(ProtocolError)
    }
    for (const drift of [{ code: 'Bad' }, { message: 'x'.repeat(4097) }]) expect(() => parseRejectFrame({ ...reject, ...drift })).toThrow(ProtocolError)
  })
})

const msg = { id: IPC_REQUEST_ID, kind: 'echo', body: null }
const wire = { request: msg.id, kind: msg.kind, body: null }
const reply = { request: msg.id, body: null }
function stream(role: Direction, maxPending = 2, maxFrameBytes = 1024 * 1024) {
  const key = randomBytes(32)
  const sent: Buffer[] = []
  const socket = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, done) { sent.push(chunk); done() },
  })
  cleanups.push(() => { socket.destroy() })
  const pump = new FramePump(socket as Socket, role, maxFrameBytes, key, key)
  let seq = 0n
  const receive = (body: unknown) => {
    const payload = Buffer.from(canonicalJson(body))
    socket.emit('data', encodeFrame(role === 'client' ? 'server' : 'client', key, ++seq, payload))
  }
  const channel = () => new NativeChannel({ pump, role, generation: IPC_GENERATION, maxPending, maxFrameBytes })
  return { channel, pump, receive, sent, socket }
}

describe('IPC request ownership and channel teardown', () => {
  it('stops on missing or throwing frame handlers and rejects sends after close', async () => {
    for (const installed of [false, true]) {
      const { pump, receive } = stream('client', 1, 128)
      if (installed) pump.setHandler(() => { throw new Error('handler failed') })
      expect(() => pump.send(Buffer.alloc(129))).toThrow(/limit/)
      receive(reply)
      expect(await pump.closed).toBe('invalid')
      expect(() => pump.send(Buffer.alloc(1))).toThrow(/closed/)
    }
  })

  it('fails pending work on invalid reply shape, unknown reply id or duplicate delivery', async () => {
    for (const body of [{}, { ...reply, request: 'unknown' }, reply]) {
      const { receive, channel } = stream('client')
      const client = channel()
      const pending = client.request(msg, ipcBudget())
      if (body === reply) {
        receive(reply)
        expect(await pending).toEqual(ok(reply))
      }
      receive(body)
      expect(await client.closed).toBe('invalid')
      if (body !== reply) expect(await pending).toMatchObject({ error: { code: 'authority-disconnected' } })
    }
  })

  it('rejects local encoding errors without consuming ids or capacity and drains a valid request', async () => {
    const { channel, receive, sent } = stream('client')
    const client = channel()
    for (const invalid of [{ ...msg, kind: '' }, { ...msg, id: '' as Id }, { ...msg, body: new Date() }]) {
      expect(await client.request(invalid, ipcBudget())).toMatchObject({ error: { code: 'invalid-request' } })
    }
    const pending = client.request(msg, ipcBudget())
    const closing = client.dispose()
    expect(client.dispose()).toBe(closing)
    expect(sent).toHaveLength(1)
    expect(await client.request(msg, ipcBudget())).toMatchObject({ error: { code: 'authority-disconnected' } })
    receive(reply)
    expect(await pending).toEqual(ok(reply))
    await closing
    expect(await client.closed).toBe('drained')
  })

  it('settles the pending request when the stream refuses a write', async () => {
    const { channel, socket } = stream('client')
    const client = channel()
    socket.destroy()
    expect(await client.request(msg, ipcBudget())).toMatchObject({ error: { code: 'authority-disconnected' } })
    expect(await client.closed).toBe('lost')
  })

  it('settles synchronous cancellation and write failure during dispatch without replay', async () => {
    const controller = new AbortController()
    const cancelled = stream('client')
    cancelled.socket.write = () => { controller.abort(); return true }
    const client = cancelled.channel()
    expect(await client.request(msg, ipcBudget(5000, controller.signal))).toMatchObject({ error: { code: 'cancelled' } })
    expect(await client.request(msg, ipcBudget())).toMatchObject({ error: { code: 'duplicate-request' } })
    const failed = stream('client')
    failed.socket.write = () => { throw new Error('closed during send') }
    expect(await failed.channel().request(msg, ipcBudget())).toMatchObject({ error: { code: 'authority-disconnected' } })
    const lost = stream('server')
    const server = lost.channel()
    lost.socket.write = () => { throw new Error('closed during response') }
    server.serve(async () => ok(reply))
    lost.receive(wire)
    expect(await server.closed).toBe('invalid')
    const closed = stream('server')
    closed.socket.destroy()
    closed.pump.endGracefully()
    expect(await closed.pump.closed).toBe('lost')
  })

  it('bounds aggregate payload bytes on both sides independently of the request count', async () => {
    const body = 'a'.repeat(530000)
    const other = 'other' as Id
    const clientStream = stream('client')
    const client = clientStream.channel()
    const pending = client.request({ ...msg, body }, ipcBudget())
    expect(await client.request({ ...msg, id: other, body }, ipcBudget())).toMatchObject({ error: { code: 'authority-busy' } })
    clientStream.receive(reply)
    expect(await pending).toEqual(ok(reply))
    const serverStream = stream('server')
    const server = serverStream.channel()
    serverStream.receive({ ...wire, body })
    serverStream.receive({ ...wire, request: other, body })
    expect(await server.closed).toBe('invalid')
  })

  it('dispatches queued requests in order or drops them when closed before serving', async () => {
    for (const serve of [false, true]) {
      const { channel, receive, sent } = stream('server')
      const server = channel()
      receive(wire)
      receive({ ...wire, request: 'second' })
      const seen: string[] = []
      if (serve) server.serve(async request => {
        seen.push(request.id)
        return ok({ request: request.id, body: null })
      })
      await server.dispose()
      expect(seen).toEqual(serve ? [msg.id, 'second'] : [])
      expect(sent).toHaveLength(seen.length)
      expect(await server.closed).toBe('drained')
    }
    const { channel, receive } = stream('server', 1)
    const server = channel()
    receive(wire)
    receive({ ...wire, request: 'other' })
    expect(await server.closed).toBe('invalid')
  })

  it('does not put uncorrelated, oversized, invalid or failed handler results on the wire', async () => {
    const handlers: IncomingRequestHandler[] = [
      async () => { throw new Error('handler unavailable') }, async () => fail('busy', 'not a reply'),
      async () => ok({ ...reply, request: '' as Id }), async () => ok({ ...reply, request: 'other' as Id }),
      async () => ok({ ...reply, body: 'x'.repeat(1024) }), async () => ok({ ...reply, body: 1n }),
    ]
    for (const handler of handlers) {
      const { channel, receive, sent } = stream('server', 1, 256)
      const server = channel()
      server.serve(handler)
      receive(wire)
      expect(await server.closed).toBe('invalid')
      expect(sent).toHaveLength(0)
    }
  })
})

function fixture() {
  const f = createIpcFixture('i-')
  cleanups.push(f.cleanup)
  return f
}

describe('IPC transport configuration and early denials', () => {
  it('refuses unsupported runtime options, malformed identity fields and invalid resource limits', () => {
    const base = ipcConfig(fixture(), false)
    for (const override of [
      { store: '' }, { endpointDirectory: 'relative' }, { generation: null }, { protocol: 1 }, { hostRun: 1 },
      { verifyAttach: false }, { allowRestricted: 'true' }, { peerUid: -1 }, { platform: 'unknown' },
      { installKey: null }, { installKey: '' }, { artifact: 'abc' }, { activation: '01' }, { activation: 1 },
      { maxPeers: 0 }, { maxPending: 1.2 }, { maxFrameBytes: 1 },
    ]) {
      const config = { ...base, ...override } as NativeTransportConfig
      expect(() => createNativeTransport(config)).toThrow()
      if ('store' in override || 'endpointDirectory' in override) expect(() => nativeTransportEndpoint(config)).toThrow()
    }
  })

  it('checks lease, profile, health and budget before opening a socket', async () => {
    const f = fixture()
    const transport = createNativeTransport(ipcConfig(f, false))
    const lease = ipcLease()
    const listen = () => transport.listen(lease, () => { throw new Error('unexpected peer') }, ipcBudget())
    lease.assertHeld = () => { throw new Error('term expired') }
    expect(await listen()).toMatchObject({ error: { code: 'lease-lost' } })
    lease.assertHeld = () => fail('authority-changed', 'fenced')
    expect(await listen()).toMatchObject({ error: { code: 'authority-changed' } })
    expect(await transport.attach(ipcProfile({ id: '' as Id }), IPC_HEALTH, ipcBudget())).toMatchObject({ error: { code: 'profile-mismatch' } })
    expect(await transport.attach(ipcProfile(), 'bad' as Hash, ipcBudget())).toMatchObject({ error: { code: 'invalid-request' } })
    expect(await transport.attach(ipcProfile(), IPC_HEALTH, ipcBudget(-1))).toMatchObject({ error: { code: 'timeout' } })
    expect(await transport.attach(ipcProfile(), IPC_HEALTH, ipcBudget(1000, AbortSignal.abort()))).toMatchObject({ error: { code: 'cancelled' } })
  })
})

const availability = await nativeTransportAvailability()
describe.runIf(process.platform !== 'win32' && availability.available)('native POSIX IPC failure handling', () => {
  it('recovers from a missing host library override and caches the resolved native binding', async () => {
    const f = fixture()
    try {
      vi.stubEnv('DSH_KOFFI_PATH', join(f.base, 'not-installed'))
      const resolved = await loadHostKoffi()
      expect(await loadHostKoffi()).toBe(resolved)
      expect(typeof resolved.load).toBe('function')
    } finally { vi.unstubAllEnvs() }
  })

  it('closes pending handshakes when the listener is disposed', async () => {
    const f = fixture()
    const config = ipcConfig(f, availability.hostRestricted)
    const server = createNativeTransport(config)
    let accepted = 0
    const listener = await server.listen(ipcLease(), () => { accepted++ }, ipcBudget())
    if (!listener.ok) throw new Error(listener.error.message)
    cleanups.push(() => listener.value.dispose())
    const peer = await RawIpcPeer.connect(nativeTransportEndpoint(config))
    cleanups.push(() => { peer.close() })
    const hello = await peer.nextFrame()
    expect(hello).toBeDefined()
    expect(parseHelloFrame(decodeStrictJson(hello!.payload)).gen).toBe(IPC_GENERATION)
    await listener.value.dispose()
    await peer.waitForClose()
    expect(accepted).toBe(0)
  })

  it('rejects a mismatched Store or generation before dispatch even when the endpoint is correct', async () => {
    const f = fixture()
    const config = ipcConfig(f, availability.hostRestricted)
    let accepted = 0
    const server = createNativeTransport(config)
    const listener = await server.listen(ipcLease(), () => { accepted++ }, ipcBudget())
    if (!listener.ok) throw new Error(listener.error.message)
    cleanups.push(() => listener.value.dispose())
    for (const drift of [{ store: 'different' }, { gen: '999' }, { profile: { ...ipcProfile(), store: 'different' } }]) {
      const peer = await RawIpcPeer.connect(nativeTransportEndpoint(config))
      cleanups.push(() => { peer.close() })
      const { decision } = await rawClientHandshake(peer, {
        installKey: f.installKey,
        expectedStore: f.store,
        payloadTransform: payload => Buffer.from(canonicalJson({ ...JSON.parse(payload.toString('utf8')), ...drift })),
      })
      expect(decision).toMatchObject({ kind: 'reject', code: 'gen' in drift ? 'peer-rejected' : 'profile-mismatch' })
      await peer.waitForClose()
    }
    expect(accepted).toBe(0)
  })

  it('settles cancelled, timed out and invalid local attaches without waiting for an idle socket', async () => {
    const f = fixture()
    const config = ipcConfig(f, availability.hostRestricted)
    const idle = createServer()
    const sockets = new Set<Socket>()
    idle.on('connection', socket => {
      sockets.add(socket)
      socket.on('error', () => {})
      socket.once('close', () => { sockets.delete(socket) })
    })
    await new Promise<void>((resolve, reject) => {
      idle.once('error', reject)
      idle.listen(nativeTransportEndpoint(config), resolve)
    })
    cleanups.push(() => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy()
      idle.close(() => resolve())
    }))
    const client = createNativeTransport(config)
    const controller = new AbortController()
    idle.once('connection', () => { controller.abort() })
    const cancelled = await client.attach(ipcProfile(), IPC_HEALTH, ipcBudget(3000, controller.signal))
    expect(cancelled).toMatchObject({ error: { code: 'cancelled' } })
    idle.once('connection', (socket: Socket) => {
      socket.end(encodeFrame('server', randomBytes(32), 1n, Buffer.from('{}')))
    })
    expect(await client.attach(ipcProfile(), IPC_HEALTH, ipcBudget())).toMatchObject({ error: { code: 'peer-rejected' } })
    expect(await client.attach(ipcProfile(), IPC_HEALTH, ipcBudget(100))).toMatchObject({ error: { code: 'timeout' } })
    const invalid = createNativeTransport({ ...config, hostRun: () => '' as Id })
    expect(await invalid.attach(ipcProfile(), IPC_HEALTH, ipcBudget())).toMatchObject({ error: { code: 'authority-unavailable' } })
  })

  it('rejects mismatched installation media and excessive client identity size before dispatch', async () => {
    const f = fixture()
    const config = ipcConfig(f, availability.hostRestricted)
    const server = createNativeTransport(config)
    let accepted = 0
    const listener = await server.listen(ipcLease(), () => { accepted++ }, ipcBudget())
    if (!listener.ok) throw new Error(listener.error.message)
    cleanups.push(() => listener.value.dispose())
    const wrong = createNativeTransport({ ...config, installKey: randomBytes(32) })
    expect(await wrong.attach(ipcProfile(), IPC_HEALTH, ipcBudget())).toMatchObject({ error: { code: 'peer-rejected' } })
    const limited = createNativeTransport({ ...config, maxFrameBytes: 1024 })
    expect(await limited.attach(ipcProfile({ id: 'x'.repeat(1000) as Id }), IPC_HEALTH, ipcBudget()))
      .toMatchObject({ error: { code: 'peer-rejected' } })
    expect(accepted).toBe(0)
  })

  it('refuses foreign platforms and endpoints that cannot fit in a Unix socket address', async () => {
    const f = fixture()
    const platform = process.platform === 'darwin' ? 'linux' : 'darwin'
    expect(await nativeTransportAvailability({ platform })).toMatchObject({ available: false })
    for (const overrides of [{ platform } as const, { endpointDirectory: join(f.base, 'd'.repeat(128)) }]) {
      const t = createNativeTransport(ipcConfig(f, false, overrides))
      expect(await t.listen(ipcLease(), () => {}, ipcBudget())).toMatchObject({ error: { code: 'native-unavailable' } })
      expect(await t.attach(ipcProfile(), IPC_HEALTH, ipcBudget())).toMatchObject({ error: { code: 'native-unavailable' } })
    }
  })

  it('rejects an installation key with another hard link before either side can open', async () => {
    const f = fixture()
    const link = join(f.base, 'second')
    linkSync(f.installKeyPath, link)
    const t = createNativeTransport(ipcConfig(f, false))
    for (const result of [await t.listen(ipcLease(), () => {}, ipcBudget()), await t.attach(ipcProfile(), IPC_HEALTH, ipcBudget())]) {
      expect(result).toMatchObject({ error: { code: 'install-key-unavailable', message: expect.stringContaining('hard link') } })
    }
    unlinkSync(link)
    expect(await t.attach(ipcProfile(), IPC_HEALTH, ipcBudget())).toMatchObject({ error: { code: 'authority-unavailable' } })
  })

  it('fails closed when a current generation, run or epoch cannot be read at attach', async () => {
    const f = fixture()
    const broken = () => { throw new Error('stopped') }
    const cases: [Partial<NativeTransportConfig>, string][] = [
      [{ generation: broken }, 'peer-rejected'], [{ hostRun: broken }, 'peer-rejected'],
      [{ hostRun: () => '' as Id }, 'peer-rejected'], [{ generation: () => '01' as U64 }, 'peer-rejected'],
      [{ bindingEpoch: broken }, 'authority-unavailable'], [{ bindingEpoch: () => '0' as U64 }, 'profile-mismatch'],
      [{ verifyAttach: broken }, 'peer-rejected'], [{ verifyAttach: () => fail('profile-mismatch', 'retired') }, 'profile-mismatch'],
    ]
    let accepted = 0
    const client = createNativeTransport(ipcConfig(f, availability.hostRestricted))
    for (const [options, code] of cases) {
      const t = createNativeTransport(ipcConfig(f, availability.hostRestricted, options))
      const listener = await t.listen(ipcLease(), () => { accepted++ }, ipcBudget())
      if (!listener.ok) throw new Error(listener.error.message)
      try {
        expect(await client.attach(ipcProfile(), IPC_HEALTH, ipcBudget()), Object.keys(options).join()).toMatchObject({ error: { code } })
      } finally { await listener.value.dispose() }
    }
    expect(accepted).toBe(0)
  })

  it('cleans the client socket when native peer policy rejects the server', async () => {
    const f = fixture()
    const server = createNativeTransport(ipcConfig(f, availability.hostRestricted))
    let accepted = 0
    const listener = await server.listen(ipcLease(), () => { accepted++ }, ipcBudget())
    if (!listener.ok) throw new Error(listener.error.message)
    cleanups.push(() => listener.value.dispose())
    const client = createNativeTransport(ipcConfig(f, availability.hostRestricted, { peerUid: process.getuid!() + 1 }))
    expect(await client.attach(ipcProfile(), IPC_HEALTH, ipcBudget())).toMatchObject({ error: { code: 'peer-rejected' } })
    expect(accepted).toBe(0)
  })
})
