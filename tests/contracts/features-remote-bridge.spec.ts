import { setImmediate as tick } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fail, ok, type OriginRef, type Result } from '../../packages/application/src/ports.ts'
import type { Budget, Hash } from '../../packages/application/src/ports.ts'
import { createRemoteFilesBridge, createOpenSshTransportPort } from '../../packages/distribution/src/internal/feature-adapters.ts'
import { SftpSession } from '../../packages/adapters/src/internal/ssh-sftp.ts'
import { featureOrigin } from '../support/feature-fixtures.ts'

const ORIGIN: OriginRef = featureOrigin()
const AUTH: Hash = `sha256:${'a'.repeat(64)}` as Hash
const REMOTE_PATH = '/srv/root'

function digestOf(bytes: Uint8Array): Hash {
  return createHash('sha256').update(bytes).digest('hex') as Hash
}

function budget(): Budget {
  return { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 10_000 }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(value: unknown, key: string): string {
  if (!isRecord(value) || typeof value[key] !== 'string') throw new Error(`missing string field ${key}`)
  return value[key]
}

function bytesField(value: unknown): Uint8Array {
  if (!isRecord(value) || !(value.bytes instanceof Uint8Array)) throw new Error('missing bytes')
  return value.bytes
}

function createBridgeFixture(files: Readonly<Record<string, Uint8Array>>) {
  let nextHandle = 0
  const disposeHandle = vi.fn(async () => {})
  const disposeStream = vi.fn(async () => {})
  const remote = {
    filesAuthorization: {
      async authorize(input: { purpose: string; origin: OriginRef }) {
        return ok({
          origin: input.origin,
          environmentId: 'env-a',
          rootId: 'root-a',
          purpose: input.purpose,
          bindingId: 'binding-1' as never,
          incarnation: 'inc-1' as never,
          bindingDigest: AUTH,
          grantDigest: AUTH,
          path: REMOTE_PATH,
          verifiedTarget: { kind: 'path' as const, value: REMOTE_PATH },
          requiredOptIns: [],
          capabilities: { read: true, list: true, 'sftp-binary-v1': true, 'sftp-search-v1': true, 'sftp-download-v1': true },
          digest: AUTH,
          actions: ['read'],
          optIns: {
            directoryListing: 'stable-path',
            filePreview: 'stable-path',
            fileSearch: 'stable-path',
            fileDownload: 'stable-path',
          },
        })
      },
      async probe() {
        return ok({
          grant: {
            digest: AUTH,
            actions: ['read'],
            optIns: {
              directoryListing: 'stable-path',
              filePreview: 'stable-path',
              fileSearch: 'stable-path',
              fileDownload: 'stable-path',
            },
            path: REMOTE_PATH,
          },
          verified: true,
          optIns: {} as never,
          digest: AUTH,
        })
      },
      async listBindings() { return ok([]) },
      async waitForAuthorizationChange() { return ok({ changed: false }) },
    },
    async filesEndpoint(request: { origin: OriginRef; environmentId: string; rootId: string; authorization?: string; budget: Budget }) {
      return ok({
        endpoint: {
          origin: request.origin,
          environmentId: request.environmentId,
          rootId: request.rootId,
          connectionId: 'conn-1' as never,
          host: 'host-a.example',
          port: 22,
          path: REMOTE_PATH,
          hostKey: `SHA256:${'A'.repeat(43)}`,
          configVersion: 'cfg-1',
        },
        target: { kind: 'path' as const, value: REMOTE_PATH },
        grantDigest: AUTH,
        configVersion: 'cfg-1',
      })
    },
  }
  const transport = {
    async capabilities() { return ok({ read: true, list: true, 'sftp-download-v1': true }) },
    async pinHost() { return fail('connection-failed', 'not used') },
    async open() {
      nextHandle += 1
      return ok({ handle: `h-${nextHandle}` as never, dispose: disposeHandle })
    },
    async probe(_handle: unknown, path: string) { return ok({ kind: 'path' as const, value: path }) },
    async stat(_handle: unknown, relativePath: string) {
      const bytes = files[relativePath]
      if (bytes === undefined) return ok({ kind: 'absent' as const, size: '0' as never })
      return ok({ kind: 'file' as const, size: String(bytes.byteLength) as never })
    },
    async list() { return ok([]) },
    async read(_handle: unknown, relativePath: string, _purpose: string) {
      const bytes = files[relativePath]
      if (bytes === undefined) return fail('file-not-found', 'missing')
      return ok({
        async pull(offset: never, limit: number, _budget: Budget): Promise<Result<Uint8Array>> {
          const start = Number(offset)
          return ok(bytes.slice(start, start + limit))
        },
        async finish(): Promise<Result<Readonly<{ size: never; sha256: Hash }>>> {
          return ok({ size: String(bytes.byteLength) as never, sha256: digestOf(bytes) })
        },
        dispose: disposeStream,
      })
    },
    async stage() { return fail('connection-failed', 'not used') },
    async publishNew() { return fail('connection-failed', 'not used') },
    async spawnBound() { return fail('connection-failed', 'not used') },
    async close() {},
  }
  const bridge = createRemoteFilesBridge(remote as never, transport as never)
  return { bridge, remote, transport, disposeHandle, disposeStream }
}

describe('protected SSH helper bridge', () => {
  it.each([
    ['abort', 'cancelled'], ['expired', 'timeout'], ['stale', 'endpoint-withheld'],
    ['throw', 'endpoint-withheld'], ['cleanup', 'endpoint-withheld'], ['during', 'cancelled'],
    ['success', undefined], ['ordinary', undefined], ['helper failure', 'connection-failed'],
  ] as const)('guards the supervised helper handoff on %s', async (scenario, code) => {
    const controller = new AbortController()
    const b = { ...budget(), signal: controller.signal }
    const dispose = vi.fn(async () => {
      if (scenario === 'cleanup') throw new Error('offline cleanup')
    })
    const closeHelper = vi.fn(async () => {})
    let live = true
    const ssh = {
      async open() {
        if (scenario === 'abort' || scenario === 'ordinary') controller.abort()
        if (scenario === 'expired') b.deadlineMonoMs = performance.now()
        if (scenario === 'stale' || scenario === 'cleanup') live = false
        return ok({ handle: 'opaque', dispose })
      },
      async dispose() {},
    }
    const filesOnlyCurrent = vi.fn(() => {
      if (scenario === 'throw') throw new Error('offline source')
      if (scenario === 'during') controller.abort()
      return live
    })
    const openHelper = vi.fn(async () => {
      if (scenario === 'helper failure') throw new Error('offline helper')
      return ok({
        generation: 'one', digest: AUTH, protocol: 1, currentGeneration: () => 'one',
        confine: vi.fn(), probe: vi.fn(), spawn: vi.fn(), dispose: closeHelper,
      })
    })
    const transport = createOpenSshTransportPort({
      ssh: ssh as never, openHelper, current: async () => live,
      ...(scenario === 'ordinary' ? {} : { filesOnlyCurrent }),
    })
    const result = await transport.open({ helper: { sha256: AUTH, protocol: 1 } } as never, b)
    if (code) {
      expect(result).toMatchObject({ ok: false, error: { code } })
      expect(dispose).toHaveBeenCalledTimes(1)
    } else {
      if (!result.ok) throw new Error(result.error.code)
      expect(dispose).not.toHaveBeenCalled()
      await result.value.dispose()
      await result.value.dispose()
    }
    await transport.dispose()
    expect(openHelper).toHaveBeenCalledTimes(!code || scenario === 'helper failure' ? 1 : 0)
    expect(closeHelper).toHaveBeenCalledTimes(code ? 0 : 1)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['denied', 'endpoint-withheld'], ['mismatch', 'endpoint-withheld'],
    ['throw', 'connection-failed'], ['generation throws', 'connection-failed'],
  ] as const)('preserves supervised helper failure despite cleanup errors: %s', async (mode, code) => {
    const dispose = vi.fn(async () => { throw new Error('raw cleanup') })
    const cleanup = vi.fn(async () => { throw new Error('helper cleanup') })
    const transport = createOpenSshTransportPort({
      filesOnlyCurrent: () => true,
      ssh: { open: async () => ok({ handle: 'h', dispose }), dispose: vi.fn() } as never,
      openHelper: async () => {
        if (mode === 'denied') return fail('connection-failed', 'offline')
        if (mode === 'throw') throw new Error('offline')
        return ok({
          digest: AUTH, protocol: 1, generation: 'one', dispose: cleanup,
          currentGeneration() {
            if (mode === 'generation throws') throw new Error('offline')
            return 'two'
          },
          confine: vi.fn(), probe: vi.fn(), spawn: vi.fn(),
        })
      },
    })
    await expect(transport.open({ helper: { sha256: AUTH, protocol: 1 } } as never, budget()))
      .resolves.toMatchObject({ ok: false, error: { code } })
    await transport.dispose()
    expect(cleanup).toHaveBeenCalledTimes(mode === 'denied' || mode === 'throw' ? 0 : 1)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['raw', 'shutdown'], ['helper', 'shutdown'], ['raw', 'revoke'], ['helper', 'revoke'],
  ] as const)('withholds a late %s after %s and drains the opening', async (stage, reason) => {
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const cleanup = Promise.withResolvers<void>()
    const pause = async () => { entered.resolve(); await resume.promise }
    const dispose = vi.fn(() => cleanup.promise)
    const shutdown = vi.fn(async () => {})
    const helper = vi.fn(async () => {})
    let live = true
    const open = vi.fn(async () => {
      if (stage === 'raw') await pause()
      return ok({ handle: 'h', dispose })
    })
    const openHelper = vi.fn(async () => {
      await pause()
      return ok({
        digest: AUTH, protocol: 1, generation: 'one', currentGeneration: () => 'one',
        confine: vi.fn(), probe: vi.fn(), spawn: vi.fn(), dispose: helper,
      })
    })
    const transport = createOpenSshTransportPort({
      filesOnlyCurrent: () => live, ssh: { open, dispose: shutdown } as never, openHelper,
    })
    const request = () => transport.open({ helper: { sha256: AUTH, protocol: 1 } } as never, budget())
    const opening = request()
    await entered.promise
    const done = vi.fn()
    if (reason === 'revoke') live = false
    const closing = reason === 'shutdown' ? transport.dispose().then(done) : undefined
    if (closing) await expect(request()).resolves.toMatchObject({ ok: false })
    await tick()
    expect(done).not.toHaveBeenCalled()
    resume.resolve()
    await tick()
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(shutdown).not.toHaveBeenCalled()
    expect(done).not.toHaveBeenCalled()
    cleanup.resolve()
    await expect(opening).resolves.toMatchObject({ error: { code: 'endpoint-withheld' } })
    await closing
    await transport.dispose()
    await expect(request()).resolves.toMatchObject({ ok: false })
    expect(open).toHaveBeenCalledTimes(1)
    expect(openHelper).toHaveBeenCalledTimes(stage === 'helper' ? 1 : 0)
    expect(helper).toHaveBeenCalledTimes(stage === 'helper' ? 1 : 0)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(shutdown).toHaveBeenCalledTimes(1)
  })

  it.each(['transport', 'close', 'handle'])('joins supervised cleanup started by %s', async first => {
    const raw = Promise.withResolvers<void>()
    const port = Promise.withResolvers<void>()
    const dispose = vi.fn(() => raw.promise)
    const shutdown = vi.fn(() => port.promise)
    const cleanup = vi.fn(async () => {})
    const transport = createOpenSshTransportPort({
      filesOnlyCurrent: () => true,
      ssh: { open: async () => ok({ handle: 'h', dispose }), dispose: shutdown } as never,
      openHelper: async () => ok({
        digest: AUTH, protocol: 1, generation: 'one', currentGeneration: () => 'one',
        confine: vi.fn(), probe: vi.fn(), spawn: vi.fn(), dispose: cleanup,
      }),
    })
    const opened = await transport.open({ helper: { sha256: AUTH, protocol: 1 } } as never, budget())
    if (!opened.ok) throw new Error(opened.error.code)
    const close = () => transport.close(opened.value.handle)
    const handle = () => opened.value.dispose()
    const stop = () => transport.dispose()
    const finished = vi.fn()
    const start = first === 'transport' ? stop : first === 'close' ? close : handle
    const initial = start().then(finished)
    await tick()
    expect(dispose).toHaveBeenCalledTimes(1)
    const joins = [stop, stop, close, handle].map(run => run().then(finished))
    await tick()
    expect(finished).not.toHaveBeenCalled()
    expect(shutdown).not.toHaveBeenCalled()
    raw.resolve()
    await tick()
    expect(finished).toHaveBeenCalledTimes(first === 'transport' ? 2 : 3)
    expect(shutdown).toHaveBeenCalledTimes(1)
    port.resolve()
    await Promise.all([initial, ...joins])
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(shutdown).toHaveBeenCalledTimes(1)
  })

  it('uses only the bound helper, rechecks generation and cancellation after confinement, and refuses partial enforcement', async () => {
    const endpoint = { origin: ORIGIN, environmentId: 'env', rootId: 'root', connectionId: 'conn' as never,
      host: 'example.invalid', port: 22, path: '/srv', hostKey: 'pinned', configVersion: 'v1',
      helper: { sha256: AUTH, protocol: 1 } }
    const request = { callId: 'call' as never, environmentId: 'env', rootId: 'root', argv: ['echo'],
      cwdRelative: '', timeoutMs: 500, policy: AUTH, configVersion: 'v1' }
    const raw = { handle: 'opaque' as never, dispose: vi.fn(async () => {}) }
    const ssh = { open: vi.fn(async () => ok(raw)), spawnBound: vi.fn(), dispose: async () => {} } as never
    expect((await createOpenSshTransportPort({ ssh }).open(endpoint, budget())).ok).toBe(false)
    const controller = new AbortController()
    const b = { ...budget(), signal: controller.signal }
    let generation = 'one'
    let effect = 'partial'
    const spawn = vi.fn(() => fail('operation-failed', 'test stop'))
    const transport = createOpenSshTransportPort({
      ssh,
      openHelper: async () => ok({
        generation, digest: AUTH, protocol: 1, currentGeneration: () => generation,
        async confine() {
          if (effect === 'cancel') controller.abort()
          if (effect === 'retire') generation = 'two'
          return { enforcement: effect === 'partial' ? 'partial' : 'full', argv: ['confined'] }
        },
        probe: async () => ok({ kind: 'object' as const, value: 'device:inode' }),
        spawn, dispose: async () => {},
      }),
    })
    const opened = await transport.open(endpoint, b)
    if (!opened.ok) throw new Error(opened.error.code)
    try {
      expect(await transport.spawnBound(raw.handle, request, b)).toMatchObject({ error: { code: 'capability-missing' } })
      effect = 'cancel'
      expect(await transport.spawnBound(raw.handle, request, b)).toMatchObject({ error: { code: 'cancelled' } })
      expect(spawn).not.toHaveBeenCalled()
      effect = 'allow'
      await transport.spawnBound(raw.handle, request, budget())
      expect(spawn).toHaveBeenCalledWith({ ...request, argv: ['confined'] }, expect.anything())
      effect = 'retire'
      expect(await transport.spawnBound(raw.handle, request, budget())).toMatchObject({ error: { code: 'admission-changed' } })
      expect(spawn).toHaveBeenCalledTimes(1)
    } finally {
      await opened.value.dispose()
      await transport.dispose()
    }
    expect(raw.dispose).toHaveBeenCalledTimes(1)
  })
})

describe('remote Files bridge transfer identity contract', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const input = { sessionId: ORIGIN.session, environmentId: 'env-a', rootId: 'root-a' }
  const bytes = new TextEncoder().encode('hello')
  async function setup(purpose: 'download' | 'search' | 'preview' | 'list' = 'download', limit = budget()) {
    const f = createBridgeFixture({ file: bytes, '.gitignore': bytes })
    const result = await f.bridge.authorization.authorize({ ...input, origin: ORIGIN, purpose }, limit)
    if (!('ok' in result) || !result.ok) throw new Error('authorization failed')
    const base = { ...input, source: result.value, relativePath: 'file', authorization: AUTH }
    return { ...f, base, limit, close: vi.spyOn(f.transport, 'close'), open: vi.spyOn(f.transport, 'open') }
  }

  it('rejects missing or cloned sources and never recovers an origin from the last session', async () => {
    const f = await setup()
    const { source, ...copy } = f.base
    expect(await f.bridge.authorization.authorize({ ...input, purpose: 'download' }, f.limit)).toMatchObject({ ok: false })
    expect(await f.bridge.io.downloadStart!(copy, f.limit)).toMatchObject({ ok: false })
    expect(await f.bridge.io.downloadStart!({ ...copy, source: { ...source } }, f.limit)).toMatchObject({ ok: false })
    expect(await f.bridge.io.read!(f.base, f.limit)).toMatchObject({ ok: false })
    expect(f.open).not.toHaveBeenCalled()
  })

  it('aborts metadata watches on disposal and rejects late notifications', async () => {
    const f = await setup()
    const listener = vi.fn()
    let complete!: () => void
    vi.spyOn(f.remote.filesAuthorization, 'waitForAuthorizationChange').mockImplementationOnce(() =>
      new Promise(resolve => { complete = () => resolve(ok({ changed: true })) }))
    await f.bridge.authorization.watch!({ ...input, origin: ORIGIN, purpose: 'list' }, listener)
    await f.bridge.dispose()
    complete()
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()
    expect(f.open).not.toHaveBeenCalled()
  })

  it('allows bounded search ignore reads without turning search into preview or download', async () => {
    const f = await setup('search')
    const read = vi.spyOn(f.transport, 'read')
    expect(await f.bridge.io.read!(f.base, f.limit)).toMatchObject({ ok: false })
    expect(await f.bridge.io.downloadStart!(f.base, f.limit)).toMatchObject({ ok: false })
    for (const relativePath of ['../.git/info/exclude', '/.git/info/exclude', '.git/config', 'a/.git/info/exclude.bak']) {
      expect(await f.bridge.io.read!({ ...f.base, relativePath }, f.limit)).toMatchObject({ ok: false })
    }
    expect(f.open).not.toHaveBeenCalled()
    expect(await f.bridge.io.read!({ ...f.base, relativePath: '.gitignore' }, f.limit)).toMatchObject({ ok: true })
    expect(read).toHaveBeenCalledOnce()
    expect(read.mock.calls[0]![2]).toBe('search')
    expect(f.disposeStream).toHaveBeenCalledOnce()
    expect(f.disposeHandle).toHaveBeenCalledOnce()
  })

  it('uses the checked ignore path through asynchronous endpoint lookup and read', async () => {
    const f = await setup('search')
    const read = vi.spyOn(f.transport, 'read')
    const request = { ...f.base, relativePath: '.gitignore' }
    const pending = f.bridge.io.read!(request, f.limit)
    request.relativePath = 'file'
    expect(await pending).toMatchObject({ ok: true })
    expect(read.mock.calls.map(([, path]) => path)).toEqual(['.gitignore'])
  })

  it.each(['disconnect', 'changed', 'expired', 'dispose', 'cancel'] as const)('reclaims the single verified handle on %s', async fault => {
    vi.useFakeTimers()
    const f = await setup()
    const probe = vi.spyOn(f.transport, 'probe')
    const read = vi.spyOn(f.transport, 'read')
    const started = await f.bridge.io.downloadStart!(f.base, f.limit)
    const transferId = stringField((started as { value: unknown }).value, 'transferId')
    const next = { ...f.base, transferId, offset: 0 }
    expect(f.open).toHaveBeenCalledOnce()
    expect(probe.mock.calls[0]![0]).toBe(read.mock.calls[0]![0])
    expect(f.close).not.toHaveBeenCalled()
    if (fault === 'disconnect') vi.spyOn(f.remote, 'filesEndpoint').mockRejectedValueOnce(new Error('private transport error'))
    if (fault === 'changed') {
      const endpoint = f.remote.filesEndpoint
      vi.spyOn(f.remote, 'filesEndpoint').mockImplementationOnce(async request => {
        const response = await endpoint(request)
        if (response.ok) response.value.endpoint.connectionId = 'replacement' as never
        return response
      })
    }
    if (fault === 'expired') await vi.advanceTimersByTimeAsync(60_001)
    if (fault === 'dispose') await f.bridge.dispose()
    if (fault === 'cancel') await f.bridge.io.downloadCancel!(next, f.limit)
    expect(await f.bridge.io.downloadNext!(next, f.limit)).toMatchObject({ ok: false })
    expect(f.disposeStream).toHaveBeenCalledOnce()
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.disposeHandle).toHaveBeenCalledOnce()
    await f.bridge.dispose()
    expect(f.disposeHandle).toHaveBeenCalledOnce()
  })

  it('rejects a late read after disposal and still releases both resources when transport close fails', async () => {
    const f = await setup()
    const read = f.transport.read
    vi.spyOn(f.transport, 'read').mockImplementationOnce(async (...args) => {
      // Disposal joins the in-flight start; awaiting it inside the read would
      // wait on the very operation this call belongs to.
      void f.bridge.dispose()
      return read(...args)
    })
    f.close.mockRejectedValueOnce(new Error('closed'))
    expect(await f.bridge.io.downloadStart!(f.base, f.limit)).toMatchObject({ ok: false })
    expect(f.disposeStream).toHaveBeenCalledOnce()
    expect(f.disposeHandle).toHaveBeenCalledOnce()
    expect(await f.bridge.io.downloadStart!(f.base, f.limit)).toMatchObject({ ok: false })
    expect(f.open).toHaveBeenCalledOnce()
  })

  async function downloadRequest(bridge: ReturnType<typeof createRemoteFilesBridge>, relativePath: string) {
    const limit = budget()
    const authorized = await bridge.authorization.authorize({ ...input, origin: ORIGIN, purpose: 'download' }, limit)
    if (!('ok' in authorized) || !authorized.ok) throw new Error('authorization failed')
    return { limit, base: { ...input, source: authorized.value, relativePath, authorization: AUTH } }
  }

  it.each(['cancel', 'dispose'] as const)('all concurrent disposals await the same stream release after %s', async action => {
    const f = await setup()
    const pause = Promise.withResolvers<void>()
    const releasing = Promise.withResolvers<void>()
    f.disposeStream.mockImplementationOnce(async () => { releasing.resolve(); await pause.promise })
    const started = await f.bridge.io.downloadStart!(f.base, f.limit)
    const transferId = stringField((started as { value: unknown }).value, 'transferId')
    const first = action === 'cancel'
      ? f.bridge.io.downloadCancel!({ ...f.base, transferId }, f.limit)
      : f.bridge.dispose()
    await releasing.promise
    const second = f.bridge.dispose()
    const third = f.bridge.dispose()
    const done = vi.fn()
    void second.then(done)
    await Promise.resolve()
    expect(second).toBe(third)
    expect(done).not.toHaveBeenCalled()
    expect(f.close).not.toHaveBeenCalled()
    pause.resolve()
    await Promise.all([first, second, third])
    expect(done).toHaveBeenCalledOnce()
    expect(f.disposeStream).toHaveBeenCalledOnce()
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.disposeHandle).toHaveBeenCalledOnce()
  })

  it('stops an in-flight continuation and joins release when cancelled with a live budget', async () => {
    const f = await setup()
    const started = await f.bridge.io.downloadStart!(f.base, f.limit)
    if (!isRecord(started) || !started.ok) throw new Error('download did not start')
    const request = { ...f.base, transferId: stringField(started.value, 'transferId') }
    const pause = Promise.withResolvers<void>()
    f.disposeStream.mockImplementationOnce(() => pause.promise)
    const finished = vi.fn()
    const read = f.bridge.io.downloadNext!({ ...request, offset: 0 }, f.limit).finally(finished)
    const cancellation = f.bridge.io.downloadCancel!(request, f.limit).finally(finished)
    try {
      await tick()
      expect(f.disposeStream).toHaveBeenCalledOnce()
      expect(finished).not.toHaveBeenCalled()
      expect(await f.bridge.io.downloadNext!({ ...request, offset: 0 }, f.limit)).toMatchObject({ error: { code: 'invalid-transfer' } })
    } finally {
      pause.resolve()
    }
    expect(await cancellation).toEqual(ok({ cancelled: true }))
    expect(await read).toMatchObject({ ok: false })
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.disposeHandle).toHaveBeenCalledOnce()
  })

  it.each(['abort', 'cancel'] as const)('withholds the final frame on %s while releasing the handle', async action => {
    const controller = new AbortController()
    const f = await setup('download', { ...budget(), signal: controller.signal })
    const started = await f.bridge.io.downloadStart!(f.base, f.limit)
    if (!isRecord(started) || !started.ok) throw new Error('download did not start')
    const request = { ...f.base, transferId: stringField(started.value, 'transferId') }
    expect(await f.bridge.io.downloadNext!({ ...request, offset: 0 }, f.limit)).toMatchObject({ ok: true })
    const pause = Promise.withResolvers<void>()
    f.disposeHandle.mockImplementationOnce(() => pause.promise)
    const finished = vi.fn()
    const commit = f.bridge.io.downloadNext!({ ...request, offset: 5 }, f.limit).finally(finished)
    await tick()
    if (action === 'abort') controller.abort()
    const cancel = action === 'cancel' ? f.bridge.io.downloadCancel!(request, f.limit).finally(finished) : undefined
    try {
      await tick()
      expect(f.disposeHandle).toHaveBeenCalledOnce()
      expect(finished).not.toHaveBeenCalled()
    } finally {
      pause.resolve()
    }
    if (cancel) expect(await cancel).toEqual(ok({ cancelled: true }))
    expect(await commit).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(f.disposeStream).toHaveBeenCalledOnce()
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.disposeHandle).toHaveBeenCalledOnce()
  })

  it('joins abort, duplicate cancellation and shutdown through a failing release without allowing more reads', async () => {
    const controller = new AbortController()
    const f = await setup('download', { ...budget(), signal: controller.signal })
    const started = await f.bridge.io.downloadStart!(f.base, f.limit)
    if (!isRecord(started) || !started.ok) throw new Error('download did not start')
    const request = { ...f.base, transferId: stringField(started.value, 'transferId') }
    const pause = Promise.withResolvers<void>()
    f.disposeStream.mockRejectedValueOnce(new Error('stream close failed'))
    f.close.mockRejectedValueOnce(new Error('transport close failed'))
    f.disposeHandle.mockImplementationOnce(async () => { await pause.promise; throw new Error('handle close failed') })
    const finished = vi.fn()
    controller.abort()
    const cancel = () => f.bridge.io.downloadCancel!(request, f.limit).finally(finished)
    const cancellations = [cancel(), cancel()]
    const closing = [f.bridge.dispose().finally(finished), f.bridge.dispose().finally(finished)]
    try {
      await tick()
      expect(f.disposeHandle).toHaveBeenCalledOnce()
      expect(finished).not.toHaveBeenCalled()
      expect(await f.bridge.io.downloadCancel!({ ...request, relativePath: 'other' }, f.limit)).toMatchObject({ error: { code: 'invalid-transfer' } })
      expect(await f.bridge.io.downloadNext!({ ...request, offset: 0 }, f.limit)).toMatchObject({ error: { code: 'cancelled' } })
    } finally {
      pause.resolve()
      await Promise.all(closing)
    }
    expect(await Promise.all(cancellations)).toEqual([ok({ cancelled: true }), ok({ cancelled: true })])
    expect(finished).toHaveBeenCalledTimes(4)
    expect(await cancel()).toMatchObject({ error: { code: 'invalid-transfer' } })
    expect(f.disposeStream).toHaveBeenCalledOnce()
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.disposeHandle).toHaveBeenCalledOnce()
  })

  it.each(['list', 'preview', 'download'] as const)('consumes one %s response before awaiting the endpoint', async purpose => {
    const f = await setup(purpose)
    const invoke = (b: Budget) => purpose === 'list' ? f.bridge.io.list!(f.base, b)
      : purpose === 'preview' ? f.bridge.io.read!(f.base, b) : f.bridge.io.downloadStart!(f.base, b)
    expect(await invoke({ ...f.limit })).toMatchObject({ ok: false })
    expect(f.open).not.toHaveBeenCalled()
    const first = invoke(f.limit)
    expect(await invoke(f.limit)).toMatchObject({ ok: false })
    expect(await first).toMatchObject({ ok: true })
    expect(await invoke(f.limit)).toMatchObject({ ok: false })
    expect(f.open).toHaveBeenCalledOnce()
    await f.bridge.dispose()
  })

  it.each(['deadline', 'signal'] as const)('rejects replacement of the original %s on the same budget', async field => {
    const f = await setup('list')
    if (field === 'signal') f.limit.signal = budget().signal
    else f.limit.deadlineMonoMs += 100
    expect(await f.bridge.io.list!(f.base, f.limit)).toMatchObject({ ok: false })
    expect(f.open).not.toHaveBeenCalled()
  })

  it('does not accept another answer or budget for an active download or a completed start', async () => {
    const f = await setup()
    const other = await downloadRequest(f.bridge, 'file')
    const started = await f.bridge.io.downloadStart!(f.base, f.limit)
    const transferId = stringField((started as { value: unknown }).value, 'transferId')
    const next = { ...f.base, transferId, offset: 0 }
    expect(await f.bridge.io.downloadNext!(next, other.limit)).toMatchObject({ ok: false })
    expect(await f.bridge.io.downloadNext!({ ...next, source: other.base.source }, other.limit)).toMatchObject({ ok: false })
    expect(await f.bridge.io.downloadNext!(next, f.limit)).toMatchObject({ ok: true })
    expect(await f.bridge.io.downloadNext!({ ...next, offset: 5 }, f.limit)).toMatchObject({ ok: true })
    expect(await f.bridge.io.downloadStart!(f.base, f.limit)).toMatchObject({ ok: false })
    expect(f.open).toHaveBeenCalledOnce()
    expect(f.disposeStream).toHaveBeenCalledOnce()
  })

  it('isolates concurrent downloads by transferId and relative path', async () => {
    const files = {
      'a.txt': new TextEncoder().encode('alpha'),
      'b.txt': new TextEncoder().encode('bravo'),
    }
    const { bridge } = createBridgeFixture(files)
    const a = await downloadRequest(bridge, 'a.txt')
    const b = await downloadRequest(bridge, 'b.txt')
    const startedA = await bridge.io.downloadStart!(a.base, a.limit)
    const startedB = await bridge.io.downloadStart!(b.base, b.limit)
    expect(startedA.ok && startedB.ok).toBe(true)
    if (!startedA.ok || !startedB.ok) return
    const transferA = stringField(startedA.value, 'transferId')
    const transferB = stringField(startedB.value, 'transferId')
    expect(transferA).not.toBe(transferB)

    const nextA = await bridge.io.downloadNext!({ ...a.base, transferId: transferA, offset: 0 }, a.limit)
    expect(nextA.ok).toBe(true)
    if (nextA.ok) expect(new TextDecoder().decode(bytesField(nextA.value))).toBe('alpha')
    const wrongPath = await bridge.io.downloadNext!({ ...a.base, relativePath: 'b.txt', transferId: transferA, offset: 5 }, a.limit)
    expect(wrongPath).toMatchObject({ ok: false, error: { code: 'invalid-transfer' } })

    // Cancelling A by id must not cancel B even though both share the root and authorization.
    expect(await bridge.io.downloadCancel!({ ...a.base, transferId: transferA }, a.limit)).toEqual({ ok: true, value: { cancelled: true } })
    const wrongCancel = await bridge.io.downloadCancel!({ ...a.base, relativePath: 'b.txt', transferId: transferA }, a.limit)
    expect(wrongCancel).toMatchObject({ ok: false, error: { code: 'invalid-transfer' } })

    const nextB = await bridge.io.downloadNext!({ ...b.base, transferId: transferB, offset: 0 }, b.limit)
    expect(nextB.ok).toBe(true)
    if (nextB.ok) expect(new TextDecoder().decode(bytesField(nextB.value))).toBe('bravo')
    const commitB = await bridge.io.downloadNext!({ ...b.base, transferId: transferB, offset: 5 }, b.limit)
    expect(commitB.ok).toBe(true)
    if (commitB.ok) {
      expect(commitB.value).toMatchObject({ done: true, offset: 5, sha256: digestOf(files['b.txt']!) })
    }
  })

  it('clears completed transfer timers and rejects stale transfer ids after id reuse', async () => {
    vi.useFakeTimers()
    const files = { 'a.txt': new TextEncoder().encode('alpha') }
    const { bridge } = createBridgeFixture(files)
    const a = await downloadRequest(bridge, 'a.txt')
    const first = await bridge.io.downloadStart!(a.base, a.limit)
    if (!first.ok) throw new Error('first start failed')
    const firstId = stringField(first.value, 'transferId')
    const chunk = await bridge.io.downloadNext!({ ...a.base, transferId: firstId, offset: 0 }, a.limit)
    expect(chunk.ok).toBe(true)
    const commit = await bridge.io.downloadNext!({ ...a.base, transferId: firstId, offset: 5 }, a.limit)
    expect(commit.ok).toBe(true)

    // The completed transfer's timer is cleared, so advancing past the TTL
    // before starting another transfer leaves no stale callback behind.
    await vi.advanceTimersByTimeAsync(60_001)
    const b = await downloadRequest(bridge, 'a.txt')
    const second = await bridge.io.downloadStart!(b.base, b.limit)
    if (!second.ok) throw new Error('second start failed')
    const secondId = stringField(second.value, 'transferId')
    const stillLive = await bridge.io.downloadNext!({ ...b.base, transferId: secondId, offset: 0 }, b.limit)
    expect(stillLive.ok).toBe(true)
    await bridge.io.downloadCancel!({ ...b.base, transferId: secondId }, b.limit)
    const stale = await bridge.io.downloadCancel!({ ...b.base, transferId: secondId }, b.limit)
    expect(stale).toMatchObject({ ok: false, error: { code: 'invalid-transfer' } })
  })

  it.each(['stream', 'close', 'handle', 'all'] as const)('withholds the committed frame when %s release is not confirmed', async step => {
    const f = await setup()
    const started = await f.bridge.io.downloadStart!(f.base, f.limit)
    if (!isRecord(started) || !started.ok) throw new Error('download did not start')
    const request = { ...f.base, transferId: stringField(started.value, 'transferId') }
    expect(await f.bridge.io.downloadNext!({ ...request, offset: 0 }, f.limit)).toMatchObject({ ok: true })
    if (step === 'stream' || step === 'all') f.disposeStream.mockRejectedValueOnce(new Error('stream close failed'))
    if (step === 'close' || step === 'all') f.close.mockRejectedValueOnce(new Error('transport close failed'))
    if (step === 'handle' || step === 'all') f.disposeHandle.mockRejectedValueOnce(new Error('handle close failed'))
    const commit = await f.bridge.io.downloadNext!({ ...request, offset: 5 }, f.limit)
    expect(commit).toMatchObject({ ok: false })
    if (commit.ok) throw new Error('commit delivered bytes without a confirmed release')
    expect(f.disposeStream).toHaveBeenCalledOnce()
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.disposeHandle).toHaveBeenCalledOnce()
    expect(await f.bridge.io.downloadCancel!(request, f.limit)).toMatchObject({ error: { code: 'invalid-transfer' } })
  })

  it('keeps the cancelled classification when an abort lands during a rejected release', async () => {
    const controller = new AbortController()
    const f = await setup('download', { ...budget(), signal: controller.signal })
    const started = await f.bridge.io.downloadStart!(f.base, f.limit)
    if (!isRecord(started) || !started.ok) throw new Error('download did not start')
    const request = { ...f.base, transferId: stringField(started.value, 'transferId') }
    expect(await f.bridge.io.downloadNext!({ ...request, offset: 0 }, f.limit)).toMatchObject({ ok: true })
    const pause = Promise.withResolvers<void>()
    f.close.mockImplementationOnce(async () => { await pause.promise; throw new Error('transport close failed') })
    const commit = f.bridge.io.downloadNext!({ ...request, offset: 5 }, f.limit)
    await tick()
    expect(f.close).toHaveBeenCalledOnce()
    controller.abort()
    pause.resolve()
    expect(await commit).toMatchObject({ error: { code: 'cancelled' } })
    expect(f.disposeStream).toHaveBeenCalledOnce()
    expect(f.disposeHandle).toHaveBeenCalledOnce()
  })

  it('joins a start still acquiring its stream before reporting closed and never registers the late stream', async () => {
    const f = await setup()
    const entered = Promise.withResolvers<void>()
    const pause = Promise.withResolvers<void>()
    const read = f.transport.read
    vi.spyOn(f.transport, 'read').mockImplementationOnce(async (...args) => {
      entered.resolve()
      await pause.promise
      return read(...args)
    })
    const start = f.bridge.io.downloadStart!(f.base, f.limit)
    await entered.promise
    const done = vi.fn()
    const disposal = f.bridge.dispose().finally(done)
    await tick()
    expect(done).not.toHaveBeenCalled()
    pause.resolve()
    await disposal
    expect(done).toHaveBeenCalledOnce()
    expect(await start).toMatchObject({ ok: false })
    expect(f.disposeStream).toHaveBeenCalledOnce()
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.disposeHandle).toHaveBeenCalledOnce()
  })
})

it('routes only to the selected guest and refuses open handles and streams after retirement', async () => {
  const initiator = { backend: 'wsl-bridge' as const, generation: 'guest-one' as never }
  const endpoint = {
    origin: ORIGIN, environmentId: 'env', rootId: 'root', connectionId: 'conn' as never,
    host: 'example.invalid', port: 22, path: '/srv', hostKey: 'pinned', configVersion: 'v1', initiator,
  }
  const raw = { handle: 'guest' as never, dispose: vi.fn(async () => {}) }
  const session = { dispose: vi.fn() }
  const pull = vi.fn(async () => ok(new Uint8Array(1)))
  const native = vi.fn()
  const list = vi.fn(async () => ok([]))
  const ssh = {
    open: native, list, attachGuest: vi.fn(() => ok(raw)), dispose: async () => {},
    read: async () => ok({ pull, dispose: async () => {} }),
  }
  let active = true
  const transport = createOpenSshTransportPort({
    ssh: ssh as never, openHelper: native, current: async () => active,
    resolveConnection: () => ({ ...endpoint, platform: 'linux', user: 'test', hostKeyFingerprint: 'pinned', credentialRef: 'ref' }),
    openGuest: async () => ok({ session: session as never }),
  })
  try {
    const opened = await transport.open(endpoint, budget())
    if (!opened.ok) throw new Error(opened.error.code)
    expect(ssh.attachGuest).toHaveBeenCalledWith(endpoint.host, 22, endpoint.path, session)
    const stream = await transport.read(raw.handle, 'file', 'preview', budget())
    if (!stream.ok) throw new Error(stream.error.code)
    active = false
    expect((await stream.value.pull('0' as never, 1, budget())).ok).toBe(false)
    expect((await transport.list(raw.handle, '', budget())).ok).toBe(false)
    expect((await transport.open(endpoint, budget())).ok).toBe(false)
    expect(pull).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
    expect(native).not.toHaveBeenCalled()
    await stream.value.dispose()
    await opened.value.dispose()
    expect(raw.dispose).toHaveBeenCalledOnce()
  } finally { await transport.dispose() }
})

describe('SFTP read stream close contract', () => {
  const wire = Buffer.from('hello')
  const attrs = { size: 5, permissions: 0o100644, mtime: 3, flags: 13 }
  function session(close: ReturnType<typeof vi.fn>) {
    return {
      lstat: async () => attrs,
      open: async () => Buffer.from('mock'),
      fstat: async () => attrs,
      read: async (_handle: unknown, start: number, count: number) =>
        start >= wire.length ? undefined : wire.subarray(start, start + count),
      closeHandle: close,
    }
  }
  function stream(close: ReturnType<typeof vi.fn>, b: Budget) {
    return SftpSession.prototype.openReadStream.call(session(close), 'src.txt', 1024, 0, undefined, b)
  }

  it('fails finish when the file close is rejected and repeats no close on later disposal', async () => {
    const close = vi.fn(async () => { throw new Error('rejected close') })
    const opened = await stream(close, budget())
    expect(await opened.finish(budget())).toMatchObject({ ok: false })
    await opened.dispose()
    await opened.dispose()
    expect(close).toHaveBeenCalledOnce()
  })

  it('joins a slow close on repeated disposal and keeps the cancelled classification', async () => {
    const pause = Promise.withResolvers<void>()
    const close = vi.fn(async () => { await pause.promise; throw new Error('late close failure') })
    const controller = new AbortController()
    const b = { signal: controller.signal, deadlineMonoMs: performance.now() + 10_000 }
    const opened = await stream(close, b)
    const done = vi.fn()
    const finished = opened.finish(b).finally(done)
    const again = opened.dispose().finally(done)
    await tick()
    expect(done).not.toHaveBeenCalled()
    controller.abort()
    pause.resolve()
    expect(await finished).toMatchObject({ error: { code: 'cancelled' } })
    await again
    expect(done).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledOnce()
  })
})
