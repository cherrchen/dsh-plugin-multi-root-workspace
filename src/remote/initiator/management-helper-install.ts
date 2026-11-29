/** Shared Windows personal Helper-install artifact proof and fixed phase diagnostics. */
import type { SshCapability } from '../../compat/dsh-version.ts'
import { requireHostSshArtifact } from '../../compat/ssh-packages.ts'
import { isRemoteNodePath } from '../ssh-diagnostics.ts'
import { HelperInstallError } from '../personal/helper-error.ts'
import type { HelperInstallResult } from '../personal/operations.ts'

export type ManagementHelperRecord = HelperInstallResult & { readonly protocol: number }

/** The fixed remote-install failure vocabulary the private WSL wire may carry. */
export const HELPER_INSTALL_FAILURE_CODES = [
  'ssh-client-missing', 'ssh-connect-host-key', 'ssh-connect-auth', 'ssh-connect-unreachable', 'ssh-connect-timeout',
  'ssh-connect-interrupted', 'ssh-connect-unknown', 'helper-host-artifact', 'helper-node-path', 'helper-stage-unexpected',
  'helper-remote-platform', 'helper-node-missing', 'helper-remote-directory', 'node-too-old', 'helper-node-version',
  'helper-npm-missing', 'helper-disk-space', 'helper-install-timeout', 'helper-stage-timeout', 'helper-npm-network',
  'helper-npm-package', 'helper-npm-exit', 'helper-artifact-missing', 'helper-tree-invalid', 'helper-artifact-invalid',
  'helper-hash-mismatch', 'helper-entry-write',
] as const

export type HelperInstallFailureCode = typeof HELPER_INSTALL_FAILURE_CODES[number]

const failureMessages: Record<HelperInstallFailureCode, string> = {
  'ssh-client-missing': 'The local ssh executable is unavailable.',
  'ssh-connect-host-key': 'OpenSSH could not complete the request.',
  'ssh-connect-auth': 'OpenSSH could not complete the request.',
  'ssh-connect-unreachable': 'OpenSSH could not complete the request.',
  'ssh-connect-timeout': 'The SSH process exceeded its time limit.',
  'ssh-connect-interrupted': 'OpenSSH could not complete the request.',
  'ssh-connect-unknown': 'OpenSSH could not complete the request.',
  'helper-host-artifact': 'The Host cannot read its dsh-ssh Helper artifact.',
  'helper-node-path': 'The requested Node path is invalid.',
  'helper-stage-unexpected': 'OpenSSH could not confirm the Helper installation.',
  'helper-remote-platform': 'The server did not report Linux or macOS.',
  'helper-node-missing': 'Node was not found on the server PATH.',
  'helper-remote-directory': 'The Helper directory or its existing parent is not writable.',
  'node-too-old': 'The selected Node executable does not report a supported release.',
  'helper-node-version': 'The selected Node executable does not report a supported release.',
  'helper-npm-missing': 'npm --version could not run on the server.',
  'helper-disk-space': 'The server reported exhausted disk space or quota.',
  'helper-install-timeout': 'The SSH process exceeded its time limit.',
  'helper-stage-timeout': 'The SSH process exceeded its time limit.',
  'helper-npm-network': 'npm could not reach the package registry.',
  'helper-npm-package': 'npm could not install the requested package or release.',
  'helper-npm-exit': 'npm exited unsuccessfully.',
  'helper-artifact-missing': 'The remote package has no lib/helper.js.',
  'helper-tree-invalid': 'The remote dependency-tree digest is invalid.',
  'helper-artifact-invalid': 'The remote artifact probe returned unreadable or invalid data.',
  'helper-hash-mismatch': 'The remote dsh-ssh lib files differ from the Host copy.',
  'helper-entry-write': 'The server did not confirm the Helper entry write.',
}

export function managementHelperMessage(code: string): string {
  return Object.hasOwn(failureMessages, code) ? failureMessages[code as HelperInstallFailureCode] : failureMessages['helper-stage-unexpected']
}

/** Pin the live Host helper artifact before any remote work. */
export function managementHelperPreflight(gate: SshCapability | undefined): { readonly release: string; readonly root: string; readonly sha256: string } {
  if (gate?.status !== 'eligible') {
    throw new HelperInstallError('ssh-deps-missing', 'The Host SSH dependencies are not ready.', {
      stage: 'host-preflight', retryable: false, remediation: 'dependencies',
    })
  }
  try {
    return { ...requireHostSshArtifact(gate), release: gate.release }
  } catch {
    throw new HelperInstallError('helper-host-artifact', 'The Host cannot read its dsh-ssh Helper artifact.', {
      stage: 'host-preflight', retryable: false, remediation: 'dependencies',
    })
  }
}

/** Fixed nonreplayable uncertainty once a remote mutation or its outcome cannot be ruled out. */
export function helperInstallUnexpectedError(): HelperInstallError {
  return new HelperInstallError('helper-stage-unexpected', 'OpenSSH could not confirm the Helper installation.', {
    stage: 'remote-install', remoteState: 'may-have-changed', retryable: false, remediation: 'verify',
  })
}

/** Fixed commit failure after the remote artifact has been verified. */
export function helperConfigCommitError(conflict: boolean): HelperInstallError {
  return new HelperInstallError(conflict ? 'personal-config-conflict' : 'helper-config-commit',
    'The remote Helper was verified. Host registration could not be confirmed.', {
      stage: 'config-commit', retryable: false, remediation: 'reload', remoteState: 'verified', registration: 'unconfirmed',
    })
}

/** Fixed state-reload failure after the protected registration is known to be committed. */
export function helperConfigReloadError(): HelperInstallError {
  return new HelperInstallError('helper-config-reload', 'The Helper was registered, but the Host could not return the updated configuration.', {
    stage: 'config-commit', retryable: false, remediation: 'reload', remoteState: 'verified',
  })
}

const hex64 = /^[0-9a-f]{64}$/u

/** Validate the exact record the Host may persist; invalid or caller-controlled fields are never normalized into state. */
export function validateManagementHelperRecord(record: unknown, artifact: { readonly sha256: string }): ManagementHelperRecord {
  const value = record as Partial<ManagementHelperRecord> | null | undefined
  if (value === null || value === undefined || typeof value !== 'object'
    || typeof value.nodePath !== 'string' || !isRemoteNodePath(value.nodePath)
    || typeof value.helperPath !== 'string' || !isRemoteNodePath(value.helperPath)
    || value.sha256 !== artifact.sha256
    || value.integrity !== 2
    || typeof value.treeSha256 !== 'string' || !hex64.test(value.treeSha256)
    || value.protocol !== 3) {
    throw helperInstallUnexpectedError()
  }
  return {
    nodePath: value.nodePath,
    helperPath: value.helperPath,
    sha256: value.sha256,
    integrity: 2,
    treeSha256: value.treeSha256,
    protocol: 3,
  }
}
