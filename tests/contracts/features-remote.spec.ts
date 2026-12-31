import { createEnhancedProviders } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import { createInitialSettings } from '@dsh-plugin-multi-root-workspace/hosts/settings'
import { createFeatureComposition } from '../../packages/distribution/src/internal/feature-composition.ts'
import { requireFeatureAdmission } from '../../packages/distribution/src/internal/feature-gate.ts'
import { managedFiles } from '../../packages/distribution/src/internal/managed-files.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { privateRemoteReads } from '../../packages/distribution/src/internal/managed-remote-files.ts'
import { setImmediate as tick } from 'node:timers/promises'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { fixture as sshFixture } from '../support/managed-ssh-fixture.ts'
import * as sshHost from '../../packages/distribution/src/internal/managed-ssh.ts'
import { rootOriginOf } from '../../src/production/root-gate.ts'
import { classifyFilesError, createFilesFeature } from '../../packages/features/src/files.ts'
import { createRemoteFilesBridge } from '../../packages/distribution/src/internal/feature-adapters.ts'
import {
  createWindowsInitiatorManager,
  createRemoteFeature,
  isSshReleaseSupported,
  isSshSupportSuffix,
  mapRemoteFailure,
  parseRemoteManagementRequest,
  parseRemoteManifest,
  parseRemoteToolArguments,
  REMOTE_ERROR_MAP,
  REMOTE_HOST_KEY_SCAN_LIMIT,
  REMOTE_LIMITS,
  REMOTE_TOOL_NAMES,
  remoteFilesOptInsFor,
  sanitizeRemoteFailure,
  validateRemotePath,
  type RemoteAuthorizationGrant,
  type RemoteConnectionRecord,
  type RemoteHostKeyCandidate,
  type RemoteHostKeyPort,
  type RemoteHostKeyRecord,
  type RemoteLocalIoPort,
  type RemoteProcessExit,
  type RemoteSettings,
  type RemoteSettingsStore,
  type RemoteSpawnHandle,
  type RemoteSpawnRequest,
  type RemoteStoredState,
  type RemoteTransportCapabilities,
  type RemoteTransportEndpoint,
  type RemoteTransportHandle,
  type RemoteTransportPort,
  type RemoteTransportStage,
  type RemoteTransportStat,
  type RemoteTransportStream,
  type RemoteVerifiedTarget,
  type RemoteWindowsBinding,
} from '../../packages/features/src/remote.ts'
import { digestBytes, digestValue, type FeatureGate } from '../../packages/features/src/internal/contracts.ts'
import { fail, ok, type RemoteGrantRecord } from '../../packages/application/src/ports.ts'
import {
  asId,
  asU64,
  createTestFeatureGate,
  denialCode,
  featureBudget,
  featureOrigin,
  featureScope,
} from '../support/feature-fixtures.ts'
import { SUPPORTED_DSH_RELEASES, SUPPORTED_SSH_RELEASES } from '../../src/compat/dsh-version.ts'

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
const RELEASE = '0.2.3-alpha.4'

function fullSettings(overrides: Record<string, unknown> = {}): RemoteSettings {
  return {
    enabled: true,
    riskConfirmed: true,
    mode: 'personal',
    sshRelease: RELEASE,
    supportedSshReleases: SSH_RELEASES,
    supportedDshReleases: DSH_RELEASES,
    packages: PACKAGES,
    platform: 'linux',
    supportedPlatforms: ['linux', 'darwin'],
    providerBrand: BRAND,
    expectedProviderBrand: BRAND,
    controlPlaneReady: true,
    deploymentVerified: true,
    ...overrides,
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
    stdoutLimit: 64 * 1024,
    stderrLimit: 64 * 1024,
    terminateGraceMs: 500,
  },
  transfer: { maxBytes: 1024 * 1024, timeoutMs: 5_000 },
  credentialIsolation: 'unattested',
}

const ENV_B = {
  ...ENV_A,
  environmentId: 'env-b',
  account: 'bob',
  hostKey: HOST_KEY,
  namespace: 'ns-b',
  connection: { host: 'host-b.example', port: 22, nodePath: '/bin/node', helperPath: '/srv/helper.js' },
}

function bindingA(overrides: Record<string, unknown> = {}) {
  return {
    primary: '/workspace/primary',
    environmentId: 'env-a',
    rootId: 'root-a',
    path: '/srv/a',
    directoryListing: 'stable-path',
    filePreview: 'stable-path',
    fileSearch: 'stable-path',
    fileDownload: 'stable-path',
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

function manifestRaw(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    configVersion: 'cfg-1',
    environments: [ENV_A, ENV_B],
    bindings: [bindingA(), bindingB()],
    revocations: [],
    ...overrides,
  }
}

function hostKeyRecord(host: string, port: number, fingerprint: string, type = 'ssh-ed25519'): RemoteHostKeyRecord {
  return {
    host,
    port,
    type,
    fingerprint,
    digest: digestValue({ host, port, type, fingerprint }),
  }
}

function connectionRecord(environmentId: string, host: string, key = HOST_KEY): RemoteConnectionRecord {
  return {
    connectionId: asId(`conn-${environmentId}`),
    environmentId,
    host,
    port: 22,
    user: environmentId === 'env-b' ? 'bob' : 'alice',
    platform: 'linux',
    hostKeyFingerprint: key,
    credentialRef: `cred-${environmentId}`,
  }
}

type FakeStore = RemoteSettingsStore & {
  readonly state: RemoteStoredState
  setSettings(settings: RemoteSettings): void
  replaceGrants(grants: readonly RemoteAuthorizationGrant[]): void
  updates: number
}

function createStore(initial: Partial<RemoteStoredState> = {}): FakeStore {
  let state: RemoteStoredState = {
    settings: initial.settings ?? {},
    connections: initial.connections ?? [],
    hostKeys: initial.hostKeys ?? [],
    grants: initial.grants ?? [],
  }
  const store: FakeStore = {
    get state() { return state },
    updates: 0,
    setSettings(settings) { state = { ...state, settings } },
    replaceGrants(grants) { state = { ...state, grants } },
    async load() { return { ok: true, value: state } },
    async update(mutator) {
      store.updates += 1
      const result = mutator(state)
      if (!result.ok) return result
      state = result.value
      return { ok: true, value: state }
    },
  }
  return store
}

type FakeHostKeys = {
  port: RemoteHostKeyPort
  calls: { scan: Array<{ host: string; port: number }>; currentPin: number; save: RemoteHostKeyCandidate[]; parse: number }
  setPin(host: string, port: number, pin: string | undefined, parsed?: readonly RemoteHostKeyCandidate[]): void
  setScanResult(result: () => Promise<ReturnType<typeof ok<readonly RemoteHostKeyCandidate[]>>>): void
  setCurrentPinResult(result: () => Promise<ReturnType<typeof ok<string | undefined>>>): void
}

function createHostKeys(): FakeHostKeys {
  const pins = new Map<string, string | undefined>()
  const parsed = new Map<string, readonly RemoteHostKeyCandidate[]>()
  const key = (host: string, port: number) => `${host}:${port}`
  const calls = { scan: [] as Array<{ host: string; port: number }>, currentPin: 0, save: [] as RemoteHostKeyCandidate[], parse: 0 }
  let scanResult: (() => Promise<ReturnType<typeof ok<readonly RemoteHostKeyCandidate[]>>>) | undefined
  let currentPinResult: (() => Promise<ReturnType<typeof ok<string | undefined>>>) | undefined
  const setPin = (host: string, port: number, pin: string | undefined, candidates?: readonly RemoteHostKeyCandidate[]): void => {
    pins.set(key(host, port), pin)
    if (pin !== undefined) parsed.set(pin, candidates ?? [{ type: 'ssh-ed25519', fingerprint: HOST_KEY }])
  }
  setPin('host-a.example', 22, `pin:${HOST_KEY}`, [{ type: 'ssh-ed25519', fingerprint: HOST_KEY }])
  setPin('host-b.example', 22, `pin:${HOST_KEY}`, [{ type: 'ssh-ed25519', fingerprint: HOST_KEY }])
  const port: RemoteHostKeyPort = {
    async scanCandidates(host, port) {
      calls.scan.push({ host, port })
      if (scanResult !== undefined) return await scanResult()
      return ok([{ type: 'ssh-ed25519', fingerprint: HOST_KEY }])
    },
    parseKnownHosts(pin) {
      calls.parse += 1
      const exact = parsed.get(pin)
      if (exact !== undefined) return ok(exact)
      if (pin.startsWith('pin:')) return ok([{ type: 'ssh-ed25519', fingerprint: pin.slice(4) }])
      return ok([])
    },
    async saveKnownHosts(host, portNumber, selected) {
      calls.save.push(selected)
      setPin(host, portNumber, `pin:${selected.fingerprint}`, [selected])
      return ok(true)
    },
    async currentPin(host, portNumber) {
      calls.currentPin += 1
      if (currentPinResult !== undefined) return await currentPinResult()
      return ok(pins.get(key(host, portNumber)))
    },
  }
  return {
    port,
    calls,
    setPin,
    setScanResult(result) { scanResult = result },
    setCurrentPinResult(result) { currentPinResult = result },
  }
}

type FakeTransportConfig = {
  capabilities?: (environmentId: string) => Promise<ReturnType<typeof ok<RemoteTransportCapabilities>>>
  open?: (endpoint: RemoteTransportEndpoint) => Promise<ReturnType<typeof ok<RemoteTransportHandle>>>
  probe?: (environmentId: string, rootId: string, path: string) => Promise<ReturnType<typeof ok<RemoteVerifiedTarget>>>
  stat?: (environmentId: string, path: string) => Promise<ReturnType<typeof ok<RemoteTransportStat>>>
  read?: (environmentId: string, path: string, purpose: 'preview' | 'search' | 'download' | 'copy') => Promise<ReturnType<typeof ok<RemoteTransportStream>>>
  stage?: (environmentId: string, path: string) => Promise<ReturnType<typeof ok<RemoteTransportStage>>>
  publish?: (environmentId: string, path: string, stageId: ReturnType<typeof asId>, digest: ReturnType<typeof digestValue>) => Promise<ReturnType<typeof ok<ReturnType<typeof digestValue>>>>
  spawn?: (request: RemoteSpawnRequest, environmentId: string) => Promise<ReturnType<typeof ok<RemoteSpawnHandle>>>
}

function defaultCapabilities(): RemoteTransportCapabilities {
  return {
    read: true,
    write: true,
    list: true,
    publishNew: true,
    verifyDigest: true,
    exec: true,
    'sftp-search-v1': true,
    'sftp-download-v1': true,
    'sftp-binary-v1': true,
  }
}

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

function streamFromBytes(bytes: Uint8Array): RemoteTransportStream {
  let disposed = 0
  return {
    async pull(offset, limit) {
      const start = Number(offset)
      if (!Number.isFinite(start) || start >= bytes.length) return ok(new Uint8Array(0))
      return ok(bytes.slice(start, start + Math.max(1, limit)))
    },
    async finish() {
      return ok({ size: asU64(String(bytes.length)), sha256: digestBytes(bytes) })
    },
    async dispose() { disposed += 1; void disposed },
  }
}

type FakeTransport = {
  port: RemoteTransportPort
  calls: {
    open: RemoteTransportEndpoint[]
    close: number
    capabilities: number
    probe: number
    stat: number
    read: number
    stage: number
    publish: number
    spawn: RemoteSpawnRequest[]
    pinHost: number
  }
  opened: number
  disposedHandles: number
}

function createTransport(config: FakeTransportConfig = {}): FakeTransport {
  const calls: FakeTransport['calls'] = {
    open: [],
    close: 0,
    capabilities: 0,
    probe: 0,
    stat: 0,
    read: 0,
    stage: 0,
    publish: 0,
    spawn: [],
    pinHost: 0,
  }
  const owners = new Map<string, { environmentId: string; rootId: string; path: string }>()
  let handleSeq = 0
  let disposedHandles = 0
  const transport: FakeTransport['port'] = {
    async capabilities() {
      calls.capabilities += 1
      if (config.capabilities !== undefined) return await config.capabilities('env-a')
      return ok(defaultCapabilities())
    },
    async pinHost() {
      calls.pinHost += 1
      return ok([{ type: 'ssh-ed25519', fingerprint: HOST_KEY }])
    },
    async open(endpoint) {
      calls.open.push(endpoint)
      if (config.open !== undefined) return await config.open(endpoint)
      handleSeq += 1
      const handleId = `handle-${handleSeq}`
      owners.set(handleId, { environmentId: endpoint.environmentId, rootId: endpoint.rootId, path: endpoint.path })
      return ok({
        handle: handleId as never,
        async dispose() { disposedHandles += 1 },
      })
    },
    async probe(handle, path) {
      calls.probe += 1
      const owner = owners.get(String(handle))
      const environmentId = owner?.environmentId ?? 'env-a'
      const rootId = owner?.rootId ?? 'root-a'
      if (config.probe !== undefined) return await config.probe(environmentId, rootId, path)
      return ok({ kind: 'object', value: 'fixture:' + path })
    },
    async stat(handle, path) {
      calls.stat += 1
      const owner = owners.get(String(handle))
      if (config.stat !== undefined) return await config.stat(owner?.environmentId ?? 'env-a', path)
      if (path.includes('dest')) return ok({ kind: 'absent', size: asU64('0') })
      return ok({ kind: 'file', size: asU64('5') })
    },
    async list() { return ok([]) },
    async read(handle, path, purpose) {
      calls.read += 1
      const owner = owners.get(String(handle))
      if (config.read !== undefined) return await config.read(owner?.environmentId ?? 'env-a', path, purpose)
      return ok(streamFromBytes(bytesOf('hello')))
    },
    async stage(handle, path) {
      calls.stage += 1
      const owner = owners.get(String(handle))
      if (config.stage !== undefined) return await config.stage(owner?.environmentId ?? 'env-a', path)
      const chunks: Uint8Array[] = []
      let cleaned = 0
      return ok({
        stageId: asId(`stage-${calls.stage}`),
        async write(chunk) { chunks.push(chunk.slice()); return ok(true) },
        async cleanup() { cleaned += 1; void chunks; void cleaned },
        async dispose() {},
      })
    },
    async publishNew(handle, stageId, digest) {
      calls.publish += 1
      const owner = owners.get(String(handle))
      if (config.publish !== undefined) return await config.publish(owner?.environmentId ?? 'env-a', '', stageId, digest)
      return ok(digest)
    },
    async spawnBound(_handle, request) {
      calls.spawn.push(request)
      if (config.spawn !== undefined) return await config.spawn(request, 'env-a')
      return ok(immediateSpawnHandle(request.callId))
    },
    async close() { calls.close += 1 },
  }
  return {
    port: transport,
    calls,
    get opened() { return handleSeq },
    get disposedHandles() { return disposedHandles },
  }
}

type SpawnHandleOptions = {
  reconcileId?: string
  exitCode?: number | null
  signal?: string | null
  chunks?: readonly { stream: 'stdout' | 'stderr'; chunk: Uint8Array }[]
  exitResult?: Promise<{ ok: true; value: RemoteProcessExit } | { ok: false; error: { code: string; message: string } }>
  terminateResolvesExit?: boolean
  onTerminate?: () => void
  waitForExitResult?: boolean
}

function createSpawnHandle(callId: ReturnType<typeof asId>, options: SpawnHandleOptions = {}) {
  const reconcileId = (options.reconcileId ?? `reconcile-${String(callId)}`) as never
  let listener: ((stream: 'stdout' | 'stderr', chunk: Uint8Array) => void) | undefined
  const queue: Array<{ stream: 'stdout' | 'stderr'; chunk: Uint8Array }> = []
  let exitedResolve!: (result: { ok: true; value: RemoteProcessExit } | { ok: false; error: { code: string; message: string } }) => void
  const exitedPromise = new Promise<{ ok: true; value: RemoteProcessExit } | { ok: false; error: { code: string; message: string } }>(resolve => { exitedResolve = resolve })
  let exited = false
  let terminated = 0
  let disposed = 0
  const emit = (stream: 'stdout' | 'stderr', chunk: Uint8Array): void => {
    if (listener !== undefined) listener(stream, chunk)
    else queue.push({ stream, chunk })
  }
  const complete = (result: { ok: true; value: RemoteProcessExit } | { ok: false; error: { code: string; message: string } }): void => {
    if (exited) return
    exited = true
    exitedResolve(result)
  }
  const handle: RemoteSpawnHandle = {
    callId,
    reconcileId,
    started: Promise.resolve(ok(true)),
    exited: options.exitResult ?? exitedPromise,
    onOutput(cb) {
      listener = cb
      for (const entry of queue.splice(0)) cb(entry.stream, entry.chunk)
      return () => { listener = undefined }
    },
    terminate() {
      terminated += 1
      options.onTerminate?.()
      if (options.terminateResolvesExit === true) {
        complete({ ok: true, value: { exitCode: null, signal: 'SIGTERM' } })
      }
    },
    async waitForExit() {
      return options.waitForExitResult ?? (options.terminateResolvesExit === true || (options.exitResult !== undefined))
    },
    async dispose() { disposed += 1; void disposed },
  }
  if (options.exitResult === undefined) {
    queueMicrotask(() => {
      for (const entry of options.chunks ?? []) emit(entry.stream, entry.chunk)
      if (options.terminateResolvesExit !== true) {
        complete({ ok: true, value: { exitCode: options.exitCode ?? 0, signal: options.signal ?? null } })
      }
    })
  }
  return { handle, emit, complete, get terminated() { return terminated }, get disposed() { return disposed } }
}

function immediateSpawnHandle(callId: ReturnType<typeof asId>): RemoteSpawnHandle {
  return createSpawnHandle(callId, { exitCode: 0 }).handle
}

function setup(options: {
  settings?: RemoteSettings
  grants?: Parameters<typeof createRemoteFeature>[0]['grants']
  manifest?: unknown
  store?: FakeStore
  hostKeys?: FakeHostKeys
  transport?: FakeTransport
  gate?: FeatureGate
  scope?: ReturnType<typeof featureScope>
  localIo?: RemoteLocalIoPort
  copyConcurrency?: number
  windowsBinding?: NonNullable<Parameters<typeof createRemoteFeature>[0]['windowsBinding']>
} = {}) {
  const store = options.store ?? createStore({
    settings: options.settings ?? fullSettings(),
    connections: [connectionRecord('env-a', 'host-a.example'), connectionRecord('env-b', 'host-b.example')],
    hostKeys: [
      hostKeyRecord('host-a.example', 22, HOST_KEY),
      hostKeyRecord('host-b.example', 22, HOST_KEY),
    ],
  })
  const hostKeys = options.hostKeys ?? createHostKeys()
  const transport = options.transport ?? createTransport()
  const baseScope = options.scope ?? featureScope({ origin: ORIGIN, roots: [{ id: 'local-ro', path: '/workspace/ro', access: 'read-only', effective: 'read-only' }] })
  const baseGate = createTestFeatureGate(baseScope)
  const gate = options.gate ?? baseGate
  const feature: ReturnType<typeof createRemoteFeature> = createRemoteFeature({
    store,
    transport: transport.port,
    hostKeys: hostKeys.port,
    gate,
    manifest: options.manifest ?? manifestRaw(),
    ...(options.grants ? { grants: options.grants } : {}),
    ...(options.localIo === undefined ? {} : { localIo: options.localIo }),
    ...(options.copyConcurrency === undefined ? {} : { copyConcurrency: options.copyConcurrency }),
    ...(options.windowsBinding === undefined ? {} : { windowsBinding: options.windowsBinding }),
  })
  return { feature, store, hostKeys, transport, gate, baseGate, scope: baseScope }
}

async function mountedSetup(options: Parameters<typeof setup>[0] = {}) {
  const context = setup(options)
  const refreshed = await context.feature.refresh()
  if (!refreshed.ok) throw new Error(`refresh failed: ${refreshed.error.code}`)
  expect(refreshed.value.mounted).toBe(!options.grants?.filesOnlyCurrent)
  return { ...context, decision: refreshed.value }
}


async function bindA(context: Awaited<ReturnType<typeof mountedSetup>>, overrides: Record<string, unknown> = {}) {
  const result = await context.feature.bindRoot({
    origin: ORIGIN,
    environmentId: 'env-a',
    rootId: 'root-a',
    path: '/srv/a',
    actions: ['read', 'write', 'exec'],
    optIns: {
      directoryListing: 'stable-path',
      filePreview: 'stable-path',
      fileSearch: 'stable-path',
      fileDownload: 'stable-path',
    },
    ...overrides,
  } as never)
  if (!result.ok) throw new Error(`bind failed: ${result.error.code}`)
  return result.value
}


describe('remote settings, mount gate and compatibility', () => {
  it('rejects host key scans and saves before I/O while the Windows backend is unavailable', async () => {
    const ctx = setup({ windowsBinding: async () => ok({ state: 'unavailable' }) })
    expect(await ctx.feature.refresh()).toMatchObject({
      ok: true, value: { mounted: false, tools: [], code: 'windows-initiator-unavailable' },
    })
    const target = { host: 'host-a.example', port: 22 }
    const denied = { ok: false, error: { code: 'windows-initiator-unavailable' } }
    expect(await ctx.feature.scanHostKeys(target)).toMatchObject(denied)
    expect(await ctx.feature.saveHostKey({
      ...target, selected: { type: 'ssh-ed25519', fingerprint: HOST_KEY }, confirmed: true,
    })).toMatchObject(denied)
    expect(ctx.hostKeys.calls.scan).toHaveLength(0)
    expect(ctx.hostKeys.calls.save).toHaveLength(0)
  })

  it('binds saved connections and remote operations to the active Windows backend generation', async () => {
    let binding: RemoteWindowsBinding = {
      state: 'active', backend: 'windows-openssh', generation: asId('windows-gen-1'),
    }
    const context = await mountedSetup({ windowsBinding: async () => ok(binding) })
    const saved = await context.feature.manage('connection.save', {
      channel: '/multi-root-workspace-ssh-settings',
      protected: true,
      connection: {
        environmentId: 'env-a',
        host: 'host-a.example',
        port: 22,
        user: 'alice',
        platform: 'linux',
        hostKeyFingerprint: HOST_KEY,
        credentialRef: 'cred-a',
        connectionId: 'conn-env-a',
      },
    })
    expect(saved.ok, saved.ok ? '' : saved.error.message).toBe(true)
    if (saved.ok) {
      expect(saved.value).toMatchObject({ initiator: { backend: 'windows-openssh', generation: 'windows-gen-1' } })
    }
    await bindA(context)
    const openedBefore = context.transport.calls.open.length
    const first = await context.feature.remoteBash({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', argv: ['/bin/echo', 'first'], timeoutMs: 500,
    })
    expect(first.ok, first.ok ? '' : first.error.message).toBe(true)
    expect(context.transport.calls.open.length).toBeGreaterThan(openedBefore)

    binding = { state: 'active', backend: 'windows-openssh', generation: asId('windows-gen-2') }
    const openedAfterSwitch = context.transport.calls.open.length
    const afterSwitch = await context.feature.remoteBash({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', argv: ['/bin/echo', 'second'], timeoutMs: 500,
    })
    expect(afterSwitch.ok).toBe(false)
    if (!afterSwitch.ok) expect(afterSwitch.error.code).toBe('endpoint-withheld')
    expect(context.transport.calls.open.length).toBe(openedAfterSwitch)

    const connectionSave = (credentialRef: string) => context.feature.manage('connection.save', {
      channel: '/multi-root-workspace-ssh-settings',
      protected: true,
      connection: {
        environmentId: 'env-a', host: 'host-a.example', port: 22, user: 'alice', platform: 'linux',
        hostKeyFingerprint: HOST_KEY, credentialRef, connectionId: 'conn-env-a',
      },
    })
    const copyRequest = {
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'a.txt' },
      to: { environmentId: 'env-b', rootId: 'root-b', relativePath: 'b.txt' },
    }

    binding = { state: 'switching' }
    const openedWhileSwitching = context.transport.calls.open.length
    const bashWhileSwitching = await context.feature.remoteBash({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', argv: ['/bin/echo', 'switching'], timeoutMs: 500,
    })
    expect(bashWhileSwitching.ok).toBe(false)
    if (!bashWhileSwitching.ok) expect(bashWhileSwitching.error.code).toBe('tool-not-found')
    expect(await context.feature.remoteCopy(copyRequest)).toMatchObject({ ok: false, error: { code: 'tool-not-found' } })
    expect(context.transport.calls.open.length).toBe(openedWhileSwitching)
    const switchingSave = await connectionSave('cred-a2')
    expect(switchingSave.ok).toBe(false)
    if (!switchingSave.ok) expect(switchingSave.error.code).toBe('windows-initiator-unavailable')

    binding = { state: 'unavailable' }
    const openedWhileUnavailable = context.transport.calls.open.length
    const bashWhileUnavailable = await context.feature.remoteBash({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', argv: ['/bin/echo', 'unavailable'], timeoutMs: 500,
    })
    expect(bashWhileUnavailable.ok).toBe(false)
    if (!bashWhileUnavailable.ok) expect(bashWhileUnavailable.error.code).toBe('tool-not-found')
    expect(await context.feature.remoteCopy(copyRequest)).toMatchObject({ ok: false, error: { code: 'tool-not-found' } })
    expect(context.transport.calls.open.length).toBe(openedWhileUnavailable)
    const unavailableSave = await connectionSave('cred-a2')
    expect(unavailableSave.ok).toBe(false)
    if (!unavailableSave.ok) expect(unavailableSave.error.code).toBe('windows-initiator-unavailable')

    binding = { state: 'active', backend: 'windows-openssh', generation: asId('windows-gen-3') }
    const rebound = await connectionSave('cred-a3')
    expect(rebound.ok, rebound.ok ? '' : rebound.error.message).toBe(true)
    if (rebound.ok) {
      expect(rebound.value).toMatchObject({ initiator: { backend: 'windows-openssh', generation: 'windows-gen-3' } })
    }
    const reboundGrant = await bindA(context)
    expect(reboundGrant.state).toBe('registered')
    const openedAfterRebind = context.transport.calls.open.length
    const afterRebind = await context.feature.remoteBash({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', argv: ['/bin/echo', 'third'], timeoutMs: 500,
    })
    expect(afterRebind.ok, afterRebind.ok ? '' : afterRebind.error.message).toBe(true)
    expect(context.transport.calls.open.length).toBeGreaterThan(openedAfterRebind)
  })
  it('is disabled by default when settings are missing and registers no tools', async () => {
    const store = createStore()
    const transport = createTransport()
    const gate = createTestFeatureGate(featureScope({ origin: ORIGIN }))
    const feature = createRemoteFeature({
      store,
      transport: transport.port,
      hostKeys: createHostKeys().port,
      gate,
      manifest: manifestRaw(),
    })
    expect(feature.mountDecision().mounted).toBe(false)
    expect(feature.mountDecision().mode).toBeNull()
    expect(feature.registeredTools()).toEqual([])
    const call = await feature.invokeTool('remote_copy', {}, { origin: ORIGIN })
    expect(call.ok).toBe(false)
    if (!call.ok) expect(call.error.code).toBe('tool-not-found')
    expect(gate.state.bodyCalls).toBe(0)
    expect(transport.calls.open).toHaveLength(0)
    const refreshed = await feature.refresh()
    expect(refreshed.ok && refreshed.value.mounted).toBe(false)
    expect(feature.registeredTools()).toEqual([])
  })

  it('requires explicit enabled=true and explicit risk confirmation', async () => {
    const noConfirm = setup({ settings: fullSettings({ riskConfirmed: false }) })
    const r1 = await noConfirm.feature.refresh()
    expect(r1.ok && r1.value.mounted).toBe(false)
    if (r1.ok) expect(r1.value.missing).toContain('enabled-and-confirmed')
    const off = setup({ settings: fullSettings({ enabled: false }) })
    const r2 = await off.feature.refresh()
    expect(r2.ok && r2.value.mounted).toBe(false)
    if (r2.ok) expect(r2.value.missingReasons).toContain('remote-disabled')
  })

  it('rejects team/hardened modes before any personal fallback', async () => {
    for (const mode of ['team', 'hardened', 'legacy-broker']) {
      const { feature, transport } = setup({ settings: fullSettings({ mode }) })
      const result = await feature.refresh()
      expect(result.ok && result.value.mounted).toBe(false)
      if (result.ok) {
        expect(result.value.code).toBe('unsupported-mode')
        expect(result.value.mode).toBeNull()
      }
      expect(feature.registeredTools()).toEqual([])
      const call = await feature.invokeTool('remote_bash', {}, { origin: ORIGIN })
      expect(call.ok).toBe(false)
      if (!call.ok) expect(call.error.code).toBe('tool-not-found')
      expect(transport.calls.open).toHaveLength(0)
    }
  })

  it('rejects legacy team/broker fields without downgrading to personal', async () => {
    for (const legacy of [{ team: 'x' }, { broker: { path: '/x' } }, { legacyBroker: true }]) {
      const { feature } = setup({ settings: fullSettings(legacy) })
      const result = await feature.refresh()
      expect(result.ok && result.value.mounted).toBe(false)
      if (result.ok) expect(result.value.code).toBe('legacy-broker-rejected')
    }
  })

  it('mounts tools only when all five conditions hold and lists missing conditions', async () => {
    const full = await mountedSetup()
    expect(full.decision.tools).toEqual(['remote_copy', 'remote_bash'])
    expect(full.feature.registeredTools()).toEqual([...REMOTE_TOOL_NAMES])
    expect(full.feature.generation).toBe(1)

    const missingPackage = setup({ settings: fullSettings({ packages: PACKAGES.slice(1) }) })
    const rPkg = await missingPackage.feature.refresh()
    expect(rPkg.ok && rPkg.value.mounted).toBe(false)
    if (rPkg.ok) {
      expect(rPkg.value.missing).toContain('ssh-compatibility')
      expect(rPkg.value.missingReasons).toContain('missing-package')
    }

    const wrongVersion = setup({ settings: fullSettings({ sshRelease: '0.2.2-rc.9' }) })
    const rVer = await wrongVersion.feature.refresh()
    expect(rVer.ok && rVer.value.mounted).toBe(false)
    if (rVer.ok) expect(rVer.value.missingReasons).toContain('wrong-version')

    const platform = setup({ settings: fullSettings({ platform: 'win32' }) })
    const rPlat = await platform.feature.refresh()
    expect(rPlat.ok && rPlat.value.mounted).toBe(false)
    if (rPlat.ok) expect(rPlat.value.missingReasons).toContain('platform-mismatch')

    const brand = setup({ settings: fullSettings({ providerBrand: 'foreign-provider' }) })
    const rBrand = await brand.feature.refresh()
    expect(rBrand.ok && rBrand.value.mounted).toBe(false)
    if (rBrand.ok) {
      expect(rBrand.value.missing).toContain('provider-brand')
      expect(rBrand.value.missingReasons).toContain('provider-brand-mismatch')
    }

    const control = setup({ settings: fullSettings({ controlPlaneReady: false }) })
    const rCtrl = await control.feature.refresh()
    expect(rCtrl.ok && rCtrl.value.mounted).toBe(false)
    if (rCtrl.ok) expect(rCtrl.value.missing).toContain('control-plane-ready')

    const deploy = setup({ settings: fullSettings({ deploymentVerified: false }) })
    const rDep = await deploy.feature.refresh()
    expect(rDep.ok && rDep.value.mounted).toBe(false)
    if (rDep.ok) expect(rDep.value.missing).toContain('deployment-verified')

    const invalidManifest = setup({ manifest: { schemaVersion: 2 } })
    const rMan = await invalidManifest.feature.refresh()
    expect(rMan.ok && rMan.value.mounted).toBe(false)
    if (rMan.ok) expect(rMan.value.missingReasons).toContain('deployment-invalid')
  })

  it('uses exact SSH allowlist membership and the allowlist is a suffix of the DSH list', () => {
    expect(isSshReleaseSupported(RELEASE, SSH_RELEASES)).toBe(true)
    expect(isSshReleaseSupported('0.2.2-rc.1', SSH_RELEASES)).toBe(true)
    expect(isSshReleaseSupported('0.2.2-rc.0', SSH_RELEASES)).toBe(false)
    expect(isSshReleaseSupported('0.2.3', SSH_RELEASES)).toBe(false)
    expect(isSshReleaseSupported(undefined, SSH_RELEASES)).toBe(false)
    expect(isSshSupportSuffix(SSH_RELEASES, DSH_RELEASES).ok).toBe(true)
    expect(isSshSupportSuffix(['0.2.1-rc.1', '0.2.3-alpha.4'], DSH_RELEASES).ok).toBe(false)
    expect(isSshSupportSuffix(SSH_RELEASES.slice(0, 1), DSH_RELEASES).ok).toBe(false)
    // Root compat lists must remain a suffix relationship (test-only import).
    expect(isSshSupportSuffix(SUPPORTED_SSH_RELEASES, SUPPORTED_DSH_RELEASES).ok).toBe(true)
    expect(isSshReleaseSupported(SUPPORTED_DSH_RELEASES[0], SUPPORTED_SSH_RELEASES)).toBe(false)
  })

  it('fails closed without altering the local support verdict when SSH is absent', async () => {
    const localBefore = [...SUPPORTED_DSH_RELEASES]
    const absent = setup({ settings: fullSettings({ packages: [], sshRelease: 'none' }) })
    const result = await absent.feature.refresh()
    expect(result.ok && result.value.mounted).toBe(false)
    expect(absent.feature.registeredTools()).toEqual([])
    expect([...SUPPORTED_DSH_RELEASES]).toEqual(localBefore)
  })
})

describe('manifest, path and tool argument strictness', () => {
  it('parses a strict manifest and rejects unknown, client-authority and malformed fields', () => {
    const valid = parseRemoteManifest(JSON.stringify(manifestRaw()))
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.value.configVersion).toBe('cfg-1')
      expect(valid.value.environments).toHaveLength(2)
      expect(valid.value.bindings[0]!.path).toBe('/srv/a')
    }
    expect(denialCode(parseRemoteManifest({ ...manifestRaw(), extra: true }))).toBe('invalid-manifest')
    expect(denialCode(parseRemoteManifest({
      ...manifestRaw(),
      bindings: [{ ...bindingA(), pin: 'SHA256:client' }],
    }))).toBe('invalid-manifest')
    expect(denialCode(parseRemoteManifest({
      ...manifestRaw(),
      environments: [{ ...ENV_A, deployed: true }],
    }))).toBe('invalid-manifest')
    expect(denialCode(parseRemoteManifest({
      ...manifestRaw(),
      environments: [{ ...ENV_A, connection: { host: '-oProxyCommand=x', port: 22 } }],
    }))).toBe('invalid-manifest')
    expect(denialCode(parseRemoteManifest({
      ...manifestRaw(),
      environments: [{ ...ENV_A, platform: 'win32' }],
    }))).toBe('windows-target-unsupported')
    expect(denialCode(parseRemoteManifest({
      ...manifestRaw(),
      environments: [{ ...ENV_A, helper: { sha256: 'nothex', protocol: 1 } }],
    }))).toBe('invalid-manifest')
    expect(denialCode(parseRemoteManifest({
      ...manifestRaw(),
      bindings: [bindingA({ path: '/srv/../a' })],
    }))).toBe('invalid-manifest')
    expect(denialCode(parseRemoteManifest({
      ...manifestRaw(),
      bindings: [bindingA({ transfers: [{ direction: 'export', peer: { environmentId: 'env-x', rootId: 'root-x' } }] })],
    }))).toBe('invalid-manifest')
    expect(denialCode(parseRemoteManifest({
      ...manifestRaw(),
      bindings: [bindingA({ rootId: 'root-a' }), bindingA()],
    }))).toBe('invalid-manifest')
  })

  it('rejects opt-ins without directoryListing or read and keeps the four flags independent', () => {
    const valid = parseRemoteManifest(manifestRaw())
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      const binding = valid.value.bindings[0]!
      expect(remoteFilesOptInsFor(binding, 'list').satisfied).toBe(true)
      expect(remoteFilesOptInsFor(binding, 'preview').required).toEqual(['filePreview', 'directoryListing'])
      expect(remoteFilesOptInsFor(binding, 'search').required).toEqual(['fileSearch', 'directoryListing'])
      expect(remoteFilesOptInsFor(binding, 'download').required).toEqual(['fileDownload', 'directoryListing'])
    }
    expect(denialCode(parseRemoteManifest({
      ...manifestRaw(),
      bindings: [{ ...bindingA(), directoryListing: undefined, filePreview: 'stable-path' }],
    }))).toBe('invalid-manifest')
    expect(denialCode(parseRemoteManifest({
      ...manifestRaw(),
      bindings: [bindingA({ actions: ['write', 'exec'] })],
    }))).toBe('invalid-manifest')
    // Preview/listing declared but search/download omitted: those purposes are independently unsatisfied.
    const previewOnly = parseRemoteManifest(manifestRaw({
      bindings: [bindingA({ fileSearch: undefined, fileDownload: undefined })],
    }))
    expect(previewOnly.ok).toBe(true)
    if (previewOnly.ok) {
      const binding = previewOnly.value.bindings[0]!
      expect(remoteFilesOptInsFor(binding, 'preview').satisfied).toBe(true)
      expect(remoteFilesOptInsFor(binding, 'search').satisfied).toBe(false)
      expect(remoteFilesOptInsFor(binding, 'download').satisfied).toBe(false)
      expect(remoteFilesOptInsFor(binding, 'search').missing).toEqual(['fileSearch'])
      expect(remoteFilesOptInsFor(binding, 'download').missing).toEqual(['fileDownload'])
    }
  })

  it('validates normalized remote paths independently of platform paths', () => {
    expect(validateRemotePath('/srv/app').ok).toBe(true)
    expect(validateRemotePath('/').ok).toBe(true)
    expect(validateRemotePath('/srv/app/').ok).toBe(false)
    expect(validateRemotePath('/srv//app').ok).toBe(false)
    expect(validateRemotePath('/srv/../app').ok).toBe(false)
    expect(validateRemotePath('srv/app').ok).toBe(false)
    expect(validateRemotePath('/srv/app\0x').ok).toBe(false)
    expect(validateRemotePath('nested/file.txt', 'relative').ok).toBe(true)
    expect(validateRemotePath('../escape', 'relative').ok).toBe(false)
    expect(validateRemotePath('/absolute', 'relative').ok).toBe(false)
    expect(validateRemotePath('nested/', 'relative').ok).toBe(false)
    expect(validateRemotePath('nested/./file', 'relative').ok).toBe(false)
    expect(validateRemotePath('', 'relative').ok).toBe(false)
  })

  it('parses remote_copy and remote_bash arguments strictly', () => {
    const copy = parseRemoteToolArguments('remote_copy', {
      from: { rootId: 'primary', relativePath: 'dist/app.tar' },
      to: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'in/app.tar' },
    })
    expect(copy.ok).toBe(true)
    if (copy.ok && copy.value.tool === 'remote_copy') {
      expect(copy.value.value.from.environmentId).toBe('local')
      expect(copy.value.value.to.environmentId).toBe('env-a')
    }
    expect(denialCode(parseRemoteToolArguments('remote_copy', {
      from: { rootId: 'primary', relativePath: 'a' },
      to: { environmentId: '', rootId: 'root-a', relativePath: 'b' },
    }))).toBe('invalid-arguments')
    expect(denialCode(parseRemoteToolArguments('remote_copy', {
      from: { rootId: 'primary', relativePath: '../escape' },
      to: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'b' },
    }))).toBe('invalid-arguments')
    expect(denialCode(parseRemoteToolArguments('remote_copy', {
      from: { rootId: 'primary', relativePath: 'a' },
      to: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'b' },
      extra: true,
    }))).toBe('invalid-arguments')

    const bash = parseRemoteToolArguments('remote_bash', {
      environmentId: 'env-a',
      rootId: 'root-a',
      command: 'printf hello',
      timeoutMs: 500,
    })
    expect(bash.ok).toBe(true)
    if (bash.ok && bash.value.tool === 'remote_bash') {
      expect(bash.value.value.cwdRelative).toBe('')
      expect(bash.value.value.timeoutMs).toBe(500)
    }
    const argv = parseRemoteToolArguments('remote_bash', {
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/echo', 'hi'],
      cwdRelative: 'sub',
      timeoutMs: 100,
      maxOutputBytes: 1024,
    })
    expect(argv.ok).toBe(true)
    expect(denialCode(parseRemoteToolArguments('remote_bash', {
      environmentId: 'local',
      rootId: 'primary',
      command: 'x',
      timeoutMs: 100,
    }))).toBe('invalid-arguments')
    expect(denialCode(parseRemoteToolArguments('remote_bash', {
      environmentId: 'env-a',
      rootId: 'root-a',
      command: 'x',
      argv: ['y'],
      timeoutMs: 100,
    }))).toBe('invalid-arguments')
    expect(denialCode(parseRemoteToolArguments('remote_bash', {
      environmentId: 'env-a',
      rootId: 'root-a',
      command: 'x',
      timeoutMs: 0,
    }))).toBe('invalid-arguments')
    expect(denialCode(parseRemoteToolArguments('remote_bash', {
      environmentId: 'env-a',
      rootId: 'root-a',
      command: 'x',
      cwdRelative: '/abs',
      timeoutMs: 100,
    }))).toBe('invalid-arguments')
    expect(denialCode(parseRemoteToolArguments('remote_bash', {
      environmentId: 'env-a',
      rootId: 'root-a',
      command: 'x',
      timeoutMs: 100,
      unknown: 1,
    }))).toBe('invalid-arguments')
    expect(denialCode(parseRemoteToolArguments('remote_unknown', {}))).toBe('tool-not-found')
  })

  it('rejects unprotected and client-authority management requests', () => {
    const base = { host: 'host-a.example', port: 22 }
    const scan = parseRemoteManagementRequest('hostKey.scan', {
      channel: '/multi-root-workspace-ssh-settings',
      protected: true,
      ...base,
    })
    expect(scan.ok).toBe(true)
    expect(denialCode(parseRemoteManagementRequest('hostKey.scan', { ...base }))).toBe('unprotected-channel')
    expect(denialCode(parseRemoteManagementRequest('hostKey.scan', {
      channel: '/multi-root-workspace-ssh-settings',
      protected: false,
      ...base,
    }))).toBe('unprotected-channel')
    expect(denialCode(parseRemoteManagementRequest('hostKey.scan', {
      channel: 'panel',
      protected: true,
      ...base,
    }))).toBe('unprotected-channel')
    expect(denialCode(parseRemoteManagementRequest('hostKey.scan', {
      channel: '/multi-root-workspace-ssh-settings',
      protected: true,
      ...base,
      hostKey: 'known_hosts raw line',
    }))).toBe('client-authority-rejected')
    expect(denialCode(parseRemoteManagementRequest('hostKey.save', {
      channel: '/multi-root-workspace-ssh-settings',
      protected: true,
      ...base,
      confirmed: true,
      selected: 'ssh-ed25519 AAAA',
    }))).toBe('client-authority-rejected')
    expect(denialCode(parseRemoteManagementRequest('hostKey.save', {
      channel: '/multi-root-workspace-ssh-settings',
      protected: true,
      ...base,
      confirmed: true,
      selected: { type: 'ssh-ed25519', fingerprint: HOST_KEY },
      pin: 'client-pin',
    }))).toBe('client-authority-rejected')
    expect(denialCode(parseRemoteManagementRequest('connection.save', {
      channel: '/multi-root-workspace-ssh-settings',
      protected: true,
      connection: {
        environmentId: 'env-a',
        host: 'host-a.example',
        port: 22,
        user: 'alice',
        platform: 'linux',
        hostKeyFingerprint: HOST_KEY,
        credentialRef: 'cred-a',
        privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
        deployed: true,
      },
    }))).toBe('client-authority-rejected')
    expect(denialCode(parseRemoteManagementRequest('connection.save', {
      channel: '/multi-root-workspace-ssh-settings',
      protected: true,
      connection: {
        environmentId: 'env-a',
        host: 'host-a.example',
        port: 22,
        user: 'alice',
        platform: 'win32',
        hostKeyFingerprint: HOST_KEY,
        credentialRef: 'cred-a',
      },
    }))).toBe('windows-target-unsupported')
    expect(denialCode(parseRemoteManagementRequest('unknown.op', {}))).toBe('invalid-request')
  })
})

describe('host key scan and save management', () => {
  it('validates host and port before calling the scan port and rejects injections', async () => {
    const ctx = await mountedSetup()
    for (const badHost of ['-oProxyCommand=id', 'host name', 'host;rm -rf', 'host`id`', '', 'host\n']) {
      const result = await ctx.feature.scanHostKeys({ host: badHost, port: 22 })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('host-key-scan-rejected')
    }
    for (const badPort of [0, 65_536, 22.5, Number.NaN]) {
      const result = await ctx.feature.scanHostKeys({ host: 'host-a.example', port: badPort as never })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('host-key-scan-rejected')
    }
    expect(ctx.hostKeys.calls.scan).toHaveLength(0)
    const okScan = await ctx.feature.scanHostKeys({ host: 'host-a.example', port: 22 })
    expect(okScan.ok && okScan.value).toEqual([{ type: 'ssh-ed25519', fingerprint: HOST_KEY }])
    expect(ctx.hostKeys.calls.scan).toHaveLength(1)
    expect(ctx.store.updates).toBe(0)
    expect(ctx.feature.mountDecision().mounted).toBe(true)
  })

  it('rejects scan lists over 16 as a whole and never returns raw fields', async () => {
    const ctx = await mountedSetup()
    ctx.hostKeys.setScanResult(async () => ok(Array.from({ length: REMOTE_HOST_KEY_SCAN_LIMIT + 1 }, (_, index) => ({
      type: 'ssh-ed25519',
      fingerprint: `SHA256:${String.fromCharCode(65 + (index % 26)).repeat(43)}`,
    })) as readonly RemoteHostKeyCandidate[]))
    const over = await ctx.feature.scanHostKeys({ host: 'host-a.example', port: 22 })
    expect(over.ok).toBe(false)
    if (!over.ok) expect(over.error.code).toBe('host-key-scan-limit')
    expect(over.ok ? over.value : []).toEqual([])

    ctx.hostKeys.setScanResult(async () => ok([
      { type: 'ssh-ed25519', fingerprint: HOST_KEY, rawLine: 'host ssh-ed25519 AAAA', hostKey: 'secret' } as never,
    ]))
    const extra = await ctx.feature.scanHostKeys({ host: 'host-a.example', port: 22 })
    // Unknown candidate fields are stripped only if they stay parseable? Candidate must be {type,fingerprint} only.
    expect(extra.ok).toBe(true)
    if (extra.ok) expect(extra.value).toEqual([{ type: 'ssh-ed25519', fingerprint: HOST_KEY }])

    ctx.hostKeys.setScanResult(async () => ok([]))
    const empty = await ctx.feature.scanHostKeys({ host: 'host-a.example', port: 22 })
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.error.code).toBe('host-key-scan-rejected')

    ctx.hostKeys.setScanResult(async () => ({ ok: false, error: { code: 'custom-raw', message: 'raw ssh stderr secret' } }))
    const failed = await ctx.feature.scanHostKeys({ host: 'host-a.example', port: 22 })
    expect(failed.ok).toBe(false)
    if (!failed.ok) {
      expect(failed.error.message).not.toContain('raw ssh')
      expect(failed.error.message).not.toContain('secret')
    }
  })

  it('requires explicit confirmation and one parsed candidate before saving', async () => {
    const ctx = await mountedSetup()
    const unconfirmed = await ctx.feature.saveHostKey({
      host: 'host-a.example',
      port: 22,
      selected: { type: 'ssh-ed25519', fingerprint: HOST_KEY },
      confirmed: false,
    })
    expect(unconfirmed.ok).toBe(false)
    if (!unconfirmed.ok) expect(unconfirmed.error.code).toBe('confirmation-required')
    const rawSelected = await ctx.feature.saveHostKey({
      host: 'host-a.example',
      port: 22,
      selected: 'ssh-ed25519 AAAA raw line' as never,
      confirmed: true,
    })
    expect(rawSelected.ok).toBe(false)
    if (!rawSelected.ok) expect(rawSelected.error.code).toBe('client-authority-rejected')
    const extraSelected = await ctx.feature.saveHostKey({
      host: 'host-a.example',
      port: 22,
      selected: { type: 'ssh-ed25519', fingerprint: HOST_KEY, rawLine: 'x' } as never,
      confirmed: true,
    })
    expect(extraSelected.ok).toBe(false)
    expect(ctx.hostKeys.calls.save).toHaveLength(0)
    expect(ctx.store.updates).toBe(0)
  })

  it('rejects host-key mismatch before rewrite and is idempotent on re-save', async () => {
    const ctx = await mountedSetup()
    // Existing known_hosts pin resolves a different key than the selected candidate.
    ctx.hostKeys.setPin('host-a.example', 22, `pin:${HOST_KEY_B}`, [{ type: 'ssh-ed25519', fingerprint: HOST_KEY_B }])
    const before = ctx.store.updates
    const mismatch = await ctx.feature.saveHostKey({
      host: 'host-a.example',
      port: 22,
      selected: { type: 'ssh-ed25519', fingerprint: HOST_KEY },
      confirmed: true,
    })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.error.code).toBe('host-key-mismatch')
    expect(ctx.hostKeys.calls.save).toHaveLength(0)
    expect(ctx.store.updates).toBe(before)

    // No existing pin: writes once after confirmation, then re-save is idempotent.
    ctx.hostKeys.setPin('host-a.example', 22, undefined)
    const saved = await ctx.feature.saveHostKey({
      host: 'host-a.example',
      port: 22,
      selected: { type: 'ssh-ed25519', fingerprint: HOST_KEY },
      confirmed: true,
    })
    expect(saved.ok).toBe(true)
    const savesAfter = ctx.hostKeys.calls.save.length
    const updatesAfter = ctx.store.updates
    const again = await ctx.feature.saveHostKey({
      host: 'host-a.example',
      port: 22,
      selected: { type: 'ssh-ed25519', fingerprint: HOST_KEY },
      confirmed: true,
    })
    expect(again.ok).toBe(true)
    if (saved.ok && again.ok) {
      expect(again.value.digest).toBe(saved.value.digest)
      expect(again.value.fingerprint).toBe(saved.value.fingerprint)
    }
    expect(ctx.hostKeys.calls.save.length).toBe(savesAfter)
    expect(ctx.store.updates).toBe(updatesAfter)
  })

  it('manage dispatches protected host key operations and rejects unprotected ones', async () => {
    const ctx = await mountedSetup()
    const denied = await ctx.feature.manage('hostKey.scan', { host: 'host-a.example', port: 22 })
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('unprotected-channel')
    const scanned = await ctx.feature.manage('hostKey.scan', {
      channel: '/multi-root-workspace-ssh-settings',
      protected: true,
      host: 'host-a.example',
      port: 22,
    })
    expect(scanned.ok).toBe(true)
  })
})

describe('bindings and independent files authorization', () => {
  it('checks the primary, provider and deployment before connecting to a declared binding', async () => {
    const request = { origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', path: '/srv/a', actions: ['read'] as const, optIns: {} }
    for (const ctx of [
      setup({ scope: featureScope({ origin: ORIGIN, primaryRoot: '/another' }) }),
      setup({ settings: fullSettings({ providerBrand: 'foreign' }) }),
      setup({ settings: fullSettings({ deploymentVerified: false }) }),
    ]) {
      expect((await ctx.feature.bindRoot(request)).ok).toBe(false)
      expect(ctx.transport.calls.open).toHaveLength(0)
      expect(ctx.store.updates).toBe(0)
    }
    const other = bindingA({ primary: '/another', path: '/elsewhere' })
    const ctx = await mountedSetup({ manifest: manifestRaw({ bindings: [other, bindingA(), bindingB()] }) })
    expect((await ctx.feature.bindRoot(request)).ok).toBe(true)
    expect(parseRemoteManifest(manifestRaw({ environments: [{ ...ENV_A, transport: 'sftp', helper: null }, ENV_B] })).ok).toBe(false)
  })

  it('denies remote writes and commands for a read-only session before any transport I/O', async () => {
    const ctx = await mountedSetup()
    await bindA(ctx)
    ctx.baseGate.setScope({ ...ctx.scope, sessionMode: 'read-only' })
    const count = ctx.transport.calls.open.length
    expect(await ctx.feature.remoteBash({ origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', argv: ['echo'], timeoutMs: 500 }))
      .toMatchObject({ ok: false, error: { code: 'action-not-allowed' } })
    expect(await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'local', rootId: 'primary', relativePath: 'src.txt' },
      to: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'dest.txt' },
    })).toMatchObject({ ok: true, value: { code: 'destination-read-only' } })
    expect(ctx.transport.calls.open).toHaveLength(count)
    expect(ctx.transport.calls.spawn).toHaveLength(0)
  })

  it('rejects out-of-root paths before admission or transport and requires manifest bindings', async () => {
    const ctx = await mountedSetup()
    const wrongPath = await ctx.feature.bindRoot({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      path: '/srv/other',
      actions: ['read'],
      optIns: {},
    })
    expect(wrongPath.ok).toBe(false)
    if (!wrongPath.ok) expect(wrongPath.error.code).toBe('invalid-path')
    expect(ctx.baseGate.state.admissions).toHaveLength(0)
    expect(ctx.baseGate.state.bodyCalls).toBe(0)
    expect(ctx.transport.calls.open).toHaveLength(0)

    const traversal = await ctx.feature.bindRoot({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      path: '/srv/a/../b',
      actions: ['read'],
      optIns: {},
    })
    expect(traversal.ok).toBe(false)
    const unknownRoot = await ctx.feature.bindRoot({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-missing',
      path: '/srv/a',
      actions: ['read'],
      optIns: {},
    })
    expect(unknownRoot.ok).toBe(false)
    if (!unknownRoot.ok) expect(unknownRoot.error.code).toBe('endpoint-not-registered')
    expect(ctx.baseGate.state.admissions).toHaveLength(0)

    const undeclaredOptIn = await ctx.feature.bindRoot({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      path: '/srv/a',
      actions: ['read'],
      optIns: { filePreview: 'stable-path' },
    })
    expect(undeclaredOptIn.ok).toBe(false)
    if (!undeclaredOptIn.ok) expect(undeclaredOptIn.error.code).toBe('invalid-arguments')
    expect(ctx.baseGate.state.admissions).toHaveLength(0)
  })

  it('rejects a host-key mismatch before connect and defaults to withheld when unprovable', async () => {
    const mismatchCtx = await mountedSetup()
    mismatchCtx.hostKeys.setPin('host-a.example', 22, `pin:${HOST_KEY_B}`, [{ type: 'ssh-ed25519', fingerprint: HOST_KEY_B }])
    const mismatch = await mismatchCtx.feature.bindRoot({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      path: '/srv/a',
      actions: ['read'],
      optIns: {},
    })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.error.code).toBe('host-key-mismatch')
    expect(mismatchCtx.transport.calls.open).toHaveLength(0)
    expect(mismatchCtx.store.state.grants).toHaveLength(0)

    const withheldCtx = await mountedSetup()
    withheldCtx.hostKeys.setPin('host-a.example', 22, undefined)
    const withheld = await withheldCtx.feature.bindRoot({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      path: '/srv/a',
      actions: ['read'],
      optIns: {},
    })
    expect(withheld.ok).toBe(true)
    if (withheld.ok) {
      expect(withheld.value.state).toBe('withheld')
      expect(withheld.value.verifiedTarget).toBeNull()
      expect(withheld.value.reason).toBe('host-identity-unverifiable')
    }
    expect(withheldCtx.transport.calls.open).toHaveLength(0)
    const auth = await withheldCtx.feature.filesAuthorization.authorize({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      purpose: 'list',
      budget: featureBudget(),
    })
    expect(auth.ok).toBe(false)
    if (!auth.ok) expect(auth.error.code).toBe('endpoint-withheld')
  })

  it('records a verified binding grant separately without creating local writable roots', async () => {
    const ctx = await mountedSetup()
    const scopeBefore = JSON.stringify(ctx.scope)
    const grant = await bindA(ctx)
    expect(grant.state).toBe('registered')
    expect(grant.verifiedTarget).toEqual({ kind: 'object', value: 'fixture:/srv/a' })
    expect(grant.incarnation).toBeTruthy()
    expect(grant.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(ctx.store.state.grants).toHaveLength(1)
    expect(ctx.store.state.grants[0]!.digest).toBe(grant.digest)
    expect(JSON.stringify(ctx.scope)).toBe(scopeBefore)
    expect(ctx.scope.writableRoots).toEqual([])
    expect(ctx.transport.calls.open).toHaveLength(1)
    expect(ctx.transport.calls.close).toBe(1)
    expect(ctx.transport.disposedHandles).toBe(1)

    const probe = await ctx.feature.filesAuthorization.probe({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
    })
    expect(probe.ok && probe.value.verified).toBe(true)
    if (probe.ok) {
      expect(probe.value.optIns.list.satisfied).toBe(true)
      expect(probe.value.optIns.preview.required).toEqual(['filePreview', 'directoryListing'])
    }
    const listed = await ctx.feature.filesAuthorization.listBindings({ origin: ORIGIN })
    expect(listed.ok && listed.value).toHaveLength(1)
    expect(ctx.transport.calls.open).toHaveLength(1)

    const revoked = await ctx.feature.revokeBinding({ origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a' })
    expect(revoked.ok && revoked.value.state).toBe('revoked')
    expect(ctx.store.state.grants[0]!.state).toBe('revoked')
    const afterRevoke = await ctx.feature.filesAuthorization.authorize({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      purpose: 'list',
      budget: featureBudget(),
    })
    expect(afterRevoke.ok).toBe(false)
    if (!afterRevoke.ok) expect(afterRevoke.error.code).toBe('endpoint-revoked')
  })

  it('authorizes each files purpose only with its independent opt-ins and endpoint capability', async () => {
    const ctx = await mountedSetup()
    await bindA(ctx, { optIns: { directoryListing: 'stable-path' } })
    const auth = (purpose: 'list' | 'preview' | 'search' | 'download', budget = featureBudget()) =>
      ctx.feature.filesAuthorization.authorize({ origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', purpose, budget })

    const list = await auth('list')
    expect(list.ok).toBe(true)
    const capsBefore = ctx.transport.calls.capabilities
    const preview = await auth('preview')
    expect(preview.ok).toBe(false)
    if (!preview.ok) expect(preview.error.code).toBe('capability-missing')
    const search = await auth('search')
    expect(search.ok).toBe(false)
    if (!search.ok) expect(search.error.code).toBe('capability-missing')
    const download = await auth('download')
    expect(download.ok).toBe(false)
    if (!download.ok) expect(download.error.code).toBe('capability-missing')
    // Missing opt-ins fail before any transport capability call.
    expect(ctx.transport.calls.capabilities).toBe(capsBefore)

    // Bind with listing + preview only: search/download remain independent.
    const previewCtx = await mountedSetup()
    await bindA(previewCtx, { optIns: { directoryListing: 'stable-path', filePreview: 'stable-path' } })
    const previewOk = await previewCtx.feature.filesAuthorization.authorize({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', purpose: 'preview', budget: featureBudget(),
    })
    expect(previewOk.ok).toBe(true)
    if (previewOk.ok) expect(previewOk.value.requiredOptIns).toEqual(['filePreview', 'directoryListing'])
    const searchStill = await previewCtx.feature.filesAuthorization.authorize({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', purpose: 'search', budget: featureBudget(),
    })
    expect(searchStill.ok).toBe(false)
    if (!searchStill.ok) expect(searchStill.error.code).toBe('capability-missing')

    // Full bindings with a transport that omits search/download capabilities.
    const capCtx = setup({
      transport: createTransport({
        capabilities: async () => ok({ ...defaultCapabilities(), 'sftp-search-v1': false, 'sftp-download-v1': false }),
      }),
    })
    const refreshed = await capCtx.feature.refresh()
    expect(refreshed.ok && refreshed.value.mounted).toBe(true)
    const fullCtx = { ...capCtx }
    const grant = await fullCtx.feature.bindRoot({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      path: '/srv/a',
      actions: ['read', 'write', 'exec'],
      optIns: {
        directoryListing: 'stable-path',
        filePreview: 'stable-path',
        fileSearch: 'stable-path',
        fileDownload: 'stable-path',
      },
    })
    expect(grant.ok).toBe(true)
    const noSearch = await fullCtx.feature.filesAuthorization.authorize({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', purpose: 'search', budget: featureBudget(),
    })
    expect(noSearch.ok).toBe(false)
    if (!noSearch.ok) expect(noSearch.error.code).toBe('capability-missing')
    const noDownload = await fullCtx.feature.filesAuthorization.authorize({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', purpose: 'download', budget: featureBudget(),
    })
    expect(noDownload.ok).toBe(false)
    if (!noDownload.ok) expect(noDownload.error.code).toBe('capability-missing')
  })

  it('rejects files authorization without read action or a registered binding', async () => {
    const ctx = await mountedSetup()
    const missing = await ctx.feature.filesAuthorization.authorize({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      purpose: 'list',
      budget: featureBudget(),
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('endpoint-not-registered')
    await bindA(ctx, { actions: ['write'], optIns: {} })
    const noRead = await ctx.feature.filesAuthorization.authorize({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      purpose: 'list',
      budget: featureBudget(),
    })
    expect(noRead.ok).toBe(false)
    if (!noRead.ok) expect(noRead.error.code).toBe('action-not-allowed')
    expect(ctx.transport.calls.capabilities).toBe(0)
  })
})

describe('authorization metadata leases', () => {
  it('resolves changed on bind, revoke and host-key updates without transport calls', async () => {
    const ctx = await mountedSetup()
    const wait = (environmentId?: string, rootId?: string, leaseMs?: number) =>
      ctx.feature.waitForAuthorizationChange({
        origin: ORIGIN,
        ...(environmentId === undefined ? {} : { environmentId }),
        ...(rootId === undefined ? {} : { rootId }),
        budget: featureBudget(2000),
        ...(leaseMs === undefined ? {} : { leaseMs }),
      })

    const boundWait = wait('env-a', 'root-a')
    await bindA(ctx)
    const bound = await boundWait
    expect(bound.ok && bound.value.changed).toBe(true)
    expect(ctx.transport.calls.open).toHaveLength(1)
    expect(ctx.transport.calls.capabilities).toBe(0)

    const revokeWait = wait('env-a', 'root-a')
    await ctx.feature.revokeBinding({ origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a' })
    const revoked = await revokeWait
    expect(revoked.ok && revoked.value.changed).toBe(true)
    expect(ctx.transport.calls.open).toHaveLength(1)
    expect(ctx.transport.calls.capabilities).toBe(0)

    const hostKeyWait = wait()
    const callsBeforeHostKeyWait = ctx.transport.calls.open.length + ctx.transport.calls.capabilities
    const saved = await ctx.feature.saveHostKey({
      host: 'host-c.example',
      port: 22,
      selected: { type: 'ssh-ed25519', fingerprint: HOST_KEY },
      confirmed: true,
    })
    expect(saved.ok).toBe(true)
    const hostChanged = await hostKeyWait
    expect(hostChanged.ok && hostChanged.value.changed).toBe(true)
    expect(ctx.transport.calls.open.length + ctx.transport.calls.capabilities).toBe(callsBeforeHostKeyWait)
  })

  it('resolves unchanged on lease TTL and cleans cancelled waiters', async () => {
    const ctx = await mountedSetup()
    const start = Date.now()
    const ttl = await ctx.feature.waitForAuthorizationChange({
      origin: ORIGIN,
      budget: featureBudget(2000),
      leaseMs: 15,
    })
    expect(ttl.ok && ttl.value.changed).toBe(false)
    expect(Date.now() - start).toBeGreaterThanOrEqual(10)
    expect(ctx.transport.calls.open).toHaveLength(0)

    const controller = new AbortController()
    const cancelledBudget = { signal: controller.signal, deadlineMonoMs: featureBudget(5000).deadlineMonoMs }
    const cancelledWait = ctx.feature.waitForAuthorizationChange({
      origin: ORIGIN,
      budget: cancelledBudget,
      leaseMs: 10_000,
    })
    controller.abort()
    const cancelled = await cancelledWait
    expect(cancelled.ok).toBe(false)
    if (!cancelled.ok) expect(cancelled.error.code).toBe('cancelled')
  })

  it('bounds concurrent leases at 16 and frees slots on cancellation', async () => {
    const ctx = await mountedSetup()
    const baseDeadline = featureBudget(10_000).deadlineMonoMs
    const controllers: AbortController[] = []
    const pending: Array<ReturnType<typeof ctx.feature.waitForAuthorizationChange>> = []
    for (let index = 0; index < REMOTE_LIMITS.authLeaseConcurrent; index += 1) {
      const controller = new AbortController()
      controllers.push(controller)
      pending.push(ctx.feature.waitForAuthorizationChange({
        origin: ORIGIN,
        budget: { signal: controller.signal, deadlineMonoMs: baseDeadline },
        leaseMs: 10_000,
      }))
    }
    const seventeenth = await ctx.feature.waitForAuthorizationChange({
      origin: ORIGIN,
      budget: featureBudget(10_000),
      leaseMs: 10_000,
    })
    expect(seventeenth.ok).toBe(false)
    if (!seventeenth.ok) expect(seventeenth.error.code).toBe('resource-budget')

    controllers[0]!.abort()
    const first = await pending[0]!
    expect(first.ok).toBe(false)
    if (!first.ok) expect(first.error.code).toBe('cancelled')
    const freedController = new AbortController()
    const freed = ctx.feature.waitForAuthorizationChange({
      origin: ORIGIN,
      budget: { signal: freedController.signal, deadlineMonoMs: baseDeadline },
      leaseMs: 10_000,
    })
    const overflowing = await ctx.feature.waitForAuthorizationChange({
      origin: ORIGIN,
      budget: featureBudget(10_000),
      leaseMs: 10_000,
    })
    expect(overflowing.ok).toBe(false)
    if (!overflowing.ok) expect(overflowing.error.code).toBe('resource-budget')
    freedController.abort()
    const freedResult = await freed
    expect(freedResult.ok).toBe(false)
    for (const controller of controllers.slice(1)) controller.abort()
    for (const entry of pending.slice(1)) await entry
  })
})

function countingLocalIo(options: {
  stat?: (rootId: string, relativePath: string) => ReturnType<typeof ok<{ kind: 'file' | 'dir' | 'absent'; size: ReturnType<typeof asU64> }>>
  readBytes?: Uint8Array
  publishResult?: (digest: string) => { ok: true; value: never } | { ok: false; error: { code: string; message: string } }
  onPull?: () => void
} = {}) {
  const calls = { stat: 0, readStream: 0, writeNoReplace: 0, write: 0, publish: 0, dispose: 0, cleanup: 0 }
  const readBytes = options.readBytes ?? bytesOf('hello')
  const port: RemoteLocalIoPort = {
    async stat(_rootId, relativePath) {
      calls.stat += 1
      if (options.stat !== undefined) return options.stat(_rootId, relativePath)
      if (relativePath.includes('dest')) return ok({ kind: 'absent', size: asU64('0') })
      return ok({ kind: 'file', size: asU64(String(readBytes.length)) })
    },
    async readStream() {
      calls.readStream += 1
      return ok({
        size: asU64(String(readBytes.length)),
        async pull(offset, limit) {
          options.onPull?.()
          const start = Number(offset)
          if (start >= readBytes.length) return ok(new Uint8Array(0))
          return ok(readBytes.slice(start, start + Math.max(1, limit)))
        },
        async dispose() { calls.dispose += 1 },
      })
    },
    async writeNoReplace() {
      calls.writeNoReplace += 1
      return ok({
        async write() { calls.write += 1; return ok(true) },
        async publishNew(digest) {
          calls.publish += 1
          if (options.publishResult !== undefined) return options.publishResult(String(digest)) as never
          return ok(digest)
        },
        async dispose() { calls.dispose += 1; calls.cleanup += 1 },
      })
    },
  }
  return { port, calls }
}

describe('staged no-overwrite copy', () => {
  it('rejects local-to-local and read-only destinations before any transport', async () => {
    const ctx = await mountedSetup()
    const localLocal = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'local', rootId: 'primary', relativePath: 'a.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'b.txt' },
    })
    expect(localLocal.ok && localLocal.value.status).toBe('denied')
    if (localLocal.ok) expect(localLocal.value.code).toBe('direction-unsupported')
    expect(ctx.transport.calls.open).toHaveLength(0)

    await bindA(ctx)
    const opensAfterBind = ctx.transport.calls.open.length
    const readonly = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'local-ro', relativePath: 'out.txt' },
    })
    expect(readonly.ok && readonly.value.status).toBe('denied')
    if (readonly.ok) expect(readonly.value.code).toBe('destination-read-only')
    expect(ctx.transport.calls.open).toHaveLength(opensAfterBind)
    expect(ctx.transport.calls.stage).toBe(0)
  })

  it('rejects missing no-overwrite capability and destination-exists before content transfer', async () => {
    const noOverwriteTransport = createTransport({
      capabilities: async () => ok({ ...defaultCapabilities(), publishNew: false }),
    })
    const ctx = setup({ transport: noOverwriteTransport })
    const refreshed = await ctx.feature.refresh()
    expect(refreshed.ok && refreshed.value.mounted).toBe(true)
    const bindA1 = await ctx.feature.bindRoot({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', path: '/srv/a', actions: ['read', 'write'], optIns: {},
    })
    const bindB1 = await ctx.feature.bindRoot({
      origin: ORIGIN, environmentId: 'env-b', rootId: 'root-b', path: '/srv/b', actions: ['read', 'write'], optIns: {},
    })
    expect(bindA1.ok && bindB1.ok).toBe(true)
    const missingCapability = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'env-b', rootId: 'root-b', relativePath: 'dest.txt' },
    })
    expect(missingCapability.ok && missingCapability.value.status).toBe('denied')
    if (missingCapability.ok) expect(missingCapability.value.code).toBe('no-overwrite-missing')
    expect(noOverwriteTransport.calls.read).toBe(0)
    expect(noOverwriteTransport.calls.stage).toBe(0)

    const existingTransport = createTransport({
      stat: async (environmentId, path) => {
        if (environmentId === 'env-a') return ok({ kind: 'file', size: asU64('5') })
        if (path.includes('exists')) return ok({ kind: 'file', size: asU64('3') })
        return ok({ kind: 'absent', size: asU64('0') })
      },
    })
    const existingCtx = setup({ transport: existingTransport })
    const r2 = await existingCtx.feature.refresh()
    expect(r2.ok && r2.value.mounted).toBe(true)
    expect((await existingCtx.feature.bindRoot({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', path: '/srv/a', actions: ['read'], optIns: {},
    })).ok).toBe(true)
    expect((await existingCtx.feature.bindRoot({
      origin: ORIGIN, environmentId: 'env-b', rootId: 'root-b', path: '/srv/b', actions: ['read', 'write'], optIns: {},
    })).ok).toBe(true)
    const exists = await existingCtx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'env-b', rootId: 'root-b', relativePath: 'exists.txt' },
    })
    expect(exists.ok && exists.value.status).toBe('denied')
    if (exists.ok) expect(exists.value.code).toBe('destination-exists')
    expect(existingTransport.calls.read).toBe(0)
    expect(existingTransport.calls.stage).toBe(0)
    expect(existingTransport.calls.publish).toBe(0)
  })

  it('rejects a source larger than the transfer budget before reading bytes', async () => {
    const big = manifestRaw({
      environments: [{ ...ENV_A, transfer: { maxBytes: 3, timeoutMs: 5_000 } }, ENV_B],
    })
    const transport = createTransport({
      stat: async () => ok({ kind: 'file', size: asU64('5') }),
    })
    const ctx = setup({ manifest: big, transport })
    const refreshed = await ctx.feature.refresh()
    expect(refreshed.ok && refreshed.value.mounted).toBe(true)
    expect((await ctx.feature.bindRoot({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', path: '/srv/a', actions: ['read'], optIns: {},
    })).ok).toBe(true)
    expect((await ctx.feature.bindRoot({
      origin: ORIGIN, environmentId: 'env-b', rootId: 'root-b', path: '/srv/b', actions: ['read', 'write'], optIns: {},
    })).ok).toBe(true)
    const result = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'big.txt' },
      to: { environmentId: 'env-b', rootId: 'root-b', relativePath: 'dest.txt' },
    })
    expect(result.ok && result.value.status).toBe('denied')
    if (result.ok) expect(result.value.code).toBe('copy-too-large')
    expect(transport.calls.read).toBe(0)
    expect(transport.calls.stage).toBe(0)
  })

  it.each(['env-a', 'env-b'] as const)('recomputes the %s record before publishing a two-ended copy', async changed => {
    const rows: RemoteGrantRecord[] = []
    const ctx = await mountedSetup({ grants: {
      async read() { return ok(structuredClone(rows)) },
      async replace(_origin, row) { rows.push(row); return ok(true) },
    } })
    await bindA(ctx)
    expect(await ctx.feature.bindRoot({
      origin: ORIGIN, environmentId: 'env-b', rootId: 'root-b', path: '/srv/b', actions: ['read', 'write'], optIns: {},
    })).toMatchObject({ ok: true })
    ctx.baseGate.state.onAdmit = request => {
      if (request.operation !== 'remote_copy.publish') return
      // An otherwise equivalent replacement record still has a different
      // Authority digest. The feature projection alone cannot distinguish it.
      const row = rows.find(r => r.environmentId === changed)!
      row.target += ' '
      const { digest: _previous, ...body } = row
      row.digest = digestValue(body)
    }
    expect(await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'env-b', rootId: 'root-b', relativePath: 'dest.txt' },
    })).toMatchObject({ ok: true, value: { status: 'denied', code: 'admission-changed', cleanup: 'done' } })
    expect(ctx.transport.calls.stage).toBe(1)
    expect(ctx.transport.calls.publish).toBe(0)
    expect(ctx.transport.disposedHandles).toBe(ctx.transport.calls.open.length)
    await ctx.feature.dispose()
  })

  it('reports failed cleanup without losing the committed result or skipping either handle', async () => {
    const ctx = await mountedSetup()
    await bindA(ctx)
    expect(await ctx.feature.bindRoot({
      origin: ORIGIN, environmentId: 'env-b', rootId: 'root-b', path: '/srv/b', actions: ['read', 'write'], optIns: {},
    })).toMatchObject({ ok: true })
    vi.spyOn(ctx.transport.port, 'close').mockRejectedValueOnce(new Error('private diagnostic'))
    const result = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'env-b', rootId: 'root-b', relativePath: 'dest.txt' },
    })
    expect(result).toMatchObject({ ok: true, value: { status: 'committed', cleanup: 'failed' } })
    expect(ctx.transport.disposedHandles).toBe(ctx.transport.calls.open.length)
    expect(ctx.transport.calls.publish).toBe(1)
    await ctx.feature.dispose()
  })

  it('commits a verified remote copy and cleans up both endpoints', async () => {
    const ctx = await mountedSetup()
    await bindA(ctx)
    expect((await ctx.feature.bindRoot({
      origin: ORIGIN, environmentId: 'env-b', rootId: 'root-b', path: '/srv/b', actions: ['read', 'write'], optIns: {},
    })).ok).toBe(true)
    const result = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'env-b', rootId: 'root-b', relativePath: 'dest.txt' },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.status).toBe('committed')
      expect(result.value.code).toBe('ok')
      expect(result.value.bytes).toBe(5)
      expect(result.value.sha256).toBe(digestBytes(bytesOf('hello')))
      expect(result.value.digest).toBe(digestBytes(bytesOf('hello')))
      expect(result.value.cleanup).toBe('done')
    }
    expect(ctx.transport.calls.read).toBe(1)
    expect(ctx.transport.calls.stage).toBe(1)
    expect(ctx.transport.calls.publish).toBe(1)
    expect(ctx.transport.calls.open).toHaveLength(4) // 2 bind probes + 2 copy handles
    expect(ctx.transport.disposedHandles).toBe(ctx.transport.calls.open.length)
    expect(ctx.baseGate.state.admissions.map(entry => entry.operation).filter(operation => operation.startsWith('remote_copy'))).toEqual(['remote_copy', 'remote_copy.publish'])
  })

  it('revalidates the gate before publish and denies without publishing when revoked mid-copy', async () => {
    const scope = featureScope({ origin: ORIGIN })
    const baseGate = createTestFeatureGate(scope)
    let hook: ((request: { operation: string }) => Promise<void>) | undefined
    const gate: FeatureGate = {
      probe: origin => baseGate.probe(origin),
      run: async (request, budget, body) => {
        if (hook !== undefined) await hook(request)
        return await baseGate.run(request, budget, body)
      },
    }
    const local = countingLocalIo()
    const ctx = setup({ gate, scope, localIo: local.port })
    const refreshed = await ctx.feature.refresh()
    expect(refreshed.ok && refreshed.value.mounted).toBe(true)
    await bindA(ctx)
    const featureRef = ctx.feature
    hook = async request => {
      if (request.operation === 'remote_copy.publish') {
        hook = undefined
        await featureRef.revokeBinding({ origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a' })
      }
    }
    const result = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'dest.txt' },
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.status).toBe('denied')
      expect(result.value.code).toBe('endpoint-revoked')
      expect(result.value.cleanup).toBe('done')
    }
    expect(ctx.transport.calls.publish).toBe(0)
    expect(local.calls.publish).toBe(0)
    expect(local.calls.cleanup).toBeGreaterThan(0)
  })

  it('refuses staged publication when the local session becomes read-only', async () => {
    const local = countingLocalIo()
    const ctx = await mountedSetup({ localIo: local.port })
    await bindA(ctx)
    ctx.baseGate.state.scopeFor = (_, request) => ok(request.operation === 'remote_copy.publish'
      ? { ...ctx.scope, sessionMode: 'read-only' } : ctx.scope)
    const result = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'dest.txt' },
    })
    expect(result).toMatchObject({ ok: true, value: { status: 'denied', code: 'destination-read-only', cleanup: 'done' } })
    expect(local.calls.publish).toBe(0)
  })

  it('rechecks cancellation before publish, cleans staging, and never commits', async () => {
    const controller = new AbortController()
    const transport = createTransport({
      read: async () => ok({
        async pull() {
          controller.abort()
          return ok(bytesOf('hello'))
        },
        async finish() { return ok({ size: asU64('5'), sha256: digestBytes(bytesOf('hello')) }) },
        async dispose() {},
      }),
    })
    const local = countingLocalIo()
    const ctx = setup({ transport, localIo: local.port })
    const refreshed = await ctx.feature.refresh()
    expect(refreshed.ok && refreshed.value.mounted).toBe(true)
    await bindA(ctx)
    const budget = { signal: controller.signal, deadlineMonoMs: performance.now() + 5_000 }
    const result = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'dest.txt' },
      budget,
    })
    expect(result.ok && result.value.status).toBe('denied')
    if (result.ok) {
      expect(result.value.code).toBe('cancelled')
      expect(result.value.cleanup).toBe('done')
    }
    expect(local.calls.publish).toBe(0)
    expect(local.calls.cleanup).toBeGreaterThan(0)
  })

  it('distinguishes publish denial from unknown outcome and verifies destination digest', async () => {
    const deniedIo = countingLocalIo({ publishResult: () => ({ ok: false, error: { code: 'destination-exists', message: 'raw' } }) })
    const ctx = setup({ localIo: deniedIo.port })
    const refreshed = await ctx.feature.refresh()
    expect(refreshed.ok && refreshed.value.mounted).toBe(true)
    await bindA(ctx)
    const denied = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'dest.txt' },
    })
    expect(denied.ok && denied.value.status).toBe('denied')
    if (denied.ok) {
      expect(denied.value.code).toBe('destination-exists')
      expect(denied.value.cleanup).toBe('done')
    }

    const unknownIo = countingLocalIo({ publishResult: () => ({ ok: false, error: { code: 'connection-lost', message: 'raw ssh failure' } }) })
    const ctx2 = setup({ localIo: unknownIo.port })
    await ctx2.feature.refresh()
    await bindA(ctx2)
    const unknown = await ctx2.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'dest.txt' },
    })
    expect(unknown.ok && unknown.value.status).toBe('outcome-unknown')
    if (unknown.ok) {
      expect(unknown.value.code).toBe('outcome-unknown')
      expect(unknown.value.reconcileId).toBeTruthy()
      expect(unknown.value.message).not.toContain('raw ssh')
    }
    expect(unknownIo.calls.publish).toBe(1)

    const corruptIo = countingLocalIo({ publishResult: () => ({ ok: true, value: `0${'0'.repeat(63)}` as never }) })
    const ctx3 = setup({ localIo: corruptIo.port })
    await ctx3.feature.refresh()
    await bindA(ctx3)
    const corrupt = await ctx3.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'dest.txt' },
    })
    expect(corrupt.ok && corrupt.value.status).toBe('outcome-unknown')
    if (corrupt.ok) {
      expect(corrupt.value.code).toBe('verification-failed')
      expect(corrupt.value.reconcileId).toBeTruthy()
    }
  })

  it('enforces the copy concurrency bound before admission', async () => {
    let releasePull: (() => void) | undefined
    const pullStarted = new Promise<void>(resolve => {
      releasePull = resolve
    })
    const controller = new AbortController()
    const blockingRead = createTransport({
      read: async () => ok({
        async pull(_offset) {
          releasePull?.()
          await new Promise<void>(resolve => {
            const check = () => {
              if (controller.signal.aborted) resolve()
              else setTimeout(check, 5)
            }
            check()
          })
          return ok(new Uint8Array(0))
        },
        async finish() { return ok({ size: asU64('0'), sha256: digestBytes(new Uint8Array(0)) }) },
        async dispose() {},
      }),
    })
    const local = countingLocalIo()
    const ctx = setup({ transport: blockingRead, localIo: local.port, copyConcurrency: 1 })
    await ctx.feature.refresh()
    await bindA(ctx)
    const firstPromise = ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'dest.txt' },
      budget: { signal: controller.signal, deadlineMonoMs: performance.now() + 5_000 },
    })
    await pullStarted
    const second = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'dest.txt' },
    })
    expect(second.ok && second.value.status).toBe('denied')
    if (second.ok) expect(second.value.code).toBe('resource-budget')
    controller.abort()
    await firstPromise
  })
})

describe('bounded remote execution', () => {
  it('requires an exec action and a registered verified binding before any connection', async () => {
    const ctx = await mountedSetup()
    await bindA(ctx, { actions: ['read', 'write'], optIns: {} })
    const opensAfterBind = ctx.transport.calls.open.length
    const result = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/echo', 'hi'],
      timeoutMs: 500,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('action-not-allowed')
    expect(ctx.transport.calls.open).toHaveLength(opensAfterBind)
    expect(ctx.transport.calls.spawn).toHaveLength(0)

    const withheldCtx = await mountedSetup()
    withheldCtx.hostKeys.setPin('host-a.example', 22, undefined)
    const withheld = await bindA(withheldCtx)
    expect(withheld.state).toBe('withheld')
    const withheldResult = await withheldCtx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      command: 'echo hi',
      timeoutMs: 500,
    })
    expect(withheldResult.ok).toBe(false)
    if (!withheldResult.ok) expect(withheldResult.error.code).toBe('endpoint-withheld')
    expect(withheldCtx.transport.calls.spawn).toHaveLength(0)
  })

  it('admits exec twice, spawns on the opened connection, and cleans process and channel', async () => {
    const ctx = await mountedSetup()
    await bindA(ctx)
    const result = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/echo', 'hi'],
      timeoutMs: 500,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.status).toBe('exited')
      expect(result.value.code).toBe('ok')
      expect(result.value.exitCode).toBe(0)
      expect(result.value.cleanup).toBe('done')
    }
    expect(ctx.baseGate.state.admissions.map(entry => entry.operation).filter(operation => operation.startsWith('remote_bash'))).toEqual(['remote_bash', 'remote_bash.spawn'])
    expect(ctx.transport.calls.open).toHaveLength(2) // bind probe + exec connection
    expect(ctx.transport.calls.spawn).toHaveLength(1)
    expect(ctx.transport.disposedHandles).toBe(ctx.transport.calls.open.length)
    expect(ctx.transport.calls.close).toBeGreaterThanOrEqual(1)
  })

  it('rejects a retired mount generation even after a successful remount before spawn', async () => {
    const ctx = await mountedSetup()
    await bindA(ctx)
    const run = ctx.baseGate.run
    ctx.baseGate.run = async (request, budget, body) => {
      if (request.operation === 'remote_bash.spawn') {
        ctx.store.setSettings(fullSettings({ enabled: false }))
        await ctx.feature.refresh()
        ctx.store.setSettings(fullSettings())
        await ctx.feature.refresh()
      }
      return run(request, budget, body)
    }
    const result = await ctx.feature.remoteBash({ origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', argv: ['echo'], timeoutMs: 500 })
    expect(result).toMatchObject({ ok: false, error: { code: 'admission-changed' } })
    expect(ctx.transport.calls.spawn).toHaveLength(0)
  })

  it('never spawns when revocation lands between the two ordered admissions', async () => {
    const scope = featureScope({ origin: ORIGIN })
    const baseGate = createTestFeatureGate(scope)
    const featureHolder: { current?: ReturnType<typeof createRemoteFeature> } = {}
    let revoked = false
    const gate: FeatureGate = {
      probe: origin => baseGate.probe(origin),
      run: async (request, budget, body) => {
        if (!revoked && request.operation === 'remote_bash.spawn' && featureHolder.current !== undefined) {
          revoked = true
          await featureHolder.current.revokeBinding({ origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a' })
        }
        return await baseGate.run(request, budget, body)
      },
    }
    const transport = createTransport()
    const ctx = setup({ gate, scope, transport })
    const refreshed = await ctx.feature.refresh()
    expect(refreshed.ok && refreshed.value.mounted).toBe(true)
    featureHolder.current = ctx.feature
    await bindA(ctx)
    const result = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/echo', 'hi'],
      timeoutMs: 500,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('endpoint-revoked')
    expect(transport.calls.spawn).toHaveLength(0)
    expect(transport.calls.open.filter(endpoint => endpoint.environmentId === 'env-a')).toHaveLength(2)
  })

  it('truncates stdout/stderr previews with explicit flags within the 64 KiB / 128 KiB budget', async () => {
    const big = new Uint8Array(70_000).fill(97)
    const bigErr = new Uint8Array(70_000).fill(98)
    const transport = createTransport({
      spawn: async request => ok(createSpawnHandle(request.callId, {
        exitCode: 0,
        chunks: [
          { stream: 'stdout', chunk: big },
          { stream: 'stderr', chunk: bigErr },
        ],
      }).handle),
    })
    const ctx = setup({ transport })
    const refreshed = await ctx.feature.refresh()
    expect(refreshed.ok && refreshed.value.mounted).toBe(true)
    await bindA(ctx)
    const result = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/big'],
      timeoutMs: 500,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.status).toBe('exited')
      expect(result.value.stdoutBytes).toBe(70_000)
      expect(result.value.stderrBytes).toBe(70_000)
      expect(result.value.truncated).toEqual({ stdout: true, stderr: true })
      expect(new TextEncoder().encode(result.value.stdout).length).toBeLessThanOrEqual(REMOTE_LIMITS.stdoutBytes)
      expect(new TextEncoder().encode(result.value.stderr).length).toBeLessThanOrEqual(REMOTE_LIMITS.stderrBytes)
      expect(result.value.stdout.length).toBe(REMOTE_LIMITS.stdoutBytes)
      expect(result.value.stderr.length).toBe(REMOTE_LIMITS.stderrBytes)
    }

    // Requested per-stream cap smaller than the default is respected.
    const smallCtx = setup({
      transport: createTransport({
        spawn: async request => ok(createSpawnHandle(request.callId, {
          exitCode: 0,
          chunks: [{ stream: 'stdout', chunk: new Uint8Array(2000).fill(97) }],
        }).handle),
      }),
    })
    await smallCtx.feature.refresh()
    await bindA(smallCtx)
    const small = await smallCtx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/big'],
      timeoutMs: 500,
      maxOutputBytes: 256,
    })
    expect(small.ok && small.value.stdout.length).toBe(256)
    if (small.ok) expect(small.value.truncated.stdout).toBe(true)
  })

  it('distinguishes timeout and cancellation with termination and cleanup', async () => {
    let timedHandle: ReturnType<typeof createSpawnHandle> | undefined
    const timeoutTransport = createTransport({
      spawn: async request => {
        timedHandle = createSpawnHandle(request.callId, { terminateResolvesExit: true })
        return ok(timedHandle.handle)
      },
    })
    const timeoutCtx = setup({ transport: timeoutTransport })
    await timeoutCtx.feature.refresh()
    await bindA(timeoutCtx)
    const timedOut = await timeoutCtx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/hang'],
      timeoutMs: 25,
    })
    expect(timedOut.ok).toBe(true)
    if (timedOut.ok) {
      expect(timedOut.value.status).toBe('timeout')
      expect(timedOut.value.code).toBe('timeout')
      expect(timedOut.value.cleanup).toBe('done')
    }
    expect(timedHandle?.terminated).toBe(1)

    let cancelledHandle: ReturnType<typeof createSpawnHandle> | undefined
    const cancelTransport = createTransport({
      spawn: async request => {
        cancelledHandle = createSpawnHandle(request.callId, { terminateResolvesExit: true })
        return ok(cancelledHandle.handle)
      },
    })
    const cancelCtx = setup({ transport: cancelTransport })
    await cancelCtx.feature.refresh()
    await bindA(cancelCtx)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 10)
    const cancelled = await cancelCtx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/hang'],
      timeoutMs: 1000,
      signal: controller.signal,
    })
    expect(cancelled.ok).toBe(true)
    if (cancelled.ok) {
      expect(cancelled.value.status).toBe('cancelled')
      expect(cancelled.value.code).toBe('cancelled')
      expect(cancelled.value.cleanup).toBe('done')
    }
    expect(cancelledHandle?.terminated).toBe(1)
  })

  it('reports outcome-unknown with a reconcile id and never replays the spawn', async () => {
    const reconcileId = asId('reconcile-fixed-1')
    const transport = createTransport({
      spawn: async request => {
        const handle = createSpawnHandle(request.callId, {
          reconcileId: 'reconcile-fixed-1',
          exitResult: Promise.resolve({ ok: false as const, error: { code: 'connection-lost', message: 'raw ssh secret' } }),
        })
        return ok(handle.handle)
      },
    })
    const ctx = setup({ transport })
    await ctx.feature.refresh()
    await bindA(ctx)
    const result = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/any'],
      timeoutMs: 500,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.status).toBe('outcome-unknown')
      expect(result.value.code).toBe('outcome-unknown')
      expect(result.value.reconcileId).toBe(reconcileId)
      expect(result.value.message).not.toContain('raw ssh')
      expect(result.value.message).not.toContain('secret')
    }
    expect(transport.calls.spawn).toHaveLength(1)

    let unknownHandle: ReturnType<typeof createSpawnHandle> | undefined
    const noConfirmTransport = createTransport({
      spawn: async request => {
        unknownHandle = createSpawnHandle(request.callId, {
          reconcileId: 'reconcile-hang',
          waitForExitResult: false,
          exitResult: new Promise(() => undefined),
        })
        unknownHandle.emit('stdout', bytesOf('partial'))
        return ok(unknownHandle.handle)
      },
    })
    const ctx2 = setup({ transport: noConfirmTransport })
    await ctx2.feature.refresh()
    await bindA(ctx2)
    const hanging = await ctx2.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/hang'],
      timeoutMs: 20,
    })
    expect(hanging.ok).toBe(true)
    if (hanging.ok) {
      expect(hanging.value.status).toBe('outcome-unknown')
      expect(hanging.value.reconcileId).toBe(asId('reconcile-hang'))
      expect(hanging.value.stdout).toBe('partial')
      expect(hanging.value.cleanup).toBe('done')
    }
    expect(unknownHandle?.disposed).toBe(1)
    expect(noConfirmTransport.calls.spawn).toHaveLength(1)
  })
})

describe('failure classification and minimisation', () => {
  it('maps foreign kinds to distinguishable fixed codes', () => {
    expect(mapRemoteFailure('ssh-wrong-version')).toBe('wrong-version')
    expect(mapRemoteFailure('missing-ssh-package')).toBe('missing-package')
    expect(mapRemoteFailure('capability-unavailable')).toBe('capability-missing')
    expect(mapRemoteFailure('endpoint-unregistered')).toBe('endpoint-not-registered')
    expect(mapRemoteFailure('endpoint-withdrawn')).toBe('endpoint-revoked')
    expect(mapRemoteFailure('econnrefused')).toBe('connection-failed')
    expect(mapRemoteFailure('deadline-exceeded')).toBe('timeout')
    expect(mapRemoteFailure('aborted')).toBe('cancelled')
    expect(mapRemoteFailure('uncertain')).toBe('outcome-unknown')
    expect(REMOTE_ERROR_MAP['connection-lost']).toBe('connection-failed')
  })

  it('sanitizes raw SSH diagnostics, credentials and paths to fixed messages', () => {
    const raw = new Error('ssh: connect to host secret.internal port 22: Permission denied (publickey); -----BEGIN OPENSSH PRIVATE KEY-----')
    const sanitized = sanitizeRemoteFailure(raw)
    expect(sanitized.code).toBe('operation-failed')
    expect(sanitized.message).not.toContain('secret.internal')
    expect(sanitized.message).not.toContain('PRIVATE KEY')
    expect(sanitized.message).not.toContain('Permission denied')

    const coded = sanitizeRemoteFailure({ code: 'connection-lost', message: 'raw stderr /home/alice/.ssh/id_ed25519' })
    expect(coded.code).toBe('connection-failed')
    expect(coded.message).not.toContain('/home/alice')
    expect(coded.message).not.toContain('raw stderr')

    const fixed = sanitizeRemoteFailure({ ok: false, error: { code: 'host-key-mismatch', message: 'raw secrets' } })
    expect(fixed.code).toBe('host-key-mismatch')
    expect(fixed.message).not.toContain('raw secrets')
  })
})

type WindowsProbeConfig = {
  probe?: () => Promise<ReturnType<typeof ok<{
    windowsOpenssh: boolean
    wsl: boolean
    trusted: readonly (
      | { kind: 'windows-openssh' }
      | { kind: 'wsl-bridge'; distribution: string }
    )[]
  }>>>
  deploy?: (selectionId: string, version: number) => Promise<ReturnType<typeof ok<{
    selectionId: string
    deploymentId: string
    pins: readonly string[]
    treeDigest: string
    evidenceDigest: string
  }>>>
  prove?: (phase: 'prepare' | 'confirm', selectionId: string) => Promise<ReturnType<typeof ok<{
    selectionId: string
    proofDigest: string
    proven: true
  }>>>
  record?: () => Promise<ReturnType<typeof ok<{ recorded: true }>>>
}

function createWindowsPorts(config: WindowsProbeConfig = {}) {
  const calls = {
    probe: 0,
    deploy: [] as Array<{ selectionId: string; version: number }>,
    prove: [] as Array<{ phase: 'prepare' | 'confirm'; selectionId: string }>,
    record: 0,
  }
  let deploySeq = 0
  let proofSeq = 0
  const ports = {
    async probe() {
      calls.probe += 1
      if (config.probe !== undefined) return await config.probe() as never
      return ok({
        windowsOpenssh: true,
        wsl: true,
        trusted: [
          { kind: 'windows-openssh' as const },
          { kind: 'wsl-bridge' as const, distribution: 'Ubuntu' },
        ],
      }) as never
    },
    async deploy(request: { selectionId: string; version: number }) {
      calls.deploy.push({ selectionId: request.selectionId, version: request.version })
      if (config.deploy !== undefined) return await config.deploy(request.selectionId, request.version) as never
      deploySeq += 1
      return ok({
        selectionId: request.selectionId,
        deploymentId: `dep-${deploySeq}`,
        pins: [`SHA256:${'P'.repeat(43)}`],
        treeDigest: digestValue({ tree: deploySeq }),
        evidenceDigest: digestValue({ evidence: deploySeq }),
      }) as never
    },
    async prove(request: { phase: 'prepare' | 'confirm'; selectionId: string }) {
      calls.prove.push({ phase: request.phase, selectionId: request.selectionId })
      if (config.prove !== undefined) return await config.prove(request.phase, request.selectionId) as never
      proofSeq += 1
      return ok({
        selectionId: request.selectionId,
        proofDigest: digestValue({ proof: proofSeq }),
        proven: true as const,
      }) as never
    },
    async record() {
      calls.record += 1
      if (config.record !== undefined) return await config.record() as never
      return ok({ recorded: true as const }) as never
    },
  }
  return { ports, calls }
}

function createWindowsStore() {
  let state: {
    version: number
    selection: { kind: 'windows-openssh' } | { kind: 'wsl-bridge'; distribution?: string } | null
    backend: 'windows-openssh' | 'wsl-bridge' | null
    stage: 'unset' | 'prepared' | 'switching' | 'active' | 'unavailable' | 'failed'
    active: boolean
    generation: string | null
    selectionId: string | null
    retired: string[]
    evidenceDigest?: string
    failureCode?: string
  } = {
    version: 0,
    selection: null,
    backend: null,
    stage: 'unset',
    active: false,
    generation: null,
    selectionId: null,
    retired: [],
  }
  let failNextCas = false
  const store = {
    async load() { return ok(state) as never },
    async compareAndSwap(expectedVersion: number, next: { [key: string]: unknown }) {
      if (failNextCas) {
        failNextCas = false
        return { ok: false as const, error: { code: 'revision-conflict', message: 'cas conflict' } }
      }
      if (state.version !== expectedVersion) {
        return { ok: false as const, error: { code: 'revision-conflict', message: 'cas conflict' } }
      }
      state = { ...(next as typeof state), version: expectedVersion + 1 }
      return ok(state) as never
    },
  }
  return {
    store,
    get state() { return state },
    failNextCas() { failNextCas = true },
    bumpVersion() { state = { ...state, version: state.version + 1 } },
  }
}

describe('Windows initiator manager (B/C independent two-phase switch)', () => {
  it('allows only trusted installed selections and defers unsupported WSL capabilities without deploy', async () => {
    const wslDisabledPorts = createWindowsPorts()
    const disabled = createWindowsInitiatorManager({
      ports: wslDisabledPorts.ports as never,
      store: createWindowsStore().store as never,
      trusted: [{ kind: 'windows-openssh' }, { kind: 'wsl-bridge', distribution: 'Ubuntu' }],
      platform: 'win32',
      wslEnabled: false,
    })
    const openssh = await disabled.prepare({ kind: 'windows-openssh' })
    expect(openssh.ok).toBe(true)
    const deploysBefore = wslDisabledPorts.calls.deploy.length
    const deferredDisabled = await disabled.prepare({ kind: 'wsl-bridge', distribution: 'Ubuntu' })
    expect(deferredDisabled.ok).toBe(false)
    if (!deferredDisabled.ok) expect(deferredDisabled.error.code).toBe('windows-initiator-deferred')
    expect(wslDisabledPorts.calls.deploy.length).toBe(deploysBefore)

    for (const overrides of [
      {},
      { wslEnabled: true, bridgeSupported: true },
      { wslEnabled: true, wslDeploymentAcked: true },
      { bridgeSupported: true, wslDeploymentAcked: true },
      { arch: 'arm64', wslEnabled: true, wslDeploymentAcked: true, bridgeSupported: true },
      { arch: 'x64', wslEnabled: true, wslDeploymentAcked: true, bridgeSupported: false },
      { arch: 'x64', wslEnabled: true, wslDeploymentAcked: false, bridgeSupported: true },
    ]) {
      const ports = createWindowsPorts()
      const manager = createWindowsInitiatorManager({
        ports: ports.ports as never,
        store: createWindowsStore().store as never,
        trusted: [{ kind: 'wsl-bridge', distribution: 'Ubuntu' }],
        platform: 'win32',
        ...overrides,
      })
      const result = await manager.prepare({ kind: 'wsl-bridge', distribution: 'Ubuntu' })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('windows-initiator-deferred')
      expect(ports.calls.deploy).toHaveLength(0)
    }

    const untrustedPorts = createWindowsPorts()
    const untrusted = createWindowsInitiatorManager({
      ports: untrustedPorts.ports as never,
      store: createWindowsStore().store as never,
      trusted: [{ kind: 'wsl-bridge', distribution: 'Ubuntu' }],
      platform: 'win32',
      wslEnabled: true,
      wslDeploymentAcked: true,
      bridgeSupported: true,
    })
    const notInstalled = await untrusted.prepare({ kind: 'wsl-bridge', distribution: 'Debian' })
    expect(notInstalled.ok).toBe(false)
    if (!notInstalled.ok) expect(notInstalled.error.code).toBe('initiator-not-installed')
    expect(untrustedPorts.calls.deploy).toHaveLength(0)

    const invalid = await untrusted.prepare({ kind: 'other' })
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.error.code).toBe('invalid-selection')

    const clientPinsPorts = createWindowsPorts()
    const clientPins = createWindowsInitiatorManager({
      ports: clientPinsPorts.ports as never,
      store: createWindowsStore().store as never,
      trusted: [{ kind: 'windows-openssh' }],
      platform: 'win32',
    })
    const pinned = await clientPins.prepare({ kind: 'windows-openssh' }, {
      pins: ['client-pin'],
      treeDigest: '0'.repeat(64),
      deployed: true,
    })
    expect(pinned.ok).toBe(false)
    if (!pinned.ok) expect(pinned.error.code).toBe('client-authority-rejected')
    expect(clientPinsPorts.calls.deploy).toHaveLength(0)

    const wrongPlatform = createWindowsInitiatorManager({
      ports: createWindowsPorts().ports as never,
      store: createWindowsStore().store as never,
      trusted: [{ kind: 'windows-openssh' }],
      platform: 'linux',
    })
    const unavailable = await wrongPlatform.resolveSelection({ kind: 'windows-openssh' })
    expect(unavailable.ok).toBe(false)
    if (!unavailable.ok) expect(unavailable.error.code).toBe('windows-initiator-unavailable')
  })

  it('leaves the old generation active and writes no record when prepare or prove fails before confirmation', async () => {
    const config: WindowsProbeConfig = {}
    const ports = createWindowsPorts(config)
    const store = createWindowsStore()
    const manager = createWindowsInitiatorManager({
      ports: ports.ports as never,
      store: store.store as never,
      trusted: [{ kind: 'windows-openssh' }],
      platform: 'win32',
    })
    const first = await manager.prepare({ kind: 'windows-openssh' })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const confirmed = await manager.confirmSwitch(first.value.selectionId as never, true)
    expect(confirmed.ok && confirmed.value.active).toBe(true)
    if (!confirmed.ok) return
    const activeState = store.state
    const oldGeneration = confirmed.value.generation
    const version = store.state.version
    expect(store.state.stage).toBe('active')

    config.deploy = async () => ({ ok: false, error: { code: 'deployment-failed', message: 'raw' } })
    const failedDeploy = await manager.prepare({ kind: 'windows-openssh' })
    expect(failedDeploy.ok).toBe(false)
    if (!failedDeploy.ok) expect(failedDeploy.error.code).toBe('deployment-failed')
    expect(store.state).toEqual(activeState)
    expect(store.state.version).toBe(version)
    expect(store.state.active).toBe(true)

    config.deploy = undefined
    config.prove = async phase => phase === 'prepare'
      ? { ok: false, error: { code: 'proof-failed', message: 'raw' } }
      : { ok: true, value: { selectionId: 'x', proofDigest: digestValue('p'), proven: true } }
    const failedProof = await manager.prepare({ kind: 'windows-openssh' })
    expect(failedProof.ok).toBe(false)
    if (!failedProof.ok) expect(failedProof.error.code).toBe('proof-failed')
    expect(store.state).toEqual(activeState)
    expect(store.state.version).toBe(version)
    expect(store.state.active).toBe(true)
    expect(store.state.generation).toBe(oldGeneration)
    const status = await manager.status()
    expect(status.ok && status.value.active).toBe(true)
  })

  it('retires the old generation on confirm and activates the new one only after proof', async () => {
    const ports = createWindowsPorts()
    const store = createWindowsStore()
    const manager = createWindowsInitiatorManager({
      ports: ports.ports as never,
      store: store.store as never,
      trusted: [{ kind: 'windows-openssh' }, { kind: 'wsl-bridge', distribution: 'Ubuntu' }],
      platform: 'win32',
      wslEnabled: true,
      wslDeploymentAcked: true,
      bridgeSupported: true,
    })
    const prepared = await manager.prepare({ kind: 'windows-openssh' })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const pendingStatus = await manager.status()
    expect(pendingStatus.ok && pendingStatus.value.pendingStage).toBe('prepared')
    expect(pendingStatus.ok && pendingStatus.value.active).toBe(false)
    expect(store.state.version).toBe(0)

    const unconfirmed = await manager.confirmSwitch(prepared.value.selectionId as never, false)
    expect(unconfirmed.ok).toBe(false)
    if (!unconfirmed.ok) expect(unconfirmed.error.code).toBe('confirmation-required')
    expect(store.state.version).toBe(0)

    const confirmed = await manager.confirmSwitch(prepared.value.selectionId as never, true)
    expect(confirmed.ok).toBe(true)
    if (!confirmed.ok) return
    expect(confirmed.value.active).toBe(true)
    expect(confirmed.value.backend).toBe('windows-openssh')
    expect(confirmed.value.stage).toBe('active')
    expect(confirmed.value.generation).toBeTruthy()
    const oldGeneration = confirmed.value.generation!
    expect(confirmed.value.retired).toEqual([])

    const secondPrepared = await manager.prepare({ kind: 'wsl-bridge', distribution: 'Ubuntu' })
    expect(secondPrepared.ok).toBe(true)
    if (!secondPrepared.ok) return
    const switched = await manager.confirmSwitch(secondPrepared.value.selectionId as never, true)
    expect(switched.ok).toBe(true)
    if (!switched.ok) return
    expect(switched.value.active).toBe(true)
    expect(switched.value.backend).toBe('wsl-bridge')
    expect(switched.value.retired).toContain(oldGeneration)
    expect(switched.value.generation).not.toBe(oldGeneration)
    expect(ports.calls.record).toBe(2)
    const finalStatus = await manager.status()
    expect(finalStatus.ok && finalStatus.value.stage).toBe('active')
    expect(finalStatus.ok && finalStatus.value.backend).toBe('wsl-bridge')
  })

  it('keeps the new generation unavailable after confirmation when post-confirm proof or record fails, with no fallback', async () => {
    const config: WindowsProbeConfig = {}
    const ports = createWindowsPorts(config)
    const store = createWindowsStore()
    const manager = createWindowsInitiatorManager({
      ports: ports.ports as never,
      store: store.store as never,
      trusted: [{ kind: 'windows-openssh' }, { kind: 'wsl-bridge', distribution: 'Ubuntu' }],
      platform: 'win32',
      wslEnabled: true,
      wslDeploymentAcked: true,
      bridgeSupported: true,
    })
    const first = await manager.prepare({ kind: 'windows-openssh' })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const firstConfirmed = await manager.confirmSwitch(first.value.selectionId as never, true)
    expect(firstConfirmed.ok && firstConfirmed.value.active).toBe(true)
    if (!firstConfirmed.ok) return
    const oldGeneration = firstConfirmed.value.generation!

    config.prove = async (phase, selectionId) => phase === 'prepare'
      ? { ok: true, value: { selectionId, proofDigest: digestValue('prep'), proven: true } }
      : { ok: false, error: { code: 'proof-failed', message: 'raw post-confirm' } }
    const second = await manager.prepare({ kind: 'wsl-bridge', distribution: 'Ubuntu' })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    const recordBefore = ports.calls.record
    const switched = await manager.confirmSwitch(second.value.selectionId as never, true)
    expect(switched.ok).toBe(true)
    if (!switched.ok) return
    expect(switched.value.active).toBe(false)
    expect(switched.value.stage).toBe('unavailable')
    expect(switched.value.failureCode).toBe('proof-failed')
    expect(switched.value.generation).toBeNull()
    expect(switched.value.retired).toContain(oldGeneration)
    expect(ports.calls.record).toBe(recordBefore)
    const status = await manager.status()
    expect(status.ok && status.value.active).toBe(false)
    expect(status.ok && status.value.failureCode).toBe('proof-failed')
    const replay = await manager.confirmSwitch(second.value.selectionId as never, true)
    expect(replay.ok).toBe(false)
    if (!replay.ok) expect(replay.error.code).toBe('selection-stale')

    // Record failure after a successful confirm proof also leaves it unavailable.
    config.prove = undefined
    config.record = async () => ({ ok: false, error: { code: 'deployment-failed', message: 'raw' } })
    const third = await manager.prepare({ kind: 'windows-openssh' })
    expect(third.ok).toBe(true)
    if (!third.ok) return
    const recordFailed = await manager.confirmSwitch(third.value.selectionId as never, true)
    expect(recordFailed.ok && recordFailed.value.active).toBe(false)
    if (recordFailed.ok) {
      expect(recordFailed.value.stage).toBe('unavailable')
      expect(recordFailed.value.failureCode).toBe('deployment-failed')
      expect(recordFailed.value.retired).toContain(oldGeneration)
    }
  })

  it('expires, cancels and owner-binds pending switches while exposing the exact plan', async () => {
    let nowMs = 1_000
    const ports = createWindowsPorts()
    const store = createWindowsStore()
    const manager = createWindowsInitiatorManager({
      ports: ports.ports as never,
      store: store.store as never,
      trusted: [{ kind: 'windows-openssh' }],
      platform: 'win32',
      nowMonoMs: () => nowMs,
      pendingTtlMs: 100,
    })
    const ownerA = { origin: { session: asId('session-a'), epoch: asId('epoch-a'), hostRun: asId('run-a') } }
    const ownerB = { origin: { session: asId('session-b'), epoch: asId('epoch-b'), hostRun: asId('run-b') } }
    const prepared = await manager.prepare({ kind: 'windows-openssh' }, {}, ownerA)
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(prepared.value).toMatchObject({
      planId: prepared.value.selectionId,
      stage: 'prepared',
      backend: 'windows-openssh',
      expiresAtMonoMs: 1_100,
    })
    expect(prepared.value.pins?.length).toBeGreaterThan(0)
    expect(prepared.value.treeDigest).toMatch(/^[0-9a-f]{64}$/u)
    const wrongOwner = await manager.confirmSwitch(prepared.value.selectionId, true, ownerB)
    expect(wrongOwner.ok).toBe(false)
    if (!wrongOwner.ok) expect(wrongOwner.error.code).toBe('selection-stale')
    expect(await manager.cancelSwitch(prepared.value.selectionId, ownerB)).toMatchObject({
      ok: false, error: { code: 'selection-stale' },
    })
    expect(await manager.cancelSwitch(prepared.value.selectionId, ownerA)).toEqual(ok(true))
    expect(await manager.confirmSwitch(prepared.value.selectionId, true, ownerA)).toMatchObject({
      ok: false, error: { code: 'selection-stale' },
    })

    const expiring = await manager.prepare({ kind: 'windows-openssh' }, {}, ownerA)
    expect(expiring.ok).toBe(true)
    if (!expiring.ok) return
    nowMs = 1_100
    const status = await manager.status(ownerA)
    expect(status.ok).toBe(true)
    if (status.ok) expect(status.value.pendingSelectionId).toBeUndefined()
    expect(await manager.confirmSwitch(expiring.value.selectionId, true, ownerA)).toMatchObject({
      ok: false, error: { code: 'selection-stale' },
    })
    expect(store.state.version).toBe(0)
  })

  it('rejects stale or raced switches via the store CAS version', async () => {
    const ports = createWindowsPorts()
    const store = createWindowsStore()
    const manager = createWindowsInitiatorManager({
      ports: ports.ports as never,
      store: store.store as never,
      trusted: [{ kind: 'windows-openssh' }],
      platform: 'win32',
    })
    const first = await manager.prepare({ kind: 'windows-openssh' })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const confirmed = await manager.confirmSwitch(first.value.selectionId as never, true)
    expect(confirmed.ok && confirmed.value.active).toBe(true)
    if (!confirmed.ok) return

    const stale = await manager.prepare({ kind: 'windows-openssh' })
    expect(stale.ok).toBe(true)
    if (!stale.ok) return
    store.bumpVersion()
    const staleResult = await manager.confirmSwitch(stale.value.selectionId as never, true)
    expect(staleResult.ok).toBe(false)
    if (!staleResult.ok) expect(staleResult.error.code).toBe('selection-stale')
    expect(store.state.active).toBe(true)
    expect(store.state.generation).toBe(confirmed.value.generation)

    const raced = await manager.prepare({ kind: 'windows-openssh' })
    expect(raced.ok).toBe(true)
    if (!raced.ok) return
    store.failNextCas()
    const racedResult = await manager.confirmSwitch(raced.value.selectionId as never, true)
    expect(racedResult.ok).toBe(false)
    if (!racedResult.ok) expect(racedResult.error.code).toBe('revision-conflict')
    expect(store.state.active).toBe(true)
    expect(store.state.generation).toBe(confirmed.value.generation)
  })

  it('fails closed on probe and store faults without touching the deploy port', async () => {
    const probeDown = createWindowsPorts({ probe: async () => fail('outcome-unknown', 'probe lost') as never })
    const openssh = createWindowsInitiatorManager({
      ports: probeDown.ports as never,
      store: createWindowsStore().store as never,
      trusted: [{ kind: 'windows-openssh' }],
      platform: 'win32',
    })
    const denied = await openssh.prepare({ kind: 'windows-openssh' })
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('windows-initiator-unavailable')

    const wslPorts = createWindowsPorts({ probe: async () => fail('outcome-unknown', 'probe lost') as never })
    const wsl = createWindowsInitiatorManager({
      ports: wslPorts.ports as never,
      store: createWindowsStore().store as never,
      trusted: [{ kind: 'wsl-bridge', distribution: 'Ubuntu' }],
      platform: 'win32',
      wslEnabled: true,
      wslDeploymentAcked: true,
      bridgeSupported: true,
    })
    const wslDenied = await wsl.prepare({ kind: 'wsl-bridge', distribution: 'Ubuntu' })
    expect(wslDenied.ok).toBe(false)
    if (!wslDenied.ok) expect(wslDenied.error.code).toBe('windows-initiator-unavailable')
    expect(probeDown.calls.deploy).toHaveLength(0)
    expect(wslPorts.calls.deploy).toHaveLength(0)

    const downPorts = createWindowsPorts()
    const storeDown = {
      async load() { return fail('io-error', 'store read failed') as never },
      async compareAndSwap() { return fail('io-error', 'unreachable') as never },
    }
    const broken = createWindowsInitiatorManager({
      ports: downPorts.ports as never,
      store: storeDown as never,
      trusted: [{ kind: 'windows-openssh' }],
      platform: 'win32',
    })
    const prepared = await broken.prepare({ kind: 'windows-openssh' })
    expect(prepared.ok).toBe(false)
    if (!prepared.ok) expect(prepared.error.code).toBe('storage-failed')
    const status = await broken.status()
    expect(status.ok).toBe(false)
    if (!status.ok) expect(status.error.code).toBe('storage-failed')
    expect(downPorts.calls.deploy).toHaveLength(0)
    expect(downPorts.calls.prove).toHaveLength(0)
    expect(downPorts.calls.record).toBe(0)
  })

  it('bounds the pending switch queue and fails closed after dispose', async () => {
    const ports = createWindowsPorts()
    const manager = createWindowsInitiatorManager({
      ports: ports.ports as never,
      store: createWindowsStore().store as never,
      trusted: [{ kind: 'windows-openssh' }],
      platform: 'win32',
    })
    for (let i = 0; i < 64; i++) {
      const prepared = await manager.prepare({ kind: 'windows-openssh' })
      expect(prepared.ok).toBe(true)
    }
    expect(ports.calls.deploy).toHaveLength(64)
    const overflowing = await manager.prepare({ kind: 'windows-openssh' })
    expect(overflowing.ok).toBe(false)
    if (!overflowing.ok) expect(overflowing.error.code).toBe('resource-budget')
    expect(ports.calls.deploy).toHaveLength(64)

    await manager.dispose()
    const disposed = await manager.prepare({ kind: 'windows-openssh' })
    expect(disposed.ok).toBe(false)
    if (!disposed.ok) expect(disposed.error.code).toBe('windows-initiator-unavailable')
    const status = await manager.status()
    expect(status.ok).toBe(false)
    if (!status.ok) expect(status.error.code).toBe('windows-initiator-unavailable')
    const resolved = await manager.resolveSelection({ kind: 'windows-openssh' })
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.error.code).toBe('windows-initiator-unavailable')
  })

  it('keeps the retired old generation when the B→C unavailable write-back loses the CAS race', async () => {
    const config: WindowsProbeConfig = {}
    const ports = createWindowsPorts(config)
    type StoreState = {
      version: number
      selection: { kind: 'windows-openssh' } | { kind: 'wsl-bridge'; distribution?: string } | null
      backend: 'windows-openssh' | 'wsl-bridge' | null
      stage: 'unset' | 'prepared' | 'switching' | 'active' | 'unavailable' | 'failed'
      active: boolean
      generation: string | null
      selectionId: string | null
      retired: string[]
      evidenceDigest?: string
      failureCode?: string
    }
    let state: StoreState = {
      version: 0,
      selection: null,
      backend: null,
      stage: 'unset',
      active: false,
      generation: null,
      selectionId: null,
      retired: [],
    }
    const casAttempts: Array<{ expectedVersion: number; next: StoreState }> = []
    const store = {
      async load() { return ok(state) as never },
      async compareAndSwap(expectedVersion: number, next: StoreState) {
        casAttempts.push({ expectedVersion, next })
        // The unavailable write-back after the B→C switch CAS loses the race.
        if (casAttempts.length === 4 || state.version !== expectedVersion) {
          return { ok: false as const, error: { code: 'revision-conflict', message: 'cas conflict' } }
        }
        state = { ...next, version: expectedVersion + 1 }
        return ok(state) as never
      },
    }
    const manager = createWindowsInitiatorManager({
      ports: ports.ports as never,
      store: store as never,
      trusted: [{ kind: 'windows-openssh' }, { kind: 'wsl-bridge', distribution: 'Ubuntu' }],
      platform: 'win32',
      wslEnabled: true,
      wslDeploymentAcked: true,
      bridgeSupported: true,
    })
    const first = await manager.prepare({ kind: 'windows-openssh' })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const confirmed = await manager.confirmSwitch(first.value.selectionId as never, true)
    expect(confirmed.ok && confirmed.value.active).toBe(true)
    if (!confirmed.ok) return
    const oldGeneration = confirmed.value.generation!

    config.prove = async (phase, selectionId) => phase === 'prepare'
      ? { ok: true, value: { selectionId, proofDigest: digestValue('prep'), proven: true } }
      : { ok: false, error: { code: 'proof-failed', message: 'raw post-confirm' } }
    const second = await manager.prepare({ kind: 'wsl-bridge', distribution: 'Ubuntu' })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    const switched = await manager.confirmSwitch(second.value.selectionId as never, true)
    expect(switched.ok).toBe(false)
    if (!switched.ok) expect(switched.error.code).toBe('revision-conflict')

    // The unavailable write-back was actually attempted, carrying the B→C
    // switch state: C backend selected, old generation retired, nothing active.
    expect(casAttempts).toHaveLength(4)
    const writeBack = casAttempts[3]!
    expect(writeBack.expectedVersion).toBe(confirmed.value.version + 1)
    expect(writeBack.next).toMatchObject({
      stage: 'unavailable',
      backend: 'wsl-bridge',
      active: false,
      generation: null,
      selectionId: second.value.selectionId,
      failureCode: 'proof-failed',
    })
    expect(writeBack.next.retired).toContain(oldGeneration)

    // After the lost race the persisted state is the B→C switching write with
    // the retired old generation and no active generation.
    expect(state).toMatchObject({
      stage: 'switching',
      backend: 'wsl-bridge',
      active: false,
      generation: null,
      selectionId: second.value.selectionId,
    })
    expect(state.retired).toContain(oldGeneration)
    expect(state.version).toBe(confirmed.value.version + 1)
    expect(ports.calls.record).toBe(1)
  })
})

describe('cross-subsystem independence (VOR-17)', () => {
  it('never mutates local scope, writable roots, or other feature state across remote operations', async () => {
    const scope = featureScope({
      origin: ORIGIN,
      roots: [
        { id: 'local-root', path: '/workspace/local-root', access: 'read-write', effective: 'read-write' },
        { id: 'local-ro', path: '/workspace/ro', access: 'read-only', effective: 'read-only' },
      ],
    })
    const snapshot = JSON.stringify(scope)
    const ctx = setup({ scope })
    const refreshed = await ctx.feature.refresh()
    expect(refreshed.ok && refreshed.value.mounted).toBe(true)
    await bindA(ctx)
    const exec = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/echo', 'hi'],
      timeoutMs: 500,
    })
    expect(exec.ok).toBe(true)
    expect(JSON.stringify(scope)).toBe(snapshot)
    expect(ctx.scope.writableRoots).toEqual(['/workspace/local-root'])
    expect(ctx.scope.roots).toHaveLength(2)
    // Streaming/direct operations still leave the local projection untouched.
    const copy = await ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'local-root', relativePath: 'dest.txt' },
    })
    expect(copy.ok).toBe(true)
    expect(JSON.stringify(scope)).toBe(snapshot)

    // Disabling remote tools leaves local scope and roots intact.
    ctx.store.setSettings(fullSettings({ enabled: false }))
    const disabled = await ctx.feature.refresh()
    expect(disabled.ok && disabled.value.mounted).toBe(false)
    expect(ctx.feature.registeredTools()).toEqual([])
    expect(JSON.stringify(scope)).toBe(snapshot)
    expect(ctx.store.state.grants).toHaveLength(1)
    expect(ctx.store.state.grants[0]!.environmentId).toBe('env-a')
  })

  it('unmounts tools before closing the control plane, lets in-flight work finish, and re-enables with a new generation', async () => {
    let pullStartedResolve: (() => void) | undefined
    const pullStarted = new Promise<void>(resolve => { pullStartedResolve = resolve })
    const controller = new AbortController()
    const transport = createTransport({
      read: async () => ok({
        async pull() {
          pullStartedResolve?.()
          await new Promise<void>(resolve => {
            const check = () => {
              if (controller.signal.aborted) resolve()
              else setTimeout(check, 5)
            }
            check()
          })
          return ok(new Uint8Array(0))
        },
        async finish() { return ok({ size: asU64('0'), sha256: digestBytes(new Uint8Array(0)) }) },
        async dispose() {},
      }),
    })
    const local = countingLocalIo()
    const ctx = setup({ transport, localIo: local.port })
    await ctx.feature.refresh()
    await bindA(ctx)
    const oldGeneration = ctx.feature.generation
    const inFlight = ctx.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'dest.txt' },
      budget: { signal: controller.signal, deadlineMonoMs: performance.now() + 5_000 },
      signal: controller.signal,
    })
    await pullStarted
    ctx.store.setSettings(fullSettings({ enabled: false }))
    const disabled = await ctx.feature.refresh()
    expect(disabled.ok && disabled.value.mounted).toBe(false)
    expect(ctx.feature.registeredTools()).toEqual([])
    const newCall = await ctx.feature.invokeTool('remote_copy', {
      from: { rootId: 'primary', relativePath: 'a' },
      to: { rootId: 'primary', relativePath: 'b' },
    }, { origin: ORIGIN })
    expect(newCall.ok).toBe(false)
    if (!newCall.ok) expect(newCall.error.code).toBe('tool-not-found')
    controller.abort()
    const finished = await inFlight
    expect(finished.ok).toBe(true)
    expect(ctx.feature.generation).toBe(oldGeneration)

    ctx.store.setSettings(fullSettings())
    const reenabled = await ctx.feature.refresh()
    expect(reenabled.ok && reenabled.value.mounted).toBe(true)
    expect(ctx.feature.generation).toBe(oldGeneration + 1)
    const exec = await ctx.feature.remoteBash({
      origin: ORIGIN,
      environmentId: 'env-a',
      rootId: 'root-a',
      argv: ['/bin/echo', 'again'],
      timeoutMs: 500,
    })
    expect(exec.ok).toBe(true)
    // The re-enabled generation opens new handles rather than reusing closed ones.
    const handles = transport.calls.open
    expect(handles.length).toBeGreaterThanOrEqual(3)

    await ctx.feature.dispose()
    expect(ctx.feature.disposed).toBe(true)
    expect(ctx.feature.registeredTools()).toEqual([])
    await ctx.feature.dispose()
    expect(ctx.feature.disposed).toBe(true)
  })
})

describe('copy capability and chunk budgets', () => {
  it('rejects missing source verification capability and oversized chunks before writing destination bytes', async () => {
    const noVerify = createTransport({
      capabilities: async () => ok({ ...defaultCapabilities(), verifyDigest: false }),
    })
    const localA = countingLocalIo()
    const ctxA = setup({ transport: noVerify, localIo: localA.port })
    await ctxA.feature.refresh()
    await bindA(ctxA)
    const noVerifyResult = await ctxA.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'dest.txt' },
    })
    expect(noVerifyResult.ok && noVerifyResult.value.status).toBe('denied')
    if (noVerifyResult.ok) expect(noVerifyResult.value.code).toBe('capability-missing')
    expect(noVerify.calls.read).toBe(0)
    expect(localA.calls.writeNoReplace).toBe(0)

    const bigChunk = new Uint8Array(REMOTE_LIMITS.copyChunkBytes + 1).fill(120)
    const oversized = createTransport({
      stat: async () => ok({ kind: 'file', size: asU64(String(bigChunk.length)) }),
      read: async () => ok({
        async pull() { return ok(bigChunk) },
        async finish() { return ok({ size: asU64(String(bigChunk.length)), sha256: digestBytes(bigChunk) }) },
        async dispose() {},
      }),
    })
    const localB = countingLocalIo()
    const ctxB = setup({ transport: oversized, localIo: localB.port })
    await ctxB.feature.refresh()
    await bindA(ctxB)
    const chunkResult = await ctxB.feature.remoteCopy({
      origin: ORIGIN,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'local', rootId: 'primary', relativePath: 'dest.txt' },
    })
    expect(chunkResult.ok && chunkResult.value.status).toBe('denied')
    if (chunkResult.ok) {
      expect(chunkResult.value.code).toBe('budget-exceeded')
      expect(chunkResult.value.cleanup).toBe('done')
    }
    expect(localB.calls.write).toBe(0)
    expect(localB.calls.publish).toBe(0)
    expect(localB.calls.cleanup).toBeGreaterThan(0)
  })
})

async function checkCancelledDownloadSlots(
  files: ReturnType<typeof createFilesFeature>, transport: FakeTransport, origin: typeof ORIGIN,
) {
  const input = { environmentId: 'env-a', rootId: 'root-a', origin }
  const controllers = [new AbortController(), new AbortController()]
  const pulling = Promise.withResolvers<void>()
  const resumePull = Promise.withResolvers<void>()
  const releaseStreams = Promise.withResolvers<void>()
  const releaseHandles = Promise.withResolvers<void>()
  const returned = vi.fn()
  const streams = vi.fn()
  const handles = vi.fn()
  const initial = transport.calls.open.length
  let pulls = 0
  const { read, open } = transport.port
  vi.spyOn(transport.port, 'read').mockImplementation(async (...args) => {
    const result = await read(...args)
    if (!result.ok || args[1] === 'third.txt') return result
    const stream = result.value
    return ok<RemoteTransportStream>({
      ...stream,
      async pull(...params) {
        if (++pulls === 2) pulling.resolve()
        await resumePull.promise
        return stream.pull(...params)
      },
      async dispose() {
        streams(args[0])
        await releaseStreams.promise
        await stream.dispose()
      },
    })
  })
  vi.spyOn(transport.port, 'open').mockImplementation(async (...args) => {
    const result = await open(...args)
    if (!result.ok || transport.calls.open.length > initial + 2) return result
    const handle = result.value
    return ok({
      ...handle,
      async dispose() {
        handles(handle.handle)
        await releaseHandles.promise
        await handle.dispose()
      },
    })
  })
  const third = () => files.remoteDownload({ ...input, relativePath: 'third.txt' })
  const expectFull = async () => {
    expect(await third()).toMatchObject({ ok: false, error: { code: 'resource-budget' } })
    expect(transport.calls.open).toHaveLength(initial + 2)
    expect(returned).not.toHaveBeenCalled()
  }
  const firstTwo = Promise.all(controllers.map(({ signal }, i) =>
    files.remoteDownload({ ...input, relativePath: String(i) + '.txt', signal }).finally(returned)))
  try {
    await Promise.race([pulling.promise, firstTwo.then(() => { throw new Error('downloads ended before both pulls') })])
    await expectFull()
    for (const controller of controllers) controller.abort()
    await tick()
    expect(streams).toHaveBeenCalledTimes(2)
    await expectFull()
    releaseStreams.resolve()
    await tick()
    expect(handles).toHaveBeenCalledTimes(2)
    expect(transport.disposedHandles).toBe(initial)
    await expectFull()
    releaseHandles.resolve()
    expect(await firstTwo).toMatchObject([{ error: { code: 'cancelled' } }, { error: { code: 'cancelled' } }])
    expect(transport.disposedHandles).toBe(initial + 2)
    expect(await third()).toMatchObject({ ok: true })
  } finally {
    releaseStreams.resolve()
    releaseHandles.resolve()
    resumePull.resolve()
    await firstTwo
    await tick()
  }
  expect(streams.mock.calls).toHaveLength(2)
  expect(new Set(streams.mock.calls.flat()).size).toBe(2)
  expect(handles.mock.calls).toHaveLength(2)
  expect(new Set(handles.mock.calls.flat()).size).toBe(2)
  expect(transport.calls.close).toBe(initial + 3)
  expect(transport.disposedHandles).toBe(initial + 3)
}

describe('remote Files request lifetime through the production bridge', () => {
  const root = { environmentId: 'env-a', rootId: 'root-a', origin: ORIGIN }
  async function ordinary() {
    const f = await mountedSetup()
    await bindA(f)
    const bridge = createRemoteFilesBridge(f.feature, f.transport.port)
    const files = createFilesFeature({ gate: f.gate, remote: bridge.io, authorization: bridge.authorization })
    onTestFinished(async () => {
      vi.restoreAllMocks()
      await files.dispose()
      await bridge.dispose()
      await f.feature.dispose()
    })
    return { ...f, bridge, files }
  }

  it('holds both cancelled download slots until streams and handles finish releasing', async () => {
    const f = await ordinary()
    await checkCancelledDownloadSlots(f.files, f.transport, ORIGIN)
  })

  it.each(['', 'child/'])('excludes files from %s.git/info/exclude within a single search', async prefix => {
    const f = await ordinary()
    const read = vi.spyOn(f.transport.port, 'read')
    vi.spyOn(f.transport.port, 'list').mockImplementation(async (_, dir) => {
      if (prefix && !dir) return ok([{ name: 'child', dir: true }])
      return ok([{ name: '.git', dir: true }, { name: 'hello', dir: false }, { name: 'help', dir: false }])
    })
    const answer = await f.files.remoteSearch({ ...root, query: 'hel', respectGitignore: true })
    expect(answer).toMatchObject({ ok: true, value: { matches: [{ path: prefix + 'help' }], incomplete: false } })
    expect(read.mock.calls.map(([, path, purpose]) => [path, purpose])).toEqual([[prefix + '.git/info/exclude', 'search']])
  })

  it.each(['cancelled', 'timeout', 'binding-changed', 'permission-denied'] as const)('handles %s while reading Git excludes', async code => {
    const f = await ordinary()
    vi.spyOn(f.transport.port, 'list').mockResolvedValueOnce(ok([{ name: '.git', dir: true }, { name: 'help', dir: false }]))
    vi.spyOn(f.transport.port, 'read').mockResolvedValueOnce(fail(code, 'ignore read failed'))
    const answer = await f.files.remoteSearch({ ...root, query: 'hel', respectGitignore: true })
    if (code === 'permission-denied') expect(answer).toMatchObject({ ok: true, value: { incomplete: true } })
    else expect(answer).toMatchObject({ ok: false, error: { code } })
  })

  it.each(['cancelled', 'timeout'] as const)('preserves nonterminal %s after listing and during preview stat', async code => {
    const f = await ordinary()
    const now = performance.now()
    const clock = vi.spyOn(performance, 'now').mockReturnValue(now)
    const interrupt = (c: AbortController) => {
      if (code === 'cancelled') c.abort()
      else clock.mockReturnValue(now + 10_001)
    }
    const listing = new AbortController()
    vi.spyOn(f.transport.port, 'list').mockImplementationOnce(async () => {
      interrupt(listing)
      return ok([])
    })
    const result = await f.files.remoteList({ ...root, signal: listing.signal, timeoutMs: 10_000 })
    expect(result).toMatchObject({ ok: false, error: { code } })
    expect(classifyFilesError(code)).toBe('nonterminal')
    clock.mockReturnValue(now)
    const preview = await f.files.openPreview({ ...root, relativePath: 'src.txt' })
    if (!preview.ok) throw new Error(preview.error.code)
    const reader = new AbortController()
    const stat = f.transport.port.stat
    vi.spyOn(f.transport.port, 'stat').mockImplementationOnce(async (...args) => {
      const r = await stat(...args)
      interrupt(reader)
      return r
    })
    const { resource } = preview.value
    const interrupted = await f.files.readPreview(resource, { origin: ORIGIN, signal: reader.signal, timeoutMs: 10_000 })
    expect(interrupted).toMatchObject({ ok: false, error: { code } })
    clock.mockReturnValue(now)
    expect(await f.files.readPreview(resource, { origin: ORIGIN })).toMatchObject({ ok: true, value: { size: 5 } })
    expect(f.transport.disposedHandles).toBe(f.transport.calls.open.length)
  })

  it.each(['before', 'after'] as const)('keeps a preview on cancellation %s the byte read during authorization', async when => {
    const f = await ordinary()
    const preview = await f.files.openPreview({ ...root, relativePath: 'src.txt' })
    if (!preview.ok) throw new Error(preview.error.code)
    const { resource } = preview.value
    const c = new AbortController()
    let count = 0
    const authorize = f.feature.filesAuthorization.authorize
    vi.spyOn(f.feature.filesAuthorization, 'authorize').mockImplementation(async request => {
      const result = await authorize(request)
      if (++count === (when === 'before' ? 1 : 2)) c.abort()
      return result
    })
    expect(await f.files.readPreview(resource, { origin: ORIGIN, signal: c.signal })).toMatchObject({ error: { code: 'cancelled' } })
    expect(await f.files.readPreview(resource, { origin: ORIGIN })).toMatchObject({ ok: true })
  })

  it('expires search I/O and metadata answers on return even if the caller budget is still live', async () => {
    const f = await ordinary()
    const spy = vi.spyOn(f.bridge.authorization, 'authorize')
    const budget = featureBudget()
    expect(await f.files.remoteSearch({ ...root, query: 'hel', budget })).toMatchObject({ ok: true })
    expect(budget.signal.aborted).toBe(false)
    expect(spy).toHaveBeenCalledTimes(2)
    const opens = f.transport.calls.open.length
    for (const [index, [, limit]] of spy.mock.calls.entries()) {
      const raw = await spy.mock.results[index]!.value
      if (!('ok' in raw) || !raw.ok) throw new Error('missing search answer')
      expect(limit.signal.aborted).toBe(true)
      const input = { ...root, sessionId: ORIGIN.session, relativePath: '', authorization: raw.value.authorization!, source: raw.value }
      expect(await f.bridge.io.list!(input, limit)).toMatchObject({ ok: false })
      expect(await f.bridge.io.list!(input, budget)).toMatchObject({ ok: false })
    }
    expect(f.transport.calls.open).toHaveLength(opens)
  })
})

describe('installed SSH Files business check with simulated installation and in-memory grants', () => {
  type GrantReplace = NonNullable<Parameters<typeof createRemoteFeature>[0]['grants']>['replace']
  async function business(flags: {
    old?: boolean
    missing?: boolean
    filesOnlyCurrent?: () => boolean
    replace?: GrantReplace
    contextManifest?: (primary: string) => unknown
  } = {}) {
    const f = await sshFixture('enhanced', flags)
    onTestFinished(() => { vi.restoreAllMocks() })
    Object.assign(f.startup, { management: { host: f.host } })
    const catalog = await import(new URL('../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
    vi.spyOn(sshHost, 'sshHostPlatform').mockReturnValue('linux')
    vi.spyOn(sshHost, 'supervisedSshSource').mockImplementation((ticket, host) => {
      if (ticket as object !== f.reference || host !== f.host) throw new Error('foreign fixture')
      return ok({ requirements: catalog.defaultRequirements(), precheck: (() => ok({})) as typeof host.precheck })
    })
    const ref = rootOriginOf(f.ctx, f.session.id)
    if (!ref.ok) throw new Error(ref.error.code)
    const origin = ref.value
    const primary = f.session.header.cwd
    const manifest = manifestRaw({ bindings: [bindingA({ primary }), bindingB({ primary })] })
    const scope = featureScope({ origin, key: { store: f.identity.store, primarySpelling: primary }, primaryRoot: primary })
    const metadata = await mountedSetup({
      scope, manifest, grants: {
        async read() { return ok(f.rows) },
        async replace(_origin, row) { f.rows.push(row); return ok(true) },
      },
    })
    await bindA(metadata, { origin })
    await metadata.feature.dispose()
    const reader = f.control.readRemoteGrants!
    const context = await mountedSetup({
      scope, manifest: flags.contextManifest?.(primary) ?? manifest, grants: {
        read: reader, supervisedReader: reader,
        ...(flags.filesOnlyCurrent ? { filesOnlyCurrent: flags.filesOnlyCurrent } : {}),
        replace: flags.replace ?? (async () => { throw new Error('unexpected update') }),
      },
    })
    const bridge = createRemoteFilesBridge(context.feature, context.transport.port, flags.filesOnlyCurrent)
    onTestFinished(async () => { await bridge.dispose(); await context.feature.dispose() })
    const input = { sessionId: origin.session, origin, environmentId: 'env-a', rootId: 'root-a', purpose: 'list' as const }
    return { ...f, ...context, channelPort: f.transport, bridge, input }
  }

  it('checks platform eligibility before Windows initiator evidence in an offline composition', async () => {
    const f = await sshFixture('enhanced')
    onTestFinished(() => { vi.restoreAllMocks() })
    const host = Object.assign(f.host, {
      profile: f.identity.profile, bindOpsGuard: () => () => {}, ownDispatch: () => {},
    })
    const transport = createTransport()
    const store = createStore()
    const settings = createInitialSettings({ values: {
      remoteEnvironments: true, remoteRiskConfirmed: true, remoteMode: 'personal',
    } })
    for (const [supportedPlatforms, code] of [
      [undefined, 'platform-mismatch'],
      [['win32'], 'windows-initiator-unavailable'],
    ] as const) {
      const created = await createFeatureComposition({
        host, platform: 'win32', sessions: () => [], settings: () => settings, applyInitialSettings: false,
        rootsView: async () => fail('invalid-ref', 'unused'),
        remote: {
          store, transport: transport.port, manifest: manifestRaw(),
          environment: fullSettings({ platform: 'win32', supportedPlatforms }),
        },
      })
      if (!created.ok) throw new Error(created.error.code)
      try {
        expect(await created.value.remote.refresh()).toMatchObject({
          ok: true, value: { mounted: false, code, tools: [] },
        })
      } finally { await created.value.dispose() }
    }
    expect(transport.calls.open).toHaveLength(0)
    expect(store.updates).toBe(0)
  })

  it('keeps supervised composition tied to the Enhanced pair and installation consent', async () => {
    const f = await business()
    const { origin, sessionId, environmentId, rootId } = f.input
    const pair = createEnhancedProviders({
      file: { enforcement: f.host.enforcement, resolveInvocation: () => fail('invalid-ref', 'unused') },
      sandbox: { base: argv => ({ argv }) },
    })
    if (!pair.ok) throw new Error(pair.error.code)
    const original = f.ctx.get.bind(f.ctx)
    vi.spyOn(f.ctx, 'get').mockImplementation((key => key === 'fs' ? pair.value.fs
      : key === 'sandbox' ? pair.value.sandbox : original(key)) as typeof f.ctx.get)
    const host = Object.assign(f.host, {
      profile: f.identity.profile, enhanced: pair.value, providers: { fs: pair.value.fs, sandbox: pair.value.sandbox },
      bindOpsGuard: () => () => {}, ownDispatch: () => {},
    })
    requireFeatureAdmission(host)
    const settings = createInitialSettings({ values: { remoteEnvironments: true, remoteRiskConfirmed: true } })
    let enabled = false
    let consent = false
    let version = 'cfg-1'
    const load = vi.fn(() => f.store.load())
    const register = vi.fn()
    const created = await createFeatureComposition({
      host, platform: 'linux', sessions: () => [{ id: origin.session, epoch: origin.epoch, header: f.session.header }],
      rootsView: async () => fail('invalid-ref', 'unused'), settings: () => settings, applyInitialSettings: false,
      remote: { transport: f.transport.port, toolRegistry: { register, unregister: vi.fn() } },
      supervisedRemoteFiles: {
        store: { load }, signal: new AbortController().signal, environment: fullSettings(),
        manifest: manifestRaw({ bindings: [bindingA({ primary: f.session.header.cwd }), bindingB({ primary: f.session.header.cwd })] }),
        enabled: () => enabled, riskConfirmed: () => consent,
        current: (profile, deployment) => profile === f.identity.profile && deployment === version,
      },
    })
    if (!created.ok) throw new Error(created.error.code)
    const composition = created.value
    onTestFinished(() => composition.dispose())
    const reads = managedFiles(host, composition, { requirements: [] } as never, () => true,
      () => ok({ current: () => true } as never), () => fail('invalid-ref', 'unused')).remote!
    const list = () => reads.list(origin, { sessionId, environmentId, rootId }, featureBudget())
    expect(await list()).toMatchObject({ ok: false })
    enabled = true
    expect(await list()).toMatchObject({ ok: false })
    expect(load).not.toHaveBeenCalled()
    consent = true
    expect(await list()).toMatchObject({ ok: true })
    expect(await composition.applySettings(createInitialSettings())).toMatchObject({ ok: false })
    expect(register).not.toHaveBeenCalled()
    expect(f.store.updates).toBe(0)
    const open = f.transport.port.open
    const probes = f.transport.calls.probe
    vi.spyOn(f.transport.port, 'open').mockImplementationOnce(async (endpoint, budget) => {
      const handle = await open(endpoint, budget)
      consent = false
      return handle
    })
    expect(await list()).toMatchObject({ ok: false })
    expect(f.transport.calls.probe).toBe(probes)
    expect(await list()).toMatchObject({ ok: false })
    consent = true
    version = 'cfg-2'
    expect(await list()).toMatchObject({ ok: false })
    version = 'cfg-1'
    Object.assign(host.providers, { sandbox: {} })
    expect(await list()).toMatchObject({ ok: false })
    expect(f.transport.calls.open).toHaveLength(2)
  })

  async function restrictedBusiness() {
    const activeRead = new AsyncLocalStorage<() => boolean>()
    const generation = new AbortController()
    const current = () => !generation.signal.aborted
    const f = await business({ filesOnlyCurrent: () => current() && activeRead.getStore()?.() === true })
    const privateReads = privateRemoteReads(f.bridge.authorization, { activeRead, signal: generation.signal })
    const files = createFilesFeature({ gate: f.gate, remote: f.bridge.io, authorization: privateReads.authorization })
    onTestFinished(() => files.dispose())
    const reads = privateReads.bind(files)(current, () => current)
    const { origin, sessionId, environmentId, rootId } = f.input
    const root = { sessionId, environmentId, rootId, relativePath: '' }
    return { ...f, reads, generation, origin, root }
  }

  it('admits only private list and search without a tool mount or mutation', async () => {
    const f = await restrictedBusiness()
    expect(await f.reads.list(f.origin, f.root, featureBudget())).toMatchObject({ ok: true })
    expect(await f.reads.search(f.origin, { ...f.root, query: 'hel' }, featureBudget())).toMatchObject({ ok: true })
    expect(f.feature.mountDecision()).toMatchObject({ mounted: false, tools: [] })
    expect(f.feature.registeredTools()).toEqual([])
    const count = f.channelPort.admitSsh.mock.calls.length
    for (const purpose of ['preview', 'download'] as const) {
      expect(await f.bridge.authorization.authorize({ ...f.input, purpose }, featureBudget())).toMatchObject({ ok: false })
    }
    for (const operation of [f.feature.bindRoot, f.feature.revokeBinding, f.feature.saveHostKey,
      f.feature.scanHostKeys, f.feature.saveConnection, f.feature.removeConnection, f.feature.remoteCopy,
      f.feature.remoteBash, f.feature.manage, f.feature.invokeTool]) {
      expect(await (operation as () => Promise<unknown>)()).toMatchObject({ error: { code: 'remote-disabled' } })
    }
    expect(f.channelPort.admitSsh).toHaveBeenCalledTimes(count)
  })

  it('retires the generation during open before probe and rejects the next read', async () => {
    const f = await restrictedBusiness()
    const open = f.transport.port.open
    let observed: AbortSignal | undefined
    vi.spyOn(f.transport.port, 'open').mockImplementation(async (endpoint, budget) => {
      observed = budget.signal
      const result = await open(endpoint, budget)
      f.generation.abort()
      return result
    })
    expect(await f.reads.list(f.origin, f.root, featureBudget())).toMatchObject({ ok: false })
    expect(f.transport.calls.open).toHaveLength(1)
    expect(observed?.aborted).toBe(true)
    expect(f.transport.calls.probe).toBe(0)
    expect(f.transport.disposedHandles).toBe(1)
    expect(await f.reads.list(f.origin, f.root, featureBudget())).toMatchObject({ ok: false })
    expect(f.transport.calls.open).toHaveLength(1)
  })

  it.each(['timeout', 'cancelled'] as const)('keeps the bridge probe budget during the Owner read (%s)', async code => {
    const f = await business()
    const controller = new AbortController()
    const budget = { ...featureBudget(500), signal: controller.signal }
    const read = f.channelPort.readRemoteGrants
    let observed: typeof budget | undefined
    const probe = vi.spyOn(f.feature.filesAuthorization, 'probe')
    let probeReads = 0
    read.mockImplementation(async (...args: unknown[]) => {
      if (!probe.mock.calls.length) return ok(f.rows)
      probeReads++
      observed = args[1] as typeof budget
      if (code === 'cancelled') controller.abort()
      else vi.spyOn(performance, 'now').mockReturnValue(budget.deadlineMonoMs)
      return ok(f.rows)
    })
    const answer = await f.bridge.authorization.authorize(f.input, budget)
    expect(answer).toMatchObject({ ok: false, error: { code } })
    expect(observed?.deadlineMonoMs).toBe(budget.deadlineMonoMs)
    expect(observed?.signal === controller.signal).toBe(true)
    expect(observed?.signal.aborted).toBe(code === 'cancelled')
    expect(probeReads).toBe(1)
    expect(f.channelPort.admitSsh).toHaveBeenCalledOnce()
    expect(f.transport.calls.capabilities).toBe(1)
    expect(f.transport.calls.open).toHaveLength(0)
  })

  it('stops before the Owner read when the bridge probe loses its budget during metadata loading', async () => {
    const f = await business()
    const controller = new AbortController()
    const probe = vi.spyOn(f.feature.filesAuthorization, 'probe')
    const load = f.store.load.bind(f.store)
    const read = f.channelPort.readRemoteGrants
    let readsAtAbort = -1
    vi.spyOn(f.store, 'load').mockImplementation(async () => {
      if (probe.mock.calls.length && !controller.signal.aborted) {
        readsAtAbort = read.mock.calls.length
        controller.abort()
      }
      return load()
    })
    const answer = await f.bridge.authorization.authorize(f.input, { ...featureBudget(), signal: controller.signal })
    expect(answer).toMatchObject({ error: { code: 'cancelled' } })
    expect(read).toHaveBeenCalledTimes(readsAtAbort)
    expect(f.transport.calls.open).toHaveLength(0)
  })

  it('rejects budget fields on ordinary probe requests before reading grants', async () => {
    const f = await business()
    const { origin, environmentId, rootId } = f.input
    const request = { origin, environmentId, rootId, budget: featureBudget() }
    expect(await f.feature.filesAuthorization.probe(request)).toMatchObject({ error: { code: 'invalid-arguments' } })
    expect(f.channelPort.readRemoteGrants).not.toHaveBeenCalled()
  })

  it.each(['list', 'search', 'preview', 'download'] as const)('checks the original row and %s intent on each turn', async purpose => {
    const f = await business()
    for (let i = 0; i < 2; i++) {
      const actual = await f.bridge.authorization.authorize({ ...f.input, purpose }, featureBudget())
      expect(actual).toMatchObject({ ok: true })
    }
    expect(f.channelPort.admitSsh).toHaveBeenCalledTimes(2)
    const calls = f.channelPort.admitSsh.mock.calls.map(([call]) => call)
    expect(calls[0]).toMatchObject({
      env: { kind: 'ssh', binding: f.rows[0]!.digest, environment: 'env-a', deployment: 'cfg-1' },
      kind: purpose === 'download' ? 'read' : purpose, tool: 'remote_' + purpose, targets: [],
    })
    expect(calls[0]!.call).not.toBe(calls[1]!.call)
    expect(calls[0]!.origin.session).not.toBe(f.input.sessionId)
    expect(f.channelPort.admit).not.toHaveBeenCalled()
    expect(f.channelPort.admitExecution).not.toHaveBeenCalled()
  })

  it('holds both simulated supervised download slots until cancelled transfers finish releasing', async () => {
    const f = await business()
    const files = createFilesFeature({ gate: f.gate, remote: f.bridge.io, authorization: f.bridge.authorization })
    onTestFinished(() => files.dispose())
    await checkCancelledDownloadSlots(files, f.transport, f.input.origin)
    expect(f.channelPort.admitSsh).toHaveBeenCalled()
    expect(f.channelPort.admitExecution).not.toHaveBeenCalled()
  })

  it('refuses both a fresh budget for a cancelled answer and an omitted origin after a valid list', async () => {
    const f = await business()
    const controller = new AbortController()
    const budget = { ...featureBudget(), signal: controller.signal }
    const answer = await f.bridge.authorization.authorize(f.input, budget)
    if (!('ok' in answer) || !answer.ok) throw new Error('missing list grant')
    controller.abort()
    const { sessionId, environmentId, rootId, origin } = f.input
    const root = { sessionId, environmentId, rootId, relativePath: '' }
    const io = { ...root, authorization: answer.value.authorization!, source: answer.value }
    expect(await f.bridge.io.list!(io, featureBudget())).toMatchObject({ ok: false })
    expect(await f.bridge.io.list!(io, budget)).toMatchObject({ error: { code: 'cancelled' } })
    expect(f.transport.calls.open).toHaveLength(0)
    expect(f.channelPort.admitSsh).toHaveBeenCalledOnce()
    const files = createFilesFeature({ gate: f.gate, remote: f.bridge.io, authorization: f.bridge.authorization })
    onTestFinished(() => files.dispose())
    expect(await files.remoteList({ ...root, origin })).toMatchObject({ ok: true })
    expect(await files.remoteList(root)).toMatchObject({ ok: false })
    expect(f.channelPort.admitSsh).toHaveBeenCalledTimes(3)
    expect(f.transport.calls.open).toHaveLength(1)
  })

  it('drops a grant withdrawn after private admission and before the transport probe', async () => {
    const f = await business()
    f.channelPort.readRemoteGrants.mockResolvedValueOnce(ok(f.rows)).mockResolvedValueOnce(ok([]))
    expect(await f.bridge.authorization.authorize(f.input, featureBudget())).toMatchObject({ ok: false })
    expect(f.channelPort.admitSsh).toHaveBeenCalledOnce()
    expect(f.transport.calls.capabilities).toBe(0)
  })

  it('rejects copy before staging when only single-endpoint supervision is present', async () => {
    const f = await business()
    expect(await f.feature.remoteCopy({
      origin: f.input.origin,
      from: { environmentId: 'env-a', rootId: 'root-a', relativePath: 'src.txt' },
      to: { environmentId: 'env-b', rootId: 'root-b', relativePath: 'dest.txt' },
    })).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
    expect(f.transport.calls.open).toHaveLength(0)
    expect(f.transport.calls.stage).toBe(0)
    expect(f.channelPort.admitSsh).not.toHaveBeenCalled()
    expect(f.baseGate.state.admissions).toHaveLength(0)
  })

  it.each(['old', 'missing', 'clone', 'disconnected', 'drift'] as const)('rejects %s before transport use', async fault => {
    const f = await business({ old: fault === 'old', missing: fault === 'missing' })
    const caps = vi.spyOn(f.transport.port, 'capabilities')
    if (fault === 'disconnected') f.channel.connection++
    if (fault === 'drift') f.channelPort.readRemoteGrants.mockImplementationOnce(async () => {
      f.channel.connection++
      return ok(f.rows)
    })
    const origin = fault === 'clone' ? { ...f.input.origin } : f.input.origin
    expect(await f.bridge.authorization.authorize({ ...f.input, origin }, featureBudget())).toMatchObject({ ok: false })
    expect(caps).not.toHaveBeenCalled()
    expect(f.channelPort.admit).not.toHaveBeenCalled()
    expect(f.channelPort.admitExecution).not.toHaveBeenCalled()
  })

  it('forwards the presented original by reference to the supervised read and replace', async () => {
    const replaced: unknown[] = []
    const f = await business({
      replace: async origin => { replaced.push(origin); return ok(true) },
    })
    const bound = await f.feature.bindRoot({
      origin: f.input.origin, environmentId: 'env-b', rootId: 'root-b',
      path: '/srv/b', actions: ['read', 'write'], optIns: {},
    })
    expect(bound).toMatchObject({ ok: true, value: { state: 'registered' } })
    if (bound.ok) expect(bound.value.origin).toBe(f.input.origin)
    expect(f.channelPort.readRemoteGrants).toHaveBeenCalledTimes(1)
    expect(replaced).toHaveLength(1)
    expect(replaced[0]).toBe(f.input.origin)
    const admission = f.baseGate.state.admissions.find(item => item.operation === 'remote.bindRoot')
    expect(admission?.origin).toEqual({
      session: f.input.origin.session, epoch: f.input.origin.epoch, hostRun: f.input.origin.hostRun,
    })
    expect(admission?.origin).not.toBe(f.input.origin)
  })

  it('lists supervised grants carrying the reference-identical original', async () => {
    const f = await business()
    let reads = 0
    const listed = await f.feature.listGrants({
      get origin() {
        reads++
        return f.input.origin
      },
    })
    expect(reads).toBe(1)
    expect(listed).toMatchObject({ ok: true })
    if (listed.ok) {
      expect(listed.value).toHaveLength(1)
      expect(listed.value[0]!.origin).toBe(f.input.origin)
    }
    expect(f.channelPort.readRemoteGrants).toHaveBeenCalledTimes(1)
  })

  it.each(['list', 'revoke', 'bind'] as const)('rejects a field-equal clone on supervised %s', async kind => {
    const f = await business()
    const clone = { ...f.input.origin }
    const actual = kind === 'list'
      ? await f.feature.listGrants({ origin: clone })
      : kind === 'revoke'
        ? await f.feature.revokeBinding({ origin: clone, environmentId: 'env-a', rootId: 'root-a' })
        : await f.feature.bindRoot({
            origin: clone, environmentId: 'env-b', rootId: 'root-b',
            path: '/srv/b', actions: ['read', 'write'], optIns: {},
          })
    expect(actual).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
    expect(f.channelPort.readRemoteGrants).not.toHaveBeenCalled()
  })

  it('persists a supervised revoke through the original and notifies the lease', async () => {
    const replaced: Array<{ origin: unknown; expected: unknown }> = []
    const f = await business({
      replace: async (origin, _record, expected) => { replaced.push({ origin, expected }); return ok(true) },
    })
    const waiting = f.feature.waitForAuthorizationChange({
      origin: f.input.origin, environmentId: 'env-a', rootId: 'root-a',
      budget: featureBudget(10_000), leaseMs: 30_000,
    })
    const revoked = await f.feature.revokeBinding({
      origin: f.input.origin, environmentId: 'env-a', rootId: 'root-a',
    })
    expect(revoked).toMatchObject({ ok: true, value: { state: 'revoked' } })
    if (revoked.ok) expect(revoked.value.origin).toBe(f.input.origin)
    expect(await waiting).toMatchObject({ ok: true, value: { changed: true } })
    expect(replaced).toHaveLength(1)
    expect(replaced[0]!.origin).toBe(f.input.origin)
    expect(replaced[0]!.expected).toBe(f.rows[0]!.digest)
  })

  it('marks a withheld grant on the supervised port with the original origin', async () => {
    const replaced: Array<{ origin: unknown; state: unknown }> = []
    const f = await business({
      contextManifest: primary => manifestRaw({
        bindings: [bindingA({ primary, actions: ['read'] }), bindingB({ primary })],
      }),
      replace: async (origin, record) => { replaced.push({ origin, state: record.state }); return ok(true) },
    })
    const actual = await f.feature.filesAuthorization.authorize({
      origin: f.input.origin, environmentId: 'env-a', rootId: 'root-a', purpose: 'list', budget: featureBudget(),
    })
    expect(actual).toMatchObject({ ok: false, error: { code: 'endpoint-withheld' } })
    expect(replaced).toHaveLength(1)
    expect(replaced[0]!.origin).toBe(f.input.origin)
    expect(replaced[0]!.state).toBe('withheld')
    expect(f.channelPort.admitSsh).not.toHaveBeenCalled()
  })

  it('keeps the captured original when request.origin is swapped while the supervised read is in flight', async () => {
    const replaced: unknown[] = []
    const f = await business({
      replace: async origin => { replaced.push(origin); return ok(true) },
    })
    const request: {
      origin: unknown
      environmentId: string
      rootId: string
      path: string
      actions: readonly string[]
      optIns: Record<string, never>
    } = {
      origin: f.input.origin, environmentId: 'env-b', rootId: 'root-b',
      path: '/srv/b', actions: ['read', 'write'], optIns: {},
    }
    f.channelPort.readRemoteGrants.mockImplementationOnce(async () => {
      request.origin = { ...f.input.origin }
      return ok(f.rows)
    })
    const bound = await f.feature.bindRoot(request as never)
    expect(bound).toMatchObject({ ok: true, value: { state: 'registered' } })
    if (bound.ok) expect(bound.value.origin).toBe(f.input.origin)
    expect(f.channelPort.readRemoteGrants).toHaveBeenCalledTimes(1)
    expect(replaced).toHaveLength(1)
    expect(replaced[0]).toBe(f.input.origin)
  })

  it('still denies authorize when request.origin is swapped while the supervised read is in flight', async () => {
    const f = await business()
    const request: {
      origin: unknown
      environmentId: string
      rootId: string
      purpose: 'list'
      budget: ReturnType<typeof featureBudget>
    } = {
      origin: f.input.origin, environmentId: 'env-a', rootId: 'root-a',
      purpose: 'list', budget: featureBudget(),
    }
    f.channelPort.readRemoteGrants.mockImplementationOnce(async () => {
      request.origin = { ...f.input.origin }
      return ok(f.rows)
    })
    const actual = await f.feature.filesAuthorization.authorize(request as never)
    expect(actual).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
    expect(f.channelPort.readRemoteGrants).toHaveBeenCalledTimes(1)
    expect(f.channelPort.admitSsh).not.toHaveBeenCalled()
  })

  it('pins the entry-time original on filesEndpoint through the mount refresh', async () => {
    const f = await business()
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const load = f.store.load.bind(f.store)
    const spy = vi.spyOn(f.store, 'load').mockImplementationOnce(async () => { await hold; return load() })
    const request: {
      origin: unknown
      environmentId: string
      rootId: string
      budget: ReturnType<typeof featureBudget>
    } = {
      origin: f.input.origin, environmentId: 'env-a', rootId: 'root-a', budget: featureBudget(),
    }
    const pending = f.feature.filesEndpoint(request as never)
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    request.origin = { ...f.input.origin }
    release()
    const actual = await pending
    expect(actual).toMatchObject({ ok: true })
    if (actual.ok) {
      expect(actual.value.endpoint.origin).toEqual({
        session: f.input.origin.session, epoch: f.input.origin.epoch, hostRun: f.input.origin.hostRun,
      })
      expect(actual.value.endpoint.origin).not.toBe(request.origin)
    }
    expect(f.channelPort.readRemoteGrants).toHaveBeenCalledTimes(1)
  })
})

describe('ordinary remote entries keep origin snapshot semantics', () => {
  it('stores and returns fresh clones, never the presented origin reference', async () => {
    const context = await mountedSetup()
    const bound = await bindA(context)
    expect(bound.origin).toEqual(ORIGIN)
    expect(bound.origin).not.toBe(ORIGIN)
    const listed = await context.feature.listGrants({ origin: ORIGIN })
    expect(listed).toMatchObject({ ok: true })
    if (listed.ok) {
      expect(listed.value).toHaveLength(1)
      expect(listed.value[0]!.origin).toEqual(ORIGIN)
      expect(listed.value[0]!.origin).not.toBe(ORIGIN)
    }
    const admission = context.baseGate.state.admissions.find(item => item.operation === 'remote.bindRoot')
    expect(admission?.origin).toEqual(ORIGIN)
    expect(admission?.origin).not.toBe(ORIGIN)
    expect(context.transport.calls.open[0]?.origin).toEqual(ORIGIN)
    expect(context.transport.calls.open[0]?.origin).not.toBe(ORIGIN)
    await context.feature.dispose()
  })

  it('accepts a field-equal clone on ordinary bind and list and stores a fresh copy', async () => {
    const context = await mountedSetup()
    const presented = { ...ORIGIN }
    const bound = await context.feature.bindRoot({
      origin: presented, environmentId: 'env-a', rootId: 'root-a', path: '/srv/a',
      actions: ['read', 'write', 'exec'],
      optIns: {
        directoryListing: 'stable-path', filePreview: 'stable-path',
        fileSearch: 'stable-path', fileDownload: 'stable-path',
      },
    } as never)
    expect(bound).toMatchObject({ ok: true, value: { state: 'registered' } })
    if (bound.ok) {
      expect(bound.value.origin).toEqual(ORIGIN)
      expect(bound.value.origin).not.toBe(presented)
    }
    const listed = await context.feature.listGrants({ origin: presented })
    expect(listed).toMatchObject({ ok: true })
    if (listed.ok) expect(listed.value).toHaveLength(1)
    await context.feature.dispose()
  })
})

describe('grants port without supervisedReader keeps clone snapshot semantics', () => {
  // The ordinary composition entry supplies a grants port with no
  // supervisedReader. Only a WeakMap-registered managed reader may receive the
  // entry-captured original; this combination sees parseOrigin clones only.
  function unsupervisedGrants() {
    const rows: RemoteGrantRecord[] = []
    const calls = {
      readOrigins: [] as unknown[],
      replaceCalls: [] as { origin: unknown; record: RemoteGrantRecord; expected: unknown }[],
    }
    const grants: NonNullable<Parameters<typeof createRemoteFeature>[0]['grants']> = {
      async read(origin) {
        calls.readOrigins.push(origin)
        return ok(structuredClone(rows))
      },
      async replace(origin, record, expected) {
        calls.replaceCalls.push({ origin, record, expected })
        rows.push(structuredClone(record))
        return ok(true)
      },
    }
    return { grants, calls }
  }

  it('bindRoot reads and replaces through clones and returns a fresh origin copy', async () => {
    const { grants, calls } = unsupervisedGrants()
    const context = await mountedSetup({ grants })
    const presented = { ...ORIGIN }
    const bound = await context.feature.bindRoot({
      origin: presented, environmentId: 'env-a', rootId: 'root-a', path: '/srv/a',
      actions: ['read', 'write', 'exec'],
      optIns: {
        directoryListing: 'stable-path', filePreview: 'stable-path',
        fileSearch: 'stable-path', fileDownload: 'stable-path',
      },
    } as never)
    expect(bound).toMatchObject({ ok: true, value: { state: 'registered' } })
    if (!bound.ok) return
    expect(bound.value.origin).toEqual(ORIGIN)
    expect(bound.value.origin).not.toBe(presented)
    expect(calls.readOrigins).toHaveLength(1)
    expect(calls.readOrigins[0]).not.toBe(presented)
    expect(calls.replaceCalls).toHaveLength(1)
    expect(calls.replaceCalls[0]!.origin).toEqual(ORIGIN)
    expect(calls.replaceCalls[0]!.origin).not.toBe(presented)
    const admission = context.baseGate.state.admissions.find(item => item.operation === 'remote.bindRoot')
    expect(admission?.origin).toEqual(ORIGIN)
    expect(admission?.origin).not.toBe(presented)
    await context.feature.dispose()
  })

  it('keeps a post-bind rewrite of the presented origin invisible through the grant', async () => {
    const { grants } = unsupervisedGrants()
    const context = await mountedSetup({ grants })
    const presented = { ...ORIGIN }
    const bound = await context.feature.bindRoot({
      origin: presented, environmentId: 'env-a', rootId: 'root-a', path: '/srv/a',
      actions: ['read', 'write', 'exec'],
      optIns: {
        directoryListing: 'stable-path', filePreview: 'stable-path',
        fileSearch: 'stable-path', fileDownload: 'stable-path',
      },
    } as never)
    expect(bound).toMatchObject({ ok: true })
    if (!bound.ok) return
    ;(presented as { session: string }).session = 'mutated-after-bind'
    expect(bound.value.origin.session).toBe(ORIGIN.session)
    await context.feature.dispose()
  })

  it('listGrants rows carry isolated clones that ignore later caller rewrites', async () => {
    const { grants } = unsupervisedGrants()
    const context = await mountedSetup({ grants })
    const presented = { ...ORIGIN }
    const bound = await context.feature.bindRoot({
      origin: presented, environmentId: 'env-a', rootId: 'root-a', path: '/srv/a',
      actions: ['read', 'write', 'exec'],
      optIns: {
        directoryListing: 'stable-path', filePreview: 'stable-path',
        fileSearch: 'stable-path', fileDownload: 'stable-path',
      },
    } as never)
    expect(bound).toMatchObject({ ok: true })
    const listed = await context.feature.listGrants({ origin: presented })
    expect(listed).toMatchObject({ ok: true })
    if (!listed.ok) return
    expect(listed.value).toHaveLength(1)
    expect(listed.value[0]!.origin).toEqual(ORIGIN)
    expect(listed.value[0]!.origin).not.toBe(presented)
    ;(listed.value[0]!.origin as { session: string }).session = 'mutated-after-list'
    ;(presented as { session: string }).session = 'mutated-after-list'
    const again = await context.feature.listGrants({ origin: { ...ORIGIN } })
    expect(again).toMatchObject({ ok: true })
    if (again.ok) expect(again.value[0]!.origin.session).toBe(ORIGIN.session)
    await context.feature.dispose()
  })

  it('revokeBinding persists through cloned origins on read and replace', async () => {
    const { grants, calls } = unsupervisedGrants()
    const context = await mountedSetup({ grants })
    const presented = { ...ORIGIN }
    const bound = await context.feature.bindRoot({
      origin: presented, environmentId: 'env-a', rootId: 'root-a', path: '/srv/a',
      actions: ['read', 'write', 'exec'],
      optIns: {
        directoryListing: 'stable-path', filePreview: 'stable-path',
        fileSearch: 'stable-path', fileDownload: 'stable-path',
      },
    } as never)
    expect(bound).toMatchObject({ ok: true })
    calls.replaceCalls.length = 0
    const revoked = await context.feature.revokeBinding({
      origin: presented, environmentId: 'env-a', rootId: 'root-a',
    })
    expect(revoked).toMatchObject({ ok: true, value: { state: 'revoked' } })
    if (!revoked.ok) return
    expect(revoked.value.origin).toEqual(ORIGIN)
    expect(revoked.value.origin).not.toBe(presented)
    expect(calls.replaceCalls).toHaveLength(1)
    expect(calls.replaceCalls[0]!.origin).toEqual(ORIGIN)
    expect(calls.replaceCalls[0]!.origin).not.toBe(presented)
    await context.feature.dispose()
  })

  it('persists a withheld mark and notifies the lease through a cloned origin', async () => {
    const { grants, calls } = unsupervisedGrants()
    const first = await mountedSetup({ grants })
    const seeded = await first.feature.bindRoot({
      origin: ORIGIN, environmentId: 'env-a', rootId: 'root-a', path: '/srv/a',
      actions: ['read', 'write', 'exec'],
      optIns: {
        directoryListing: 'stable-path', filePreview: 'stable-path',
        fileSearch: 'stable-path', fileDownload: 'stable-path',
      },
    } as never)
    expect(seeded).toMatchObject({ ok: true })
    await first.feature.dispose()
    const narrowed = manifestRaw({ bindings: [bindingA({ actions: ['read'] }), bindingB()] })
    const context = await mountedSetup({ grants, manifest: narrowed })
    const presented = { ...ORIGIN }
    const waiting = context.feature.waitForAuthorizationChange({
      origin: presented, environmentId: 'env-a', rootId: 'root-a',
      budget: featureBudget(10_000), leaseMs: 30_000,
    })
    calls.replaceCalls.length = 0
    const actual = await context.feature.filesAuthorization.authorize({
      origin: presented, environmentId: 'env-a', rootId: 'root-a', purpose: 'list', budget: featureBudget(),
    })
    expect(actual).toMatchObject({ ok: false, error: { code: 'endpoint-withheld' } })
    expect(calls.replaceCalls).toHaveLength(1)
    expect(calls.replaceCalls[0]!.record.state).toBe('withheld')
    expect(calls.replaceCalls[0]!.origin).toEqual(ORIGIN)
    expect(calls.replaceCalls[0]!.origin).not.toBe(presented)
    expect(await waiting).toMatchObject({ ok: true, value: { changed: true } })
    await context.feature.dispose()
  })

  it.each([null, {}] as const)('keeps insufficient-evidence denial for an unverified supervisedReader %s', async reader => {
    const { grants, calls } = unsupervisedGrants()
    const context = await mountedSetup({ grants: { ...grants, supervisedReader: reader } })
    const presented = { ...ORIGIN }
    const bound = await context.feature.bindRoot({
      origin: presented, environmentId: 'env-a', rootId: 'root-a', path: '/srv/a',
      actions: ['read', 'write', 'exec'],
      optIns: {
        directoryListing: 'stable-path', filePreview: 'stable-path',
        fileSearch: 'stable-path', fileDownload: 'stable-path',
      },
    } as never)
    expect(bound).toMatchObject({ ok: true, value: { state: 'registered' } })
    if (bound.ok) expect(bound.value.origin).not.toBe(presented)
    calls.readOrigins.length = 0
    const actual = await context.feature.filesAuthorization.authorize({
      origin: presented, environmentId: 'env-a', rootId: 'root-a', purpose: 'list', budget: featureBudget(),
    })
    expect(actual).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
    expect(calls.readOrigins).toHaveLength(0)
    await context.feature.dispose()
  })
})
