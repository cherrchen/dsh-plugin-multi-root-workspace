/** Windows-native personal SSH endpoints: only explicitly implemented read-only operations. */
import { createHash } from 'node:crypto'
import { win32 } from 'node:path'
import type { MultiRootRegistry } from '../../registry.ts'
import { primaryKey } from '../../roots.ts'
import { RemoteAdmissionError } from '../contract.ts'
import { ManifestError } from '../manifest.ts'
import type { SshCall, SshSettingsCall, SshStateView } from '../personal-contract.ts'
import type { PersonalEnvironment } from './config.ts'
import { loadPersonalConfig } from './config.ts'
import { parseSshConfigAliases } from './ssh-files.ts'
import { WindowsCredentialStore } from './windows-credentials.ts'
import { readWindowsUserSshConfig, windowsSshConfigLinked } from './windows-ssh-files.ts'
import { listWindowsOpenSshDirectories } from '../initiator/windows-openssh-runtime.ts'
import { openWindowsPersonalFiles } from './windows-config-file.ts'
import type { WslPersonalBrowse } from '../initiator/wsl-bridge-wire.ts'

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

function readStateConfig(personalPath: string) {
  try { return loadPersonalConfig(personalPath) } catch (error) {
    if (error instanceof ManifestError) throw new ManifestError(error.code, 'the protected Windows SSH configuration could not be read')
    throw error
  }
}

/** Capture one wired management generation and freshly re-prove it at every use boundary. */
function captureWindowsManagement(registry: MultiRootRegistry, paths: ReturnType<typeof requireWindowsPersonal>) {
  const initiator = registry.remoteInitiator
  const runtime = initiator?.kind === 'windows-openssh'
    ? registry.remoteWindowsOpenSshInitiatorRuntime
    : initiator?.kind === 'wsl'
      ? registry.remoteWslInitiatorRuntime
      : undefined
  if (initiator === undefined || runtime === undefined) {
    throw new RemoteAdmissionError(registry.remoteStatus.code ?? 'remote-personal-unavailable', 'the current Windows SSH backend is unavailable')
  }
  const proof = registry.remoteWindowsPersonalManagementDigest
  if (proof === undefined) throw shifted()
  const assertCurrent = (): void => {
    if (!registry.remoteEnabled || registry.remoteMode !== 'personal'
      || registry.remotePersonalPath !== paths.personalPath || registry.remoteCredentialRoot !== paths.credentialRoot
      || registry.remoteInitiator !== initiator) throw shifted()
    const currentRuntime = initiator.kind === 'windows-openssh'
      ? registry.remoteWindowsOpenSshInitiatorRuntime
      : registry.remoteWslInitiatorRuntime
    if (currentRuntime !== runtime || registry.remoteWindowsPersonalManagementDigest !== proof) throw shifted()
  }
  assertCurrent()
  return { initiator, runtime, assertCurrent }
}

interface WindowsManagedBrowseMaterial {
  readonly managed: NonNullable<WslPersonalBrowse['managed']>
  readonly keyDigest: string
  readonly knownHostDigest: string
}

const browseMaterialFailure = (): RemoteAdmissionError =>
  new RemoteAdmissionError('remote-path-listing-failed', 'the SSH directory listing could not be completed')
const browseIdentityFailure = (): RemoteAdmissionError =>
  new RemoteAdmissionError('host-identity-unverifiable', 'the SSH host identity could not be verified')

/** Access exact protected managed browse bytes once, guarantee key zeroing, and avoid creating proof-only base64 copies. */
function withWindowsManagedBrowseMaterial<T>(environment: PersonalEnvironment, credentialRoot: string, use: (key: Buffer, knownHost: string) => T): T {
  if (environment.credential.kind !== 'managed') throw browseMaterialFailure()
  let keyBytes: Buffer | undefined
  try {
    const knownHostsPath = win32.join(credentialRoot, 'known_hosts')
    const files = openWindowsPersonalFiles(knownHostsPath)
    let text: string
    try { text = files.read(knownHostsPath) }
    finally { files.close() }
    const lookup = (environment.endpoint.port === 22 ? environment.endpoint.hostname : `[${environment.endpoint.hostname}]:${environment.endpoint.port}`).toLowerCase()
    const candidates: string[] = []
    for (const line of text.split(/\r?\n/u)) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('@')) continue
      if (trimmed.split(/\s+/u, 1)[0]?.toLowerCase() !== lookup) continue
      if (!/^[^\s]+ (?:ssh-|ecdsa-|sk-)[\w@.-]+ [A-Za-z0-9+/]+={0,2}$/u.test(trimmed) || trimmed.length > 16_384) throw browseIdentityFailure()
      candidates.push(trimmed)
    }
    if (candidates.length !== 1) throw browseIdentityFailure()
    const id = environment.credential.accessKeyId ?? environment.credential.credentialId
    keyBytes = new WindowsCredentialStore(credentialRoot, undefined, undefined, false).readKey(id)
    if (keyBytes === undefined || keyBytes.length === 0) throw browseMaterialFailure()
    return use(keyBytes, candidates[0]!)
  } catch (error) {
    if (error instanceof RemoteAdmissionError) throw error
    throw browseMaterialFailure()
  } finally {
    keyBytes?.fill(0)
  }
}

function readWindowsManagedBrowseMaterial(environment: PersonalEnvironment, credentialRoot: string): WindowsManagedBrowseMaterial {
  return withWindowsManagedBrowseMaterial(environment, credentialRoot, (keyBytes, knownHost) => ({
    managed: { key: keyBytes.toString('base64'), knownHost },
    keyDigest: createHash('sha256').update(keyBytes).digest('hex'),
    knownHostDigest: createHash('sha256').update(knownHost, 'utf8').digest('hex'),
  }))
}

function proveSameWindowsManagedBrowseMaterial(environment: PersonalEnvironment, credentialRoot: string, before: WindowsManagedBrowseMaterial): void {
  const after = withWindowsManagedBrowseMaterial(environment, credentialRoot, (keyBytes, knownHost) => ({
    keyDigest: createHash('sha256').update(keyBytes).digest('hex'),
    knownHostDigest: createHash('sha256').update(knownHost, 'utf8').digest('hex'),
  }))
  if (after.keyDigest !== before.keyDigest || after.knownHostDigest !== before.knownHostDigest) throw browseIdentityFailure()
}

async function withManagementOperation<T>(
  registry: MultiRootRegistry,
  generation: ReturnType<typeof captureWindowsManagement>,
  use: (operation: { readonly signal: AbortSignal; assertCurrent(): void }) => Promise<T>,
): Promise<T> {
  const abort = new AbortController()
  const stop = registry.onRemoteChange(() => {
    try { generation.assertCurrent() } catch { abort.abort() }
  })
  try {
    const result = await use({ signal: abort.signal, assertCurrent: generation.assertCurrent })
    generation.assertCurrent()
    return result
  } catch (error) {
    generation.assertCurrent()
    throw error
  } finally {
    stop()
  }
}

/** Local metadata is independent of tool admission and does not dial a backend. */
function state(registry: MultiRootRegistry, paths: ReturnType<typeof requireWindowsPersonal>, primary: string | undefined): SshStateView {
  const config = readStateConfig(paths.personalPath)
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
export async function handleWindowsPersonalEndpoint(registry: MultiRootRegistry, primary: string | undefined, call: SshCall | SshSettingsCall): Promise<unknown> {
  const paths = requireWindowsPersonal(registry)
  switch (call.endpoint) {
    case 'sshState': return state(registry, paths, primary)
    case 'sshConfigAliases': {
      const generation = captureWindowsManagement(registry, paths)
      if (generation.initiator.kind === 'windows-openssh') {
        const aliases = parseSshConfigAliases(readWindowsUserSshConfig())
        generation.assertCurrent()
        return { aliases }
      }
      const management = generation.runtime.personalManagement
      if (management === undefined) throw deferred()
      return await withManagementOperation(registry, generation, async operation => await management.aliases(operation))
    }
    case 'sshListDirectories': {
      if (call.path !== undefined && call.path !== '' && (!call.path.startsWith('/') || call.path.includes('\0'))) {
        throw new RemoteAdmissionError('remote-path-listing-failed', 'the remote path must be an absolute POSIX path')
      }
      const generation = captureWindowsManagement(registry, paths)
      const config = readStateConfig(paths.personalPath)
      const environment = config.environments.find(entry => entry.environmentId === call.environmentId)
      generation.assertCurrent()
      if (environment === undefined) throw new RemoteAdmissionError('environment-not-found', 'the SSH environment is not saved')
      if (generation.initiator.kind === 'windows-openssh') {
        const initiator = generation.initiator
        return await withManagementOperation(registry, generation, async operation =>
          await listWindowsOpenSshDirectories(config, environment, paths.credentialRoot, call.path, {
            initiator,
            assertCurrent: operation.assertCurrent,
            signal: operation.signal,
          }))
      }
      const management = generation.runtime.personalManagement
      if (management === undefined) throw deferred()
      const material = environment.credential.kind === 'managed' ? readWindowsManagedBrowseMaterial(environment, paths.credentialRoot) : undefined
      generation.assertCurrent()
      const input: WslPersonalBrowse = {
        environmentId: environment.environmentId,
        ...(call.path === undefined ? {} : { path: call.path }),
        ...(material === undefined ? {} : { managed: material.managed }),
      }
      return await withManagementOperation(registry, generation, async operation => {
        const boundOperation = material === undefined ? operation : {
          ...operation,
          assertCurrent: () => {
            operation.assertCurrent()
            proveSameWindowsManagedBrowseMaterial(environment, paths.credentialRoot, material)
          },
        }
        try {
          return await management.listDirectories(input, boundOperation)
        } finally {
          if (material !== undefined) proveSameWindowsManagedBrowseMaterial(environment, paths.credentialRoot, material)
        }
      })
    }
    default: throw deferred()
  }
}
