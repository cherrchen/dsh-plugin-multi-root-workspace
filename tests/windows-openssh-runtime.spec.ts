/** Windows OpenSSH runtime backend — argv, environment, artifact and generation contracts. */
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHelperEntry, renderLegacyHelperEntry } from '../src/remote/personal/operations.ts'
import type { PersonalEnvironment } from '../src/remote/personal/config.ts'
import type { DeploymentManifest } from '../src/remote/manifest.ts'
import type { SshCapability } from '../src/compat/dsh-version.ts'
import { createWindowsOpenSshInitiator, createWindowsOpenSshPersonalOperations } from '../src/remote/initiator/windows-openssh-runtime.ts'
import { windowsOpenSshCommands, windowsOpenSshEnv, windowsOpenSshSessionArgs } from '../src/remote/initiator/windows-openssh.ts'
import { requireHostSshArtifact } from '../src/compat/ssh-packages.ts'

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

  it('opens a control generation through the production Windows argv without fixture switches', async () => {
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
