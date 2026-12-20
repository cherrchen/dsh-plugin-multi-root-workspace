import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { SshRpcPeer } from '@deepseek-ai/dsh-ssh/protocol'
import { deploymentManifestCanonicalJson, environmentDigest, manifestDigest, parseDeploymentManifest, type DeploymentManifest } from '../src/remote/manifest.ts'
import { createWslInitiator } from '../src/remote/initiator/wsl-bridge-runtime.ts'
import type { WindowsInitiatorIdentity } from '../src/remote/initiator/identity.ts'
import type { WslRuntimeFacts } from '../src/remote/initiator/wsl-runtime.ts'
import { serveWslBridge } from '../src/remote/initiator/wsl-bridge-server.ts'
import { SftpConnectionLost, SftpInvalidContent } from '../src/remote/sftp.ts'
import { HelperInstallError } from '../src/remote/personal/helper-error.ts'
import { BRIDGE_MAX_FRAME, BRIDGE_MAX_REQUESTS, wslBridgeAckSchema, wslBridgeSchemas } from '../src/remote/initiator/wsl-bridge-wire.ts'
import { WSL_BRIDGE_RELEASE } from '../src/remote/initiator/wsl-deployment.ts'
import { REMOTE_FILE_PREVIEW_LIMITS } from '../src/remote/files-contract.ts'

const identity: WindowsInitiatorIdentity = { kind: 'wsl', distribution: 'Debian', user: 'alice' }
const facts: WslRuntimeFacts = {
  identity, arch: 'x64', uid: 1000, home: '/home/alice', node: '/usr/bin/node', version: 'v24.22.3', ssh: '/usr/bin/ssh', sshVersion: 'OpenSSH_9.2', kernel: '6.6.0',
}
const pin = { id: 'a'.repeat(32), treeSha256: 'b'.repeat(64) }
const logger = { debug: () => {}, warn: () => {} }
const policy = { mode: 'workspace-write' as const, workspaceRoot: '/workspace', sessionId: 'session-1' }

function manifest(withEnvironment = false, files = false): DeploymentManifest {
  const environments = withEnvironment ? [{
    environmentId: 'build-01', platform: 'linux', account: 'alice', personalIdentity: { hostname: 'host.example', port: 22, credentialDigest: 'c'.repeat(64), initiator: identity },
    hostKey: 'SHA256:' + 'A'.repeat(43), namespace: 'build-01', transport: 'helper', helper: { sha256: 'd'.repeat(64), protocol: 3 },
    connection: { host: 'dsh-build-01', nodePath: '/usr/bin/node', helperPath: '/opt/helper.js', workspace: '/workspace' },
    exec: { shell: ['/bin/sh'], env: {}, maxTimeoutMs: 3_600_000, stdoutLimit: 16 * 1024 * 1024, stderrLimit: 16 * 1024 * 1024, terminateGraceMs: 1000 },
    credentialIsolation: 'unattested',
  }] : []
  return parseDeploymentManifest(JSON.stringify({
    schemaVersion: 1, configVersion: 'cfg-1', personalInitiator: identity, environments,
    bindings: withEnvironment ? [{
      rootId: 'root', environmentId: 'build-01', path: '/workspace', actions: ['read'], primary: 'C:\\workspace',
      ...(files ? { directoryListing: 'stable-path', filePreview: 'stable-path', fileSearch: 'stable-path', fileDownload: 'stable-path' } : {}),
    }] : [],
  }), '<test>', { personal: true, windowsPrimary: true }).manifest
}

function pair() {
  const clientToServer = new PassThrough()
  const serverToClient = new PassThrough()
  return {
    client: { input: serverToClient, output: clientToServer, close: () => { clientToServer.destroy(); serverToClient.destroy() } },
    server: { input: clientToServer, output: serverToClient },
  }
}

function rawServer(handler: (method: string, params: any, signal: AbortSignal) => Promise<unknown> | unknown) {
  const endpoints = pair()
  const peer = new SshRpcPeer(endpoints.server.input, endpoints.server.output, BRIDGE_MAX_FRAME, BRIDGE_MAX_REQUESTS, async (method, params, signal) => await handler(method, params, signal))
  return { runner: endpoints.client, peer }
}

function ack(method: string, params: any): unknown {
  if (method !== 'bridge.manifest') throw new Error('unexpected pre-ACK operation')
  return { protocol: params.protocol, release: params.release, nonce: params.nonce, digest: params.digest }
}

class TestCollector {
  constructor(private readonly value: string, private readonly bytes: number, private readonly truncated = false) {}
  readFrom(offset: number): { text: string; nextOffset: number; lossy: boolean } {
    if (offset !== 0) throw new Error('test collector expects a stable zero-offset snapshot')
    return { text: this.value, nextOffset: this.bytes, lossy: this.truncated }
  }
}

function testProcess(output: string, startedGate?: Promise<void>) {
  const state = { terminateCalls: 0, waitThis: false, spec: undefined as unknown }
  const outcome = { exitCode: 0, signal: null }
  const handle = {
    started: startedGate ?? Promise.resolve(),
    done: Promise.resolve(outcome),
    collected: { stdout: new TestCollector(output, Buffer.byteLength(output)), stderr: new TestCollector('', 0) },
    terminate() { state.terminateCalls++; return Promise.resolve() },
    waitForExit(this: unknown, signal?: AbortSignal) {
      state.waitThis = this === handle
      return new Promise<boolean>(resolve => {
        signal?.addEventListener('abort', () => resolve(false), { once: true })
        setTimeout(() => resolve(true), 5).unref()
      })
    },
  }
  return { handle, state }
}

function fakeManager(output = '', makeProcess?: () => ReturnType<typeof testProcess>) {
  const calls: string[] = []
  const processFixture = makeProcess?.() ?? testProcess(output)
  const environment = {
    environmentId: 'build-01', generation: 'hgen', hello: { platform: 'linux' }, fs: undefined,
    sandbox: { confine: async (argv: readonly string[]) => ({ argv, enforcement: 'full' }) },
    subprocess: { spawn: (spec: unknown) => { processFixture.state.spec = spec; return (makeProcess?.() ?? processFixture).handle } },
    assertAlive: () => {},
    dispose: async () => { calls.push('helper.dispose') },
  }
  const data = new Map<string, Buffer>()
  const client = {
    realpath: async (path: string) => path,
    lstat: async () => ({ flags: 0 }),
    open: async (_path: string) => { data.set('handle', Buffer.alloc(0)); return Buffer.from('handle') },
    write: async (_handle: Buffer, offset: bigint, chunk: Buffer) => {
      const old = data.get('handle') ?? Buffer.alloc(0)
      const next = Buffer.alloc(Math.max(old.length, Number(offset) + chunk.length))
      old.copy(next); chunk.copy(next, Number(offset)); data.set('handle', next)
    },
    read: async (_handle: Buffer, offset: bigint, length: number) => (data.get('handle') ?? Buffer.alloc(0)).subarray(Number(offset), Number(offset) + length),
    close: async () => {}, remove: async () => {}, hardlink: async () => {}, fsync: async () => {},
  }
  const sftp = {
    environmentId: 'build-01', generation: 'sgen', client, version: { version: 3, extensions: {} },
    live: () => true,
    dispose: async () => { calls.push('sftp.dispose') },
  }
  const filesOperations: string[] = []
  let filesDisposeCount = 0
  const filesClient = {
    realpath: async (path: string) => path,
    lstat: async () => ({ flags: 5, size: 3, permissions: 0o100644 }),
    readdirBounded: async () => ({ entries: [{ name: 'entry.txt', type: 'file' as const }], truncated: false }),
    openPreview: async () => { filesOperations.push('open'); return Buffer.from('files') },
    fstatPreview: async (handle: Buffer) => {
      filesOperations.push('fstat')
      if (!Buffer.from(handle).equals(Buffer.from('files'))) throw new SftpInvalidContent()
      return { flags: 5, size: 3, permissions: 0o100644 }
    },
    readDownload: async (handle: Buffer, offset: number, length: number) => {
      filesOperations.push(`read:${offset}:${length}`)
      if (!Buffer.from(handle).equals(Buffer.from('files'))) throw new SftpInvalidContent()
      const data = Buffer.from('abc').subarray(offset, offset + length)
      return data.length === 0 ? undefined : data
    },
    closePreview: async () => { filesOperations.push('close') },
  }
  const filesSftp = {
    environmentId: 'build-01', generation: 'filesgen', client: filesClient, version: { version: 3, extensions: {} },
    live: () => true,
    dispose: async () => { filesDisposeCount += 1; calls.push('files.dispose') },
  }
  const manager = {
    deployment: manifest(true),
    open: async () => environment,
    openTransferSftp: async () => sftp,
    openFilesSftp: async () => filesSftp,
    openSftp: async () => { throw new Error('shared server SFTP must not be used') },
    disposeSftp: async () => {},
    disposeAll: async () => { calls.push('manager.dispose') },
  }
  return { manager, calls, processFixture, data, filesClient, filesSftp, filesOperations, filesDispose: () => filesDisposeCount }
}

function realBridge(fixture = fakeManager(), management?: unknown) {
  const endpoints = pair()
  const server = serveWslBridge(endpoints.server.input, endpoints.server.output, async () => fixture.manager as never, management as never)
  return { runner: endpoints.client, server, fixture }
}


function personalFixture() {
  const calls: string[] = []
  const identityResult = {
    endpoint: { hostname: 'host.example', port: 22, user: 'alice' },
    fingerprint: `SHA256:${'A'.repeat(43)}`,
  }
  const listing = { path: '/fixture', parent: '/', entries: [{ name: 'child', path: '/fixture/child' }] }
  const scanKeys = [{ type: 'ssh-ed25519', fingerprint: identityResult.fingerprint, line: `host.example ssh-ed25519 ${'A'.repeat(64)}` }]
  const management = {
    aliases: async (signal: AbortSignal) => {
      signal.throwIfAborted()
      calls.push('aliases')
      return { aliases: ['alpha', 'beta'] }
    },
    resolveIdentity: async (alias: string, signal: AbortSignal) => {
      signal.throwIfAborted()
      calls.push(`identity:${alias}`)
      return identityResult
    },
    listDirectories: async (environment: { environmentId: string }, params: { path?: string }, signal: AbortSignal) => {
      signal.throwIfAborted()
      calls.push(`browse:${environment.environmentId}:${params.path ?? ''}`)
      return listing
    },
    scanHostKeys: async (hostname: string, port: number, signal: AbortSignal) => {
      signal.throwIfAborted()
      calls.push(`scan:${hostname}:${port}`)
      return scanKeys
    },
    testConnection: async (environment: { environmentId: string }, params: object, signal: AbortSignal) => {
      signal.throwIfAborted()
      calls.push(`test:${environment.environmentId}:${JSON.stringify(params)}`)
      return { platform: 'linux' as const, nodePath: '/usr/bin/node', nodeVersion: 'v24.0.0' }
    },
  }
  return { management, calls, identityResult, listing, scanKeys }
}

const personalOperation = () => ({ signal: new AbortController().signal, assertCurrent: () => {} })

async function bind(runtime: ReturnType<typeof createWslInitiator>['runtime'], value = manifest(true)): Promise<void> {
  await runtime.rebind(value)
}

describe('WSL Bridge production runtime regressions', () => {
  it.skipIf(process.platform !== 'win32')('launches the real child with writable stdin and closes it when channel construction fails', () => {
    let options: { stdio?: unknown; windowsHide?: boolean } | undefined
    const backend = createWslInitiator({
      facts, pin, logger,
      start: (file, args, launchOptions) => {
        options = launchOptions as { stdio?: unknown; windowsHide?: boolean }
        return spawn(process.execPath, ['-e', 'setTimeout(()=>{},1000)'], launchOptions as never) as ChildProcessWithoutNullStreams
      },
    })
    const binding = backend.runtime.rebind(manifest())
    expect(options?.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(options?.windowsHide).toBe(true)
    backend.runtime.retireInitiator()
    return binding
  })

  it('captures immutable wire bytes and dedupes an in-flight same-digest rebind', async () => {
    let requests = 0
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const fake = rawServer(async (method, params) => {
      if (method !== 'bridge.manifest') throw new Error('unexpected')
      requests++
      await gate
      return { protocol: params.protocol, release: params.release, nonce: params.nonce, digest: params.digest }
    })
    const runtime = createWslInitiator({ facts, pin, logger, runner: fake.runner }).runtime
    const value = manifest(true)
    const first = runtime.rebind(value)
    const second = runtime.rebind(value)
    value.configVersion = 'retconned'
    release()
    await first
    await second
    expect(requests).toBe(1)
    expect(runtime.capability.eligible).toBe(true)
    expect(runtime.deployment.configVersion).toBe('cfg-1')
    fake.peer.close()
  })

  it('refuses a mismatched ACK field and never publishes capability', async () => {
    const fake = rawServer(async (method, params) => ({ ...ack(method, params) as Record<string, unknown>, nonce: '00000000-0000-4000-8000-000000000000' }))
    const runtime = createWslInitiator({ facts, pin, logger, runner: fake.runner }).runtime
    await bind(runtime)
    expect(runtime.capability.eligible).toBe(false)
    expect(runtime.deployment.configVersion).toBe('unavailable')
    await expect(runtime.open('build-01')).rejects.toThrow('WSL Bridge runtime unavailable')
    fake.peer.close()
  })

  it('does not resurrect a retired or superseded slot from a late ACK', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const fake = rawServer(async (method, params) => {
      if (method !== 'bridge.manifest') throw new Error('unexpected')
      await gate
      return ack(method, params)
    })
    const runtime = createWslInitiator({ facts, pin, logger, runner: fake.runner }).runtime
    const binding = runtime.rebind(manifest(true))
    runtime.rebind(undefined)
    release()
    await binding
    expect(runtime.capability.eligible).toBe(false)
    expect(runtime.deployment.configVersion).toBe('unavailable')
    runtime.retireInitiator()
    await runtime.rebind(manifest(true))
    expect(runtime.capability.eligible).toBe(false)
    fake.peer.close()
  })

  it('uses a close RPC for a previously ACKed slot and never treats local exit as helper cleanup', async () => {
    const bridge = realBridge()
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    expect(runtime.capability.eligible).toBe(true)
    runtime.rebind(undefined)
    await runtime.disposeAll()
    expect(bridge.fixture.calls).toContain('manager.dispose')
  })

  it.each([
    { label: 'valid acknowledgement', closeResult: { closed: true as const }, expected: 'wsl-bridge-close-local-acknowledged' },
    { label: 'malformed acknowledgement', closeResult: { closed: false as const }, expected: 'wsl-bridge-close-local-unknown' },
  ])('local close diagnostic is exact and idempotent for a $label', async ({ closeResult, expected }) => {
    const diagnostics: string[] = []
    let closeRequests = 0
    const fake = rawServer(async (method, params) => {
      if (method === 'bridge.manifest') return ack(method, params)
      if (method === 'close') {
        closeRequests += 1
        return closeResult
      }
      throw new Error(`unexpected method ${method}`)
    })
    const runtime = createWslInitiator({
      facts, pin,
      logger: { debug: message => { diagnostics.push(message) }, warn: () => {} },
      runner: fake.runner,
    }).runtime
    await bind(runtime)
    await runtime.disposeAll()
    await runtime.disposeAll()
    expect(closeRequests).toBe(1)
    expect(diagnostics.filter(message => message.startsWith('wsl-bridge-close-local-'))).toEqual([expected])
    fake.peer.close()
  })

  it('local close diagnostic is unknown and sends zero close requests after transport loss', async () => {
    const diagnostics: string[] = []
    let closeRequests = 0
    const fake = rawServer(async (method, params) => {
      if (method === 'bridge.manifest') return ack(method, params)
      if (method === 'close') {
        closeRequests += 1
        return { closed: true }
      }
      throw new Error(`unexpected method ${method}`)
    })
    const runtime = createWslInitiator({
      facts, pin,
      logger: { debug: message => { diagnostics.push(message) }, warn: () => {} },
      runner: fake.runner,
    }).runtime
    await bind(runtime)
    fake.peer.close()
    await expect.poll(() => runtime.capability.eligible, { timeout: 2_000, interval: 20 }).toBe(false)
    await runtime.disposeAll()
    await runtime.disposeAll()
    expect(closeRequests).toBe(0)
    expect(diagnostics.filter(message => message.startsWith('wsl-bridge-close-local-'))).toEqual(['wsl-bridge-close-local-unknown'])
  })

  it('refuses operations before ACK and malformed spawn tickets', async () => {
    const bridge = realBridge()
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await expect(runtime.open('build-01')).rejects.toThrow('WSL Bridge runtime unavailable')
    await bind(runtime)
    const env = await runtime.open('build-01', '/workspace', environmentDigest(manifest(true).environments[0]!))
    expect(() => env.subprocess.spawn({
      argv: ['/bin/echo', 'x'], cwd: '/workspace', stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } }, graceMs: 1000,
    })).toThrow('confinement')
    await runtime.disposeAll()
  })

  it('uses the retry’s own confinement ticket after an identical command was abandoned', async () => {
    const bridge = realBridge()
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      await bind(runtime)
      const env = await runtime.open('build-01', '/workspace')
      const cancelled = new AbortController()
      const argv = ['/bin/echo', 'retry']
      await env.sandbox.confine(argv, policy, cancelled.signal)
      cancelled.abort()
      clock.mockReturnValue(now + 60_000)
      const retry = await env.sandbox.confine(argv, policy)
      const spec = { argv: retry.argv, cwd: '/workspace', stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } }, graceMs: 1000 }
      const handle = env.subprocess.spawn(spec) as { done: Promise<{ exitCode: number }> }
      expect((await handle.done).exitCode).toBe(0)
      expect(() => env.subprocess.spawn(spec)).toThrow('confinement')
    } finally {
      clock.mockRestore()
      await runtime.disposeAll()
    }
  })

  it('runs a confined process and preserves large Unicode output coordinates', async () => {
    const output = (`line-α😀${'x'.repeat(120)}\n`).repeat(1250)
    const fixture = fakeManager(output)
    let started!: () => void
    const startedGate = new Promise<void>(resolve => { started = resolve })
    fixture.processFixture.handle.started = startedGate
    const bridge = realBridge(fixture)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const env = await runtime.open('build-01', '/workspace', environmentDigest(manifest(true).environments[0]!))
    const confined = await env.sandbox.confine(['/bin/echo', ''], policy)
    const handle = env.subprocess.spawn({
      argv: confined.argv, cwd: '/workspace', stdio: { stdin: 'ignore', stdout: { maxBytes: 32 * 1024 * 1024 }, stderr: { maxBytes: 32 * 1024 * 1024 } }, graceMs: 1000,
    }) as { started: Promise<void>; done: Promise<{ exitCode: number | null; signal: string | null }>; collected: { stdout: { readFrom(offset: number): { text: string; nextOffset: number; lossy: boolean } } } }
    let startedDone = false
    void handle.started.then(() => { startedDone = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(startedDone).toBe(false)
    started()
    await handle.started
    const outcome = await handle.done
    expect(outcome.exitCode).toBe(0)
    const collected = handle.collected.stdout.readFrom(0)
    expect(collected.text).toBe(output)
    expect(collected.nextOffset).toBe(Buffer.byteLength(output))
    expect(collected.lossy).toBe(false)
    expect((fixture.processFixture.state.spec as { argv: readonly string[] }).argv).toEqual(['/bin/echo', ''])
    await runtime.disposeAll()
  })

  it('does not charge completed processes against the active-process limit', async () => {
    const bridge = realBridge()
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const env = await runtime.open('build-01', '/workspace', environmentDigest(manifest(true).environments[0]!))
    for (let index = 0; index < 33; index++) {
      const confined = await env.sandbox.confine(['/bin/echo', String(index)], policy)
      const handle = env.subprocess.spawn({
        argv: confined.argv, cwd: '/workspace', stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } }, graceMs: 1000,
      }) as { done: Promise<{ exitCode: number | null }>; waitForExit(signal: AbortSignal): Promise<boolean> }
      expect((await handle.done).exitCode).toBe(0)
      expect(await handle.waitForExit(AbortSignal.timeout(1000))).toBe(true)
    }
    await runtime.disposeAll()
  })

  it('releases a completed process token once its exit confirmation was answered', async () => {
    const disposals: unknown[] = []
    const server = rawServer(async (method, params) => {
      if (method === 'bridge.manifest') return ack(method, params)
      if (method === 'helper.open') return { token: '11111111-1111-4111-8111-111111111111', generation: 'helper-generation', hello: { platform: 'linux' } }
      if (method === 'helper.health') return { ok: true }
      if (method === 'helper.confine') return { argv: params.argv, enforcement: 'full', ticket: '22222222-2222-4222-8222-222222222222' }
      if (method === 'helper.spawn') return { process: '33333333-3333-4333-8333-333333333333' }
      if (method === 'process.started') return { started: true }
      if (method === 'process.done') return { exitCode: 0, signal: null }
      if (method === 'process.output') return { text: '', nextCursor: params.cursor, done: true, totalBytes: 0, lossy: false }
      if (method === 'process.wait') return { exited: true }
      if (method === 'process.dispose') { disposals.push(params.token); return { ok: true } }
      if (method === 'helper.dispose') return { ok: true }
      if (method === 'close') return { closed: true }
      throw new Error(`unexpected method ${method}`)
    })
    const runtime = createWslInitiator({ facts, pin, logger, runner: server.runner }).runtime
    await bind(runtime)
    const env = await runtime.open('build-01', '/workspace', environmentDigest(manifest(true).environments[0]!))
    const confined = await env.sandbox.confine(['/bin/echo', 'x'], policy)
    const handle = env.subprocess.spawn({
      argv: confined.argv, cwd: '/workspace', stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } }, graceMs: 1000,
    }) as { done: Promise<unknown>; waitForExit(signal?: AbortSignal): Promise<boolean> }
    await handle.done
    expect(disposals).toEqual([])
    expect(await handle.waitForExit(AbortSignal.timeout(1000))).toBe(true)
    await expect.poll(() => disposals.length, { timeout: 1_000, interval: 10 }).toBe(1)
    expect(disposals[0]).toBe('33333333-3333-4333-8333-333333333333')
    expect(await handle.waitForExit(AbortSignal.timeout(1000))).toBe(true)
    await runtime.disposeAll()
    server.peer.close()
  })

  it('still refuses more live processes than the active-process limit', async () => {
    const fixture = fakeManager('', () => {
      const process = testProcess('')
      process.handle.done = new Promise<never>(() => {})
      return process
    })
    const bridge = realBridge(fixture)
    const peer = new SshRpcPeer(bridge.runner.input, bridge.runner.output, BRIDGE_MAX_FRAME, BRIDGE_MAX_REQUESTS)
    try {
      const value = manifest(true)
      await peer.request('bridge.manifest', {
        protocol: 1, release: WSL_BRIDGE_RELEASE, nonce: randomUUID(), digest: manifestDigest(value), manifest: deploymentManifestCanonicalJson(value),
      }, wslBridgeAckSchema)
      const opened = await peer.request('helper.open', {
        environmentId: 'build-01', workspace: '/workspace', expectedDigest: environmentDigest(value.environments[0]!),
      }, wslBridgeSchemas.helperOpenResult)
      const spawnLive = async (index: number) => {
        const confined = await peer.request('helper.confine', {
          token: opened.token, argv: ['/bin/echo', String(index)], policy,
        }, wslBridgeSchemas.helperConfineResult)
        return await peer.request('helper.spawn', {
          token: opened.token, ticket: confined.ticket,
          spec: { argv: confined.argv, cwd: '/workspace', stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } }, graceMs: 1000 },
        }, wslBridgeSchemas.helperSpawnResult)
      }
      for (let index = 0; index < 32; index++) await spawnLive(index)
      await expect(spawnLive(32)).rejects.toMatchObject({ code: 'too-many-active-processes' })
    } finally {
      peer.close()
    }
  })

  it('rejects a stalled output page without re-requesting it', async () => {
    let outputRequests = 0
    const server = rawServer((method, params) => {
      if (method === 'bridge.manifest') return ack(method, params)
      if (method === 'helper.open') return { token: '11111111-1111-4111-8111-111111111111', generation: 'helper-generation', hello: { platform: 'linux' } }
      if (method === 'helper.health') return { ok: true }
      if (method === 'helper.confine') return { argv: params.argv, enforcement: 'full', ticket: '22222222-2222-4222-8222-222222222222' }
      if (method === 'helper.spawn') return { process: '33333333-3333-4333-8333-333333333333' }
      if (method === 'process.started') return { started: true }
      if (method === 'process.done') return { exitCode: 0, signal: null }
      if (method === 'process.output') {
        if (params.stream === 'stderr') return { text: '', nextCursor: params.cursor, done: true, totalBytes: 0, lossy: false }
        outputRequests += 1
        if (outputRequests > 1) throw new Error('stalled output was re-requested')
        return { text: '', nextCursor: 0, totalBytes: 0, lossy: false, done: false }
      }
      if (method === 'process.dispose' || method === 'helper.dispose') return { ok: true }
      if (method === 'close') return { closed: true }
      throw new Error(`unexpected method ${method}`)
    })
    const runtime = createWslInitiator({ facts, pin, logger, runner: server.runner }).runtime
    await bind(runtime)
    const env = await runtime.open('build-01', '/workspace', environmentDigest(manifest(true).environments[0]!))
    const confined = await env.sandbox.confine(['/bin/echo', 'x'], policy)
    const handle = env.subprocess.spawn({
      argv: confined.argv, cwd: '/workspace', stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } }, graceMs: 1000,
    }) as { done: Promise<unknown> }
    await expect(handle.done).rejects.toThrow()
    expect(outputRequests).toBe(1)
    await runtime.disposeAll()
  })

  it('binds waitForExit to the remote handle and maps caller cancellation to false', async () => {
    const fixture = fakeManager('out')
    const bridge = realBridge(fixture)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const env = await runtime.open('build-01', '/workspace', environmentDigest(manifest(true).environments[0]!))
    const confined = await env.sandbox.confine(['/bin/echo'], policy)
    const handle = env.subprocess.spawn({
      argv: confined.argv, cwd: '/workspace', stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } }, graceMs: 1000,
    }) as { waitForExit(signal?: AbortSignal): Promise<boolean>; terminate(): void; done: Promise<unknown> }
    expect(await handle.waitForExit(AbortSignal.timeout(1000))).toBe(true)
    expect(fixture.processFixture.state.waitThis).toBe(true)
    const controller = new AbortController()
    const waiting = handle.waitForExit(controller.signal)
    controller.abort()
    expect(await waiting).toBe(false)
    await handle.done
    await runtime.disposeAll()
  })

  it('rejects confinement for the wrong workspace and cwd escaping the helper workspace', async () => {
    const bridge = realBridge()
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const env = await runtime.open('build-01', '/workspace', environmentDigest(manifest(true).environments[0]!))
    await expect(env.sandbox.confine(['/bin/echo'], { ...policy, workspaceRoot: '/other' })).rejects.toThrow()
    const confined = await env.sandbox.confine(['/bin/echo'], policy)
    const escaped = env.subprocess.spawn({
      argv: confined.argv, cwd: '/etc', stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } }, graceMs: 1000,
    }) as { done: Promise<unknown> }
    await expect(escaped.done).rejects.toThrow()
    await runtime.disposeAll()
  })

  it('uses owned transfer SFTP for verifier opens and preserves exact binary data', async () => {
    const fixture = fakeManager()
    const bridge = realBridge(fixture)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const sftp = await runtime.openSftp('build-01', undefined, environmentDigest(manifest(true).environments[0]!))
    const bytes = Buffer.alloc(65537)
    for (let index = 0; index < bytes.length; index++) bytes[index] = index % 251
    const handle = await sftp.client.open('/workspace/file', 66, 0o600)
    await sftp.client.write(handle, 0n, bytes)
    await sftp.client.fsync(handle)
    const read = await sftp.client.read(handle, 0n, bytes.length)
    expect(read.equals(bytes)).toBe(true)
    await sftp.client.close(handle)
    expect(fixture.calls).not.toContain('shared server SFTP must not be used')
    await runtime.disposeAll()
  })

  it('maps a lost hardlink acknowledgement to connection loss and retires only that token', async () => {
    let sawHardlink = false
    const fake = rawServer(async (method, params) => {
      if (method === 'bridge.manifest') return ack(method, params)
      if (method === 'sftp.open') return { token: '11111111-1111-4111-8111-111111111111', generation: 'sgen', version: { version: 3, extensions: {} } }
      if (method === 'sftp.hardlink') {
        sawHardlink = true
        queueMicrotask(() => fake.peer.close())
        return await new Promise(() => {})
      }
      if (method === 'sftp.dispose') return { ok: true as const }
      throw new Error(`unexpected ${method}`)
    })
    const runtime = createWslInitiator({ facts, pin, logger, runner: fake.runner }).runtime
    await bind(runtime)
    const digest = environmentDigest(manifest(true).environments[0]!)
    const owned = await runtime.openTransferSftp('build-01', new AbortController().signal, digest)
    await expect(owned.client.hardlink('/workspace/a', '/workspace/b')).rejects.toBeInstanceOf(SftpConnectionLost)
    expect(sawHardlink).toBe(true)
    expect(owned.live()).toBe(false)
    expect(runtime.capability.eligible).toBe(false)
    await runtime.disposeAll()
  })

  it('dedupes concurrent helper and shared SFTP opens without disposing a replacement sibling', async () => {
    const bridge = realBridge()
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const digest = environmentDigest(manifest(true).environments[0]!)
    const [left, right] = await Promise.all([
      runtime.open('build-01', '/workspace', digest),
      runtime.open('build-01', '/workspace', digest),
    ])
    expect(left).toBe(right)
    const [sftpLeft, sftpRight] = await Promise.all([
      runtime.openSftp('build-01', undefined, digest),
      runtime.openSftp('build-01', undefined, digest),
    ])
    expect(sftpLeft).toBe(sftpRight)
    runtime.markStale('build-01', '/workspace', left.generation)
    expect(runtime.generationOf('build-01', '/workspace')).toBe('stale')
    expect(() => left.assertAlive()).toThrow()
    await runtime.disposeAll()
  })

  it('refuses personal methods before the current generation is ACKed', async () => {
    const personal = personalFixture()
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await expect(runtime.personalManagement!.aliases(personalOperation())).rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    expect(personal.calls).toEqual([])
    await runtime.disposeAll()
  })

  it('serves personal capabilities, aliases, identity, and browse without touching W4 helper or SFTP tokens', async () => {
    const personal = personalFixture()
    const fixture = fakeManager()
    const bridge = realBridge(fixture, personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const management = runtime.personalManagement
    expect(management).toBeDefined()

    await expect(management!.aliases(personalOperation())).resolves.toEqual({ aliases: ['alpha', 'beta'] })
    await expect(management!.resolveIdentity('alpha', personalOperation())).resolves.toEqual(personal.identityResult)
    await expect(management!.listDirectories({ environmentId: 'build-01', path: '/fixture' }, personalOperation())).resolves.toEqual(personal.listing)
    expect(personal.calls).toEqual(['aliases', 'identity:alpha', 'browse:build-01:/fixture'])
    expect(fixture.calls).toEqual([])
    await runtime.disposeAll()
  })



  it('serves connection tests only through the dedicated test capability', async () => {
    const personal = personalFixture()
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.testConnection({ environmentId: 'build-01' }, personalOperation())).resolves.toEqual({ platform: 'linux', nodePath: '/usr/bin/node', nodeVersion: 'v24.0.0' })
    expect(personal.calls).toEqual(['test:build-01:{"environmentId":"build-01"}'])
    await runtime.disposeAll()
  })

  it('keeps connection tests unavailable on a scan-only bridge', async () => {
    const fake = rawServer(async (method, params) => {
      if (method === 'bridge.manifest') return ack(method, params)
      if (method === 'personal.capabilities') return { version: 1 }
      if (method === 'personal.scan-capability') return { version: 1 }
      throw new Error(`unknown ${method}`)
    })
    const runtime = createWslInitiator({ facts, pin, logger, runner: fake.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.testConnection({ environmentId: 'build-01' }, personalOperation())).rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    fake.peer.close()
  })

  it('serves scan only through its dedicated capability and never exposes known-host lines over the result surface', async () => {
    const personal = personalFixture()
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.scanHostKeys('host.example', 22, personalOperation())).resolves.toEqual(personal.scanKeys)
    expect(personal.calls).toEqual(['scan:host.example:22'])
    await runtime.disposeAll()
  })

  it('keeps scan unavailable on an old 3B bridge while aliases still use the original capability', async () => {
    const fake = rawServer(async (method, params) => {
      if (method === 'bridge.manifest') return ack(method, params)
      if (method === 'personal.capabilities') return { version: 1 }
      if (method === 'personal.aliases') return { aliases: ['alpha'] }
      throw new Error(`unknown ${method}`)
    })
    const runtime = createWslInitiator({ facts, pin, logger, runner: fake.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.aliases(personalOperation())).resolves.toEqual({ aliases: ['alpha'] })
    await expect(runtime.personalManagement!.scanHostKeys('host.example', 22, personalOperation())).rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    fake.peer.close()
  })

  it('rejects malformed scan input before the guest implementation and maps scan failure fixed', async () => {
    const personal = personalFixture()
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.scanHostKeys('-bad', 22, personalOperation())).rejects.toMatchObject({ code: 'host-key-scan-failed' })
    personal.management.scanHostKeys = async () => { throw new Error('raw guest stderr key material') }
    await expect(runtime.personalManagement!.scanHostKeys('host.example', 22, personalOperation())).rejects.toMatchObject({ code: 'host-key-scan-failed' })
    expect(personal.calls).toEqual([])
    await runtime.disposeAll()
  })

  it('probes personal capabilities only for personal operations, never as part of the W4 ACK', async () => {
    let capabilities = 0
    const fake = rawServer(async (method, params) => {
      if (method === 'bridge.manifest') return ack(method, params)
      if (method === 'personal.capabilities') {
        capabilities++
        return { version: 1 }
      }
      if (method === 'personal.aliases') return { aliases: ['alpha'] }
      throw new Error(`unexpected ${method}`)
    })
    const runtime = createWslInitiator({ facts, pin, logger, runner: fake.runner }).runtime
    await bind(runtime)
    expect(capabilities).toBe(0)
    await expect(runtime.personalManagement!.aliases(personalOperation())).resolves.toEqual({ aliases: ['alpha'] })
    expect(capabilities).toBe(1)
    await runtime.disposeAll()
  })

  it('keeps an old W4 bridge usable while personal management is fixed unavailable', async () => {
    const bridge = realBridge()
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.open('build-01', '/workspace', environmentDigest(manifest(true).environments[0]!))).resolves.toBeDefined()
    await expect(runtime.personalManagement!.aliases(personalOperation())).rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    await runtime.disposeAll()
  })

  it('rejects malformed personal alias and browse frames before the guest management implementation', async () => {
    const personal = personalFixture()
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.resolveIdentity('-malicious', personalOperation())).rejects.toMatchObject({ code: 'host-identity-unverifiable' })
    await expect(runtime.personalManagement!.resolveIdentity('_malicious', personalOperation())).rejects.toMatchObject({ code: 'host-identity-unverifiable' })
    await expect(runtime.personalManagement!.listDirectories({ environmentId: 'build-01', path: 'relative' } as never, personalOperation())).rejects.toMatchObject({ code: 'remote-path-listing-failed' })
    await expect(runtime.personalManagement!.listDirectories({ environmentId: 'build-01', path: '/fixture', configFile: '/etc/passwd' } as never, personalOperation())).rejects.toMatchObject({ code: 'remote-path-listing-failed' })
    const key = Buffer.from('x').toString('base64')
    const knownHost = `host.example ssh-ed25519 ${key}`
    await expect(runtime.personalManagement!.listDirectories({ environmentId: 'build-01', managed: { key: '!!!!', knownHost } } as never, personalOperation())).rejects.toMatchObject({ code: 'remote-path-listing-failed' })
    await expect(runtime.personalManagement!.listDirectories({ environmentId: 'build-01', managed: { key, knownHost: `@cert-authority host.example ssh-ed25519 ${key}` } } as never, personalOperation())).rejects.toMatchObject({ code: 'remote-path-listing-failed' })
    expect(personal.calls).toEqual([])
    await runtime.disposeAll()
  })

  it('looks up browse environments only from the ACK manifest and reports unknown IDs', async () => {
    const personal = personalFixture()
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.listDirectories({ environmentId: 'missing', path: '/fixture' }, personalOperation())).rejects.toMatchObject({ code: 'environment-not-found' })
    expect(personal.calls).toEqual([])
    await runtime.disposeAll()
  })

  it('rejects a late personal result after its slot is retired', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const personal = personalFixture()
    personal.management.listDirectories = async () => {
      await gate
      return personal.listing
    }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const pending = runtime.personalManagement!.listDirectories({ environmentId: 'build-01', path: '/fixture' }, personalOperation())
    runtime.rebind(undefined)
    release()
    await expect(pending).rejects.toMatchObject({ code: 'personal-config-conflict' })
    await runtime.disposeAll()
  })

  it('bounds personal results and never echoes guest secret material in errors', async () => {
    const sensitive = 'synthetic-private-key-material-that-must-not-cross'
    const personal = personalFixture()
    personal.management.listDirectories = async () => { throw new Error(`guest failure containing ${sensitive}`) }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    let failure: unknown
    try {
      await runtime.personalManagement!.listDirectories({ environmentId: 'build-01', path: '/fixture' }, personalOperation())
    } catch (error) { failure = error }
    expect(failure).toMatchObject({ code: 'remote-path-listing-failed' })
    expect(String((failure as Error).message)).not.toContain(sensitive)
    await runtime.disposeAll()
  })

  it('aborts an in-flight personal management operation when the bridge closes', async () => {
    const personal = personalFixture()
    const aborted = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    personal.management.listDirectories = async (_environment: unknown, _params: unknown, signal: AbortSignal) => {
      personal.calls.push('browse:build-01:/fixture')
      started.resolve()
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          aborted.resolve()
          reject(new Error('aborted'))
        }, { once: true })
      })
      return personal.listing
    }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const pending = runtime.personalManagement!.listDirectories({ environmentId: 'build-01', path: '/fixture' }, personalOperation()).catch(error => error)
    await started.promise
    expect(personal.calls).toEqual(['browse:build-01:/fixture'])
    await bridge.server.close()
    await aborted.promise
    await expect(pending).resolves.toMatchObject({ code: 'remote-path-listing-failed' })
    await runtime.disposeAll()
  })

  it('close waits for a mocked managed staging finalizer instead of dropping the operation', async () => {
    const personal = personalFixture()
    const started = Promise.withResolvers<void>()
    const finalizerStarted = Promise.withResolvers<void>()
    const releaseFinalizer = Promise.withResolvers<void>()
    personal.management.listDirectories = async (_environment: unknown, _params: unknown, signal: AbortSignal) => {
      started.resolve()
      try {
        await new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      } finally {
        finalizerStarted.resolve()
        await releaseFinalizer.promise
      }
      return personal.listing
    }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const pending = runtime.personalManagement!.listDirectories({ environmentId: 'build-01', path: '/fixture' }, personalOperation()).catch(error => error)
    await started.promise
    let closeSettled = false
    const closing = bridge.server.close().then(() => { closeSettled = true })
    await finalizerStarted.promise
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(closeSettled).toBe(false)
    releaseFinalizer.resolve()
    await closing
    expect(closeSettled).toBe(true)
    await expect(pending).resolves.toMatchObject({ code: 'remote-path-listing-failed' })
    await runtime.disposeAll()
  })

  it('refuses an oversized but schema-valid personal browse projection', async () => {
    const personal = personalFixture()
    personal.management.listDirectories = async () => ({
      path: '/fixture', parent: '/',
      entries: Array.from({ length: 500 }, (_, index) => {
        const name = `${index}${'x'.repeat(3900)}`
        return { name, path: `/fixture/${name}`.slice(0, 4096) }
      }),
    })
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.listDirectories({ environmentId: 'build-01', path: '/fixture' }, personalOperation())).rejects.toMatchObject({ code: 'remote-path-listing-failed' })
    await runtime.disposeAll()
  })

  it('passes only the ACK deployment environment to the guest test implementation', async () => {
    const personal = personalFixture()
    const fixture = fakeManager()
    let seenEnvironment: unknown
    personal.management.testConnection = async (environment: unknown, params: object, signal: AbortSignal) => {
      signal.throwIfAborted()
      seenEnvironment = environment
      personal.calls.push(`test:${JSON.stringify(params)}`)
      return { platform: 'linux' as const }
    }
    const bridge = realBridge(fixture, personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.testConnection({ environmentId: 'build-01' }, personalOperation())).resolves.toEqual({ platform: 'linux' })
    expect(seenEnvironment).toBe(fixture.manager.deployment.environments[0])
    expect(personal.calls).toEqual(['test:{"environmentId":"build-01"}'])
    await runtime.disposeAll()
  })

  it('rejects arbitrary test paths, argv, keys, and unknown environments before the guest implementation', async () => {
    const personal = personalFixture()
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const key = Buffer.from('x').toString('base64')
    const knownHost = `host.example ssh-ed25519 ${Buffer.from('host key').toString('base64')}`
    for (const input of [
      { environmentId: 'build-01', path: '/fixture' },
      { environmentId: 'build-01', argv: ['/bin/sh', '-c', 'id'] },
      { environmentId: 'build-01', managed: { key: '!!!!', knownHost } },
      { environmentId: 'build-01', managed: { key, knownHost, configFile: '/etc/passwd' } },
    ]) {
      await expect(runtime.personalManagement!.testConnection(input as never, personalOperation())).rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    }
    await expect(runtime.personalManagement!.testConnection({ environmentId: 'missing-env' }, personalOperation())).rejects.toMatchObject({
      code: 'environment-not-found', message: 'the SSH environment is not saved',
    })
    expect(personal.calls).toEqual([])
    await runtime.disposeAll()
  })

  it('reconstructs every fixed connection diagnostic without the guest raw message or cause', async () => {
    const personal = personalFixture()
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const cases = [
      ['ssh-connect-host-key', 'OpenSSH could not complete the request.', 'ssh-connect', false, 'host-key'],
      ['ssh-connect-auth', 'OpenSSH could not complete the request.', 'ssh-connect', false, 'authentication'],
      ['ssh-connect-unreachable', 'OpenSSH could not complete the request.', 'ssh-connect', true, 'connection'],
      ['ssh-connect-timeout', 'The SSH process exceeded its time limit.', 'ssh-connect', true, 'connection'],
      ['ssh-connect-interrupted', 'OpenSSH could not complete the request.', 'ssh-connect', true, 'connection'],
      ['ssh-connect-unknown', 'OpenSSH could not complete the request.', 'ssh-connect', true, 'connection'],
      ['ssh-client-missing', 'The local ssh executable is unavailable.', 'host-preflight', false, 'host'],
    ] as const
    for (const [code, message, stage, retryable, remediation] of cases) {
      personal.management.testConnection = async () => {
        throw Object.assign(new Error(`raw guest stderr secret and argv ${code}`), { code })
      }
      const failure = await runtime.personalManagement!.testConnection({ environmentId: 'build-01' }, personalOperation()).catch(error => error)
      expect(failure).toMatchObject({
        name: 'HelperInstallError', code, message,
        details: { stage, retryable, remediation },
      })
      expect(failure?.cause).toBeUndefined()
      expect(JSON.stringify(failure?.details)).not.toContain('raw guest')
      expect(String(failure?.message)).not.toContain('raw guest')
    }
    await runtime.disposeAll()
  })


  it('passes only the ACK environment and exact install params to the guest and returns the validated helper record', async () => {
    const personal = personalFixture()
    const fixture = fakeManager()
    let seenEnvironment: unknown
    let seenParams: unknown
    const record = {
      nodePath: '/opt/node/bin/node', helperPath: '/home/alice/.dsh-helper/x/helper-entry.mjs',
      sha256: 'a'.repeat(64), integrity: 2 as const, treeSha256: 'b'.repeat(64), protocol: 3 as const,
    }
    ;(personal.management as { installHelper?: unknown }).installHelper = async (environment: unknown, params: unknown, signal: AbortSignal) => {
      signal.throwIfAborted()
      seenEnvironment = environment
      seenParams = params
      personal.calls.push('install')
      return record
    }
    const bridge = realBridge(fixture, personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.installHelper!({ environmentId: 'build-01', nodePath: '/opt/node/bin/node' }, personalOperation())).resolves.toEqual(record)
    expect(seenEnvironment).toBe(fixture.manager.deployment.environments[0])
    expect(seenParams).toEqual({ environmentId: 'build-01', nodePath: '/opt/node/bin/node' })
    expect(personal.calls).toEqual(['install'])
    await runtime.disposeAll()
  })

  it('rejects caller-controlled install artifact, command, path, and unknown environments before the guest implementation', async () => {
    const personal = personalFixture()
    ;(personal.management as { installHelper?: unknown }).installHelper = async () => {
      personal.calls.push('install')
      throw new Error('must not run')
    }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    for (const input of [
      { environmentId: 'build-01', artifact: 'caller-controlled' },
      { environmentId: 'build-01', command: 'id' },
      { environmentId: 'build-01', nodePath: 'relative/node' },
    ]) {
      await expect(runtime.personalManagement!.installHelper!(input as never, personalOperation())).rejects.toMatchObject({
        code: 'helper-stage-unexpected', details: { stage: 'remote-install', remoteState: 'may-have-changed', retryable: false },
      })
    }
    await expect(runtime.personalManagement!.installHelper!({ environmentId: 'missing-env' }, personalOperation())).rejects.toMatchObject({
      code: 'environment-not-found', message: 'the SSH environment is not saved',
    })
    expect(personal.calls).toEqual([])
    await runtime.disposeAll()
  })

  it('reconstructs structured guest install failures without raw messages, versions, stderr, or causes', async () => {
    const personal = personalFixture()
    ;(personal.management as { installHelper?: unknown }).installHelper = async () => {
      throw new HelperInstallError('helper-npm-network', 'raw npm stderr and secret target', {
        stage: 'remote-install', retryable: false, remediation: 'registry', remoteState: 'may-have-changed', exitCode: 7,
        stderr: 'raw secret stderr', expectedVersion: 'secret-version',
      }, new Error('raw secret cause'))
    }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const failure = await runtime.personalManagement!.installHelper!({ environmentId: 'build-01' }, personalOperation()).catch(error => error)
    expect(failure).toMatchObject({
      name: 'HelperInstallError', code: 'helper-npm-network', message: 'npm could not reach the package registry.',
      details: { stage: 'remote-install', retryable: false, remediation: 'registry', remoteState: 'may-have-changed', exitCode: 7 },
    })
    expect(failure?.cause).toBeUndefined()
    expect(JSON.stringify(failure)).not.toContain('raw secret')
    expect(JSON.stringify(failure)).not.toContain('secret-version')
    await runtime.disposeAll()
  })

  it('maps an arbitrary post-probe guest failure to fixed nonretryable uncertainty', async () => {
    const personal = personalFixture()
    ;(personal.management as { installHelper?: unknown }).installHelper = async () => { throw new Error('raw guest install secret') }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const failure = await runtime.personalManagement!.installHelper!({ environmentId: 'build-01' }, personalOperation()).catch(error => error)
    expect(failure).toMatchObject({
      code: 'helper-stage-unexpected', message: 'OpenSSH could not confirm the Helper installation.',
      details: { stage: 'remote-install', remoteState: 'may-have-changed', retryable: false, remediation: 'verify' },
    })
    expect(String(failure?.message)).not.toContain('raw guest')
    await runtime.disposeAll()
  })

  it('keeps helper install unavailable on an older pinned bridge while existing read operations remain usable', async () => {
    const personal = personalFixture()
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.aliases(personalOperation())).resolves.toEqual({ aliases: ['alpha', 'beta'] })
    await expect(runtime.personalManagement!.installHelper!({ environmentId: 'build-01' }, personalOperation())).rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    expect(personal.calls).toEqual(['aliases'])
    await runtime.disposeAll()
  })


  it('passes one strict access-key edit over the dedicated capability without caller paths or commands', async () => {
    const personal = personalFixture()
    const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 4)]).toString('base64')
    const input = {
      environmentId: 'build-01', action: 'install' as const,
      accessKey: { id: '0123456789ab', publicKey: `ssh-ed25519 ${blob} dsh-0123456789ab` },
      knownHost: `host.example ssh-ed25519 ${blob}`,
      auth: { kind: 'password' as const, secret: Buffer.from('synthetic-password').toString('base64') },
    }
    let seen: unknown
    ;(personal.management as { editAccessKey?: unknown }).editAccessKey = async (_environment: unknown, params: unknown, signal: AbortSignal) => {
      signal.throwIfAborted()
      seen = params
    }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.editAccessKey!(input, personalOperation())).resolves.toBeUndefined()
    expect(seen).toEqual(input)
    expect(JSON.stringify(seen)).not.toContain('/home/alice/.ssh')
    await runtime.disposeAll()
  })

  it('keeps access-key editing unavailable on an older bridge and rejects unknown environments before the guest', async () => {
    const personal = personalFixture()
    const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 4)]).toString('base64')
    const input = {
      environmentId: 'build-01', action: 'remove' as const,
      accessKey: { id: '0123456789ab', publicKey: `ssh-ed25519 ${blob} dsh-0123456789ab` },
      knownHost: `host.example ssh-ed25519 ${blob}`,
      auth: { kind: 'key' as const, key: Buffer.from('private').toString('base64') },
    }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.aliases(personalOperation())).resolves.toEqual({ aliases: ['alpha', 'beta'] })
    await expect(runtime.personalManagement!.editAccessKey!(input, personalOperation())).rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    expect(personal.calls).toEqual(['aliases'])
    await runtime.disposeAll()

    const capable = personalFixture()
    ;(capable.management as { editAccessKey?: unknown }).editAccessKey = async () => { capable.calls.push('access') }
    const secondBridge = realBridge(fakeManager(), capable.management)
    const second = createWslInitiator({ facts, pin, logger, runner: secondBridge.runner }).runtime
    await bind(second)
    await expect(second.personalManagement!.editAccessKey!({ ...input, environmentId: 'missing' }, personalOperation())).rejects.toMatchObject({ code: 'environment-not-found' })
    expect(capable.calls).toEqual([])
    await second.disposeAll()
  })

  it('marks access-key start before send and maps malformed replies to fixed uncertainty', async () => {
    const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 4)]).toString('base64')
    const raw = rawServer((method, params) => {
      if (method === 'bridge.manifest') return ack(method, params)
      if (method === 'personal.access-key-capability') return { version: 1 }
      if (method === 'personal.access-key') return { ok: false }
      throw new Error('unexpected method')
    })
    const runtime = createWslInitiator({ facts, pin, logger, runner: raw.runner }).runtime
    await bind(runtime)
    let started = false
    const operation = { ...personalOperation(), onRemoteStart: () => { started = true } }
    await expect(runtime.personalManagement!.editAccessKey!({
      environmentId: 'build-01', action: 'install',
      accessKey: { id: '0123456789ab', publicKey: `ssh-ed25519 ${blob} dsh-0123456789ab` },
      knownHost: `host.example ssh-ed25519 ${blob}`,
      auth: { kind: 'password', secret: Buffer.from('synthetic-password').toString('base64') },
    }, operation)).rejects.toMatchObject({ code: 'access-key-reconcile-required', message: 'the WSL access-key edit outcome is uncertain' })
    expect(started).toBe(true)
    await runtime.disposeAll()
  })


  it('keeps a local access-key start proof failure distinct from transport uncertainty', async () => {
    const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 4)]).toString('base64')
    let accessSent = false
    const raw = rawServer((method, params) => {
      if (method === 'bridge.manifest') return ack(method, params)
      if (method === 'personal.access-key-capability') return { version: 1 }
      if (method === 'personal.access-key') {
        accessSent = true
        return { ok: true as const }
      }
      throw new Error('unexpected method')
    })
    const runtime = createWslInitiator({ facts, pin, logger, runner: raw.runner }).runtime
    await bind(runtime)
    const local = Object.assign(new Error('local proof conflict'), { code: 'personal-config-conflict' })
    const operation = { ...personalOperation(), onRemoteStart: () => { throw local } }
    await expect(runtime.personalManagement!.editAccessKey!({
      environmentId: 'build-01', action: 'install',
      accessKey: { id: '0123456789ab', publicKey: `ssh-ed25519 ${blob} dsh-0123456789ab` },
      knownHost: `host.example ssh-ed25519 ${blob}`,
      auth: { kind: 'password', secret: Buffer.from('synthetic-password').toString('base64') },
    }, operation)).rejects.toBe(local)
    expect(accessSent).toBe(false)
    await runtime.disposeAll()
  })

  it('passes the scoped Link publish/status pair over its dedicated capability in exact manifest order', async () => {
    const personal = personalFixture()
    const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 4)]).toString('base64')
    const input = {
      store: 'a'.repeat(64),
      digest: 'b'.repeat(64),
      targets: [{ environmentId: 'build-01', key: Buffer.from('synthetic-private-key').toString('base64'), knownHost: `host.example ssh-ed25519 ${blob}` }],
    }
    const receipt = { store: input.store, digest: input.digest, userConfigDigest: 'd'.repeat(64) }
    const seen: string[] = []
    ;(personal.management as { publishLink?: unknown }).publishLink = async (environments: readonly { environmentId: string }[], params: unknown, signal: AbortSignal) => {
      signal.throwIfAborted()
      seen.push(`publish:${environments.map(environment => environment.environmentId).join(',')}`)
      expect(params).toEqual(input)
      return receipt
    }
    ;(personal.management as { linkStatus?: unknown }).linkStatus = async (environments: readonly { environmentId: string }[], params: unknown, signal: AbortSignal) => {
      signal.throwIfAborted()
      seen.push(`status:${environments.map(environment => environment.environmentId).join(',')}`)
      expect(params).toEqual({ store: input.store, digest: input.digest, environmentIds: ['build-01'] })
      return { linked: true }
    }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    await expect(runtime.personalManagement!.publishLink!(input, personalOperation())).resolves.toEqual(receipt)
    await expect(runtime.personalManagement!.linkStatus!({ store: input.store, digest: input.digest, environmentIds: ['build-01'] }, personalOperation())).resolves.toBe(true)
    expect(seen).toEqual(['publish:build-01', 'status:build-01'])
    expect(JSON.stringify(input)).not.toContain('/home/alice/.ssh')
    await runtime.disposeAll()
  })

  it('passes managed tool Link proof over the scoped status method and refuses nonmember tool ids', async () => {
    const personal = personalFixture()
    const stamp = 'e'.repeat(64)
    const seen: unknown[] = []
    ;(personal.management as { publishLink?: unknown }).publishLink = async () => { personal.calls.push('publish') }
    ;(personal.management as { linkStatus?: unknown }).linkStatus = async (environments: readonly { environmentId: string }[], params: unknown, signal: AbortSignal) => {
      signal.throwIfAborted()
      seen.push([environments.map(environment => environment.environmentId), params])
      return { linked: true, stamp }
    }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const input = { store: 'a'.repeat(64), digest: 'b'.repeat(64), environmentIds: ['build-01'], toolEnvironmentId: 'build-01' }
    await expect(runtime.personalManagement!.proveLink!(input, personalOperation())).resolves.toBe(stamp)
    expect(seen).toEqual([[['build-01'], input]])
    await expect(runtime.personalManagement!.proveLink!({ ...input, toolEnvironmentId: 'other-env' }, personalOperation())).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
    expect(seen).toHaveLength(1)
    await runtime.disposeAll()
  })

  it('keeps Link unavailable on an older bridge and rejects extra paths or password material before the guest', async () => {
    const personal = personalFixture()
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const base = { store: 'a'.repeat(64), digest: 'b'.repeat(64) }
    const target = { environmentId: 'build-01', key: Buffer.from('x').toString('base64'), knownHost: `host.example ssh-ed25519 ${Buffer.from('host-key').toString('base64')}` }
    await expect(runtime.personalManagement!.publishLink!({ ...base, targets: [target] }, personalOperation())).rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    await expect(runtime.personalManagement!.linkStatus!({ ...base, environmentIds: ['build-01'] }, personalOperation())).rejects.toMatchObject({ code: 'remote-personal-unavailable' })

    const capable = personalFixture()
    ;(capable.management as { publishLink?: unknown }).publishLink = async () => { capable.calls.push('publish') }
    ;(capable.management as { linkStatus?: unknown }).linkStatus = async () => { capable.calls.push('status') }
    const secondBridge = realBridge(fakeManager(), capable.management)
    const second = createWslInitiator({ facts, pin, logger, runner: secondBridge.runner }).runtime
    await bind(second)
    await expect(second.personalManagement!.publishLink!({ ...base, targets: [{ ...target, password: 'secret' }] } as never, personalOperation())).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
    await expect(second.personalManagement!.publishLink!({ ...base, targets: [target], path: '/etc/passwd' } as never, personalOperation())).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
    await expect(second.personalManagement!.linkStatus!({ ...base, environmentIds: ['build-01'], path: '/etc/passwd' } as never, personalOperation())).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
    expect(capable.calls).toEqual([])
    await runtime.disposeAll()
    await second.disposeAll()
  })

  it('refuses unknown Link environments before the guest handler and mismatched receipts after reply', async () => {
    const personal = personalFixture()
    ;(personal.management as { publishLink?: unknown }).publishLink = async () => { personal.calls.push('publish') }
    ;(personal.management as { linkStatus?: unknown }).linkStatus = async () => { personal.calls.push('status') }
    const bridge = realBridge(fakeManager(), personal.management)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime)
    const input = {
      store: 'a'.repeat(64), digest: 'b'.repeat(64),
      targets: [{ environmentId: 'missing-env', key: Buffer.from('x').toString('base64'), knownHost: `host.example ssh-ed25519 ${Buffer.from('host-key').toString('base64')}` }],
    }
    await expect(runtime.personalManagement!.publishLink!(input, personalOperation())).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
    await expect(runtime.personalManagement!.linkStatus!({ store: input.store, digest: input.digest, environmentIds: ['missing-env'] }, personalOperation())).rejects.toMatchObject({ code: 'ssh-config-link-failed' })
    expect(personal.calls).toEqual([])
    await runtime.disposeAll()

    const raw = rawServer((method, params) => {
      if (method === 'bridge.manifest') return ack(method, params)
      if (method === 'personal.link-capability') return { version: 1 }
      if (method === 'personal.link-publish') return { store: input.store, digest: '0'.repeat(64), userConfigDigest: 'd'.repeat(64) }
      throw new Error('unexpected method')
    })
    const mismatched = createWslInitiator({ facts, pin, logger, runner: raw.runner }).runtime
    await bind(mismatched)
    await expect(mismatched.personalManagement!.publishLink!({ ...input, targets: [{ ...input.targets[0]!, environmentId: 'build-01' }] }, personalOperation()))
      .rejects.toMatchObject({ code: 'ssh-config-link-failed', message: 'the WSL personal SSH configuration could not be linked' })
    await mismatched.disposeAll()
  })

  it('uses an independent read-only Files token beside a transfer token and disposes it exactly once', async () => {
    const fixture = fakeManager()
    const bridge = realBridge(fixture)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime, manifest(true, true))
    expect(runtime.filesAvailable).toBe(true)
    const digest = environmentDigest(manifest(true, true).environments[0]!)
    const transfer = await runtime.openTransferSftp('build-01', new AbortController().signal, digest)
    const controller = new AbortController()
    const files = await runtime.openFilesSftp('build-01', controller.signal, digest)
    expect(transfer.generation).toBe('sgen')
    expect(files.generation).toBe('filesgen')
    const serverMaps = bridge.server as unknown as { sftps: Map<string, unknown>; files: Map<string, unknown> }
    expect([...serverMaps.files.keys()]).toHaveLength(1)
    expect([...serverMaps.sftps.keys()]).toHaveLength(1)
    expect([...serverMaps.files.keys()][0]).not.toBe([...serverMaps.sftps.keys()][0])

    await expect(files.client.realpath('/workspace/../etc')).rejects.toThrow()
    await expect(files.client.readdirBounded('/workspace', new AbortController().signal)).resolves.toEqual({
      entries: [{ name: 'entry.txt', type: 'file' }],
      truncated: false,
    })
    const handle = await files.client.openPreview('/workspace/entry.txt')
    await expect(files.client.fstatPreview(handle)).resolves.toEqual({ flags: 5, size: 3, permissions: 0o100644 })
    await expect(files.client.readPreview(handle, 0, 2)).resolves.toEqual(Buffer.from('ab'))
    await expect(files.client.readPreview(handle, 2, 1)).resolves.toEqual(Buffer.from('c'))
    await expect(files.client.readPreview(handle, 3, 1)).resolves.toBeUndefined()
    await expect(files.client.fstatPreview(Buffer.from('missing'))).rejects.toMatchObject({ name: 'SftpInvalidContent' })
    await expect(files.client.readPreview(handle, -1, 1)).rejects.toMatchObject({ name: 'SftpInvalidContent' })
    await expect(files.client.readPreview(handle, 0, REMOTE_FILE_PREVIEW_LIMITS.blockBytes + 1)).rejects.toMatchObject({ name: 'SftpInvalidContent' })
    await expect(files.client.readDownload(handle, REMOTE_FILE_PREVIEW_LIMITS.bytes + 1, 1)).resolves.toBeUndefined()
    await files.client.closePreview(handle)

    controller.abort()
    await files.dispose()
    expect(files.live()).toBe(false)
    expect(fixture.filesDispose()).toBe(1)
    await expect(files.client.realpath('/workspace')).rejects.toBeInstanceOf(SftpConnectionLost)
    expect(transfer.live()).toBe(true)
    await transfer.dispose()
    await runtime.disposeAll()
  })

  it('bounds active Files endpoints at eight without consuming copy SFTP slots', async () => {
    const fixture = fakeManager()
    const bridge = realBridge(fixture)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime, manifest(true, true))
    const digest = environmentDigest(manifest(true, true).environments[0]!)
    const endpoints = []
    for (let index = 0; index < 8; index++) {
      endpoints.push(await runtime.openFilesSftp('build-01', new AbortController().signal, digest))
    }
    await expect(runtime.openFilesSftp('build-01', new AbortController().signal, digest)).rejects.toThrow()
    const copy = await runtime.openTransferSftp('build-01', new AbortController().signal, digest)
    expect(copy.live()).toBe(true)
    await Promise.all(endpoints.map(endpoint => endpoint.dispose()))
    expect(fixture.filesDispose()).toBe(8)
    expect(fixture.calls.filter(call => call === 'files.dispose')).toHaveLength(8)
    await copy.dispose()
    await runtime.disposeAll()
  })

  it('keeps an older bridge tool-capable while refusing Files as unsupported', async () => {
    const fake = rawServer((method, params) => {
      if (method === 'files.capability') throw new Error('unknown method')
      if (method === 'close') return { closed: true }
      return ack(method, params)
    })
    const runtime = createWslInitiator({ facts, pin, logger, runner: fake.runner }).runtime
    await bind(runtime, manifest(true, true))
    expect(runtime.capability.eligible).toBe(true)
    expect(runtime.filesAvailable).toBe(false)
    const digest = environmentDigest(manifest(true, true).environments[0]!)
    await expect(runtime.openFilesSftp('build-01', new AbortController().signal, digest)).rejects.toMatchObject({
      name: 'SshEnvironmentError', code: 'capability-unsupported',
    })
    await runtime.disposeAll()
    fake.peer.close()
  })

  it('disposes a late-opening Files endpoint exactly once after Host abort', async () => {
    const fixture = fakeManager()
    const opened = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const original = fixture.manager.openFilesSftp
    fixture.manager.openFilesSftp = async (...args: Parameters<typeof original>) => {
      opened.resolve()
      await release.promise
      return await original(...args)
    }
    const bridge = realBridge(fixture)
    const runtime = createWslInitiator({ facts, pin, logger, runner: bridge.runner }).runtime
    await bind(runtime, manifest(true, true))
    const digest = environmentDigest(manifest(true, true).environments[0]!)
    const controller = new AbortController()
    const opening = runtime.openFilesSftp('build-01', controller.signal, digest)
    await opened.promise
    controller.abort()
    release.resolve()
    await expect(opening).rejects.toThrow()
    await expect.poll(() => fixture.filesDispose(), { timeout: 2_000, interval: 10 }).toBe(1)
    expect(fixture.filesOperations).toEqual([])
    expect(fixture.calls.filter(call => call === 'files.dispose')).toHaveLength(1)
    await runtime.disposeAll()
  })

})

it('binds the private adapter to the guest manifest, Files, transfer and single-use confined Helper tickets', async () => {
  const { bindGuest, guestChannel } = await import('../packages/adapters/src/internal/wsl-channel.ts')
  const { guestFiles } = await import('../packages/adapters/src/internal/wsl-files.ts')
  const { guestHelper } = await import('../packages/adapters/src/internal/wsl-helper.ts')
  const { SFTP_OPEN_FLAGS } = await import('../packages/adapters/src/internal/ssh-sftp.ts')
  const endpoints = pair()
  const fixture = fakeManager(JSON.stringify({ real: '/workspace', isDirectory: true, dev: '1', ino: '2' }))
  const personal = personalFixture()
  const manager = fixture.manager
  const helper = await manager.open()
  Object.assign(helper, { generation: randomUUID(), hello: { workspace: '/workspace', platform: 'linux', protocol: 3 } })
  Object.assign(fixture.filesSftp, { generation: randomUUID() })
  Object.assign(await manager.openTransferSftp(), {
    generation: randomUUID(), version: { version: 3, extensions: { 'hardlink@openssh.com': '1', 'fsync@openssh.com': '1' } },
  })
  let expected = ''
  const server = serveWslBridge(endpoints.server.input, endpoints.server.output, async raw => {
    const { manifest, digest } = raw as { manifest: string; digest: string }
    const parsed = parseDeploymentManifest(manifest, '<private>', { personal: true, windowsPrimary: true })
    expect(parsed.digest).toBe(digest)
    manager.deployment = parsed.manifest
    expected = environmentDigest(parsed.manifest.environments[0]!)
    return manager as never
  }, personal.management as never)
  const peer = new SshRpcPeer(endpoints.client.input, endpoints.client.output, BRIDGE_MAX_FRAME, BRIDGE_MAX_REQUESTS)
  const channel = guestChannel(peer as never, () => true, () => peer.close())
  const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 10000 }
  const endpoint = {
    environmentId: 'build-01', namespace: 'build-01', rootId: 'root', path: '/workspace', primary: 'C:\\workspace',
    connectionId: 'conn', configVersion: 'cfg-1', origin: { session: 'session-1' }, alias: 'alpha',
    host: 'host.example', port: 22, user: 'alice', platform: 'linux' as const, hostKey: personal.identityResult.fingerprint,
    actions: ['read', 'write'], transfer: { maxBytes: 65536, timeoutMs: 10000 },
    nodePath: '/usr/bin/node', helperPath: '/opt/helper.js',
    helper: { protocol: 3, integrity: 2 as const, sha256: 'a'.repeat(64) as never, treeSha256: 'b'.repeat(64) as never },
  }
  try {
    const digest = await bindGuest(channel, identity, budget, endpoint)
    expect(digest).toBe(expected)
    const files = await guestFiles(channel, endpoint, digest, budget)
    expect(await files.listBound('/workspace')).toEqual([{ name: 'entry.txt', dir: false }])
    const handle = await files.open('/workspace/entry.txt', SFTP_OPEN_FLAGS.READ, 0, budget)
    expect(await files.read(handle, 0n, 3, budget)).toEqual(Buffer.from('abc'))
    await files.closeHandle(handle, budget)
    const stage = await files.open('/workspace/tmp', SFTP_OPEN_FLAGS.WRITE | SFTP_OPEN_FLAGS.CREAT | SFTP_OPEN_FLAGS.EXCL, 0o600, budget)
    await files.write(stage, 0n, Buffer.from('test'), budget)
    await files.fsync(stage, budget)
    await files.closeHandle(stage, budget)
    expect(fixture.data.get('handle')?.toString()).toBe('test')
    const session = await guestHelper(channel, endpoint, digest, budget)
    expect(await session.probe('/workspace', budget)).toMatchObject({ ok: true, value: { value: '1:2' } })
    const proof = await session.confine(['/bin/true'], policy, budget.signal)
    const request = { ...endpoint, argv: proof.argv, callId: randomUUID() as never, cwdRelative: '.', timeoutMs: 3000, policy: digest }
    const child = await session.spawn(request, budget)
    expect(child.ok).toBe(true)
    if (child.ok) {
      expect(await child.value.exited).toMatchObject({ ok: true, value: { exitCode: 0 } })
      await child.value.dispose()
    }
    expect(await session.spawn(request, budget)).toMatchObject({ ok: false })
    await session.dispose()
    expect(session.currentGeneration()).toBe('')
  } finally {
    channel.close()
    server.peer.close()
    endpoints.client.close()
  }
})
