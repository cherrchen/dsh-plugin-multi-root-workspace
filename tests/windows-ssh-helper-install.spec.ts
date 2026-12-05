/** W5 3D Windows sshHelperInstall endpoint: exact artifact proof, external uncertainty and protected CAS commit. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { classifyInstallation, SUPPORTED_SSH_RELEASES, type SshCapability } from '../src/compat/dsh-version.ts'
import { requireHostSshArtifact } from '../src/compat/ssh-packages.ts'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { loadPersonalConfig, savePersonalConfig, type PersonalEnvironment } from '../src/remote/personal/config.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { installWindowsOpenSshEnvironmentHelper } from '../src/remote/initiator/windows-openssh-runtime.ts'
import { WSL_BRIDGE_HELPER_SHA256 } from '../src/remote/initiator/wsl-deployment.ts'

vi.mock('../src/remote/initiator/windows-openssh-runtime.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/remote/initiator/windows-openssh-runtime.ts')>()
  return { ...actual, installWindowsOpenSshEnvironmentHelper: vi.fn() }
})
const installB = vi.mocked(installWindowsOpenSshEnvironmentHelper)

const B = { kind: 'windows-openssh' as const }
const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-winhelper-')); dirs.push(dir); return dir }

afterEach(() => {
  vi.restoreAllMocks()
  installB.mockReset()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const environment: PersonalEnvironment = {
  environmentId: 'dev-box', platform: 'linux', identityId: '11111111-2222-4333-8444-555555555555',
  endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
  credential: { kind: 'ssh-config', alias: 'devbox' },
  hostKey: `SHA256:${'A'.repeat(43)}`, helper: null,
}

function hostGate(): Extract<SshCapability, { status: 'eligible' }> {
  const require = createRequire(import.meta.url)
  const manifest = require.resolve('@deepseek-ai/dsh-ssh/package.json')
  return {
    status: 'eligible',
    release: (require(manifest) as { version: string }).version,
    locations: { '@deepseek-ai/dsh-ssh': { root: dirname(manifest), entry: require.resolve('@deepseek-ai/dsh-ssh') } },
  }
}

async function fixture(initiator: object = B, savedEnvironment: PersonalEnvironment = environment) {
  const root = tmp()
  const personalPath = join(root, 'private', 'remote-personal.json')
  const credentialRoot = join(root, 'cred')
  await savePersonalConfig(personalPath, { schemaVersion: 2, revision: 1, environments: [savedEnvironment], bindings: [] }, 0)
  const choice = typeof initiator === 'object' && initiator !== null && (initiator as { kind?: unknown }).kind === 'wsl'
    ? { kind: 'wsl' as const, distribution: (initiator as { distribution: string }).distribution }
    : initiator
  await saveWindowsInitiatorSelection(personalPath, 0, choice as never)
  const gate = hostGate()
  const artifact = requireHostSshArtifact(gate)
  const registry = {
    remoteEnabled: true, remoteMode: 'personal', remotePersonalPath: personalPath, remoteCredentialRoot: credentialRoot,
    remoteInitiator: initiator, remoteStatus: { state: 'ready' }, remoteWslRuntimeDistributions: [],
    remoteWindowsOpenSshInitiatorRuntime: initiator === B ? {} : undefined,
    remoteWslInitiatorRuntime: undefined as unknown,
    remoteWindowsPersonalManagementDigest: 'proof', refreshRemotePersonal: vi.fn(async () => {}), onRemoteChange: vi.fn(() => () => {}),
    remotePersonalSshCapability: gate as SshCapability | undefined,
  }
  const helper = {
    nodePath: '/usr/bin/node', helperPath: '/home/builder/.dsh-helper/x/helper-entry.mjs',
    sha256: artifact.sha256, integrity: 2 as const, treeSha256: 'd'.repeat(64), protocol: 3,
  }
  return { registry, personalPath, credentialRoot, gate, artifact, helper }
}

const call = async (registry: unknown, request: Record<string, unknown> = {}): Promise<never> =>
  await handlePersonalEndpoint(undefined as never, registry as never, undefined, {
    endpoint: 'sshHelperInstall', sessionId: 's', revision: 1, environmentId: 'dev-box', ...request,
  } as never) as never

describe.skipIf(process.platform !== 'win32' || !(SUPPORTED_SSH_RELEASES as readonly string[]).includes(classifyInstallation().release ?? ''))('Windows sshHelperInstall endpoint', () => {
  it('commits a verified B helper exactly once, preserves identity and access-key custody, and returns the incremented state', async () => {
    const managedEnvironment: PersonalEnvironment = {
      ...environment,
      credential: { kind: 'managed', credentialId: 'aaaaaaaaaaaa', accessKeyId: 'bbbbbbbbbbbb' },
    }
    const host = await fixture(B, managedEnvironment)
    installB.mockResolvedValue(host.helper)
    const answer = await call(host.registry, { nodePath: '/usr/bin/node' })
    expect(answer).toMatchObject({
      revision: 2,
      environments: [{ environmentId: 'dev-box', helper: { sha256: host.artifact.sha256, protocol: 3 } }],
    })
    expect(installB).toHaveBeenCalledTimes(1)
    expect(installB.mock.calls[0]?.[3]).toEqual({ release: host.gate.release, root: host.artifact.root, sha256: host.artifact.sha256 })
    expect(installB.mock.calls[0]?.[4]).toBe('/usr/bin/node')
    const stored = loadPersonalConfig(host.personalPath)
    expect(stored.revision).toBe(2)
    expect(stored.environments[0]).toMatchObject({
      identityId: environment.identityId,
      credential: { kind: 'managed', credentialId: 'aaaaaaaaaaaa', accessKeyId: 'bbbbbbbbbbbb' },
      helper: host.helper,
    })
    expect(host.registry.refreshRemotePersonal).toHaveBeenCalledTimes(1)
  })

  it('uses the C personal install surface with only the exact environment id, node path, and managed material fields', async () => {
    const host = await fixture({ kind: 'wsl', distribution: 'Debian', user: 'alice' })
    const helper = { ...host.helper, sha256: WSL_BRIDGE_HELPER_SHA256 }
    const installHelper = vi.fn(async () => helper)
    host.registry.remoteWslInitiatorRuntime = { personalManagement: { installHelper } }
    const answer = await call(host.registry, { nodePath: '/opt/node/bin/node', artifact: 'caller-controlled', command: 'id' })
    expect(answer).toMatchObject({ revision: 2, environments: [{ environmentId: 'dev-box', helper }] })
    expect(installHelper).toHaveBeenCalledTimes(1)
    expect(installHelper.mock.calls[0]?.[0]).toEqual({ environmentId: 'dev-box', nodePath: '/opt/node/bin/node' })
    expect(JSON.stringify(installHelper.mock.calls[0]?.[0])).not.toContain('caller-controlled')
    expect(installB).not.toHaveBeenCalled()
  })

  it('rejects a C helper record with any digest other than the Bridge pin', async () => {
    const host = await fixture({ kind: 'wsl', distribution: 'Debian', user: 'alice' })
    const installHelper = vi.fn(async () => ({ ...host.helper, sha256: '0'.repeat(64) }))
    host.registry.remoteWslInitiatorRuntime = { personalManagement: { installHelper } }
    await expect(call(host.registry)).rejects.toMatchObject({
      code: 'helper-stage-unexpected', details: { stage: 'remote-install', remoteState: 'may-have-changed', retryable: false },
    })
    expect(installHelper).toHaveBeenCalledTimes(1)
    expect(loadPersonalConfig(host.personalPath)).toMatchObject({ revision: 1, environments: [{ helper: null }] })
  })

  it('refuses an ineligible Host gate or an invalid node path before backend proof', async () => {
    const host = await fixture()
    host.registry.remotePersonalSshCapability = undefined
    await expect(call(host.registry)).rejects.toMatchObject({
      code: 'ssh-deps-missing', details: { stage: 'host-preflight', retryable: false, remediation: 'dependencies' },
    })
    host.registry.remotePersonalSshCapability = host.gate
    await expect(call(host.registry, { nodePath: 'relative/node' })).rejects.toMatchObject({
      code: 'helper-node-path', details: { stage: 'host-preflight', retryable: false },
    })
    expect(installB).not.toHaveBeenCalled()
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
  })

  it('does not commit when the protected config changes after a verified remote install', async () => {
    const host = await fixture()
    installB.mockImplementation(async () => {
      await savePersonalConfig(host.personalPath, { ...loadPersonalConfig(host.personalPath), revision: 2 }, 1)
      return host.helper
    })
    const failure = await call(host.registry).catch(error => error)
    expect(failure).toMatchObject({
      name: 'HelperInstallError', code: 'personal-config-conflict',
      details: { stage: 'config-commit', retryable: false, remediation: 'reload', remoteState: 'verified', registration: 'unconfirmed' },
    })
    expect(loadPersonalConfig(host.personalPath)).toMatchObject({ revision: 2, environments: [{ helper: null }] })
  })

  it('does not commit when the initiator sidecar changes after verification', async () => {
    const host = await fixture()
    installB.mockImplementation(async () => {
      await saveWindowsInitiatorSelection(host.personalPath, 1, null)
      return host.helper
    })
    const failure = await call(host.registry).catch(error => error)
    expect(failure).toMatchObject({
      code: 'personal-config-conflict',
      details: { stage: 'config-commit', remoteState: 'verified', registration: 'unconfirmed', retryable: false },
    })
    expect(loadPersonalConfig(host.personalPath).environments[0]?.helper).toBeNull()
  })

  it('re-reads the same Host artifact before commit and refuses a shifted gate without mutating registration', async () => {
    const host = await fixture()
    installB.mockImplementation(async () => {
      const release = host.gate.release === '0.2.2-rc.5' ? '0.2.3-alpha.2' : '0.2.2-rc.5'
      const shiftedRoot = join(tmp(), 'dsh-ssh')
      mkdirSync(join(shiftedRoot, 'lib'), { recursive: true })
      writeFileSync(join(shiftedRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-ssh', version: release }))
      writeFileSync(join(shiftedRoot, 'lib', 'helper.js'), 'shifted helper bytes')
      host.registry.remotePersonalSshCapability = {
        ...host.gate,
        release,
        locations: { '@deepseek-ai/dsh-ssh': { root: shiftedRoot, entry: join(shiftedRoot, 'index.js') } },
      }
      return host.helper
    })
    const failure = await call(host.registry).catch(error => error)
    expect(failure).toMatchObject({
      code: 'personal-config-conflict',
      details: { stage: 'config-commit', remoteState: 'verified', registration: 'unconfirmed', retryable: false },
    })
    expect(loadPersonalConfig(host.personalPath)).toMatchObject({ revision: 1, environments: [{ helper: null }] })
  })

  it('never exposes arbitrary backend text and marks an unknown post-start failure uncertain', async () => {
    const host = await fixture()
    installB.mockRejectedValue(new Error('raw secret backend detail'))
    const failure = await call(host.registry).catch(error => error)
    expect(failure).toMatchObject({
      name: 'HelperInstallError', code: 'helper-stage-unexpected',
      message: 'OpenSSH could not confirm the Helper installation.',
      details: { stage: 'remote-install', remoteState: 'may-have-changed', retryable: false, remediation: 'verify' },
    })
    expect(JSON.stringify(failure)).not.toContain('raw secret')
    expect(loadPersonalConfig(host.personalPath).environments[0]?.helper).toBeNull()
  })

  it('rejects a helper record that does not match the exact Host artifact before commit', async () => {
    const host = await fixture()
    installB.mockResolvedValue({ ...host.helper, sha256: '0'.repeat(64) })
    await expect(call(host.registry)).rejects.toMatchObject({
      code: 'helper-stage-unexpected', details: { stage: 'remote-install', remoteState: 'may-have-changed', retryable: false },
    })
    expect(loadPersonalConfig(host.personalPath).environments[0]?.helper).toBeNull()
  })
})
