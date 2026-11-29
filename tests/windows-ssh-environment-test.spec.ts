/** Windows sshEnvironmentTest endpoint generation, revision and backend dispatch tests. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { loadPersonalConfig, savePersonalConfig, type PersonalEnvironment } from '../src/remote/personal/config.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { testWindowsOpenSshEnvironment } from '../src/remote/initiator/windows-openssh-runtime.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'

vi.mock('../src/remote/initiator/windows-openssh-runtime.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/remote/initiator/windows-openssh-runtime.ts')>()
  return { ...actual, testWindowsOpenSshEnvironment: vi.fn() }
})
const testB = vi.mocked(testWindowsOpenSshEnvironment)
const dirs: string[] = []
const B = { kind: 'windows-openssh' as const }
const environment: PersonalEnvironment = {
  environmentId: 'dev-box', platform: 'linux', identityId: '11111111-2222-4333-8444-555555555555',
  endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
  credential: { kind: 'ssh-config', alias: 'devbox' }, hostKey: `SHA256:${'A'.repeat(43)}`, helper: null,
}
afterEach(() => { vi.restoreAllMocks(); testB.mockReset(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'mrw-wintest-')); dirs.push(root)
  const personalPath = join(root, 'private', 'remote-personal.json')
  const credentialRoot = join(root, 'cred')
  await savePersonalConfig(personalPath, { schemaVersion: 2, revision: 1, environments: [environment], bindings: [] }, 0)
  await saveWindowsInitiatorSelection(personalPath, 0, B)
  const registry = {
    remoteEnabled: true, remoteMode: 'personal', remotePersonalPath: personalPath, remoteCredentialRoot: credentialRoot,
    remoteInitiator: B, remoteStatus: { state: 'ready' }, remoteWslRuntimeDistributions: [],
    remoteWindowsOpenSshInitiatorRuntime: {}, remoteWslInitiatorRuntime: undefined,
    remoteWindowsPersonalManagementDigest: 'proof', refreshRemotePersonal: vi.fn(async () => {}), onRemoteChange: vi.fn(() => () => {}),
  }
  return { registry, personalPath, credentialRoot }
}
const call = async (registry: unknown, environmentId = 'dev-box'): Promise<never> => await handlePersonalEndpoint(undefined as never, registry as never, undefined, { endpoint: 'sshEnvironmentTest', sessionId: 's', environmentId } as never) as never

describe.skipIf(process.platform !== 'win32')('Windows sshEnvironmentTest endpoint', () => {
  it('dispatches only the selected B backend without changing revision', async () => {
    const host = await fixture()
    const testC = vi.fn(async () => ({ platform: 'linux' as const }))
    host.registry.remoteWslInitiatorRuntime = { personalManagement: { testConnection: testC } } as never
    testB.mockResolvedValue({ platform: 'linux', nodePath: '/usr/bin/node', nodeVersion: 'v24.0.0' })
    await expect(call(host.registry)).resolves.toEqual({ platform: 'linux', nodePath: '/usr/bin/node', nodeVersion: 'v24.0.0' })
    expect(testB).toHaveBeenCalledWith(expect.objectContaining({ revision: 1 }), expect.objectContaining({ environmentId: 'dev-box' }), host.credentialRoot, expect.objectContaining({ initiator: B }))
    expect(testC).not.toHaveBeenCalled()
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
    expect(host.registry.refreshRemotePersonal).not.toHaveBeenCalled()
  })
  it('uses the C personal test surface and refuses when it is absent', async () => {
    const host = await fixture()
    const testConnection = vi.fn(async () => ({ platform: 'linux' as const }))
    host.registry.remoteInitiator = { kind: 'wsl', distribution: 'Debian', user: 'alice' } as never
    host.registry.remoteWindowsOpenSshInitiatorRuntime = undefined
    host.registry.remoteWslInitiatorRuntime = { personalManagement: { testConnection } } as never
    await expect(call(host.registry)).resolves.toEqual({ platform: 'linux' })
    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({ environmentId: 'dev-box' }), expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(testB).not.toHaveBeenCalled()
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
    host.registry.remoteWslInitiatorRuntime = { personalManagement: {} } as never
    await expect(call(host.registry)).rejects.toMatchObject({ code: 'remote-personal-unavailable' })
  })
  it('uses the local dynamic status when the selected backend is not wired', async () => {
    const host = await fixture()
    host.registry.remoteWindowsOpenSshInitiatorRuntime = undefined
    host.registry.remoteStatus = { state: 'config-digest-mismatch', code: 'config-digest-mismatch' } as never
    await expect(call(host.registry)).rejects.toMatchObject({ code: 'config-digest-mismatch' })
    expect(testB).not.toHaveBeenCalled()
  })


  it('maps a missing managed private key to credential-not-found before any backend launch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mrw-wintest-managed-')); dirs.push(root)
    const personalPath = join(root, 'private', 'remote-personal.json')
    const credentialRoot = join(root, 'cred')
    const managed: PersonalEnvironment = {
      ...environment,
      credential: { kind: 'managed', credentialId: 'aaaaaaaaaaaa' },
    }
    await savePersonalConfig(personalPath, { schemaVersion: 2, revision: 1, environments: [managed], bindings: [] }, 0)
    await saveWindowsInitiatorSelection(personalPath, 0, B)
    new WindowsCredentialStore(credentialRoot)
    const metadataPath = join(credentialRoot, 'credentials.json')
    const metadata = openWindowsPersonalFiles(metadataPath)
    try {
      metadata.write(metadataPath, [{ id: 'aaaaaaaaaaaa', label: 'managed', kind: 'key', createdAt: new Date(0).toISOString() }])
    } finally { metadata.close() }
    const knownHostsPath = join(credentialRoot, 'known_hosts')
    const knownHosts = openWindowsPersonalFiles(knownHostsPath)
    try { knownHosts.writeBytes(knownHostsPath, Buffer.from(`build.internal ssh-ed25519 ${'A'.repeat(64)}`)) }
    finally { knownHosts.close() }
    const registry = {
      remoteEnabled: true, remoteMode: 'personal', remotePersonalPath: personalPath, remoteCredentialRoot: credentialRoot,
      remoteInitiator: { kind: 'wsl', distribution: 'Debian', user: 'alice' }, remoteStatus: { state: 'ready' }, remoteWslRuntimeDistributions: [],
      remoteWindowsOpenSshInitiatorRuntime: undefined, remoteWslInitiatorRuntime: { personalManagement: { testConnection: vi.fn(async () => ({ platform: 'linux' })) } },
      remoteWindowsPersonalManagementDigest: 'proof', refreshRemotePersonal: vi.fn(async () => {}), onRemoteChange: vi.fn(() => () => {}),
    }

    await expect(handlePersonalEndpoint(undefined as never, registry as never, undefined,
      { endpoint: 'sshEnvironmentTest', sessionId: 's', environmentId: 'dev-box' } as never))
      .rejects.toMatchObject({ code: 'credential-not-found', message: 'the SSH credential was not found' })
    expect(testB).not.toHaveBeenCalled()
  })

  it('validates the saved environment before selecting or launching a backend', async () => {
    const host = await fixture()
    await expect(call(host.registry, 'missing-env')).rejects.toMatchObject({ code: 'environment-not-found' })
    expect(testB).not.toHaveBeenCalled()
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
  })

  it('does not launch when the generation shifts before dispatch', async () => {
    const host = await fixture()
    testB.mockImplementation(async (_config, _environment, _root, operation) => {
      host.registry.remoteWindowsPersonalManagementDigest = 'changed'
      operation.assertCurrent()
      return { platform: 'linux' }
    })
    await expect(call(host.registry)).rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(testB).toHaveBeenCalledTimes(1)
  })
})
