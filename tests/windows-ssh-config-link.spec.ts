/** W5 3D B protected user ssh_config Link and restore primitive on isolated NTFS fixtures. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { windowsSystem32 } from '../src/remote/initiator/windows-openssh.ts'
import { handlePersonalEndpoint } from '../src/remote/personal-endpoints.ts'
import { loadPersonalConfig, savePersonalConfig } from '../src/remote/personal/config.ts'
import { linkWindowsSshConfig, proveWindowsManagedUserInclude, restoreWindowsSshConfig } from '../src/remote/personal/windows-config-link.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { saveWindowsInitiatorSelection } from '../src/remote/personal/windows-initiator-selection.ts'
import { isLeadingManagedInclude, recordWindowsKnownHost, renderWindowsSshConfig, windowsManagedIncludeLine } from '../src/remote/personal/windows-ssh-files.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'
import { windowsOpenSshCommands } from '../src/remote/initiator/windows-openssh.ts'

const mocked = vi.hoisted(() => ({ home: '' }))
vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => mocked.home }
})

const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-winlink-')); dirs.push(dir); return dir }
const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
const managedFixtureText = '# managed fixture' + String.fromCharCode(10)
const replacementFixtureText = '# replacement managed bytes' + String.fromCharCode(10)

beforeEach(() => { mocked.home = '' })
afterEach(() => {
  vi.restoreAllMocks()
  mocked.home = ''
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const userConfigPath = (home: string): string => join(home, '.ssh', 'config')

const writeProtected = (path: string, bytes: Buffer, createParent = false): void => {
  const files = openWindowsPersonalFiles(path, createParent)
  try { files.writeBytes(path, bytes) }
  finally { files.close() }
}

const seedHome = (original?: Buffer): { home: string; config: string } => {
  const root = tmp()
  const home = join(root, 'home')
  mkdirSync(home)
  const config = userConfigPath(home)
  const files = openWindowsPersonalFiles(config, true)
  try { if (original !== undefined) files.writeBytes(config, original) }
  finally { files.close() }
  return { home, config }
}

const seedDerived = (): string => {
  const root = tmp()
  const credentialRoot = join(root, 'credentials')
  const derived = join(credentialRoot, 'ssh_config')
  writeProtected(derived, Buffer.from('# managed fixture\n'), true)
  return credentialRoot
}

const backupNames = (home: string): string[] => readdirSync(join(home, '.ssh')).filter(name => name.startsWith('config.dsh-backup-'))

const expectSyncCode = (operation: () => unknown, code: string): void => {
  try {
    operation()
  } catch (error) {
    expect(error).toMatchObject({ code })
    return
  }
  throw new Error(`expected error ${code}`)
}

const cHostKeyMaterial = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 9)])
const cHostKeyLine = `build.internal ssh-ed25519 ${cHostKeyMaterial.toString('base64')}`
const cHostFingerprint = `SHA256:${createHash('sha256').update(cHostKeyMaterial).digest('base64').replace(/=+$/u, '')}`
const C = { kind: 'wsl' as const, distribution: 'Debian', user: 'alice' }

async function seedCFixture(withKey: boolean): Promise<{
  registry: Record<string, unknown>
  personalPath: string
  credentialRoot: string
  originalKey: Buffer
  publishLink: ReturnType<typeof vi.fn>
  linkStatus: ReturnType<typeof vi.fn>
}> {
  const root = tmp()
  const personalPath = join(root, 'private', 'remote-personal.json')
  const credentialRoot = join(root, 'credentials')
  const store = new WindowsCredentialStore(credentialRoot)
  const original = await store.generate('original managed key')
  const password = await store.savePassword('original password', 'wire-password-must-not-cross')
  const originalKey = new WindowsCredentialStore(credentialRoot, undefined, undefined, false).readKey(original.id)!
  const managed = {
    environmentId: 'dev-box', platform: 'linux' as const, identityId: '11111111-2222-4333-8444-555555555555',
    endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
    credential: { kind: 'managed' as const, credentialId: original.id },
    hostKey: cHostFingerprint, helper: null,
  }
  const passwordBacked = {
    ...managed,
    environmentId: 'pass-box',
    identityId: '22222222-2222-4333-8444-555555555555',
    credential: { kind: 'managed' as const, credentialId: password.id },
  }
  await savePersonalConfig(personalPath, { schemaVersion: 2, revision: 5, environments: withKey ? [managed, passwordBacked] : [], bindings: [] }, 0)
  await saveWindowsInitiatorSelection(personalPath, 0, { kind: 'wsl', distribution: C.distribution })
  recordWindowsKnownHost(credentialRoot, 'build.internal', 22, [cHostKeyLine])
  const publishLink = vi.fn(async (input: any, operation: { assertCurrent(): void }) => {
    operation.assertCurrent()
    return { store: input.store, digest: input.digest, userConfigDigest: 'f'.repeat(64) }
  })
  const linkStatus = vi.fn(async (input: any, operation: { assertCurrent(): void }) => {
    operation.assertCurrent()
    return true
  })
  const registry = {
    remoteEnabled: true, remoteMode: 'personal', remotePersonalPath: personalPath, remoteCredentialRoot: credentialRoot,
    remoteInitiator: C, remoteStatus: { state: 'ready' }, remoteWslRuntimeDistributions: [],
    remoteWindowsOpenSshInitiatorRuntime: undefined, remoteWslInitiatorRuntime: { personalManagement: { publishLink, linkStatus } },
    remoteWindowsPersonalManagementDigest: 'proof', refreshRemotePersonal: vi.fn(async () => {}), onRemoteChange: vi.fn(() => () => {}),
  }
  return { registry, personalPath, credentialRoot, originalKey, publishLink, linkStatus }
}

it('recognizes the managed Include only as the first effective directive', () => {
  const include = 'Include "C:/test/ssh_config"'
  expect(isLeadingManagedInclude(`# comment\r\n\r\n  ${include}\r\n`, include)).toBe(true)
  expect(isLeadingManagedInclude(`ServerAliveInterval 30\r\n${include}\r\n`, include)).toBe(false)
})

describe.skipIf(process.platform !== 'win32')('Windows protected SSH config Link', () => {
  it('installs a leading Include with an exact protected same-directory backup and restores it', () => {
    const original = Buffer.from('# fixture comment\r\n\r\nHost existing\r\n  HostName old.internal\r\n', 'utf8')
    const { home, config } = seedHome(original)
    const credentialRoot = seedDerived()
    const include = windowsManagedIncludeLine(credentialRoot)

    const receipt = linkWindowsSshConfig(credentialRoot, managedFixtureText, () => {}, home)
    expect(receipt?.backupName).toMatch(/^config\.dsh-backup-[0-9a-f-]{36}$/u)
    const expected = Buffer.concat([Buffer.from(`${include}\n`, 'utf8'), original])
    expect(readFileSync(config)).toEqual(expected)
    expect(receipt?.installedDigest).toBe(sha(expected))
    const backup = join(home, '.ssh', receipt!.backupName!)
    expect(readFileSync(backup)).toEqual(original)
    expect(receipt?.backupDigest).toBe(sha(original))
    const proof = openWindowsPersonalFiles(backup)
    try { expect(proof.fileState(backup)).toBeDefined() }
    finally { proof.close() }

    expect(linkWindowsSshConfig(credentialRoot, managedFixtureText, () => {}, home)).toBeUndefined()
    expect(backupNames(home)).toHaveLength(1)

    restoreWindowsSshConfig(receipt!, home)
    expect(readFileSync(config)).toEqual(original)
    expect(readFileSync(backup)).toEqual(original)
    // Restoration is not deletion: the proven backup remains an operator-visible artifact.
    expect(existsSync(backup)).toBe(true)
  })

  it('moves a misplaced global Include, proves admission, and restores the original bytes', () => {
    const credentialRoot = seedDerived()
    const include = windowsManagedIncludeLine(credentialRoot)
    const preamble = '# local settings\r\nServerAliveInterval 30\r\n'
    const conditional = `Host=existing\r\n  ${include}\r\n`
    const original = Buffer.from(`${preamble}${include}\r\n${conditional}`)
    const { home, config } = seedHome(original)
    expectSyncCode(() => proveWindowsManagedUserInclude(credentialRoot, home), 'ssh-config-link-failed')
    const receipt = linkWindowsSshConfig(credentialRoot, managedFixtureText, () => {}, home)
    expect(readFileSync(config, 'utf8')).toBe(`${include}\n${preamble}${conditional}`)
    expect(proveWindowsManagedUserInclude(credentialRoot, home).stamp).toMatch(/^[0-9a-f]{64}$/u)
    expect(linkWindowsSshConfig(credentialRoot, managedFixtureText, () => {}, home)).toBeUndefined()
    restoreWindowsSshConfig(receipt!, home)
    expect(readFileSync(config)).toEqual(original)
  })

  it('refuses to invent a missing derived managed config', () => {
    const original = Buffer.from('Host no-derived\r\n  HostName no-derived.internal\r\n', 'utf8')
    const { home, config } = seedHome(original)
    const root = tmp()
    const credentialRoot = join(root, 'credentials')
    const probe = openWindowsPersonalFiles(join(credentialRoot, 'ssh_config'), true)
    probe.close()
    expectSyncCode(() => linkWindowsSshConfig(credentialRoot, managedFixtureText, () => {}, home), 'ssh-config-link-failed')
    expect(readFileSync(config)).toEqual(original)
  })

  it('creates only a protected missing .ssh store and never invents a restore backup', () => {
    const root = tmp()
    const home = join(root, 'home')
    mkdirSync(home)
    mocked.home = home
    const credentialRoot = seedDerived()
    const receipt = linkWindowsSshConfig(credentialRoot, managedFixtureText, () => {}, home)
    expect(receipt?.backupName).toBeUndefined()
    const config = userConfigPath(home)
    expect(readFileSync(config).toString('utf8')).toBe(`${windowsManagedIncludeLine(credentialRoot)}\n`)
    expectSyncCode(() => restoreWindowsSshConfig(receipt!, home), 'personal-config-conflict')
    expect(readFileSync(config).toString('utf8')).toBe(`${windowsManagedIncludeLine(credentialRoot)}\n`)
  })

  it('refuses a stale derived config and leaves the user config without a backup', () => {
    const original = Buffer.from(['Host stale-derived', '  HostName stale.internal', ''].join(String.fromCharCode(13, 10)), 'utf8')
    const { home, config } = seedHome(original)
    const credentialRoot = seedDerived()

    expectSyncCode(() => linkWindowsSshConfig(credentialRoot, replacementFixtureText, () => {}, home), 'ssh-config-link-failed')
    expect(readFileSync(config)).toEqual(original)
    expect(backupNames(home)).toEqual([])
  })

  it('refuses a UTF-8 BOM rather than moving it after the Include', () => {
    const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Host bom' + String.fromCharCode(13, 10), 'utf8')])
    const { home, config } = seedHome(original)
    const credentialRoot = seedDerived()

    expectSyncCode(() => linkWindowsSshConfig(credentialRoot, managedFixtureText, () => {}, home), 'ssh-config-link-failed')
    expect(readFileSync(config)).toEqual(original)
    expect(backupNames(home)).toEqual([])
  })

  it('refuses restore after the installed config or backup bytes changed', () => {
    const original = Buffer.from('Host original\r\n  HostName one.internal\r\n', 'utf8')
    const { home, config } = seedHome(original)
    const credentialRoot = seedDerived()
    const receipt = linkWindowsSshConfig(credentialRoot, managedFixtureText, () => {}, home)!
    const linkedBytes = readFileSync(config)

    expectSyncCode(() => restoreWindowsSshConfig({ ...receipt, backupDigest: '0'.repeat(64) }, home), 'personal-config-conflict')
    expect(readFileSync(config)).toEqual(linkedBytes)

    writeProtected(config, Buffer.from('Host changed\r\n  HostName changed.internal\r\n', 'utf8'))
    const changedBytes = readFileSync(config)
    expectSyncCode(() => restoreWindowsSshConfig(receipt, home), 'personal-config-conflict')
    expect(readFileSync(config)).toEqual(changedBytes)

    writeProtected(config, linkedBytes)
    const backup = join(home, '.ssh', receipt.backupName!)
    writeProtected(backup, Buffer.from('swapped backup bytes', 'utf8'))
    expectSyncCode(() => restoreWindowsSshConfig(receipt, home), 'personal-config-conflict')
    expect(readFileSync(config)).toEqual(linkedBytes)
  })

  it('refuses restore when the installed ACL widens and keeps both sides unchanged', () => {
    const original = Buffer.from('Host restore-acl\r\n  HostName restore-acl.internal\r\n', 'utf8')
    const { home, config } = seedHome(original)
    const credentialRoot = seedDerived()
    const receipt = linkWindowsSshConfig(credentialRoot, managedFixtureText, () => {}, home)!
    const linkedBytes = readFileSync(config)
    const backup = join(home, '.ssh', receipt.backupName!)
    const backupBytes = readFileSync(backup)
    execFileSync(join(windowsSystem32(), 'icacls.exe'), [config, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
    expectSyncCode(() => restoreWindowsSshConfig(receipt, home), 'manifest-untrusted')
    expect(readFileSync(config)).toEqual(linkedBytes)
    expect(readFileSync(backup)).toEqual(backupBytes)
  })

  it('refuses linked or widened files without rewriting their bytes', () => {
    const original = Buffer.from('Host acl\r\n  HostName acl.internal\r\n', 'utf8')
    const { home, config } = seedHome(original)
    linkSync(config, join(home, '.ssh', 'config-alias'))
    const credentialRoot = seedDerived()
    const before = readFileSync(config)
    expectSyncCode(() => linkWindowsSshConfig(credentialRoot, managedFixtureText, () => {}, home), 'manifest-untrusted')
    expect(readFileSync(config)).toEqual(before)

    rmSync(join(home, '.ssh', 'config-alias'), { force: true })
    execFileSync(join(windowsSystem32(), 'icacls.exe'), [config, '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
    expectSyncCode(() => linkWindowsSshConfig(credentialRoot, managedFixtureText, () => {}, home), 'manifest-untrusted')
    expect(readFileSync(config)).toEqual(before)
  })

  it('leaves the proven backup but never rolls back after a generation shift before publish', () => {
    const original = Buffer.from('Host generation\r\n  HostName generation.internal\r\n', 'utf8')
    const { home, config } = seedHome(original)
    const credentialRoot = seedDerived()
    let proofs = 0
    const assertCurrent = (): void => {
      proofs += 1
      if (proofs === 3) throw new Error('synthetic shift')
    }
    expectSyncCode(() => linkWindowsSshConfig(credentialRoot, managedFixtureText, assertCurrent, home), 'personal-config-conflict')
    expect(readFileSync(config)).toEqual(original)
    expect(backupNames(home)).toHaveLength(1)
    expect(readFileSync(join(home, '.ssh', backupNames(home)[0]!))).toEqual(original)
  })

  it('answers B RPC state without revision or refresh and defers C', async () => {
    const original = Buffer.from('Host rpc\r\n  HostName rpc.internal\r\n', 'utf8')
    const { home, config } = seedHome(original)
    mocked.home = home
    const credentialRoot = seedDerived()
    const root = tmp()
    const personalPath = join(root, 'private', 'remote-personal.json')
    await savePersonalConfig(personalPath, { schemaVersion: 2, revision: 5, environments: [], bindings: [] }, 0)
    const B = { kind: 'windows-openssh' as const }
    await saveWindowsInitiatorSelection(personalPath, 0, B)
    const registry = {
      remoteEnabled: true, remoteMode: 'personal', remotePersonalPath: personalPath, remoteCredentialRoot: credentialRoot,
      remoteInitiator: B, remoteStatus: { state: 'ready' }, remoteWslRuntimeDistributions: [],
      remoteWindowsOpenSshInitiatorRuntime: {}, remoteWslInitiatorRuntime: undefined,
      remoteWindowsPersonalManagementDigest: 'proof', refreshRemotePersonal: vi.fn(async () => {}), onRemoteChange: vi.fn(() => () => {}),
    }
    renderWindowsSshConfig(loadPersonalConfig(personalPath), credentialRoot)
    const answer = await handlePersonalEndpoint(undefined as never, registry as never, undefined, { endpoint: 'sshConfigLink', sessionId: 's' } as never) as any
    expect(answer).toMatchObject({ revision: 5, linked: true })
    expect(readFileSync(config).toString('utf8')).toContain(windowsManagedIncludeLine(credentialRoot))
    expect(loadPersonalConfig(personalPath).revision).toBe(5)
    expect(registry.refreshRemotePersonal).not.toHaveBeenCalled()

    const cRegistry = {
      ...registry,
      remoteInitiator: { kind: 'wsl', distribution: 'Debian', user: 'alice' },
      remoteWindowsOpenSshInitiatorRuntime: undefined,
      remoteWslInitiatorRuntime: { personalManagement: {} },
    }
    await expect(handlePersonalEndpoint(undefined as never, cRegistry as never, undefined, { endpoint: 'sshConfigLink', sessionId: 's' } as never))
      .rejects.toMatchObject({ code: 'remote-personal-unavailable' })
  })

  it('publishes empty and managed-key C projections without password material and preserves the revision', async context => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const empty = await seedCFixture(false)
    const emptyAnswer = await handlePersonalEndpoint(undefined as never, empty.registry as never, undefined, { endpoint: 'sshConfigLink', sessionId: 's' } as never) as any
    expect(emptyAnswer).toMatchObject({ revision: 5, linked: true })
    expect(empty.publishLink).toHaveBeenCalledTimes(1)
    const emptyInput = empty.publishLink.mock.calls[0]![0]
    expect(emptyInput.store).toMatch(/^[0-9a-f]{64}$/u)
    expect(emptyInput.digest).toMatch(/^[0-9a-f]{64}$/u)
    expect(emptyInput.targets).toEqual([])
    expect(empty.linkStatus.mock.calls.at(-1)?.[0].environmentIds).toEqual([])
    expect(loadPersonalConfig(empty.personalPath).revision).toBe(5)

    const keyed = await seedCFixture(true)
    const answer = await handlePersonalEndpoint(undefined as never, keyed.registry as never, undefined, { endpoint: 'sshConfigLink', sessionId: 's' } as never) as any
    expect(answer).toMatchObject({ revision: 5, linked: true })
    const input = keyed.publishLink.mock.calls[0]![0]
    expect(input.targets).toHaveLength(1)
    expect(input.targets[0].environmentId).toBe('dev-box')
    expect(input.targets[0].key).toBe(keyed.originalKey.toString('base64'))
    expect(input.targets[0].knownHost).toBe(cHostKeyLine)
    expect(JSON.stringify(input)).not.toContain('wire-password-must-not-cross')
    expect(JSON.stringify(input)).not.toContain('password')
    expect(keyed.linkStatus.mock.calls.at(-1)?.[0].environmentIds).toEqual(['dev-box'])
    expect(JSON.stringify(keyed.linkStatus.mock.calls.at(-1)?.[0])).not.toContain(keyed.originalKey.toString('base64'))
    expect(loadPersonalConfig(keyed.personalPath).revision).toBe(5)
    keyed.originalKey.fill(0)
  })

  it('ties C Link status to the current projection and fails closed when unavailable or stale', async context => {
    if (!existsSync(windowsOpenSshCommands().keygen)) context.skip('Windows OpenSSH Client is not installed')
    const live = await seedCFixture(true)
    const stateAnswer = await handlePersonalEndpoint(undefined as never, live.registry as never, undefined, { endpoint: 'sshState', sessionId: 's' } as never) as any
    expect(stateAnswer.linked).toBe(true)
    const statusInput = live.linkStatus.mock.calls[0]![0]
    expect(statusInput.environmentIds).toEqual(['dev-box'])
    expect(Object.keys(statusInput).sort()).toEqual(['digest', 'environmentIds', 'store'])
    expect(JSON.stringify(statusInput)).not.toContain(live.originalKey.toString('base64'))
    live.originalKey.fill(0)

    const unavailable = await seedCFixture(true)
    ;(unavailable.registry.remoteWslInitiatorRuntime as any).personalManagement.linkStatus = undefined
    const unavailableAnswer = await handlePersonalEndpoint(undefined as never, unavailable.registry as never, undefined, { endpoint: 'sshState', sessionId: 's' } as never) as any
    expect(unavailableAnswer.linked).toBe(false)
    expect(unavailableAnswer.environments).toHaveLength(2)
    unavailable.originalKey.fill(0)

    const stale = await seedCFixture(true)
    stale.linkStatus.mockImplementation(async (_input: unknown, operation: { assertCurrent(): void }) => {
      operation.assertCurrent()
      const current = loadPersonalConfig(stale.personalPath)
      await savePersonalConfig(stale.personalPath, { ...current, revision: current.revision + 1 }, current.revision)
      return true
    })
    const staleAnswer = await handlePersonalEndpoint(undefined as never, stale.registry as never, undefined, { endpoint: 'sshState', sessionId: 's' } as never) as any
    expect(staleAnswer.linked).toBe(false)
    expect(staleAnswer.revision).toBe(5)
    expect(staleAnswer.environments).toHaveLength(2)
    stale.originalKey.fill(0)
  })
})
