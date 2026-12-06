/** Host-authorized Windows SSH initiator Settings operations. */
import { RemoteAdmissionError } from '../contract.ts'
import { ManifestError } from '../manifest.ts'
import { isWslDistributionName, isWslUserDistribution } from './identity.ts'
import { initializeWslBridge, WslDeploymentError, WslRuntimeError } from './wsl-deployment.ts'
import { loadWindowsInitiatorSelection, saveWindowsInitiatorSelection, type WindowsInitiatorSelection } from '../personal/windows-initiator-selection.ts'
import { saveWindowsBridgeDeployment, type WslDeploymentRecord } from '../personal/windows-bridge-deployment.ts'
import { prepareWindowsPersonalStore } from '../personal/windows-store-migration.ts'
import { windowsPersonalStoreDiagnosticMessage } from '../personal/windows-store-diagnostics.ts'
import { enqueueWindowsManagement } from '../personal/windows-management-lock.ts'
import type { WindowsInitiatorIdentity } from './identity.ts'
import type { SshInitiatorInitializeRequest, SshInitiatorSelectRequest, SshInitiatorView } from '../personal-contract.ts'

/**
 * The Host facts the Settings projection and the scoped write operations
 * consume. `windowsWslDistributions` is the read-only enumeration seam (the
 * Registry implements it through `wsl.exe --list --quiet`); a missing seam or
 * a failed read is the empty list, never an error surfaced to the picker.
 */
export interface WindowsInitiatorSettingsSource {
  readonly platform?: NodeJS.Platform
  readonly remotePersonalPath: string | undefined
  /** Windows only: the previous default personal-config path (migration source). */
  readonly remoteLegacyPersonalPath?: string | undefined
  /** Optional Host logger for a successful one-time migration. */
  readonly warn?: (message: string) => unknown
  readonly remoteInitiator: Readonly<WindowsInitiatorIdentity> | undefined
  readonly remoteStatus: SshInitiatorView['status']
  /** Exact distribution names with a trusted runtime row; paths and pins never leave the Host. */
  readonly remoteWslRuntimeDistributions: readonly string[]
  /** Distribution names with a usable Bridge pin: trusted rows with a pin plus Host deployment records. */
  readonly remoteWslBridgeDistributions: readonly string[]
  /** Test seam: the sidecar reader; production reads the protected store. */
  readonly loadWindowsInitiatorSelection?: (path: string) => WindowsInitiatorSelection
  /** Installed user distributions; `undefined` when the composition cannot enumerate. */
  readonly windowsWslDistributions?: () => Promise<readonly string[]>
  /** TEST-ONLY deployment seam; production uses the packaged installer. */
  readonly deployWslBridge?: typeof initializeWslBridge | undefined
  refreshRemotePersonal(): Promise<void>
}

/** One deployment execution seam; production runs the packaged installer. */
export interface WindowsWslBootstrapPorts {
  readonly deploy?: typeof initializeWslBridge
  readonly saveDeployment?: (personalPath: string, distribution: string, record: WslDeploymentRecord) => Promise<unknown>
  readonly prepare?: typeof prepareWindowsPersonalStore
}

const unique = (values: readonly string[]): string[] => [...new Set(values)]

const DEPLOYMENT_REASONS = {
  'wsl-deployment-unavailable': 'the WSL Bridge deployment is unavailable on this host',
  'wsl-deployment-invalid': 'the WSL Bridge deployment request is invalid',
  'wsl-install-failed': 'the WSL Bridge installation failed',
} as const satisfies Readonly<Record<WslDeploymentError['code'], string>>

const RUNTIME_REASONS = {
  'wsl-probe-unavailable': 'the WSL runtime preflight is unavailable on this host',
  'wsl-distribution-unavailable': 'the selected WSL distribution is not installed',
  'wsl-runtime-probe-failed': 'the selected WSL distribution could not run the runtime probe',
  'wsl-runtime-invalid': 'the selected WSL distribution did not report a valid Linux runtime',
  'wsl-runtime-incompatible': 'the selected WSL distribution does not provide a supported Linux runtime',
} as const satisfies Readonly<Record<WslRuntimeError['code'], string>>

const platformOf = (source: WindowsInitiatorSettingsSource): NodeJS.Platform => source.platform ?? process.platform

const linuxPath = (value: string): boolean => {
  if (value.length === 0 || value.length > 4096 || !value.startsWith('/') || value.includes(String.fromCharCode(92))) return false
  const segments = value.split('/')
  if (segments[0] !== '' || segments.length < 2) return false
  return segments.slice(1).every(segment => segment !== '' && segment !== '.' && segment !== '..')
    && !Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
}

async function installedDistributions(source: WindowsInitiatorSettingsSource): Promise<readonly string[]> {
  if (source.windowsWslDistributions === undefined) return []
  try { return await source.windowsWslDistributions() } catch { return [] }
}

const isSelectable = (source: WindowsInitiatorSettingsSource, installed: readonly string[], distribution: string): boolean =>
  isWslUserDistribution(distribution)
  && (installed.includes(distribution) || source.remoteWslRuntimeDistributions.includes(distribution))

const deploymentError = (error: unknown): RemoteAdmissionError => {
  if (error instanceof WslDeploymentError) return new RemoteAdmissionError(error.code, DEPLOYMENT_REASONS[error.code])
  if (error instanceof WslRuntimeError) return new RemoteAdmissionError(error.code, RUNTIME_REASONS[error.code])
  return new RemoteAdmissionError('wsl-install-failed', DEPLOYMENT_REASONS['wsl-install-failed'])
}

/**
 * The Settings-facing projection.
 * @param source - the Host facts (selection reader, effective identity, status, distributions).
 * @param installed - the Host's read-only installed-distribution enumeration.
 * @returns the projection, or `undefined` outside Windows.
 */
export function windowsInitiatorView(source: WindowsInitiatorSettingsSource, installed: readonly string[] = []): SshInitiatorView | undefined {
  if (platformOf(source) !== 'win32') return undefined
  const path = source.remotePersonalPath
  let revision = 0
  let selection: SshInitiatorView['selection'] = null
  let selectionError: SshInitiatorView['selectionError']
  if (path !== undefined) {
    try {
      const stored = (source.loadWindowsInitiatorSelection ?? loadWindowsInitiatorSelection)(path)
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
    wslDistributions: unique([...installed, ...source.remoteWslRuntimeDistributions]),
    initializedDistributions: unique(source.remoteWslBridgeDistributions),
    ...(selectionError === undefined ? {} : { selectionError }),
  }
}

/**
 * Save one explicitly selected initiator through the protected sidecar CAS,
 * then ask the Registry to resolve that new generation. This endpoint never
 * calls the legacy personal-management implementation and never grants tool
 * authority by itself.
 *
 * The WSL save gate accepts an installed user distribution or an exact
 * trusted profile row; system distributions are always refused. Selection is
 * still only a preference — resolution probes the distribution and decides
 * whether the backend can become effective.
 */
export async function selectWindowsInitiator(source: WindowsInitiatorSettingsSource, request: SshInitiatorSelectRequest): Promise<SshInitiatorView> {
  if (platformOf(source) !== 'win32') throw new RemoteAdmissionError('remote-personal-unavailable', 'the Windows SSH initiator selection is unavailable on this platform')
  const path = source.remotePersonalPath
  if (path === undefined) throw new RemoteAdmissionError('remote-personal-unavailable', 'the Windows SSH initiator selection has no protected personal store')
  const installed = await installedDistributions(source)
  if (request.choice?.kind === 'wsl' && !isSelectable(source, installed, request.choice.distribution)) {
    throw new RemoteAdmissionError('wsl-distribution-untrusted', 'the selected WSL distribution is not installed and has no trusted runtime row')
  }
  const preparation = await prepareWindowsPersonalStore({
    personalPath: path,
    legacyPersonalPath: source.remoteLegacyPersonalPath,
    logger: { warn: message => source.warn?.(message) },
  })
  if (preparation.state === 'refused') throw new RemoteAdmissionError(preparation.code, preparation.reason)
  await enqueueWindowsManagement(async () => await saveWindowsInitiatorSelection(path, request.revision, request.choice, () => {
    if (source.remotePersonalPath !== path) throw new ManifestError('personal-config-conflict', 'the Windows SSH management store changed; reload and retry')
    if (request.choice?.kind === 'wsl' && !isSelectable(source, installed, request.choice.distribution)) {
      throw new RemoteAdmissionError('wsl-distribution-untrusted', 'the selected WSL distribution is not installed and has no trusted runtime row')
    }
  }))
  await source.refreshRemotePersonal()
  const view = windowsInitiatorView(source, installed)
  if (view === undefined) throw new RemoteAdmissionError('remote-personal-unavailable', 'the Windows SSH initiator selection is unavailable on this platform')
  return view
}

/**
 * Deploy the packaged WSL Bridge into one distribution and record the
 * Host-minted generation, so the user never has to run the repository CLI nor
 * hand-write the pin into the profile.
 *
 * The distribution must be selectable (installed user distribution or trusted
 * row). The three runtime paths are validated Host-side as absolute Linux
 * paths and are used only for this deployment; they carry no authority, and
 * the pin never comes from the client — it is the installer receipt's id and
 * tree hash for the exact packaged runtime. A failed deployment writes no
 * record and leaves any earlier generation intact.
 * @param source - the Host facts and the refresh hook.
 * @param request - the validated Settings request.
 * @param ports - deployment seams; production uses the packaged installer.
 * @returns the refreshed Settings projection.
 */
export async function initializeWindowsWslBridge(
  source: WindowsInitiatorSettingsSource,
  request: SshInitiatorInitializeRequest,
  ports: WindowsWslBootstrapPorts = {},
): Promise<SshInitiatorView> {
  if (platformOf(source) !== 'win32') throw new RemoteAdmissionError('remote-personal-unavailable', 'the WSL Bridge initialization is unavailable on this platform')
  const path = source.remotePersonalPath
  if (path === undefined) throw new RemoteAdmissionError('remote-personal-unavailable', 'the WSL Bridge initialization has no protected personal store')
  const { distribution, node, ssh, npm } = request
  if (!isWslDistributionName(distribution)) throw new RemoteAdmissionError('wsl-distribution-untrusted', 'the selected WSL distribution is not a valid distribution name')
  const installed = await installedDistributions(source)
  if (!isSelectable(source, installed, distribution)) {
    throw new RemoteAdmissionError('wsl-distribution-untrusted', 'the selected WSL distribution is not installed and has no trusted runtime row')
  }
  if (![node, ssh, npm].every(linuxPath)) {
    throw new RemoteAdmissionError('wsl-deployment-invalid', DEPLOYMENT_REASONS['wsl-deployment-invalid'])
  }
  const preparation = await (ports.prepare ?? prepareWindowsPersonalStore)({
    personalPath: path,
    legacyPersonalPath: source.remoteLegacyPersonalPath,
    logger: { warn: message => source.warn?.(message) },
  })
  if (preparation.state === 'refused') throw new RemoteAdmissionError(preparation.code, preparation.reason)
  if (source.remotePersonalPath !== path) {
    throw new RemoteAdmissionError('personal-config-conflict', 'the Windows SSH management store changed; reload and retry')
  }
  let record: WslDeploymentRecord
  try {
    const pin = await (ports.deploy ?? source.deployWslBridge ?? initializeWslBridge)({ distribution, node, ssh, npmCli: npm })
    record = { id: pin.id, treeSha256: pin.treeSha256, node, ssh }
  } catch (error) {
    throw deploymentError(error)
  }
  if (source.remotePersonalPath !== path) {
    throw new RemoteAdmissionError('personal-config-conflict', 'the Windows SSH management store changed; reload and retry')
  }
  await (ports.saveDeployment ?? saveWindowsBridgeDeployment)(path, distribution, record)
  await source.refreshRemotePersonal()
  const view = windowsInitiatorView(source, installed)
  if (view === undefined) throw new RemoteAdmissionError('remote-personal-unavailable', 'the WSL Bridge initialization is unavailable on this platform')
  return view
}
