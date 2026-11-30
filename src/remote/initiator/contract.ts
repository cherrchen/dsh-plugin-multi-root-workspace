import type { DeploymentManifest } from '../manifest.ts'
import type { WindowsInitiatorIdentity } from './identity.ts'
import type { SshExecManager } from '../ssh-exec-backend.ts'
import type { RemoteToolsManager } from '../tools-registration.ts'
import type { SshAliasesView } from '../personal-contract.ts'
import type { RemoteDirectoryListing } from '../personal/remote-paths.ts'
import type { WslPersonalAccessKey, WslPersonalBrowse, WslPersonalIdentity, WslPersonalInstallHelper, WslPersonalLinkPublish, WslPersonalLinkStatus } from './wsl-bridge-wire.ts'
import type { ManagementHelperRecord } from './management-helper-install.ts'
import type { ConnectionTest, ScannedHostKey } from '../personal/operations.ts'
import type { WslLinkReceipt } from './wsl-personal-link.ts'
import type { WslPersonalTest } from './wsl-bridge-wire.ts'

export interface WslPersonalManagementOperation {
  readonly signal: AbortSignal
  assertCurrent(): void
  readonly onRemoteStart?: () => void
}

/** Scoped personal management surface of one wired WSL Bridge generation. */
export interface WslPersonalManagement {
  aliases(operation: WslPersonalManagementOperation): Promise<SshAliasesView>
  resolveIdentity(alias: string, operation: WslPersonalManagementOperation): Promise<WslPersonalIdentity>
  listDirectories(input: WslPersonalBrowse, operation: WslPersonalManagementOperation): Promise<RemoteDirectoryListing>
  scanHostKeys(hostname: string, port: number, operation: WslPersonalManagementOperation): Promise<readonly ScannedHostKey[]>
  testConnection(input: WslPersonalTest, operation: WslPersonalManagementOperation): Promise<ConnectionTest>
  installHelper?(input: WslPersonalInstallHelper, operation: WslPersonalManagementOperation): Promise<ManagementHelperRecord>
  editAccessKey?(input: WslPersonalAccessKey, operation: WslPersonalManagementOperation): Promise<void>
  publishLink?(input: WslPersonalLinkPublish, operation: WslPersonalManagementOperation): Promise<WslLinkReceipt>
  linkStatus?(input: WslPersonalLinkStatus, operation: WslPersonalManagementOperation): Promise<boolean>
  proveLink?(input: WslPersonalLinkStatus & { toolEnvironmentId: string }, operation: WslPersonalManagementOperation): Promise<string | undefined>
}

export type SshInitiatorRuntime = RemoteToolsManager & SshExecManager & {
  readonly capability: { readonly eligible: boolean; readonly reason?: string }
  readonly personalManagement?: WslPersonalManagement
  /** Retire superseded access synchronously. Only the latest requested manifest's ACK can make a remote runtime usable. */
  rebind(manifest: DeploymentManifest | undefined): void | Promise<void>
  /** Permanently retire access bound to a superseded initiator generation. */
  retireInitiator(): void
  disposeAll(): Promise<void>
}

export interface SshInitiatorBackend {
  readonly kind: 'posix' | 'windows-openssh' | 'wsl'
  readonly runtime: SshInitiatorRuntime
}

/**
 * The shared initiator rebinding the Host applies on every remote change:
 * while the published initiator is still the generation the runtime was
 * built for, a manifest rebind keeps cached connections; the moment the
 * published identity moves to another reference — unset, another backend,
 * or the same spelling on a new generation — the runtime retires outright
 * rather than carrying old access into the new initiator. Once retired the
 * closure never rebinds again.
 * @param bound - the identity generation the runtime was constructed with.
 */
export function bindSshInitiatorRebind(
  runtime: Pick<SshInitiatorRuntime, 'rebind' | 'retireInitiator'>,
  source: { readonly remoteInitiator: Readonly<WindowsInitiatorIdentity> | undefined; readonly remoteManifest: DeploymentManifest | undefined },
  bound = source.remoteInitiator,
): () => void | Promise<void> {
  let retired = false
  return () => {
    if (retired) return
    if (bound !== source.remoteInitiator) {
      retired = true
      runtime.retireInitiator()
      return
    }
    return runtime.rebind(source.remoteManifest)
  }
}
