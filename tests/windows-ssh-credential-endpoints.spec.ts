/** W5 3D Windows local credential endpoints: protected CRUD metadata without network or operator SSH access. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { windowsOpenSshCommands } from '../src/remote/initiator/windows-openssh.ts'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { loadPersonalConfig, savePersonalConfig, type PersonalConfig, type PersonalEnvironment } from '../src/remote/personal/config.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'
import { withWindowsManagementLock } from '../src/remote/personal/windows-management-lock.ts'
import { createFixtureWorkspace, type FixtureWorkspace } from './support/temp-workspace.ts'

const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-wincred-endpoint-')); dirs.push(dir); return dir }
let fixture: FixtureWorkspace

afterEach(() => {
  fixture?.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const emptyConfig = (environments: PersonalEnvironment[] = [], revision = 1): PersonalConfig => ({
  schemaVersion: 2, revision, environments, bindings: [],
})

const personal = async (initial: PersonalConfig): Promise<{ personalPath: string; credentialRoot: string }> => {
  const root = tmp()
  const personalPath = join(root, 'private', 'remote-personal.json')
  const credentialRoot = join(root, 'credentials')
  await savePersonalConfig(personalPath, initial, 0)
  return { personalPath, credentialRoot }
}

const registryFor = (host: { personalPath: string; credentialRoot: string }, enabled = true) => ({
  remoteEnabled: enabled,
  remoteMode: 'personal',
  remotePersonalPath: host.personalPath,
  remoteCredentialRoot: host.credentialRoot,
  remoteInitiator: undefined,
  remoteWslRuntimeDistributions: [],
  remoteWindowsOpenSshInitiatorRuntime: undefined,
  remoteWslInitiatorRuntime: undefined,
  refreshRemotePersonal: vi.fn(async () => {}),
})

const call = async (registry: unknown, request: object): Promise<any> =>
  await handlePersonalEndpoint(undefined as never, registry as never, undefined, { sessionId: 's', ...request } as never)

const managedEnvironment = (credential: PersonalEnvironment['credential'], environmentId = 'dev-box'): PersonalEnvironment => ({
  environmentId, platform: 'linux',
  endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
  credential, hostKey: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', helper: null,
})

const expectCode = async (operation: Promise<unknown>, code: string): Promise<void> => {
  await expect(operation).rejects.toMatchObject({ code })
}

describe.skipIf(process.platform !== 'win32')('Windows SSH credential endpoints', () => {
  it('generates, stores a password and imports an unencrypted key without an initiator or revision change', async (context) => {
    const { keygen } = windowsOpenSshCommands()
    if (!existsSync(keygen)) context.skip('Windows OpenSSH Client is not installed')
    fixture = createFixtureWorkspace('windows-credential-crud')
    const host = await personal(emptyConfig([], 7))
    const registry = registryFor(host)

    const generatedState = await call(registry, { endpoint: 'sshCredentialGenerate', label: 'generated endpoint key' })
    const generated = generatedState.credentials.find((entry: any) => entry.label === 'generated endpoint key')
    expect(generated).toMatchObject({ kind: 'key', label: 'generated endpoint key' })
    expect(generated.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/u)
    expect(generated.publicKey).toMatch(/^ssh-ed25519 /u)
    expect(generated).not.toHaveProperty('privateKey')
    expect(generated).not.toHaveProperty('password')
    expect(generatedState.revision).toBe(7)

    const passwordState = await call(registry, { endpoint: 'sshCredentialPassword', label: 'endpoint password', password: 'synthetic-password' })
    const password = passwordState.credentials.find((entry: any) => entry.label === 'endpoint password')
    expect(password).toMatchObject({ kind: 'password', label: 'endpoint password' })
    expect(password).not.toHaveProperty('password')
    expect(password).not.toHaveProperty('secretFile')
    expect(JSON.stringify(passwordState)).not.toContain('synthetic-password')

    const importPath = join(tmp(), 'import-fixture')
    execFileSync(keygen, ['-q', '-t', 'ed25519', '-N', '', '-f', importPath], { stdio: 'ignore', timeout: 10000 })
    const privateKey = readFileSync(importPath, 'utf8')
    const importedState = await call(registry, { endpoint: 'sshCredentialImport', label: 'imported endpoint key', privateKey, passphrase: '' })
    const imported = importedState.credentials.find((entry: any) => entry.label === 'imported endpoint key')
    expect(imported).toMatchObject({ kind: 'key', label: 'imported endpoint key' })
    expect(imported.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/u)
    expect(imported).not.toHaveProperty('privateKey')

    expect(loadPersonalConfig(host.personalPath).revision).toBe(7)
    expect(registry.refreshRemotePersonal).not.toHaveBeenCalled()
  })

  it('rejects malformed imports and accepts or rejects encrypted keys by passphrase without leaks or staging residue', async (context) => {
    const { keygen } = windowsOpenSshCommands()
    if (!existsSync(keygen)) context.skip('Windows OpenSSH Client is not installed')
    fixture = createFixtureWorkspace('windows-credential-import-encrypted')
    const host = await personal(emptyConfig())
    const registry = registryFor(host)
    const first = await call(registry, { endpoint: 'sshCredentialPassword', label: 'kept password', password: 'kept-secret' })
    const count = first.credentials.length

    await expectCode(call(registry, { endpoint: 'sshCredentialImport', label: 'bad', privateKey: 'not a private key' }), 'credential-import-failed')

    const encryptedPath = join(tmp(), 'encrypted-import')
    execFileSync(keygen, ['-q', '-t', 'ed25519', '-N', 'synthetic-passphrase', '-f', encryptedPath], { stdio: 'ignore', timeout: 10000 })
    const encrypted = readFileSync(encryptedPath, 'utf8')
    const importedState = await call(registry, {
      endpoint: 'sshCredentialImport', label: 'encrypted', privateKey: encrypted, passphrase: 'synthetic-passphrase',
    })
    const imported = importedState.credentials.find((entry: any) => entry.label === 'encrypted')
    expect(imported).toMatchObject({ kind: 'key', label: 'encrypted' })
    expect(imported.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/u)
    expect(JSON.stringify(importedState)).not.toContain('synthetic-passphrase')
    const finalKey = join(host.credentialRoot, 'keys', imported.id)
    const derived = execFileSync(keygen, ['-y', '-f', finalKey], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 }).trim()
    expect(derived.split(/\s+/u).slice(0, 2)).toEqual(imported.publicKey.split(/\s+/u).slice(0, 2))

    const wrongPath = join(tmp(), 'encrypted-wrong')
    execFileSync(keygen, ['-q', '-t', 'ed25519', '-N', 'right-passphrase', '-f', wrongPath], { stdio: 'ignore', timeout: 10000 })
    let wrongError: unknown
    try {
      await call(registry, {
        endpoint: 'sshCredentialImport', label: 'wrong encrypted', privateKey: readFileSync(wrongPath, 'utf8'), passphrase: 'wrong-passphrase',
      })
    } catch (error) {
      wrongError = error
    }
    expect(wrongError).toMatchObject({ code: 'credential-import-failed' })
    expect(String((wrongError as Error).message)).not.toContain('wrong-passphrase')
    expect(String((wrongError as Error).stack)).not.toContain('wrong-passphrase')

    const after = new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list()
    expect(after).toHaveLength(count + 1)
    expect(readdirSync(join(host.credentialRoot, 'keys')).filter(name => name.includes('.dsh-key-'))).toEqual([])
    expect(readdirSync(join(host.credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-askpass-'))).toEqual([])
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
  })

  it('refuses removal referenced as either credential or access key, then removes when unused', async () => {
    fixture = createFixtureWorkspace('windows-credential-remove')
    const host = await personal(emptyConfig())
    const registry = registryFor(host)
    const state = await call(registry, { endpoint: 'sshCredentialPassword', label: 'remove me', password: 'remove-secret' })
    const credential = state.credentials.find((entry: any) => entry.label === 'remove me')
    const accessState = await call(registry, { endpoint: 'sshCredentialPassword', label: 'remove access key', password: 'access-secret' })
    const accessKey = accessState.credentials.find((entry: any) => entry.label === 'remove access key')

    await savePersonalConfig(host.personalPath, emptyConfig([
      managedEnvironment({ kind: 'managed', credentialId: credential.id }),
      managedEnvironment({ kind: 'managed', credentialId: '0123456789ab', accessKeyId: accessKey.id }, 'access-user'),
    ], 2), 1)
    await expectCode(call(registry, { endpoint: 'sshCredentialRemove', id: credential.id }), 'credential-in-use')
    await expectCode(call(registry, { endpoint: 'sshCredentialRemove', id: accessKey.id }), 'credential-in-use')
    expect(new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list().some(entry => entry.id === credential.id)).toBe(true)

    await savePersonalConfig(host.personalPath, emptyConfig([], 3), 2)
    const removed = await call(registry, { endpoint: 'sshCredentialRemove', id: credential.id })
    expect(removed.credentials.some((entry: any) => entry.id === credential.id)).toBe(false)
    expect(existsSync(join(host.credentialRoot, 'secrets', credential.id))).toBe(false)
    expect(loadPersonalConfig(host.personalPath).revision).toBe(3)
    expect(registry.refreshRemotePersonal).not.toHaveBeenCalled()
  })

  it('checks enablement before I/O and keeps missing-root removal fail-closed', async () => {
    fixture = createFixtureWorkspace('windows-credential-gates')
    const host = await personal(emptyConfig())
    await expectCode(call(registryFor(host, false), { endpoint: 'sshCredentialGenerate', label: 'disabled' }), 'remote-personal-unavailable')
    expect(existsSync(host.credentialRoot)).toBe(false)

    const registry = registryFor(host)
    await expectCode(call(registry, { endpoint: 'sshCredentialRemove', id: 'aaaaaaaaaaaa' }), 'credential-root-unsafe')
    expect(existsSync(host.credentialRoot)).toBe(false)

    await call(registry, { endpoint: 'sshCredentialPassword', label: 'existing root', password: 'secret' })
    await expectCode(call(registry, { endpoint: 'sshCredentialRemove', id: 'aaaaaaaaaaaa' }), 'credential-not-found')
  })

  it('refuses credential removal while the cross-Host management lease is held', async () => {
    fixture = createFixtureWorkspace('windows-credential-lease')
    const host = await personal(emptyConfig())
    const registry = registryFor(host)
    const state = await call(registry, { endpoint: 'sshCredentialPassword', label: 'leased', password: 'secret' })
    const credential = state.credentials.find((entry: any) => entry.label === 'leased')

    await withWindowsManagementLock(host.personalPath, false, async () => {
      await expectCode(call(registry, { endpoint: 'sshCredentialRemove', id: credential.id }), 'personal-config-conflict')
    })
    expect(new WindowsCredentialStore(host.credentialRoot, undefined, undefined, false).list().some(entry => entry.id === credential.id)).toBe(true)
  })
})
