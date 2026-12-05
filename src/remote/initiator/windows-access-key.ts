/** B bootstrap transports: one explicit target, pinned known_hosts material,
 * and no implicit user config/agent material. */
import { isUtf8 } from 'node:buffer'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { win32 } from 'node:path'
import { normalizeWindowsFilePath, type WindowsFileState } from '../../compat/windows-file-io.ts'
import type { ExecFile } from '../personal/credentials.ts'
import { CredentialError } from '../personal/credentials.ts'
import type { PersonalEnvironment } from '../personal/config.ts'
import { openWindowsPersonalFiles, sameWindowsPersonalFileState, type WindowsPersonalFiles } from '../personal/windows-config-file.ts'
import { windowsSshConfigPathArgument } from '../personal/windows-ssh-files.ts'
import { withWindowsOneShotAskpass } from './windows-one-shot-askpass.ts'
import { windowsOpenSshExec, verifyWindowsExplicitManagementIdentity } from './windows-openssh-runtime.ts'
import { windowsOpenSshCommands, windowsOpenSshPasswordBootstrapArgs, windowsOpenSshSessionArgs } from './windows-openssh.ts'

export type WindowsBootstrapTarget = {
  readonly environment: PersonalEnvironment
  readonly knownHost: string
  readonly privateKey: Buffer
  readonly credentialRoot: string
}

export type WindowsPasswordBootstrapTarget = {
  readonly environment: PersonalEnvironment
  readonly knownHost: string
  readonly password: Buffer
  readonly credentialRoot: string
}

const inputFailed = (): CredentialError => new CredentialError('credential-generation-failed', 'the SSH bootstrap key or target is invalid')
const cleanupRequired = (): CredentialError => new CredentialError('credential-store-cleanup-required', 'the Windows SSH credential change requires local cleanup')

function validateTarget(environment: PersonalEnvironment): void {
  const { hostname, port, user } = environment.endpoint
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/u.test(environment.environmentId)
    || environment.credential.kind !== 'managed' || !/^[0-9a-f]{12}$/u.test(environment.credential.credentialId)
    || !/^[A-Za-z0-9_.@][A-Za-z0-9_.@-]{0,63}$/u.test(user)
    || hostname.includes('%') || (isIP(hostname) === 0 && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/u.test(hostname))
    || !Number.isInteger(port) || port < 1 || port > 65535
    || !/^SHA256:[A-Za-z0-9+/]{43}$/u.test(environment.hostKey)) throw inputFailed()
}

function validateKnownHost(environment: PersonalEnvironment, knownHost: string): void {
  const { hostname, port } = environment.endpoint
  const lookup = port === 22 ? hostname : `[${hostname}]:${port}`
  const parts = knownHost.split(' ')
  if (knownHost.length > 4096 || parts.length !== 3 || parts[0]!.toLowerCase() !== lookup.toLowerCase() || !/^(ssh-ed25519|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com|ssh-rsa)$/u.test(parts[1]!)
    || !/^[A-Za-z0-9+/]+={0,2}$/u.test(parts[2]!)) throw inputFailed()
  const fingerprint = 'SHA256:' + createHash('sha256').update(Buffer.from(parts[2]!, 'base64')).digest('base64').replace(/=+$/u, '')
  if (fingerprint !== environment.hostKey) throw inputFailed()
}

function validatePrivateKey(bytes: Buffer): void {
  const prefix = Buffer.from('-----BEGIN OPENSSH PRIVATE KEY-----\n')
  const suffix = Buffer.from('-----END OPENSSH PRIVATE KEY-----\n')
  if (bytes.length === 0 || bytes.length > 128 * 1024
    || !bytes.subarray(0, prefix.length).equals(prefix)
    || !bytes.subarray(bytes.length - suffix.length).equals(suffix)
    || bytes.includes(0) || bytes.includes(13)) throw inputFailed()
}

function validatePassword(bytes: Buffer): void {
  if (bytes.length < 1 || bytes.length > 4096 || !isUtf8(bytes) || bytes.includes(0) || bytes.includes(10) || bytes.includes(13)) throw inputFailed()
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

async function runWindowsPasswordBootstrapSsh(args: readonly string[], input: string | undefined, env: NodeJS.ProcessEnv, cwd: string): Promise<{ stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const childEnv = { ...env }
    for (const key of Object.keys(childEnv)) {
      const lower = key.toLowerCase()
      if (lower === 'ssh_auth_sock' || lower === 'ssh_agent_pid') delete childEnv[key]
    }
    const child = spawn(windowsOpenSshCommands().ssh, [...args], {
      detached: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd,
      env: childEnv,
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutLength = 0
    let stderrLength = 0
    let settled = false
    const fail = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error('Windows password bootstrap SSH failed'))
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* close decides the fixed outcome */ }
    }, 30_000)
    child.stdout.on('data', chunk => {
      stdoutLength += chunk.length
      if (stdoutLength <= 4096) stdoutChunks.push(chunk)
      else try { child.kill() } catch { /* close decides */ }
    })
    child.stderr.on('data', chunk => {
      stderrLength += chunk.length
      if (stderrLength <= 4096) stderrChunks.push(chunk)
      else try { child.kill() } catch { /* close decides */ }
    })
    child.once('error', fail)
    child.once('close', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0 || stdoutLength > 4096 || stderrLength > 4096) {
        reject(new Error('Windows password bootstrap SSH failed'))
        return
      }
      resolve({ stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: Buffer.concat(stderrChunks).toString('utf8') })
    })
    child.stdin.on('error', () => { /* the process close result is authoritative */ })
    child.stdin.end(input)
  })
}

type BootstrapMaterial =
  | { readonly kind: 'key'; readonly privateKey: Buffer }
  | { readonly kind: 'password'; readonly password: Buffer }

async function withWindowsBootstrap<T>(
  target: { readonly environment: PersonalEnvironment; readonly knownHost: string; readonly credentialRoot: string },
  material: BootstrapMaterial,
  assertCurrent: () => void,
  use: (exec: ExecFile, argv: readonly string[]) => Promise<T>,
  onRemoteStart?: () => void,
): Promise<T> {
  validateTarget(target.environment)
  validateKnownHost(target.environment, target.knownHost)
  if (material.kind === 'key') validatePrivateKey(material.privateKey)
  else validatePassword(material.password)
  const root = normalizeWindowsFilePath(target.credentialRoot)
  const id = randomUUID()
  const secrets = win32.join(root, 'secrets')
  const configPath = win32.join(secrets, `.dsh-bootstrap-${id}.config`)
  const keyPath = win32.join(secrets, `.dsh-bootstrap-${id}.key`)
  const knownHostsPath = win32.join(secrets, `.dsh-bootstrap-${id}.known_hosts`)
  const alias = `dsh-${target.environment.environmentId}`
  const identity = material.kind === 'key'
    ? [`  IdentityFile ${windowsSshConfigPathArgument(keyPath)}`, '  IdentityAgent none']
    : ['  IdentityFile none', '  IdentityAgent none']
  const config = Buffer.from([
    `Host ${alias}`,
    `  HostName ${target.environment.endpoint.hostname}`,
    `  Port ${target.environment.endpoint.port}`,
    `  User ${target.environment.endpoint.user}`,
    ...identity,
    '  IdentitiesOnly yes',
    `  UserKnownHostsFile ${windowsSshConfigPathArgument(knownHostsPath)}`,
    '  GlobalKnownHostsFile none',
    '  StrictHostKeyChecking yes',
    ...(material.kind === 'key' ? ['  BatchMode yes', '  PasswordAuthentication no'] : ['  BatchMode no', '  PubkeyAuthentication no', '  PreferredAuthentications password', '  PasswordAuthentication yes', '  NumberOfPasswordPrompts 1']),
    '  KbdInteractiveAuthentication no',
    '  ForwardAgent no',
    '  UpdateHostKeys no',
    '',
  ].join(String.fromCharCode(10)), 'utf8')
  const knownHosts = Buffer.from(`${target.knownHost}${String.fromCharCode(10)}`, 'utf8')
  const privateKey = material.kind === 'key' ? Buffer.from(material.privateKey) : undefined
  const files = openWindowsPersonalFiles(configPath)
  const paths = material.kind === 'key' ? [configPath, keyPath, knownHostsPath] as const : [configPath, knownHostsPath] as const
  const states: WindowsFileState[] = []
  let failure: unknown
  let completed = false
  let value: T | undefined
  try {
    const writes: readonly (readonly [string, Buffer])[] = material.kind === 'key'
      ? [[configPath, config], [keyPath, privateKey!], [knownHostsPath, knownHosts]]
      : [[configPath, config], [knownHostsPath, knownHosts]]
    for (const [path, bytes] of writes) {
      files.writeBytes(path, bytes, false, null)
      const state = files.fileState(path)
      if (state === undefined) throw inputFailed()
      states.push(state)
    }
    const expectedBytes = material.kind === 'key' ? [config, privateKey!, knownHosts] as const : [config, knownHosts] as const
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
    if (material.kind === 'key') {
      await windowsOpenSshExec('ssh-keygen', ['-y', '-f', keyPath], { timeoutMs: 10_000 })
      assertStaged()
    }
    const hostname = target.environment.endpoint.hostname
    const verificationEnvironment = isIP(hostname) === 0 && hostname !== hostname.toLowerCase()
      ? { ...target.environment, endpoint: { ...target.environment.endpoint, hostname: hostname.toLowerCase() } }
      : target.environment
    await verifyWindowsExplicitManagementIdentity(verificationEnvironment, { kind: 'windows-openssh' }, { configFile: configPath, knownHostsFile: knownHostsPath })
    assertStaged()
    const baseArgv = material.kind === 'key'
      ? windowsOpenSshSessionArgs(alias, configPath)
      : windowsOpenSshPasswordBootstrapArgs(alias, configPath)
    const bootstrapExec: ExecFile = async (file, args, options) => {
      if (file !== 'ssh' || args.length !== baseArgv.length + 1 || !baseArgv.every((part, index) => args[index] === part)) throw inputFailed()
      assertCurrent()
      assertStaged()
      if (material.kind === 'key') {
        onRemoteStart?.()
        return await windowsOpenSshExec(file, args, options)
      }
      return await withWindowsOneShotAskpass(root, material.password, () => {
        assertCurrent()
        assertStaged()
      }, async stage => {
        onRemoteStart?.()
        const result = await runWindowsPasswordBootstrapSsh(args, options?.input, stage.env, files.parent)
        stage.assertConsumed()
        return result
      })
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
  privateKey?.fill(0)
  knownHosts.fill(0)
  try { files.close() } catch { cleanupFailed = true }
  if (cleanupFailed) throw cleanupRequired()
  if (!completed) throw failure
  return value as T
}

/** Scope one pinned B private-key bootstrap transport while its protected staged files are alive. */
export async function withWindowsKeyBootstrap<T>(
  target: WindowsBootstrapTarget,
  assertCurrent: () => void,
  use: (exec: ExecFile, argv: readonly string[]) => Promise<T>,
  onRemoteStart?: () => void,
): Promise<T> {
  return await withWindowsBootstrap(target, { kind: 'key', privateKey: target.privateKey }, assertCurrent, use, onRemoteStart)
}

/** Scope one pinned B password bootstrap transport with one-shot Askpass while its staged files are alive. */
export async function withWindowsPasswordBootstrap<T>(
  target: WindowsPasswordBootstrapTarget,
  assertCurrent: () => void,
  use: (exec: ExecFile, argv: readonly string[]) => Promise<T>,
  onRemoteStart?: () => void,
): Promise<T> {
  return await withWindowsBootstrap(target, { kind: 'password', password: target.password }, assertCurrent, use, onRemoteStart)
}
