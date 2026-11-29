/** B private-key bootstrap transport: one explicit target, one protected key,
 * one pinned known_hosts line, and no implicit user config/agent material. */
import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { win32 } from 'node:path'
import { normalizeWindowsFilePath, type WindowsFileState } from '../../compat/windows-file-io.ts'
import type { ExecFile } from '../personal/credentials.ts'
import { CredentialError } from '../personal/credentials.ts'
import type { PersonalEnvironment } from '../personal/config.ts'
import { openWindowsPersonalFiles, sameWindowsPersonalFileState, type WindowsPersonalFiles } from '../personal/windows-config-file.ts'
import { windowsSshConfigPathArgument } from '../personal/windows-ssh-files.ts'
import { windowsOpenSshExec, verifyWindowsExplicitManagementIdentity } from './windows-openssh-runtime.ts'
import { windowsOpenSshSessionArgs } from './windows-openssh.ts'

export type WindowsBootstrapTarget = {
  readonly environment: PersonalEnvironment
  readonly knownHost: string
  readonly privateKey: Buffer
  readonly credentialRoot: string
}

const inputFailed = (): CredentialError => new CredentialError('credential-generation-failed', 'the SSH bootstrap key or target is invalid')
const cleanupRequired = (): CredentialError => new CredentialError('credential-store-cleanup-required', 'the Windows SSH credential change requires local cleanup')

function validateTarget(target: WindowsBootstrapTarget): void {
  const { environment } = target
  const { hostname, port, user } = environment.endpoint
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/u.test(environment.environmentId)
    || environment.credential.kind !== 'managed' || !/^[0-9a-f]{12}$/u.test(environment.credential.credentialId)
    || !/^[A-Za-z0-9_.@][A-Za-z0-9_.@-]{0,63}$/u.test(user)
    || hostname.includes('%') || (isIP(hostname) === 0 && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/u.test(hostname))
    || !Number.isInteger(port) || port < 1 || port > 65535
    || !/^SHA256:[A-Za-z0-9+/]{43}$/u.test(environment.hostKey)) throw inputFailed()
}

function validateKnownHost(target: WindowsBootstrapTarget): void {
  const { hostname, port } = target.environment.endpoint
  const lookup = port === 22 ? hostname : `[${hostname}]:${port}`
  const parts = target.knownHost.split(' ')
  if (target.knownHost.length > 4096 || parts.length !== 3 || parts[0]!.toLowerCase() !== lookup.toLowerCase() || !/^(ssh-ed25519|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com|ssh-rsa)$/u.test(parts[1]!)
    || !/^[A-Za-z0-9+/]+={0,2}$/u.test(parts[2]!)) throw inputFailed()
  const fingerprint = 'SHA256:' + createHash('sha256').update(Buffer.from(parts[2]!, 'base64')).digest('base64').replace(/=+$/u, '')
  if (fingerprint !== target.environment.hostKey) throw inputFailed()
}

function validatePrivateKey(bytes: Buffer): void {
  const prefix = Buffer.from('-----BEGIN OPENSSH PRIVATE KEY-----\n')
  const suffix = Buffer.from('-----END OPENSSH PRIVATE KEY-----\n')
  if (bytes.length === 0 || bytes.length > 128 * 1024
    || !bytes.subarray(0, prefix.length).equals(prefix)
    || !bytes.subarray(bytes.length - suffix.length).equals(suffix)
    || bytes.includes(0) || bytes.includes(13)) throw inputFailed()
}

function same(states: readonly WindowsFileState[], files: WindowsPersonalFiles, paths: readonly string[]): boolean {
  return states.every((state, index) => {
    const current = files.fileState(paths[index]!)
    return current !== undefined && sameWindowsPersonalFileState(state, current)
  })
}

function cleanupOne(files: WindowsPersonalFiles, path: string, state: WindowsFileState | undefined): boolean {
  try {
    const current = files.fileState(path)
    if (current === undefined) return true
    if (state === undefined || !sameWindowsPersonalFileState(state, current)) return false
    files.remove(path, state)
    return files.fileState(path) === undefined
  } catch {
    return false
  }
}

/** Scope one pinned B bootstrap transport while its protected staged files are alive. */
export async function withWindowsKeyBootstrap<T>(
  target: WindowsBootstrapTarget,
  assertCurrent: () => void,
  use: (exec: ExecFile, argv: readonly string[]) => Promise<T>,
  onRemoteStart?: () => void,
): Promise<T> {
  validateTarget(target)
  validateKnownHost(target)
  validatePrivateKey(target.privateKey)
  const root = normalizeWindowsFilePath(target.credentialRoot)
  const id = randomUUID()
  const secrets = win32.join(root, 'secrets')
  const configPath = win32.join(secrets, `.dsh-bootstrap-${id}.config`)
  const keyPath = win32.join(secrets, `.dsh-bootstrap-${id}.key`)
  const knownHostsPath = win32.join(secrets, `.dsh-bootstrap-${id}.known_hosts`)
  const alias = `dsh-${target.environment.environmentId}`
  const config = Buffer.from([
    `Host ${alias}`,
    `  HostName ${target.environment.endpoint.hostname}`,
    `  Port ${target.environment.endpoint.port}`,
    `  User ${target.environment.endpoint.user}`,
    `  IdentityFile ${windowsSshConfigPathArgument(keyPath)}`,
    '  IdentitiesOnly yes',
    '  IdentityAgent none',
    `  UserKnownHostsFile ${windowsSshConfigPathArgument(knownHostsPath)}`,
    '  GlobalKnownHostsFile none',
    '  StrictHostKeyChecking yes',
    '  BatchMode yes',
    '  PasswordAuthentication no',
    '  KbdInteractiveAuthentication no',
    '  ForwardAgent no',
    '  UpdateHostKeys no',
    '',
  ].join('\n'), 'utf8')
  const knownHosts = Buffer.from(`${target.knownHost}\n`, 'utf8')
  const files = openWindowsPersonalFiles(configPath)
  const privateKey = Buffer.from(target.privateKey)
  const paths = [configPath, keyPath, knownHostsPath] as const
  const states: WindowsFileState[] = []
  let failure: unknown
  let completed = false
  let value: T | undefined
  try {
    for (const [path, bytes] of [[configPath, config], [keyPath, privateKey], [knownHostsPath, knownHosts]] as const) {
      files.writeBytes(path, bytes, false, null)
      const state = files.fileState(path)
      if (state === undefined) throw inputFailed()
      states.push(state)
    }
    const expectedBytes = [config, privateKey, knownHosts] as const
    const assertStaged = (): void => {
      if (!same(states, files, paths)) throw inputFailed()
      for (const [index, path] of paths.entries()) {
        const bytes = files.readOptionalBytes(path, expectedBytes[index]!.length + 1)
        if (bytes === undefined) throw inputFailed()
        try {
          if (!bytes.equals(expectedBytes[index]!)) throw inputFailed()
        } finally {
          bytes.fill(0)
        }
      }
      if (!same(states, files, paths)) throw inputFailed()
    }
    assertCurrent()
    assertStaged()
    await windowsOpenSshExec('ssh-keygen', ['-y', '-f', keyPath], { timeoutMs: 10_000 })
    assertStaged()
    const hostname = target.environment.endpoint.hostname
    const verificationEnvironment = isIP(hostname) === 0 && hostname !== hostname.toLowerCase()
      ? { ...target.environment, endpoint: { ...target.environment.endpoint, hostname: hostname.toLowerCase() } }
      : target.environment
    await verifyWindowsExplicitManagementIdentity(verificationEnvironment, { kind: 'windows-openssh' }, { configFile: configPath, knownHostsFile: knownHostsPath })
    assertStaged()

    const baseArgv = windowsOpenSshSessionArgs(alias, configPath)
    const bootstrapExec: ExecFile = async (file, args, options) => {
      if (file !== 'ssh' || args.length !== baseArgv.length + 1 || !baseArgv.every((part, index) => args[index] === part)) throw inputFailed()
      assertCurrent()
      assertStaged()
      onRemoteStart?.()
      return await windowsOpenSshExec(file, args, options)
    }
    value = await use(bootstrapExec, baseArgv)
    completed = true
  } catch (error) {
    failure = error
  }

  let cleanupFailed = false
  for (const [index, path] of paths.entries()) {
    if (!cleanupOne(files, path, states[index])) cleanupFailed = true
  }
  config.fill(0)
  privateKey.fill(0)
  knownHosts.fill(0)
  try { files.close() } catch { cleanupFailed = true }
  if (cleanupFailed) throw cleanupRequired()
  if (!completed) throw failure
  return value as T
}
