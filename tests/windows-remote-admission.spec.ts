/** W4 production admission opening: B and C admit independently only after their own evidence chain completes. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeWslRuntime } from '../src/remote/initiator/wsl-runtime.ts'
import type { WslRuntimePaths } from '../src/remote/initiator/windows-selection.ts'
import type { WindowsInitiatorIdentity } from '../src/remote/initiator/identity.ts'
import { savePersonalConfig, type PersonalConfig } from '../src/remote/personal/config.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'
import { mountRegistryStack, type RegistryStack } from './support/registry-stack.ts'

vi.mock('../src/remote/initiator/wsl-runtime.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../src/remote/initiator/wsl-runtime.ts')>()
  return { ...real, probeWslRuntime: vi.fn() }
})
const probe = vi.mocked(probeWslRuntime)

const B = { kind: 'windows-openssh' as const }
const wslIdentity = (distribution: string): WindowsInitiatorIdentity => ({ kind: 'wsl', distribution, user: 'wsluser' })
const bridgePin = { id: 'a'.repeat(32), treeSha256: 'b'.repeat(64) }
const wslFacts = (distribution: string) => ({
  identity: wslIdentity(distribution), arch: 'x64', uid: 1000, home: '/home/wsluser',
  node: '/opt/node-v24/bin/node', version: 'v24.22.3', ssh: '/opt/ssh/bin/ssh', sshVersion: 'OpenSSH_9.9', kernel: '6.6.0-microsoft-standard-WSL2',
})

let fixture: FixtureWorkspace
let stacks: RegistryStack[]
let dirs: string[]

beforeEach(() => {
  fixture = createFixtureWorkspace('windows-remote-admission')
  stacks = []
  dirs = []
  probe.mockReset()
  probe.mockImplementation(async selection => wslFacts(selection.distribution) as never)
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const stack of stacks.reverse()) await stack.dispose()
  fixture.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-winadmit-')); dirs.push(dir); return dir }

const personal = async (): Promise<{ personalPath: string; credentialRoot: string }> => {
  const root = tmp()
  const personalPath = join(root, 'private', 'remote-personal.json')
  const credentialRoot = join(root, 'cred')
  const config: PersonalConfig = {
    schemaVersion: 2,
    revision: 1,
    environments: [{
      environmentId: 'dev-box', platform: 'linux',
      endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
      credential: { kind: 'ssh-config', alias: 'devbox' },
      hostKey: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', helper: null,
    }],
    bindings: [{ primary: fixture.workspace, environmentId: 'dev-box', rootId: 'app', path: '/srv/app', actions: ['read', 'write', 'exec'] }],
  }
  await savePersonalConfig(personalPath, config, 0, undefined, B)
  return { personalPath, credentialRoot }
}

const fakeRuntime = () => {
  let eligible = false
  let onLoss: (() => void) | undefined
  const runtime = {
    get capability() { return eligible ? { eligible: true } : { eligible: false, reason: 'test-not-ready' } },
    rebind: vi.fn(async (manifest: unknown) => { eligible = manifest !== undefined }),
    retireInitiator: vi.fn(() => { eligible = false }),
    disposeAll: vi.fn(async () => {}),
  }
  const lose = (): void => { eligible = false; onLoss?.() }
  return { runtime, lose, noteLoss: (fn: () => void) => { onLoss = fn } }
}

const fakeB = () => {
  const backing = fakeRuntime()
  const factory = vi.fn(() => ({ kind: 'windows-openssh' as const, runtime: backing.runtime as never }))
  return { ...backing, factory }
}

const fakeWsl = () => {
  const backing = fakeRuntime()
  const factory = vi.fn((options: { onLoss?: () => void }) => {
    backing.noteLoss(() => options.onLoss?.())
    return { kind: 'wsl' as const, runtime: backing.runtime as never }
  })
  return { ...backing, factory }
}

const mount = async (
  host: { personalPath: string; credentialRoot: string },
  options: {
    enabled?: boolean
    wslRuntimePaths?: Record<string, WslRuntimePaths>
    wslFactory?: typeof import('../src/remote/initiator/wsl-bridge-runtime.ts').createWslInitiator
    bFactory?: typeof import('../src/remote/initiator/windows-openssh-runtime.ts').createWindowsOpenSshInitiator
  } = {},
): Promise<RegistryStack> => {
  const stack = await mountRegistryStack(join(fixture.base, 'store'), {
    remoteEnvironments: {
      enabled: options.enabled ?? true, personalPath: host.personalPath, credentialRoot: host.credentialRoot,
      ...(options.wslRuntimePaths === undefined ? {} : { wslRuntimePaths: options.wslRuntimePaths }),
    },
  }, {
    ...(options.wslFactory === undefined ? {} : { wslInitiatorFactoryForTesting: options.wslFactory }),
    ...(options.bFactory === undefined ? {} : { windowsOpenSshFactoryForTesting: options.bFactory }),
  })
  stacks.push(stack)
  return stack
}

const grantTable = (stack: RegistryStack): unknown => (stack.registry as unknown as { remotePlane: { table?: unknown } }).remotePlane.table

const until = async (read: () => boolean, label: string, timeoutMs = 10_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (read()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${label}`)
}

describe.skipIf(process.platform !== 'win32')('Windows SSH production admission opening', () => {
  it('B admits owner and follower remote reads only after construction, binding, protected re-reads, and hello', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const ownerBackend = fakeB()
    const followerBackend = fakeB()
    const owner = await mount(host, { bFactory: ownerBackend.factory as never })
    const follower = await mount(host, { bFactory: followerBackend.factory as never })

    await until(() => owner.registry.remoteStatus.state === 'ready', 'the B owner to become ready')
    await follower.registry.refreshRemotePersonal()
    await until(() => follower.registry.remoteStatus.state === 'ready', 'the B follower to become ready')
    expect(ownerBackend.factory).toHaveBeenCalledTimes(1)
    expect(followerBackend.factory).toHaveBeenCalledTimes(1)
    expect(ownerBackend.runtime.rebind).toHaveBeenCalledTimes(1)
    expect(followerBackend.runtime.rebind).toHaveBeenCalledTimes(1)
    expect(owner.registry.remoteWindowsOpenSshInitiatorRuntime).toBe(ownerBackend.runtime)
    expect(follower.registry.remoteWindowsOpenSshInitiatorRuntime).toBe(followerBackend.runtime)
    expect(follower.registry.remoteManifestDigest).toBe(owner.registry.remoteManifestDigest)
    expect(follower.registry.epoch).toBe(owner.registry.epoch)
    expect((owner.registry as never as { remotePlane: { table?: unknown } }).remotePlane.table).toBeDefined()

    await expect(owner.registry.remoteList(fixture.workspace)).resolves.toMatchObject({ grants: [], manifestDigest: owner.registry.remoteManifestDigest })
    await expect(follower.registry.remoteList(fixture.workspace)).resolves.toMatchObject({ grants: [], manifestDigest: owner.registry.remoteManifestDigest })
  })

  it('B fails closed when the protected selection moves during runtime binding', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, null)
    const gate = Promise.withResolvers<void>()
    let eligible = false
    const runtime = {
      get capability() { return eligible ? { eligible: true } : { eligible: false, reason: 'test-not-ready' } },
      rebind: vi.fn(async (manifest: unknown) => { await gate.promise; eligible = manifest !== undefined }),
      retireInitiator: vi.fn(() => { eligible = false }),
      disposeAll: vi.fn(async () => {}),
    }
    const factory = vi.fn(() => ({ kind: 'windows-openssh' as const, runtime: runtime as never }))
    const owner = await mount(host, { bFactory: factory as never })
    expect(owner.registry.remoteStatus).toMatchObject({ state: 'platform-deferred', code: 'windows-initiator-unset' })

    await saveWindowsInitiatorSelection(host.personalPath, 1, B)
    const refresh = owner.registry.refreshRemotePersonal()
    await until(() => runtime.rebind.mock.calls.length === 1, 'the B runtime bind to start')
    await saveWindowsInitiatorSelection(host.personalPath, 2, null)
    gate.resolve()
    await refresh

    expect(owner.registry.remoteStatus).toMatchObject({ state: 'platform-deferred', code: 'personal-config-conflict' })
    expect(owner.registry.remoteManifest).toBeUndefined()
    expect(owner.registry.remoteManifestDigest).toBeUndefined()
    expect(owner.registry.remoteWindowsOpenSshInitiatorRuntime).toBeUndefined()
    expect(runtime.retireInitiator).toHaveBeenCalled()
    await expect(owner.registry.remoteList(fixture.workspace)).rejects.toMatchObject({ code: 'remote-unavailable' })
  })

  it('C admits independently of B after the Bridge ACK, and loss closes both authority shapes without redial', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    const ownerBridge = fakeWsl()
    const followerBridge = fakeWsl()
    const paths = { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
    const owner = await mount(host, { wslRuntimePaths: paths, wslFactory: ownerBridge.factory as never, bFactory: fakeB().factory as never })
    const follower = await mount(host, { wslRuntimePaths: paths, wslFactory: followerBridge.factory as never, bFactory: fakeB().factory as never })

    await until(() => owner.registry.remoteStatus.state === 'ready', 'the C owner to become ready')
    await follower.registry.refreshRemotePersonal()
    await until(() => follower.registry.remoteStatus.state === 'ready', 'the C follower to become ready')
    expect(ownerBridge.runtime.rebind).toHaveBeenCalledTimes(1)
    expect(followerBridge.runtime.rebind).toHaveBeenCalledTimes(1)
    expect(owner.registry.remoteWslInitiatorRuntime).toBe(ownerBridge.runtime)
    expect(follower.registry.remoteWslInitiatorRuntime).toBe(followerBridge.runtime)
    await expect(owner.registry.remoteList(fixture.workspace)).resolves.toMatchObject({ grants: [], manifestDigest: owner.registry.remoteManifestDigest })
    await expect(follower.registry.remoteList(fixture.workspace)).resolves.toMatchObject({ grants: [], manifestDigest: owner.registry.remoteManifestDigest })

    ownerBridge.lose()
    expect(owner.registry.remoteStatus).toMatchObject({ state: 'platform-deferred', code: 'windows-initiator-runtime-unavailable' })
    expect(owner.registry.remoteManifestDigest).toBeUndefined()
    const factoryCalls = ownerBridge.factory.mock.calls.length
    await expect(owner.registry.withRemoteOperation({ session: undefined, toolName: 'remote_bash', purpose: 'exec', endpoints: [] }, () => { throw new Error('admitted') }))
      .rejects.toMatchObject({ code: 'remote-unavailable' })
    expect(ownerBridge.factory).toHaveBeenCalledTimes(factoryCalls)
  })

  it('does not open the owner grant table when a live enable is still binding its first runtime', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const gate = Promise.withResolvers<void>()
    const backend = fakeB()
    backend.runtime.rebind.mockImplementationOnce(async manifest => {
      await gate.promise
      await backend.runtime.rebind(manifest)
    })
    const owner = await mount(host, { enabled: false, bFactory: backend.factory as never })
    const enabling = owner.registry.configureRemote({ enabled: true, mode: 'personal' })
    try {
      await until(() => backend.runtime.rebind.mock.calls.length === 1, 'the first runtime binding to wait')
      expect(owner.registry.remoteStatus).toMatchObject({ state: 'platform-deferred', code: 'windows-initiator-resolving' })
      expect(grantTable(owner)).toBeUndefined()
    } finally {
      gate.resolve()
      await enabling
    }
    expect(owner.registry.remoteStatus.state).toBe('ready')
    expect(grantTable(owner)).toBeDefined()
  })

  it('refuses a follower whose independently ACKed WSL deployment does not match the owner', async () => {
    const host = await personal()
    const distribution = 'Ubuntu 24.04'
    await saveWindowsInitiatorSelection(host.personalPath, 0, { kind: 'wsl', distribution })
    const row = { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin }
    const owner = await mount(host, { wslRuntimePaths: { [distribution]: row }, wslFactory: fakeWsl().factory as never })
    const follower = await mount(host, { wslRuntimePaths: { [distribution]: { ...row, bridge: { ...bridgePin, id: 'c'.repeat(32) } } }, wslFactory: fakeWsl().factory as never })
    await follower.registry.refreshRemotePersonal()
    expect(owner.registry.remoteStatus.state).toBe('ready')
    expect(follower.registry.remoteWslInitiatorRuntime?.capability.eligible).toBe(true)
    expect(follower.registry.remoteManifestDigest).toBe(owner.registry.remoteManifestDigest)
    expect(follower.registry.epoch).toBe(owner.registry.epoch)
    expect(follower.registry.remoteStatus.state).toBe('config-digest-mismatch')
    expect(grantTable(follower)).toBeUndefined()
    await expect(follower.registry.remoteList(fixture.workspace)).rejects.toMatchObject({ code: 'remote-unavailable' })
  })
})
