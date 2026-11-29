/** Linux-guest read-only personal SSH management behind the private WSL Bridge RPC surface. */
import { execFile, spawn } from 'node:child_process'
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmdirSync, statfsSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { isIP } from 'node:net'
import { userInfo } from 'node:os'
import { posix } from 'node:path'
import type { RemoteEnvironment } from '../manifest.ts'
import type { RemoteDirectoryListing } from '../personal/remote-paths.ts'
import type { PersonalEnvironment } from '../personal/config.ts'
import { installHelper as installPersonalHelper, testConnection as testPersonalConnection, type ConnectionTest } from '../personal/operations.ts'
import { helperInstallUnexpectedError, type ManagementHelperRecord } from './management-helper-install.ts'
import { HelperInstallError } from '../personal/helper-error.ts'
import { CommandExecutionError, type ExecFile } from '../personal/credentials.ts'
import { parseSshConfigAliases } from '../personal/ssh-files.ts'
import { SftpClient } from '../sftp.ts'
import { resolveSshHostIdentity, SshEnvironmentError, verifySshHostIdentity, type SshIdentityOptions } from '../ssh-environment.ts'
import { browseManagementDirectories } from './management-directory-listing.ts'
import { scanManagementHostKeys } from './management-host-key-scan.ts'
import type { WslGuestPersonalManagement } from './wsl-bridge-server.ts'
import type { WslPersonalBrowse, WslPersonalIdentity, WslPersonalInstallHelper } from './wsl-bridge-wire.ts'

const CONFIG_LIMIT = 1024 * 1024
const KNOWN_HOSTS_LIMIT = 8 * 1024 * 1024
const EXEC_LIMIT = 1024 * 1024

const identityFailure = (): SshEnvironmentError =>
  new SshEnvironmentError('host-identity-unverifiable', 'the SSH host identity could not be verified')
const listingFailure = (): SshEnvironmentError =>
  new SshEnvironmentError('remote-path-listing-failed', 'the SSH directory listing could not be completed')

const fixedIdentity = (code: string): SshEnvironmentError => {
  if (code === 'account-mismatch') return new SshEnvironmentError(code, 'the SSH alias resolves a different account')
  if (code === 'host-key-mismatch') return new SshEnvironmentError(code, 'the SSH alias resolves a different host key')
  return identityFailure()
}

const aliasValid = (alias: string): boolean => /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,127}$/u.test(alias)

/** One fixed noninteractive OpenSSH argv shape shared by -G and the SFTP subsystem. */
export function wslPersonalSshArgs(alias: string, configFile?: string, flags: readonly string[] = []): string[] {
  if (!aliasValid(alias)) throw identityFailure()
  return [
    '-T', ...(configFile === undefined ? [] : ['-F', configFile]), ...flags,
    '-o', 'BatchMode=yes', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'KnownHostsCommand=none', '-o', 'VerifyHostKeyDNS=no',
    '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'UpdateHostKeys=no',
    '-o', 'PermitLocalCommand=no', '-o', 'RemoteCommand=none', '-o', 'ConnectTimeout=10',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ControlPersist=no', alias,
  ]
}

function guestSshEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key === 'SSH_ASKPASS' || key === 'DISPLAY' || key === 'DSH_SSH_SECRET_FILE' || key === 'SSH_ASKPASS_REQUIRE') continue
    env[key] = value
  }
  env.HOME = home
  env.SSH_ASKPASS_REQUIRE = 'never'
  return env
}

const fileStamp = (state: ReturnType<typeof fstatSync>): string =>
  JSON.stringify([state.dev, state.ino, state.size, state.mtimeMs, state.ctimeMs, state.mode, state.uid])

function readBoundedRegularFile(path: string, limit: number): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd)
    if (!before.isFile() || before.size > limit) throw new Error('bounded regular file required')
    const bytes = Buffer.alloc(before.size + 1)
    let offset = 0
    for (;;) {
      if (offset >= bytes.length) throw new Error('bounded regular file changed')
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (count === 0) break
      offset += count
      if (offset > before.size) throw new Error('bounded regular file changed')
    }
    const after = fstatSync(fd)
    if (offset !== before.size || fileStamp(after) !== fileStamp(before)) throw new Error('bounded regular file changed')
    return bytes.toString('utf8', 0, offset)
  } finally {
    closeSync(fd)
  }
}

function regularExecutable(path: string): boolean {
  const state = statSync(path)
  return state.isFile() && (process.platform === 'win32' || (state.mode & 0o111) !== 0)
}

function trustedSsh(ssh: string): string {
  try {
    if (realpathSync(ssh) !== ssh || !regularExecutable(ssh)) throw new Error('untrusted ssh')
    return ssh
  } catch {
    throw identityFailure()
  }
}

function trustedSibling(ssh: string, name: 'ssh-keygen' | 'ssh-keyscan'): string {
  const sibling = posix.join(posix.dirname(trustedSsh(ssh)), name)
  try {
    if (realpathSync(sibling) !== sibling || !regularExecutable(sibling)) throw new Error('untrusted sibling')
    return sibling
  } catch {
    throw identityFailure()
  }
}

function trustedKeygen(ssh: string): string {
  return trustedSibling(ssh, 'ssh-keygen')
}

function trustedKeyscan(ssh: string): string {
  return trustedSibling(ssh, 'ssh-keyscan')
}

interface GuestFiles {
  readonly home: string
  readonly ssh: string
  readonly requireNativeFs?: boolean
}

function runGuestExecutable(executable: string, args: readonly string[], inputText: string | undefined, input: GuestFiles, signal: AbortSignal, timeoutMs = 10_000, classify = false, cLocale = false): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = execFile(executable, [...args], {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: EXEC_LIMIT,
        signal,
        env: cLocale ? { ...guestSshEnv(input.home), LC_ALL: 'C' } : guestSshEnv(input.home),
      }, (error, stdout, stderr) => {
        const emptyKeygenMiss = posix.basename(executable) === 'ssh-keygen' && args[0] === '-F'
          && (error as { code?: unknown } | null)?.code === 1 && stdout === '' && stderr === ''
        if (error !== null && !emptyKeygenMiss) {
          if (classify) {
            reject(new CommandExecutionError(
              typeof error.code === 'number' ? error.code : undefined,
              typeof error.code === 'string' ? error.code : undefined,
              error.killed === true && error.signal === 'SIGTERM' && !signal.aborted,
              String(stderr).slice(0, 4096), undefined,
            ))
          } else reject(identityFailure())
        } else resolve({ stdout: String(stdout), stderr: String(stderr) })
      })
    } catch {
      reject(identityFailure())
      return
    }
    child.stdin?.on('error', () => {})
    child.stdin?.end(inputText)
  })
}

function guestExec(input: GuestFiles, signal: AbortSignal, configFile?: string): SshIdentityOptions['exec'] {
  return async (file, args, inputText) => {
    if (file === 'ssh') {
      if (args.length !== 2 || args[0] !== '-G' || typeof args[1] !== 'string' || !aliasValid(args[1])) throw identityFailure()
      return await runGuestExecutable(trustedSsh(input.ssh), wslPersonalSshArgs(args[1], configFile, ['-G']), inputText, input, signal)
    }
    if (file === 'ssh-keygen') {
      const lookup = args.length === 4 && args[0] === '-F' && typeof args[1] === 'string' && args[2] === '-f' && typeof args[3] === 'string'
      const fingerprint = args.length === 2 && args[0] === '-lf' && args[1] === '-'
      if (!lookup && !fingerprint) throw identityFailure()
      return await runGuestExecutable(trustedKeygen(input.ssh), args, inputText, input, signal)
    }
    throw identityFailure()
  }
}

function readIdentityFile(file: string, managedKnownHostsFile: string | undefined): string {
  if (managedKnownHostsFile !== undefined && file !== managedKnownHostsFile) throw identityFailure()
  try {
    return readBoundedRegularFile(file, KNOWN_HOSTS_LIMIT)
  } catch {
    throw identityFailure()
  }
}

function guestIdentityOptions(input: GuestFiles, signal: AbortSignal, configFile?: string, knownHostsFile?: string): SshIdentityOptions {
  return {
    personalCustody: true,
    exec: guestExec(input, signal, configFile),
    ...(knownHostsFile === undefined ? {} : { managedKnownHostsFile: knownHostsFile }),
    readFile: file => readIdentityFile(file, knownHostsFile),
  }
}

const lookupToken = (host: string, port: number): string => port === 22 ? host : `[${host}]:${port}`
const unsafeConfigPath = (path: string): boolean => /[%$"\\\p{Cc}]/u.test(path)

function managedStagePreconditions(environment: RemoteEnvironment, managed: NonNullable<WslPersonalBrowse['managed']>): {
  readonly alias: string
  readonly host: string
  readonly port: number
  readonly account: string
} {
  const alias = environment.connection.host
  if (alias !== `dsh-${environment.environmentId}` || environment.personalIdentity === undefined || !aliasValid(alias)) throw identityFailure()
  const host = environment.personalIdentity.hostname
  const port = environment.personalIdentity.port
  const account = environment.account
  if ((isIP(host) === 0 && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$/u.test(host)) || !/^[A-Za-z0-9_.@][A-Za-z0-9_.@-]{0,63}$/u.test(account)) throw identityFailure()
  const first = managed.knownHost.split(/\s+/u, 1)[0]
  if (first?.toLowerCase() !== lookupToken(host, port).toLowerCase()) throw identityFailure()
  return { alias, host, port, account }
}

/**
 * Stage exactly one managed key/config/known_hosts triple in the trusted Linux
 * home, pass only their paths to the callback, and remove only the names this
 * invocation created. Key bytes are zeroed before cleanup returns.
 */
export async function withManagedBrowseFiles<T>(
  input: GuestFiles,
  environment: RemoteEnvironment,
  managed: NonNullable<WslPersonalBrowse['managed']>,
  callback: (files: { readonly configFile: string; readonly knownHostsFile: string }) => Promise<T>,
  failures: { readonly stagingFailure?: () => Error; readonly cleanupFailure?: () => Error } = {},
): Promise<T> {
  const target = managedStagePreconditions(environment, managed)
  const created: string[] = []
  let stage: string | undefined
  let keyBytes: Buffer | undefined
  let operationError: unknown
  let hasOperationError = false
  let result: T | undefined
  let cleanupFailed = false
  let configFile = ''
  let knownHostsFile = ''
  try {
    try {
      if (realpathSync(input.home) !== input.home) throw new Error('home is not physical')
      const uid = process.getuid?.() ?? userInfo().uid
      const homeState = lstatSync(input.home)
      if (!homeState.isDirectory() || homeState.uid !== uid || (homeState.mode & 0o022) !== 0) throw new Error('unsafe home')
      if (input.requireNativeFs === true && statfsSync(input.home).type !== 0xef53) throw new Error('unsafe home filesystem')
      stage = mkdtempSync(posix.join(input.home, '.dsh-ssh-management-'))
      configFile = posix.join(stage, 'ssh_config')
      knownHostsFile = posix.join(stage, 'known_hosts')
      const keyFile = posix.join(stage, 'id')
      keyBytes = Buffer.from(managed.key, 'base64')
      const state = lstatSync(stage)
      if (!state.isDirectory() || state.isSymbolicLink() || state.uid !== uid || (state.mode & 0o777) !== 0o700) throw new Error('unsafe stage')
      if ([configFile, knownHostsFile, keyFile].some(unsafeConfigPath)) throw new Error('unsafe stage path')
      const create = (path: string, bytes: Buffer): void => {
        const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
        created.push(path)
        try {
          const opened = fstatSync(fd)
          if (!opened.isFile() || opened.nlink !== 1 || opened.uid !== uid || (opened.mode & 0o777) !== 0o600) throw new Error('unsafe staged file')
          for (let offset = 0; offset < bytes.length;) {
            const count = writeSync(fd, bytes, offset, bytes.length - offset)
            if (count === 0) throw new Error('staged file write made no progress')
            offset += count
          }
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
      }
      create(keyFile, keyBytes)
      keyBytes.fill(0)
      create(knownHostsFile, Buffer.from(`${managed.knownHost}\n`, 'utf8'))
      const config = [
        `Host ${target.alias}`,
        `HostName ${target.host}`,
        `Port ${target.port}`,
        `User ${target.account}`,
        `IdentityFile "${keyFile}"`,
        'IdentitiesOnly yes',
        'IdentityAgent none',
        `UserKnownHostsFile "${knownHostsFile}"`,
        'GlobalKnownHostsFile none',
        '',
      ].join('\n')
      create(configFile, Buffer.from(config, 'utf8'))
    } catch (error) {
      operationError = error instanceof SshEnvironmentError ? error : (failures.stagingFailure?.() ?? listingFailure())
      hasOperationError = true
    }
    if (!hasOperationError) {
      try {
        result = await callback({ configFile, knownHostsFile })
      } catch (error) {
        operationError = error
        hasOperationError = true
      }
    }
  } finally {
    keyBytes?.fill(0)
    if (stage !== undefined) {
      for (const path of created.reverse()) {
        try { unlinkSync(path) } catch { cleanupFailed = true }
      }
      try { rmdirSync(stage) } catch { cleanupFailed = true }
    }
  }
  if (hasOperationError) throw operationError
  if (cleanupFailed) throw failures.cleanupFailure?.() ?? listingFailure()
  return result as T
}

const sanitizeIdentityError = (error: unknown): never => {
  if (error instanceof SshEnvironmentError && ['account-mismatch', 'host-key-mismatch', 'host-identity-unverifiable'].includes(error.code)) {
    throw fixedIdentity(error.code)
  }
  throw identityFailure()
}

async function resolveGuestIdentity(input: GuestFiles, alias: string, signal: AbortSignal): Promise<WslPersonalIdentity> {
  try {
    signal.throwIfAborted()
    if (!aliasValid(alias)) throw identityFailure()
    const { identity, fingerprint } = await resolveSshHostIdentity(alias, guestIdentityOptions(input, signal))
    const port = Number(identity.port)
    if (fingerprint === undefined || !Number.isInteger(port) || port < 1 || port > 65535 || identity.hostname === '' || identity.user === '') throw identityFailure()
    signal.throwIfAborted()
    return { endpoint: { hostname: identity.hostname, port, user: identity.user }, fingerprint }
  } catch (error) {
    if (signal.aborted) throw error
    return sanitizeIdentityError(error)
  }
}

async function testGuestEnvironment(input: GuestFiles, environment: RemoteEnvironment, params: Omit<WslPersonalBrowse, 'path'>, signal: AbortSignal): Promise<ConnectionTest> {
  const execute = async (configFile?: string, knownHostsFile?: string): Promise<ConnectionTest> => {
    try {
      await verifySshHostIdentity(environment, guestIdentityOptions(input, signal, configFile, knownHostsFile))
    } catch (error) {
      return sanitizeIdentityError(error)
    }
    signal.throwIfAborted()
    const alias = environment.connection.host
    const fixed = wslPersonalSshArgs(alias, configFile)
    const command = 'uname -s; command -v node || true; node -v 2>/dev/null || true'
    const expected = [...fixed, command]
    const exec: ExecFile = async (file, args, options) => {
      if (file !== 'ssh' || JSON.stringify(args) !== JSON.stringify(expected)) throw new Error('unsupported test argv')
      return await runGuestExecutable(trustedSsh(input.ssh), args, options?.input, input, signal, options?.timeoutMs, true, options?.env?.LC_ALL === 'C')
    }
    return await testPersonalConnection(exec, environment as unknown as PersonalEnvironment, '', () => fixed)
  }
  if (params.managed === undefined) return await execute()
  if (environment.connection.host !== `dsh-${environment.environmentId}`) throw identityFailure()
  try {
    return await withManagedBrowseFiles(input, environment, params.managed, async ({ configFile, knownHostsFile }) =>
      await execute(configFile, knownHostsFile))
  } catch (error) {
    if (error instanceof SshEnvironmentError && error.code === 'remote-path-listing-failed') throw identityFailure()
    throw error
  }
}

async function installGuestEnvironmentHelper(
  input: GuestFiles,
  environment: RemoteEnvironment,
  params: WslPersonalInstallHelper,
  artifact: { readonly release: string; readonly root: string; readonly sha256: string },
  signal: AbortSignal,
): Promise<ManagementHelperRecord> {
  const execute = async (configFile?: string, knownHostsFile?: string): Promise<ManagementHelperRecord> => {
    try {
      await verifySshHostIdentity(environment, guestIdentityOptions(input, signal, configFile, knownHostsFile))
    } catch (error) {
      return sanitizeIdentityError(error)
    }
    signal.throwIfAborted()
    const alias = environment.connection.host
    const fixed = wslPersonalSshArgs(alias, configFile)
    const exec: ExecFile = async (file, args, options) => {
      if (file !== 'ssh' || args.length !== fixed.length + 1 || fixed.some((part, index) => args[index] !== part)) {
        throw helperInstallUnexpectedError()
      }
      return await runGuestExecutable(trustedSsh(input.ssh), args, options?.input, input, signal, options?.timeoutMs, true, true)
    }
    try {
      const result = await installPersonalHelper(exec, environment as unknown as PersonalEnvironment, '', {
        sshVersion: artifact.release,
        hostHelperPath: posix.join(artifact.root, 'lib', 'helper.js'),
        ...(params.nodePath === undefined ? {} : { nodePath: params.nodePath }),
      }, () => fixed)
      signal.throwIfAborted()
      if (result.sha256 !== artifact.sha256) throw helperInstallUnexpectedError()
      return { ...result, protocol: 3 }
    } catch (error) {
      if (error instanceof HelperInstallError) throw new HelperInstallError(error.code, error.message, error.details)
      if (error instanceof SshEnvironmentError && ['account-mismatch', 'host-key-mismatch', 'host-identity-unverifiable'].includes(error.code)) throw error
      throw helperInstallUnexpectedError()
    }
  }
  if (params.managed === undefined) return await execute()
  if (environment.connection.host !== `dsh-${environment.environmentId}`) throw identityFailure()
  try {
    return await withManagedBrowseFiles(input, environment, params.managed, async ({ configFile, knownHostsFile }) =>
      await execute(configFile, knownHostsFile), {
      stagingFailure: identityFailure,
      cleanupFailure: helperInstallUnexpectedError,
    })
  } catch (error) {
    if (error instanceof SshEnvironmentError && error.code === 'remote-path-listing-failed') throw identityFailure()
    throw error
  }
}

async function browseGuestEnvironment(input: GuestFiles, environment: RemoteEnvironment, params: WslPersonalBrowse, signal: AbortSignal): Promise<RemoteDirectoryListing> {
  const execute = async (configFile?: string, knownHostsFile?: string): Promise<RemoteDirectoryListing> => {
    try {
      await verifySshHostIdentity(environment, guestIdentityOptions(input, signal, configFile, knownHostsFile))
    } catch (error) {
      return sanitizeIdentityError(error)
    }
    signal.throwIfAborted()
    let client: SftpClient
    try {
      const stdio: ['pipe', 'pipe', 'pipe'] = ['pipe', 'pipe', 'pipe']
      const child = spawn(trustedSsh(input.ssh), [
        ...wslPersonalSshArgs(environment.connection.host, configFile, ['-s']),
        'sftp',
      ], { env: guestSshEnv(input.home), stdio, signal })
      client = SftpClient.fromChild(child)
    } catch {
      throw listingFailure()
    }
    return await browseManagementDirectories(client, params.path, signal)
  }

  if (params.managed === undefined) return await execute()
  if (environment.connection.host !== `dsh-${environment.environmentId}`) throw identityFailure()
  return await withManagedBrowseFiles(input, environment, params.managed, async ({ configFile, knownHostsFile }) =>
    await execute(configFile, knownHostsFile))
}

/** Create the lazy guest implementation; no keygen or user config is touched at bridge startup. */
export function createWslGuestPersonalManagement(input: GuestFiles, options: { readonly requireNativeFs?: boolean; readonly helperArtifact?: { readonly release: string; readonly root: string; readonly sha256: string } } = {}): WslGuestPersonalManagement {
  const files: GuestFiles = { ...input, requireNativeFs: options.requireNativeFs === true }
  return {
    aliases: async signal => {
      signal.throwIfAborted()
      const path = posix.join(files.home, '.ssh', 'config')
      try {
        const text = readBoundedRegularFile(path, CONFIG_LIMIT)
        signal.throwIfAborted()
        return { aliases: parseSshConfigAliases(text) }
      } catch (error) {
        if (signal.aborted) throw error
        return { aliases: [] }
      }
    },
    scanHostKeys: async (hostname, port, signal) => await scanManagementHostKeys(async (file, args, options) => {
      if (file === 'ssh-keyscan') return await runGuestExecutable(trustedKeyscan(files.ssh), args, options?.input, files, signal, options?.timeoutMs)
      if (file === 'ssh-keygen') return await runGuestExecutable(trustedKeygen(files.ssh), args, options?.input, files, signal, options?.timeoutMs)
      throw new Error('unsupported scan executable')
    }, hostname, port, signal),
    resolveIdentity: async (alias, signal) => await resolveGuestIdentity(files, alias, signal),
    testConnection: async (environment, params, signal) => await testGuestEnvironment(files, environment, params, signal),
    ...(options.helperArtifact === undefined ? {} : {
      installHelper: async (environment: RemoteEnvironment, params: WslPersonalInstallHelper, signal: AbortSignal) =>
        await installGuestEnvironmentHelper(files, environment, params, options.helperArtifact!, signal),
    }),
    listDirectories: async (environment, params, signal) => {
      try {
        return await browseGuestEnvironment(files, environment, params, signal)
      } catch (error) {
        if (error instanceof SshEnvironmentError && ['account-mismatch', 'host-key-mismatch', 'host-identity-unverifiable'].includes(error.code)) {
          throw fixedIdentity(error.code)
        }
        if (error instanceof SshEnvironmentError && error.code === 'remote-path-listing-failed') throw listingFailure()
        throw listingFailure()
      }
    },
  }
}
