import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteEnvironment } from '../src/remote/manifest.ts'
import { resolveSshHostIdentity, SshEnvironmentError, verifySshHostIdentity } from '../src/remote/ssh-environment.ts'
import { createWslGuestPersonalManagement, withManagedBrowseFiles, wslPersonalSshArgs } from '../src/remote/initiator/wsl-personal-management.ts'
import type { WslPersonalBrowse } from '../src/remote/initiator/wsl-bridge-wire.ts'

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    writeSync: vi.fn((...args: unknown[]) => Reflect.apply(actual.writeSync, undefined, args) as number),
  }
})

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFile: vi.fn((_file: string, _args: readonly string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      const stdin = { on: () => {}, end: () => {} }
      queueMicrotask(() => callback(null, '', ''))
      return { stdin }
    }),
    spawn: vi.fn(),
  }
})

vi.mock('../src/remote/ssh-environment.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/remote/ssh-environment.ts')>()
  return {
    ...actual,
    resolveSshHostIdentity: vi.fn(),
    verifySshHostIdentity: vi.fn(),
  }
})

const defaultWriteSyncImplementation = vi.mocked(writeSync).getMockImplementation()!
const fingerprint = `SHA256:${'A'.repeat(43)}`
const sshDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-wsl-ssh-fixture-')))
const sshPath = join(sshDirectory, 'ssh')
writeFileSync(sshPath, '')
writeFileSync(join(sshDirectory, 'ssh-keyscan'), '')
writeFileSync(join(sshDirectory, 'ssh-keygen'), '')
for (const file of [sshPath, join(sshDirectory, 'ssh-keyscan'), join(sshDirectory, 'ssh-keygen')]) chmodSync(file, 0o700)
const ssh = realpathSync(sshPath)
afterAll(() => { rmSync(sshDirectory, { recursive: true, force: true }) })

function fixtureHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-wsl-guest-'))).replaceAll('\\', '/')
  mkdirSync(posix.join(home, '.ssh'), { recursive: true })
  return home
}

function environment(host = 'build-alias'): RemoteEnvironment {
  return {
    environmentId: 'dev-box', platform: 'linux', account: 'deploy',
    hostKey: fingerprint, namespace: 'dev-box', transport: 'helper', helper: null,
    connection: { host }, credentialIsolation: 'unattested',
    ...(host.startsWith('dsh-') ? { personalIdentity: { hostname: 'build.internal', port: 22, credentialDigest: 'c'.repeat(64) } } : {}),
  }
}

const operation = () => ({ signal: new AbortController().signal, assertCurrent: () => {} })

beforeEach(() => {
  vi.mocked(execFile).mockClear()
  vi.mocked(spawn).mockReset()
  vi.mocked(writeSync).mockImplementation(defaultWriteSyncImplementation)
  vi.mocked(resolveSshHostIdentity).mockReset()
  vi.mocked(verifySshHostIdentity).mockReset()
})

describe('WSL guest personal management', () => {
  it('parses only bounded aliases from the synthetic guest config', async () => {
    const home = fixtureHome()
    writeFileSync(posix.join(home, '.ssh', 'config'), 'Host alpha beta-*\n  HostName ignored\nHost _under\n')
    try {
      await expect(createWslGuestPersonalManagement({ home, ssh }).aliases(operation().signal)).resolves.toEqual({ aliases: ['_under', 'alpha'] })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('uses one exact noninteractive argv shape for -G and the SFTP subsystem', () => {
    expect(wslPersonalSshArgs('alpha', '/tmp/stage/ssh_config', ['-G'])).toEqual([
      '-T', '-F', '/tmp/stage/ssh_config', '-G',
      '-o', 'BatchMode=yes', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no',
      '-o', 'StrictHostKeyChecking=yes', '-o', 'KnownHostsCommand=none', '-o', 'VerifyHostKeyDNS=no',
      '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'UpdateHostKeys=no',
      '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none', '-o', 'ConnectTimeout=10',
      '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no', 'alpha',
    ])
    expect(() => wslPersonalSshArgs('-bad')).toThrow()
  })

  it('projects a resolved identity and invokes the pinned ssh with the shared logical -G request', async () => {
    const home = fixtureHome()
    const management = createWslGuestPersonalManagement({ home, ssh })
    let capturedExec: ((file: string, args: string[], input?: string) => Promise<{ stdout: string; stderr: string }>) | undefined
    vi.mocked(resolveSshHostIdentity).mockImplementation(async (_alias, options) => {
      capturedExec = options.exec as typeof capturedExec
      return {
        identity: {
          user: 'deploy', hostname: 'build.internal', knownHostsFiles: [], globalKnownHostsFiles: [],
          strictHostKeyChecking: 'yes', forwardAgent: 'no', batchMode: 'yes', updateHostKeys: 'no', port: '22', lookupHost: 'build.internal',
        },
        fingerprint,
      }
    })

    await expect(management.resolveIdentity('alpha', operation().signal)).resolves.toEqual({
      endpoint: { hostname: 'build.internal', port: 22, user: 'deploy' }, fingerprint,
    })
    expect(vi.mocked(resolveSshHostIdentity).mock.calls[0]?.[0]).toBe('alpha')
    await capturedExec?.('ssh', ['-G', 'alpha'])
    expect(vi.mocked(execFile).mock.calls[0]?.[0]).toBe(ssh)
    expect(vi.mocked(execFile).mock.calls[0]?.[1]).toEqual(wslPersonalSshArgs('alpha', undefined, ['-G']))
    const secret = 'sensitive key certificate data'
    const invalid = await capturedExec?.('ssh-keygen', ['-lf', '-', 'extra'], secret).catch(error => error)
    expect(invalid).toMatchObject({ code: 'host-identity-unverifiable' })
    expect(String(invalid?.message)).not.toContain(secret)
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1)
    rmSync(home, { recursive: true, force: true })
  })

  it('uses the same argv shape for browse verification and SFTP launch', async () => {
    const home = fixtureHome()
    const management = createWslGuestPersonalManagement({ home, ssh })
    vi.mocked(verifySshHostIdentity).mockResolvedValue({} as never)
    vi.mocked(spawn).mockImplementation((() => { throw new Error('test blocks launch') }) as never)

    await expect(management.listDirectories(environment(), { environmentId: 'dev-box', path: '/fixture' }, operation().signal))
      .rejects.toMatchObject({ code: 'remote-path-listing-failed' })
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(spawn).mock.calls[0]?.[0]).toBe(ssh)
    expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual([...wslPersonalSshArgs('build-alias', undefined, ['-s']), 'sftp'])
    rmSync(home, { recursive: true, force: true })
  })

  it('treats an ordinary saved alias spelled like a managed alias as user configuration when no managed material is sent', async () => {
    const home = fixtureHome()
    const management = createWslGuestPersonalManagement({ home, ssh })
    vi.mocked(verifySshHostIdentity).mockResolvedValue({} as never)
    vi.mocked(spawn).mockImplementation((() => { throw new Error('test blocks launch') }) as never)

    await expect(management.listDirectories(environment('dsh-dev-box'), { environmentId: 'dev-box', path: '/fixture' }, operation().signal))
      .rejects.toMatchObject({ code: 'remote-path-listing-failed' })
    expect(vi.mocked(verifySshHostIdentity)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(spawn).mock.calls[0]?.[1]).toEqual([...wslPersonalSshArgs('dsh-dev-box', undefined, ['-s']), 'sftp'])
    expect(readdirSync(home).filter(name => name.startsWith('.dsh-ssh-management-'))).toEqual([])
    rmSync(home, { recursive: true, force: true })
  })

  it('maps identity drift to fixed codes before any SFTP process launch', async () => {
    const home = fixtureHome()
    const management = createWslGuestPersonalManagement({ home, ssh })
    vi.mocked(verifySshHostIdentity).mockRejectedValue(new SshEnvironmentError('account-mismatch', 'raw drift detail'))

    await expect(management.listDirectories(environment(), { environmentId: 'dev-box', path: '/fixture' }, operation().signal))
      .rejects.toMatchObject({ code: 'account-mismatch', message: 'the SSH alias resolves a different account' })
    expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    rmSync(home, { recursive: true, force: true })
  })

  it('does not echo sensitive verifier or stage text in guest-facing errors', async () => {
    const home = fixtureHome()
    const management = createWslGuestPersonalManagement({ home, ssh })
    const secret = 'sensitive verifier stderr secret'
    vi.mocked(verifySshHostIdentity).mockRejectedValue(new Error(secret))

    const failure = await management.listDirectories(environment(), { environmentId: 'dev-box', path: '/fixture' }, operation().signal).catch(error => error)
    expect(failure).toMatchObject({ code: 'host-identity-unverifiable' })
    expect(String(failure?.message)).not.toContain(secret)
    expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    rmSync(home, { recursive: true, force: true })
  })

  it('rejects mismatched managed host-key material before creating a stage or process', async () => {
    const home = fixtureHome()
    const management = createWslGuestPersonalManagement({ home, ssh })
    const params: WslPersonalBrowse = {
      environmentId: 'dev-box', path: '/fixture',
      managed: { key: Buffer.from('private key').toString('base64'), knownHost: `other.internal ssh-ed25519 ${Buffer.from('host key').toString('base64')}` },
    }
    const before = readdirSync(home)

    await expect(management.listDirectories(environment('dsh-dev-box'), params, operation().signal))
      .rejects.toMatchObject({ code: 'host-identity-unverifiable' })
    expect(readdirSync(home)).toEqual(before)
    expect(vi.mocked(verifySshHostIdentity)).not.toHaveBeenCalled()
    expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    rmSync(home, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')('stages exact managed files with private modes and removes them after success', async () => {
    const home = fixtureHome()
    const managed: NonNullable<WslPersonalBrowse['managed']> = {
      key: Buffer.from('staged private key').toString('base64'),
      knownHost: `build.internal ssh-ed25519 ${Buffer.from('host key').toString('base64')}`,
    }
    let stage = ''
    await withManagedBrowseFiles({ home, ssh }, environment('dsh-dev-box'), managed, async ({ configFile, knownHostsFile }) => {
      stage = posix.dirname(configFile)
      expect(posix.dirname(knownHostsFile)).toBe(stage)
      expect(statSync(stage).mode & 0o777).toBe(0o700)
      for (const file of [configFile, knownHostsFile, posix.join(stage, 'id')]) expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(readFileSync(posix.join(stage, 'id'), 'utf8')).toBe('staged private key')
      expect(readFileSync(knownHostsFile, 'utf8')).toBe(`${managed.knownHost}\n`)
      expect(readFileSync(configFile, 'utf8')).toBe([
        'Host dsh-dev-box',
        'HostName build.internal',
        'Port 22',
        'User deploy',
        `IdentityFile "${posix.join(stage, 'id')}"`,
        'IdentitiesOnly yes',
        'IdentityAgent none',
        `UserKnownHostsFile "${knownHostsFile}"`,
        'GlobalKnownHostsFile none',
        '',
      ].join('\n'))
      return 'done'
    }).then(result => expect(result).toBe('done'))
    expect(stage).not.toBe('')
    expect(existsSync(stage)).toBe(false)
    rmSync(home, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')('removes a managed stage after callback rejection', async () => {
    const home = fixtureHome()
    const managed: NonNullable<WslPersonalBrowse['managed']> = {
      key: Buffer.from('staged private key').toString('base64'),
      knownHost: `build.internal ssh-ed25519 ${Buffer.from('host key').toString('base64')}`,
    }
    let stage = ''
    await expect(withManagedBrowseFiles({ home, ssh }, environment('dsh-dev-box'), managed, async ({ configFile }) => {
      stage = posix.dirname(configFile)
      throw new Error('callback rejected')
    })).rejects.toThrow('callback rejected')
    expect(existsSync(stage)).toBe(false)
    rmSync(home, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')('removes even an empty managed stage after setup preflight failure', async () => {
    const base = fixtureHome()
    const home = posix.join(base, 'unsafe%home')
    mkdirSync(home)
    const managed: NonNullable<WslPersonalBrowse['managed']> = {
      key: Buffer.from('staged private key').toString('base64'),
      knownHost: `build.internal ssh-ed25519 ${Buffer.from('host key').toString('base64')}`,
    }
    await expect(withManagedBrowseFiles({ home, ssh }, environment('dsh-dev-box'), managed, async () => 'unreachable'))
      .rejects.toMatchObject({ code: 'remote-path-listing-failed' })
    expect(readdirSync(home)).toEqual([])
    rmSync(base, { recursive: true, force: true })
  })
  it.skipIf(process.platform === 'win32')('runs scan through the exact pinned sibling keyscan and keygen only', async () => {
    const home = fixtureHome()
    const management = createWslGuestPersonalManagement({ home, ssh })
    const key = 'A'.repeat(64)
    const line = `build.internal ssh-ed25519 ${key}`
    vi.mocked(execFile).mockImplementation(((file: string, args: readonly string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      const stdin = { on: () => {}, end: () => {} }
      queueMicrotask(() => {
        if (file.endsWith('ssh-keyscan')) callback(null, `${line}
`, '')
        else if (file.endsWith('ssh-keygen')) callback(null, `256 ${fingerprint} scanned (ED25519)
`, '')
        else callback(new Error('unexpected'), '', '')
      })
      return { stdin }
    }) as never)

    await expect(management.scanHostKeys('build.internal', 22, operation().signal)).resolves.toEqual([
      { type: 'ssh-ed25519', fingerprint, line },
    ])
    expect(vi.mocked(execFile).mock.calls[0]?.[0]).toBe(posix.join(sshDirectory.replaceAll('\\', '/'), 'ssh-keyscan'))
    expect(vi.mocked(execFile).mock.calls[0]?.[1]).toEqual(['-T', '5', '-p', '22', 'build.internal'])
    expect(vi.mocked(execFile).mock.calls[1]?.[0]).toBe(posix.join(sshDirectory.replaceAll('\\', '/'), 'ssh-keygen'))
    expect(vi.mocked(execFile).mock.calls[1]?.[1]).toEqual(['-lf', '-'])
    expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    rmSync(home, { recursive: true, force: true })
  })

  it('runs connection tests through the pinned ssh with exact fixed argv, command, timeout, and locale', async () => {
    const home = fixtureHome()
    const management = createWslGuestPersonalManagement({ home, ssh })
    vi.mocked(verifySshHostIdentity).mockResolvedValue({} as never)
    vi.mocked(execFile).mockImplementation(((file: string, args: readonly string[], options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      const stdin = { on: () => {}, end: () => {} }
      queueMicrotask(() => callback(null, 'Linux\n/usr/bin/node\nv24.22.3\n', ''))
      return { stdin }
    }) as never)

    await expect(management.testConnection(environment(), { environmentId: 'dev-box' }, operation().signal))
      .resolves.toEqual({ platform: 'linux', nodePath: '/usr/bin/node', nodeVersion: 'v24.22.3' })
    expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1)
    const call = vi.mocked(execFile).mock.calls[0]!
    expect(call[0]).toBe(ssh)
    expect(call[1]).toEqual([...wslPersonalSshArgs('build-alias'), 'uname -s; command -v node || true; node -v 2>/dev/null || true'])
    const options = call[2] as { timeout?: number; env?: NodeJS.ProcessEnv }
    expect(options.timeout).toBe(30_000)
    expect(options.env?.LC_ALL).toBe('C')
    expect(options.env?.HOME).toBe(home)
    expect(options.env?.SSH_ASKPASS_REQUIRE).toBe('never')
    expect(vi.mocked(spawn)).not.toHaveBeenCalled()
    rmSync(home, { recursive: true, force: true })
  })

  it('maps a fixed OpenSSH authentication failure without exposing raw stderr in the diagnostic payload', async () => {
    const home = fixtureHome()
    const management = createWslGuestPersonalManagement({ home, ssh })
    vi.mocked(verifySshHostIdentity).mockResolvedValue({} as never)
    vi.mocked(execFile).mockImplementation(((file: string, args: readonly string[], options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      const stdin = { on: () => {}, end: () => {} }
      const failure = Object.assign(new Error('fixture exit'), { code: 255, killed: false, signal: null })
      queueMicrotask(() => callback(failure, '', 'Permission denied (publickey).\nraw target argv secret'))
      return { stdin }
    }) as never)

    const failure = await management.testConnection(environment(), { environmentId: 'dev-box' }, operation().signal).catch(error => error)
    expect(failure).toMatchObject({
      name: 'HelperInstallError', code: 'ssh-connect-auth', message: 'OpenSSH could not complete the request.',
      details: { stage: 'ssh-connect', retryable: false, remediation: 'authentication', exitCode: 255, stderr: 'Permission denied (SSH authentication).' },
    })
    expect(JSON.stringify(failure?.details)).not.toContain('raw target')
    expect(String(failure?.message)).not.toContain('raw target')
    rmSync(home, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')('stages managed material for connection tests and removes it after the fixed probe', async () => {
    const home = fixtureHome()
    const management = createWslGuestPersonalManagement({ home, ssh })
    const managed: NonNullable<WslPersonalBrowse['managed']> = {
      key: Buffer.from('staged private key').toString('base64'),
      knownHost: `build.internal ssh-ed25519 ${Buffer.from('host key').toString('base64')}`,
    }
    let identityOptions: { managedKnownHostsFile?: string } | undefined
    vi.mocked(verifySshHostIdentity).mockImplementation((async (_environment: unknown, options: { managedKnownHostsFile?: string }) => {
      identityOptions = options
      return {}
    }) as never)
    vi.mocked(execFile).mockImplementation(((file: string, args: readonly string[], options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      const stdin = { on: () => {}, end: () => {} }
      queueMicrotask(() => callback(null, 'Linux\n/usr/bin/node\nv24.22.3\n', ''))
      return { stdin }
    }) as never)

    await expect(management.testConnection(environment('dsh-dev-box'), { environmentId: 'dev-box', managed }, operation().signal))
      .resolves.toMatchObject({ platform: 'linux', nodePath: '/usr/bin/node', nodeVersion: 'v24.22.3' })
    const call = vi.mocked(execFile).mock.calls[0]!
    const args = call[1] as string[]
    const configFile = args[args.indexOf('-F') + 1]!
    const stage = posix.dirname(configFile)
    expect(stage).toContain('.dsh-ssh-management-')
    expect(args).toEqual([...wslPersonalSshArgs('dsh-dev-box', configFile), 'uname -s; command -v node || true; node -v 2>/dev/null || true'])
    expect(identityOptions?.managedKnownHostsFile).toBe(posix.join(stage, 'known_hosts'))
    expect(existsSync(stage)).toBe(false)
    rmSync(home, { recursive: true, force: true })
  })

  it('maps managed staging ACL or filesystem failure in a connection test to fixed host-identity failure', async () => {
    const home = fixtureHome()
    const missingHome = posix.join(home.replaceAll(String.fromCharCode(92), '/'), 'missing')
    const management = createWslGuestPersonalManagement({ home: missingHome, ssh })
    const managed: NonNullable<WslPersonalBrowse['managed']> = {
      key: Buffer.from('staged private key').toString('base64'),
      knownHost: `build.internal ssh-ed25519 ${Buffer.from('host key').toString('base64')}`,
    }

    await expect(management.testConnection(environment('dsh-dev-box'), { environmentId: 'dev-box', managed }, operation().signal))
      .rejects.toMatchObject({ code: 'host-identity-unverifiable' })
    expect(vi.mocked(execFile)).not.toHaveBeenCalled()
    rmSync(home, { recursive: true, force: true })
  })

  const installArtifact = () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-guest-helper-artifact-'))).replaceAll('\\', '/')
    mkdirSync(posix.join(root, 'lib'), { recursive: true })
    writeFileSync(posix.join(root, 'lib', 'helper.js'), 'HELPER-BYTES')
    return { root, sha256: createHash('sha256').update('HELPER-BYTES').digest('hex') }
  }

  const installResponses = (helperHash: string): Record<string, string> => ({
    connect: 'Linux\n/usr/bin/node\n/home/builder\n',
    preflight: JSON.stringify({ version: 'v24.9.0', npm: true }),
    install: JSON.stringify({ outcome: 'installed' }),
    verify: JSON.stringify({ tree: 'd'.repeat(64), lib: { 'helper.js': helperHash } }),
    entry: JSON.stringify({ written: true }),
  })

  const installStage = (command: string): string => {
    if (command.includes('uname -s')) return 'connect'
    if (command.includes('npm.status===0') && !command.includes('mkdirSync')) return 'preflight'
    if (command.includes('mkdirSync')) return 'install'
    if (command.includes('renameSync')) return 'entry'
    return 'verify'
  }

  const mockInstallExec = (helperHash: string): void => {
    const responses = installResponses(helperHash)
    vi.mocked(execFile).mockImplementation(((file: string, args: readonly string[], options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      let input: string | undefined
      const child = {
        stdin: {
          on: () => child,
          end: (value?: string) => { input = value },
        },
      }
      queueMicrotask(() => {
        void input
        callback(null, responses[installStage(args.at(-1) ?? '')], '')
      })
      return child
    }) as never)
  }

  it('runs the shared Helper install through the exact fixed ssh argv prefix and C locale', async () => {
    const home = fixtureHome()
    const artifact = installArtifact()
    const management = createWslGuestPersonalManagement({ home, ssh }, { helperArtifact: { release: '0.2.3-alpha.2', ...artifact } })
    vi.mocked(verifySshHostIdentity).mockResolvedValue({} as never)
    mockInstallExec(artifact.sha256)

    const result = await management.installHelper!(environment(), { environmentId: 'dev-box' }, operation().signal)
    expect(result).toEqual({
      nodePath: '/usr/bin/node', helperPath: '/home/builder/.dsh-helper/0.2.3-alpha.2/helper-entry.mjs',
      sha256: artifact.sha256, integrity: 2, treeSha256: 'd'.repeat(64), protocol: 3,
    })
    expect(vi.mocked(verifySshHostIdentity).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(execFile).mock.invocationCallOrder[0]!)
    const calls = vi.mocked(execFile).mock.calls
    expect(calls).toHaveLength(5)
    for (const call of calls) {
      expect(call[0]).toBe(ssh)
      const args = call[1] as string[]
      expect(args.slice(0, -1)).toEqual(wslPersonalSshArgs('build-alias'))
      const options = call[2] as { env?: NodeJS.ProcessEnv; timeout?: number }
      expect(options.env?.LC_ALL).toBe('C')
      expect(options.env?.HOME).toBe(home)
      expect(options.env?.SSH_ASKPASS_REQUIRE).toBe('never')
    }
    expect((calls[4]![2] as { input?: unknown }).input).toBeUndefined()
    rmSync(home, { recursive: true, force: true })
    rmSync(artifact.root, { recursive: true, force: true })
  })

  it('fails closed when the installed hash differs from the pinned guest artifact', async () => {
    const home = fixtureHome()
    const artifact = installArtifact()
    const management = createWslGuestPersonalManagement({ home, ssh }, { helperArtifact: { release: '0.2.3-alpha.2', root: artifact.root, sha256: '0'.repeat(64) } })
    vi.mocked(verifySshHostIdentity).mockResolvedValue({} as never)
    mockInstallExec(artifact.sha256)

    await expect(management.installHelper!(environment(), { environmentId: 'dev-box' }, operation().signal))
      .rejects.toMatchObject({ code: 'helper-stage-unexpected', details: { stage: 'remote-install', remoteState: 'may-have-changed', retryable: false } })
    expect(vi.mocked(execFile).mock.calls).toHaveLength(5)
    rmSync(home, { recursive: true, force: true })
    rmSync(artifact.root, { recursive: true, force: true })
  })

  it('exposes no install capability without the pinned local artifact', async () => {
    const home = fixtureHome()
    const management = createWslGuestPersonalManagement({ home, ssh })
    expect(management.installHelper).toBeUndefined()
    rmSync(home, { recursive: true, force: true })
  })

  it.skipIf(process.platform !== 'linux')('runs one fixed password access-key edit through staged one-shot Askpass without exposing the secret', async () => {
    const home = fixtureHome()
    const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 5)]).toString('base64')
    const management = createWslGuestPersonalManagement({ home, ssh })
    vi.mocked(verifySshHostIdentity).mockResolvedValue({} as never)
    let seen: { args?: readonly string[]; env?: NodeJS.ProcessEnv } = {}
    vi.mocked(execFile).mockImplementation(((_file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      seen = { args, env: options.env }
      const secret = options.env?.DSH_SSH_SECRET_FILE
      return { stdin: { on: () => {}, end: () => {
        if (secret !== undefined) rmSync(secret, { force: true })
        queueMicrotask(() => callback(null, 'dsh-access-key-ok\n', ''))
      } } }
    }) as never)
    await expect(management.editAccessKey!(environment('dsh-dev-box'), {
      environmentId: 'dev-box', action: 'install',
      accessKey: { id: '0123456789ab', publicKey: `ssh-ed25519 ${blob} dsh-0123456789ab` },
      knownHost: `build.internal ssh-ed25519 ${blob}`,
      auth: { kind: 'password', secret: Buffer.from('guest-synthetic-password').toString('base64') },
    }, operation().signal)).resolves.toBeUndefined()
    expect(seen.args).toContain('BatchMode=no')
    expect(seen.args).toContain('PubkeyAuthentication=no')
    expect(seen.args).toContain('PreferredAuthentications=password')
    expect(seen.env?.SSH_ASKPASS_REQUIRE).toBe('force')
    expect(seen.env?.SSH_ASKPASS).toContain('.dsh-ssh-management-')
    expect(seen.env?.DSH_SSH_SECRET_FILE).toContain('.dsh-ssh-management-')
    expect(JSON.stringify(seen.env)).not.toContain('guest-synthetic-password')
    expect(readdirSync(home).filter(name => name.startsWith('.dsh-ssh-management-'))).toEqual([])
    rmSync(home, { recursive: true, force: true })
  })


  it.skipIf(process.platform !== 'linux')('removes a partially written one-shot secret after an ordinary write failure before any dial', async () => {
    const home = fixtureHome()
    const marker = 'partial-write-synthetic-secret'
    let secretWrites = 0
    vi.mocked(writeSync).mockImplementation((...args: unknown[]) => {
      const bytes = args[1]
      if (Buffer.isBuffer(bytes) && bytes.includes(marker)) {
        secretWrites += 1
        if (secretWrites === 1) return defaultWriteSyncImplementation(args[0], args[1], args[2], 1) as number
        throw new Error('injected ordinary write failure')
      }
      return defaultWriteSyncImplementation(...args) as number
    })
    const blob = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 6)]).toString('base64')
    const management = createWslGuestPersonalManagement({ home, ssh })
    const failure = await management.editAccessKey!(environment('dsh-dev-box'), {
      environmentId: 'dev-box', action: 'install',
      accessKey: { id: '0123456789ab', publicKey: `ssh-ed25519 ${blob} dsh-0123456789ab` },
      knownHost: `build.internal ssh-ed25519 ${blob}`,
      auth: { kind: 'password', secret: Buffer.from(marker).toString('base64') },
    }, operation().signal).catch(error => error)
    expect(failure).toMatchObject({ code: 'access-key-reconcile-required' })
    expect(String(failure?.message)).not.toContain(marker)
    expect(String(failure?.message)).not.toContain(home)
    expect(secretWrites).toBe(2)
    expect(vi.mocked(verifySshHostIdentity)).not.toHaveBeenCalled()
    expect(vi.mocked(execFile)).not.toHaveBeenCalled()
    expect(readdirSync(home).filter(name => name.startsWith('.dsh-ssh-management-'))).toEqual([])
    rmSync(home, { recursive: true, force: true })
  })

})
