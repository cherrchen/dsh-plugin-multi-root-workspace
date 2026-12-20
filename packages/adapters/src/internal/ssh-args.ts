/**
 * Strict OpenSSH connection argument construction for the S6-5 SSH adapter.
 * Every value is validated and passed as argv; no shell interpolation occurs.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/internal/ssh-args
 */

import { isAbsolute } from 'node:path'
import { fail, ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { validateHostTarget } from './ssh-known-hosts.ts'

export type SshConnectionConfigInput = Readonly<{
  host: string
  port: number
  user?: string
  identityFile?: string
  knownHostsFile: string
  configFile?: string
  alias?: string
  sshBinary?: string
  remoteRoot?: string
}>

export type SshConnectionConfig = Readonly<{
  sshBinary: string
  configFile: string
  knownHostsFile: string
  identityFile?: string
  host: string
  port: number
  user?: string
  destination: string
  baseArgs: readonly string[]
  args: readonly string[]
  configText: string
}>

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function validateOptionText(value: unknown, label: string): Result<string> {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || hasControlCharacters(value)) {
    return fail('invalid-input', `the SSH ${label} is empty or contains control characters`)
  }
  return ok(value)
}

function validateAbsolutePath(value: unknown, label: string): Result<string> {
  if (typeof value !== 'string' || value.length === 0 || !isAbsolute(value) || hasControlCharacters(value)) {
    return fail('invalid-input', `the SSH ${label} must be an absolute local path`)
  }
  return ok(value)
}

function validateUser(value: unknown): Result<string> {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/u.test(value)) {
    return fail('invalid-input', 'the SSH user is malformed')
  }
  return ok(value)
}

function quoteOptionPath(path: string): string {
  if (/[\s"\\]/u.test(path)) {
    return '"' + path.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
  }
  return path
}

function validateRemoteRoot(value: unknown): Result<string> {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || hasControlCharacters(value)) {
    return fail('invalid-input', 'the remote root path is empty or contains control characters')
  }
  return ok(value)
}

/** POSIX single-quote one argument for a remote command string. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function buildSshConnectionConfig(input: SshConnectionConfigInput): Result<SshConnectionConfig> {
  const target = validateHostTarget(input.host, input.port)
  if (!target.ok) return target
  const knownHosts = validateAbsolutePath(input.knownHostsFile, 'known_hosts file')
  if (!knownHosts.ok) return knownHosts
  const configFile = input.configFile === undefined
    ? ok(process.platform === 'win32' ? 'NUL' : '/dev/null')
    : validateAbsolutePath(input.configFile, 'config file')
  if (!configFile.ok) return configFile
  let identityFile: string | undefined
  if (input.identityFile !== undefined) {
    if (typeof input.identityFile !== 'string' || input.identityFile.length === 0 || input.identityFile.includes('\0') || hasControlCharacters(input.identityFile) || input.identityFile.includes('PRIVATE KEY-----')) {
      return fail('invalid-input', 'the SSH identity file reference is malformed')
    }
    identityFile = input.identityFile
  }
  let user: string | undefined
  if (input.user !== undefined) {
    const checked = validateUser(input.user)
    if (!checked.ok) return checked
    user = checked.value
  }
  if (input.sshBinary !== undefined && (typeof input.sshBinary !== 'string' || input.sshBinary.length === 0 || hasControlCharacters(input.sshBinary))) {
    return fail('invalid-input', 'the SSH binary reference is malformed')
  }
  const sshBinary = input.sshBinary ?? 'ssh'
  const destination = user === undefined ? target.value.host : `${user}@${target.value.host}`
  const baseArgs: string[] = [
    '-F', configFile.value,
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${quoteOptionPath(knownHosts.value)}`,
    '-o', 'IdentitiesOnly=yes',
    ...(identityFile === undefined ? [] : ['-i', identityFile]),
    '-o', 'GlobalKnownHostsFile=/dev/null',
    '-o', 'ForwardAgent=no',
    '-o', 'UpdateHostKeys=no',
    '-o', 'ControlMaster=no',
    '-o', 'ControlPath=none',
    '-p', String(target.value.port),
  ]
  let configText: string
  if (input.configFile !== undefined) {
    const hostName = target.value.host
    configText = [
      `Host ${input.alias ?? hostName}`,
      `  HostName ${hostName}`,
      `  Port ${target.value.port}`,
      ...(user === undefined ? [] : [`  User ${user}`]),
      ...(identityFile === undefined ? [] : [`  IdentityFile "${identityFile.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`]),
      `  UserKnownHostsFile "${knownHosts.value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`,
      '  GlobalKnownHostsFile /dev/null',
      '  IdentitiesOnly yes',
      '  BatchMode yes',
      '  StrictHostKeyChecking yes',
      '  ForwardAgent no',
      '  UpdateHostKeys no',
      '  ControlMaster no',
      '  ControlPath none',
      '',
    ].join('\n')
  } else {
    configText = ''
  }
  return ok({
    sshBinary,
    configFile: configFile.value,
    knownHostsFile: knownHosts.value,
    ...(identityFile === undefined ? {} : { identityFile }),
    host: target.value.host,
    port: target.value.port,
    ...(user === undefined ? {} : { user }),
    destination,
    baseArgs,
    args: [...baseArgs, destination],
    configText,
  })
}

export function buildOpenSshArgs(input: SshConnectionConfigInput): Result<readonly string[]> {
  const config = buildSshConnectionConfig(input)
  if (!config.ok) return config
  return ok(config.value.args)
}

export function validateRemoteArg(arg: unknown): Result<string> {
  // eslint-disable-next-line no-control-regex
  if (typeof arg !== 'string' || arg.length > 64 * 1024 || arg.includes('\0') || /[\u0000-\u001f\u007f]/u.test(arg)) {
    return fail('invalid-input', 'a remote command argument is invalid')
  }
  return ok(arg)
}

export function validateRemoteArgv(argv: unknown): Result<readonly string[]> {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 4096) {
    return fail('invalid-input', 'the remote command argv must be a non-empty bounded array')
  }
  const checked: string[] = []
  let total = 0
  for (const arg of argv) {
    const valid = validateRemoteArg(arg)
    if (!valid.ok) return valid
    total += valid.value.length
    if (total > 1024 * 1024) return fail('invalid-input', 'the remote command argv exceeds its size ceiling')
    checked.push(valid.value)
  }
  return ok(checked)
}

export function buildRemoteCommand(argv: readonly string[], remoteRoot?: string): Result<string> {
  const args = validateRemoteArgv(argv)
  if (!args.ok) return args
  let root: string | undefined
  if (remoteRoot !== undefined) {
    const checked = validateRemoteRoot(remoteRoot)
    if (!checked.ok) return checked
    root = checked.value
  }
  const command = args.value.map(shellQuote).join(' ')
  if (root !== undefined) {
    return ok(`cd ${shellQuote(root)} && exec ${command}`)
  }
  return ok(`exec ${command}`)
}

export { validateOptionText }
