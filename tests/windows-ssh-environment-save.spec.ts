/** Windows sshEnvironmentSave transaction tests: scan-token custody, derived trust writes, alias resolution and CAS failure atomicity. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { loadPersonalConfig, savePersonalConfig, type PersonalConfig, type PersonalEnvironment } from '../src/remote/personal/config.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { resolveWindowsSshConfigIdentity, scanWindowsOpenSshHostKeys } from '../src/remote/initiator/windows-openssh-runtime.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { WindowsScanTokens } from '../src/remote/personal/windows-management-environments.ts'

vi.mock('../src/remote/initiator/windows-openssh-runtime.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/remote/initiator/windows-openssh-runtime.ts')>()
  return { ...actual, scanWindowsOpenSshHostKeys: vi.fn(), resolveWindowsSshConfigIdentity: vi.fn() }
})

const scan = vi.mocked(scanWindowsOpenSshHostKeys)
const resolveIdentity = vi.mocked(resolveWindowsSshConfigIdentity)
const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-winenvsave-')); dirs.push(dir); return dir }
const B = { kind: 'windows-openssh' as const }
const FP = `SHA256:${'A'.repeat(43)}`
const KEY_LINE = `build.internal ssh-ed25519 ${'A'.repeat(64)}`
const scannedKey = { type: 'ssh-ed25519', fingerprint: FP, line: KEY_LINE }

afterEach(() => {
  vi.restoreAllMocks()
  scan.mockReset()
  resolveIdentity.mockReset()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const config = (environments: PersonalEnvironment[] = [], revision = 1): PersonalConfig => ({ schemaVersion: 2, revision, environments, bindings: [] })

const personal = async (initial = config(), choice: object = B): Promise<{ personalPath: string; credentialRoot: string }> => {
  const root = tmp()
  const personalPath = join(root, 'private', 'remote-personal.json')
  const credentialRoot = join(root, 'cred')
  await savePersonalConfig(personalPath, initial, 0)
  await saveWindowsInitiatorSelection(personalPath, 0, choice as never)
  return { personalPath, credentialRoot }
}

const wiredRegistry = (host: { personalPath: string; credentialRoot: string }) => ({
  remoteEnabled: true,
  remoteMode: 'personal',
  remotePersonalPath: host.personalPath,
  remoteCredentialRoot: host.credentialRoot,
  remoteInitiator: B,
  windowsScanTokens: new WindowsScanTokens(),
  remoteStatus: { state: 'ready' },
  remoteWslRuntimeDistributions: [],
  remoteWindowsOpenSshInitiatorRuntime: {},
  remoteWslInitiatorRuntime: undefined,
  remoteWindowsPersonalManagementDigest: 'management-proof',
  refreshRemotePersonal: vi.fn(async () => {}),
  onRemoteChange: vi.fn(() => () => {}),
})

const call = async (registry: unknown, request: object): Promise<never> =>
  await handlePersonalEndpoint(undefined as never, registry as never, undefined, { endpoint: 'sshEnvironmentSave', sessionId: 's', ...request } as never) as never

const managedDraft = (credentialId: string, overrides: object = {}) => ({
  environmentId: 'dev-box', platform: 'linux',
  endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
  credential: { kind: 'managed', credentialId },
  ...overrides,
})

const savePasswordCredential = async (credentialRoot: string): Promise<string> => {
  const record = await new WindowsCredentialStore(credentialRoot, undefined, undefined, true).savePassword('deploy password', 'secret')
  return record.id
}

const scanToken = async (registry: ReturnType<typeof wiredRegistry>): Promise<string> => {
  scan.mockResolvedValue([scannedKey])
  const answer = await handlePersonalEndpoint(undefined as never, registry as never, undefined, { endpoint: 'sshHostKeyScan', sessionId: 's', hostname: 'build.internal', port: 22 } as never) as { token: string }
  return answer.token
}

describe.skipIf(process.platform !== 'win32')('Windows SSH environment save', () => {
  it('creates a managed environment with a scan token, password metadata, and exact derived trust files', async () => {
    const host = await personal()
    const registry = wiredRegistry(host)
    const credentialId = await savePasswordCredential(host.credentialRoot)
    const token = await scanToken(registry)

    const answer = await call(registry, {
      revision: 1, intent: 'create', fingerprint: FP, hostKeyToken: token,
      environment: managedDraft(credentialId, { credential: { kind: 'managed', credentialId, accessKeyId: 'badbadbadbad' } }),
    })
    expect(answer).toMatchObject({ revision: 2, environments: [{ environmentId: 'dev-box', hostKey: FP }] })
    const stored = loadPersonalConfig(host.personalPath)
    expect(stored.revision).toBe(2)
    expect(stored.environments[0]).toMatchObject({
      endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
      credential: { kind: 'managed', credentialId }, hostKey: FP, helper: null,
    })
    expect(stored.environments[0]?.credential.kind).toBe('managed')
    expect(stored.environments[0]?.credential.kind === 'managed' ? stored.environments[0].credential.accessKeyId : undefined).toBeUndefined()
    expect(stored.environments[0]?.identityId).toMatch(/^[0-9a-f-]{36}$/u)
    expect(readFileSync(win32.join(host.credentialRoot, 'known_hosts'), 'utf8')).toContain(KEY_LINE)
    const sshConfig = readFileSync(win32.join(host.credentialRoot, 'ssh_config'), 'utf8')
    expect(sshConfig).toContain('Host dsh-dev-box')
    expect(sshConfig).toContain('HostName build.internal')
    expect(sshConfig).toContain('User builder')
    expect(registry.refreshRemotePersonal).toHaveBeenCalledTimes(1)

    await expect(call(registry, {
      revision: 2, intent: 'update', fingerprint: FP, hostKeyToken: token,
      environment: managedDraft(credentialId),
    })).rejects.toMatchObject({ code: 'host-key-token-expired' })
    expect(loadPersonalConfig(host.personalPath).revision).toBe(2)
  })

  it('requires a token for a new identity and never writes trust files on stale CAS', async () => {
    const host = await personal()
    const registry = wiredRegistry(host)
    const credentialId = await savePasswordCredential(host.credentialRoot)
    await expect(call(registry, {
      revision: 1, intent: 'create', fingerprint: FP,
      environment: managedDraft(credentialId),
    })).rejects.toMatchObject({ code: 'host-key-token-required' })
    expect(loadPersonalConfig(host.personalPath).environments).toEqual([])

    const token = await scanToken(registry)
    await expect(call(registry, {
      revision: 0, intent: 'create', fingerprint: FP, hostKeyToken: token,
      environment: managedDraft(credentialId),
    })).rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(existsSync(win32.join(host.credentialRoot, 'known_hosts'))).toBe(false)
    expect(existsSync(win32.join(host.credentialRoot, 'ssh_config'))).toBe(false)
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
  })

  it('rejects a missing managed credential record without touching the config', async () => {
    const host = await personal()
    const registry = wiredRegistry(host)
    new WindowsCredentialStore(host.credentialRoot, undefined, undefined, true)
    const token = await scanToken(registry)
    await expect(call(registry, {
      revision: 1, intent: 'create', fingerprint: FP, hostKeyToken: token,
      environment: managedDraft('0123456789ab'),
    })).rejects.toMatchObject({ code: 'credential-not-found' })
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
    expect(existsSync(win32.join(host.credentialRoot, 'known_hosts'))).toBe(false)
  })


  it('refuses exec when the tightened preserved-helper rule has no compatible helper', async () => {
    const host = await personal()
    const registry = wiredRegistry(host)
    const credentialId = await savePasswordCredential(host.credentialRoot)
    const token = await scanToken(registry)
    await expect(call(registry, {
      revision: 1, intent: 'create', fingerprint: FP, hostKeyToken: token,
      environment: managedDraft(credentialId, {
        exec: { shell: ['sh'], env: {}, maxTimeoutMs: 1000, stdoutLimit: 1024, stderrLimit: 1024, terminateGraceMs: 0 },
      }),
    })).rejects.toMatchObject({ code: 'exec-requires-helper' })
    expect(loadPersonalConfig(host.personalPath).environments).toEqual([])
  })

  it('saves an alias-only environment without requiring managed derived files', async () => {
    const root = tmp()
    const personalPath = join(root, 'private', 'remote-personal.json')
    const credentialRoot = join(root, 'cred')
    await savePersonalConfig(personalPath, config(), 0)
    await saveWindowsInitiatorSelection(personalPath, 0, B)
    const host = { personalPath, credentialRoot }
    const registry = wiredRegistry(host)
    resolveIdentity.mockResolvedValue({ endpoint: { hostname: 'alias.internal', port: 2222, user: 'deploy' }, fingerprint: FP })
    const token = registry.windowsScanTokens.remember({
      initiator: B, selectionRevision: 1, paths: host,
      hostname: 'alias.internal', port: 2222, alias: 'prod', user: 'deploy', keys: [{ type: 'known-hosts', fingerprint: FP, line: '' }],
    })
    const answer = await call(registry, {
      revision: 1, intent: 'create', fingerprint: FP, hostKeyToken: token,
      environment: {
        environmentId: 'alias-box', platform: 'linux',
        endpoint: { hostname: 'alias.internal', port: 2222, user: 'deploy' },
        credential: { kind: 'ssh-config', alias: 'prod' },
      },
    })
    expect(answer).toMatchObject({ revision: 2, environments: [{ environmentId: 'alias-box' }] })
    expect(loadPersonalConfig(personalPath).environments[0]).toMatchObject({
      endpoint: { hostname: 'alias.internal', port: 2222, user: 'deploy' }, hostKey: FP,
    })
    expect(existsSync(win32.join(credentialRoot, 'ssh_config'))).toBe(false)
    expect(existsSync(win32.join(credentialRoot, 'known_hosts'))).toBe(false)
  })

  it('rejects alias endpoint drift without a fresh token and accepts authoritative drift with one', async () => {
    const existing: PersonalEnvironment = {
      environmentId: 'alias-box', platform: 'linux', identityId: '11111111-2222-4333-8444-555555555555',
      endpoint: { hostname: 'alias.internal', port: 2222, user: 'deploy' },
      credential: { kind: 'ssh-config', alias: 'prod' }, hostKey: FP, helper: null,
    }
    const host = await personal(config([existing]))
    const registry = wiredRegistry(host)
    resolveIdentity.mockResolvedValue({ endpoint: { hostname: 'new.internal', port: 2222, user: 'deploy' }, fingerprint: FP })
    await expect(call(registry, {
      revision: 1, intent: 'update', fingerprint: FP,
      environment: {
        environmentId: 'alias-box', platform: 'linux',
        endpoint: { hostname: 'alias.internal', port: 2222, user: 'deploy' },
        credential: { kind: 'ssh-config', alias: 'prod' },
      },
    })).rejects.toMatchObject({ code: 'host-key-mismatch' })

    const token = registry.windowsScanTokens.remember({
      initiator: B, selectionRevision: 1, paths: host,
      hostname: 'new.internal', port: 2222, alias: 'prod', user: 'deploy', keys: [{ type: 'known-hosts', fingerprint: FP, line: '' }],
    })
    await call(registry, {
      revision: 1, intent: 'update', fingerprint: FP, hostKeyToken: token,
      environment: {
        environmentId: 'alias-box', platform: 'linux',
        endpoint: { hostname: 'alias.internal', port: 2222, user: 'deploy' },
        credential: { kind: 'ssh-config', alias: 'prod' },
      },
    })
    const stored = loadPersonalConfig(host.personalPath).environments[0]
    expect(stored?.endpoint.hostname).toBe('new.internal')
    expect(stored?.identityId).not.toBe(existing.identityId)
  })

  it('fails closed when the selection changes after scanning and does not write trust', async () => {
    const host = await personal()
    const registry = wiredRegistry(host)
    const credentialId = await savePasswordCredential(host.credentialRoot)
    const token = await scanToken(registry)
    await saveWindowsInitiatorSelection(host.personalPath, 1, B)
    await expect(call(registry, {
      revision: 1, intent: 'create', fingerprint: FP, hostKeyToken: token,
      environment: managedDraft(credentialId),
    })).rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(loadPersonalConfig(host.personalPath).environments).toEqual([])
    expect(existsSync(win32.join(host.credentialRoot, 'known_hosts'))).toBe(false)
  })

  it('validates intent before mutation', async () => {
    const host = await personal()
    const registry = wiredRegistry(host)
    const credentialId = await savePasswordCredential(host.credentialRoot)
    const token = await scanToken(registry)
    await expect(call(registry, {
      revision: 1, intent: 'update', fingerprint: FP, hostKeyToken: token,
      environment: managedDraft(credentialId),
    })).rejects.toMatchObject({ code: 'environment-not-found' })
    expect(loadPersonalConfig(host.personalPath).revision).toBe(1)
  })

  it('preserves identity, helper and proven access key on a metadata-only managed update', async () => {
    const helper = { nodePath: '/usr/bin/node', helperPath: '/opt/dsh/helper.js', sha256: 'a'.repeat(64), protocol: 1 }
    const credentialId = '0123456789ab'
    const accessKeyId = 'aa11bb22cc33'
    const existing: PersonalEnvironment = {
      environmentId: 'dev-box', platform: 'linux', identityId: '11111111-2222-4333-8444-555555555555',
      endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
      credential: { kind: 'managed', credentialId, accessKeyId }, hostKey: FP, helper,
    }
    const host = await personal(config([existing]))
    new WindowsCredentialStore(host.credentialRoot, undefined, undefined, true)
    const metadataPath = win32.join(host.credentialRoot, 'credentials.json')
    const files = openWindowsPersonalFiles(metadataPath)
    try {
      files.write(metadataPath, [
        { id: credentialId, label: 'deploy password', kind: 'password', createdAt: new Date().toISOString() },
        { id: accessKeyId, label: 'env-dev-box', kind: 'key', createdAt: new Date().toISOString(), purpose: 'access-key', environmentId: 'dev-box' },
      ])
    } finally { files.close() }
    const registry = wiredRegistry(host)

    await call(registry, {
      revision: 1, intent: 'update', fingerprint: FP,
      environment: { ...managedDraft(credentialId), displayName: 'renamed' },
    })
    const stored = loadPersonalConfig(host.personalPath).environments[0]
    expect(stored).toMatchObject({ displayName: 'renamed', identityId: existing.identityId, helper, hostKey: FP })
    expect(stored?.credential).toEqual({ kind: 'managed', credentialId, accessKeyId })
    expect(existsSync(win32.join(host.credentialRoot, 'known_hosts'))).toBe(false)
    expect(existsSync(win32.join(host.credentialRoot, 'ssh_config'))).toBe(true)
  })

  it('resolves ssh-config aliases through the wired C personal backend', async () => {
    const wslInitiator = { kind: 'wsl' as const, distribution: 'Debian', user: 'alice' }
    const host = await personal(config(), { kind: 'wsl', distribution: 'Debian' })
    const resolveC = vi.fn(async () => ({ endpoint: { hostname: 'c.internal', port: 22, user: 'deploy' }, fingerprint: FP }))
    const registry = {
      ...wiredRegistry(host), remoteInitiator: wslInitiator,
      remoteWindowsOpenSshInitiatorRuntime: undefined,
      remoteWslInitiatorRuntime: { personalManagement: { resolveIdentity: resolveC } },
    }
    const token = registry.windowsScanTokens.remember({
      initiator: wslInitiator, selectionRevision: 1, paths: host,
      hostname: 'c.internal', port: 22, alias: 'prod', user: 'deploy', keys: [{ type: 'known-hosts', fingerprint: FP, line: '' }],
    })
    await call(registry, {
      revision: 1, intent: 'create', fingerprint: FP, hostKeyToken: token,
      environment: {
        environmentId: 'c-box', platform: 'linux',
        endpoint: { hostname: 'c.internal', port: 22, user: 'deploy' },
        credential: { kind: 'ssh-config', alias: 'prod' },
      },
    })
    expect(resolveC).toHaveBeenCalledWith('prod', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(resolveIdentity).not.toHaveBeenCalled()
    expect(loadPersonalConfig(host.personalPath).environments[0]?.endpoint.hostname).toBe('c.internal')
  })


  it('refuses a scan token when the initiator reference changed', async () => {
    const host = await personal()
    const registry = wiredRegistry(host)
    const credentialId = await savePasswordCredential(host.credentialRoot)
    const token = await scanToken(registry)
    registry.remoteInitiator = { kind: 'windows-openssh' }
    await expect(call(registry, {
      revision: 1, intent: 'create', fingerprint: FP, hostKeyToken: token,
      environment: managedDraft(credentialId),
    })).rejects.toMatchObject({ code: 'personal-config-conflict' })
    expect(loadPersonalConfig(host.personalPath).environments).toEqual([])
    expect(existsSync(win32.join(host.credentialRoot, 'known_hosts'))).toBe(false)
  })

})
