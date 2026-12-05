/** Linux-guest personal SSH management behind the private WSL Bridge RPC surface. */
import { isUtf8 } from 'node:buffer'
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
import { editManagementAccessKey } from './management-access-key.ts'
import type { WslPersonalAccessKey, WslPersonalBrowse, WslPersonalIdentity, WslPersonalInstallHelper, WslPersonalLinkPublish } from './wsl-bridge-wire.ts'
import { publishWslPersonalLink, readWslPersonalLinkProof, wslPersonalLinkStatus, type WslLinkTarget } from './wsl-personal-link.ts'
import { requireEffectiveManagedSshConfig } from './managed-link-effective.ts'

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

/** One fixed OpenSSH argv shape shared by -G, SFTP, and scoped access-key editing. */
export function wslPersonalSshArgs(alias: string, configFile?: string, flags: readonly string[] = [], auth: 'key' | 'password' = 'key'): string[] {
  if (!aliasValid(alias)) throw identityFailure()
  const authentication = auth === 'password'
    ? [
      '-o', 'BatchMode=no', '-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=password',
      '-o', 'PasswordAuthentication=yes', '-o', 'KbdInteractiveAuthentication=no', '-o', 'NumberOfPasswordPrompts=1',
      '-o', 'IdentityFile=none', '-o', 'IdentityAgent=none',
    ]
    : ['-o', 'BatchMode=yes', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no']
  return [
    '-T', ...(configFile === undefined ? [] : ['-F', configFile]), ...flags,
    ...authentication,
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

export function trustedSsh(ssh: string): string {
  try {
    if (realpathSync(ssh) !== ssh || !regularExecutable(ssh)) throw new Error('untrusted ssh')
    return ssh
  } catch {
    throw identityFailure()
  }
}

export function trustedSibling(ssh: string, name: 'ssh-keygen' | 'ssh-keyscan'): string {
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

function runGuestExecutable(executable: string, args: readonly string[], inputText: string | undefined, input: GuestFiles, signal: AbortSignal, timeoutMs = 10_000, classify = false, cLocale = false, privateEnv?: NodeJS.ProcessEnv, maxBuffer = EXEC_LIMIT): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child
    try {
      const baseEnv = privateEnv ?? guestSshEnv(input.home)
      child = execFile(executable, [...args], {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer,
        signal,
        env: cLocale ? { ...baseEnv, LC_ALL: 'C' } : baseEnv,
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

function managedStagePreconditions(environment: RemoteEnvironment, knownHost: string): {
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
  const first = knownHost.split(/\s+/u, 1)[0]
  if (first?.toLowerCase() !== lookupToken(host, port).toLowerCase()) throw identityFailure()
  return { alias, host, port, account }
}

const GUEST_ASKPASS = '#!/bin/sh\n[ "$#" -eq 1 ] || exit 1\nexec 3<"$DSH_SSH_SECRET_FILE" || exit 1\n/usr/bin/unlink -- "$DSH_SSH_SECRET_FILE" || exit 1\n/bin/cat <&3 || exit 1\nprintf "\\n"\n'

interface StagedFile {
  readonly path: string
  readonly dev: number
  readonly ino: number
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly mode: number
  readonly uid: number
  readonly nlink: number
}

interface GuestManagementStage {
  readonly configFile: string
  readonly knownHostsFile: string
  assertStaged(): void
  readonly askpass?: {
    readonly exe: string
    readonly secret: string
    assertConsumed(): void
  }
}

function fileIdentity(state: { isFile(): boolean; dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number; mode: number; uid: number; nlink: number }): Omit<StagedFile, 'path'> {
  return {
    dev: state.dev, ino: state.ino, size: state.size, mtimeMs: state.mtimeMs, ctimeMs: state.ctimeMs,
    mode: state.mode, uid: state.uid, nlink: state.nlink,
  }
}

function sameFileIdentity(file: StagedFile, state: Parameters<typeof fileIdentity>[0]): boolean {
  const current = fileIdentity(state)
  return file.dev === current.dev && file.ino === current.ino && file.size === current.size && file.mtimeMs === current.mtimeMs
    && file.ctimeMs === current.ctimeMs && file.mode === current.mode && file.uid === current.uid && file.nlink === current.nlink
}

function assertStagedFile(file: StagedFile): void {
  let state: Parameters<typeof fileIdentity>[0]
  try { state = lstatSync(file.path) as Parameters<typeof fileIdentity>[0] } catch { throw new Error('staged file missing') }
  if (!state.isFile() || !sameFileIdentity(file, state)) throw new Error('staged file changed')
}

function missingEnoent(path: string): boolean {
  try {
    lstatSync(path)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw new Error('staged file unavailable')
  }
}

function readSecretBuffer(auth: WslPersonalAccessKey['auth']): Buffer {
  const bytes = Buffer.from(auth.kind === 'key' ? auth.key : auth.secret, 'base64')
  if (auth.kind === 'password' && (bytes.length === 0 || bytes.length > 4096 || !isUtf8(bytes) || bytes.includes(0) || bytes.includes(10) || bytes.includes(13))) {
    bytes.fill(0)
    throw new Error('unsupported access-key authentication')
  }
  return bytes
}

async function withGuestManagementFiles<T>(
  input: GuestFiles,
  environment: RemoteEnvironment,
  knownHost: string,
  auth: WslPersonalAccessKey['auth'],
  callback: (files: GuestManagementStage) => Promise<T>,
  failures: { readonly stagingFailure?: () => Error; readonly cleanupFailure?: () => Error } = {},
): Promise<T> {
  const target = managedStagePreconditions(environment, knownHost)
  const created: StagedFile[] = []
  let stage: string | undefined
  let stageIdentity: { readonly dev: number; readonly ino: number; readonly uid: number; readonly mode: number } | undefined
  let keyBytes: Buffer | undefined
  let secretBytes: Buffer | undefined
  let operationError: unknown
  let hasOperationError = false
  let result: T | undefined
  let cleanupFailed = false
  let secretConsumed = false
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
      const askpassFile = posix.join(stage, 'askpass')
      const secretFile = posix.join(stage, 'askpass.secret')
      const initialStageState = lstatSync(stage)
      if (!initialStageState.isDirectory() || initialStageState.isSymbolicLink() || initialStageState.uid !== uid || (initialStageState.mode & 0o777) !== 0o700) throw new Error('unsafe stage')
      stageIdentity = { dev: initialStageState.dev, ino: initialStageState.ino, uid: initialStageState.uid, mode: initialStageState.mode & 0o777 }
      if ([configFile, knownHostsFile, keyFile, askpassFile, secretFile].some(unsafeConfigPath)) throw new Error('unsafe stage path')
      const assertStageDirectory = (): void => {
        if (stage === undefined || stageIdentity === undefined) throw new Error('unsafe stage')
        const current = lstatSync(stage)
        if (!current.isDirectory() || current.isSymbolicLink() || current.uid !== uid || (current.mode & 0o777) !== 0o700
          || current.dev !== stageIdentity.dev || current.ino !== stageIdentity.ino) throw new Error('unsafe stage')
      }
      const nofollow = constants.O_NOFOLLOW ?? 0
      const create = (path: string, bytes: Buffer, mode: 0o600 | 0o700): StagedFile => {
        assertStageDirectory()
        const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | nofollow, mode)
        try {
          const opened = fstatSync(fd)
          if (!opened.isFile() || opened.nlink !== 1 || opened.uid !== uid || (opened.mode & 0o777) !== mode) throw new Error('unsafe staged file')
          const initial = { dev: opened.dev, ino: opened.ino, uid: opened.uid, mode: opened.mode & 0o777, nlink: opened.nlink }
          try {
            for (let offset = 0; offset < bytes.length;) {
              const count = writeSync(fd, bytes, offset, bytes.length - offset)
              if (count === 0) throw new Error('staged file write made no progress')
              offset += count
            }
            fsyncSync(fd)
          } catch (error) {
            try {
              assertStageDirectory()
              const current = lstatSync(path)
              if (current.isFile() && current.dev === initial.dev && current.ino === initial.ino && current.uid === initial.uid
                && (current.mode & 0o777) === initial.mode && current.nlink === initial.nlink) unlinkSync(path)
            } catch {}
            throw error
          }
          const finished = fstatSync(fd)
          if (!finished.isFile() || finished.nlink !== 1 || finished.uid !== uid || (finished.mode & 0o777) !== mode) throw new Error('unsafe staged file')
          const record = { path, ...fileIdentity(finished) }
          created.push(record)
          return record
        } finally {
          closeSync(fd)
        }
      }
      let identity = 'none'
      if (auth.kind === 'key') {
        keyBytes = readSecretBuffer(auth)
        create(keyFile, keyBytes, 0o600)
        identity = `"${keyFile}"`
        keyBytes.fill(0)
      } else {
        secretBytes = readSecretBuffer(auth)
        create(secretFile, secretBytes, 0o600)
        secretBytes.fill(0)
        create(askpassFile, Buffer.from(GUEST_ASKPASS, 'utf8'), 0o700)
      }
      create(knownHostsFile, Buffer.from(`${knownHost}\n`, 'utf8'), 0o600)
      const config = [
        `Host ${target.alias}`,
        `HostName ${target.host}`,
        `Port ${target.port}`,
        `User ${target.account}`,
        `IdentityFile ${identity}`,
        'IdentitiesOnly yes',
        'IdentityAgent none',
        `UserKnownHostsFile "${knownHostsFile}"`,
        'GlobalKnownHostsFile none',
        '',
      ].join('\n')
      create(configFile, Buffer.from(config, 'utf8'), 0o600)
      const assertStaged = (): void => {
        assertStageDirectory()
        for (const file of created) {
          if (auth.kind === 'password' && file.path === secretFile && secretConsumed) continue
          assertStagedFile(file)
        }
      }
      assertStaged()
      const staged: GuestManagementStage = {
        configFile,
        knownHostsFile,
        assertStaged,
        ...(auth.kind === 'password' ? {
          askpass: {
            exe: askpassFile,
            secret: secretFile,
            assertConsumed: () => {
              assertStageDirectory()
              if (!missingEnoent(secretFile)) throw new Error('one-shot secret was not consumed')
              secretConsumed = true
              for (const file of created) if (file.path !== secretFile) assertStagedFile(file)
            },
          },
        } : {}),
      }
      try {
        result = await callback(staged)
      } catch (error) {
        operationError = error
        hasOperationError = true
      }
    } catch (error) {
      if (!hasOperationError) {
        operationError = error instanceof SshEnvironmentError ? error : (failures.stagingFailure?.() ?? listingFailure())
        hasOperationError = true
      }
    }
  } finally {
    keyBytes?.fill(0)
    secretBytes?.fill(0)
    if (stage !== undefined) {
      const assertCleanupStage = (): void => {
        if (stageIdentity === undefined) throw new Error('unsafe stage')
        const current = lstatSync(stage!)
        if (!current.isDirectory() || current.isSymbolicLink() || current.uid !== stageIdentity.uid || (current.mode & 0o777) !== stageIdentity.mode
          || current.dev !== stageIdentity.dev || current.ino !== stageIdentity.ino) throw new Error('unsafe stage')
      }
      for (const file of created.reverse()) {
        try {
          assertCleanupStage()
          const missing = missingEnoent(file.path)
          if (!missing) {
            assertStagedFile(file)
            unlinkSync(file.path)
          } else if (!(auth.kind === 'password' && file.path === posix.join(stage, 'askpass.secret'))) cleanupFailed = true
        } catch { cleanupFailed = true }
      }
      try {
        assertCleanupStage()
        rmdirSync(stage)
      } catch { cleanupFailed = true }
    }
  }
  if (hasOperationError) throw operationError
  if (cleanupFailed) throw failures.cleanupFailure?.() ?? listingFailure()
  return result as T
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
  return await withGuestManagementFiles(input, environment, managed.knownHost, { kind: 'key', key: managed.key }, files =>
    callback({ configFile: files.configFile, knownHostsFile: files.knownHostsFile }), failures)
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

async function editGuestAccessKey(input: GuestFiles, environment: RemoteEnvironment, params: WslPersonalAccessKey, signal: AbortSignal): Promise<void> {
  const fixedFailure = (): SshEnvironmentError => new SshEnvironmentError('access-key-reconcile-required', 'the WSL access-key edit outcome is uncertain')
  await withGuestManagementFiles(input, environment, params.knownHost, params.auth, async files => {
    try {
      files.assertStaged()
      await verifySshHostIdentity(environment, guestIdentityOptions(input, signal, files.configFile, files.knownHostsFile))
    } catch (error) {
      return sanitizeIdentityError(error)
    }
    signal.throwIfAborted()
    const authMode = params.auth.kind === 'password' ? 'password' as const : 'key' as const
    const fixed = wslPersonalSshArgs(environment.connection.host, files.configFile, [], authMode)
    const env = { ...guestSshEnv(input.home) }
    delete env.SSH_AUTH_SOCK
    delete env.SSH_AGENT_PID
    if (params.auth.kind === 'password') {
      if (files.askpass === undefined) throw fixedFailure()
      env.SSH_ASKPASS_REQUIRE = 'force'
      env.DISPLAY = 'dsh'
      env.SSH_ASKPASS = files.askpass.exe
      env.DSH_SSH_SECRET_FILE = files.askpass.secret
    }
    const exec: ExecFile = async (file, args, options) => {
      if (file !== 'ssh' || args.length !== fixed.length + 1 || fixed.some((part, index) => args[index] !== part)) throw fixedFailure()
      files.assertStaged()
      signal.throwIfAborted()
      return await runGuestExecutable(trustedSsh(input.ssh), args, options?.input, input, signal, options?.timeoutMs, true, true, env, 4096)
    }
    await editManagementAccessKey(exec, fixed, params.accessKey, params.action)
    signal.throwIfAborted()
    if (params.auth.kind === 'password') files.askpass!.assertConsumed()
    files.assertStaged()
  }, { stagingFailure: fixedFailure, cleanupFailure: fixedFailure })
}

async function publishGuestLink(input: GuestFiles, environments: readonly RemoteEnvironment[], params: WslPersonalLinkPublish, signal: AbortSignal) {
  const targets: WslLinkTarget[] = []
  try {
    for (const [index, target] of params.targets.entries()) {
      targets.push({ environment: environments[index]!, key: Buffer.from(target.key, 'base64'), knownHost: target.knownHost })
    }
    return await publishWslPersonalLink(input, params.store, targets, () => signal.throwIfAborted(), async (verified, configFile, knownHostsById) => {
      for (const environment of verified) {
        signal.throwIfAborted()
        await verifySshHostIdentity(environment, guestIdentityOptions(input, signal, configFile, knownHostsById.get(environment.environmentId)!))
      }
    }, params.digest)
  } finally {
    for (const target of targets) target.key.fill(0)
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
    editAccessKey: async (environment, params, signal) => await editGuestAccessKey(files, environment, params, signal),
    publishLink: async (environments, params, signal) => await publishGuestLink(files, environments, params, signal),
    linkStatus: async (environments, params, signal) => {
      signal.throwIfAborted()
      if (params.toolEnvironmentId === undefined) return { linked: wslPersonalLinkStatus(files, params.store, params.digest, environments) }
      const before = readWslPersonalLinkProof(files, params.store, params.digest, environments)
      const environment = environments.find(entry => entry.environmentId === params.toolEnvironmentId)
      if (before === undefined || environment === undefined) return { linked: false }
      const keyPath = posix.join(before.generationPath, `id-${environment.environmentId}`)
      const knownHostsPath = posix.join(before.generationPath, `kh-${environment.environmentId}`)
      const base = guestIdentityOptions(files, signal, undefined, knownHostsPath)
      const options: SshIdentityOptions = {
        ...base,
        exec: async (file, args, inputText) => {
          signal.throwIfAborted()
          const result = await base.exec(file, args, inputText)
          if (file === 'ssh' && args[0] === '-G') requireEffectiveManagedSshConfig(result.stdout, keyPath)
          return result
        },
      }
      let identity
      try {
        identity = await verifySshHostIdentity(environment, options)
      } catch (error) {
        if (signal.aborted) throw error
        return { linked: false }
      }
      if (identity.globalKnownHostsFiles.length !== 0 || identity.knownHostsFiles.length !== 1 || identity.knownHostsFiles[0] !== knownHostsPath) return { linked: false }
      signal.throwIfAborted()
      const after = readWslPersonalLinkProof(files, params.store, params.digest, environments)
      return after?.stamp === before.stamp ? { linked: true, stamp: before.stamp } : { linked: false }
    },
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
