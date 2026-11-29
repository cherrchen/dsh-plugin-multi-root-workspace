import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteEnvironment } from '../src/remote/manifest.ts'
import { resolveSshHostIdentity, SshEnvironmentError, verifySshHostIdentity } from '../src/remote/ssh-environment.ts'
import { createWslGuestPersonalManagement, withManagedBrowseFiles, wslPersonalSshArgs } from '../src/remote/initiator/wsl-personal-management.ts'
import type { WslPersonalBrowse } from '../src/remote/initiator/wsl-bridge-wire.ts'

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

const fingerprint = `SHA256:${'A'.repeat(43)}`
const sshDirectory = mkdtempSync(join(tmpdir(), 'dsh-wsl-ssh-fixture-'))
const sshPath = join(sshDirectory, 'ssh')
writeFileSync(sshPath, '')
const ssh = realpathSync(sshPath)
afterAll(() => { rmSync(sshDirectory, { recursive: true, force: true }) })

function fixtureHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'dsh-wsl-guest-')).replaceAll('\\', '/')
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
})
