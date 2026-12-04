/** Windows-native personal SSH endpoints: only explicitly implemented scoped operations. */
import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { win32 } from 'node:path'
import type { MultiRootRegistry } from '../../registry.ts'
import { primaryKey } from '../../roots.ts'
import { RemoteAdmissionError } from '../contract.ts'
import { checkRemotePath, ManifestError } from '../manifest.ts'
import { captureWindowsPersonalWrite, commitWindowsPersonalConfig, editWindowsBinding, editWindowsEnvironmentRemoval, mutateWindowsLocalCredentials, readWindowsPersonalConfig, requireWindowsPersonal } from './windows-management-config.ts'
import { enqueueWindowsManagement, withWindowsManagementLock } from './windows-management-lock.ts'
import { buildWindowsEnvironmentSave, requireWindowsHelperForExec, sameWindowsRequestIdentity, validateWindowsEnvironmentIntent, windowsEnvironmentDraft } from './windows-management-environments.ts'
import { installWindowsOpenSshEnvironmentHelper, listWindowsOpenSshDirectories, resolveWindowsSshConfigIdentity, scanWindowsOpenSshHostKeys, testWindowsOpenSshEnvironment } from '../initiator/windows-openssh-runtime.ts'
import { loadHostSshProtocol } from '../../compat/ssh-packages.ts'
import { helperConfigCommitError, helperConfigReloadError, helperInstallUnexpectedError, managementHelperPreflight, validateManagementHelperRecord } from '../initiator/management-helper-install.ts'
import { HelperInstallError } from './helper-error.ts'
import { isRemoteNodePath } from '../ssh-diagnostics.ts'
import { SshEnvironmentError } from '../ssh-environment.ts'
import { loadWindowsInitiatorSelection } from './windows-initiator-selection.ts'
import { validManagementHost } from '../initiator/management-host-key-scan.ts'
import { RemoteOperationError, type ScannedHostKey } from './operations.ts'
import { CredentialError, type CredentialView } from './credentials.ts'
import { editManagementAccessKey, validateManagementAccessKey } from '../initiator/management-access-key.ts'
import { withWindowsKeyBootstrap, withWindowsPasswordBootstrap } from '../initiator/windows-access-key.ts'
import type { SshCall, SshSettingsCall, SshStateView } from '../personal-contract.ts'
import { toDeploymentManifest, type PersonalConfig, type PersonalEnvironment } from './config.ts'
import { parseSshConfigAliases } from './ssh-files.ts'
import { WindowsCredentialStore } from './windows-credentials.ts'
import { readWindowsUserSshConfig, recordWindowsKnownHost, renderWindowsSshConfig, windowsSshConfigLinked, windowsSshConfigText } from './windows-ssh-files.ts'
import { openWindowsPersonalFiles } from './windows-config-file.ts'
import { linkWindowsSshConfig } from './windows-config-link.ts'
import type { WslPersonalAccessKey, WslPersonalBrowse, WslPersonalInstallHelper, WslPersonalLinkPublish, WslPersonalLinkStatus, WslPersonalTest } from '../initiator/wsl-bridge-wire.ts'
import { WSL_BRIDGE_HELPER_SHA256 } from '../initiator/wsl-deployment.ts'
import { wslPersonalLinkProjectionDigest, type WslPersonalLinkProjectionRecord } from '../initiator/wsl-personal-link.ts'

const shifted = () => new ManifestError('personal-config-conflict', 'the effective SSH initiator configuration changed; reload and retry')
const deferred = () => new RemoteAdmissionError('remote-personal-unavailable', 'this personal operation has no backend for the selected Windows initiator')
const wslLinkFailed = (): ManifestError => new ManifestError('ssh-config-link-failed', 'the WSL personal SSH configuration could not be linked')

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

/** Resolve one user alias through the selected Windows backend without giving the wire any argv or path control. */
async function resolveWindowsAliasIdentity(
  generation: ReturnType<typeof captureWindowsManagement>, alias: string,
  operation: { readonly signal: AbortSignal; assertCurrent(): void },
): Promise<{ endpoint: { hostname: string; port: number; user: string }; fingerprint: string } | undefined> {
  const resolved = generation.initiator.kind === 'wsl'
    ? await generation.runtime.personalManagement?.resolveIdentity(alias, operation)
    : generation.initiator.kind === 'windows-openssh'
      ? await resolveWindowsSshConfigIdentity(alias)
      : undefined
  generation.assertCurrent()
  return resolved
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
const credentialMissing = (): RemoteAdmissionError =>
  new RemoteAdmissionError('credential-not-found', 'the SSH credential was not found')

/** Read the exact single managed known_hosts line without changing the opaque browse error policy. */
function readWindowsManagedKnownHost(environment: PersonalEnvironment, credentialRoot: string): string {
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
    return candidates[0]!
  } catch (error) {
    if (error instanceof RemoteAdmissionError || error instanceof ManifestError) throw error
    throw browseMaterialFailure()
  }
}

/** Access exact protected managed browse bytes once, guarantee key zeroing, and avoid creating proof-only base64 copies. */
function withWindowsManagedBrowseMaterial<T>(environment: PersonalEnvironment, credentialRoot: string, use: (key: Buffer, knownHost: string) => T, missingMaterial: () => RemoteAdmissionError = browseMaterialFailure): T {
  if (environment.credential.kind !== 'managed') throw browseMaterialFailure()
  let keyBytes: Buffer | undefined
  try {
    const knownHost = readWindowsManagedKnownHost(environment, credentialRoot)
    const id = environment.credential.accessKeyId ?? environment.credential.credentialId
    keyBytes = new WindowsCredentialStore(credentialRoot, undefined, undefined, false).readKey(id)
    if (keyBytes === undefined || keyBytes.length === 0) throw missingMaterial()
    return use(keyBytes, knownHost)
  } catch (error) {
    if (error instanceof RemoteAdmissionError || error instanceof ManifestError) throw error
    throw browseMaterialFailure()
  } finally {
    keyBytes?.fill(0)
  }
}

function readWindowsManagedBrowseMaterial(environment: PersonalEnvironment, credentialRoot: string, missingMaterial?: () => RemoteAdmissionError): WindowsManagedBrowseMaterial {
  return withWindowsManagedBrowseMaterial(environment, credentialRoot, (keyBytes, knownHost) => ({
    managed: { key: keyBytes.toString('base64'), knownHost },
    keyDigest: createHash('sha256').update(keyBytes).digest('hex'),
    knownHostDigest: createHash('sha256').update(knownHost, 'utf8').digest('hex'),
  }), missingMaterial)
}

function proveSameWindowsManagedBrowseMaterial(environment: PersonalEnvironment, credentialRoot: string, before: WindowsManagedBrowseMaterial, missingMaterial?: () => RemoteAdmissionError): void {
  const after = withWindowsManagedBrowseMaterial(environment, credentialRoot, (keyBytes, knownHost) => ({
    keyDigest: createHash('sha256').update(keyBytes).digest('hex'),
    knownHostDigest: createHash('sha256').update(knownHost, 'utf8').digest('hex'),
  }), missingMaterial)
  if (after.keyDigest !== before.keyDigest || after.knownHostDigest !== before.knownHostDigest) throw browseIdentityFailure()
}

async function withWindowsManagedMaterialOperation<T>(
  registry: MultiRootRegistry,
  generation: ReturnType<typeof captureWindowsManagement>,
  environment: PersonalEnvironment,
  credentialRoot: string,
  use: (operation: { readonly signal: AbortSignal; assertCurrent(): void }, managed: NonNullable<WslPersonalBrowse['managed']> | undefined) => Promise<T>,
  missingMaterial?: () => RemoteAdmissionError,
): Promise<T> {
  const material = environment.credential.kind === 'managed' ? readWindowsManagedBrowseMaterial(environment, credentialRoot, missingMaterial) : undefined
  generation.assertCurrent()
  return await withManagementOperation(registry, generation, async operation => {
    const boundOperation = material === undefined ? operation : {
      ...operation,
      assertCurrent: () => {
        operation.assertCurrent()
        proveSameWindowsManagedBrowseMaterial(environment, credentialRoot, material)
      },
    }
    try {
      return await use(boundOperation, material?.managed)
    } finally {
      if (material !== undefined) proveSameWindowsManagedBrowseMaterial(environment, credentialRoot, material)
    }
  })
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

export interface WindowsWslLinkProjection {
  readonly store: string
  readonly digest: string
  readonly configDigest: string
  readonly environmentIds: readonly string[]
  readonly targets?: WslPersonalLinkPublish['targets']
}

/** Project only currently managed key targets for the selected C guest; passwords and user aliases never cross the wire. */
export function readWindowsWslLinkProjection(
  config: PersonalConfig,
  paths: ReturnType<typeof requireWindowsPersonal>,
  initiator: NonNullable<MultiRootRegistry['remoteInitiator']>,
  publish: boolean,
): WindowsWslLinkProjection {
  try {
    const converted = toDeploymentManifest(config, paths.personalPath, initiator)
    const manifestEnvironments = new Map(converted.manifest.environments.map(environment => [environment.environmentId, environment]))
    const metadata = new Map(new WindowsCredentialStore(paths.credentialRoot, undefined, undefined, false).list().map(record => [record.id, record]))
    const records: WslPersonalLinkProjectionRecord[] = []
    const targets: { environmentId: string; key: string; knownHost: string }[] = []
    let aggregate = 0
    for (const environment of config.environments) {
      if (environment.credential.kind !== 'managed') continue
      const manifestEnvironment = manifestEnvironments.get(environment.environmentId)
      if (manifestEnvironment?.personalIdentity === undefined) throw wslLinkFailed()
      const original = metadata.get(environment.credential.credentialId)
      if (original === undefined) throw wslLinkFailed()
      if (original.kind === 'password' && environment.credential.accessKeyId === undefined) continue
      const keyId = environment.credential.accessKeyId ?? environment.credential.credentialId
      const selected = metadata.get(keyId)
      if (selected?.kind !== 'key') throw wslLinkFailed()
      if (environment.credential.accessKeyId !== undefined
        && (selected.purpose !== 'access-key' || selected.environmentId !== environment.environmentId)) throw wslLinkFailed()
      if (records.length >= 20) throw wslLinkFailed()
      withWindowsManagedBrowseMaterial(environment, paths.credentialRoot, (key, knownHost) => {
        aggregate += key.length + Buffer.byteLength(knownHost)
        if (key.length === 0 || key.length > 128 * 1024 || aggregate > 1024 * 1024) throw wslLinkFailed()
        records.push({
          environmentId: environment.environmentId,
          hostname: environment.endpoint.hostname,
          port: environment.endpoint.port,
          account: environment.endpoint.user,
          hostKey: environment.hostKey,
          credentialDigest: manifestEnvironment.personalIdentity!.credentialDigest,
          keyDigest: createHash('sha256').update(key).digest('hex'),
          knownHostDigest: createHash('sha256').update(knownHost).digest('hex'),
        })
        if (publish) targets.push({ environmentId: environment.environmentId, key: key.toString('base64'), knownHost })
      }, wslLinkFailed)
    }
    const store = createHash('sha256').update(JSON.stringify([
      primaryKey(paths.personalPath, 'win32'),
      primaryKey(paths.credentialRoot, 'win32'),
    ])).digest('hex')
    const digest = wslPersonalLinkProjectionDigest(records)
    return {
      store,
      digest,
      configDigest: converted.digest,
      environmentIds: records.map(record => record.environmentId),
      ...(publish ? { targets } : {}),
    }
  } catch (error) {
    if (error instanceof ManifestError && error.code === 'ssh-config-link-failed') throw error
    throw wslLinkFailed()
  }
}

export function assertWindowsWslLinkProjectionCurrent(
  paths: ReturnType<typeof requireWindowsPersonal>,
  initiator: NonNullable<MultiRootRegistry['remoteInitiator']>,
  captured: WindowsWslLinkProjection,
): void {
  const current = readWindowsWslLinkProjection(readWindowsPersonalConfig(paths.personalPath), paths, initiator, false)
  if (current.store !== captured.store || current.digest !== captured.digest || current.configDigest !== captured.configDigest) throw shifted()
}

const preInstallRevisionConflict = (): HelperInstallError =>
  new HelperInstallError('personal-config-conflict', 'The SSH configuration revision changed before installation.', {
    stage: 'config-commit', retryable: true, remediation: 'reload', registration: 'not-committed',
  })

const helperNodePathError = (): HelperInstallError =>
  new HelperInstallError('helper-node-path', 'The requested Node path is invalid.', {
    stage: 'host-preflight', retryable: false, remediation: 'node',
  })

const preExecutionCodes = new Set(['account-mismatch', 'host-key-mismatch', 'host-identity-unverifiable', 'environment-not-found', 'credential-not-found', 'remote-personal-unavailable'])
const definitelyPreExecutionCodes = new Set(['environment-not-found', 'remote-personal-unavailable'])

/** Install one verified Helper outside the management queue, then take the queue only for the protected CAS commit. */
async function installWindowsEnvironmentHelper(
  registry: MultiRootRegistry,
  primary: string | undefined,
  paths: ReturnType<typeof requireWindowsPersonal>,
  call: Extract<SshCall | SshSettingsCall, { endpoint: 'sshHelperInstall' }>,
): Promise<SshStateView> {
  const capability = registry.remotePersonalSshCapability
  const artifact = managementHelperPreflight(capability)
  if (call.nodePath !== undefined && !isRemoteNodePath(call.nodePath)) throw helperNodePathError()
  const generation = captureWindowsManagement(registry, paths)
  const authority = captureWindowsPersonalWrite(registry, paths)
  const config = readWindowsPersonalConfig(paths.personalPath)
  if (config.revision !== call.revision) throw preInstallRevisionConflict()
  const environment = config.environments.find(entry => entry.environmentId === call.environmentId)
  generation.assertCurrent()
  authority.assertCurrent()
  if (environment === undefined) throw new RemoteAdmissionError('environment-not-found', 'the SSH environment is not saved')

  if (generation.initiator.kind === 'windows-openssh') {
    try {
      if (capability?.status !== 'eligible') throw new Error('capability shifted')
      const { protocol } = await loadHostSshProtocol(capability)
      if (protocol.SSH_PROTOCOL_VERSION !== 3) throw new Error('unsupported protocol')
    } catch {
      throw new HelperInstallError('helper-host-artifact', 'The Host cannot read its dsh-ssh Helper artifact.', {
        stage: 'host-preflight', retryable: false, remediation: 'dependencies',
      })
    }
  }

  let didStart = false
  let installed: unknown
  try {
    if (generation.initiator.kind === 'windows-openssh') {
      const initiator = generation.initiator
      installed = await withManagementOperation(registry, generation, async operation => await installWindowsOpenSshEnvironmentHelper(config, environment, paths.credentialRoot, artifact, call.nodePath, {
        initiator, assertCurrent: operation.assertCurrent, signal: operation.signal,
        markRemoteStart: () => { didStart = true },
      }))
    } else {
      const management = generation.runtime.personalManagement
      if (management?.installHelper === undefined) throw deferred()
      installed = await withWindowsManagedMaterialOperation(registry, generation, environment, paths.credentialRoot, async (operation, managed) => {
        const input: WslPersonalInstallHelper = {
          environmentId: environment.environmentId,
          ...(call.nodePath === undefined ? {} : { nodePath: call.nodePath }),
          ...(managed === undefined ? {} : { managed }),
        }
        return await management.installHelper!(input, { ...operation, onRemoteStart: () => { didStart = true } })
      }, credentialMissing)
    }
  } catch (error) {
    if (error instanceof HelperInstallError) throw new HelperInstallError(error.code, error.message, error.details)
    if ((error instanceof RemoteAdmissionError || error instanceof ManifestError || error instanceof SshEnvironmentError)
      && (definitelyPreExecutionCodes.has(error.code) || (!didStart && preExecutionCodes.has(error.code)))) throw error
    if (didStart) throw helperInstallUnexpectedError()
    if (error instanceof RemoteAdmissionError || error instanceof ManifestError || error instanceof SshEnvironmentError) throw error
    throw helperInstallUnexpectedError()
  }

  const verified = validateManagementHelperRecord(installed, generation.initiator.kind === 'wsl'
    ? { sha256: WSL_BRIDGE_HELPER_SHA256 }
    : artifact)
  try {
    generation.assertCurrent()
    authority.assertCurrent()
    const currentArtifact = managementHelperPreflight(registry.remotePersonalSshCapability)
    if (currentArtifact.release !== artifact.release || currentArtifact.sha256 !== artifact.sha256) throw shifted()
  } catch (error) {
    throw helperConfigCommitError(error instanceof ManifestError && error.code === 'personal-config-conflict')
  }

  try {
    await enqueueWindowsManagement(async () => await commitWindowsPersonalConfig(authority, call.revision, current => {
      if (!current.environments.some(entry => entry.environmentId === environment.environmentId)) throw shifted()
      return {
        next: {
          ...current,
          environments: current.environments.map(entry => entry.environmentId === environment.environmentId
            ? { ...entry, helper: verified }
            : entry),
        },
        beforePublish: () => {
          generation.assertCurrent()
          const currentArtifact = managementHelperPreflight(registry.remotePersonalSshCapability)
          if (currentArtifact.release !== artifact.release || currentArtifact.sha256 !== artifact.sha256) throw shifted()
        },
      }
    }))
  } catch (error) {
    throw helperConfigCommitError(error instanceof ManifestError && error.code === 'personal-config-conflict')
  }

  try {
    return await state(registry, paths, primary)
  } catch {
    throw helperConfigReloadError()
  }
}

const accessKeyReconcile = (id: string): RemoteAdmissionError =>
  new RemoteAdmissionError('access-key-reconcile-required', `access-key install could not be reconciled; inspect the original host for key dsh-${id}`)

const accessKeyGenerationFailed = (): CredentialError =>
  new CredentialError('credential-generation-failed', 'the SSH access key could not be generated or validated')

function fixedAccessKeyError(error: unknown): Error {
  if (error instanceof RemoteAdmissionError || error instanceof ManifestError || error instanceof CredentialError
    || error instanceof RemoteOperationError || error instanceof SshEnvironmentError) return error
  return accessKeyGenerationFailed()
}

/** Install one generated access key through the exact already authorized B managed private key. */
async function installWindowsEnvironmentAccessKey(
  registry: MultiRootRegistry,
  primary: string | undefined,
  paths: ReturnType<typeof requireWindowsPersonal>,
  call: Extract<SshCall | SshSettingsCall, { endpoint: 'sshAccessKeyInstall' }>,
): Promise<SshStateView> {
  const generation = captureWindowsManagement(registry, paths)
  const cEdit = generation.initiator.kind === 'wsl' ? generation.runtime.personalManagement?.editAccessKey : undefined
  if (generation.initiator.kind === 'wsl' && cEdit === undefined) throw deferred()
  if (generation.initiator.kind !== 'windows-openssh' && generation.initiator.kind !== 'wsl') throw deferred()
  const authority = captureWindowsPersonalWrite(registry, paths)
  const initial = readWindowsPersonalConfig(paths.personalPath)
  const target = initial.environments.find(entry => entry.environmentId === call.environmentId)
  generation.assertCurrent()
  authority.assertCurrent()
  if (target === undefined) throw new RemoteAdmissionError('environment-not-found', 'the SSH environment is not saved')
  if (target.credential.kind !== 'managed') throw new RemoteAdmissionError('credential-kind-mismatch', 'access-key bootstrap applies to managed credentials only')
  if (initial.revision !== call.revision) throw shifted()
  if (target.credential.accessKeyId !== undefined) return await state(registry, paths, primary)

  const originalId = target.credential.credentialId
  const originalRecord = new WindowsCredentialStore(paths.credentialRoot, undefined, undefined, false).list().find(entry => entry.id === originalId)
  if (originalRecord === undefined) throw credentialMissing()
  if (originalRecord.kind !== 'key' && originalRecord.kind !== 'password') throw credentialMissing()

  let material: Buffer | undefined
  let generated: CredentialView | undefined
  let generatedKeyBytes: Buffer | undefined
  let generatedKeyDigest = ''
  let started = false
  let acknowledged = false
  let attached = false
  let rolledBack = false
  try {
    const knownHost = readWindowsManagedKnownHost(target, paths.credentialRoot)
    const originalStore = new WindowsCredentialStore(paths.credentialRoot, undefined, undefined, false)
    material = originalRecord.kind === 'key' ? originalStore.readKey(originalId) : originalStore.readPassword(originalId)
    if (material === undefined || material.length === 0) throw credentialMissing()
    if (originalRecord.kind === 'password' && (material.length > 4096 || !isUtf8(material) || material.includes(0) || material.includes(10) || material.includes(13))) {
      material.fill(0)
      material = undefined
      throw new RemoteAdmissionError('credential-kind-mismatch', 'the saved password cannot be used by the one-shot Askpass transport')
    }
    const managed = target.credential
    const sameAccessTarget = (entry: PersonalEnvironment): boolean => entry.environmentId === target.environmentId
      && entry.credential.kind === 'managed'
      && entry.credential.credentialId === managed.credentialId
      && entry.credential.accessKeyId === undefined
      && entry.identityId === target.identityId
      && entry.hostKey === target.hostKey
      && entry.platform === target.platform
      && entry.endpoint.hostname === target.endpoint.hostname
      && entry.endpoint.user === target.endpoint.user
      && entry.endpoint.port === target.endpoint.port
    const assertTarget = (): void => {
      authority.assertCurrent()
      generation.assertCurrent()
      if (!readWindowsPersonalConfig(paths.personalPath).environments.some(sameAccessTarget)) throw shifted()
      if (readWindowsManagedKnownHost(target, paths.credentialRoot) !== knownHost || material === undefined) throw shifted()
      const proofStore = new WindowsCredentialStore(paths.credentialRoot, undefined, undefined, false)
      const record = proofStore.list().find(entry => entry.id === originalId)
      const proof = originalRecord.kind === 'key' ? proofStore.readKey(originalId) : proofStore.readPassword(originalId)
      try {
        if (record === undefined || record.kind !== originalRecord.kind || proof === undefined || !proof.equals(material)) throw shifted()
      } finally {
        proof?.fill(0)
      }
    }

    const assertGeneratedStillStored = (): void => {
      const expected = generated
      if (expected === undefined || generatedKeyBytes === undefined) throw accessKeyGenerationFailed()
      const store = new WindowsCredentialStore(paths.credentialRoot, undefined, undefined, false)
      const record = store.list().find(entry => entry.id === expected.id)
      if (record === undefined || record.kind !== 'key' || record.label !== expected.label
        || record.purpose !== 'access-key' || record.environmentId !== target.environmentId
        || record.publicKey !== expected.publicKey || record.fingerprint !== expected.fingerprint) throw shifted()
      const proof = store.readKey(expected.id)
      try {
        if (proof === undefined) throw shifted()
        const digest = createHash('sha256').update(proof).update('\0', 'utf8').update(expected.publicKey ?? '', 'utf8').digest('hex')
        if (digest !== generatedKeyDigest || !proof.equals(generatedKeyBytes)) throw shifted()
      } finally {
        proof?.fill(0)
      }
    }

    const cleanupGeneratedLocal = async (): Promise<void> => {
      if (generated === undefined) return
      const id = generated.id
      await enqueueWindowsManagement(async () => await mutateWindowsLocalCredentials(authority, async (store, inUse) => {
        await store.remove(id, inUse)
      }, false))
    }

    async function editOriginal(
      key: { id: string; publicKey: string },
      action: 'install' | 'remove',
      markStart?: () => void,
    ): Promise<void> {
      assertTarget()
      if (generation.initiator.kind === 'wsl') {
        await withManagementOperation(registry, generation, async operation => {
          assertTarget()
          operation.assertCurrent()
          const auth: WslPersonalAccessKey['auth'] = originalRecord!.kind === 'key'
            ? { kind: 'key', key: material!.toString('base64') }
            : { kind: 'password', secret: material!.toString('base64') }
          assertTarget()
          operation.assertCurrent()
          await cEdit!({
            environmentId: target!.environmentId,
            action,
            accessKey: key,
            knownHost,
            auth,
          }, {
            ...operation,
            assertCurrent: () => {
              operation.assertCurrent()
              assertTarget()
            },
            ...(markStart === undefined ? {} : { onRemoteStart: markStart }),
          })
        })
        return
      }
      const use = async (exec: Parameters<typeof editManagementAccessKey>[0], argv: readonly string[]): Promise<void> => {
        assertTarget()
        await editManagementAccessKey(exec, argv, key, action)
      }
      const bootstrapTarget = { environment: target!, knownHost, credentialRoot: paths.credentialRoot }
      if (originalRecord!.kind === 'key') {
        await withWindowsKeyBootstrap({ ...bootstrapTarget, privateKey: material! }, assertTarget, use, markStart)
      } else {
        await withWindowsPasswordBootstrap({ ...bootstrapTarget, password: material! }, assertTarget, use, markStart)
      }
    }

    let remoteFailure: unknown
    try {
      generated = await enqueueWindowsManagement(async () => await mutateWindowsLocalCredentials(authority, async store => {
        assertTarget()
        if (readWindowsPersonalConfig(paths.personalPath).revision !== call.revision) throw shifted()
        return await store.generate(`env-${target.environmentId}`, { purpose: 'access-key', environmentId: target.environmentId })
      }, false))
      assertTarget()
      if (generated.publicKey === undefined) throw accessKeyGenerationFailed()
      validateManagementAccessKey(generated.publicKey, generated.id)
      const store = new WindowsCredentialStore(paths.credentialRoot, undefined, undefined, false)
      const keyBytes = store.readKey(generated.id)
      if (keyBytes === undefined || keyBytes.length === 0) throw accessKeyGenerationFailed()
      generatedKeyBytes = keyBytes
      generatedKeyDigest = createHash('sha256').update(keyBytes).update('\0', 'utf8').update(generated.publicKey, 'utf8').digest('hex')
      assertGeneratedStillStored()

      if (generated.publicKey === undefined) throw accessKeyGenerationFailed()
      const markRemoteStart = (): void => {
        if (generated !== undefined) assertGeneratedStillStored()
        started = true
      }
      await editOriginal({ id: generated.id, publicKey: generated.publicKey }, 'install', markRemoteStart)
      acknowledged = true
    } catch (error) {
      remoteFailure = error
    }
    if (remoteFailure !== undefined) {
      if (started && generated !== undefined) throw accessKeyReconcile(generated.id)
      if (!started && generated !== undefined) {
        try {
          await cleanupGeneratedLocal()
        } catch (cleanupError) {
          throw fixedAccessKeyError(cleanupError)
        }
      }
      throw fixedAccessKeyError(remoteFailure)
    }
    if (!acknowledged || generated === undefined || generated.publicKey === undefined) throw accessKeyGenerationFailed()

    const key = generated
    let publicationAttempted = false
    const attachOnce = async (revision: number): Promise<void> => {
      await commitWindowsPersonalConfig(authority, revision, current => {
        assertTarget()
        assertGeneratedStillStored()
        const same = current.environments.find(sameAccessTarget)
        if (same === undefined || same.credential.kind !== 'managed') throw shifted()
        const next = {
          ...current,
          environments: current.environments.map(entry => entry !== same ? entry : {
            ...entry,
            credential: { kind: 'managed' as const, credentialId: same.credential.kind === 'managed' ? same.credential.credentialId : originalId, accessKeyId: key.id },
          }),
        }
        return {
          next,
          beforePublish: () => {
            assertTarget()
            assertGeneratedStillStored()
            publicationAttempted = true
          },
          afterPublish: async () => {
            renderWindowsSshConfig(next, paths.credentialRoot)
          },
        }
      })
    }

    let attachFailure: unknown
    try {
      await enqueueWindowsManagement(async () => {
        try {
          await attachOnce(call.revision)
        } catch (error) {
          if (!(error instanceof ManifestError) || error.code !== 'personal-config-conflict' || publicationAttempted) throw error
          const current = readWindowsPersonalConfig(paths.personalPath)
          let retryable = current.revision !== call.revision
          try {
            assertTarget()
          } catch {
            retryable = false
          }
          if (current.environments.some(entry => entry.credential.kind === 'managed' && entry.credential.accessKeyId === key.id)
            || !current.environments.some(sameAccessTarget)) retryable = false
          if (!retryable) throw error
          await attachOnce(current.revision)
        }
      })
      attached = true
    } catch (error) {
      attachFailure = error
    }

    if (attachFailure !== undefined) {
      let referenced = false
      try {
        referenced = readWindowsPersonalConfig(paths.personalPath).environments.some(entry =>
          entry.credential.kind === 'managed' && entry.credential.accessKeyId === key.id)
      } catch {
        throw accessKeyReconcile(key.id)
      }
      if (referenced) {
        attached = true
        throw shifted()
      }
      if (publicationAttempted) throw accessKeyReconcile(key.id)
      if (acknowledged) {
        try {
          assertTarget()
          await editOriginal({ id: key.id, publicKey: key.publicKey! }, 'remove')
          rolledBack = true
        } catch {
          rolledBack = false
        }
      }
      if (!rolledBack) throw accessKeyReconcile(key.id)
      await cleanupGeneratedLocal()
      throw fixedAccessKeyError(attachFailure)
    }

    if (!attached) throw shifted()
    try {
      return await state(registry, paths, primary)
    } catch {
      throw shifted()
    }
  } catch (error) {
    throw fixedAccessKeyError(error)
  } finally {
    material?.fill(0)
    generatedKeyBytes?.fill(0)
  }
}

/** Local metadata is independent of tool admission; linked status only probes the selected backend locally. */
async function state(registry: MultiRootRegistry, paths: ReturnType<typeof requireWindowsPersonal>, primary: string | undefined): Promise<SshStateView> {
  const config = readWindowsPersonalConfig(paths.personalPath)
  const key = primary === undefined ? undefined : primaryKey(primary)
  const credentials = new WindowsCredentialStore(paths.credentialRoot).list()
  const initiator = registry.remoteInitiator
  let linked = false
  if (initiator?.kind === 'windows-openssh') {
    const runtime = registry.remoteWindowsOpenSshInitiatorRuntime
    const proof = runtime !== undefined ? registry.remoteWindowsPersonalManagementDigest : undefined
    linked = proof !== undefined && windowsSshConfigLinked(paths.credentialRoot) && initiator === registry.remoteInitiator
      && runtime === registry.remoteWindowsOpenSshInitiatorRuntime && proof === registry.remoteWindowsPersonalManagementDigest
  } else if (initiator?.kind === 'wsl') {
    try {
      const generation = captureWindowsManagement(registry, paths)
      if (generation.initiator.kind !== 'wsl') throw deferred()
      const management = generation.runtime.personalManagement
      if (management?.linkStatus === undefined) throw deferred()
      const authority = captureWindowsPersonalWrite(registry, paths)
      const captured = readWindowsWslLinkProjection(config, paths, generation.initiator, false)
      const input: WslPersonalLinkStatus = {
        store: captured.store,
        digest: captured.digest,
        environmentIds: [...captured.environmentIds],
      }
      linked = await withManagementOperation(registry, generation, async operation => {
        const boundOperation = {
          signal: operation.signal,
          assertCurrent: () => {
            operation.assertCurrent()
            authority.assertCurrent()
            assertWindowsWslLinkProjectionCurrent(paths, generation.initiator, captured)
          },
        }
        boundOperation.assertCurrent()
        const result = await management.linkStatus!(input, boundOperation)
        boundOperation.assertCurrent()
        return result
      })
    } catch {
      linked = false
    }
  }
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
    case 'sshState': return await state(registry, paths, primary)
    case 'sshHostKeyScan': {
      if (call.alias === undefined && (!validManagementHost(call.hostname ?? '') || !Number.isInteger(call.port) || call.port < 1 || call.port > 65535)) {
        throw new RemoteAdmissionError('host-key-scan-failed', 'OpenSSH could not obtain a usable SSH host key')
      }
      const generation = captureWindowsManagement(registry, paths)
      const selectionRevision = loadWindowsInitiatorSelection(paths.personalPath).revision
      const facts = { initiator: generation.initiator, selectionRevision, paths }
      return await withManagementOperation(registry, generation, async operation => {
        generation.assertCurrent()
        let hostname: string
        let port: number
        let user: string | undefined
        let scanned: readonly ScannedHostKey[] | undefined
        if (call.alias !== undefined) {
          const resolved = await resolveWindowsAliasIdentity(generation, call.alias, operation)
          if (resolved === undefined) throw new RemoteAdmissionError('remote-personal-unavailable', 'the current Windows SSH personal management backend is unavailable')
          hostname = resolved.endpoint.hostname
          port = resolved.endpoint.port
          user = resolved.endpoint.user
          scanned = [{ type: 'known-hosts', fingerprint: resolved.fingerprint, line: '' }]
        } else {
          hostname = call.hostname ?? ''
          port = call.port
          scanned = generation.initiator.kind === 'windows-openssh'
            ? await scanWindowsOpenSshHostKeys(hostname, port, operation.signal)
            : generation.initiator.kind === 'wsl'
              ? await generation.runtime.personalManagement?.scanHostKeys(hostname, port, operation)
              : undefined
          if (scanned === undefined) throw new RemoteAdmissionError('remote-personal-unavailable', 'the current Windows SSH personal management backend is unavailable')
        }
        generation.assertCurrent()
        const token = registry.windowsScanTokens.remember({
          initiator: facts.initiator,
          selectionRevision: facts.selectionRevision,
          paths: facts.paths,
          hostname,
          port,
          ...(call.alias === undefined ? {} : { alias: call.alias, ...(user === undefined ? {} : { user }) }),
          keys: scanned,
        })
        generation.assertCurrent()
        return {
          token,
          keys: scanned.map(({ type, fingerprint }) => ({ type, fingerprint })),
          ...(call.alias === undefined ? {} : { endpoint: { hostname, port, user: user ?? '' } }),
        }
      })
    }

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
      const config = readWindowsPersonalConfig(paths.personalPath)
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
      return await withWindowsManagedMaterialOperation(registry, generation, environment, paths.credentialRoot, async (operation, managed) => {
        const input: WslPersonalBrowse = {
          environmentId: environment.environmentId,
          ...(call.path === undefined ? {} : { path: call.path }),
          ...(managed === undefined ? {} : { managed }),
        }
        return await management.listDirectories(input, operation)
      })
    }
    case 'sshBindingSave':
    case 'sshBindingRemove': {
      if (primary === undefined) throw new RemoteAdmissionError('panel/bad-request', 'a Workspace binding requires a live session')
      if (call.endpoint === 'sshBindingSave') {
        try {
          checkRemotePath(call.binding.path)
        } catch {
          throw new RemoteAdmissionError('workspace-invalid', 'the remote Root must be a normalized absolute POSIX path')
        }
      }
      const authority = captureWindowsPersonalWrite(registry, paths)
      return await enqueueWindowsManagement(async () => {
        await commitWindowsPersonalConfig(authority, call.revision, current => editWindowsBinding(current, primary, call))
        return await state(registry, paths, primary)
      })
    }
    case 'sshHelperInstall':
      return await installWindowsEnvironmentHelper(registry, primary, paths, call)
    case 'sshAccessKeyInstall':
      return await installWindowsEnvironmentAccessKey(registry, primary, paths, call)
    case 'sshEnvironmentTest': {
      const generation = captureWindowsManagement(registry, paths)
      const config = readWindowsPersonalConfig(paths.personalPath)
      const environment = config.environments.find(entry => entry.environmentId === call.environmentId)
      generation.assertCurrent()
      if (environment === undefined) throw new RemoteAdmissionError('environment-not-found', 'the SSH environment is not saved')
      if (generation.initiator.kind === 'windows-openssh') {
        const initiator = generation.initiator
        return await withManagementOperation(registry, generation, async operation =>
          await testWindowsOpenSshEnvironment(config, environment, paths.credentialRoot, {
            initiator, assertCurrent: operation.assertCurrent, signal: operation.signal,
          }))
      }
      const management = generation.runtime.personalManagement
      if (management?.testConnection === undefined) throw deferred()
      return await withWindowsManagedMaterialOperation(registry, generation, environment, paths.credentialRoot, async (operation, managed) => {
        const input: WslPersonalTest = {
          environmentId: environment.environmentId,
          ...(managed === undefined ? {} : { managed }),
        }
        return await management.testConnection(input, operation)
      }, credentialMissing)
    }
    case 'sshEnvironmentSave': {
      const generation = captureWindowsManagement(registry, paths)
      const authority = captureWindowsPersonalWrite(registry, paths)
      const selectionRevision = loadWindowsInitiatorSelection(paths.personalPath).revision
      const facts = { initiator: generation.initiator, selectionRevision, paths }
      return await enqueueWindowsManagement(async () => {
        generation.assertCurrent()
        authority.assertCurrent()
        const current = readWindowsPersonalConfig(paths.personalPath)
        validateWindowsEnvironmentIntent(current, call)
        const draft = windowsEnvironmentDraft(call)
        const mayReuse = sameWindowsRequestIdentity(
          current.environments.find(environment => environment.environmentId === draft.environmentId), draft,
        ) && current.environments.find(environment => environment.environmentId === draft.environmentId)?.hostKey === call.fingerprint
        requireWindowsHelperForExec(current.environments, draft, call.fingerprint)
        if (call.hostKeyToken === undefined && !mayReuse) {
          throw new RemoteAdmissionError('host-key-token-required', 'confirm a new host key scan when the SSH identity changes')
        }
        if (draft.credential.kind === 'ssh-config') {
          const alias = draft.credential.alias
          const resolved = await withManagementOperation(registry, generation, async operation =>
            await resolveWindowsAliasIdentity(generation, alias, operation))
          if (resolved === undefined) throw new RemoteAdmissionError('remote-personal-unavailable', 'the current Windows SSH personal management backend is unavailable')
          generation.assertCurrent()
          authority.assertCurrent()
          if (resolved.fingerprint !== call.fingerprint) {
            throw new RemoteAdmissionError('host-key-mismatch', 'the confirmed fingerprint does not match the SSH alias')
          }
          if (call.hostKeyToken === undefined
            && (resolved.endpoint.hostname !== draft.endpoint.hostname || resolved.endpoint.port !== draft.endpoint.port || resolved.endpoint.user !== draft.endpoint.user)) {
            throw new RemoteAdmissionError('host-key-mismatch', 'the saved target no longer matches the SSH alias')
          }
          draft.endpoint = resolved.endpoint
        }
        if (call.hostKeyToken !== undefined) {
          registry.windowsScanTokens.peek(call.hostKeyToken, facts, {
            hostname: draft.endpoint.hostname,
            port: draft.endpoint.port,
            ...(draft.credential.kind === 'ssh-config' ? { alias: draft.credential.alias, user: draft.endpoint.user } : {}),
            fingerprint: call.fingerprint,
          })
        }
        await commitWindowsPersonalConfig(authority, call.revision, config => {
          const built = buildWindowsEnvironmentSave(config, call, draft, paths.credentialRoot)
          return {
            next: built.next,
            beforePublish: () => {
              generation.assertCurrent()
              const lines = call.hostKeyToken === undefined ? undefined : registry.windowsScanTokens.consume(call.hostKeyToken, facts, {
                hostname: draft.endpoint.hostname,
                port: draft.endpoint.port,
                ...(draft.credential.kind === 'ssh-config' ? { alias: draft.credential.alias, user: draft.endpoint.user } : {}),
                fingerprint: call.fingerprint,
              })
              if (draft.credential.kind === 'managed' && lines !== undefined) {
                recordWindowsKnownHost(paths.credentialRoot, draft.endpoint.hostname, draft.endpoint.port, lines)
              }
              if (draft.credential.kind === 'managed' || built.previous?.credential.kind === 'managed') {
                renderWindowsSshConfig(built.next, paths.credentialRoot)
              }
            },
          }
        })
        return await state(registry, paths, primary)
      })
    }
    case 'sshEnvironmentRemove': {
      const authority = captureWindowsPersonalWrite(registry, paths)
      return await enqueueWindowsManagement(async () => {
        await commitWindowsPersonalConfig(authority, call.revision, current => editWindowsEnvironmentRemoval(current, call.environmentId, paths))
        return await state(registry, paths, primary)
      })
    }
    case 'sshConfigLink': {
      const generation = captureWindowsManagement(registry, paths)
      const authority = captureWindowsPersonalWrite(registry, paths)
      if (generation.initiator.kind === 'windows-openssh') {
        return await enqueueWindowsManagement(async () => {
          await withWindowsManagementLock(paths.personalPath, false, async () => {
            authority.assertCurrent()
            const config = readWindowsPersonalConfig(paths.personalPath)
            generation.assertCurrent()
            linkWindowsSshConfig(paths.credentialRoot, windowsSshConfigText(config, paths.credentialRoot), () => {
              authority.assertCurrent()
              generation.assertCurrent()
            })
          })
          return await state(registry, paths, primary)
        })
      }
      if (generation.initiator.kind !== 'wsl') throw deferred()
      const management = generation.runtime.personalManagement
      if (management?.publishLink === undefined || management.linkStatus === undefined) throw deferred()
      return await enqueueWindowsManagement(async () => {
        await withWindowsManagementLock(paths.personalPath, false, async () => {
          authority.assertCurrent()
          generation.assertCurrent()
          const config = readWindowsPersonalConfig(paths.personalPath)
          const captured = readWindowsWslLinkProjection(config, paths, generation.initiator, true)
          const input: WslPersonalLinkPublish = {
            store: captured.store,
            digest: captured.digest,
            targets: [...captured.targets!],
          }
          await withManagementOperation(registry, generation, async operation => {
            const boundOperation = {
              signal: operation.signal,
              assertCurrent: () => {
                operation.assertCurrent()
                authority.assertCurrent()
                assertWindowsWslLinkProjectionCurrent(paths, generation.initiator, captured)
              },
            }
            boundOperation.assertCurrent()
            await management.publishLink!(input, boundOperation)
            boundOperation.assertCurrent()
          })
        })
        return await state(registry, paths, primary)
      })
    }
    case 'sshCredentialGenerate':
    case 'sshCredentialImport':
    case 'sshCredentialPassword':
    case 'sshCredentialRemove': {
      const authority = captureWindowsPersonalWrite(registry, paths)
      return await enqueueWindowsManagement(async () => {
        await mutateWindowsLocalCredentials(authority, async (store, inUse) => {
          switch (call.endpoint) {
            case 'sshCredentialGenerate':
              await store.generate(call.label)
              break
            case 'sshCredentialImport': {
              await store.importKey(call.label, call.privateKey, call.passphrase === '' ? undefined : call.passphrase)
              break
            }
            case 'sshCredentialPassword':
              await store.savePassword(call.label, call.password)
              break
            case 'sshCredentialRemove':
              await store.remove(call.id, inUse)
              break
          }
        }, call.endpoint !== 'sshCredentialRemove')
        return await state(registry, paths, primary)
      })
    }
    default: throw deferred()
  }
}
