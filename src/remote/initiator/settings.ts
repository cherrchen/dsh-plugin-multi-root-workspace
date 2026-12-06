/** Host-authorized Windows SSH initiator Settings operations. */
import { RemoteAdmissionError } from '../contract.ts'
import { ManifestError } from '../manifest.ts'
import { loadWindowsInitiatorSelection, saveWindowsInitiatorSelection } from '../personal/windows-initiator-selection.ts'
import { prepareWindowsPersonalStore } from '../personal/windows-store-migration.ts'
import { windowsPersonalStoreDiagnosticMessage } from '../personal/windows-store-diagnostics.ts'
import { enqueueWindowsManagement } from '../personal/windows-management-lock.ts'
import type { WindowsInitiatorIdentity } from './identity.ts'
import type { SshInitiatorSelectRequest, SshInitiatorView } from '../personal-contract.ts'

export interface WindowsInitiatorSettingsSource {
  readonly remotePersonalPath: string | undefined
  /** Windows only: the previous default personal-config path (migration source). */
  readonly remoteLegacyPersonalPath?: string | undefined
  /** Optional Host logger for a successful one-time migration. */
  readonly warn?: (message: string) => unknown
  readonly remoteInitiator: Readonly<WindowsInitiatorIdentity> | undefined
  readonly remoteStatus: SshInitiatorView['status']
  readonly remoteWslRuntimeDistributions: readonly string[]
  refreshRemotePersonal(): Promise<void>
}

/** Read the protected selection and the Registry-owned effective projection without exposing trusted paths or pins. */
export function windowsInitiatorView(source: WindowsInitiatorSettingsSource): SshInitiatorView | undefined {
  if (process.platform !== 'win32') return undefined
  const path = source.remotePersonalPath
  let revision = 0
  let selection: SshInitiatorView['selection'] = null
  let selectionError: SshInitiatorView['selectionError']
  if (path !== undefined) {
    try {
      const stored = loadWindowsInitiatorSelection(path)
      revision = stored.revision
      selection = stored.selection
    } catch (error) {
      const diagnostic = error instanceof ManifestError ? error.diagnostic : undefined
      selectionError = {
        code: error instanceof ManifestError ? error.code : 'manifest-unreadable',
        message: diagnostic === undefined
          ? (error instanceof ManifestError ? windowsPersonalStoreDiagnosticMessage('store-read-failed') : 'the Windows SSH initiator selection could not be read')
          : windowsPersonalStoreDiagnosticMessage(diagnostic),
        ...(diagnostic === undefined ? {} : { diagnostic }),
      }
    }
  }
  return {
    revision,
    selection,
    effective: source.remoteInitiator ?? null,
    status: source.remoteStatus,
    wslDistributions: [...source.remoteWslRuntimeDistributions],
    ...(selectionError === undefined ? {} : { selectionError }),
  }
}

/**
 * Save one explicitly selected initiator through the protected sidecar CAS,
 * then ask the Registry to resolve that new generation. This endpoint never
 * calls the legacy personal-management implementation and never grants tool
 * authority by itself.
 */
export async function selectWindowsInitiator(source: WindowsInitiatorSettingsSource, request: SshInitiatorSelectRequest): Promise<SshInitiatorView> {
  if (process.platform !== 'win32') throw new RemoteAdmissionError('remote-personal-unavailable', 'the Windows SSH initiator selection is unavailable on this platform')
  const path = source.remotePersonalPath
  if (path === undefined) throw new RemoteAdmissionError('remote-personal-unavailable', 'the Windows SSH initiator selection has no protected personal store')
  if (request.choice?.kind === 'wsl' && !source.remoteWslRuntimeDistributions.includes(request.choice.distribution)) {
    throw new RemoteAdmissionError('wsl-distribution-untrusted', 'the selected WSL distribution has no trusted runtime row')
  }
  const preparation = await prepareWindowsPersonalStore({
    personalPath: path,
    legacyPersonalPath: source.remoteLegacyPersonalPath,
    logger: { warn: message => source.warn?.(message) },
  })
  if (preparation.state === 'refused') throw new RemoteAdmissionError(preparation.code, preparation.reason)
  await enqueueWindowsManagement(async () => await saveWindowsInitiatorSelection(path, request.revision, request.choice, () => {
    if (source.remotePersonalPath !== path) throw new ManifestError('personal-config-conflict', 'the Windows SSH management store changed; reload and retry')
    if (request.choice?.kind === 'wsl' && !source.remoteWslRuntimeDistributions.includes(request.choice.distribution)) {
      throw new RemoteAdmissionError('wsl-distribution-untrusted', 'the selected WSL distribution has no trusted runtime row')
    }
  }))
  await source.refreshRemotePersonal()
  const view = windowsInitiatorView(source)
  if (view === undefined) throw new RemoteAdmissionError('remote-personal-unavailable', 'the Windows SSH initiator selection is unavailable on this platform')
  return view
}
