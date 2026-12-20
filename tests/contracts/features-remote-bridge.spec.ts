import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fail, ok, type OriginRef, type Result } from '../../packages/application/src/ports.ts'
import type { Budget, Hash } from '../../packages/application/src/ports.ts'
import { createRemoteFilesBridge, createOpenSshTransportPort } from '../../packages/distribution/src/internal/feature-adapters.ts'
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
  const remote = {
    filesAuthorization: {
      async authorize() {
        return ok({
          origin: ORIGIN,
          environmentId: 'env-a',
          rootId: 'root-a',
          purpose: 'download',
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
      return ok({ handle: `h-${nextHandle}` as never, async dispose() {} })
    },
    async probe(_handle: unknown, path: string) { return ok({ kind: 'path' as const, value: path }) },
    async stat(_handle: unknown, relativePath: string) {
      const bytes = files[relativePath]
      if (bytes === undefined) return ok({ kind: 'absent' as const, size: '0' as never })
      return ok({ kind: 'file' as const, size: String(bytes.byteLength) as never })
    },
    async list() { return ok([]) },
    async read(_handle: unknown, relativePath: string) {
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
        async dispose() {},
      })
    },
    async stage() { return fail('connection-failed', 'not used') },
    async publishNew() { return fail('connection-failed', 'not used') },
    async spawnBound() { return fail('connection-failed', 'not used') },
    async close() {},
  }
  const bridge = createRemoteFilesBridge(remote as never, transport as never)
  return { bridge, remote }
}

describe('protected SSH helper bridge', () => {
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

  it('isolates concurrent downloads by transferId and relative path', async () => {
    const files = {
      'a.txt': new TextEncoder().encode('alpha'),
      'b.txt': new TextEncoder().encode('bravo'),
    }
    const { bridge } = createBridgeFixture(files)
    const authorized = await bridge.authorization.authorize({
      sessionId: 'session-1',
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      purpose: 'download',
      budget: budget(),
    }, budget())
    expect(authorized.ok).toBe(true)
    if (!authorized.ok) return
    const token = stringField(authorized.value, 'authorization')
    const base = { sessionId: 'session-1', environmentId: 'env-a', rootId: 'root-a', authorization: token }

    const startedA = await bridge.io.downloadStart!({ ...base, relativePath: 'a.txt' }, budget())
    const startedB = await bridge.io.downloadStart!({ ...base, relativePath: 'b.txt' }, budget())
    expect(startedA.ok && startedB.ok).toBe(true)
    if (!startedA.ok || !startedB.ok) return
    const transferA = stringField(startedA.value, 'transferId')
    const transferB = stringField(startedB.value, 'transferId')
    expect(transferA).not.toBe(transferB)

    const nextA = await bridge.io.downloadNext!({ ...base, relativePath: 'a.txt', transferId: transferA, offset: 0 }, budget())
    expect(nextA.ok).toBe(true)
    if (nextA.ok) expect(new TextDecoder().decode(bytesField(nextA.value))).toBe('alpha')
    const wrongPath = await bridge.io.downloadNext!({ ...base, relativePath: 'b.txt', transferId: transferA, offset: 5 }, budget())
    expect(wrongPath).toMatchObject({ ok: false, error: { code: 'invalid-transfer' } })

    // Cancelling A by id must not cancel B even though both share the root and authorization.
    expect(await bridge.io.downloadCancel!({ ...base, relativePath: 'a.txt', transferId: transferA }, budget())).toEqual({ ok: true, value: { cancelled: true } })
    const wrongCancel = await bridge.io.downloadCancel!({ ...base, relativePath: 'b.txt', transferId: transferA }, budget())
    expect(wrongCancel).toMatchObject({ ok: false, error: { code: 'invalid-transfer' } })

    const nextB = await bridge.io.downloadNext!({ ...base, relativePath: 'b.txt', transferId: transferB, offset: 0 }, budget())
    expect(nextB.ok).toBe(true)
    if (nextB.ok) expect(new TextDecoder().decode(bytesField(nextB.value))).toBe('bravo')
    const commitB = await bridge.io.downloadNext!({ ...base, relativePath: 'b.txt', transferId: transferB, offset: 5 }, budget())
    expect(commitB.ok).toBe(true)
    if (commitB.ok) {
      expect(commitB.value).toMatchObject({ done: true, offset: 5, sha256: digestOf(files['b.txt']!) })
    }
  })

  it('clears completed transfer timers and rejects stale transfer ids after id reuse', async () => {
    vi.useFakeTimers()
    const files = { 'a.txt': new TextEncoder().encode('alpha') }
    const { bridge } = createBridgeFixture(files)
    const authorized = await bridge.authorization.authorize({
      sessionId: 'session-1',
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      purpose: 'download',
      budget: budget(),
    }, budget())
    if (!authorized.ok) throw new Error('authorization failed')
    const token = stringField(authorized.value, 'authorization')
    const base = { sessionId: 'session-1', environmentId: 'env-a', rootId: 'root-a', authorization: token, relativePath: 'a.txt' }

    const first = await bridge.io.downloadStart!({ ...base }, budget())
    if (!first.ok) throw new Error('first start failed')
    const firstId = stringField(first.value, 'transferId')
    const chunk = await bridge.io.downloadNext!({ ...base, transferId: firstId, offset: 0 }, budget())
    expect(chunk.ok).toBe(true)
    const commit = await bridge.io.downloadNext!({ ...base, transferId: firstId, offset: 5 }, budget())
    expect(commit.ok).toBe(true)

    // The completed transfer's timer is cleared, so advancing past the TTL
    // before starting another transfer leaves no stale callback behind.
    await vi.advanceTimersByTimeAsync(60_001)
    const second = await bridge.io.downloadStart!({ ...base }, budget())
    if (!second.ok) throw new Error('second start failed')
    const secondId = stringField(second.value, 'transferId')
    const stillLive = await bridge.io.downloadNext!({ ...base, transferId: secondId, offset: 0 }, budget())
    expect(stillLive.ok).toBe(true)
    await bridge.io.downloadCancel!({ ...base, transferId: secondId }, budget())
    const stale = await bridge.io.downloadCancel!({ ...base, transferId: secondId }, budget())
    expect(stale).toMatchObject({ ok: false, error: { code: 'invalid-transfer' } })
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
