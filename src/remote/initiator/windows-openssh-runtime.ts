/** Windows OpenSSH personal runtime: one binary family, one noninteractive environment, exact Host artifacts. */
import { execFile } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { requireHostSshArtifact, loadHostSshProtocol } from '../../compat/ssh-packages.ts'
import { classifyInstallation, classifySshCapability, sshPackageVersion, sshPrivateCopy, type SshCapability } from '../../compat/dsh-version.ts'
import { resolveSshHostIdentity, SshEnvironmentError, SshEnvironmentManager, verifySshHostIdentity, type SshEnvironmentManagerOptions, type SshIdentityOptions } from '../ssh-environment.ts'
import { managedAlias, toDeploymentManifest, type PersonalConfig, type PersonalEnvironment } from '../personal/config.ts'
import { installHelper, RemoteOperationError, testConnection, type ConnectionTest, type HelperInstallResult, type SshOperationArgsBuilder } from '../personal/operations.ts'
import { CommandExecutionError, type ExecFile } from '../personal/credentials.ts'
import { HelperInstallError } from '../personal/helper-error.ts'
import { openWindowsOpenSshControl } from './windows-openssh-control.ts'
import { openWindowsPersonalFiles } from '../personal/windows-config-file.ts'
import { proveWindowsManagedSshFiles } from '../personal/windows-ssh-files.ts'
import { proveWindowsManagedUserInclude } from '../personal/windows-config-link.ts'
import { WindowsCredentialStore } from '../personal/windows-credentials.ts'
import { requireEffectiveManagedSshConfig } from './managed-link-effective.ts'
import type { RemoteDirectoryListing } from '../personal/remote-paths.ts'
import { SftpClient } from '../sftp.ts'
import { spawnWindowsOpenSsh, windowsOpenSshCommands, windowsOpenSshEnv, windowsOpenSshFixtureOptions, windowsOpenSshSessionArgs } from './windows-openssh.ts'
import type { WindowsInitiatorIdentity } from './identity.ts'
import type { RemoteEnvironment } from '../manifest.ts'
import { browseManagementDirectories } from './management-directory-listing.ts'
import { scanManagementHostKeys } from './management-host-key-scan.ts'
import { helperInstallUnexpectedError, type ManagementHelperRecord } from './management-helper-install.ts'
import type { SshInitiatorBackend, SshInitiatorRuntime } from './contract.ts'

export interface WindowsOpenSshRuntimeOptions extends Pick<SshEnvironmentManagerOptions, 'manifest' | 'logger' | 'gate' | 'resolveGate' | 'managedKnownHostsFile'> {
  readonly initiator: Extract<WindowsInitiatorIdentity, { kind: 'windows-openssh' }>
  readonly testing?: {
    readonly configFile?: string
    readonly start?: typeof spawnWindowsOpenSsh
  }
}

type WindowsExecInput = string | Parameters<ExecFile>[2]
type WindowsExec = (file: string, args: readonly string[], input?: WindowsExecInput) => Promise<{ stdout: string; stderr: string }>

const physicalCommand = (file: string): string => {
  const commands = windowsOpenSshCommands()
  if (file === 'ssh') return commands.ssh
  if (file === 'ssh-keygen') return commands.keygen
  if (file === 'ssh-keyscan') return commands.keyscan
  throw new Error('Unsupported Windows OpenSSH command')
}

/** Strict Windows command execution: nonzero is always failure; no shell, PATH ssh, stderr, or executable path is trusted. */
const executeWindowsOpenSsh = (file: string, args: readonly string[], inputOrOptions?: WindowsExecInput) => new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
  const options = typeof inputOrOptions === 'object' && inputOrOptions !== null ? inputOrOptions : undefined
  const input = typeof inputOrOptions === 'string' ? inputOrOptions : options?.input
  const environment = windowsOpenSshEnv()
  if (options?.env?.LC_ALL === 'C') environment.LC_ALL = 'C'
  const child = execFile(physicalCommand(file), [...args], {
    encoding: 'utf8', env: environment, windowsHide: true,
    timeout: options?.timeoutMs ?? 10_000, maxBuffer: 16 * 1024 * 1024,
  }, (error, stdout, stderr) => {
    if (error !== null) {
      const failure = new CommandExecutionError(
        typeof error.code === 'number' ? error.code : undefined,
        typeof error.code === 'string' ? error.code : undefined,
        error.killed === true && error.signal === 'SIGTERM',
        '',
        error,
        String(stdout),
      )
      Object.defineProperty(failure, 'processStderr', { value: String(stderr).slice(0, 4096) })
      reject(failure)
    } else resolve({ stdout: String(stdout), stderr: String(stderr) })
  })
  child.stdin?.on('error', () => { /* The exit callback reports the command failure. */ })
  try { child.stdin?.end(input) } catch (error) { reject(error) }
})
export const windowsOpenSshExec: WindowsExec = executeWindowsOpenSsh

/** Replace the fixed POSIX argv inside the shared verification helpers with the same Windows source. */
const windowsVerificationExec = (testing: WindowsOpenSshRuntimeOptions['testing'], configFile = testing?.configFile): WindowsExec => ((file, args, inputOrOptions) => {
  if (file === 'ssh') {
    if (args[0] === '-G' && typeof args[1] === 'string') {
      return windowsOpenSshExec(file, [
        ...(testing?.configFile === undefined ? [] : windowsOpenSshFixtureOptions),
        ...windowsOpenSshSessionArgs(args[1], configFile, ['-G']),
      ], inputOrOptions)
    }
    const separator = args.indexOf('--')
    if (separator >= 0 && typeof args[separator + 1] === 'string') {
      return windowsOpenSshExec(file, [
        ...(testing?.configFile === undefined ? [] : windowsOpenSshFixtureOptions),
        ...windowsOpenSshSessionArgs(args[separator + 1]!, configFile),
        ...args.slice(separator + 2),
      ], inputOrOptions)
    }
  }
  if (file === 'ssh') throw new Error('Unsupported Windows OpenSSH argv')
  return windowsOpenSshExec(file, args, inputOrOptions)
})

const homeDirectory = (): string => process.env.USERPROFILE ?? process.env.HOME ?? ''

/** Map OpenSSH `-G` path spellings to local paths without guessing whitespace tokenization. */
function mapWindowsKnownHostsFile(file: string): string {
  const home = homeDirectory()
  let mapped = file.replace(/__PROGRAMDATA__/giu, process.env.ProgramData ?? ('C:' + String.fromCharCode(92) + 'ProgramData'))
  if (home !== '') {
    if (mapped.startsWith('~/') || mapped.startsWith('~' + String.fromCharCode(92))) mapped = home + mapped.slice(1)
    mapped = mapped.replaceAll('%d', home)
  }
  if (!/^[A-Za-z]:/u.test(mapped) || (mapped[2] !== '/' && mapped[2] !== String.fromCharCode(92)) || mapped.includes('%') || mapped.includes('${') || /[\p{Cc}]/u.test(mapped) || mapped.slice(2).includes(':')) {
    throw new SshEnvironmentError('host-identity-unverifiable', 'a Windows known_hosts source is not an expanded drive-absolute path')
  }
  return win32.normalize(mapped)
}

interface WindowsManagedIdentityFiles {
  readonly configFile: string
  readonly knownHostsFile: string
  readonly stamp: string
}

/** Verification options shared by management, scan, and browse; managed reads are pinned to the generated known_hosts file only. */
function windowsIdentityOptions(testing?: WindowsOpenSshRuntimeOptions['testing'], managed?: WindowsManagedIdentityFiles): SshIdentityOptions {
  return {
    personalCustody: true,
    exec: windowsVerificationExec(testing, managed?.configFile),
    ...(managed === undefined ? {} : { managedKnownHostsFile: managed.knownHostsFile.replaceAll('\\', '/') }),
    readFile: file => {
      if (managed !== undefined) {
        if (win32.normalize(file).toLowerCase() !== win32.normalize(managed.knownHostsFile).toLowerCase()) {
          throw new SshEnvironmentError('host-identity-unverifiable', 'the managed known_hosts file could not be verified')
        }
        const files = openWindowsPersonalFiles(file)
        try { return files.read(file) }
        finally { files.close() }
      }
      return readFileSync(file, 'utf8')
    },
    mapKnownHostsFile: mapWindowsKnownHostsFile,
  }
}

/** Direct host-key scan through the fixed System32 OpenSSH keyscan/keygen pair; no user config or arbitrary argv. */
export async function scanWindowsOpenSshHostKeys(hostname: string, port: number, signal: AbortSignal) {
  return await scanManagementHostKeys(windowsOpenSshExec, hostname, port, signal)
}

/** Resolve an ordinary Windows OpenSSH alias for scan/save surfaces without trusting saved state as part of the proof. */
export async function resolveWindowsSshConfigIdentity(alias: string): Promise<{ endpoint: { hostname: string; port: number; user: string }; fingerprint: string }> {
  try {
    const { identity, fingerprint } = await resolveSshHostIdentity(alias, windowsIdentityOptions())
    const port = Number(identity.port)
    if (fingerprint === undefined || !Number.isInteger(port) || port < 1 || port > 65535 || !identity.hostname || !identity.user) throw new Error()
    return { endpoint: { hostname: identity.hostname, port, user: identity.user }, fingerprint }
  } catch {
    throw new SshEnvironmentError('host-identity-unverifiable', 'the Windows SSH alias identity could not be verified')
  }
}

const windowsOperationArgs = (testing: WindowsOpenSshRuntimeOptions['testing']): SshOperationArgsBuilder =>
  (environment, _credentialRoot, extra = []) => [
    ...(testing?.configFile === undefined ? [] : windowsOpenSshFixtureOptions),
    ...windowsOpenSshSessionArgs(managedAlias(environment), testing?.configFile, extra),
  ]

function managementEnvironment(environment: PersonalEnvironment, initiator: WindowsInitiatorIdentity) {
  const { helper: _helper, exec: _exec, ...base } = environment
  const withoutHelper = { ...base, helper: null }
  return toDeploymentManifest({ schemaVersion: 2, revision: 0, environments: [withoutHelper], bindings: [] }, 'Windows SSH personal environment', initiator).manifest.environments[0]!
}

async function verifyPersonalIdentity(environment: PersonalEnvironment, initiator: WindowsInitiatorIdentity, testing?: WindowsOpenSshRuntimeOptions['testing']): Promise<void> {
  await verifySshHostIdentity(managementEnvironment(environment, initiator), windowsIdentityOptions(testing))
}

/**
 * Prove that ordinary user OpenSSH resolution of one managed alias is still
 * exactly the protected key/known_hosts pair. This performs no network dial:
 * only `ssh -G` plus the shared offline keygen identity checks.
 */
export async function proveWindowsOpenSshToolLink(
  config: PersonalConfig,
  record: PersonalEnvironment,
  environment: RemoteEnvironment,
  credentialRoot: string,
  operation: { readonly signal: AbortSignal; assertCurrent(): void },
): Promise<{ readonly stamp: string; assertCurrent(): void }> {
  const read = (): { readonly managed: ReturnType<typeof proveWindowsManagedSshFiles>; readonly stamp: string; readonly keyPath: string } => {
    const credential = record.credential
    if (credential.kind !== 'managed') throw new SshEnvironmentError('ssh-config-not-linked', 'Windows managed SSH tools require the protected configuration link')
    const managed = proveWindowsManagedSshFiles(config, record, credentialRoot)
    const { stamp: userStamp } = proveWindowsManagedUserInclude(credentialRoot)
    const metadata = new WindowsCredentialStore(credentialRoot, undefined, undefined, false).list()
    const original = metadata.find(entry => entry.id === credential.credentialId)
    const keyId = credential.accessKeyId ?? credential.credentialId
    const selected = metadata.find(entry => entry.id === keyId)
    if (original === undefined || selected?.kind !== 'key'
      || (credential.accessKeyId !== undefined && (selected.purpose !== 'access-key' || selected.environmentId !== record.environmentId))) {
      throw new SshEnvironmentError('ssh-config-not-linked', 'Windows managed SSH tools require the protected configuration link')
    }
    return {
      managed,
      keyPath: win32.join(credentialRoot, 'keys', keyId),
      stamp: JSON.stringify([managed.stamp, userStamp, { id: selected.id, purpose: selected.purpose, environmentId: selected.environmentId }]),
    }
  }
  operation.assertCurrent()
  const before = read()
  const base = windowsVerificationExec(undefined)
  const normalizePath = (value: string): string => win32.normalize(value).toLowerCase()
  const options = {
    ...windowsIdentityOptions(undefined, before.managed),
    exec: (async (file: string, args: readonly string[], input?: WindowsExecInput) => {
      operation.signal.throwIfAborted()
      const result = await base(file, args, input)
      if (file === 'ssh' && args[0] === '-G') requireEffectiveManagedSshConfig(result.stdout, before.keyPath, normalizePath)
      return result
    }) as WindowsExec,
  }
  const identity = await verifySshHostIdentity(environment, options)
  const expectedKnownHosts = normalizePath(before.managed.knownHostsFile)
  if (identity.globalKnownHostsFiles.length !== 0 || identity.knownHostsFiles.length !== 1
    || normalizePath(mapWindowsKnownHostsFile(identity.knownHostsFiles[0]!)) !== expectedKnownHosts) {
    throw new SshEnvironmentError('host-identity-unverifiable', 'the managed known_hosts file could not be verified')
  }
  const assertCurrent = (): void => {
    operation.assertCurrent()
    operation.signal.throwIfAborted()
    if (read().stamp !== before.stamp) throw new Error('managed SSH link changed')
  }
  assertCurrent()
  return { stamp: before.stamp, assertCurrent }
}

/** Verify one explicit temporary management config/known_hosts pair through the same shared identity proof. */
export async function verifyWindowsExplicitManagementIdentity(
  environment: PersonalEnvironment,
  initiator: Extract<WindowsInitiatorIdentity, { kind: 'windows-openssh' }>,
  files: { readonly configFile: string; readonly knownHostsFile: string },
): Promise<void> {
  await verifySshHostIdentity(
    managementEnvironment(environment, initiator),
    windowsIdentityOptions(undefined, { configFile: files.configFile, knownHostsFile: files.knownHostsFile, stamp: '' }),
  )
}

const browseIdentityMessages = {
  'account-mismatch': 'the SSH alias resolves a different account',
  'host-key-mismatch': 'the SSH alias resolves a different host key',
  'host-identity-unverifiable': 'the Windows SSH host identity could not be verified',
} as const

type BrowseIdentityCode = keyof typeof browseIdentityMessages

const browseIdentityError = (code: BrowseIdentityCode): RemoteOperationError =>
  new RemoteOperationError(code, browseIdentityMessages[code])

const browseListingError = (): RemoteOperationError =>
  new RemoteOperationError('remote-path-listing-failed', 'the SSH directory listing could not be completed')

/**
 * Open one bounded native Windows SFTP browse. Management-generation shifting
 * is deliberately outside the sanitized SFTP/identity boundary; every process,
 * ACL, key, or packet failure is a fixed RPC-safe diagnostic.
 */
type WindowsPersonalOperation = {
  readonly initiator: Extract<WindowsInitiatorIdentity, { kind: 'windows-openssh' }>
  assertCurrent(): void
  readonly signal: AbortSignal
  readonly markRemoteStart?: () => void
}

async function prepareWindowsPersonalTarget(
  config: PersonalConfig, environment: PersonalEnvironment, credentialRoot: string, operation: WindowsPersonalOperation,
  missingKey: () => Error = browseListingError,
): Promise<{ readonly alias: string; readonly managed: WindowsManagedIdentityFiles | undefined; readonly assertCurrent: () => void }> {
  operation.assertCurrent()
  const proveManaged = (missingKeyError: () => Error): WindowsManagedIdentityFiles | undefined => {
    if (environment.credential.kind !== 'managed') return undefined
    try {
      return proveWindowsManagedSshFiles(config, environment, credentialRoot)
    } catch (error) {
      if (error instanceof SshEnvironmentError && error.code === 'remote-path-listing-failed') throw missingKeyError()
      throw browseIdentityError('host-identity-unverifiable')
    }
  }
  const managed = proveManaged(missingKey)
  const alias = managedAlias(environment)
  try {
    await verifySshHostIdentity(
      managementEnvironment(environment, operation.initiator),
      windowsIdentityOptions(undefined, managed),
    )
  } catch (error) {
    const code = error instanceof SshEnvironmentError && Object.hasOwn(browseIdentityMessages, error.code) ? error.code as BrowseIdentityCode : 'host-identity-unverifiable'
    throw browseIdentityError(code)
  }
  const assertCurrent = (): void => {
    operation.assertCurrent()
    operation.signal.throwIfAborted()
    if (managed !== undefined && proveManaged(browseListingError)?.stamp !== managed.stamp) throw browseIdentityError('host-identity-unverifiable')
  }
  assertCurrent()
  return { alias, managed, assertCurrent }
}

export async function listWindowsOpenSshDirectories(
  config: PersonalConfig,
  environment: PersonalEnvironment,
  credentialRoot: string,
  requested: string | undefined,
  operation: WindowsPersonalOperation,
): Promise<RemoteDirectoryListing> {
  const { alias, managed, assertCurrent: proveSameManaged } = await prepareWindowsPersonalTarget(config, environment, credentialRoot, operation)

  let client: SftpClient
  try {
    client = SftpClient.fromChild(spawnWindowsOpenSsh(windowsOpenSshCommands().ssh, [
      ...windowsOpenSshSessionArgs(alias, managed?.configFile, ['-s']),
      'sftp',
    ]))
  } catch {
    throw browseListingError()
  }
  const listing = await browseManagementDirectories(client, requested, operation.signal)
  operation.assertCurrent()
  proveSameManaged()
  return listing
}

/** Classified System32 OpenSSH execution shared by connection test and Helper install. */
function classifiedWindowsManagementExec(assertCurrent: () => void, noun: string, markRemoteStart?: () => void): ExecFile {
  return async (file, args, options) => {
    if (file !== 'ssh') throw new Error(`unsupported ${noun} executable`)
    assertCurrent()
    try {
      markRemoteStart?.()
      const result = await windowsOpenSshExec(file, args, options)
      assertCurrent()
      return result
    } catch (error) {
      assertCurrent()
      if (error instanceof CommandExecutionError) {
        const stderr = typeof (error as { processStderr?: unknown }).processStderr === 'string' ? (error as unknown as { processStderr: string }).processStderr : ''
        throw new CommandExecutionError(error.exitCode, error.systemCode, error.timedOut, stderr, undefined)
      }
      throw error
    }
  }
}

/** Test one saved Windows personal target through fixed System32 OpenSSH argv; diagnostics are cloned RPC-safe values with no process cause. */
export async function testWindowsOpenSshEnvironment(
  config: PersonalConfig,
  environment: PersonalEnvironment,
  credentialRoot: string,
  operation: WindowsPersonalOperation,
): Promise<ConnectionTest> {
  const { alias, managed, assertCurrent } = await prepareWindowsPersonalTarget(config, environment, credentialRoot, operation,
    () => new SshEnvironmentError('credential-not-found', 'the SSH credential was not found'))
  const classifiedExec = classifiedWindowsManagementExec(assertCurrent, 'test')
  try {
    const result = await testConnection(classifiedExec, environment, credentialRoot, () => windowsOpenSshSessionArgs(alias, managed?.configFile))
    assertCurrent()
    return result
  } catch (error) {
    assertCurrent()
    if (error instanceof HelperInstallError) throw new HelperInstallError(error.code, error.message, error.details)
    throw error
  }
}

/** Install the exact Host helper for one saved B target through the same proved alias and fixed System32 OpenSSH argv. */
export async function installWindowsOpenSshEnvironmentHelper(
  config: PersonalConfig,
  environment: PersonalEnvironment,
  credentialRoot: string,
  artifact: { readonly release: string; readonly root: string; readonly sha256: string },
  nodePath: string | undefined,
  operation: WindowsPersonalOperation,
): Promise<ManagementHelperRecord> {
  const { alias, managed, assertCurrent } = await prepareWindowsPersonalTarget(config, environment, credentialRoot, operation,
    () => new SshEnvironmentError('credential-not-found', 'the SSH credential was not found'))
  const classifiedExec = classifiedWindowsManagementExec(assertCurrent, 'Helper install', operation.markRemoteStart)
  try {
    const result = await installHelper(classifiedExec, environment, credentialRoot, {
      sshVersion: artifact.release,
      hostHelperPath: join(artifact.root, 'lib', 'helper.js'),
      ...(nodePath === undefined ? {} : { nodePath }),
    }, () => windowsOpenSshSessionArgs(alias, managed?.configFile))
    assertCurrent()
    if (result.sha256 !== artifact.sha256) throw helperInstallUnexpectedError()
    return { ...result, protocol: 3 }
  } catch (error) {
    assertCurrent()
    if (error instanceof HelperInstallError) throw new HelperInstallError(error.code, error.message, error.details)
    throw error
  }
}

/**
 * Direct personal operations used by tests and future admission plumbing.
 * They are deliberately not product endpoints and perform no Askpass,
 * password bootstrap, keyscan, or product unlock.
 */
export function createWindowsOpenSshPersonalOperations(options: {
  readonly gate: Extract<SshCapability, { status: 'eligible' }>
  readonly testing?: WindowsOpenSshRuntimeOptions['testing']
}): {
  testConnection(environment: PersonalEnvironment): Promise<ConnectionTest>
  installHelper(environment: PersonalEnvironment, nodePath?: string): Promise<HelperInstallResult & { protocol: number }>
} {
  const initiator: WindowsInitiatorIdentity = { kind: 'windows-openssh' }
  const builder = windowsOperationArgs(options.testing)
  return {
    testConnection: async environment => {
      await verifyPersonalIdentity(environment, initiator, options.testing)
      return await testConnection(windowsOpenSshExec, environment, '', builder)
    },
    installHelper: async (environment, nodePath) => {
      await verifyPersonalIdentity(environment, initiator, options.testing)
      const { protocol } = await loadHostSshProtocol(options.gate)
      const artifact = requireHostSshArtifact(options.gate)
      const installed = await installHelper(windowsOpenSshExec, environment, '', {
        sshVersion: options.gate.release, hostHelperPath: join(artifact.root, 'lib', 'helper.js'), nodePath,
      }, builder)
      return { ...installed, protocol: protocol.SSH_PROTOCOL_VERSION }
    },
  }
}

/** Create the Windows OpenSSH backend. Production spawns System32 OpenSSH; only injected starts are testable cross-platform. */
export function createWindowsOpenSshInitiator(options: WindowsOpenSshRuntimeOptions): SshInitiatorBackend & {
  readonly kind: 'windows-openssh'
  readonly runtime: SshInitiatorRuntime & SshEnvironmentManager
} {
  const start = options.testing?.start ?? spawnWindowsOpenSsh
  if (options.testing?.start === undefined && process.platform !== 'win32') throw new Error('Windows OpenSSH requires a native Windows host')
  const gate = options.gate ?? classifySshCapability({
    platform: process.platform, local: classifyInstallation(), readVersion: sshPackageVersion, privateCopy: sshPrivateCopy,
  })
  if (gate.status !== 'eligible') throw new SshEnvironmentError('ssh-capability-absent', 'the exact Host SSH capability is unavailable')
  // Construction itself pins the Host helper artifact: a backend whose exact
  // package bytes cannot be read is never a wired generation.
  requireHostSshArtifact(gate)
  const commands = windowsOpenSshCommands()
  if (options.testing?.start === undefined) {
    for (const file of [commands.ssh, commands.keygen, commands.keyscan]) {
      if (!lstatSync(file).isFile()) throw new SshEnvironmentError('windows-openssh-unavailable', 'the fixed System32 OpenSSH command set is unavailable')
    }
  }
  const manager = new SshEnvironmentManager({
    manifest: options.manifest,
    logger: options.logger,
    gate,
    ...(options.resolveGate === undefined ? {} : { resolveGate: options.resolveGate }),
    ...(options.managedKnownHostsFile === undefined ? {} : { managedKnownHostsFile: options.managedKnownHostsFile }),
    custody: 'personal',
    initiator: options.initiator,
    exec: windowsVerificationExec(options.testing),
    mapKnownHostsFile: mapWindowsKnownHostsFile,
    verifyHelperArtifact: (environment, gate) => {
      const artifact = requireHostSshArtifact(gate)
      if (environment.helper?.sha256 !== artifact.sha256 || environment.helper.protocol !== 3) {
        throw new SshEnvironmentError('helper-hash-mismatch', 'the recorded Helper artifact does not exactly match the selected Host dsh-ssh package')
      }
    },
    connectionFactory: ({ environment, config, gate, lifetime }) => {
      if (!lifetime.current()) throw new SshEnvironmentError('remote-unavailable', 'the Windows Helper opening no longer owns its generation')
      return (async () => {
        const { protocol, schemas } = await loadHostSshProtocol(gate)
        if (!lifetime.current()) throw new SshEnvironmentError('remote-unavailable', 'the Windows Helper opening no longer owns its generation')
        return (ctx: Context) => {
          if (!lifetime.current()) throw new SshEnvironmentError('remote-unavailable', 'the Windows Helper opening no longer owns its generation')
          if (environment.platform !== 'linux' && environment.platform !== 'darwin') throw new SshEnvironmentError('platform-mismatch', 'the Windows OpenSSH backend supports only Linux and macOS Helpers')
          const control = openWindowsOpenSshControl({
            alias: config.host,
            config: options.testing?.configFile,
            node: config.launch.node,
            helper: config.helper,
            digest: config.helperHash,
            workspace: config.workspace,
            platform: environment.platform,
            fixture: options.testing?.configFile !== undefined,
          }, protocol, schemas, start, () => lifetime.lost())
          ctx.effect(() => () => control.dispose())
          ctx.provide('ssh', control as never)
        }
      })()
    },
    sftpFactory: (environment, onLoss) => {
      const args = [
        ...(options.testing?.configFile === undefined ? [] : windowsOpenSshFixtureOptions),
        ...windowsOpenSshSessionArgs(environment.connection.host, options.testing?.configFile, ['-s']),
        'sftp',
      ]
      return SftpClient.fromChild(start(commands.ssh, args), onLoss)
    },
  })
  return { kind: 'windows-openssh', runtime: manager }
}
