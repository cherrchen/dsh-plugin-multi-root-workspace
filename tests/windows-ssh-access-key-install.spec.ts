/** W5 Windows B managed-key sshAccessKeyInstall: NTFS-local synthetic fixtures, mocked transport/editor, no network. */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { loadPersonalConfig, savePersonalConfig, type PersonalEnvironment } from '../src/remote/personal/config.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { recordWindowsKnownHost } from '../src/remote/personal/windows-ssh-files.ts'
import { windowsOpenSshCommands } from '../src/remote/initiator/windows-openssh.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { withWindowsKeyBootstrap, withWindowsPasswordBootstrap } from '../src/remote/initiator/windows-access-key.ts'
import { editManagementAccessKey } from '../src/remote/initiator/management-access-key.ts'
import { RemoteOperationError } from '../src/remote/personal/operations.ts'

vi.mock('../src/remote/personal/config.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/remote/personal/config.ts')>()
  return { ...actual, savePersonalConfig: vi.fn(actual.savePersonalConfig) }
})
vi.mock('../src/remote/initiator/windows-access-key.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/remote/initiator/windows-access-key.ts')>()
  return { ...actual, withWindowsKeyBootstrap: vi.fn(), withWindowsPasswordBootstrap: vi.fn() }
})
vi.mock('../src/remote/initiator/management-access-key.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/remote/initiator/management-access-key.ts')>()
  return { ...actual, editManagementAccessKey: vi.fn() }
})
const bootstrap = vi.mocked(withWindowsKeyBootstrap)
const passwordBootstrap = vi.mocked(withWindowsPasswordBootstrap)
const edit = vi.mocked(editManagementAccessKey)
const saveConfig = vi.mocked(savePersonalConfig)

const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-winaccess-')); dirs.push(dir); return dir }
afterEach(() => {
  vi.clearAllMocks()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const hostKeyMaterial = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 3)])
const hostKeyLine = `build.internal ssh-ed25519 ${hostKeyMaterial.toString('base64')}`
const hostFingerprint = `SHA256:${createHash('sha256').update(hostKeyMaterial).digest('base64').replace(/=+$/u, '')}`
const B = { kind: 'windows-openssh' as const }

async function fixture(environmentOverride?: PersonalEnvironment): Promise<{
  registry: Record<string, unknown>; personalPath: string; credentialRoot: string; originalId: string; originalKey: Buffer; environment: PersonalEnvironment
}> {
  const root = tmp()
  const personalPath = join(root, 'private', 'remote-personal.json')
  const credentialRoot = join(root, 'credentials')
  const store = new WindowsCredentialStore(credentialRoot)
  const original = await store.generate('original managed key')
  const environment: PersonalEnvironment = environmentOverride ?? {
    environmentId: 'dev-box', platform: 'linux', identityId: '11111111-2222-4333-8444-555555555555',
    endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
    credential: { kind: 'managed', credentialId: original.id },
    hostKey: hostFingerprint, helper: null,
  }
  await savePersonalConfig(personalPath, { schemaVersion: 2, revision: 1, environments: [environment], bindings: [] }, 0)
  await saveWindowsInitiatorSelection(personalPath, 0, B)
  recordWindowsKnownHost(credentialRoot, 'build.internal', 22, [hostKeyLine])
  const registry = {
    remoteEnabled: true, remoteMode: 'personal', remotePersonalPath: personalPath, remoteCredentialRoot: credentialRoot,
    remoteInitiator: B, remoteStatus: { state: 'ready' }, remoteWslRuntimeDistributions: [],
    remoteWindowsOpenSshInitiatorRuntime: {}, remoteWslInitiatorRuntime: undefined,
    remoteWindowsPersonalManagementDigest: 'proof', refreshRemotePersonal: vi.fn(async () => {}), onRemoteChange: vi.fn(() => () => {}),
  }
  const originalKey = new WindowsCredentialStore(credentialRoot, undefined, undefined, false).readKey(original.id)!
  return { registry, personalPath, credentialRoot, originalId: original.id, originalKey, environment }
}

const call = async (registry: unknown, revision = 1, environmentId = 'dev-box'): Promise<any> =>
  await handlePersonalEndpoint(undefined as never, registry as never, undefined, {
    endpoint: 'sshAccessKeyInstall', sessionId: 's', revision, environmentId,
  } as never)

function mockSuccessfulTransport(captures: { privateKey?: Buffer } = {}): void {
  bootstrap.mockImplementation(async (target, _assert, use, onRemoteStart) => {
    captures.privateKey = Buffer.from(target.privateKey)
    return await use(async () => {
      onRemoteStart?.()
      return { stdout: '', stderr: '' }
    }, ['-T', '-F', 'pinned', 'dsh-dev-box'])
  })
  edit.mockResolvedValue(undefined)
}

function mockSuccessfulPasswordTransport(captures: { password?: Buffer } = {}): void {
  passwordBootstrap.mockImplementation(async (target, _assert, use, onRemoteStart) => {
    captures.password = Buffer.from(target.password)
    return await use(async () => {
      onRemoteStart?.()
      return { stdout: '', stderr: '' }
    }, ['-T', '-F', 'pinned', 'dsh-dev-box'])
  })
  edit.mockResolvedValue(undefined)
}

describe.skipIf(process.platform !== 'win32')('Windows sshAccessKeyInstall endpoint', () => {
  it('installs and attaches one generated access key for the exact managed target without password material', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    const captures: { privateKey?: Buffer } = {}
    mockSuccessfulTransport(captures)
    const answer = await call(host.registry)
    expect(answer.revision).toBe(2)
    const stored = loadPersonalConfig(host.personalPath)
    const credential = stored.environments[0]!.credential
    expect(credential.kind).toBe('managed')
    if (credential.kind !== 'managed') return
    expect(credential.credentialId).toBe(host.originalId)
    expect(credential.accessKeyId).toMatch(/^[0-9a-f]{12}$/u)
    expect(stored.environments[0]!.identityId).toBe(host.environment.identityId)
    expect(bootstrap).toHaveBeenCalledTimes(1)
    const target = bootstrap.mock.calls[0]![0]
    expect(target.environment.environmentId).toBe('dev-box')
    expect(target.knownHost).toBe(hostKeyLine)
    expect(captures.privateKey?.equals(host.originalKey)).toBe(true)
    expect(target.privateKey.every(byte => byte === 0)).toBe(true)
    expect(edit).toHaveBeenCalledTimes(1)
    expect(edit.mock.calls[0]![2].id).toBe(credential.accessKeyId)
    expect(edit.mock.calls[0]![2].publicKey).toContain(` dsh-${credential.accessKeyId}`)
    expect(edit.mock.calls[0]![3]).toBe('install')
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    expect(metadata.some(entry => entry.id === credential.accessKeyId && entry.purpose === 'access-key' && entry.environmentId === 'dev-box')).toBe(true)
    expect(JSON.stringify(answer)).not.toContain(host.originalKey.toString('utf8'))
    host.originalKey.fill(0)
  })

  it('returns the existing state without another generation or dial when already attached', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    mockSuccessfulTransport()
    const first = await call(host.registry)
    const credential = first.environments[0].credential
    const second = await call(host.registry, 2)
    expect(second.revision).toBe(2)
    expect(second.environments[0].credential).toEqual(credential)
    expect(bootstrap).toHaveBeenCalledTimes(1)
    expect(edit).toHaveBeenCalledTimes(1)
  })

  it('refuses stale, missing, nonmanaged, and password-backed targets before generation or dial', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    mockSuccessfulTransport()
    await expect(call(host.registry, 0)).rejects.toMatchObject({ code: 'personal-config-conflict' })
    await expect(call(host.registry, 1, 'missing')).rejects.toMatchObject({ code: 'environment-not-found' })

    const current = loadPersonalConfig(host.personalPath)
    const aliasTarget: PersonalEnvironment = { ...current.environments[0]!, credential: { kind: 'ssh-config', alias: 'devbox' } }
    await savePersonalConfig(host.personalPath, { ...current, revision: 2, environments: [aliasTarget] }, 1)
    await expect(call(host.registry, 2)).rejects.toMatchObject({ code: 'credential-kind-mismatch' })

    const password = await new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).savePassword('original password', `never${String.fromCharCode(10)}usable`)
    const passwordTarget: PersonalEnvironment = { ...current.environments[0]!, credential: { kind: 'managed', credentialId: password.id } }
    const aliased = loadPersonalConfig(host.personalPath)
    await savePersonalConfig(host.personalPath, { ...aliased, revision: 3, environments: [passwordTarget] }, 2)
    await expect(call(host.registry, 3)).rejects.toMatchObject({ code: 'credential-kind-mismatch' })
    expect(bootstrap).not.toHaveBeenCalled()
    expect(passwordBootstrap).not.toHaveBeenCalled()
    expect(edit).not.toHaveBeenCalled()
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    expect(metadata.some(entry => entry.purpose === 'access-key')).toBe(false)
  })

  it('retries one ordinary local CAS revision drift without repeating the remote edit', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    mockSuccessfulTransport()
    edit.mockImplementationOnce(async () => {
      const current = loadPersonalConfig(host.personalPath)
      await savePersonalConfig(host.personalPath, {
        ...current,
        revision: 2,
        environments: [{ ...current.environments[0]!, displayName: 'Renamed locally' }],
      }, 1)
    })
    const answer = await call(host.registry)
    expect(answer.revision).toBe(3)
    expect(edit).toHaveBeenCalledTimes(1)
    expect(edit.mock.calls[0]![3]).toBe('install')
    expect(bootstrap).toHaveBeenCalledTimes(1)
    expect(answer.environments[0].credential.accessKeyId).toMatch(/^[0-9a-f]{12}$/u)
  })

  it('keeps the generated key and never rolls back when the install ACK is uncertain', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    mockSuccessfulTransport()
    edit.mockImplementationOnce(async (exec, argv) => {
      await exec('ssh', [...argv, 'fixed-editor-script'], {})
      throw new RemoteOperationError('access-key-reconcile-required', 'uncertain synthetic editor outcome')
    })
    const failure = await call(host.registry).catch(error => error)
    expect(failure).toMatchObject({ code: 'access-key-reconcile-required' })
    expect(String(failure.message)).not.toContain('uncertain synthetic editor outcome')
    expect(edit).toHaveBeenCalledTimes(1)
    expect(bootstrap).toHaveBeenCalledTimes(1)
    const stored = loadPersonalConfig(host.personalPath)
    const credential = stored.environments[0]!.credential
    expect(credential.kind === 'managed' ? credential.accessKeyId : undefined).toBeUndefined()
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    const kept = metadata.filter(entry => entry.purpose === 'access-key')
    expect(kept).toHaveLength(1)
    expect(String(failure.message)).toContain(`dsh-${kept[0]!.id}`)
  })

  it('reconciles with the safe key id when transport cleanup fails after ACK', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    bootstrap.mockImplementation(async (_target, _assert, use, onRemoteStart) => {
      await use(async () => {
        onRemoteStart?.()
        return { stdout: '', stderr: '' }
      }, ['-T', '-F', 'pinned', 'dsh-dev-box'])
      throw new Error('synthetic transport cleanup failure')
    })
    edit.mockImplementationOnce(async (exec, argv) => {
      await exec('ssh', [...argv, 'fixed-editor-script'], {})
    })
    const failure = await call(host.registry).catch(error => error)
    expect(failure).toMatchObject({ code: 'access-key-reconcile-required' })
    expect(String(failure.message)).not.toContain('synthetic transport cleanup failure')
    expect(bootstrap).toHaveBeenCalledTimes(1)
    expect(edit).toHaveBeenCalledTimes(1)
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    const kept = metadata.filter(entry => entry.purpose === 'access-key')
    expect(kept).toHaveLength(1)
    expect(String(failure.message)).toContain(`dsh-${kept[0]!.id}`)
    const stored = loadPersonalConfig(host.personalPath)
    const credential = stored.environments[0]!.credential
    expect(credential.kind === 'managed' ? credential.accessKeyId : undefined).toBeUndefined()
  })

  it('returns a fixed reconcile receipt without rollback when the saved target drifts', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    mockSuccessfulTransport()
    edit.mockImplementationOnce(async () => {
      const current = loadPersonalConfig(host.personalPath)
      await savePersonalConfig(host.personalPath, {
        ...current,
        revision: 2,
        environments: [{ ...current.environments[0]!, endpoint: { ...current.environments[0]!.endpoint, hostname: 'other.internal' } }],
      }, 1)
    })
    const failure = await call(host.registry).catch(error => error)
    expect(failure).toMatchObject({ code: 'access-key-reconcile-required' })
    expect(String(failure.message)).toMatch(/dsh-[0-9a-f]{12}/u)
    expect(String(failure.message)).not.toContain('other.internal')
    expect(edit).toHaveBeenCalledTimes(1)
    expect(bootstrap).toHaveBeenCalledTimes(1)
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    expect(metadata.filter(entry => entry.purpose === 'access-key')).toHaveLength(1)
  })

  it('uses the exact pinned target for rollback after a deterministic pre-publish commit failure', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    mockSuccessfulTransport()
    saveConfig.mockImplementationOnce(async () => {
      throw new Error('synthetic pre-publish commit failure')
    })
    await expect(call(host.registry)).rejects.toMatchObject({ code: 'personal-config-invalid' })
    expect(bootstrap).toHaveBeenCalledTimes(2)
    expect(edit).toHaveBeenCalledTimes(2)
    expect(edit.mock.calls[0]![3]).toBe('install')
    expect(edit.mock.calls[1]![3]).toBe('remove')
    expect(edit.mock.calls[1]![2].id).toBe(edit.mock.calls[0]![2].id)
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    expect(metadata.filter(entry => entry.purpose === 'access-key')).toHaveLength(0)
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
  })

  it('uses the exact pinned password for rollback after a deterministic pre-publish commit failure', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    const syntheticPassword = 'rollback-synthetic-password'
    const password = await new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).savePassword('original password', syntheticPassword)
    const current = loadPersonalConfig(host.personalPath)
    await savePersonalConfig(host.personalPath, {
      ...current,
      revision: 2,
      environments: [{ ...current.environments[0]!, credential: { kind: 'managed', credentialId: password.id } }],
    }, 1)
    const captures: { password?: Buffer } = {}
    mockSuccessfulPasswordTransport(captures)
    saveConfig.mockImplementationOnce(async () => {
      throw new Error('synthetic pre-publish commit failure')
    })
    await expect(call(host.registry, 2)).rejects.toMatchObject({ code: 'personal-config-invalid' })
    expect(passwordBootstrap).toHaveBeenCalledTimes(2)
    expect(bootstrap).not.toHaveBeenCalled()
    expect(edit).toHaveBeenCalledTimes(2)
    expect(edit.mock.calls[0]![3]).toBe('install')
    expect(edit.mock.calls[1]![3]).toBe('remove')
    expect(edit.mock.calls[1]![2].id).toBe(edit.mock.calls[0]![2].id)
    expect(captures.password?.toString('utf8')).toBe(syntheticPassword)
    expect(passwordBootstrap.mock.calls[0]![0].password.every(byte => byte === 0)).toBe(true)
    expect(passwordBootstrap.mock.calls[1]![0].password.every(byte => byte === 0)).toBe(true)
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    expect(metadata.filter(entry => entry.purpose === 'access-key')).toHaveLength(0)
    expect(loadPersonalConfig(host.personalPath).revision).toBe(2)
  })

  it('keeps the generated key and never rolls back when publication was attempted but unconfirmed', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    mockSuccessfulTransport()
    let guardRan = false
    saveConfig.mockImplementationOnce(async (_path, _next, _expected, beforeCommit) => {
      guardRan = true
      beforeCommit?.()
      throw new Error('synthetic uncertain publication failure')
    })
    const failure = await call(host.registry).catch(error => error)
    expect(guardRan).toBe(true)
    expect(failure).toMatchObject({ code: 'access-key-reconcile-required' })
    expect(String(failure.message)).not.toContain('synthetic uncertain publication failure')
    expect(bootstrap).toHaveBeenCalledTimes(1)
    expect(edit).toHaveBeenCalledTimes(1)
    expect(edit.mock.calls[0]![3]).toBe('install')
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    const kept = metadata.filter(entry => entry.purpose === 'access-key')
    expect(kept).toHaveLength(1)
    expect(String(failure.message)).toContain(`dsh-${kept[0]!.id}`)
    const stored = loadPersonalConfig(host.personalPath)
    expect(stored.revision).toBe(1)
    const credential = stored.environments[0]!.credential
    expect(credential.kind === 'managed' ? credential.accessKeyId : undefined).toBeUndefined()
  })

  it('never rolls back when durable CAS succeeded and the derived config write fails', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    mockSuccessfulTransport()
    mkdirSync(join(host.credentialRoot, 'ssh_config'))
    await expect(call(host.registry)).rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(bootstrap).toHaveBeenCalledTimes(1)
    expect(edit).toHaveBeenCalledTimes(1)
    expect(edit.mock.calls[0]![3]).toBe('install')
    const stored = loadPersonalConfig(host.personalPath)
    expect(stored.revision).toBe(2)
    const credential = stored.environments[0]!.credential
    expect(credential.kind === 'managed' ? credential.accessKeyId : undefined).toMatch(/^[0-9a-f]{12}$/u)
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    expect(metadata.filter(entry => entry.purpose === 'access-key')).toHaveLength(1)
  })

  it('refuses unsupported password byte shapes before generation or dial', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    mockSuccessfulPasswordTransport()
    const unsupported = [
      `bad${String.fromCharCode(0)}shape`,
      `bad${String.fromCharCode(13)}shape`,
      '密'.repeat(1369),
    ]
    let revision = 2
    for (const value of unsupported) {
      const password = await new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).savePassword('original password', value)
      const current = loadPersonalConfig(host.personalPath)
      await savePersonalConfig(host.personalPath, {
        ...current,
        revision,
        environments: [{ ...current.environments[0]!, credential: { kind: 'managed', credentialId: password.id } }],
      }, revision - 1)
      const failure = await call(host.registry, revision).catch(error => error)
      expect(failure).toMatchObject({ code: 'credential-kind-mismatch' })
      expect(String(failure.message)).not.toContain(value)
      revision += 1
    }
    expect(passwordBootstrap).not.toHaveBeenCalled()
    expect(edit).not.toHaveBeenCalled()
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    expect(metadata.some(entry => entry.purpose === 'access-key')).toBe(false)
  })

  it('installs through the exact pinned password buffer without exposing plaintext', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    const syntheticPassword = 'printable-synthetic-password'
    const password = await new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).savePassword('original password', syntheticPassword)
    const current = loadPersonalConfig(host.personalPath)
    await savePersonalConfig(host.personalPath, {
      ...current,
      revision: 2,
      environments: [{ ...current.environments[0]!, credential: { kind: 'managed', credentialId: password.id } }],
    }, 1)
    const captures: { password?: Buffer } = {}
    mockSuccessfulPasswordTransport(captures)
    const answer = await call(host.registry, 2)
    expect(answer.revision).toBe(3)
    expect(passwordBootstrap).toHaveBeenCalledTimes(1)
    expect(bootstrap).not.toHaveBeenCalled()
    expect(edit).toHaveBeenCalledTimes(1)
    expect(edit.mock.calls[0]![3]).toBe('install')
    expect(captures.password?.toString('utf8')).toBe(syntheticPassword)
    const target = passwordBootstrap.mock.calls[0]![0]
    expect(target.password.every(byte => byte === 0)).toBe(true)
    expect(JSON.stringify(answer)).not.toContain(syntheticPassword)
    const stored = loadPersonalConfig(host.personalPath)
    const credential = stored.environments[0]!.credential
    const accessKeyId = credential.kind === 'managed' ? credential.accessKeyId : undefined
    expect(accessKeyId).toMatch(/^[0-9a-f]{12}$/u)
    expect(edit.mock.calls[0]![2].id).toBe(accessKeyId)
    expect(edit.mock.calls[0]![2].publicKey).toContain(` dsh-${accessKeyId}`)
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    expect(metadata.some(entry => entry.id === accessKeyId && entry.purpose === 'access-key' && entry.environmentId === 'dev-box')).toBe(true)
  })

  it('refuses password target drift before any remote send and cleans the generated key', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    const password = await new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).savePassword('original password', 'drift-probe-password')
    const current = loadPersonalConfig(host.personalPath)
    await savePersonalConfig(host.personalPath, {
      ...current,
      revision: 2,
      environments: [{ ...current.environments[0]!, credential: { kind: 'managed', credentialId: password.id } }],
    }, 1)
    passwordBootstrap.mockImplementation(async (_target, _assert, use) => {
      const shiftedConfig = loadPersonalConfig(host.personalPath)
      await savePersonalConfig(host.personalPath, {
        ...shiftedConfig,
        revision: 3,
        environments: [{ ...shiftedConfig.environments[0]!, endpoint: { ...shiftedConfig.environments[0]!.endpoint, hostname: 'other.internal' } }],
      }, 2)
      return await use(async () => ({ stdout: '', stderr: '' }), ['-T', '-F', 'pinned', 'dsh-dev-box'])
    })
    await expect(call(host.registry, 2)).rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(edit).not.toHaveBeenCalled()
    expect(passwordBootstrap).toHaveBeenCalledTimes(1)
    const metadata = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    expect(metadata.some(entry => entry.purpose === 'access-key')).toBe(false)
  })

  it('keeps C backends and missing original credentials deferred or not-found before any local generation', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const host = await fixture()
    mockSuccessfulTransport()
    host.registry.remoteInitiator = { kind: 'wsl', distribution: 'Debian', user: 'alice' }
    host.registry.remoteWindowsOpenSshInitiatorRuntime = undefined
    host.registry.remoteWslInitiatorRuntime = { personalManagement: {} }
    await expect(call(host.registry)).rejects.toMatchObject({ code: 'remote-personal-unavailable' })

    const missing = await fixture()
    const current = loadPersonalConfig(missing.personalPath)
    await savePersonalConfig(missing.personalPath, {
      ...current,
      revision: 2,
      environments: [{ ...current.environments[0]!, credential: { kind: 'managed', credentialId: '0123456789ab' } }],
    }, 1)
    await expect(call(missing.registry, 2)).rejects.toMatchObject({ code: 'credential-not-found' })
    expect(bootstrap).not.toHaveBeenCalled()
    expect(edit).not.toHaveBeenCalled()
    for (const root of [host.credentialRoot, missing.credentialRoot]) {
      expect(new WindowsCredentialStore(root, undefined, undefined, false).list().some(entry => entry.purpose === 'access-key')).toBe(false)
    }
  })


  it('uses the scoped C private bridge for original key or password without exposing paths or commands', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    for (const kind of ['key', 'password'] as const) {
      vi.clearAllMocks()
      const host = await fixture()
      let originalSecret = host.originalKey
      if (kind === 'password') {
        const password = await new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).savePassword('original password', 'c-bridge-synthetic-password')
        const current = loadPersonalConfig(host.personalPath)
        await savePersonalConfig(host.personalPath, { ...current, revision: 2, environments: [{ ...current.environments[0]!, credential: { kind: 'managed', credentialId: password.id } }] }, 1)
        originalSecret = Buffer.from('c-bridge-synthetic-password', 'utf8')
      }
      const seen: unknown[] = []
      const cEdit = vi.fn(async (input: unknown, operation: { onRemoteStart?: () => void }) => {
        seen.push(input)
        operation.onRemoteStart?.()
      })
      host.registry.remoteInitiator = { kind: 'wsl', distribution: 'Debian', user: 'alice' }
      host.registry.remoteWindowsOpenSshInitiatorRuntime = undefined
      host.registry.remoteWslInitiatorRuntime = { personalManagement: { editAccessKey: cEdit } }
      const answer = await call(host.registry, kind === 'password' ? 2 : 1)
      expect(answer.revision).toBe(kind === 'password' ? 3 : 2)
      expect(cEdit).toHaveBeenCalledTimes(1)
      expect(bootstrap).not.toHaveBeenCalled()
      expect(passwordBootstrap).not.toHaveBeenCalled()
      const wire = seen[0] as { auth: { kind: string; key?: string; secret?: string }; accessKey: { publicKey: string }; action: string }
      expect(wire.action).toBe('install')
      expect(wire.accessKey.publicKey).toContain(' dsh-')
      expect(wire.auth.kind).toBe(kind)
      expect(Buffer.from(kind === 'key' ? wire.auth.key! : wire.auth.secret!, 'base64').equals(originalSecret)).toBe(true)
      expect(JSON.stringify(wire)).not.toContain(host.personalPath)
      expect(JSON.stringify(wire)).not.toContain('ssh.exe')
      originalSecret.fill(0)
    }
  })


  it('re-proves original protected material after the C capability gap before any modeled send', async (context) => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    for (const kind of ['key', 'password'] as const) {
      vi.clearAllMocks()
      const host = await fixture()
      let originalId = host.originalId
      let revision = 1
      if (kind === 'password') {
        const password = await new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).savePassword('original password', 'c-race-synthetic-password')
        originalId = password.id
        const current = loadPersonalConfig(host.personalPath)
        await savePersonalConfig(host.personalPath, { ...current, revision: 2, environments: [{ ...current.environments[0]!, credential: { kind: 'managed', credentialId: originalId } }] }, 1)
        revision = 2
      }
      let sent = false
      let started = false
      const cEdit = vi.fn(async (_input: unknown, operation: { assertCurrent(): void; onRemoteStart?: () => void }) => {
        await Promise.resolve()
        const materialPath = join(host.credentialRoot, kind === 'key' ? 'keys' : 'secrets', originalId)
        const files = openWindowsPersonalFiles(materialPath)
        try { files.writeBytes(materialPath, Buffer.from(`replaced-${kind}-material`, 'utf8')) }
        finally { files.close() }
        operation.assertCurrent()
        operation.onRemoteStart?.()
        started = true
        sent = true
      })
      host.registry.remoteInitiator = { kind: 'wsl', distribution: 'Debian', user: 'alice' }
      host.registry.remoteWindowsOpenSshInitiatorRuntime = undefined
      host.registry.remoteWslInitiatorRuntime = { personalManagement: { editAccessKey: cEdit } }
      const failure = await call(host.registry, revision).catch(error => error)
      expect(failure).toMatchObject({ code: 'personal-config-conflict' })
      expect(sent).toBe(false)
      expect(started).toBe(false)
      expect(cEdit).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(failure)).not.toContain('c-race-synthetic-password')
      expect(JSON.stringify(failure)).not.toContain('replaced-')
      expect(loadPersonalConfig(host.personalPath).environments[0]!.credential.kind === 'managed'
        ? loadPersonalConfig(host.personalPath).environments[0]!.credential.accessKeyId : 'attached').toBeUndefined()
      expect(new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list().some(entry => entry.purpose === 'access-key')).toBe(false)
    }
  })

})
