/** Windows OpenSSH personal runtime: one binary family, one noninteractive environment, exact Host artifacts. */
import { execFile } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { requireHostSshArtifact, loadHostSshProtocol } from '../../compat/ssh-packages.ts'
import { classifyInstallation, classifySshCapability, sshPackageVersion, sshPrivateCopy, type SshCapability } from '../../compat/dsh-version.ts'
import { SshEnvironmentError, SshEnvironmentManager, verifySshHostIdentity, type SshEnvironmentManagerOptions } from '../ssh-environment.ts'
import { managedAlias, toDeploymentManifest, type PersonalEnvironment } from '../personal/config.ts'
import { installHelper, testConnection, type ConnectionTest, type HelperInstallResult, type SshOperationArgsBuilder } from '../personal/operations.ts'
import { CommandExecutionError, type ExecFile } from '../personal/credentials.ts'
import { openWindowsOpenSshControl } from './windows-openssh-control.ts'
import { SftpClient } from '../sftp.ts'
import { spawnWindowsOpenSsh, windowsOpenSshCommands, windowsOpenSshEnv, windowsOpenSshFixtureOptions, windowsOpenSshSessionArgs } from './windows-openssh.ts'
import type { WindowsInitiatorIdentity } from './identity.ts'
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
  throw new Error('Unsupported Windows OpenSSH command')
}

/** Strict Windows command execution: nonzero is always failure; no shell, PATH ssh, stderr, or executable path is trusted. */
const executeWindowsOpenSsh = (file: string, args: readonly string[], inputOrOptions?: WindowsExecInput) => new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
  const options = typeof inputOrOptions === 'object' && inputOrOptions !== null ? inputOrOptions : undefined
  const input = typeof inputOrOptions === 'string' ? inputOrOptions : options?.input
  const child = execFile(physicalCommand(file), [...args], {
    encoding: 'utf8', env: windowsOpenSshEnv(), windowsHide: true,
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
const windowsVerificationExec = (testing: WindowsOpenSshRuntimeOptions['testing']): WindowsExec => ((file, args, inputOrOptions) => {
  if (file === 'ssh') {
    if (args[0] === '-G' && typeof args[1] === 'string') {
      return windowsOpenSshExec(file, [
        ...(testing?.configFile === undefined ? [] : windowsOpenSshFixtureOptions),
        ...windowsOpenSshSessionArgs(args[1], testing?.configFile, ['-G']),
      ], inputOrOptions)
    }
    const separator = args.indexOf('--')
    if (separator >= 0 && typeof args[separator + 1] === 'string') {
      return windowsOpenSshExec(file, [
        ...(testing?.configFile === undefined ? [] : windowsOpenSshFixtureOptions),
        ...windowsOpenSshSessionArgs(args[separator + 1]!, testing?.configFile),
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
  await verifySshHostIdentity(managementEnvironment(environment, initiator), {
    personalCustody: true,
    exec: windowsVerificationExec(testing),
    readFile: file => readFileSync(file, 'utf8'),
    mapKnownHostsFile: mapWindowsKnownHostsFile,
  })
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
