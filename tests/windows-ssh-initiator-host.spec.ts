/**
 * The Windows effective SSH initiator on the Host (W2): the protected
 * sidecar selection resolves the published initiator identity on real NTFS
 * through the real shared store (the v1 named pipe) on the owner AND on a
 * follower — while personal writes and unimplemented backends stay refused;
 * the remote-2 pipe is transport-only. Only the WSL distribution probe is
 * mocked; platform, storage, and the personal stores are real.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Tools from '@deepseek-ai/dsh-tools'
import { readInstalledVersion, SUPPORTED_SSH_RELEASES } from '../src/compat/dsh-version.ts'
import { probeWslRuntime } from '../src/remote/initiator/wsl-runtime.ts'
import * as RemoteTools from '../src/remote/tools.ts'
import { provideReadySshProfile } from './support/ssh-profile.ts'
import { installToolExecutor, listToolDefinitions } from './support/tool-executor.ts'
import { listWindowsOpenSshDirectories, scanWindowsOpenSshHostKeys } from '../src/remote/initiator/windows-openssh-runtime.ts'
import { bindSshInitiatorRebind } from '../src/remote/initiator/contract.ts'
import type { WslRuntimePaths } from '../src/remote/initiator/windows-selection.ts'
import { windowsSystem32 } from '../src/remote/initiator/windows-openssh.ts'
import { loadPersonalConfig, savePersonalConfig, type PersonalConfig } from '../src/remote/personal/config.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { parseSshAnswer } from '../src/remote/personal-contract.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import * as windowsSshFiles from '../src/remote/personal/windows-ssh-files.ts'
import type { WindowsInitiatorIdentity } from '../src/remote/initiator/identity.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'
import { mountRegistryStack, type RegistryStack } from './support/registry-stack.ts'

vi.mock('../src/remote/initiator/wsl-runtime.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../src/remote/initiator/wsl-runtime.ts')>()
  return { ...real, probeWslRuntime: vi.fn() }
})

vi.mock('../src/remote/initiator/windows-openssh-runtime.ts', async importOriginal => {
  const real = await importOriginal<typeof import('../src/remote/initiator/windows-openssh-runtime.ts')>()
  return { ...real, listWindowsOpenSshDirectories: vi.fn(), scanWindowsOpenSshHostKeys: vi.fn() }
})
const probe = vi.mocked(probeWslRuntime)
// The remote-tools row mounts only behind the SSH capability gate, and the
// gate exists exactly from the SSH support floor onwards. Below it the row is
// absent by design, so this reconciliation case is not applicable there.
const supportsSsh = SUPPORTED_SSH_RELEASES.some(release => release === readInstalledVersion('@deepseek-ai/dsh'))

const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-wininit-')); dirs.push(dir); return dir }

const B = { kind: 'windows-openssh' as const }
const wsl = (distribution: string): WindowsInitiatorIdentity => ({ kind: 'wsl', distribution, user: 'wsluser' })

const wslFacts = (distribution: string) => ({
  identity: wsl(distribution), arch: 'x64', uid: 1000, home: '/home/wsluser',
  node: '/opt/node-v24/bin/node', version: 'v24.22.3', ssh: '/opt/ssh/bin/ssh', sshVersion: 'OpenSSH_9.9', kernel: '6.6.0-microsoft-standard-WSL2',
})
const bridgePin = { id: 'a'.repeat(32), treeSha256: 'b'.repeat(64) }

const ENV = {
  environmentId: 'dev-box',
  platform: 'linux' as const,
  endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
  credential: { kind: 'ssh-config' as const, alias: 'devbox' },
  hostKey: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  helper: null,
}
const CONFIG = (revision = 0): PersonalConfig => ({ schemaVersion: 2, revision, environments: [ENV], bindings: [] })

interface PersonalHost {
  readonly personalPath: string
  readonly credentialRoot: string
  readonly selPath: string
}

let fixture: FixtureWorkspace
let stacks: RegistryStack[]

beforeEach(() => {
  fixture = createFixtureWorkspace('windows-ssh-initiator')
  stacks = []
  probe.mockReset()
  vi.mocked(listWindowsOpenSshDirectories).mockReset()
  vi.mocked(scanWindowsOpenSshHostKeys).mockReset()
  probe.mockImplementation(async selection =>
    ({ identity: { kind: 'wsl', distribution: selection.distribution, user: 'wsluser' } }) as never)
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const stack of stacks.reverse()) await stack.dispose()
  fixture.dispose()
  // The NTFS stores outlive their stacks: dispose first, then remove.
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** One real protected personal store; returns its file paths. */
const personal = async (): Promise<PersonalHost> => {
  const root = tmp()
  const personalPath = join(root, 'private', 'remote-personal.json')
  const credentialRoot = join(root, 'cred')
  await savePersonalConfig(personalPath, CONFIG(1), 0, undefined, B)
  return { personalPath, credentialRoot, selPath: `${personalPath}.initiator.json` }
}

const mount = async (
  host: PersonalHost,
  wslRuntimePaths?: Record<string, WslRuntimePaths>,
  wslInitiatorFactoryForTesting?: typeof import('../src/remote/initiator/wsl-bridge-runtime.ts').createWslInitiator,
  windowsOpenSshFactoryForTesting?: typeof import('../src/remote/initiator/windows-openssh-runtime.ts').createWindowsOpenSshInitiator,
): Promise<RegistryStack> => {
  const stack = await mountRegistryStack(join(fixture.base, 'store'), {
    remoteEnvironments: {
      enabled: true, personalPath: host.personalPath, credentialRoot: host.credentialRoot,
      ...(wslRuntimePaths === undefined ? {} : { wslRuntimePaths }),
    },
  }, {
    ...(wslInitiatorFactoryForTesting === undefined ? {} : { wslInitiatorFactoryForTesting }),
    windowsOpenSshFactoryForTesting: windowsOpenSshFactoryForTesting ?? fakeB().factory as never,
  })
  stacks.push(stack)
  return stack
}

const deferred = (stack: RegistryStack, code: string) => {
  if (code === 'windows-initiator-runtime-wired') {
    expect(stack.registry.remoteStatus).toMatchObject({ code })
    expect(['ready', 'owner-without-remote-protocol']).toContain(stack.registry.remoteStatus.state)
    return
  }
  expect(stack.registry.remoteStatus).toMatchObject({ state: 'platform-deferred', code })
}
const fakeB = () => {
  let eligible = false
  const runtime = {
    get capability() { return eligible ? { eligible: true } : { eligible: false, reason: 'test-not-ready' } },
    rebind: vi.fn(async (manifest: unknown) => { eligible = manifest !== undefined }),
    retireInitiator: vi.fn(() => { eligible = false }),
    disposeAll: vi.fn(async () => {}),
  }
  const factory = vi.fn(() => ({ kind: 'windows-openssh' as const, runtime: runtime as never }))
  return { factory, runtime }
}

const fakeWsl = () => {
  let eligible = false
  let onLoss: (() => void) | undefined
  const runtime = {
    get capability() { return eligible ? { eligible: true } : { eligible: false, reason: 'test-not-ready' } },
    rebind: vi.fn(async (manifest: unknown) => { eligible = manifest !== undefined }),
    retireInitiator: vi.fn(() => { eligible = false }),
    disposeAll: vi.fn(async () => {}),
  }
  const factory = vi.fn((options: { onLoss?: () => void }) => {
    onLoss = options.onLoss
    return { kind: 'wsl' as const, runtime: runtime as never }
  })
  const lose = (): void => { eligible = false; onLoss?.() }
  return { factory, runtime, lose }
}


const mountC = async (personalManagement?: unknown) => {
  const host = await personal()
  await saveWindowsInitiatorSelection(host.personalPath, 0, B)
  probe.mockImplementation(async selection => wslFacts(selection.distribution) as never)
  const owned = fakeWsl()
  if (personalManagement !== undefined) (owned.runtime as { personalManagement?: unknown }).personalManagement = personalManagement
  const paths = { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
  const owner = await mount(host, paths, owned.factory as never)
  await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
  await owner.registry.refreshRemotePersonal()
  deferred(owner, 'windows-initiator-runtime-wired')
  return { host, owner, owned }
}

const managedPersonal = async (): Promise<PersonalHost> => {
  const root = tmp()
  const personalPath = join(root, 'private', 'remote-personal.json')
  const credentialRoot = join(root, 'cred')
  const config: PersonalConfig = {
    schemaVersion: 2,
    revision: 1,
    environments: [{ ...ENV, credential: { kind: 'managed', credentialId: '0123456789ab' } }],
    bindings: [],
  }
  await savePersonalConfig(personalPath, config, 0, undefined, B)
  new WindowsCredentialStore(credentialRoot)
  const metadataPath = join(credentialRoot, 'credentials.json')
  const metadata = openWindowsPersonalFiles(metadataPath)
  try {
    metadata.write(metadataPath, [{ id: '0123456789ab', label: 'fixture key', kind: 'key', createdAt: new Date(0).toISOString() }])
  } finally {
    metadata.close()
  }
  const keyPath = join(credentialRoot, 'keys', '0123456789ab')
  const keys = openWindowsPersonalFiles(keyPath)
  try { keys.writeBytes(keyPath, Buffer.from('synthetic c browse key')) }
  finally { keys.close() }
  windowsSshFiles.recordWindowsKnownHost(credentialRoot, 'build.internal', 22, [`build.internal ssh-ed25519 ${Buffer.from('fixture host key').toString('base64')}`])
  return { personalPath, credentialRoot, selPath: `${personalPath}.initiator.json` }
}

describe.skipIf(process.platform !== 'win32')('Windows effective SSH initiator', () => {
  it('shares a one-shot host-key scan across Cordis request proxies only on the same Registry instance', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const credential = await new WindowsCredentialStore(host.credentialRoot).savePassword('scan fixture', 'not-used-for-login')
    const first = await mount(host)
    const second = await mountRegistryStack(join(fixture.base, 'other-store'), {
      remoteEnvironments: { enabled: true, personalPath: host.personalPath, credentialRoot: host.credentialRoot },
    }, { windowsOpenSshFactoryForTesting: fakeB().factory as never })
    stacks.push(second)
    deferred(first, 'windows-initiator-runtime-wired')
    deferred(second, 'windows-initiator-runtime-wired')
    const hostname = 'scan-target.internal'
    const fingerprint = ENV.hostKey
    const line = `${hostname} ssh-ed25519 ${'A'.repeat(64)}`
    vi.mocked(scanWindowsOpenSshHostKeys).mockResolvedValue([{ type: 'ssh-ed25519', fingerprint, line }])
    const scanRegistry = first.ctx.multiRootRegistry
    const scanned = await handlePersonalEndpoint(first.ctx, scanRegistry, undefined, {
      endpoint: 'sshHostKeyScan', sessionId: 'scan', hostname, port: 22,
    }) as { token: string }
    const save = {
      endpoint: 'sshEnvironmentSave', sessionId: 'save', revision: 1, intent: 'create', fingerprint, hostKeyToken: scanned.token,
      environment: {
        environmentId: 'scan-target', platform: 'linux', endpoint: { hostname, port: 22, user: 'builder' },
        credential: { kind: 'managed', credentialId: credential.id },
      },
    } as const
    await expect(handlePersonalEndpoint(second.ctx, second.ctx.multiRootRegistry, undefined, save))
      .rejects.toMatchObject({ code: 'host-key-token-expired' })
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
    const saveRegistry = first.ctx.multiRootRegistry
    await expect(handlePersonalEndpoint(first.ctx, saveRegistry, undefined, save))
      .resolves.toMatchObject({ revision: 2, environments: expect.arrayContaining([expect.objectContaining({ environmentId: 'scan-target', hostKey: fingerprint })]) })
    await expect(handlePersonalEndpoint(first.ctx, first.ctx.multiRootRegistry, undefined, {
      ...save, revision: 2, environment: { ...save.environment, environmentId: 'scan-replay' },
    })).rejects.toMatchObject({ code: 'host-key-token-expired' })
    expect(loadPersonalConfig(host.personalPath).revision).toBe(2)
  })

  it.skipIf(!supportsSsh)('reconciles the tools and endpoint verifier after the Windows personal generation moves', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const bFactory = (() => fakeB().factory()) as never
    const owner = await mount(host, undefined, undefined, bFactory)
    const { ctx, registry } = owner
    provideReadySshProfile(ctx, fixture.base, ctx.multiRootCompat.report.release!)
    // Tool visibility needs the real upstream inject chain (systemPrompt ←
    // sessionProjections, sandboxPolicy ← sessions): bare stubs never satisfy
    // dsh-tools' own inject, so mirror the shipped hierarchy composition.
    const { default: Projections } = await import('@deepseek-ai/dsh-session-projection')
    const { default: Sessions } = await import('@deepseek-ai/dsh-session')
    const { default: Policy } = await import('@deepseek-ai/dsh-sandbox-policy')
    const { default: SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
    await ctx.plugin(Projections)
    await ctx.plugin(Sessions)
    await ctx.plugin(Policy, { mode: 'workspace-write', workspaceRoot: fixture.workspace })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await installToolExecutor(ctx)
    const tools = () => listToolDefinitions(ctx).map(tool => tool.name).filter(name => name === 'remote_bash' || name === 'remote_copy').sort()
    const verifier = () => (registry as unknown as { remotePlane: { verifier: unknown } }).remotePlane.verifier
    const row = await ctx.plugin(RemoteTools, { enabled: true })
    await expect.poll(() => tools()).toEqual(['remote_bash', 'remote_copy'])
    const previousRuntime = registry.remoteWindowsOpenSshInitiatorRuntime!
    const previousVerifier = verifier()
    expect(previousVerifier).toBeDefined()
    const config = loadPersonalConfig(host.personalPath)
    await savePersonalConfig(host.personalPath, {
      ...config, revision: config.revision + 1,
      environments: [{ ...ENV, hostKey: `SHA256:${'B'.repeat(43)}` }],
    }, config.revision, undefined, B)
    await registry.refreshRemotePersonal()
    expect(registry.remoteWindowsOpenSshInitiatorRuntime).toBeDefined()
    expect(registry.remoteWindowsOpenSshInitiatorRuntime).not.toBe(previousRuntime)
    expect(previousRuntime.retireInitiator).toHaveBeenCalled()
    await expect.poll(() => verifier() !== undefined && verifier() !== previousVerifier).toBe(true)
    expect(tools()).toEqual(['remote_bash', 'remote_copy'])
    await row.dispose()
    expect(verifier()).toBeUndefined()
    expect(tools()).toEqual([])
  })

  it('resolves the native OpenSSH selection on owner and follower over the shared store', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)

    const owner = await mount(host)
    expect(owner.registry.authority.kind).toBe('active')
    expect(owner.registry.remoteInitiator).toEqual(B)
    expect(Object.isFrozen(owner.registry.remoteInitiator)).toBe(true)
    deferred(owner, 'windows-initiator-runtime-wired')
    expect(owner.registry.remoteManifest?.personalInitiator).toEqual(B)
    expect(owner.registry.remoteManifestDigest).toMatch(/^[0-9a-f]{64}$/)
    await expect(owner.registry.remoteList(fixture.workspace)).resolves.toMatchObject({ grants: [], manifestDigest: owner.registry.remoteManifestDigest })

    // A second Host on the same store resolves the same generation
    // independently through the follower path — same digest, its own frozen ref.
    const follower = await mount(host)
    expect(follower.registry.authority.kind).toBe('follower')
    expect(follower.registry.epoch).toBe(owner.registry.epoch)
    expect(follower.registry.remoteInitiator).toEqual(B)
    expect(follower.registry.remoteInitiator).not.toBe(owner.registry.remoteInitiator)
    expect(follower.registry.remoteManifestDigest).toBe(owner.registry.remoteManifestDigest)
    deferred(follower, 'windows-initiator-runtime-wired')
    await expect(follower.registry.remoteList(fixture.workspace)).resolves.toMatchObject({ grants: [], manifestDigest: owner.registry.remoteManifestDigest })

    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace, { endpoint: 'sshState', sessionId: 's' }))
      .resolves.toMatchObject({ linked: false, revision: 1, credentials: [] })
    // No protected derived configuration was published in this fixture.
    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace, { endpoint: 'sshConfigLink' }))
      .rejects.toMatchObject({ code: 'ssh-config-link-failed' })
    expect(probe).not.toHaveBeenCalled()
  })

  it('serves literal aliases only for bound native B and refuses stale proof or WSL fallback', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host)
    const read = vi.spyOn(windowsSshFiles, 'readWindowsUserSshConfig').mockReturnValue('Host literal *.wild !negated\n  HostName fixture\nHost second\n')

    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace, { endpoint: 'sshConfigAliases' }))
      .resolves.toEqual({ aliases: ['literal', 'second'] })
    expect(read).toHaveBeenCalledTimes(1)

    await saveWindowsInitiatorSelection(host.personalPath, 1, B)
    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace, { endpoint: 'sshConfigAliases' }))
      .rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(read).toHaveBeenCalledTimes(1)

    await saveWindowsInitiatorSelection(host.personalPath, 2, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    await owner.registry.refreshRemotePersonal()
    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace, { endpoint: 'sshConfigAliases' }))
      .rejects.toMatchObject({ code: 'windows-initiator-runtime-unavailable' })
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('serves a native B directory listing through the captured generation without requiring grant-plane readiness', async () => {
    const host = await personal()
    const listing = { path: '/fixture', parent: '/', entries: [{ name: 'child', path: '/fixture/child' }] }
    const list = vi.mocked(listWindowsOpenSshDirectories)
    list.mockResolvedValue(listing)
    const runtime = { capability: { eligible: true } }
    const registry = {
      remoteEnabled: true,
      remoteMode: 'personal',
      remotePersonalPath: host.personalPath,
      remoteCredentialRoot: host.credentialRoot,
      remoteInitiator: B,
      remoteWindowsOpenSshInitiatorRuntime: runtime,
      remoteWslInitiatorRuntime: undefined,
      remoteWindowsPersonalManagementDigest: 'management-proof',
      remoteStatus: { state: 'owner-without-remote-protocol', code: 'windows-initiator-runtime-wired' },
      onRemoteChange: () => () => {},
    }

    await expect(handlePersonalEndpoint(undefined as never, registry as never, fixture.workspace,
      { endpoint: 'sshListDirectories', sessionId: 's', environmentId: 'dev-box', path: '/fixture' }))
      .resolves.toEqual(listing)
    expect(list).toHaveBeenCalledTimes(1)
    const [config, environment, credentialRoot, requested, operation] = list.mock.calls[0]!
    expect(config.environments[0]).toMatchObject({ environmentId: 'dev-box' })
    expect(environment).toMatchObject({ environmentId: 'dev-box' })
    expect(credentialRoot).toBe(host.credentialRoot)
    expect(requested).toBe('/fixture')
    expect(operation).toMatchObject({ initiator: B })
    expect(operation.signal).toBeInstanceOf(AbortSignal)
  })

  it('refuses an invalid browse path or unknown environment before any backend I/O', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host)
    const list = vi.mocked(listWindowsOpenSshDirectories)

    for (const path of ['relative', '/fixture\0nul']) {
      await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace,
        { endpoint: 'sshListDirectories', sessionId: 's', environmentId: 'dev-box', path }))
        .rejects.toMatchObject({ code: 'remote-path-listing-failed' })
    }
    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace,
      { endpoint: 'sshListDirectories', sessionId: 's', environmentId: 'missing', path: '/fixture' }))
      .rejects.toMatchObject({ code: 'environment-not-found', message: 'the SSH environment is not saved' })
    expect(list).not.toHaveBeenCalled()
  })

  it('refuses success when the same-choice sidecar mutates during an in-flight browse', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host)
    const list = vi.mocked(listWindowsOpenSshDirectories)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    list.mockImplementation(async (_config, _environment, _credentialRoot, _requested, operation) => {
      operation.assertCurrent()
      started.resolve()
      await release.promise
      operation.assertCurrent()
      return { path: '/fixture', parent: '/', entries: [] }
    })

    const pending = handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace,
      { endpoint: 'sshListDirectories', sessionId: 's', environmentId: 'dev-box', path: '/fixture' })
    await started.promise
    await saveWindowsInitiatorSelection(host.personalPath, 1, B)
    release.resolve()
    await expect(pending).rejects.toMatchObject({ code: 'personal-config-conflict' })
  })


  it('routes C aliases only through the wired guest personal management surface', async () => {
    const aliases = vi.fn(async () => ({ aliases: ['guest-alpha', 'guest-beta'] }))
    const { owner } = await mountC({ aliases })
    const read = vi.spyOn(windowsSshFiles, 'readWindowsUserSshConfig').mockReturnValue('Host native-fallback\n')
    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace, { endpoint: 'sshConfigAliases', sessionId: 's' }))
      .resolves.toEqual({ aliases: ['guest-alpha', 'guest-beta'] })
    expect(aliases).toHaveBeenCalledTimes(1)
    expect(read).not.toHaveBeenCalled()
  })

  it('refuses C aliases without a wired personal surface instead of falling back to the OS config', async () => {
    const { owner } = await mountC()
    vi.spyOn(windowsSshFiles, 'readWindowsUserSshConfig').mockReturnValue('Host native-fallback\n')
    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace, { endpoint: 'sshConfigAliases', sessionId: 's' }))
      .rejects.toMatchObject({ code: 'remote-personal-unavailable' })
  })

  it('refuses a C directory browse without a wired personal surface', async () => {
    const { owner } = await mountC()
    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace,
      { endpoint: 'sshListDirectories', sessionId: 's', environmentId: 'dev-box', path: '/fixture' }))
      .rejects.toMatchObject({ code: 'remote-personal-unavailable' })
  })

  it('routes a C directory browse without requiring grant readiness and rejects same-choice mutation in flight', async () => {
    const listing = { path: '/fixture', parent: '/', entries: [{ name: 'child', path: '/fixture/child' }] }
    const listDirectories = vi.fn(async () => listing)
    const host = await personal()
    const cInitiator = { kind: 'wsl' as const, distribution: 'Ubuntu 24.04', user: 'wsluser' }
    const runtime = { personalManagement: { listDirectories } }
    const unready = {
      remoteEnabled: true,
      remoteMode: 'personal',
      remotePersonalPath: host.personalPath,
      remoteCredentialRoot: host.credentialRoot,
      remoteInitiator: cInitiator,
      remoteWindowsOpenSshInitiatorRuntime: undefined,
      remoteWslInitiatorRuntime: runtime,
      remoteWindowsPersonalManagementDigest: 'management-proof',
      remoteStatus: { state: 'owner-without-remote-protocol', code: 'windows-initiator-runtime-wired' },
      onRemoteChange: () => () => {},
    }
    expect(unready.remoteStatus.state).not.toBe('ready')
    await expect(handlePersonalEndpoint(undefined as never, unready as never, fixture.workspace,
      { endpoint: 'sshListDirectories', sessionId: 's', environmentId: 'dev-box', path: '/fixture' }))
      .resolves.toEqual(listing)
    expect(listDirectories).toHaveBeenCalledTimes(1)
    expect(listDirectories.mock.calls[0]?.[0]).toEqual({ environmentId: 'dev-box', path: '/fixture' })

    const { host: liveHost, owner } = await mountC({ listDirectories })
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    listDirectories.mockImplementation(async (_input: unknown, operation: { assertCurrent(): void }) => {
      operation.assertCurrent()
      started.resolve()
      await release.promise
      operation.assertCurrent()
      return listing
    })
    const pending = handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace,
      { endpoint: 'sshListDirectories', sessionId: 's', environmentId: 'dev-box', path: '/fixture' })
    await started.promise
    await saveWindowsInitiatorSelection(liveHost.personalPath, 2, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    release.resolve()
    await expect(pending).rejects.toMatchObject({ code: 'personal-config-conflict' })
  })

  it('passes exact protected managed material to C and refuses success when it changes before return', async () => {
    const host = await managedPersonal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    probe.mockImplementation(async selection => wslFacts(selection.distribution) as never)
    const owned = fakeWsl()
    const listing = { path: '/fixture', parent: '/', entries: [] }
    const listDirectories = vi.fn(async () => listing)
    ;(owned.runtime as { personalManagement?: unknown }).personalManagement = { listDirectories }
    const paths = { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
    const owner = await mount(host, paths, owned.factory as never)
    await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    await owner.registry.refreshRemotePersonal()

    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace,
      { endpoint: 'sshListDirectories', sessionId: 's', environmentId: 'dev-box', path: '/fixture' }))
      .resolves.toEqual(listing)
    const input = listDirectories.mock.calls[0]?.[0] as { managed?: { key: string; knownHost: string } }
    expect(input.managed?.key).toBe(Buffer.from('synthetic c browse key').toString('base64'))
    expect(input.managed?.knownHost).toContain('build.internal ssh-ed25519 ')

    listDirectories.mockImplementation(async () => {
      const keyPath = join(host.credentialRoot, 'keys', '0123456789ab')
      const keys = openWindowsPersonalFiles(keyPath)
      try { keys.writeBytes(keyPath, Buffer.from('replacement c browse key')) }
      finally { keys.close() }
      return listing
    })
    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace,
      { endpoint: 'sshListDirectories', sessionId: 's', environmentId: 'dev-box', path: '/fixture' }))
      .rejects.toMatchObject({ code: 'host-identity-unverifiable' })
  })

  it('re-proves C managed material at the pre-send assertion after a capability round trip', async () => {
    const host = await managedPersonal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    probe.mockImplementation(async selection => wslFacts(selection.distribution) as never)
    const owned = fakeWsl()
    const listing = { path: '/fixture', parent: '/', entries: [] }
    let sentAfterAssertion = false
    const listDirectories = vi.fn(async (_input: unknown, operation: { assertCurrent(): void }) => {
      const keyPath = join(host.credentialRoot, 'keys', '0123456789ab')
      const keys = openWindowsPersonalFiles(keyPath)
      try { keys.writeBytes(keyPath, Buffer.from('post-capability replacement key')) }
      finally { keys.close() }
      operation.assertCurrent()
      sentAfterAssertion = true
      return listing
    })
    ;(owned.runtime as { personalManagement?: unknown }).personalManagement = { listDirectories }
    const paths = { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
    const owner = await mount(host, paths, owned.factory as never)
    await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    await owner.registry.refreshRemotePersonal()

    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace,
      { endpoint: 'sshListDirectories', sessionId: 's', environmentId: 'dev-box', path: '/fixture' }))
      .rejects.toMatchObject({ code: 'host-identity-unverifiable' })
    expect(listDirectories).toHaveBeenCalledTimes(1)
    expect(sentAfterAssertion).toBe(false)
  })

  it('projects a sanitized state projection for workspace and settings callers', async () => {
    const host = await personal()
    const identityId = '00000000-0000-4000-8000-000000000000'
    const bindingId = '11111111-1111-4111-8111-111111111111'
    const config: PersonalConfig = {
      schemaVersion: 2,
      revision: 2,
      environments: [{ ...ENV, identityId }],
      bindings: [
        { primary: fixture.workspace, environmentId: 'dev-box', rootId: 'app', bindingId, path: '/work/app', actions: ['read'] },
        { primary: fixture.base, environmentId: 'dev-box', rootId: 'other', path: '/work/other', actions: ['exec'] },
      ],
    }
    await savePersonalConfig(host.personalPath, { ...config, bindings: [] }, 1, undefined, B)
    await savePersonalConfig(host.personalPath, { ...config, revision: 3 }, 2, undefined, B)
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host)
    const credentials = new WindowsCredentialStore(host.credentialRoot)
    const saved = await credentials.savePassword('state projection', 'synthetic-state-secret')

    const workspaceState = await handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace, { endpoint: 'sshState', sessionId: 's' })
    const settingsState = await handlePersonalEndpoint(owner.ctx, owner.registry, undefined, { endpoint: 'sshState' })
    expect(workspaceState).toMatchObject({
      mode: 'personal', enabled: true, linked: false, revision: 3,
      credentials: [{ id: saved.id, label: 'state projection', kind: 'password' }],
      bindings: [{ environmentId: 'dev-box', rootId: 'app', path: '/work/app', actions: ['read'] }],
    })
    expect(settingsState).toMatchObject({ revision: 3, bindings: [], credentials: [{ id: saved.id }] })
    expect((workspaceState as { environments: object[] }).environments[0]).not.toHaveProperty('identityId')
    expect((workspaceState as { bindings: object[] }).bindings[0]).not.toHaveProperty('bindingId')
    expect((workspaceState as { bindings: object[] }).bindings[0]).not.toHaveProperty('primary')
    const serialized = JSON.stringify(workspaceState)
    expect(serialized).not.toContain('synthetic-state-secret')
    expect(serialized).not.toContain(identityId)
    expect(serialized).not.toContain(bindingId)
    expect(serialized).not.toContain(JSON.stringify(fixture.workspace).slice(1, -1))
    expect(serialized).not.toContain(JSON.stringify(host.credentialRoot).slice(1, -1))
    expect(serialized).not.toContain(JSON.stringify(host.personalPath).slice(1, -1))
    const parsed = parseSshAnswer('sshState', workspaceState)
    expect(parsed).toMatchObject({ ok: true })
  })

  it('refuses disabled or incomplete personal settings before touching config, credentials, or user aliases', async () => {
    const read = vi.spyOn(windowsSshFiles, 'readWindowsUserSshConfig')
    const hidden = (message: string): never => { throw new Error(message) }
    const registry = {
      get remoteEnabled() { return false },
      get remoteMode() { return hidden('remoteMode touched') },
      get remotePersonalPath() { return hidden('personalPath touched') },
      get remoteCredentialRoot() { return hidden('credentialRoot touched') },
    }
    for (const call of [{ endpoint: 'sshState', sessionId: 's' } as const, { endpoint: 'sshConfigAliases' } as const]) {
      await expect(handlePersonalEndpoint(undefined as never, registry as never, fixture.workspace, call))
        .rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    }
    expect(read).not.toHaveBeenCalled()

    const incomplete = (enabled: boolean, mode: string, personalPath?: string, credentialRoot?: string) => ({
      remoteEnabled: enabled, remoteMode: mode, remotePersonalPath: personalPath, remoteCredentialRoot: credentialRoot,
    })
    for (const stub of [
      incomplete(true, 'deployment', 'x', 'y'),
      incomplete(true, 'personal', undefined, 'y'),
      incomplete(true, 'personal', 'x', undefined),
    ]) {
      await expect(handlePersonalEndpoint(undefined as never, stub as never, fixture.workspace, { endpoint: 'sshState', sessionId: 's' }))
        .rejects.toMatchObject({ code: 'remote-personal-unavailable' })
      await expect(handlePersonalEndpoint(undefined as never, stub as never, fixture.workspace, { endpoint: 'sshConfigAliases' }))
        .rejects.toMatchObject({ code: 'remote-personal-unavailable' })
    }
    expect(read).not.toHaveBeenCalled()
  })

  it('converges owner and follower through B to WSL to unset to B, one generation at a time', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host, { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh' } })
    const follower = await mount(host)
    const first = owner.registry.remoteInitiator
    const firstDigest = owner.registry.remoteManifestDigest

    // B -> Ubuntu: the trusted row paths reach the probe verbatim.
    await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    await owner.registry.refreshRemotePersonal()
    expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({
      node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', distribution: 'Ubuntu 24.04',
    }))
    expect(owner.registry.remoteInitiator).toEqual(wsl('Ubuntu 24.04'))
    deferred(owner, 'windows-initiator-runtime-unavailable')
    expect(owner.registry.remoteManifestDigest).toBeUndefined()
    expect(owner.registry.remoteManifest).toBeUndefined()

    // The follower is intentionally stale until it refreshes, then converges.
    expect(follower.registry.remoteInitiator).toEqual(B)
    await follower.registry.refreshRemotePersonal()
    const followerUbuntu = follower.registry.remoteInitiator
    expect(followerUbuntu).toEqual(wsl('Ubuntu 24.04'))
    expect(follower.registry.remoteManifestDigest).toBeUndefined()
    expect(follower.registry.remoteManifest).toBeUndefined()

    // Ubuntu -> Debian: another distribution, another generation.
    const ubuntu = owner.registry.remoteInitiator
    await saveWindowsInitiatorSelection(host.personalPath, 2, { kind: 'wsl', distribution: 'Debian 13' })
    await owner.registry.refreshRemotePersonal()
    expect(owner.registry.remoteInitiator).toEqual(wsl('Debian 13'))
    expect(owner.registry.remoteManifestDigest).toBeUndefined()

    // Debian -> unset: no identity and no manifest publish at all.
    await saveWindowsInitiatorSelection(host.personalPath, 3, null)
    await owner.registry.refreshRemotePersonal()
    expect(owner.registry.remoteInitiator).toBeUndefined()
    expect(owner.registry.remoteManifest).toBeUndefined()
    expect(owner.registry.remoteManifestDigest).toBeUndefined()
    deferred(owner, 'windows-initiator-unset')

    // Unset -> B: the identity is a NEW frozen reference — ABA never reuses one.
    await saveWindowsInitiatorSelection(host.personalPath, 4, B)
    await owner.registry.refreshRemotePersonal()
    expect(owner.registry.remoteInitiator).toEqual(B)
    expect(owner.registry.remoteInitiator).not.toBe(first)
    expect(owner.registry.remoteInitiator).not.toBe(ubuntu)
    expect(owner.registry.remoteManifestDigest).toBe(firstDigest)
    deferred(owner, 'windows-initiator-runtime-wired')

    // An unchanged refresh keeps the published references (stable reuse).
    const manifest = owner.registry.remoteManifest
    const identity = owner.registry.remoteInitiator
    const changed = vi.fn()
    const unsubscribe = owner.registry.onRemoteChange(changed)
    await owner.registry.refreshRemotePersonal()
    unsubscribe()
    expect(owner.registry.remoteInitiator).toBe(identity)
    expect(owner.registry.remoteManifest).toBe(manifest)
    expect(changed).not.toHaveBeenCalled()

    // The follower skipped Debian and unset entirely; its refresh still lands
    // on B with a fresh frozen reference — never its old Ubuntu generation.
    await follower.registry.refreshRemotePersonal()
    const earlierFollowerB = follower.registry.remoteInitiator
    expect(earlierFollowerB).toEqual(B)
    expect(earlierFollowerB).not.toBe(followerUbuntu)
    expect(Object.isFrozen(earlierFollowerB)).toBe(true)
    expect(follower.registry.remoteManifestDigest).toBe(firstDigest)

    // A same-value ABA the follower never observed (B -> unset -> B while it
    // was stale) is still a new generation: same digest, a different ref.
    await saveWindowsInitiatorSelection(host.personalPath, 5, null)
    await saveWindowsInitiatorSelection(host.personalPath, 6, B)
    await follower.registry.refreshRemotePersonal()
    expect(follower.registry.remoteInitiator).not.toBe(earlierFollowerB)
    expect(follower.registry.remoteInitiator).toEqual(B)
    expect(follower.registry.remoteManifestDigest).toBe(firstDigest)
    // The owner is still on the pre-ABA generation, so its hello cannot
    // authenticate the follower's new generation even though bytes and digest
    // are identical. Refreshing the owner, then the follower, converges both.
    expect(follower.registry.remoteStatus.state).toBe('config-digest-mismatch')
    await owner.registry.refreshRemotePersonal()
    await follower.registry.refreshRemotePersonal()
    deferred(owner, 'windows-initiator-runtime-wired')
    deferred(follower, 'windows-initiator-runtime-wired')
  })

  it('retires the bound runtime as soon as a pending resolution supersedes the published selection', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host)
    const priorB = owner.registry.remoteInitiator!
    const priorDigest = owner.registry.remoteManifestDigest
    expect(priorDigest).toMatch(/^[0-9a-f]{64}$/)

    // A runtime bound to B retires on the first read of a new generation —
    // before the WSL probe finishes, and it never rebinds afterwards.
    const runtime = { rebind: vi.fn(), retireInitiator: vi.fn() }
    const unsubscribe = owner.registry.onRemoteChange(bindSshInitiatorRebind(runtime, owner.registry, priorB))
    try {
      const pending = Promise.withResolvers<unknown>()
      const probeStarted = Promise.withResolvers<void>()
      probe.mockImplementation(() => { probeStarted.resolve(); return pending.promise as Promise<never> })
      await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
      const refresh = owner.registry.refreshRemotePersonal()
      await probeStarted.promise
      expect(owner.registry.remoteInitiator).toBeUndefined()
      expect(owner.registry.remoteManifest).toBeUndefined()
      expect(owner.registry.remoteManifestDigest).toBeUndefined()
      deferred(owner, 'windows-initiator-resolving')
      expect(runtime.retireInitiator).toHaveBeenCalledTimes(1)

      // The selection moves again while the Ubuntu probe is still blocked:
      // the superseded probe is refused instead of published.
      await saveWindowsInitiatorSelection(host.personalPath, 2, { kind: 'wsl', distribution: 'Debian 13' })
      pending.resolve({ identity: wsl('Ubuntu 24.04') })
      await refresh
      deferred(owner, 'personal-config-conflict')
      expect(owner.registry.remoteInitiator).toBeUndefined()
      expect(owner.registry.remoteManifest).toBeUndefined()

      // A retry resolves the CURRENT selection — never the superseded probe.
      probe.mockImplementation(async selection =>
        ({ identity: { kind: 'wsl', distribution: selection.distribution, user: 'wsluser' } }) as never)
      await owner.registry.refreshRemotePersonal()
      expect(owner.registry.remoteInitiator).toEqual(wsl('Debian 13'))
      deferred(owner, 'windows-initiator-runtime-unavailable')
      expect(runtime.retireInitiator).toHaveBeenCalledTimes(1)
      expect(runtime.rebind).not.toHaveBeenCalled()
    } finally { unsubscribe() }
  })

  it('wires owner and follower WSL runtimes only after ACK and reuses an unchanged generation', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    probe.mockImplementation(async selection => wslFacts(selection.distribution) as never)
    const ownerWsl = fakeWsl()
    const followerWsl = fakeWsl()
    const paths = { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
    const owner = await mount(host, paths, ownerWsl.factory as never)
    const follower = await mount(host, paths, followerWsl.factory as never)

    await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    await owner.registry.refreshRemotePersonal()
    await follower.registry.refreshRemotePersonal()

    deferred(owner, 'windows-initiator-runtime-wired')
    deferred(follower, 'windows-initiator-runtime-wired')
    expect(owner.registry.remoteManifestDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(follower.registry.remoteManifestDigest).toBe(owner.registry.remoteManifestDigest)
    expect(owner.registry.remoteWslInitiatorRuntime).toBe(ownerWsl.runtime)
    expect(follower.registry.remoteWslInitiatorRuntime).toBe(followerWsl.runtime)
    expect(ownerWsl.runtime.rebind).toHaveBeenCalledTimes(1)
    expect(followerWsl.runtime.rebind).toHaveBeenCalledTimes(1)
    expect(ownerWsl.factory).toHaveBeenCalledWith(expect.objectContaining({ facts: expect.objectContaining({ identity: wsl('Ubuntu 24.04') }), pin: bridgePin }))

    const ownerRuntime = owner.registry.remoteWslInitiatorRuntime
    const ownerDigest = owner.registry.remoteManifestDigest
    await owner.registry.refreshRemotePersonal()
    expect(owner.registry.remoteWslInitiatorRuntime).toBe(ownerRuntime)
    expect(owner.registry.remoteManifestDigest).toBe(ownerDigest)
    expect(ownerWsl.runtime.rebind).toHaveBeenCalledTimes(1)
    expect(ownerWsl.runtime.retireInitiator).not.toHaveBeenCalled()

    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace, { endpoint: 'sshState', sessionId: 's' }))
      .resolves.toMatchObject({ linked: false, revision: 1, credentials: [] })
  })

  it('clears WSL manifest, digest, and runtime facts when the exact ACKed slot is lost', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    probe.mockImplementation(async selection => wslFacts(selection.distribution) as never)
    const owned = fakeWsl()
    const paths = { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
    const owner = await mount(host, paths, owned.factory as never)
    await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    await owner.registry.refreshRemotePersonal()
    deferred(owner, 'windows-initiator-runtime-wired')
    expect(owner.registry.remoteManifestDigest).toMatch(/^[0-9a-f]{64}$/)

    owned.lose()
    deferred(owner, 'windows-initiator-runtime-unavailable')
    expect(owner.registry.remoteManifest).toBeUndefined()
    expect(owner.registry.remoteManifestDigest).toBeUndefined()
    expect(owner.registry.remoteInitiator).toBeUndefined()
    expect(owner.registry.remoteWslInitiatorRuntime).toBeUndefined()
  })

  it('does not redial or admit a deferred Windows tool request after WSL loss', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    probe.mockImplementation(async selection => wslFacts(selection.distribution) as never)
    const owned = fakeWsl()
    const paths = { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
    const owner = await mount(host, paths, owned.factory as never)
    await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    await owner.registry.refreshRemotePersonal()
    deferred(owner, 'windows-initiator-runtime-wired')
    expect(owned.factory).toHaveBeenCalledTimes(1)

    owned.lose()
    deferred(owner, 'windows-initiator-runtime-unavailable')
    const probes = probe.mock.calls.length
    await expect(owner.registry.withRemoteOperation({ session: undefined, toolName: 'remote_bash', purpose: 'exec', endpoints: [] }, () => { throw new Error('admitted') }))
      .rejects.toMatchObject({ code: 'remote-unavailable' })
    expect(owned.factory).toHaveBeenCalledTimes(1)
    expect(probe.mock.calls.length).toBe(probes)
    expect(owner.registry.remoteWslInitiatorRuntime).toBeUndefined()
    expect(owner.registry.remoteManifestDigest).toBeUndefined()
    expect(owner.registry.remoteManifest).toBeUndefined()
  })

  it('never publishes a delayed WSL ACK after the protected sidecar moves', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    probe.mockImplementation(async selection => wslFacts(selection.distribution) as never)
    const ack = Promise.withResolvers<void>()
    let eligible = false
    const runtime = {
      get capability() { return eligible ? { eligible: true } : { eligible: false, reason: 'test-not-ready' } },
      rebind: vi.fn(async (manifest: unknown) => { await ack.promise; eligible = manifest !== undefined }),
      retireInitiator: vi.fn(() => { eligible = false }),
      disposeAll: vi.fn(async () => {}),
    }
    const factory = vi.fn(() => ({ kind: 'wsl' as const, runtime: runtime as never }))
    const paths = { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
    const owner = await mount(host, paths, factory as never)

    await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    const refresh = owner.registry.refreshRemotePersonal()
    await vi.waitFor(() => expect(runtime.rebind).toHaveBeenCalledTimes(1))
    await saveWindowsInitiatorSelection(host.personalPath, 2, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    ack.resolve()
    await refresh

    deferred(owner, 'personal-config-conflict')
    expect(owner.registry.remoteManifest).toBeUndefined()
    expect(owner.registry.remoteManifestDigest).toBeUndefined()
    expect(owner.registry.remoteWslInitiatorRuntime).toBeUndefined()
    expect(runtime.retireInitiator).toHaveBeenCalledTimes(1)
    await expect(handlePersonalEndpoint(owner.ctx, owner.registry, fixture.workspace, { endpoint: 'sshState', sessionId: 's' }))
      .resolves.toMatchObject({ linked: false, revision: 1, credentials: [] })
  })

  it('keeps a disabled configure state when a delayed WSL ACK settles', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    probe.mockImplementation(async selection => wslFacts(selection.distribution) as never)
    const ack = Promise.withResolvers<void>()
    let eligible = false
    const runtime = {
      get capability() { return eligible ? { eligible: true } : { eligible: false, reason: 'test-not-ready' } },
      rebind: vi.fn(async (manifest: unknown) => { await ack.promise; eligible = manifest !== undefined }),
      retireInitiator: vi.fn(() => { eligible = false }),
      disposeAll: vi.fn(async () => {}),
    }
    const factory = vi.fn(() => ({ kind: 'wsl' as const, runtime: runtime as never }))
    const paths = { 'Ubuntu 24.04': { node: '/opt/node-v24/bin/node', ssh: '/opt/ssh/bin/ssh', bridge: bridgePin } }
    const owner = await mount(host, paths, factory as never)

    await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    const refresh = owner.registry.refreshRemotePersonal()
    await vi.waitFor(() => expect(runtime.rebind).toHaveBeenCalledTimes(1))
    await owner.registry.configureRemote({ enabled: false, mode: 'personal' })
    ack.resolve()
    await refresh

    expect(owner.registry.remoteStatus).toMatchObject({ state: 'disabled' })
    expect(owner.registry.remoteManifest).toBeUndefined()
    expect(owner.registry.remoteManifestDigest).toBeUndefined()
    expect(owner.registry.remoteWslInitiatorRuntime).toBeUndefined()
    expect(runtime.retireInitiator).toHaveBeenCalledTimes(1)
  })

  it('invalidates a pending resolution when the remote configuration changes', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host)
    const pending = Promise.withResolvers<unknown>()
    const probeStarted = Promise.withResolvers<void>()
    probe.mockImplementation(() => { probeStarted.resolve(); return pending.promise as Promise<never> })
    await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Ubuntu 24.04' })
    const refresh = owner.registry.refreshRemotePersonal()
    await probeStarted.promise

    // Disabling rotates the configure token: the blocked probe must not
    // resurrect the pre-disable generation once it returns.
    await owner.registry.configureRemote({ enabled: false, mode: 'personal' })
    pending.resolve({ identity: wsl('Ubuntu 24.04') })
    await refresh
    expect(owner.registry.remoteEnabled).toBe(false)
    expect(owner.registry.remoteStatus).toMatchObject({ state: 'disabled' })
    expect(owner.registry.remoteInitiator).toBeUndefined()
    expect(owner.registry.remoteManifest).toBeUndefined()
    expect(owner.registry.remoteManifestDigest).toBeUndefined()
  })

  it('refuses a widened ACL and a malformed sidecar and never reuses earlier refs', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host)
    const digest = owner.registry.remoteManifestDigest
    expect(digest).toMatch(/^[0-9a-f]{64}$/)

    // Widening the sidecar's ACL past the trusted boundary breaks its read.
    execFileSync(join(windowsSystem32(), 'icacls.exe'), [host.selPath, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
    await owner.registry.refreshRemotePersonal()
    expect(owner.registry.remoteInitiator).toBeUndefined()
    expect(owner.registry.remoteManifest).toBeUndefined()
    expect(owner.registry.remoteManifestDigest).toBeUndefined()
    deferred(owner, 'manifest-untrusted')

    // A malformed sidecar in the still-trusted directory refuses the same way.
    execFileSync(join(windowsSystem32(), 'icacls.exe'), [host.selPath, '/remove', '*S-1-1-0'], { stdio: 'ignore' })
    writeFileSync(host.selPath, 'not json')
    await owner.registry.refreshRemotePersonal()
    expect(owner.registry.remoteInitiator).toBeUndefined()
    deferred(owner, 'invalid-manifest')

    // Repairing the record resolves fresh — the earlier digest is recomputed,
    // not replayed from the refused window. (A CAS save cannot repair a
    // malformed record: it reads the stored revision first and refuses.)
    writeFileSync(host.selPath, `${JSON.stringify({ schemaVersion: 1, revision: 2, selection: B })}\n`)
    await owner.registry.refreshRemotePersonal()
    expect(owner.registry.remoteInitiator).toEqual(B)
    expect(owner.registry.remoteManifestDigest).toBe(digest)
    deferred(owner, 'windows-initiator-runtime-wired')

    // A malformed personal config clears the projection with a fixed reason —
    // the raw parser text never reaches the diagnostic surface.
    writeFileSync(host.personalPath, '{"privateMarker":"DO-NOT-EXPOSE"')
    await owner.registry.refreshRemotePersonal()
    expect(owner.registry.remoteStatus).toMatchObject({
      state: 'platform-deferred', code: 'invalid-manifest',
      reason: 'the protected personal SSH config could not be projected',
    })
    expect(owner.registry.remoteInitiator).toBeUndefined()
    expect(owner.registry.remoteManifestDigest).toBeUndefined()
  })

  it('re-resolves the selection on a replacement process, including owner takeover', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host)
    const follower = await mount(host)
    const digest = owner.registry.remoteManifestDigest
    const ownerEpoch = owner.registry.epoch
    expect(follower.registry.authority.kind).toBe('follower')
    expect(follower.registry.epoch).toBe(ownerEpoch)

    // The owner dies; the follower takes the lease over a real refresh and
    // still resolves the same protected selection.
    await owner.dispose()
    stacks.splice(stacks.indexOf(owner), 1)
    await follower.registry.refresh(fixture.workspace)
    expect(follower.registry.authority.kind).toBe('active')
    expect(follower.registry.epoch).not.toBe(ownerEpoch)
    expect(follower.registry.remoteInitiator).toEqual(B)
    expect(follower.registry.remoteManifestDigest).toBe(digest)
    deferred(follower, 'windows-initiator-runtime-wired')

    // A full process replacement re-reads the selection at startup.
    await follower.dispose()
    stacks.splice(stacks.indexOf(follower), 1)
    const replacement = await mount(host)
    expect(replacement.registry.remoteInitiator).toEqual(B)
    expect(replacement.registry.remoteManifestDigest).toBe(digest)
    deferred(replacement, 'windows-initiator-runtime-wired')
  })

  it('applies a pending selection inside a real remoteList before refusing it', async () => {
    const host = await personal()
    await saveWindowsInitiatorSelection(host.personalPath, 0, B)
    const owner = await mount(host)
    await saveWindowsInitiatorSelection(host.personalPath, 1, { kind: 'wsl', distribution: 'Debian 13' })
    await expect(owner.registry.remoteList(fixture.workspace)).rejects.toMatchObject({ code: 'remote-unavailable' })
    // The preflight already resolved the new generation.
    expect(owner.registry.remoteInitiator).toEqual(wsl('Debian 13'))
    deferred(owner, 'windows-initiator-runtime-unavailable')
  })

  const nativePaths = process.env.DSH_TEST_WSL_INITIATOR_PATHS
  it.runIf(nativePaths !== undefined)('resolves both explicitly configured WSL distributions with the native probe', async () => {
    const paths = JSON.parse(nativePaths!) as Record<string, WslRuntimePaths>
    const actual = await vi.importActual<typeof import('../src/remote/initiator/wsl-runtime.ts')>('../src/remote/initiator/wsl-runtime.ts')
    probe.mockImplementation(actual.probeWslRuntime)
    const host = await personal()
    let revision = 0
    const stack = await mount(host, paths)
    expect(Object.keys(paths)).toEqual(['Ubuntu', 'Debian'])
    for (const distribution of Object.keys(paths)) {
      await saveWindowsInitiatorSelection(host.personalPath, revision++, { kind: 'wsl', distribution })
      await stack.registry.refreshRemotePersonal()
      expect(stack.registry.remoteInitiator).toMatchObject({ kind: 'wsl', distribution, user: expect.any(String) })
      deferred(stack, 'windows-initiator-runtime-unavailable')
      }
  }, 60_000)
})
