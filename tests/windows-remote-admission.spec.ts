/** W4 production admission opening: B and C admit independently only after their own evidence chain completes. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeWslRuntime } from '../src/remote/initiator/wsl-runtime.ts'
import type { WslRuntimePaths } from '../src/remote/initiator/windows-selection.ts'
import type { WindowsInitiatorIdentity } from '../src/remote/initiator/identity.ts'
import Sessions, { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Policy from '@deepseek-ai/dsh-sandbox-policy'
import { savePersonalConfig, type PersonalConfig } from '../src/remote/personal/config.ts'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { bindingDigest } from '../src/remote/manifest.ts'
import { findBinding } from '../src/remote/records.ts'
import { primaryKey } from '../src/roots.ts'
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

const personal = async (includeManaged = false): Promise<{ personalPath: string; credentialRoot: string }> => {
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
    }, ...(includeManaged ? [{
      environmentId: 'managed-box', platform: 'linux' as const,
      endpoint: { hostname: 'managed.internal', port: 22, user: 'builder' },
      credential: { kind: 'managed' as const, credentialId: 'aaaaaaaaaaaa' },
      hostKey: 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', helper: null,
    }] : [])],
    bindings: [
      { primary: fixture.workspace, environmentId: 'dev-box', rootId: 'app', path: '/srv/app', actions: ['read', 'write', 'exec'] },
      ...(includeManaged ? [{ primary: fixture.workspace, environmentId: 'managed-box', rootId: 'managed', path: '/srv/managed', actions: ['read', 'write', 'exec'] }] : []),
    ],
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
    sessionPolicy?: boolean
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
    ...(options.sessionPolicy === true ? {
      beforeGate: async (ctx: import('@deepseek-ai/cordis').Context) => {
        await ctx.plugin(Projections)
        await ctx.plugin(Sessions)
        await ctx.plugin(Policy, { mode: 'workspace-write', workspaceRoot: fixture.workspace })
      },
    } : {}),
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


  it('blocks a managed environment before endpoint verification while an ssh-config alias still registers', async () => {
    const host = await personal(true)
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host, { bFactory: fakeB().factory as never })
    await until(() => owner.registry.remoteStatus.state === 'ready', 'the owner to become ready')
    const verify = vi.fn(async () => ({ platform: 'linux' as const, target: { kind: 'path' as const, value: '/srv/app' } }))
    owner.registry.setRemoteEndpointVerifier({ verify })

    await expect(owner.registry.addRemote(fixture.workspace, { environmentId: 'managed-box', rootId: 'managed' }))
      .rejects.toMatchObject({ code: 'ssh-config-not-linked' })
    expect(verify).not.toHaveBeenCalled()

    await expect(owner.registry.addRemote(fixture.workspace, { environmentId: 'dev-box', rootId: 'app' }))
      .resolves.toMatchObject({ grants: [{ environmentId: 'dev-box', rootId: 'app', state: 'registered' }] })
    expect(verify).toHaveBeenCalledTimes(1)
  })


  it('refuses a managed environment at commit and admission even when a pre-gate grant record exists', async () => {
    const host = await personal(true)
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host, { bFactory: fakeB().factory as never, sessionPolicy: true })
    await until(() => owner.registry.remoteStatus.state === 'ready', 'the owner to become ready')
    await owner.registry.refresh(fixture.workspace)
    const plane = (owner.registry as unknown as { remotePlane: import('../src/remote/plane.ts').RemoteControlPlane & { table?: { get(key: string): { grants: unknown[] } | undefined; put(key: string, value: unknown): Promise<void> } } }).remotePlane
    const ref = { environmentId: 'managed-box', rootId: 'managed' }
    const key = primaryKey(fixture.workspace)
    const found = findBinding(plane.manifest!, key, ref)!
    const digest = bindingDigest(found.environment, found.binding)
    const target = { kind: 'path' as const, value: '/srv/managed' }

    await expect(plane.commitAdd(key, ref, digest, target, owner.registry.epoch)).rejects.toMatchObject({ code: 'ssh-config-not-linked' })
    expect(plane.table?.get(key)?.grants ?? []).toEqual([])

    await plane.table!.put(key, {
      grants: [{
        environmentId: ref.environmentId, rootId: ref.rootId, displayPath: '/srv/managed', verifiedTarget: target,
        configVersion: plane.manifest!.configVersion, bindingDigest: digest, addedAt: new Date(0).toISOString(), grantId: '11111111-2222-4333-8444-555555555555',
      }],
    })
    await expect(owner.registry.withRemoteOperation({
      session: owner.ctx.sessions.create(SessionId('managed-admission'), { meta: { cwd: fixture.workspace } }),
      toolName: 'remote_probe', purpose: 'read', endpoints: [ref],
    }, () => 'admitted')).rejects.toMatchObject({ code: 'ssh-config-not-linked' })
  })

  it('keeps unbind, fresh rebind, withheld admission, and explicit re-registration ordered through the real management endpoint', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host, { bFactory: fakeB().factory as never, sessionPolicy: true })
    await until(() => owner.registry.remoteStatus.state === 'ready', 'the owner to become ready')
    await owner.registry.refresh(fixture.workspace)
    const verify = vi.fn(async () => ({ platform: 'linux' as const, target: { kind: 'path' as const, value: '/srv/app' } }))
    owner.registry.setRemoteEndpointVerifier({ verify })
    const ref = { environmentId: 'dev-box', rootId: 'app' }
    await owner.registry.addRemote(fixture.workspace, ref)
    let sequence = 0
    const operation = () => ({
      session: owner.ctx.sessions.create(SessionId(`admission-${++sequence}`), { meta: { cwd: fixture.workspace } }),
      toolName: 'remote_probe', purpose: 'read' as const, endpoints: [ref],
    })
    await expect(owner.registry.withRemoteOperation(operation(), () => 'admitted')).resolves.toBe('admitted')

    await handlePersonalEndpoint(undefined as never, owner.registry, fixture.workspace,
      { endpoint: 'sshBindingRemove', sessionId: 'management', revision: 1, environmentId: 'dev-box', rootId: 'app' } as never)
    expect((await owner.registry.remoteList(fixture.workspace)).grants[0]).toMatchObject({ state: 'revoked' })
    await expect(owner.registry.withRemoteOperation(operation(), () => 'admitted')).rejects.toMatchObject({ code: 'endpoint-revoked' })

    await handlePersonalEndpoint(undefined as never, owner.registry, fixture.workspace,
      { endpoint: 'sshBindingSave', sessionId: 'management', revision: 2, binding: { environmentId: 'dev-box', path: '/srv/app', actions: ['read', 'write', 'exec'] } } as never)
    expect((await owner.registry.remoteList(fixture.workspace)).grants[0]).toMatchObject({ state: 'withheld' })
    await expect(owner.registry.withRemoteOperation(operation(), () => 'admitted')).rejects.toMatchObject({ code: 'endpoint-withheld' })

    await expect(owner.registry.addRemote(fixture.workspace, ref)).resolves.toMatchObject({ grants: [{ state: 'registered' }] })
    await expect(owner.registry.withRemoteOperation(operation(), () => 'admitted')).resolves.toBe('admitted')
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
