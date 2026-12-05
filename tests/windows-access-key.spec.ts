/** B private-key bootstrap staging: synthetic protected keys and local `ssh -G` parsing only; no network/operator files. */
import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { windowsOpenSshCommands } from '../src/remote/initiator/windows-openssh.ts'
import { withWindowsKeyBootstrap, withWindowsPasswordBootstrap, type WindowsBootstrapTarget } from '../src/remote/initiator/windows-access-key.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'
import type { PersonalEnvironment } from '../src/remote/personal/config.ts'

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn() }
})
const spawnMock = vi.mocked(spawn)

const dirs: string[] = []
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-winboot-')); dirs.push(dir); return dir }
afterEach(() => {
  spawnMock.mockReset()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const environment: PersonalEnvironment = {
  environmentId: 'dev-box', platform: 'linux',
  endpoint: { hostname: '192.0.2.10', port: 2222, user: 'builder' },
  credential: { kind: 'managed', credentialId: '0123456789ab' },
  hostKey: '', helper: null,
}

describe.skipIf(process.platform !== 'win32')('Windows access-key bootstrap', () => {
  const fixture = (context: { skip: (reason: string) => void }): WindowsBootstrapTarget | undefined => {
    const { keygen } = windowsOpenSshCommands()
    if (!existsSync(keygen)) { context.skip('Windows OpenSSH Client is not installed'); return undefined }
    const root = tmp()
    const hostKeyPath = join(root, 'host-key')
    const clientKeyPath = join(root, 'client-key')
    execFileSync(keygen, ['-q', '-t', 'ed25519', '-N', '', '-f', hostKeyPath], { stdio: 'ignore' })
    execFileSync(keygen, ['-q', '-t', 'ed25519', '-N', '', '-f', clientKeyPath], { stdio: 'ignore' })
    const hostParts = readFileSync(`${hostKeyPath}.pub`, 'utf8').trim().split(/\s+/u)
    const credentialRoot = join(root, 'credentials')
    new WindowsCredentialStore(credentialRoot).list()
    const hostLine = `[${environment.endpoint.hostname}]:${environment.endpoint.port} ${hostParts[0]} ${hostParts[1]}`
    const fingerprint = execFileSync(keygen, ['-lf', `${hostKeyPath}.pub`], { encoding: 'utf8' }).trim().split(/\s+/u)[1]!
    return { environment: { ...environment, hostKey: fingerprint }, knownHost: hostLine, privateKey: readFileSync(clientKeyPath), credentialRoot }
  }

  it('stages key-only config, verifies the explicit pin before any dial, and cleans exact files', async (context) => {
    const target = fixture(context)
    if (target === undefined) return
    let seen: readonly string[] = []
    const result = await withWindowsKeyBootstrap(target, () => {}, async (_exec, argv) => {
      seen = argv
      expect(argv).toContain('-F')
      expect(argv.join(' ')).toContain('BatchMode=yes')
      const secrets = join(target.credentialRoot, 'secrets')
      const names = readdirSync(secrets).filter(name => name.startsWith('.dsh-bootstrap-'))
      expect(names.map(name => name.split('.').at(-1)).sort()).toEqual(['config', 'key', 'known_hosts'])
      const config = readFileSync(join(secrets, names.find(name => name.endsWith('.config'))!), 'utf8')
      expect(config).toContain('Host dsh-dev-box\n  HostName 192.0.2.10\n  Port 2222\n  User builder\n')
      expect(config).toContain('IdentityAgent none')
      expect(config).toContain('IdentitiesOnly yes')
      expect(config).toContain('PasswordAuthentication no')
      expect(config).toContain('KbdInteractiveAuthentication no')
      expect(config).not.toMatch(/^ *(include|proxy)/imu)
      const stagedKey = readFileSync(join(secrets, names.find(name => name.endsWith('.key'))!))
      expect(stagedKey.equals(target.privateKey)).toBe(true)
      return 'inside'
    })
    expect(result).toBe('inside')
    expect(seen.at(-1)).toBe('dsh-dev-box')
    const staged = readdirSync(join(target.credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-bootstrap-'))
    expect(staged).toEqual([])
  })

  it('fails closed without dialing when a staged object is overwritten after verification', async (context) => {
    const target = fixture(context)
    if (target === undefined) return
    let keyName = ''
    let started = false
    await expect(withWindowsKeyBootstrap(target, () => {}, async (exec, argv) => {
      const secrets = join(target.credentialRoot, 'secrets')
      keyName = readdirSync(secrets).find(name => name.startsWith('.dsh-bootstrap-') && name.endsWith('.key')) ?? ''
      await expect(exec('ssh', [...argv, 'true', 'extra'], {})).rejects.toThrow()
      expect(started).toBe(false)
      writeFileSync(join(secrets, keyName), 'tampered')
      await expect(exec('ssh', [...argv, 'true'], {})).rejects.toThrow()
      return undefined
    }, () => { started = true })).rejects.toMatchObject({ code: 'credential-store-cleanup-required' })
    expect(started).toBe(false)
    expect(keyName).not.toBe('')
    expect(readFileSync(join(target.credentialRoot, 'secrets', keyName), 'utf8')).toBe('tampered')
  })

  it('fails closed without path-fallback cleanup when a staged object gains a hard link', async (context) => {
    const target = fixture(context)
    if (target === undefined) return
    let keyName = ''
    await expect(withWindowsKeyBootstrap(target, () => {}, async (exec, argv) => {
      const secrets = join(target.credentialRoot, 'secrets')
      keyName = readdirSync(secrets).find(name => name.startsWith('.dsh-bootstrap-') && name.endsWith('.key')) ?? ''
      linkSync(join(secrets, keyName), join(secrets, 'staged-link-copy'))
      await expect(exec('ssh', [...argv, 'true'], {})).rejects.toThrow()
      return undefined
    })).rejects.toMatchObject({ code: 'credential-store-cleanup-required' })
    expect(existsSync(join(target.credentialRoot, 'secrets', keyName))).toBe(true)
    expect(existsSync(join(target.credentialRoot, 'secrets', 'staged-link-copy'))).toBe(true)
  })

  it('accepts case-variant saved FQDN and known_hosts tokens with the pinned fingerprint', async (context) => {
    const target = fixture(context)
    if (target === undefined) return
    const hostname = 'BUILD.INTERNAL'
    const endpoint = { ...target.environment.endpoint, hostname }
    const hostToken = `[${hostname}]:${endpoint.port}`
    const knownHost = target.knownHost.replace(/^\S+/u, hostToken)
    let called = false
    const result = await withWindowsKeyBootstrap({
      ...target,
      environment: { ...target.environment, endpoint },
      knownHost,
    }, () => {}, async () => { called = true; return 'verified' })
    expect(result).toBe('verified')
    expect(called).toBe(true)
    expect(readdirSync(join(target.credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-bootstrap-'))).toEqual([])
  })

  it('stages password-only config and argv without any private-key reference', async (context) => {
    const target = fixture(context)
    if (target === undefined) return
    const password = Buffer.from('printable-synthetic-password', 'utf8')
    await withWindowsPasswordBootstrap({
      environment: target.environment,
      knownHost: target.knownHost,
      password,
      credentialRoot: target.credentialRoot,
    }, () => {}, async (_exec, argv) => {
      const secrets = join(target.credentialRoot, 'secrets')
      const names = readdirSync(secrets).filter(name => name.startsWith('.dsh-bootstrap-'))
      expect(names.map(name => name.split('.').at(-1)).sort()).toEqual(['config', 'known_hosts'])
      const config = readFileSync(join(secrets, names.find(name => name.endsWith('.config'))!), 'utf8')
      expect(config).toContain('IdentityFile none')
      expect(config).toContain('IdentityAgent none')
      expect(config).toContain('BatchMode no')
      expect(config).toContain('PreferredAuthentications password')
      expect(config).not.toContain('.key')
      expect(config).not.toContain('PRIVATE KEY')
      const words = argv.join(' ')
      expect(words).toContain('BatchMode=no')
      expect(words).toContain('PubkeyAuthentication=no')
      expect(words).toContain('PreferredAuthentications=password')
      expect(words).toContain('PasswordAuthentication=yes')
      expect(words).toContain('NumberOfPasswordPrompts=1')
      expect(words).toContain('IdentityFile=none')
      expect(words).toContain('IdentityAgent=none')
      expect(words).toContain('StrictHostKeyChecking=yes')
      expect(words).not.toContain('BatchMode=yes')
      return 'checked'
    })
    expect(password.every(byte => byte === 0)).toBe(false)
    password.fill(0)
    expect(readdirSync(join(target.credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-bootstrap-'))).toEqual([])
  })

  it('rejects invalid UTF-8 password bytes before staging or invoking the callback', async (context) => {
    const target = fixture(context)
    if (target === undefined) return
    const password = Buffer.from([0xff])
    let called = false
    await expect(withWindowsPasswordBootstrap({
      environment: target.environment,
      knownHost: target.knownHost,
      password,
      credentialRoot: target.credentialRoot,
    }, () => {}, async () => {
      called = true
      return undefined
    })).rejects.toMatchObject({ code: 'credential-generation-failed' })
    expect(called).toBe(false)
    password.fill(0)
    expect(readdirSync(join(target.credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-bootstrap-') || name.startsWith('.dsh-askpass-'))).toEqual([])
  })

  it('passes only a protected file reference to password Askpass and accepts a consumed secret', async (context) => {
    const target = fixture(context)
    if (target === undefined) return
    const password = Buffer.from('consume-me-synthetic', 'utf8')
    let current: { child: EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: Writable; kill: ReturnType<typeof vi.fn> }; input: () => string } | undefined
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: Writable; kill: ReturnType<typeof vi.fn> }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      let input = ''
      child.stdin = new Writable({
        write(chunk, _encoding, callback) {
          input += Buffer.from(chunk).toString('utf8')
          callback()
        },
      })
      child.kill = vi.fn()
      current = { child, input: () => input }
      return child as never
    })
    process.env.COMPLUS_DSH_TEST_INJECTION = 'injected'
    process.env.SSH_AUTH_SOCK = 'implicit-agent-probe'
    try {
      await withWindowsPasswordBootstrap({
        environment: target.environment,
        knownHost: target.knownHost,
        password,
        credentialRoot: target.credentialRoot,
      }, () => {}, async (exec, argv) => {
        const publicLine = 'ssh-ed25519 AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= dsh-0123456789ab'
        const pending = exec('ssh', [...argv, 'fixed-editor-script'], { input: `${publicLine}${String.fromCharCode(10)}` })
        expect(spawnMock).toHaveBeenCalledTimes(1)
        const [, args, options] = spawnMock.mock.calls[0]!
        const env = (options as { env: NodeJS.ProcessEnv }).env
        expect(args.join(' ')).not.toContain(password.toString('utf8'))
        expect(JSON.stringify(env)).not.toContain(password.toString('utf8'))
        expect(env.SSH_ASKPASS_REQUIRE).toBe('force')
        expect(env.DISPLAY).toBe('dsh')
        expect(env.SSH_AUTH_SOCK).toBeUndefined()
        expect(Object.keys(env).some(key => key.toLowerCase().startsWith('complus_'))).toBe(false)
        const secretPath = env.DSH_SSH_SECRET_FILE!
        const exePath = env.SSH_ASKPASS!
        expect(existsSync(exePath)).toBe(true)
        expect(existsSync(secretPath)).toBe(true)
        expect(secretPath).not.toBe(exePath)
        expect(current?.input()).toBe(`${publicLine}${String.fromCharCode(10)}`)
        current?.child.stdout.write(`dsh-access-key-ok${String.fromCharCode(10)}`)
        unlinkSync(secretPath)
        current?.child.emit('close', 0)
        await expect(pending).resolves.toEqual({ stdout: `dsh-access-key-ok${String.fromCharCode(10)}`, stderr: '' })
        return undefined
      })
    } finally {
      delete process.env.COMPLUS_DSH_TEST_INJECTION
      delete process.env.SSH_AUTH_SOCK
      password.fill(0)
    }
    expect(readdirSync(join(target.credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-askpass-') || name.startsWith('.dsh-bootstrap-'))).toEqual([])
  })

  it('times out password SSH with a fixed error and cleans exact staged files', async (context) => {
    const target = fixture(context)
    if (target === undefined) return
    const password = Buffer.from('timeout-synthetic', 'utf8')
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: Writable; kill: ReturnType<typeof vi.fn> }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.stdin = new Writable({ write(_chunk, _encoding, callback) { callback() } })
      child.kill = vi.fn(() => {
        queueMicrotask(() => child.emit('close', 1))
        return true
      })
      return child as never
    })
    try {
      const outcome = await withWindowsPasswordBootstrap({
        environment: target.environment,
        knownHost: target.knownHost,
        password,
        credentialRoot: target.credentialRoot,
      }, () => {}, async (exec, argv) => {
        vi.useFakeTimers()
        try {
          const pending = exec('ssh', [...argv, 'fixed-editor-script'], { input: 'probe' })
          const rejection = expect(pending).rejects.toThrow('Windows password bootstrap SSH failed')
          await vi.advanceTimersByTimeAsync(30_000)
          await rejection
          return 'timeout'
        } finally {
          vi.useRealTimers()
        }
      })
      expect(outcome).toBe('timeout')
    } finally {
      password.fill(0)
    }
    expect(readdirSync(join(target.credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-askpass-') || name.startsWith('.dsh-bootstrap-'))).toEqual([])
  })

  it('rejects an unconsumed one-shot password secret and cleans exact staged files', async (context) => {
    const target = fixture(context)
    if (target === undefined) return
    const password = Buffer.from('unconsumed-synthetic', 'utf8')
    let current: { child: EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: Writable; kill: ReturnType<typeof vi.fn> } } | undefined
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: Writable; kill: ReturnType<typeof vi.fn> }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.stdin = new Writable({ write(_chunk, _encoding, callback) { callback() } })
      child.kill = vi.fn()
      current = { child }
      return child as never
    })
    try {
      const outcome = await withWindowsPasswordBootstrap({
        environment: target.environment,
        knownHost: target.knownHost,
        password,
        credentialRoot: target.credentialRoot,
      }, () => {}, async (exec, argv) => {
        const pending = exec('ssh', [...argv, 'fixed-editor-script'], { input: `probe${String.fromCharCode(10)}` })
        current?.child.stdout.write(`dsh-access-key-ok${String.fromCharCode(10)}`)
        current?.child.emit('close', 0)
        await expect(pending).rejects.toMatchObject({ code: 'credential-kind-mismatch' })
        return 'denied'
      })
      expect(outcome).toBe('denied')
    } finally {
      password.fill(0)
    }
    expect(readdirSync(join(target.credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-askpass-') || name.startsWith('.dsh-bootstrap-'))).toEqual([])
  })

  it('rejects a mismatched host pin before staging or invoking the callback', async (context) => {
    const target = fixture(context)
    if (target === undefined) return
    let called = false
    await expect(withWindowsKeyBootstrap({
      ...target,
      environment: { ...target.environment, hostKey: `SHA256:${'A'.repeat(43)}` },
    }, () => {}, async () => { called = true; return undefined })).rejects.toMatchObject({ code: 'credential-generation-failed' })
    expect(called).toBe(false)
    expect(readdirSync(join(target.credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-bootstrap-'))).toEqual([])
  })

  it('cleans every exact staged object when management authority is stale before transport use', async (context) => {
    const target = fixture(context)
    if (target === undefined) return
    await expect(withWindowsKeyBootstrap(target, () => { throw new Error('stale authority') }, async () => undefined)).rejects.toThrow('stale authority')
    expect(readdirSync(join(target.credentialRoot, 'secrets')).filter(name => name.startsWith('.dsh-bootstrap-'))).toEqual([])
  })
})
