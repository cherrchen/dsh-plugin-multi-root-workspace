/** Windows OpenSSH runtime backend — argv, environment, artifact and generation contracts. */
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHelperEntry, renderLegacyHelperEntry } from '../src/remote/personal/operations.ts'
import type { PersonalConfig, PersonalEnvironment } from '../src/remote/personal/config.ts'
import { environmentDigest, type DeploymentManifest } from '../src/remote/manifest.ts'
import { classifyInstallation, SUPPORTED_SSH_RELEASES, type SshCapability } from '../src/compat/dsh-version.ts'
import { createWindowsOpenSshInitiator, createWindowsOpenSshPersonalOperations, installWindowsOpenSshEnvironmentHelper, listWindowsOpenSshDirectories, resolveWindowsSshConfigIdentity, scanWindowsOpenSshHostKeys, testWindowsOpenSshEnvironment } from '../src/remote/initiator/windows-openssh-runtime.ts'
import { spawnWindowsOpenSsh, windowsOpenSshCommands, windowsOpenSshEnv, windowsOpenSshSessionArgs, windowsSystem32 } from '../src/remote/initiator/windows-openssh.ts'
import { requireHostSshArtifact } from '../src/compat/ssh-packages.ts'
import { browseManagementDirectories } from '../src/remote/initiator/management-directory-listing.ts'
import { SftpClient } from '../src/remote/sftp.ts'
import { WindowsCredentialStore } from '../src/remote/personal/windows-credentials.ts'
import { openWindowsPersonalFiles } from '../src/remote/personal/windows-config-file.ts'
import { recordWindowsKnownHost, renderWindowsSshConfig } from '../src/remote/personal/windows-ssh-files.ts'

const execState = vi.hoisted(() => ({
  calls: [] as { file: string; args: string[]; env: NodeJS.ProcessEnv | undefined; input: string | undefined }[],
  handler: (_file: string, _args: readonly string[], _input: string | undefined): { stdout: string; stderr: string; error: Error | null } =>
    ({ stdout: '', stderr: '', error: null }),
}))

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFile: (file: string, args: readonly string[], options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
      let input: string | undefined
      const child = {
        stdin: {
          on: () => child,
          end: (value?: string) => { input = value },
        },
      }
      queueMicrotask(() => {
        execState.calls.push({ file, args: [...args], env: (options as { env?: NodeJS.ProcessEnv }).env, input })
        const result = execState.handler(file, args, input)
        callback(result.error, result.stdout, result.stderr)
      })
      return child
    },
  }
})

vi.mock('../src/remote/initiator/windows-openssh.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/remote/initiator/windows-openssh.ts')>()
  return { ...actual, spawnWindowsOpenSsh: vi.fn() }
})

type WindowsHostFixture = {
  readonly protocol: typeof import('@deepseek-ai/dsh-ssh/protocol')
  readonly gate: Extract<SshCapability, { status: 'eligible' }>
  readonly artifact: ReturnType<typeof requireHostSshArtifact>
  readonly sshVersion: string
}

let windowsHostFixture: Promise<WindowsHostFixture> | undefined
const loadWindowsHostFixture = (): Promise<WindowsHostFixture> => windowsHostFixture ??= (async () => {
  const require = createRequire(import.meta.url)
  const sshPackageJson = require.resolve('@deepseek-ai/dsh-ssh/package.json')
  const sshVersion = (require(sshPackageJson) as { version: string }).version
  const locations = Object.fromEntries([
    '@deepseek-ai/dsh-ssh',
    '@deepseek-ai/dsh-fs-ssh',
    '@deepseek-ai/dsh-subprocess-ssh',
    '@deepseek-ai/dsh-sandbox-ssh',
  ].map(name => {
    const manifest = require.resolve(`${name}/package.json`)
    return [name, { root: dirname(manifest), entry: require.resolve(name) }]
  }))
  const gate: Extract<SshCapability, { status: 'eligible' }> = { status: 'eligible', release: sshVersion, locations }
  return {
    protocol: await import('@deepseek-ai/dsh-ssh/protocol'),
    gate,
    artifact: requireHostSshArtifact(gate),
    sshVersion,
  }
})()

const FP = 'SHA256:ZVJcb8gU2m2/IDlL0Zq4y2dzsJxbaMKHqm12KbIQ8D0'
const KEY_LINE = 'build.internal ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestFakeKeyDataForUnitTestOnly123456'
const B = { kind: 'windows-openssh' as const }
const BS = String.fromCharCode(92)
const personalEnvironment = (over: Partial<PersonalEnvironment> = {}): PersonalEnvironment => ({
  environmentId: 'dev-box', platform: 'linux',
  endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
  credential: { kind: 'ssh-config', alias: 'ci' }, hostKey: FP, helper: null, ...over,
})

const dirs: string[] = []
const tempdir = (): string => { const dir = mkdtempSync(join(tmpdir(), 'mrw-winopenssh-')); dirs.push(dir); return dir }
let knownHosts = ''

const sshG = () => [
  'user builder', 'hostname build.internal', 'port 22', `userknownhostsfile ${knownHosts}`,
  'stricthostkeychecking yes', 'forwardagent no', 'batchmode yes', 'updatehostkeys no',
  'knownhostscommand none', 'verifyhostkeydns no', 'permitlocalcommand no', 'remotecommand none',
  'passwordauthentication no', 'kbdinteractiveauthentication no',
].join('\n')

const installDefaultHandler = () => {
  execState.handler = (file, args) => {
    if (file.endsWith('ssh.exe') && args.includes('-G')) return { stdout: sshG(), stderr: '', error: null }
    if (file.endsWith('ssh-keygen.exe') && args[0] === '-F') return { stdout: `${KEY_LINE}\n`, stderr: '', error: null }
    if (file.endsWith('ssh-keygen.exe') && args[0] === '-lf') return { stdout: `256 ${FP} fixture (ED25519)\n`, stderr: '', error: null }
    return { stdout: '', stderr: '', error: null }
  }
}

beforeEach(() => {
  vi.stubEnv('SystemRoot', 'C:\\Windows')
  vi.stubEnv('USERPROFILE', 'C:\\Users\\fixture')
  vi.stubEnv('ProgramData', 'C:\\ProgramData')
  execState.calls.length = 0
  knownHosts = join(tempdir(), 'known_hosts')
  writeFileSync(knownHosts, `${KEY_LINE}\n`, { mode: 0o600 })
  installDefaultHandler()
})

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Windows OpenSSH common argv and environment', () => {
  it('places mode flags before the alias and forces noninteractive host-key-safe options', () => {
    const args = windowsOpenSshSessionArgs('ci', 'C:\\fixture config\\ssh_config', ['-G'])
    expect(args[args.indexOf('-F') + 1]).toBe('C:\\fixture config\\ssh_config')
    expect(args.indexOf('-G')).toBeGreaterThan(-1)
    expect(args.indexOf('-G')).toBeLessThan(args.lastIndexOf('ci'))
    for (const option of [
      'BatchMode=yes', 'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no',
      'StrictHostKeyChecking=yes', 'KnownHostsCommand=none', 'VerifyHostKeyDNS=no',
      'PermitLocalCommand=no', 'RemoteCommand=none', 'ForwardAgent=no', 'ClearAllForwardings=yes',
      'UpdateHostKeys=no', 'ControlMaster=no', 'ControlPath=none', 'ControlPersist=no',
    ]) expect(args).toContain(option)
    expect(args.filter(value => value === 'ci')).toHaveLength(1)
  })

  it('accepts the 128-character wire alias bound and rejects the next length', () => {
    const longest = `a${'b'.repeat(127)}`
    expect(longest).toHaveLength(128)
    expect(windowsOpenSshSessionArgs(longest).at(-1)).toBe(longest)
    expect(() => windowsOpenSshSessionArgs(`${longest}c`)).toThrow('Invalid SSH alias')
  })

  it('suppresses inherited Askpass spellings case-insensitively while retaining agent configuration', () => {
    vi.stubEnv('SSH_AUTH_SOCK', 'C:\\agent.sock')
    vi.stubEnv('ssh_askpass', 'C:\\secret-askpass.exe')
    vi.stubEnv('DISPLAY', ':0')
    vi.stubEnv('dsh_ssh_secret_file', 'C:\\secret')
    vi.stubEnv('ssh_askpass_require', 'force')
    const env = windowsOpenSshEnv()
    expect(env.SSH_AUTH_SOCK).toBe('C:\\agent.sock')
    expect(env.SSH_ASKPASS_REQUIRE).toBe('never')
    for (const key of Object.keys(env)) {
      expect(key.toLowerCase()).not.toBe('ssh_askpass')
      expect(key.toLowerCase()).not.toBe('display')
      expect(key.toLowerCase()).not.toBe('dsh_ssh_secret_file')
      if (key !== 'SSH_ASKPASS_REQUIRE') expect(key.toLowerCase()).not.toBe('ssh_askpass_require')
    }
  })
})


describe.skipIf(process.platform !== 'win32')('resolveWindowsSshConfigIdentity', () => {
  it('resolves an ordinary alias endpoint and exactly one fingerprint through the shared identity seam', async () => {
    await expect(resolveWindowsSshConfigIdentity('ci')).resolves.toEqual({
      endpoint: { hostname: 'build.internal', port: 22, user: 'builder' },
      fingerprint: FP,
    })
    const query = execState.calls.find(call => call.file.endsWith('ssh.exe') && call.args.includes('-G'))
    expect(query).toBeDefined()
    expect(query!.args).not.toContain('-F')
    expect(query!.args).not.toContain('IdentityAgent=none')
    expect(query!.env?.SSH_ASKPASS_REQUIRE).toBe('never')
  })

  it('fails closed with one fixed error when no unique host key can be proven', async () => {
    execState.handler = (file, args) => {
      if (file.endsWith('ssh.exe') && args.includes('-G')) return { stdout: sshG(), stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-F') return { stdout: `${KEY_LINE}\n${KEY_LINE}\n`, stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-lf') return { stdout: `256 ${FP} fixture (ED25519)\n`, stderr: '', error: null }
      return { stdout: '', stderr: '', error: null }
    }
    await expect(resolveWindowsSshConfigIdentity('ci')).rejects.toMatchObject({
      code: 'host-identity-unverifiable',
      message: 'the Windows SSH alias identity could not be verified',
    })
  })

  it('fails closed with one fixed error when alias resolution itself fails', async () => {
    execState.handler = () => ({ stdout: '', stderr: 'fixture stderr must not escape', error: new Error('spawn failed') })
    await expect(resolveWindowsSshConfigIdentity('ci')).rejects.toMatchObject({
      code: 'host-identity-unverifiable',
      message: 'the Windows SSH alias identity could not be verified',
    })
  })
})

describe.skipIf(process.platform !== 'win32')('createWindowsOpenSshPersonalOperations', () => {
  const environment = personalEnvironment()
  let host: WindowsHostFixture

  beforeEach(async () => { host = await loadWindowsHostFixture() })

  it('verifies the account/host/key first and uses one Windows argv shape for -G and connection test', async () => {
    execState.handler = (file, args) => {
      if (file.endsWith('ssh.exe') && args.includes('-G')) return { stdout: sshG(), stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-F') return { stdout: `${KEY_LINE}\n`, stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-lf') return { stdout: `256 ${FP} fixture (ED25519)\n`, stderr: '', error: null }
      if (file.endsWith('ssh.exe')) return { stdout: 'Linux\n/usr/bin/node\nv24.22.3\n', stderr: '', error: null }
      return { stdout: '', stderr: '', error: null }
    }
    const operations = createWindowsOpenSshPersonalOperations({ gate: host.gate, testing: { configFile: 'C:\\fixture\\ssh_config' } })
    await expect(operations.testConnection(environment)).resolves.toEqual({ platform: 'linux', nodePath: '/usr/bin/node', nodeVersion: 'v24.22.3' })
    const ssh = execState.calls.filter(call => call.file === windowsOpenSshCommands().ssh)
    expect(ssh.length).toBeGreaterThanOrEqual(2)
    for (const call of ssh) {
      expect(call.args.slice(0, 6)).toEqual(['-o', 'IdentityAgent=none', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityFile=none'])
      expect(call.args).toContain('PasswordAuthentication=no')
      expect(call.args).toContain('KbdInteractiveAuthentication=no')
      expect(call.args).toContain('KnownHostsCommand=none')
      expect(call.args[call.args.indexOf('-F') + 1]).toBe('C:\\fixture\\ssh_config')
      expect(call.env?.SSH_ASKPASS_REQUIRE).toBe('never')
    }
    expect(ssh[0]!.args).toContain('-G')
    expect(ssh.at(-1)!.args.at(-1)).toBe('uname -s; command -v node || true; node -v 2>/dev/null || true')
  })

  it.each([
    ['root-relative', BS + 'fixture' + BS + 'known_hosts'],
    ['forward-slash UNC', '//server/share/known_hosts'],
    ['backslash UNC', BS + BS + 'server' + BS + 'share' + BS + 'known_hosts'],
    ['alternate data stream', 'C:' + BS + 'fixture' + BS + 'known_hosts:stream'],
    ['control character', 'C:' + BS + 'fixture' + BS + 'known' + String.fromCharCode(1) + 'hosts'],
    ['POSIX null spelling', '/dev/null'],
  ])('rejects a %s known_hosts source before keygen or file use', async (_name, source) => {
    knownHosts = source
    const operations = createWindowsOpenSshPersonalOperations({ gate: host.gate, testing: { configFile: 'C:' + BS + 'fixture' + BS + 'ssh_config' } })
    await expect(operations.testConnection(environment)).rejects.toMatchObject({
      code: 'host-identity-unverifiable',
      message: 'a Windows known_hosts source is not an expanded drive-absolute path',
    })
    expect(execState.calls.filter(call => call.file.endsWith('ssh-keygen.exe'))).toEqual([])
  })

  it('rejects a cert-authority marker as the sole strict host key before fingerprinting it', async () => {
    execState.handler = (file, args) => {
      if (file.endsWith('ssh.exe') && args.includes('-G')) return { stdout: sshG(), stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-F') return { stdout: `@cert-authority ${KEY_LINE}\n`, stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-lf') return { stdout: `256 ${FP} fixture (ED25519)\n`, stderr: '', error: null }
      if (file.endsWith('ssh.exe')) return { stdout: 'Linux\n/usr/bin/node\nv24.22.3\n', stderr: '', error: null }
      return { stdout: '', stderr: '', error: null }
    }
    const operations = createWindowsOpenSshPersonalOperations({ gate: host.gate, testing: { configFile: 'C:' + BS + 'fixture' + BS + 'ssh_config' } })
    await expect(operations.testConnection(environment)).rejects.toMatchObject({
      code: 'host-identity-unverifiable',
      message: 'Windows known_hosts must identify a direct host key',
    })
    expect(execState.calls.filter(call => call.file.endsWith('ssh-keygen.exe') && call.args[0] === '-lf')).toEqual([])
  })

  it('rejects exact-release drift before any network or deploy command', async () => {
    const release = host.sshVersion === '0.2.2-rc.5' ? '0.2.3-alpha.2' : '0.2.2-rc.5'
    const driftedGate = { ...host.gate, release }
    const operations = createWindowsOpenSshPersonalOperations({ gate: driftedGate, testing: { configFile: 'C:' + BS + 'fixture' + BS + 'ssh_config' } })
    await expect(operations.installHelper(environment)).rejects.toThrow('the selected dsh-ssh package identity differs from the capability gate')
    const commands = execState.calls.filter(call => call.file.endsWith('ssh.exe') && !call.args.includes('-G'))
    expect(commands).toEqual([])
  })

  it('does not start an install when the resolved host key differs', async () => {
    const other = `SHA256:${'B'.repeat(43)}`
    execState.handler = (file, args) => {
      if (file.endsWith('ssh.exe') && args.includes('-G')) return { stdout: sshG(), stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-F') return { stdout: `${KEY_LINE}\n`, stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-lf') return { stdout: `256 ${other} fixture (ED25519)\n`, stderr: '', error: null }
      return { stdout: '', stderr: '', error: null }
    }
    const operations = createWindowsOpenSshPersonalOperations({ gate: host.gate, testing: { configFile: 'C:\\fixture\\ssh_config' } })
    await expect(operations.installHelper(environment)).rejects.toMatchObject({ code: 'host-key-mismatch' })
    const commands = execState.calls.filter(call => call.file.endsWith('ssh.exe') && !call.args.includes('-G'))
    expect(commands).toEqual([])
  })
})

type FakeChild = EventEmitter & {
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  kill: ReturnType<typeof vi.fn>
}

const controlChild = (protocol: WindowsHostFixture['protocol'], hello: Record<string, unknown>) => {
  const child = new EventEmitter() as FakeChild
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = vi.fn(() => { queueMicrotask(() => child.emit('close', 0, null)); return true })
  new protocol.SshRpcPeer(child.stdin, child.stdout, 64 * 1024 * 1024, 128, async method => method === 'hello' ? hello : null)
  return child
}

describe.skipIf(process.platform !== 'win32')('createWindowsOpenSshInitiator', () => {
  let host: WindowsHostFixture

  beforeEach(async () => { host = await loadWindowsHostFixture() })
  const tree = 'f'.repeat(64)
  const nodePath = '/usr/bin/node'
  const helperPath = '/opt/dsh-helper/helper-entry.mjs'
  const remoteEnvironment = (sha256 = host.artifact.sha256) => ({
    environmentId: 'dev-box', platform: 'linux', account: 'builder', hostKey: FP,
    personalIdentity: { hostname: 'build.internal', port: 22, credentialDigest: 'a'.repeat(64), initiator: B },
    namespace: 'dev-box', transport: 'helper' as const,
    helper: { sha256, protocol: 3, integrity: 2 as const, treeSha256: tree },
    connection: { host: 'ci', nodePath, helperPath },
    credentialIsolation: 'unattested' as const,
  })
  const manifest = (sha256 = host.artifact.sha256): DeploymentManifest => ({
    schemaVersion: 1, configVersion: 'personal-1', personalInitiator: B,
    environments: [remoteEnvironment(sha256) as never],
    bindings: [{ primary: 'C:\\workspace', environmentId: 'dev-box', rootId: 'root', path: '/srv/app', actions: ['read'] }],
  })

  const installRuntimeHandler = () => {
    const expectedLegacy = createHash('sha256').update(renderLegacyHelperEntry(tree)).digest('hex')
    const expectedCurrent = createHash('sha256').update(renderHelperEntry(tree)).digest('hex')
    execState.handler = (file, args) => {
      if (file.endsWith('ssh.exe') && args.includes('-G')) return { stdout: sshG(), stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-F') return { stdout: `${KEY_LINE}\n`, stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-lf') return { stdout: `256 ${FP} fixture (ED25519)\n`, stderr: '', error: null }
      if (file.endsWith('ssh.exe') && args.at(-1)?.includes('helper-entry')) {
        return { stdout: JSON.stringify({ legacy: expectedLegacy, current: expectedCurrent }), stderr: '', error: null }
      }
      return { stdout: '', stderr: '', error: null }
    }
  }

  it.skipIf(!(SUPPORTED_SSH_RELEASES as readonly string[]).includes(classifyInstallation().release ?? ''))('opens a control generation through the production Windows argv without fixture switches', async () => {
    installRuntimeHandler()
    const child = controlChild(host.protocol, {
      protocol: 3, hash: host.artifact.sha256, kind: 'node-script', platform: 'linux',
      nodeVersion: 'v24.22.3', executable: nodePath, root: '/opt/dsh-helper', workspace: '/srv/app',
    })
    const start = vi.fn(() => child as never)
    const backend = createWindowsOpenSshInitiator({
      manifest: manifest(), logger: { debug: () => {}, warn: () => {} }, gate: host.gate, initiator: B,
      testing: { start },
    })
    try {
      const opened = await backend.runtime.open('dev-box', '/srv/app')
      expect(opened.hello).toMatchObject({ protocol: 3, platform: 'linux', workspace: '/srv/app' })
      expect(start).toHaveBeenCalledExactlyOnceWith(windowsOpenSshCommands().ssh, expect.any(Array))
      const argv = start.mock.calls[0]![1] as string[]
      expect(argv).not.toContain('-F')
      expect(argv).not.toContain('IdentityAgent=none')
      expect(argv).not.toContain('IdentitiesOnly=yes')
      expect(argv).not.toContain('IdentityFile=none')
      expect(argv).toContain('PasswordAuthentication=no')
      expect(argv).toContain('KnownHostsCommand=none')
      expect(argv.at(-2)).toBe('ci')
      expect(argv.at(-1)).toBe(`'${nodePath}' '--disable-sigusr1' '${helperPath}'`)
    } finally {
      await backend.runtime.disposeAll().catch(() => {})
    }
  })

  it('opens a Files SFTP endpoint through fixed System32 OpenSSH without requiring a transfer block', async () => {
    installRuntimeHandler()
    const child = sftpBrowseChild()
    const start = vi.fn(() => child as never)
    const backend = createWindowsOpenSshInitiator({
      manifest: manifest(), logger: { debug: () => {}, warn: () => {} }, gate: host.gate, initiator: B,
      testing: { start },
    })
    let files: Awaited<ReturnType<typeof backend.runtime.openFilesSftp>> | undefined
    try {
      const environment = manifest().environments[0]!
      files = await backend.runtime.openFilesSftp('dev-box', new AbortController().signal, environmentDigest(environment))
      expect(start).toHaveBeenCalledExactlyOnceWith(windowsOpenSshCommands().ssh, expect.any(Array))
      const argv = start.mock.calls[0]![1] as string[]
      expect(argv).toContain('-s')
      expect(argv.slice(-2)).toEqual(['ci', 'sftp'])
      await expect(files.client.readdirBounded('/srv/app', new AbortController().signal)).resolves.toEqual({
        entries: [
          { name: 'child', type: 'directory' },
          { name: 'file.txt', type: 'file' },
        ],
        truncated: false,
      })
      backend.runtime.retireInitiator()
      expect(files.live()).toBe(false)
    } finally {
      await files?.dispose().catch(() => {})
      await backend.runtime.disposeAll().catch(() => {})
    }
  })

  it('never launches when the recorded helper digest is not the exact Host artifact', async () => {
    installRuntimeHandler()
    const start = vi.fn()
    const backend = createWindowsOpenSshInitiator({
      manifest: manifest('0'.repeat(64)), logger: { debug: () => {}, warn: () => {} }, gate: host.gate, initiator: B,
      testing: { start: start as never },
    })
    try {
      await expect(backend.runtime.open('dev-box', '/srv/app')).rejects.toMatchObject({ code: 'helper-hash-mismatch' })
      expect(start).not.toHaveBeenCalled()
      const remoteCommands = execState.calls.filter(call => call.file.endsWith('ssh.exe') && !call.args.includes('-G'))
      expect(remoteCommands).toEqual([])
    } finally {
      await backend.runtime.disposeAll().catch(() => {})
    }
  })
})

const be32 = (value: number): Buffer => {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(value)
  return out
}
const sfString = (value: string | Buffer): Buffer => {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
  return Buffer.concat([be32(bytes.length), bytes])
}
const sftpFrame = (body: Buffer): Buffer => Buffer.concat([be32(body.length), body])
const sftpStatus = (code: number, message = ''): Buffer => Buffer.concat([be32(code), sfString(message), sfString('')])
const sftpEntry = (name: string, permissions: number): Buffer =>
  Buffer.concat([sfString(name), sfString(''), be32(4), be32(permissions)])

/** A packet-level SFTP server child: just enough v3 framing for init/realpath/readdir/close. */
const sftpBrowseChild = (options: { failReaddir?: boolean; holdRealpath?: boolean } = {}): FakeChild & { realpathSeen: Promise<void> } => {
  const child = new EventEmitter() as FakeChild
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = vi.fn(() => true)
  let buffered = Buffer.alloc(0)
  let readdirCount = 0
  const realpathSeen = Promise.withResolvers<void>()
  const reply = (type: number, id: number, payload: Buffer): void => {
    child.stdout.write(sftpFrame(Buffer.concat([Buffer.from([type]), be32(id), payload])))
  }
  child.stdin.on('data', (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk])
    while (buffered.length >= 4 && buffered.length >= 4 + buffered.readUInt32BE(0)) {
      const length = buffered.readUInt32BE(0)
      const message = buffered.subarray(4, 4 + length)
      buffered = buffered.subarray(4 + length)
      const type = message.readUInt8(0)
      if (type === 1) {
        queueMicrotask(() => child.stdout.write(sftpFrame(Buffer.concat([Buffer.from([2]), be32(3)]))))
        continue
      }
      const id = message.readUInt32BE(1)
      const payload = message.subarray(5)
      if (type === 16) {
        realpathSeen.resolve()
        const length = payload.readUInt32BE(0)
        const requested = payload.toString('utf8', 4, 4 + length)
        const resolved = requested === '.' ? '/fixture' : requested
        if (options.holdRealpath !== true) reply(104, id, Buffer.concat([be32(1), sfString(resolved), sfString(''), be32(0)]))
      } else if (type === 11) {
        reply(102, id, sfString(Buffer.from('directory')))
      } else if (type === 12) {
        readdirCount++
        if (options.failReaddir === true) reply(101, id, sftpStatus(4, 'fixture read failure'))
        else if (readdirCount === 1) {
          reply(104, id, Buffer.concat([
            be32(2),
            sftpEntry('child', 0o040755),
            sftpEntry('file.txt', 0o100644),
          ]))
        } else reply(101, id, sftpStatus(1))
      } else if (type === 4) {
        reply(101, id, sftpStatus(0))
      }
    }
  })
  return Object.assign(child, { realpathSeen: realpathSeen.promise })
}

describe.skipIf(process.platform !== 'win32')('listWindowsOpenSshDirectories', () => {
  const spawn = vi.mocked(spawnWindowsOpenSsh)
  const operation = () => ({ initiator: B, assertCurrent: vi.fn(), signal: new AbortController().signal })
  const configOf = (environment: PersonalEnvironment): PersonalConfig => ({ schemaVersion: 2, revision: 1, environments: [environment], bindings: [] })

  beforeEach(() => {
    spawn.mockReset()
  })

  const managedFixture = (): { config: PersonalConfig; environment: PersonalEnvironment; credentialRoot: string } => {
    const credentialRoot = join(tempdir(), 'credential-root')
    new WindowsCredentialStore(credentialRoot)
    const environment = personalEnvironment({ credential: { kind: 'managed', credentialId: '0123456789ab' } })
    const config = configOf(environment)
    renderWindowsSshConfig(config, credentialRoot)
    recordWindowsKnownHost(credentialRoot, 'build.internal', 22, [KEY_LINE])
    const keyPath = join(credentialRoot, 'keys', '0123456789ab')
    const keys = openWindowsPersonalFiles(keyPath)
    try { keys.writeBytes(keyPath, Buffer.from('synthetic private key bytes')) }
    finally { keys.close() }
    knownHosts = join(credentialRoot, 'known_hosts').replaceAll('\\', '/')
    return { config, environment, credentialRoot }
  }

  it('uses the exact managed config before Link, passes fixed System32 argv, and returns a bounded names view', async () => {
    const { config, environment, credentialRoot } = managedFixture()
    const child = sftpBrowseChild()
    spawn.mockReturnValue(child as never)
    const current = operation()

    await expect(listWindowsOpenSshDirectories(config, environment, credentialRoot, '/fixture', current))
      .resolves.toEqual({ path: '/fixture', parent: '/', entries: [{ name: 'child', path: '/fixture/child' }] })

    expect(spawn).toHaveBeenCalledExactlyOnceWith(windowsOpenSshCommands().ssh, expect.any(Array))
    const argv = spawn.mock.calls[0]![1]
    const configFile = join(credentialRoot, 'ssh_config')
    expect(argv[argv.indexOf('-F') + 1]).toBe(configFile)
    expect(argv).toContain('-s')
    expect(argv.at(-2)).toBe('dsh-dev-box')
    expect(argv.at(-1)).toBe('sftp')
    expect(argv).toContain('PasswordAuthentication=no')
    expect(argv).toContain('KbdInteractiveAuthentication=no')
    expect(argv).not.toContain('IdentityAgent=none')
    expect(argv).not.toContain('IdentitiesOnly=yes')
    expect(argv).not.toContain('IdentityFile=none')

    const query = execState.calls.find(call => call.file.endsWith('ssh.exe') && call.args.includes('-G'))
    expect(query).toBeDefined()
    expect(query!.args[query!.args.indexOf('-F') + 1]).toBe(configFile)
    expect(query!.args).not.toContain('IdentityAgent=none')
    expect(query!.args).not.toContain('IdentitiesOnly=yes')
    expect(query!.args).not.toContain('IdentityFile=none')
    expect(current.assertCurrent).toHaveBeenCalled()
  })

  it('refuses a replaced managed known_hosts object before SFTP spawn', async () => {
    const { config, environment, credentialRoot } = managedFixture()
    const hostsPath = join(credentialRoot, 'known_hosts')
    const child = sftpBrowseChild()
    spawn.mockReturnValue(child as never)
    const base = execState.handler
    let replaced = false
    execState.handler = (file, args, input) => {
      if (!replaced && file.endsWith('ssh-keygen.exe') && args[0] === '-lf') {
        const files = openWindowsPersonalFiles(hostsPath)
        try { files.writeBytes(hostsPath, Buffer.from(`${KEY_LINE}
`)) }
        finally { files.close() }
        replaced = true
      }
      return base(file, args, input)
    }
    await expect(listWindowsOpenSshDirectories(config, environment, credentialRoot, '/fixture', operation()))
      .rejects.toMatchObject({ code: 'host-identity-unverifiable' })
    expect(replaced).toBe(true)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('refuses a stale derived config before identity resolution or spawn', async () => {
    const { config, environment, credentialRoot } = managedFixture()
    const stale = {
      ...config,
      environments: [{ ...environment, endpoint: { ...environment.endpoint, hostname: 'stale.internal' } }],
    }
    await expect(listWindowsOpenSshDirectories(stale, environment, credentialRoot, '/fixture', operation()))
      .rejects.toMatchObject({ code: 'host-identity-unverifiable', message: 'the Windows SSH host identity could not be verified' })
    expect(spawn).not.toHaveBeenCalled()
    expect(execState.calls.filter(call => call.file.endsWith('ssh.exe'))).toEqual([])
  })

  it('refuses an ACL-loosened managed key before identity resolution or spawn', async () => {
    const { config, environment, credentialRoot } = managedFixture()
    execFileSync(join(windowsSystem32(), 'icacls.exe'), [join(credentialRoot, 'keys', '0123456789ab'), '/grant', '*S-1-1-0:(R)'], { stdio: 'ignore' })
    await expect(listWindowsOpenSshDirectories(config, environment, credentialRoot, '/fixture', operation()))
      .rejects.toMatchObject({ code: 'host-identity-unverifiable', message: 'the Windows SSH host identity could not be verified' })
    expect(spawn).not.toHaveBeenCalled()
    expect(execState.calls.filter(call => call.file.endsWith('ssh.exe'))).toEqual([])
  })

  it.each([
    ['hostname', 'host-identity-unverifiable'],
    ['account', 'account-mismatch'],
    ['fingerprint', 'host-key-mismatch'],
  ] as const)('refuses saved %s drift before launch', async (drift, code) => {
    const base = personalEnvironment()
    const environment = drift === 'hostname'
      ? { ...base, endpoint: { ...base.endpoint, hostname: 'other.internal' } }
      : drift === 'account'
        ? { ...base, endpoint: { ...base.endpoint, user: 'someone' } }
        : { ...base, hostKey: `SHA256:${'B'.repeat(43)}` }
    await expect(listWindowsOpenSshDirectories(configOf(environment), environment, join(tempdir(), 'credentials'), '/fixture', operation()))
      .rejects.toMatchObject({ code })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('settles a pending SFTP command when disposal aborts the packet machine', async () => {
    const child = sftpBrowseChild({ holdRealpath: true })
    const client = SftpClient.fromChild(child as never)
    const controller = new AbortController()
    const pending = browseManagementDirectories(client, '/fixture', controller.signal)
    await child.realpathSeen
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'remote-path-listing-failed' })
    expect(child.kill).toHaveBeenCalled()
  })

  it('closes the SFTP child and sanitizes a read failure', async () => {
    const environment = personalEnvironment()
    const child = sftpBrowseChild({ failReaddir: true })
    spawn.mockReturnValue(child as never)
    await expect(listWindowsOpenSshDirectories(configOf(environment), environment, join(tempdir(), 'credentials'), '/fixture', operation()))
      .rejects.toMatchObject({ code: 'remote-path-listing-failed', message: 'the SSH directory listing could not be completed' })
    expect(child.kill).toHaveBeenCalled()
    expect(child.stdin.destroyed).toBe(true)
    expect(child.stdout.destroyed).toBe(true)
  })
  it('scans host keys through fixed System32 keyscan and sibling keygen without exposing lines', async () => {
    execState.handler = (file, args, _input) => {
      if (file.endsWith('ssh-keyscan.exe')) return { stdout: `# comment
${KEY_LINE}
`, stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-lf') return { stdout: `256 ${FP} scanned (ED25519)
`, stderr: '', error: null }
      return { stdout: '', stderr: '', error: null }
    }
    await expect(scanWindowsOpenSshHostKeys('build.internal', 22, new AbortController().signal)).resolves.toEqual([
      { type: 'ssh-ed25519', fingerprint: FP, line: KEY_LINE },
    ])
    const scanCall = execState.calls.find(call => call.file.endsWith('ssh-keyscan.exe'))
    expect(scanCall?.args).toEqual(['-T', '5', '-p', '22', 'build.internal'])
    const keygenCall = execState.calls.find(call => call.file.endsWith('ssh-keygen.exe') && call.args[0] === '-lf')
    expect(keygenCall?.args).toEqual(['-lf', '-'])
    expect(keygenCall?.input).toBe(`${KEY_LINE}
`)
  })

  it('refuses scan option injection and unrelated keyscan targets before keygen', async () => {
    await expect(scanWindowsOpenSshHostKeys('-bad', 22, new AbortController().signal)).rejects.toMatchObject({ code: 'host-key-scan-failed' })
    expect(execState.calls.filter(call => call.file.endsWith('ssh-keyscan.exe'))).toEqual([])
    execState.handler = file => file.endsWith('ssh-keyscan.exe')
      ? { stdout: `192.0.2.10 ssh-ed25519 ${'A'.repeat(64)}
`, stderr: '', error: null }
      : { stdout: '', stderr: '', error: null }
    await expect(scanWindowsOpenSshHostKeys('build.internal', 22, new AbortController().signal)).rejects.toMatchObject({ code: 'host-key-scan-failed' })
    expect(execState.calls.filter(call => call.file.endsWith('ssh-keygen.exe'))).toEqual([])
  })

})

describe.skipIf(process.platform !== 'win32')('testWindowsOpenSshEnvironment', () => {
  const operation = () => ({ initiator: B, assertCurrent: vi.fn(), signal: new AbortController().signal })
  const configOf = (environment: PersonalEnvironment): PersonalConfig => ({ schemaVersion: 2, revision: 1, environments: [environment], bindings: [] })
  const testCommand = 'uname -s; command -v node || true; node -v 2>/dev/null || true'

  const managedFixture = (): { config: PersonalConfig; environment: PersonalEnvironment; credentialRoot: string } => {
    const credentialRoot = join(tempdir(), 'credential-root')
    new WindowsCredentialStore(credentialRoot)
    const environment = personalEnvironment({ credential: { kind: 'managed', credentialId: '0123456789ab' } })
    const config = configOf(environment)
    renderWindowsSshConfig(config, credentialRoot)
    recordWindowsKnownHost(credentialRoot, 'build.internal', 22, [KEY_LINE])
    const keyPath = join(credentialRoot, 'keys', '0123456789ab')
    const keys = openWindowsPersonalFiles(keyPath)
    try { keys.writeBytes(keyPath, Buffer.from('synthetic private key bytes')) }
    finally { keys.close() }
    knownHosts = join(credentialRoot, 'known_hosts').replaceAll(String.fromCharCode(92), '/')
    return { config, environment, credentialRoot }
  }

  const successfulHandler = () => {
    execState.handler = (file, args) => {
      if (file.endsWith('ssh.exe') && args.includes('-G')) return { stdout: sshG(), stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-F') return { stdout: `${KEY_LINE}\n`, stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-lf') return { stdout: `256 ${FP} fixture (ED25519)\n`, stderr: '', error: null }
      if (file.endsWith('ssh.exe')) return { stdout: 'Linux\n/usr/bin/node\nv24.22.3\n', stderr: '', error: null }
      return { stdout: '', stderr: '', error: null }
    }
  }

  it('uses exact fixed System32 argv and the protected managed config for the connection probe', async () => {
    const { config, environment, credentialRoot } = managedFixture()
    successfulHandler()
    const current = operation()

    await expect(testWindowsOpenSshEnvironment(config, environment, credentialRoot, current))
      .resolves.toEqual({ platform: 'linux', nodePath: '/usr/bin/node', nodeVersion: 'v24.22.3' })

    const configFile = join(credentialRoot, 'ssh_config')
    const sessions = execState.calls.filter(call => call.file === windowsOpenSshCommands().ssh && !call.args.includes('-G'))
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.args).toEqual([...windowsOpenSshSessionArgs('dsh-dev-box', configFile), testCommand])
    expect(sessions[0]!.args.filter((value, index) => value === 'BatchMode=yes' && sessions[0]!.args[index - 1] === '-o')).toHaveLength(1)
    expect(sessions[0]!.input).toBeUndefined()
    expect(sessions[0]!.env?.SSH_ASKPASS_REQUIRE).toBe('never')
    expect(sessions[0]!.env?.LC_ALL).toBe('C')
    for (const key of Object.keys(sessions[0]!.env ?? {})) expect(key.toLowerCase()).not.toBe('ssh_askpass')
    const query = execState.calls.find(call => call.file.endsWith('ssh.exe') && call.args.includes('-G'))
    expect(query).toBeDefined()
    expect(query!.args[query!.args.indexOf('-F') + 1]).toBe(configFile)
    expect(current.assertCurrent).toHaveBeenCalled()
  })

  it('runs the B Helper install through fixed System32 argv and returns the exact release artifact record', async () => {
    const host = await loadWindowsHostFixture()
    const { config, environment, credentialRoot } = managedFixture()
    const libRoot = join(host.artifact.root, 'lib')
    const remoteLib = Object.fromEntries(readdirSync(libRoot)
      .filter(name => statSync(join(libRoot, name)).isFile())
      .map(name => [name, createHash('sha256').update(readFileSync(join(libRoot, name))).digest('hex')]))
    const tree = 'e'.repeat(64)
    execState.handler = (file, args) => {
      if (file.endsWith('ssh.exe') && args.includes('-G')) return { stdout: sshG(), stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-F') return { stdout: `${KEY_LINE}\n`, stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-lf') return { stdout: `256 ${FP} fixture (ED25519)\n`, stderr: '', error: null }
      if (file.endsWith('ssh.exe')) {
        const command = args.at(-1) ?? ''
        if (command.startsWith('printf')) return { stdout: 'Linux\n/usr/bin/node\n/home/builder\n', stderr: '', error: null }
        if (command.includes('mkdirSync')) return { stdout: JSON.stringify({ outcome: 'installed' }), stderr: '', error: null }
        if (command.includes('npm.status===0')) return { stdout: JSON.stringify({ version: 'v24.22.3', npm: true }), stderr: '', error: null }
        if (command.includes('renameSync')) return { stdout: JSON.stringify({ written: true, count: 2 }), stderr: '', error: null }
        return { stdout: JSON.stringify({ tree, lib: remoteLib }), stderr: '', error: null }
      }
      return { stdout: '', stderr: '', error: null }
    }
    const current = operation()

    await expect(installWindowsOpenSshEnvironmentHelper(
      config, environment, credentialRoot, { ...host.artifact, release: host.sshVersion }, undefined, current,
    )).resolves.toEqual({
      nodePath: '/usr/bin/node',
      helperPath: `/home/builder/.dsh-helper/${host.sshVersion}/helper-entry.mjs`,
      sha256: host.artifact.sha256,
      integrity: 2,
      treeSha256: tree,
      protocol: 3,
    })

    const configFile = join(credentialRoot, 'ssh_config')
    const sessions = execState.calls.filter(call => call.file === windowsOpenSshCommands().ssh && !call.args.includes('-G'))
    expect(sessions).toHaveLength(5)
    for (const call of sessions) {
      expect(call.args.slice(0, -1)).toEqual(windowsOpenSshSessionArgs('dsh-dev-box', configFile))
      expect(call.env?.LC_ALL).toBe('C')
      expect(call.env?.SSH_ASKPASS_REQUIRE).toBe('never')
    }
    expect(sessions.map(call => call.args.at(-1)).join('\n')).toContain(host.sshVersion)
    const entryInput = JSON.parse(sessions.at(-1)!.input ?? '{}') as { legacy?: string; current?: string }
    expect(entryInput.legacy).toContain(tree)
    expect(entryInput.current).toContain(tree)
    expect(current.assertCurrent).toHaveBeenCalled()
  })

  it.each([
    ['hostname', 'host-identity-unverifiable'],
    ['account', 'account-mismatch'],
    ['fingerprint', 'host-key-mismatch'],
  ] as const)('refuses saved %s drift before launching the connection probe', async (drift, code) => {
    const base = personalEnvironment()
    const environment = drift === 'hostname'
      ? { ...base, endpoint: { ...base.endpoint, hostname: 'other.internal' } }
      : drift === 'account'
        ? { ...base, endpoint: { ...base.endpoint, user: 'someone' } }
        : { ...base, hostKey: `SHA256:${'B'.repeat(43)}` }
    await expect(testWindowsOpenSshEnvironment(configOf(environment), environment, join(tempdir(), 'credentials'), operation()))
      .rejects.toMatchObject({ code })
    expect(execState.calls.filter(call => call.file.endsWith('ssh.exe') && !call.args.includes('-G'))).toEqual([])
  })

  it('classifies OpenSSH stderr internally and returns only the fixed RPC-safe diagnostic', async () => {
    const environment = personalEnvironment()
    execState.handler = (file, args) => {
      if (file.endsWith('ssh.exe') && args.includes('-G')) return { stdout: sshG(), stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-F') return { stdout: `${KEY_LINE}\n`, stderr: '', error: null }
      if (file.endsWith('ssh-keygen.exe') && args[0] === '-lf') return { stdout: `256 ${FP} fixture (ED25519)\n`, stderr: '', error: null }
      if (file.endsWith('ssh.exe')) {
        const failure = Object.assign(new Error('fixture exit'), { code: 255, killed: false, signal: null })
        return { stdout: 'partial stdout must not escape', stderr: 'Host key verification failed.\nraw target and argv secret', error: failure }
      }
      return { stdout: '', stderr: '', error: null }
    }

    const failure = await testWindowsOpenSshEnvironment(configOf(environment), environment, join(tempdir(), 'credentials'), operation()).catch(error => error)
    expect(failure).toMatchObject({
      name: 'HelperInstallError', code: 'ssh-connect-host-key', message: 'OpenSSH could not complete the request.',
      details: { stage: 'ssh-connect', retryable: false, remediation: 'host-key', exitCode: 255, stderr: 'Host key verification failed.' },
    })
    expect(failure?.cause).toBeUndefined()
    expect(String(failure?.message)).not.toContain('raw target')
    expect(JSON.stringify(failure?.details)).not.toContain('raw target')
    expect(JSON.stringify(failure?.details)).not.toContain('partial stdout')
  })

  it('refuses a managed password-shaped credential without a protected access key before any OpenSSH launch', async () => {
    const credentialRoot = join(tempdir(), 'credential-root')
    new WindowsCredentialStore(credentialRoot)
    const environment = personalEnvironment({ credential: { kind: 'managed', credentialId: '0123456789ab' } })
    const config = configOf(environment)
    renderWindowsSshConfig(config, credentialRoot)
    recordWindowsKnownHost(credentialRoot, 'build.internal', 22, [KEY_LINE])

    await expect(testWindowsOpenSshEnvironment(config, environment, credentialRoot, operation()))
      .rejects.toMatchObject({ code: 'credential-not-found', message: 'the SSH credential was not found' })
    expect(execState.calls.filter(call => call.file.endsWith('ssh.exe'))).toEqual([])
  })

  it('keeps browse missing-key behavior unchanged while the environment test uses credential-not-found', async () => {
    const credentialRoot = join(tempdir(), 'credential-root')
    new WindowsCredentialStore(credentialRoot)
    const environment = personalEnvironment({ credential: { kind: 'managed', credentialId: '0123456789ab' } })
    const config = configOf(environment)
    renderWindowsSshConfig(config, credentialRoot)
    recordWindowsKnownHost(credentialRoot, 'build.internal', 22, [KEY_LINE])

    await expect(listWindowsOpenSshDirectories(config, environment, credentialRoot, '/fixture', operation()))
      .rejects.toMatchObject({ code: 'remote-path-listing-failed' })
  })
})
