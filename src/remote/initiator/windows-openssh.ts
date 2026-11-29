import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { win32 } from 'node:path'

const windowsAbsoluteLocal = (value: string): boolean => /^[A-Za-z]$/u.test(value[0] ?? '') && value[1] === ':'
  && (value[2] === '/' || value[2] === String.fromCharCode(92))

export function windowsSystem32(systemRoot: string | undefined = process.env.SystemRoot): string {
  if (systemRoot === undefined || !windowsAbsoluteLocal(systemRoot) || systemRoot.includes(String.fromCharCode(0))) {
    throw new Error('Windows SystemRoot is unavailable')
  }
  const backslash = String.fromCharCode(92)
  if (systemRoot.replaceAll('/', backslash).split(backslash).some(part => part === '.' || part === '..')) throw new Error('Windows SystemRoot is unavailable')
  return win32.join(systemRoot, 'System32')
}

export function windowsOpenSshCommands(systemRoot?: string) {
  const root = win32.join(windowsSystem32(systemRoot), 'OpenSSH')
  return { ssh: win32.join(root, 'ssh.exe'), keygen: win32.join(root, 'ssh-keygen.exe'), keyscan: win32.join(root, 'ssh-keyscan.exe') }
}

const quote = (value: string): string => `'${value.replaceAll("'", "'" + String.fromCharCode(92) + "''")}'`

/**
 * The one Windows OpenSSH option set every mode shares. `flags` are mode
 * selectors such as `-G` or `-s`; they always precede the alias, and the
 * remote command/subsystem name follows it.
 */
export function windowsOpenSshSessionArgs(alias: string, config?: string, flags: readonly string[] = [], auth: 'key' | 'password-bootstrap' = 'key'): string[] {
  if (!/^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,127}$/u.test(alias)) throw new Error('Invalid SSH alias')
  if (config !== undefined && (!windowsAbsoluteLocal(config) || config.includes(String.fromCharCode(0)))) {
    throw new Error('Managed SSH config requires an absolute local Windows path')
  }
  const authentication = auth === 'password-bootstrap'
    ? ['-o', 'BatchMode=no', '-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=password', '-o', 'PasswordAuthentication=yes', '-o', 'KbdInteractiveAuthentication=no', '-o', 'NumberOfPasswordPrompts=1', '-o', 'IdentityFile=none', '-o', 'IdentityAgent=none']
    : ['-o', 'BatchMode=yes', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no']

  return [
    '-T', ...(config === undefined ? [] : ['-F', config]), ...flags,
    ...authentication,
    '-o', 'StrictHostKeyChecking=yes', '-o', 'KnownHostsCommand=none', '-o', 'VerifyHostKeyDNS=no',
    '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'UpdateHostKeys=no',
    '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none', '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no', alias,
  ]
}

/** Password bootstrap is the one scoped exception to the default key-only
 * noninteractive argv; it is still fixed, pinned, and single-purpose. */
export function windowsOpenSshPasswordBootstrapArgs(alias: string, config: string): string[] {
  return windowsOpenSshSessionArgs(alias, config, [], 'password-bootstrap')
}

/** Force every OpenSSH child noninteractive while preserving agent/identity configuration. */
export function windowsOpenSshEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    const lower = key.toLowerCase()
    if (lower === 'ssh_askpass' || lower === 'display' || lower === 'dsh_ssh_secret_file' || lower === 'ssh_askpass_require') continue
    env[key] = value
  }
  env.SSH_ASKPASS_REQUIRE = 'never'
  return env
}

export function spawnWindowsOpenSsh(file: string, args: string[]): ChildProcessWithoutNullStreams {
  return spawn(file, args, { env: windowsOpenSshEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
}

export function windowsOpenSshHelperArgs(input: {
  readonly alias: string
  readonly node: string
  readonly helper: string
  readonly config?: string | undefined
}): string[] {
  if (![input.node, input.helper].every(path => path.startsWith('/') && !path.includes('\0'))) {
    throw new Error('Helper launch requires absolute POSIX paths')
  }
  const command = [input.node, '--disable-sigusr1', input.helper].map(quote).join(' ')
  return [...windowsOpenSshSessionArgs(input.alias, input.config), command]
}

export const windowsOpenSshFixtureOptions = ['-o', 'IdentityAgent=none', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityFile=none'] as const

const relaySource = [
  "const { createConnection } = require('node:net')",
  'const socket = createConnection({ path: process.argv[1], allowHalfOpen: true })',
  'const fail = () => { socket.destroy(); process.stdin.destroy(); process.exitCode = 1 }',
  "socket.on('error', fail); process.stdin.on('error', fail); process.stdout.on('error', fail)",
  "socket.once('end', () => process.stdout.end()); socket.once('close', () => process.stdin.destroy())",
  'process.stdin.pipe(socket); socket.pipe(process.stdout)',
].join('; ')

export function windowsOpenSshRelayArgs(input: { readonly alias: string; readonly config?: string | undefined; readonly node: string; readonly root: string; readonly path: string }): string[] {
  const normalized = (path: string): boolean => path.startsWith('/') && !/[\p{Cc}]/u.test(path) && path.split('/').slice(1).every(part => part !== '' && part !== '.' && part !== '..')
  if (!normalized(input.node) || !normalized(input.root) || !normalized(input.path) || !input.path.startsWith(input.root + '/')) throw new Error('Windows SSH Helper returned an invalid stream path')
  return [...windowsOpenSshSessionArgs(input.alias, input.config), [input.node, '--disable-sigusr1', '-e', relaySource, '--', input.path].map(quote).join(' ')]
}
