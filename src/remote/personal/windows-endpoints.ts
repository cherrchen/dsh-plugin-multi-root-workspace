/** Windows-native personal SSH endpoints: only explicitly implemented read-only operations. */
import type { MultiRootRegistry } from '../../registry.ts'
import { primaryKey } from '../../roots.ts'
import { RemoteAdmissionError } from '../contract.ts'
import { ManifestError } from '../manifest.ts'
import type { SshCall, SshSettingsCall, SshStateView } from '../personal-contract.ts'
import { loadPersonalConfig } from './config.ts'
import { parseSshConfigAliases } from './ssh-files.ts'
import { WindowsCredentialStore } from './windows-credentials.ts'
import { readWindowsUserSshConfig, windowsSshConfigLinked } from './windows-ssh-files.ts'

function requireWindowsPersonal(registry: MultiRootRegistry) {
  if (!registry.remoteEnabled || registry.remoteMode !== 'personal') {
    throw new RemoteAdmissionError('remote-personal-unavailable', 'personal SSH management requires the switch on in personal custody mode')
  }
  const personalPath = registry.remotePersonalPath
  const credentialRoot = registry.remoteCredentialRoot
  if (personalPath === undefined || credentialRoot === undefined) {
    throw new RemoteAdmissionError('remote-personal-unavailable', 'remoteEnvironments.personalPath / credentialRoot are not configured')
  }
  return { personalPath, credentialRoot }
}

const shifted = () => new ManifestError('personal-config-conflict', 'the effective SSH initiator configuration changed; reload and retry')
const deferred = () => new RemoteAdmissionError('remote-personal-unavailable', 'this personal operation has no backend for the selected Windows initiator')

/** Local metadata is independent of tool admission and does not dial a backend. */
function state(registry: MultiRootRegistry, paths: ReturnType<typeof requireWindowsPersonal>, primary: string | undefined): SshStateView {
  let config
  try { config = loadPersonalConfig(paths.personalPath) } catch (error) {
    if (error instanceof ManifestError) throw new ManifestError(error.code, 'the protected Windows SSH configuration could not be read')
    throw error
  }
  const key = primary === undefined ? undefined : primaryKey(primary)
  const credentials = new WindowsCredentialStore(paths.credentialRoot).list()
  const initiator = registry.remoteInitiator
  const runtime = registry.remoteWindowsOpenSshInitiatorRuntime
  const proof = initiator?.kind === 'windows-openssh' && runtime !== undefined ? registry.remoteWindowsPersonalManagementDigest : undefined
  const linked = proof !== undefined && windowsSshConfigLinked(paths.credentialRoot) && initiator === registry.remoteInitiator
    && runtime === registry.remoteWindowsOpenSshInitiatorRuntime && proof === registry.remoteWindowsPersonalManagementDigest
  return {
    mode: 'personal', enabled: registry.remoteEnabled, linked, revision: config.revision,
    environments: config.environments.map(({ identityId: _identityId, ...environment }) => environment),
    credentials,
    bindings: key === undefined ? [] : config.bindings.filter(binding => primaryKey(binding.primary) === key)
      .map(({ primary: _primary, bindingId: _bindingId, ...binding }) => binding),
  }
}

/** Windows uses only explicitly implemented operations; never fall through to POSIX. */
export function handleWindowsPersonalEndpoint(registry: MultiRootRegistry, primary: string | undefined, call: SshCall | SshSettingsCall): unknown {
  const paths = requireWindowsPersonal(registry)
  switch (call.endpoint) {
    case 'sshState': return state(registry, paths, primary)
    case 'sshConfigAliases': {
      const initiator = registry.remoteInitiator
      if (initiator?.kind === 'wsl') throw deferred()
      const runtime = registry.remoteWindowsOpenSshInitiatorRuntime
      if (initiator === undefined || runtime === undefined) {
        throw new RemoteAdmissionError(registry.remoteStatus.code ?? 'remote-personal-unavailable', 'the current Windows SSH backend is unavailable')
      }
      const proof = registry.remoteWindowsPersonalManagementDigest
      if (proof === undefined) throw shifted()
      const aliases = parseSshConfigAliases(readWindowsUserSshConfig())
      if (registry.remoteInitiator !== initiator || registry.remoteWindowsOpenSshInitiatorRuntime !== runtime
        || registry.remoteWindowsPersonalManagementDigest !== proof) throw shifted()
      return { aliases }
    }
    default: throw deferred()
  }
}
