/** W4 production admission opening: B and C admit independently only after their own evidence chain completes. */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeWslRuntime } from '../src/remote/initiator/wsl-runtime.ts'
import type { WslRuntimePaths } from '../src/remote/initiator/windows-selection.ts'
import type { WindowsInitiatorIdentity } from '../src/remote/initiator/identity.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Policy from '@deepseek-ai/dsh-sandbox-policy'
import { loadPersonalConfig, savePersonalConfig, type PersonalConfig } from '../src/remote/personal/config.ts'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { bindingDigest } from '../src/remote/manifest.ts'
import { findBinding } from '../src/remote/records.ts'
import { primaryKey } from '../src/roots.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'
import { recordWindowsKnownHost, renderWindowsSshConfig, windowsManagedIncludeLine } from '../src/remote/personal/windows-ssh-files.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { windowsOpenSshCommands } from '../src/remote/initiator/windows-openssh.ts'
import { createHash } from 'node:crypto'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'
import { mountRegistryStack, type RegistryStack } from './support/registry-stack.ts'
import { SessionStore as Sessions, createTestSession } from './support/session.ts'
const openSshExec = vi.hoisted(() => ({
  handler: undefined as undefined | ((file: string, args: readonly string[], input: string | undefined) => { stdout: string; stderr: string; error: Error | null } | undefined),
  calls: [] as { file: string; args: string[]; input: string | undefined }[],
}))
const mockedHome = vi.hoisted(() => ({ value: '' }))

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFile: (file: string, args: readonly string[], options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      const lower = file.toLowerCase()
      const verification = (lower.endsWith('\\ssh.exe') && args.includes('-G'))
        || (lower.endsWith('\\ssh-keygen.exe') && (args[0] === '-F' || args[0] === '-lf'))
      if (openSshExec.handler === undefined || !verification) return actual.execFile(file, args, options as never, callback as never)
      let input: string | undefined
      const child = {
        stdin: {
          on: () => child,
          end: (value?: string) => { input = value },
        },
      }
      queueMicrotask(() => {
        openSshExec.calls.push({ file, args: [...args], input })
        const result = openSshExec.handler!(file, args, input)
        if (result === undefined) callback(new Error('unhandled mocked OpenSSH verification'), '', '')
        else callback(result.error, result.stdout, result.stderr)
      })
      return child
    },
  }
})

vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => mockedHome.value === '' ? actual.homedir() : mockedHome.value }
})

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
  openSshExec.handler = undefined
  openSshExec.calls.length = 0
  mockedHome.value = ''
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

const managedHostKeyMaterial = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 7)])
const managedHostKeyLine = `managed.internal ssh-ed25519 ${managedHostKeyMaterial.toString('base64')}`
const managedHostFingerprint = `SHA256:${createHash('sha256').update(managedHostKeyMaterial).digest('base64').replace(/=+$/u, '')}`

/** Replace the synthetic managed id with a real protected generated key and exact derived files. */
const materializeManaged = async (host: { personalPath: string; credentialRoot: string }, initiator: WindowsInitiatorIdentity): Promise<string> => {
  const store = new WindowsCredentialStore(host.credentialRoot)
  const generated = await store.generate('admission managed key')
  const config = await loadPersonalConfig(host.personalPath)
  const next: PersonalConfig = {
    ...config,
    revision: config.revision + 1,
    environments: config.environments.map(environment => environment.environmentId === 'managed-box'
      ? { ...environment, credential: { kind: 'managed', credentialId: generated.id }, hostKey: managedHostFingerprint }
      : environment),
  }
  await savePersonalConfig(host.personalPath, next, config.revision, undefined, initiator)
  recordWindowsKnownHost(host.credentialRoot, 'managed.internal', 22, [managedHostKeyLine])
  renderWindowsSshConfig(next, host.credentialRoot)
  return generated.id
}

const seedBUserInclude = (credentialRoot: string): string => {
  const home = join(tmp(), 'home')
  mkdirSync(home)
  const config = join(home, '.ssh', 'config')
  const files = openWindowsPersonalFiles(config, true)
  try { files.writeBytes(config, Buffer.from(`${windowsManagedIncludeLine(credentialRoot)}\n`)) }
  finally { files.close() }
  mockedHome.value = home
  return home
}

const effectiveManagedG = (credentialRoot: string, keyId: string, extraIdentity = false, proxyCommand = 'none'): string => {
  const key = join(credentialRoot, 'keys', keyId)
  const knownHosts = join(credentialRoot, 'known_hosts').replaceAll('\\', '/')
  return [
    'user builder',
    'hostname managed.internal',
    'port 22',
    `identityfile ${key}`,
    ...(extraIdentity ? [`identityfile ${key}-second`] : []),
    'identitiesonly yes',
    'identityagent none',
    `userknownhostsfile ${knownHosts}`,
    'globalknownhostsfile none',
    'stricthostkeychecking yes',
    'forwardagent no',
    'batchmode yes',
    'updatehostkeys no',
    'knownhostscommand none',
    'verifyhostkeydns no',
    'permitlocalcommand no',
    'remotecommand none',
    'passwordauthentication no',
    'kbdinteractiveauthentication no',
    `proxycommand ${proxyCommand}`,
    'proxyjump none',
    'hostkeyalias none',
    'canonicalizehostname false',
    '',
  ].join('\n')
}

const installOpenSshProofHandler = (credentialRoot: string, keyId: string, options: { extraIdentity?: boolean; proxyCommand?: string } = {}): void => {
  openSshExec.handler = (file, args) => {
    if (file.toLowerCase().endsWith('\\ssh.exe') && args.includes('-G')) {
      return { stdout: effectiveManagedG(credentialRoot, keyId, options.extraIdentity === true, options.proxyCommand ?? 'none'), stderr: '', error: null }
    }
    if (file.toLowerCase().endsWith('\\ssh-keygen.exe') && args[0] === '-F') return { stdout: `${managedHostKeyLine}\n`, stderr: '', error: null }
    if (file.toLowerCase().endsWith('\\ssh-keygen.exe') && args[0] === '-lf') return { stdout: `256 ${managedHostFingerprint} fixture (ED25519)\n`, stderr: '', error: null }
    return undefined
  }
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
      session: createTestSession(owner.ctx, SessionId('managed-admission'), { meta: { cwd: fixture.workspace } }),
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
      session: createTestSession(owner.ctx, SessionId(`admission-${++sequence}`), { meta: { cwd: fixture.workspace } }),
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
  it('C admits a protected managed environment through owner and follower proof, then refuses the same grant when proof stops', async context => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('native Windows OpenSSH keygen is unavailable')
    const host = await personal(true)
    const identity = wslIdentity('Ubuntu 24.04')
    await materializeManaged(host, identity)
    await saveWindowsInitiatorSelection(host.personalPath, 0, { kind: 'wsl', distribution: identity.distribution })
    const ownerBridge = fakeWsl()
    const followerBridge = fakeWsl()
    const attachProof = (backend: ReturnType<typeof fakeWsl>) => {
      const state = { enabled: true, stamp: 'f'.repeat(64), blocker: undefined as Promise<void> | undefined }
      const proveLink = vi.fn(async (input: unknown, operation: { assertCurrent(): void }) => {
        operation.assertCurrent()
        expect(input).toMatchObject({ toolEnvironmentId: 'managed-box', environmentIds: ['managed-box'] })
        expect(JSON.stringify(input)).not.toContain('private-key')
        await state.blocker
        return state.enabled ? state.stamp : undefined
      })
      ;(backend.runtime as unknown as { personalManagement: unknown }).personalManagement = { proveLink }
      return {
        proveLink,
        disable: () => { state.enabled = false },
        enable: () => { state.enabled = true },
        setStamp: (stamp: string) => { state.stamp = stamp },
        hold: () => {
          const gate = Promise.withResolvers<void>()
          state.blocker = gate.promise
          return () => { state.blocker = undefined; gate.resolve() }
        },
      }
    }
    const ownerProof = attachProof(ownerBridge)
    const followerProof = attachProof(followerBridge)
    const paths = { [identity.distribution]: { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
    const owner = await mount(host, { wslRuntimePaths: paths, wslFactory: ownerBridge.factory as never, sessionPolicy: true })
    const follower = await mount(host, { wslRuntimePaths: paths, wslFactory: followerBridge.factory as never, sessionPolicy: true })
    await until(() => owner.registry.remoteStatus.state === 'ready', 'the C owner to become ready')
    await follower.registry.refreshRemotePersonal()
    await until(() => follower.registry.remoteStatus.state === 'ready', 'the C follower to become ready')

    const ref = { environmentId: 'managed-box', rootId: 'managed' }
    const verify = vi.fn(async () => ({ platform: 'linux' as const, target: { kind: 'path' as const, value: '/srv/managed' } }))
    owner.registry.setRemoteEndpointVerifier({ verify })
    await expect(owner.registry.addRemote(fixture.workspace, ref)).resolves.toMatchObject({ grants: [{ environmentId: 'managed-box', state: 'registered' }] })
    expect(ownerProof.proveLink).toHaveBeenCalled()
    const operation = (stack: RegistryStack, name: string) => ({
      session: createTestSession(stack.ctx, SessionId(name), { meta: { cwd: fixture.workspace } }),
      toolName: 'remote_probe', purpose: 'read' as const, endpoints: [ref],
    })
    const ownerBody = vi.fn(() => 'owner-admitted')
    const followerBody = vi.fn(() => 'follower-admitted')
    await expect(owner.registry.withRemoteOperation(operation(owner, 'managed-owner'), ownerBody)).resolves.toBe('owner-admitted')
    await expect(follower.registry.withRemoteOperation(operation(follower, 'managed-follower'), followerBody)).resolves.toBe('follower-admitted')
    expect(ownerBody).toHaveBeenCalledTimes(1)
    expect(followerBody).toHaveBeenCalledTimes(1)
    const filesSession = operation(follower, 'managed-files').session
    const filesBody = vi.fn(() => 'files-admitted')
    await expect(follower.registry.withRemoteFilesRead(filesSession.id, ref, filesBody)).resolves.toBe('files-admitted')
    expect(filesBody).toHaveBeenCalledTimes(1)

    ownerProof.disable()
    followerProof.disable()
    const refusedOwnerBody = vi.fn(() => 'must-not-run')
    const refusedFollowerBody = vi.fn(() => 'must-not-run')
    await expect(owner.registry.withRemoteOperation(operation(owner, 'managed-owner-refused'), refusedOwnerBody)).rejects.toMatchObject({ code: 'ssh-config-not-linked' })
    await expect(follower.registry.withRemoteOperation(operation(follower, 'managed-follower-refused'), refusedFollowerBody)).rejects.toMatchObject({ code: 'ssh-config-not-linked' })
    expect(refusedOwnerBody).not.toHaveBeenCalled()
    expect(refusedFollowerBody).not.toHaveBeenCalled()
    const refusedFilesBody = vi.fn(() => 'must-not-run')
    await expect(follower.registry.withRemoteFilesRead(filesSession.id, ref, refusedFilesBody)).rejects.toMatchObject({ code: 'ssh-config-not-linked' })
    expect(refusedFilesBody).not.toHaveBeenCalled()
    expect(verify).toHaveBeenCalledTimes(1)

    ownerProof.enable()
    followerProof.enable()
    followerProof.setStamp('0'.repeat(64))
    const mismatchedBody = vi.fn(() => 'must-not-run')
    await expect(follower.registry.withRemoteOperation(operation(follower, 'managed-follower-mismatched-stamp'), mismatchedBody)).rejects.toMatchObject({ code: 'config-digest-mismatch' })
    expect(mismatchedBody).not.toHaveBeenCalled()

    followerProof.setStamp('f'.repeat(64))
    const release = followerProof.hold()
    const proofCalls = followerProof.proveLink.mock.calls.length
    const staleBody = vi.fn(() => 'must-not-run')
    const staleAttempt = follower.registry.withRemoteOperation(operation(follower, 'managed-follower-stale-grant'), staleBody)
    await until(() => followerProof.proveLink.mock.calls.length > proofCalls, 'the follower proof to start')
    await owner.registry.removeRemote(fixture.workspace, ref)
    release()
    await expect(staleAttempt).rejects.toMatchObject({ code: 'endpoint-not-registered' })
    expect(staleBody).not.toHaveBeenCalled()
  })

  it('C registration refuses without persisting a grant when protected config changes during endpoint verification', async context => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('native Windows OpenSSH keygen is unavailable')
    const host = await personal(true)
    const identity = wslIdentity('Ubuntu 24.04')
    await materializeManaged(host, identity)
    await saveWindowsInitiatorSelection(host.personalPath, 0, { kind: 'wsl', distribution: identity.distribution })
    const ownerBridge = fakeWsl()
    ;(ownerBridge.runtime as unknown as { personalManagement: unknown }).personalManagement = {
      proveLink: vi.fn(async (_input: unknown, operation: { assertCurrent(): void }) => {
        operation.assertCurrent()
        return 'e'.repeat(64)
      }),
    }
    const paths = { [identity.distribution]: { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
    const owner = await mount(host, { wslRuntimePaths: paths, wslFactory: ownerBridge.factory as never })
    await until(() => owner.registry.remoteStatus.state === 'ready', 'the C owner to become ready')
    const verify = vi.fn(async () => {
      const current = await loadPersonalConfig(host.personalPath)
      await savePersonalConfig(host.personalPath, {
        ...current,
        revision: current.revision + 1,
        environments: current.environments.map(environment => environment.environmentId === 'dev-box'
          ? { ...environment, credential: { kind: 'ssh-config' as const, alias: 'changed-during-proof' } }
          : environment),
      }, current.revision, undefined, identity)
      return { platform: 'linux' as const, target: { kind: 'path' as const, value: '/srv/managed' } }
    })
    owner.registry.setRemoteEndpointVerifier({ verify })
    const ref = { environmentId: 'managed-box', rootId: 'managed' }
    await expect(owner.registry.addRemote(fixture.workspace, ref)).rejects.toMatchObject({ code: 'config-digest-mismatch' })
    const plane = (owner.registry as unknown as { remotePlane: { table?: { get(key: string): { grants: unknown[] } | undefined } } }).remotePlane
    expect(plane.table?.get(primaryKey(fixture.workspace))?.grants ?? []).toEqual([])
  })

  it('B admits a managed environment only through the protected user Include and exact effective identity', async context => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('native Windows OpenSSH keygen is unavailable')
    const host = await personal(true)
    const keyId = await materializeManaged(host, B)
    seedBUserInclude(host.credentialRoot)
    installOpenSshProofHandler(host.credentialRoot, keyId)
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const backend = fakeB()
    const owner = await mount(host, { bFactory: backend.factory as never, sessionPolicy: true })
    await until(() => owner.registry.remoteStatus.state === 'ready', 'the B owner to become ready')
    const ref = { environmentId: 'managed-box', rootId: 'managed' }
    const verify = vi.fn(async () => ({ platform: 'linux' as const, target: { kind: 'path' as const, value: '/srv/managed' } }))
    owner.registry.setRemoteEndpointVerifier({ verify })
    await expect(owner.registry.addRemote(fixture.workspace, ref)).resolves.toMatchObject({ grants: [{ environmentId: 'managed-box', state: 'registered' }] })
    expect(openSshExec.calls.some(call => call.file.toLowerCase().endsWith('\\ssh.exe') && call.args.includes('-G'))).toBe(true)
    expect(openSshExec.calls.filter(call => call.file.toLowerCase().endsWith('\\ssh.exe')).every(call => call.args.includes('-G'))).toBe(true)
    const body = vi.fn(() => 'admitted')
    await expect(owner.registry.withRemoteOperation({
      session: createTestSession(owner.ctx, SessionId('managed-b-admission'), { meta: { cwd: fixture.workspace } }),
      toolName: 'remote_probe', purpose: 'read', endpoints: [ref],
    }, body)).resolves.toBe('admitted')
    expect(body).toHaveBeenCalledTimes(1)
  })

  it('B refuses a protected key swap that lands during endpoint verification and persists no grant', async context => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('native Windows OpenSSH keygen is unavailable')
    const host = await personal(true)
    const keyId = await materializeManaged(host, B)
    seedBUserInclude(host.credentialRoot)
    installOpenSshProofHandler(host.credentialRoot, keyId)
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host, { bFactory: fakeB().factory as never })
    await until(() => owner.registry.remoteStatus.state === 'ready', 'the B owner to become ready')
    const verify = vi.fn(async () => {
      const keyPath = join(host.credentialRoot, 'keys', keyId)
      const files = openWindowsPersonalFiles(keyPath)
      try { files.writeBytes(keyPath, Buffer.from('swapped-during-verification')) }
      finally { files.close() }
      return { platform: 'linux' as const, target: { kind: 'path' as const, value: '/srv/managed' } }
    })
    owner.registry.setRemoteEndpointVerifier({ verify })
    const ref = { environmentId: 'managed-box', rootId: 'managed' }
    await expect(owner.registry.addRemote(fixture.workspace, ref)).rejects.toMatchObject({ code: 'ssh-config-not-linked' })
    const plane = (owner.registry as unknown as { remotePlane: { table?: { get(key: string): { grants: unknown[] } | undefined } } }).remotePlane
    expect(plane.table?.get(primaryKey(fixture.workspace))?.grants ?? []).toEqual([])
  })

  it('B refuses unsafe effective OpenSSH output before endpoint verification', async context => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('native Windows OpenSSH keygen is unavailable')
    for (const unsafe of [{ extraIdentity: true }, { proxyCommand: 'proxy.internal' }] as const) {
      const host = await personal(true)
      const keyId = await materializeManaged(host, B)
      seedBUserInclude(host.credentialRoot)
      installOpenSshProofHandler(host.credentialRoot, keyId, unsafe)
      await saveWindowsInitiatorSelection(host.personalPath, 0, B)
      const owner = await mount(host, { bFactory: fakeB().factory as never })
      await until(() => owner.registry.remoteStatus.state === 'ready', 'the B owner to become ready')
      const verify = vi.fn(async () => ({ platform: 'linux' as const, target: { kind: 'path' as const, value: '/srv/managed' } }))
      owner.registry.setRemoteEndpointVerifier({ verify })
      await expect(owner.registry.addRemote(fixture.workspace, { environmentId: 'managed-box', rootId: 'managed' })).rejects.toMatchObject({ code: 'ssh-config-not-linked' })
      expect(verify).not.toHaveBeenCalled()
      await owner.dispose()
      stacks.splice(stacks.indexOf(owner), 1)
    }
  })

  it('C registration refuses a same-value initiator selection ABA during endpoint verification', async context => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('native Windows OpenSSH keygen is unavailable')
    const host = await personal(true)
    const identity = wslIdentity('Ubuntu 24.04')
    await materializeManaged(host, identity)
    const selection = { kind: 'wsl' as const, distribution: identity.distribution }
    await saveWindowsInitiatorSelection(host.personalPath, 0, selection)
    const ownerBridge = fakeWsl()
    ;(ownerBridge.runtime as unknown as { personalManagement: unknown }).personalManagement = {
      proveLink: vi.fn(async (_input: unknown, operation: { assertCurrent(): void }) => {
        operation.assertCurrent()
        return 'd'.repeat(64)
      }),
    }
    const paths = { [identity.distribution]: { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
    const owner = await mount(host, { wslRuntimePaths: paths, wslFactory: ownerBridge.factory as never })
    await until(() => owner.registry.remoteStatus.state === 'ready', 'the C owner to become ready')
    const verify = vi.fn(async () => {
      await saveWindowsInitiatorSelection(host.personalPath, 1, selection)
      return { platform: 'linux' as const, target: { kind: 'path' as const, value: '/srv/managed' } }
    })
    owner.registry.setRemoteEndpointVerifier({ verify })
    await expect(owner.registry.addRemote(fixture.workspace, { environmentId: 'managed-box', rootId: 'managed' })).rejects.toMatchObject({ code: 'config-digest-mismatch' })
    const plane = (owner.registry as unknown as { remotePlane: { table?: { get(key: string): { grants: unknown[] } | undefined } } }).remotePlane
    expect(plane.table?.get(primaryKey(fixture.workspace))?.grants ?? []).toEqual([])
  })

})
