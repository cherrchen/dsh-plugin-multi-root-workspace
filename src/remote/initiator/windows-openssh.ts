import { win32 } from 'node:path'

export function windowsSystem32(systemRoot: string | undefined = process.env.SystemRoot): string {
  if (systemRoot === undefined || !/^[A-Za-z]:[\\/]/u.test(systemRoot) || systemRoot.includes('\0')) {
    throw new Error('Windows SystemRoot is unavailable')
  }
  if (systemRoot.split(/[\\/]/u).some(part => part === '.' || part === '..')) throw new Error('Windows SystemRoot is unavailable')
  return win32.join(systemRoot, 'System32')
}

export function windowsOpenSshCommands(systemRoot?: string) {
  const root = win32.join(windowsSystem32(systemRoot), 'OpenSSH')
  return { ssh: win32.join(root, 'ssh.exe'), keygen: win32.join(root, 'ssh-keygen.exe'), keyscan: win32.join(root, 'ssh-keyscan.exe') }
}

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

function windowsOpenSshSessionArgs(alias: string, config?: string): string[] {
  if (!/^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,63}$/u.test(alias)) throw new Error('Invalid SSH alias')
  if (config !== undefined && (!/^[A-Za-z]:[\\/]/u.test(config) || config.includes('\0'))) {
    throw new Error('Managed SSH config requires an absolute local Windows path')
  }
  return [
    '-T', ...(config === undefined ? [] : ['-F', config]),
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ForwardAgent=no',
    '-o', 'ClearAllForwardings=yes', '-o', 'UpdateHostKeys=no', '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no', alias,
  ]
}

export function windowsOpenSshHelperArgs(input: {
  readonly alias: string
  readonly node: string
  readonly helper: string
  readonly config?: string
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

export function windowsOpenSshRelayArgs(input: { readonly alias: string; readonly config: string; readonly node: string; readonly root: string; readonly path: string }): string[] {
  const normalized = (path: string): boolean => path.startsWith('/') && !/[\p{Cc}]/u.test(path) && path.split('/').slice(1).every(part => part !== '' && part !== '.' && part !== '..')
  if (!normalized(input.node) || !normalized(input.root) || !normalized(input.path) || !input.path.startsWith(input.root + '/')) throw new Error('Windows SSH Helper returned an invalid stream path')
  return [...windowsOpenSshSessionArgs(input.alias, input.config), [input.node, '--disable-sigusr1', '-e', relaySource, '--', input.path].map(quote).join(' ')]
}
