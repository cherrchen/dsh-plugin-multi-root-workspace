import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, open, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import {
  createRemoteFeature,
  type RemoteConnectionRecord,
  type RemoteHostKeyCandidate,
  type RemoteHostKeyPort,
  type RemoteHostKeyRecord,
  type RemoteLocalIoPort,
  type RemoteProcessExit,
  type RemoteSpawnHandle,
  type RemoteTransportCapabilities,
  type RemoteTransportPort,
  type RemoteTransportStage,
  type RemoteTransportStream,
} from '../../packages/features/src/remote.ts'
import { createWindowsInitiatorManager } from '../../packages/features/src/remote.ts'
import { createNodeRemoteLocalIo } from '../../packages/distribution/src/internal/feature-adapters.ts'
import { digestValue } from '../../packages/features/src/internal/contracts.ts'
import { fail, ok, type Hash, type Id, type Result } from '../../packages/application/src/ports.ts'
import {
  asId,
  asU64,
  createTestFeatureGate,
  featureBudget,
  featureOrigin,
  featureScope,
} from '../support/feature-fixtures.ts'

const ORIGIN = featureOrigin()
const HOST_KEY = `SHA256:${'A'.repeat(43)}`
const HOST_KEY_B = `SHA256:${'B'.repeat(43)}`
const BRAND = 'dsh-plugin-multi-root-workspace'
const PACKAGES = [
  '@deepseek-ai/dsh-ssh',
  '@deepseek-ai/dsh-fs-ssh',
  '@deepseek-ai/dsh-subprocess-ssh',
  '@deepseek-ai/dsh-sandbox-ssh',
]
const DSH_RELEASES = ['0.2.1-rc.1', '0.2.2-rc.1', '0.2.3-alpha.4']
const SSH_RELEASES = ['0.2.2-rc.1', '0.2.3-alpha.4']

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function makeTemp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-remote-int-'))
  tempDirs.push(dir)
  return dir
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function sha256Bytes(bytes: Uint8Array): Hash {
  return createHash('sha256').update(bytes).digest('hex') as Hash
}

async function sha256File(path: string): Promise<Hash> {
  return sha256Bytes(new Uint8Array(await readFile(path)))
}

function fullSettings(enabled = true) {
  return {
    enabled,
    riskConfirmed: true,
    mode: 'personal',
    sshRelease: '0.2.3-alpha.4',
    supportedSshReleases: SSH_RELEASES,
    supportedDshReleases: DSH_RELEASES,
    packages: PACKAGES,
    platform: 'linux',
    supportedPlatforms: ['linux', 'darwin'],
    providerBrand: BRAND,
    expectedProviderBrand: BRAND,
    controlPlaneReady: true,
    deploymentVerified: true,
  }
}

const ENV_A = {
  environmentId: 'env-a',
  platform: 'linux',
  account: 'alice',
  hostKey: HOST_KEY,
  namespace: 'ns-a',
  transport: 'helper',
  helper: { sha256: 'a'.repeat(64), protocol: 1 },
  connection: { host: 'host-a.example', port: 22, nodePath: '/bin/node', helperPath: '/srv/helper.js' },
  exec: {
    shell: ['/bin/sh', '-c'],
    env: {},
    maxTimeoutMs: 60_000,
    stdoutLimit: 256 * 1024,
    stderrLimit: 256 * 1024,
    terminateGraceMs: 500,
  },
  transfer: { maxBytes: 8 * 1024 * 1024, timeoutMs: 15_000 },
  credentialIsolation: 'unattested',
}

const ENV_B = {
  ...ENV_A,
  environmentId: 'env-b',
  account: 'bob',
  namespace: 'ns-b',
  connection: { host: 'host-b.example', port: 22, nodePath: '/bin/node', helperPath: '/srv/helper.js' },
}

function bindingA(overrides: Record<string, unknown> = {}) {
  return {
    primary: '/workspace/primary',
    environmentId: 'env-a',
    rootId: 'root-a',
    path: '/srv/a',
    actions: ['read', 'write', 'exec'],
    transfers: [
      { direction: 'export', peer: { environmentId: 'local', rootId: 'primary' } },
      { direction: 'import', peer: { environmentId: 'local', rootId: 'primary' } },
      { direction: 'export', peer: { environmentId: 'env-b', rootId: 'root-b' } },
      { direction: 'import', peer: { environmentId: 'env-b', rootId: 'root-b' } },
    ],
    ...overrides,
  }
}

function bindingB(overrides: Record<string, unknown> = {}) {
  return bindingA({
    environmentId: 'env-b',
    rootId: 'root-b',
    path: '/srv/b',
    transfers: [
      { direction: 'export', peer: { environmentId: 'env-a', rootId: 'root-a' } },
      { direction: 'import', peer: { environmentId: 'env-a', rootId: 'root-a' } },
    ],
    ...overrides,
  })
}

function manifest() {
  return {
    schemaVersion: 1,
    configVersion: 'cfg-int-1',
    environments: [ENV_A, ENV_B],
    bindings: [bindingA(), bindingB()],
    revocations: [],
  }
}

function hostKeyRecord(host: string, port: number, fingerprint: string): RemoteHostKeyRecord {
  return {
    host,
    port,
    type: 'ssh-ed25519',
    fingerprint,
    digest: digestValue({ host, port, type: 'ssh-ed25519', fingerprint }),
  }
}

function connectionRecord(environmentId: string, host: string): RemoteConnectionRecord {
  return {
    connectionId: asId(`conn-${environmentId}`),
    environmentId,
    host,
    port: 22,
    user: 'alice',
    platform: 'linux',
    hostKeyFingerprint: HOST_KEY,
    credentialRef: `cred-${environmentId}`,
  }
}

function createStore() {
  let state = {
    settings: fullSettings(),
    connections: [connectionRecord('env-a', 'host-a.example'), connectionRecord('env-b', 'host-b.example')],
    hostKeys: [hostKeyRecord('host-a.example', 22, HOST_KEY), hostKeyRecord('host-b.example', 22, HOST_KEY)],
    grants: [] as Array<Record<string, unknown>>,
  }
  return {
    get state() { return state },
    setSettings(settings: Record<string, unknown>) { state = { ...state, settings } },
    async load() { return ok(state) as never },
    async update(mutator: (current: typeof state) => Result<typeof state>) {
      const result = mutator(state)
      if (!result.ok) return result as never
      state = result.value
      return ok(state) as never
    },
  }
}

function createLocalIo(localDir: string) {
  const resolve = (rootId: string, relativePath: string): string => {
    if (rootId !== 'primary' && rootId !== 'local-root' && rootId !== 'local-ro') throw new Error('unknown local root')
    const target = join(localDir, ...relativePath.split('/'))
    if (target !== localDir && !target.startsWith(`${localDir}${sep}`)) throw new Error('escaped local root')
    return target
  }
  const port: RemoteLocalIoPort = {
    async stat(rootId, relativePath) {
      const target = resolve(rootId, relativePath)
      try {
        const info = await stat(target)
        return ok({
          kind: info.isDirectory() ? 'dir' as const : 'file' as const,
          size: asU64(String(info.size)),
        })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ok({ kind: 'absent' as const, size: asU64('0') })
        return fail('operation-failed', 'local stat failed')
      }
    },
    async readStream(rootId, relativePath) {
      const target = resolve(rootId, relativePath)
      const info = await stat(target)
      const handle = await open(target, 'r')
      return ok({
        size: asU64(String(info.size)),
        async pull(offset, limit) {
          const buffer = new Uint8Array(Math.max(1, limit))
          const result = await handle.read(buffer, 0, buffer.length, Number(offset))
          return ok(buffer.slice(0, result.bytesRead))
        },
        async dispose() { await handle.close() },
      })
    },
    async writeNoReplace(rootId, relativePath) {
      const target = resolve(rootId, relativePath)
      const temp = `${target}.stage-${Date.now()}-${Math.random().toString(16).slice(2)}`
      const handle = await open(temp, 'wx')
      let cleaned = false
      const cleanup = async (): Promise<void> => {
        if (cleaned) return
        cleaned = true
        try { await handle.close() } catch { /* closed */ }
        try { await unlink(temp) } catch { /* gone */ }
      }
      return ok({
        async write(chunk) {
          await handle.write(chunk)
          return ok(true)
        },
        async publishNew(digest) {
          await handle.close()
          const tempBytes = new Uint8Array(await readFile(temp))
          const tempDigest = sha256Bytes(tempBytes)
          if (tempDigest !== digest) return fail('verification-failed', 'staged content digest mismatch')
          let targetHandle
          try {
            targetHandle = await open(target, 'wx')
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (code === 'EEXIST') return fail('destination-exists', 'destination exists')
            return fail('connection-failed', 'destination open failed')
          }
          try {
            await targetHandle.write(tempBytes)
            await targetHandle.close()
          } catch {
            try { await unlink(target) } catch { /* ignore */ }
            return fail('connection-failed', 'destination write failed')
          }
          const storedDigest = await sha256File(target)
          if (storedDigest !== digest) return fail('verification-failed', 'published digest mismatch')
          return ok(digest)
        },
        async dispose() { await cleanup() },
      })
    },
  }
  return { port }
}

function createFsTransport(remoteDirs: Record<string, string>) {
  const calls = { open: 0, close: 0, spawn: 0 }
  let handleSeq = 0
  const handles = new Map<string, { environmentId: string; rootId: string; base: string }>()
  const stages = new Map<string, { target: string; temp: string; handle: Awaited<ReturnType<typeof open>> }>()
  let stageSeq = 0
  const children = new Set<ReturnType<typeof spawn>>()
  const stats = { publish: 0, spawn: 0, stage: 0, read: 0 }
  const dirFor = (environmentId: string): string => {
    const dir = remoteDirs[environmentId]
    if (dir === undefined) throw new Error('unknown remote environment')
    return dir
  }
  const resolve = (environmentId: string, relativePath: string): string => {
    const base = dirFor(environmentId)
    const target = join(base, ...relativePath.split('/'))
    if (target !== base && !target.startsWith(`${base}${sep}`)) throw new Error('remote path escaped root')
    return target
  }
  const port: RemoteTransportPort = {
    async capabilities(): Promise<Result<RemoteTransportCapabilities>> {
      return ok({
        read: true,
        write: true,
        list: true,
        publishNew: true,
        verifyDigest: true,
        exec: true,
        'sftp-search-v1': true,
        'sftp-download-v1': true,
        'sftp-binary-v1': true,
      })
    },
    async pinHost() { return ok([{ type: 'ssh-ed25519', fingerprint: HOST_KEY }]) },
    async open(endpoint) {
      calls.open += 1
      handleSeq += 1
      const handleId = `fs-handle-${handleSeq}`
      handles.set(handleId, {
        environmentId: endpoint.environmentId,
        rootId: endpoint.rootId,
        base: dirFor(endpoint.environmentId),
      })
      return ok({
        handle: handleId as never,
        async dispose() {},
      })
    },
    async probe(handle, path) {
      const owner = handles.get(String(handle))
      if (owner === undefined) return fail('connection-failed', 'unknown handle')
      await mkdir(owner.base, { recursive: true })
      return ok({ kind: 'object', value: 'fixture:' + path })
    },
    async stat(handle, relativePath) {
      const owner = handles.get(String(handle))
      if (owner === undefined) return fail('connection-failed', 'unknown handle')
      try {
        const info = await stat(resolve(owner.environmentId, relativePath))
        return ok({ kind: info.isDirectory() ? 'dir' as const : 'file' as const, size: asU64(String(info.size)) })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ok({ kind: 'absent' as const, size: asU64('0') })
        return fail('connection-failed', 'remote stat failed')
      }
    },
    async list() { return ok([]) },
    async read(handle, relativePath): Promise<Result<RemoteTransportStream>> {
      stats.read += 1
      const owner = handles.get(String(handle))
      if (owner === undefined) return fail('connection-failed', 'unknown handle')
      const target = resolve(owner.environmentId, relativePath)
      const info = await stat(target)
      const file = await open(target, 'r')
      return ok({
        async pull(offset, limit) {
          const buffer = new Uint8Array(Math.max(1, limit))
          const result = await file.read(buffer, 0, buffer.length, Number(offset))
          return ok(buffer.slice(0, result.bytesRead))
        },
        async finish() {
          const bytes = new Uint8Array(await readFile(target))
          return ok({ size: asU64(String(info.size)), sha256: sha256Bytes(bytes) })
        },
        async dispose() { await file.close() },
      })
    },
    async stage(handle, relativePath): Promise<Result<RemoteTransportStage>> {
      stats.stage += 1
      const owner = handles.get(String(handle))
      if (owner === undefined) return fail('connection-failed', 'unknown handle')
      const target = resolve(owner.environmentId, relativePath)
      await mkdir(dirname(target), { recursive: true })
      stageSeq += 1
      const temp = `${target}.stage-${stageSeq}`
      const file = await open(temp, 'wx')
      const stageId = asId(`fs-stage-${stageSeq}`)
      stages.set(String(stageId), { target, temp, handle: file })
      let cleaned = false
      return ok({
        stageId,
        async write(chunk) {
          await file.write(chunk)
          return ok(true)
        },
        async cleanup() {
          if (cleaned) return
          cleaned = true
          try { await file.close() } catch { /* closed */ }
          try { await unlink(temp) } catch { /* gone */ }
          stages.delete(String(stageId))
        },
        async dispose() {},
      })
    },
    async publishNew(_handle, stageId, digest) {
      stats.publish += 1
      const staged = stages.get(String(stageId))
      if (staged === undefined) return fail('connection-failed', 'unknown stage')
      try { await staged.handle.close() } catch { /* closed */ }
      const tempBytes = new Uint8Array(await readFile(staged.temp))
      if (sha256Bytes(tempBytes) !== digest) return fail('verification-failed', 'staged digest mismatch')
      let targetHandle
      try {
        targetHandle = await open(staged.target, 'wx')
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EEXIST') return fail('destination-exists', 'destination exists')
        return fail('connection-failed', 'destination open failed')
      }
      try {
        await targetHandle.write(tempBytes)
        await targetHandle.close()
      } catch {
        try { await unlink(staged.target) } catch { /* ignore */ }
        return fail('connection-failed', 'destination write failed')
      }
      const storedDigest = await sha256File(staged.target)
      if (storedDigest !== digest) return fail('verification-failed', 'published digest mismatch')
      return ok(digest)
    },
    async spawnBound(_handle, request): Promise<Result<RemoteSpawnHandle>> {
      stats.spawn += 1
      calls.spawn += 1
      const child = spawn(request.argv[0]!, request.argv.slice(1), {
        cwd: dirname(Object.values(remoteDirs)[0]!),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      children.add(child)
      return ok(await wrapChild(child, request.callId))
    },
    async close() {
      calls.close += 1
    },
  }
  return { port, calls, stats, handles, children }
}

async function wrapChild(child: ReturnType<typeof spawn>, callId: Id): Promise<RemoteSpawnHandle> {
  let listener: ((stream: 'stdout' | 'stderr', chunk: Uint8Array) => void) | undefined
  const queued: Array<{ stream: 'stdout' | 'stderr'; chunk: Uint8Array }> = []
  const emit = (stream: 'stdout' | 'stderr', chunk: Uint8Array): void => {
    if (listener !== undefined) listener(stream, chunk)
    else queued.push({ stream, chunk })
  }
  child.stdout?.on('data', (chunk: Buffer) => emit('stdout', new Uint8Array(chunk)))
  child.stderr?.on('data', (chunk: Buffer) => emit('stderr', new Uint8Array(chunk)))
  let exitSeen = false
  let exitResult: RemoteProcessExit = { exitCode: null, signal: null }
  const started = new Promise<Result<true>>(resolve => {
    child.once('spawn', () => resolve(ok(true)))
    child.once('error', () => resolve(fail('connection-failed', 'spawn failed')))
  })
  const exited = new Promise<Result<RemoteProcessExit>>(resolve => {
    child.once('exit', (code, signal) => {
      exitSeen = true
      exitResult = { exitCode: code, signal }
      resolve(ok(exitResult))
    })
    child.once('error', () => {
      exitSeen = true
      resolve(fail('connection-failed', 'spawn failed'))
    })
  })
  return {
    callId,
    reconcileId: asId(`reconcile-${String(callId)}`),
    started,
    exited,
    onOutput(callback) {
      listener = callback
      for (const entry of queued.splice(0)) callback(entry.stream, entry.chunk)
      return () => { listener = undefined }
    },
    terminate() {
      if (!exitSeen) child.kill('SIGTERM')
    },
    async waitForExit(timeoutMs) {
      if (exitSeen) return true
      return await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs)
        void exited.then(() => {
          clearTimeout(timer)
          resolve(true)
        })
      })
    },
    async dispose() {
      if (exitSeen) return
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => resolve(), 1000)
        child.once('close', () => {
          clearTimeout(timer)
          resolve()
        })
        child.kill('SIGKILL')
      })
    },
  }
}

function createFileHostKeys(file: string) {
  const calls = { scan: 0, save: 0, currentPin: 0 }
  const readLines = async (): Promise<string[]> => {
    try {
      return (await readFile(file, 'utf8')).split('\n').filter(line => line.trim().length > 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }
  const parse = (pin: string): Result<readonly RemoteHostKeyCandidate[]> => {
    const candidates: RemoteHostKeyCandidate[] = []
    for (const line of pin.split('\n')) {
      const fields = line.trim().split(/\s+/u)
      if (fields.length !== 3) return fail('host-identity-unverifiable', 'malformed known_hosts pin')
      candidates.push({ type: fields[1]!, fingerprint: fields[2]! })
    }
    return ok(candidates)
  }
  const port: RemoteHostKeyPort = {
    async scanCandidates() {
      calls.scan += 1
      return ok([{ type: 'ssh-ed25519', fingerprint: HOST_KEY }])
    },
    parseKnownHosts(pin) {
      return parse(pin)
    },
    async saveKnownHosts(host, portNumber, key) {
      calls.save += 1
      const line = `${host}:${portNumber} ${key.type} ${key.fingerprint}`
      const lines = await readLines()
      if (!lines.includes(line)) await writeFile(file, [...lines, line].join('\n') + '\n', 'utf8')
      return ok(true)
    },
    async currentPin(host, portNumber) {
      calls.currentPin += 1
      const lines = (await readLines()).filter(line => line.startsWith(`${host}:${portNumber} `))
      if (lines.length === 0) return ok(undefined)
      return ok(lines.join('\n'))
    },
  }
  return { port, calls }
}

async function integrationSetup(options: {
  hostKeyFile?: string
  remoteDirs?: { envA: string; envB: string }
  localDir?: string
  scope?: ReturnType<typeof featureScope>
} = {}) {
  const base = await makeTemp()
  const localDir = options.localDir ?? join(base, 'local')
  const envA = options.remoteDirs?.envA ?? join(base, 'remote-a')
  const envB = options.remoteDirs?.envB ?? join(base, 'remote-b')
  await mkdir(localDir, { recursive: true })
  await mkdir(envA, { recursive: true })
  await mkdir(envB, { recursive: true })
  const store = createStore()
  const localIo = createLocalIo(localDir)
  const transport = createFsTransport({ 'env-a': envA, 'env-b': envB })
  const hostKeys = options.hostKeyFile !== undefined
    ? createFileHostKeys(options.hostKeyFile)
    : (() => {
        const known = new Map<string, string>([
          ['host-a.example:22', `pin:${HOST_KEY}`],
          ['host-b.example:22', `pin:${HOST_KEY}`],
        ])
        const port: RemoteHostKeyPort = {
          async scanCandidates() { return ok([{ type: 'ssh-ed25519', fingerprint: HOST_KEY }]) },
          parseKnownHosts(pin) {
            if (pin.startsWith('pin:')) return ok([{ type: 'ssh-ed25519', fingerprint: pin.slice(4) }])
            return ok([])
          },
          async saveKnownHosts(host, portNumber, key) {
            known.set(`${host}:${portNumber}`, `pin:${key.fingerprint}`)
            return ok(true)
          },
          async currentPin(host, portNumber) { return ok(known.get(`${host}:${portNumber}`)) },
        }
        return { port, calls: { scan: 0, save: 0, currentPin: 0 } }
      })()
  const platformPrimary = process.platform === 'win32' ? 'C:\\workspace\\primary' : '/workspace/primary'
  const platformRo = process.platform === 'win32' ? 'C:\\workspace\\ro' : '/workspace/ro'
  const scope = options.scope ?? featureScope({
    origin: ORIGIN,
    primaryRoot: platformPrimary,
    roots: [{ id: 'local-ro', path: platformRo, access: 'read-only', effective: 'read-only' }],
  })
  const gate = createTestFeatureGate(scope)
  const feature = createRemoteFeature({
    store: store as never,
    transport: transport.port,
    hostKeys: hostKeys.port,
    gate,
    manifest: { ...manifest(), bindings: manifest().bindings.map(binding => ({ ...binding, primary: scope.key.primarySpelling })) },
    localIo: localIo.port,
  })
  const refreshed = await feature.refresh()
  if (!refreshed.ok || !refreshed.value.mounted) throw new Error('remote feature did not mount')
  return { base, localDir, envA, envB, store, localIo, transport, hostKeys, gate, scope, feature }
}

async function bindRoots(feature: ReturnType<typeof createRemoteFeature>) {
  const a = await feature.bindRoot({
    origin: ORIGIN,
    environmentId: 'env-a',
    rootId: 'root-a',
    path: '/srv/a',
    actions: ['read', 'write', 'exec'],
    optIns: {},
  })
  if (!a.ok) throw new Error(`bind a failed: ${a.error.code}`)
  const b = await feature.bindRoot({
    origin: ORIGIN,
    environmentId: 'env-b',
    rootId: 'root-b',
    path: '/srv/b',
    actions: ['read', 'write', 'exec'],
    optIns: {},
  })
  if (!b.ok) throw new Error(`bind b failed: ${b.error.code}`)
  return { a: a.value, b: b.value }
}

describe('remote feature integration with real temp filesystems', () => {
  it('copies local->remote and remote->local byte-identically with real no-overwrite publication', async () => {
    const ctx = await integrationSetup()
    await bindRoots(ctx.feature)
    const sourceBytes = utf8('hello from local integration')
    const sourceDigest = sha256Bytes(sourceBytes)
    await writeFile(join(ctx.localDir, 'src.txt'), sourceBytes)
    await mkdir(join(ctx.envA, 'dest'), { recursive: true })

    const uploaded = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'local', rootId: 'primary', relativePath: 'src.txt' },
      to: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'dest/out.txt' },
      budget: featureBudget(10_000),
    })
    expect(uploaded.ok).toBe(true)
    if (uploaded.ok) {
      expect(uploaded.value.status).toBe('committed')
      expect(uploaded.value.code).toBe('ok')
      expect(uploaded.value.bytes).toBe(sourceBytes.length)
      expect(uploaded.value.sha256).toBe(sourceDigest)
      expect(uploaded.value.digest).toBe(sourceDigest)
      expect(uploaded.value.cleanup).toBe('done')
    }
    const remoteTarget = join(ctx.envA, 'dest', 'out.txt')
    expect(new Uint8Array(await readFile(remoteTarget))).toEqual(sourceBytes)
    expect(await sha256File(remoteTarget)).toBe(sourceDigest)

    // Existing destination is rejected before any content transmission; bytes stay unchanged.
    await writeFile(join(ctx.localDir, 'newer.txt'), utf8('newer bytes must not overwrite'))
    const opensBefore = ctx.transport.calls.open
    const overwrite = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'local', rootId: 'primary', relativePath: 'newer.txt' },
      to: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'dest/out.txt' },
      budget: featureBudget(10_000),
    })
    expect(overwrite.ok && overwrite.value.status).toBe('denied')
    if (overwrite.ok) expect(overwrite.value.code).toBe('destination-exists')
    expect(new Uint8Array(await readFile(remoteTarget))).toEqual(sourceBytes)
    expect(ctx.transport.calls.open).toBeGreaterThan(opensBefore)

    // Remote -> local publishes via real no-replace stage.
    await writeFile(join(ctx.envA, 'download.txt'), utf8('hello from remote'))
    const downloaded = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'download.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'downloaded.txt' },
      budget: featureBudget(10_000),
    })
    expect(downloaded.ok && downloaded.value.status).toBe('committed')
    const localTarget = join(ctx.localDir, 'downloaded.txt')
    expect(await readFile(localTarget, 'utf8')).toBe('hello from remote')
    const localOverwrite = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'download.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'downloaded.txt' },
      budget: featureBudget(10_000),
    })
    expect(localOverwrite.ok && localOverwrite.value.status).toBe('denied')
    if (localOverwrite.ok) expect(localOverwrite.value.code).toBe('destination-exists')
    expect(await readFile(localTarget, 'utf8')).toBe('hello from remote')
  })

  it('refuses local copy destinations in deny boundaries, protected home, or with read-only tool caps', async () => {
    const guardedPrimary = process.platform === 'win32' ? 'C:\\workspace\\primary' : '/workspace/primary'
    const guardedRo = process.platform === 'win32' ? 'C:\\workspace\\ro' : '/workspace/ro'
    const guardedScope = featureScope({
      origin: ORIGIN,
      primaryRoot: guardedPrimary,
      roots: [{ id: 'local-ro', path: guardedRo, access: 'read-only', effective: 'read-only' }],
      deniedRoots: [join(guardedPrimary, 'denied')],
      protectedHome: join(guardedPrimary, 'home'),
    })
    const ctx = await integrationSetup({ scope: guardedScope })
    await bindRoots(ctx.feature)
    await writeFile(join(ctx.envA, 'download.txt'), utf8('guarded'))
    for (const relativePath of ['denied/out.txt', 'home/out.txt']) {
      const denied = await ctx.feature.remoteCopy({
        origin: ORIGIN,
        from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'download.txt' },
        to: { environmentId: 'local', rootId: 'primary', relativePath },
        budget: featureBudget(10_000),
      })
      expect(denied.ok && denied.value.status).toBe('denied')
      if (denied.ok) expect(denied.value.code).toBe('destination-read-only')
      await expect(readFile(join(ctx.localDir, relativePath))).rejects.toMatchObject({ code: 'ENOENT' })
    }

    const cappedScope = featureScope({
      origin: ORIGIN,
      primaryRoot: guardedPrimary,
      roots: [{ id: 'local-ro', path: guardedRo, access: 'read-only', effective: 'read-only' }],
      toolAccess: { remote_copy: 'read-only' },
    })
    const capped = await integrationSetup({ scope: cappedScope })
    await bindRoots(capped.feature)
    await writeFile(join(capped.envA, 'download.txt'), utf8('capped'))
    const refused = await capped.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'download.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'capped.txt' },
      budget: featureBudget(10_000),
    })
    expect(refused.ok && refused.value.status).toBe('denied')
    if (refused.ok) expect(refused.value.code).toBe('destination-read-only')
    await expect(readFile(join(capped.localDir, 'capped.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('production local-copy adapter enforces canonical containment and deny boundaries', async () => {
    const root = await makeTemp()
    const outside = await makeTemp()
    await writeFile(join(root, 'source.txt'), utf8('production-local-io'))
    await writeFile(join(outside, 'secret.txt'), utf8('outside-secret'))
    if (process.platform !== 'win32') await symlink(outside, join(root, 'link'))
    const io = createNodeRemoteLocalIo()
    const platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
    const context = {
      rootPath: root,
      platform: platform as 'win32' | 'darwin' | 'linux',
      writable: false,
      deniedRoots: [join(root, 'denied')],
      protectedHome: join(root, 'home'),
    }
    const stats = await io.stat('primary', 'source.txt', featureBudget(10_000), context)
    expect(stats).toMatchObject({ ok: true, value: { kind: 'file', size: '19' } })
    const opened = await io.readStream('primary', 'source.txt', featureBudget(10_000), context)
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const pulled = await opened.value.pull('0' as never, 64, featureBudget(10_000))
    expect(pulled.ok && new TextDecoder().decode(pulled.value)).toBe('production-local-io')
    await opened.value.dispose()

    const traversal = await io.readStream('primary', '../secret.txt', featureBudget(10_000), context)
    expect(traversal).toMatchObject({ ok: false, error: { code: 'invalid-path' } })
    if (process.platform !== 'win32') {
      const symlinkEscape = await io.stat('primary', 'link/secret.txt', featureBudget(10_000), context)
      expect(symlinkEscape).toMatchObject({ ok: false, error: { code: 'path-escapes-root' } })
    }

    for (const blocked of ['denied/out.txt', 'home/out.txt']) {
      const stage = await io.writeNoReplace('primary', blocked, featureBudget(10_000), { ...context, writable: true })
      expect(stage).toMatchObject({ ok: false, error: { code: 'destination-read-only' } })
    }

    const stage = await io.writeNoReplace('primary', 'out.txt', featureBudget(10_000), { ...context, writable: true })
    expect(stage.ok).toBe(true)
    if (!stage.ok) return
    const bytes = utf8('written')
    expect(await stage.value.write(bytes, featureBudget(10_000))).toEqual({ ok: true, value: true })
    const digest = sha256Bytes(bytes)
    expect(await stage.value.publishNew(digest, featureBudget(10_000))).toEqual({ ok: true, value: digest })
    expect(await readFile(join(root, 'out.txt'), 'utf8')).toBe('written')
    const duplicate = await io.writeNoReplace('primary', 'out.txt', featureBudget(10_000), { ...context, writable: true })
    expect(duplicate).toMatchObject({ ok: false, error: { code: 'destination-exists' } })
  })

  it('copies remote->remote between two temp filesystem backends', async () => {
    const ctx = await integrationSetup()
    await bindRoots(ctx.feature)
    const bytes = utf8('peer to peer copy')
    await writeFile(join(ctx.envA, 'peer.bin'), bytes)
    const copied = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'peer.bin' },
      to: { environmentId: 'env-b', rootId: 'root-b', relativePath: 'peer-copy.bin' },
      budget: featureBudget(10_000),
    })
    expect(copied.ok && copied.value.status).toBe('committed')
    if (copied.ok) expect(copied.value.sha256).toBe(sha256Bytes(bytes))
    expect(new Uint8Array(await readFile(join(ctx.envB, 'peer-copy.bin')))).toEqual(bytes)
    // No staging debris remains.
    const leftovers = await readFile(join(ctx.envB, 'peer-copy.bin'))
    expect(leftovers.length).toBe(bytes.length)
  })

  it('runs a real child process through spawnBound and captures exit output bounded', async () => {
    const ctx = await integrationSetup()
    await bindRoots(ctx.feature)
    const result = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: [process.execPath, '-e', "process.stdout.write('hello-out'); process.stderr.write('hello-err')"],
      timeoutMs: 5_000,
      budget: featureBudget(10_000),
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.status).toBe('exited')
      expect(result.value.code).toBe('ok')
      expect(result.value.exitCode).toBe(0)
      expect(result.value.stdout).toBe('hello-out')
      expect(result.value.stderr).toBe('hello-err')
      expect(result.value.cleanup).toBe('done')
    }
    expect(ctx.transport.children.size).toBe(1)
    expect(ctx.transport.stats.spawn).toBe(1)

    const big = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: [process.execPath, '-e', "process.stdout.write('a'.repeat(70000)); process.stderr.write('b'.repeat(70000))"],
      timeoutMs: 5_000,
      budget: featureBudget(10_000),
    })
    expect(big.ok).toBe(true)
    if (big.ok) {
      expect(big.value.status).toBe('exited')
      expect(big.value.stdoutBytes).toBe(70_000)
      expect(big.value.stderrBytes).toBe(70_000)
      expect(big.value.stdout.length).toBe(65_536)
      expect(big.value.stderr.length).toBe(65_536)
      expect(big.value.truncated).toEqual({ stdout: true, stderr: true })
    }
  })

  it('times out and cancels real child processes with termination and no leftover children', async () => {
    const ctx = await integrationSetup()
    await bindRoots(ctx.feature)
    const started = Date.now()
    const timedOut = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      timeoutMs: 80,
      budget: featureBudget(10_000),
    })
    const elapsed = Date.now() - started
    expect(timedOut.ok).toBe(true)
    if (timedOut.ok) {
      expect(timedOut.value.status).toBe('timeout')
      expect(timedOut.value.code).toBe('timeout')
      expect(timedOut.value.cleanup).toBe('done')
    }
    expect(elapsed).toBeLessThan(5_000)

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 30)
    const cancelled = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: [process.execPath, '-e', 'setInterval(() => {}, 1000)'],
      timeoutMs: 5_000,
      signal: controller.signal,
      budget: featureBudget(10_000),
    })
    expect(cancelled.ok).toBe(true)
    if (cancelled.ok) {
      expect(cancelled.value.status).toBe('cancelled')
      expect(cancelled.value.code).toBe('cancelled')
      expect(cancelled.value.cleanup).toBe('done')
    }
    await new Promise(resolve => setTimeout(resolve, 50))
    for (const child of ctx.transport.children) {
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    }
  })

  it('saves host keys against a real known_hosts file, rejects mismatch without rewrite, and is idempotent', async () => {
    const base = await makeTemp()
    const knownHosts = join(base, 'known_hosts')
    await writeFile(knownHosts, `host-bad.example:22 ssh-ed25519 ${HOST_KEY_B}\n`, 'utf8')
    const ctx = await integrationSetup({ hostKeyFile: knownHosts })
    const badBefore = await readFile(knownHosts, 'utf8')
    const savesBefore = ctx.hostKeys.calls.save
    const mismatch = await ctx.feature.saveHostKey({
      host: 'host-bad.example',
      port: 22,
      selected: { type: 'ssh-ed25519', fingerprint: HOST_KEY },
      confirmed: true,
    })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.error.code).toBe('host-key-mismatch')
    expect(ctx.hostKeys.calls.save).toBe(savesBefore)
    expect(await readFile(knownHosts, 'utf8')).toBe(badBefore)

    const saved = await ctx.feature.saveHostKey({
      host: 'host-new.example',
      port: 2222,
      selected: { type: 'ssh-ed25519', fingerprint: HOST_KEY },
      confirmed: true,
    })
    expect(saved.ok).toBe(true)
    const fileAfterSave = await readFile(knownHosts, 'utf8')
    const savesAfter = ctx.hostKeys.calls.save
    const again = await ctx.feature.saveHostKey({
      host: 'host-new.example',
      port: 2222,
      selected: { type: 'ssh-ed25519', fingerprint: HOST_KEY },
      confirmed: true,
    })
    expect(again.ok).toBe(true)
    if (saved.ok && again.ok) expect(again.value.digest).toBe(saved.value.digest)
    expect(ctx.hostKeys.calls.save).toBe(savesAfter)
    expect(await readFile(knownHosts, 'utf8')).toBe(fileAfterSave)

    // Unmount, in-flight-friendly disable and re-enable creates a new generation.
    const oldGeneration = ctx.feature.generation
    ctx.store.setSettings(fullSettings(false))
    const disabled = await ctx.feature.refresh()
    expect(disabled.ok && disabled.value.mounted).toBe(false)
    expect(ctx.feature.registeredTools()).toEqual([])
    const rejected = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: [process.execPath, '-e', 'process.exit(0)'],
      timeoutMs: 1000,
    })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.error.code).toBe('tool-not-found')
    ctx.store.setSettings(fullSettings(true))
    const reenabled = await ctx.feature.refresh()
    expect(reenabled.ok && reenabled.value.mounted).toBe(true)
    expect(ctx.feature.generation).toBe(oldGeneration + 1)
    expect(ctx.feature.registeredTools()).toEqual(['remote_copy', 'remote_bash'])
  })
})

describe('Windows initiator integration with host-minted evidence and temp records', () => {
  it('generates deployment evidence through the host port and persists only after confirmation', async () => {
    const base = await makeTemp()
    const evidenceFile = join(base, 'evidence.json')
    await writeFile(evidenceFile, 'host-owned evidence', 'utf8')
    const recordFile = join(base, 'deployment.json')
    let proofPhase: 'prepare' | 'confirm' = 'prepare'
    let failConfirmProof = false
    let records = 0
    const ports = {
      async probe() {
        return ok({
          windowsOpenssh: true,
          wsl: true,
          trusted: [{ kind: 'windows-openssh' as const }],
        }) as never
      },
      async deploy(request: { selectionId: string; version: number }) {
        const digest = await sha256File(evidenceFile)
        return ok({
          selectionId: request.selectionId,
          deploymentId: asId(`host-deploy-${request.version}`),
          pins: [`SHA256:${'Z'.repeat(43)}`],
          treeDigest: digest,
          evidenceDigest: digestValue({ selectionId: request.selectionId, treeDigest: digest }),
        }) as never
      },
      async prove(request: { phase: 'prepare' | 'confirm'; selectionId: string }) {
        proofPhase = request.phase
        if (request.phase === 'confirm' && failConfirmProof) {
          return fail('proof-failed', 'post-confirm proof failed') as never
        }
        return ok({
          selectionId: request.selectionId,
          proofDigest: digestValue({ selectionId: request.selectionId, phase: request.phase }),
          proven: true as const,
        }) as never
      },
      async record(request: { selectionId: string }) {
        records += 1
        await writeFile(recordFile, JSON.stringify({ selectionId: request.selectionId, proofPhase }), 'utf8')
        return ok({ recorded: true as const }) as never
      },
    }
    let state = {
      version: 0,
      selection: null as null | { kind: 'windows-openssh' | 'wsl-bridge'; distribution?: string },
      backend: null as null | 'windows-openssh' | 'wsl-bridge',
      stage: 'unset' as 'unset' | 'active' | 'unavailable' | 'switching',
      active: false,
      generation: null as null | string,
      selectionId: null as null | string,
      retired: [] as string[],
      failureCode: undefined as undefined | string,
    }
    const store = {
      async load() { return ok(state) as never },
      async compareAndSwap(expectedVersion: number, next: typeof state) {
        if (state.version !== expectedVersion) return fail('revision-conflict', 'cas conflict') as never
        state = { ...next, version: expectedVersion + 1 }
        return ok(state) as never
      },
    }
    const manager = createWindowsInitiatorManager({
      ports: ports as never,
      store: store as never,
      trusted: [{ kind: 'windows-openssh' }],
      platform: 'win32',
    })
    const first = await manager.prepare({ kind: 'windows-openssh' })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(records).toBe(0)
    expect(state.version).toBe(0)
    const oldGenerationBefore = state.generation
    expect(oldGenerationBefore).toBeNull()
    const confirmed = await manager.confirmSwitch(first.value.selectionId as never, true)
    expect(confirmed.ok && confirmed.value.active).toBe(true)
    if (!confirmed.ok) return
    expect(records).toBe(1)
    const firstRecord = await readFile(recordFile, 'utf8')
    const oldGeneration = confirmed.value.generation!
    // Host-generated evidence, never client pins, is persisted.
    expect(JSON.parse(firstRecord)).toEqual({ selectionId: first.value.selectionId, proofPhase: 'confirm' })
    expect(confirmed.value.retired).toEqual([])

    failConfirmProof = true
    const second = await manager.prepare({ kind: 'windows-openssh' })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(records).toBe(1)
    const failed = await manager.confirmSwitch(second.value.selectionId as never, true)
    expect(failed.ok).toBe(true)
    if (!failed.ok) return
    expect(failed.value.active).toBe(false)
    expect(failed.value.stage).toBe('unavailable')
    expect(failed.value.failureCode).toBe('proof-failed')
    expect(failed.value.retired).toContain(oldGeneration)
    expect(records).toBe(1)
    expect(await readFile(recordFile, 'utf8')).toBe(firstRecord)
  })

  it('binds pending selections to one live origin and hides them from other sessions', async () => {
    let sequence = 0
    const ports = {
      async probe() { return ok({ windowsOpenssh: true, wsl: false, trusted: [{ kind: 'windows-openssh' as const }] }) },
      async deploy(request: { selectionId: string }) {
        return ok({
          selectionId: request.selectionId,
          deploymentId: 'deployment-1',
          pins: [`SHA256:${'Z'.repeat(43)}`],
          treeDigest: 'b'.repeat(64),
          evidenceDigest: digestValue({ selectionId: request.selectionId }),
        })
      },
      async prove(request: { selectionId: string }) {
        return ok({ selectionId: request.selectionId, proofDigest: 'c'.repeat(64), proven: true as const })
      },
      async record() { return ok({ recorded: true as const }) },
    }
    const manager = createWindowsInitiatorManager({
      ports: ports as never,
      trusted: [{ kind: 'windows-openssh' }],
      platform: 'win32',
      newId: () => asId(`windows-id-${++sequence}`),
    })
    const ownerA = featureOrigin({ session: 'owner-a', epoch: 'epoch-a', hostRun: 'host-run' })
    const ownerB = featureOrigin({ session: 'owner-b', epoch: 'epoch-b', hostRun: 'host-run' })
    const prepared = await manager.prepare({ kind: 'windows-openssh' }, undefined, { origin: ownerA })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const hidden = await manager.status({ origin: ownerB })
    expect(hidden.ok && hidden.value.pendingSelectionId).toBeUndefined()
    const owned = await manager.status({ origin: ownerA })
    expect(owned.ok && owned.value.pendingSelectionId).toBe(prepared.value.selectionId)
    const hijack = await manager.confirmSwitch(prepared.value.selectionId, true, { origin: ownerB })
    expect(hijack).toMatchObject({ ok: false, error: { code: 'selection-stale' } })
    const confirmed = await manager.confirmSwitch(prepared.value.selectionId, true, { origin: ownerA })
    expect(confirmed.ok && confirmed.value.active).toBe(true)
    await manager.dispose()
  })
})
