/** Host-side one-shot host-key scan tokens for Windows personal environment save. */
import { randomBytes, randomUUID } from 'node:crypto'
import type { MultiRootRegistry } from '../../registry.ts'
import { RemoteAdmissionError } from '../contract.ts'
import type { WindowsInitiatorIdentity } from '../initiator/identity.ts'
import type { ScannedHostKey } from './operations.ts'
import type { PersonalConfig, PersonalEnvironment } from './config.ts'
import type { SshCall } from '../personal-contract.ts'
import { WindowsCredentialStore } from './windows-credentials.ts'
import type { WindowsPersonalPaths } from './windows-management-config.ts'

const TTL_MS = 60_000
const LIMIT = 64

export interface WindowsScanTokenFacts {
  readonly initiator: Readonly<WindowsInitiatorIdentity>
  readonly selectionRevision: number
  readonly paths: WindowsPersonalPaths
}

interface Entry extends WindowsScanTokenFacts {
  readonly hostname: string
  readonly port: number
  readonly alias?: string
  readonly user?: string
  readonly keys: readonly ScannedHostKey[]
  readonly expiresAt: number
}

const expired = (): never => {
  throw new RemoteAdmissionError('host-key-token-expired', 'the host key verification expired; scan the host again')
}

export class WindowsScanTokens {
  private readonly entries = new Map<string, Entry>()

  remember(input: Omit<Entry, 'expiresAt'>): string {
    this.prune()
    if (this.entries.size >= LIMIT) throw new RemoteAdmissionError('host-key-scan-failed', 'too many outstanding host key scans')
    const token = randomBytes(16).toString('hex')
    this.entries.set(token, { ...input, expiresAt: Date.now() + TTL_MS })
    return token
  }

  /** Validate a token without consuming it; publication still consumes it after the CAS proof. */
  peek(
    token: string,
    facts: WindowsScanTokenFacts,
    match: { readonly hostname: string; readonly port: number; readonly alias?: string; readonly user?: string; readonly fingerprint: string },
  ): void {
    this.checked(token, facts, match)
  }

  consume(
    token: string,
    facts: WindowsScanTokenFacts,
    match: { readonly hostname: string; readonly port: number; readonly alias?: string; readonly user?: string; readonly fingerprint: string },
  ): readonly string[] {
    const lines = this.checked(token, facts, match)
    this.entries.delete(token)
    return lines
  }

  private checked(
    token: string,
    facts: WindowsScanTokenFacts,
    match: { readonly hostname: string; readonly port: number; readonly alias?: string; readonly user?: string; readonly fingerprint: string },
  ): readonly string[] {
    this.prune()
    const entry = this.entries.get(token)
    if (entry === undefined) expired()
    if (entry!.initiator !== facts.initiator || entry!.selectionRevision !== facts.selectionRevision
      || entry!.paths.personalPath !== facts.paths.personalPath || entry!.paths.credentialRoot !== facts.paths.credentialRoot) {
      this.entries.delete(token)
      throw new RemoteAdmissionError('personal-config-conflict', 'the Windows SSH management store or initiator changed; reload and retry')
    }
    const mismatch = (): never => {
      throw new RemoteAdmissionError('host-key-mismatch', 'the verified host key does not match the requested SSH environment')
    }
    if (entry!.hostname !== match.hostname || entry!.port !== match.port
      || entry!.alias !== match.alias || entry!.user !== match.user) mismatch()
    const keys = entry!.keys.filter(key => key.fingerprint === match.fingerprint)
    if (keys.length === 0) mismatch()
    return keys.map(key => key.line)
  }

  private prune(): void {
    const now = Date.now()
    for (const [token, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(token)
  }
}

const tokenStores = new WeakMap<MultiRootRegistry, WindowsScanTokens>()

export function windowsScanTokensFor(registry: MultiRootRegistry): WindowsScanTokens {
  const existing = tokenStores.get(registry)
  if (existing !== undefined) return existing
  const created = new WindowsScanTokens()
  tokenStores.set(registry, created)
  return created
}


type SaveCall = Omit<Extract<SshCall, { endpoint: 'sshEnvironmentSave' }>, 'sessionId'>
export type WindowsEnvironmentDraft = SaveCall['environment']

/** Clone the wire draft and drop client-supplied transplant material before any validation or I/O. */
export function windowsEnvironmentDraft(call: SaveCall): WindowsEnvironmentDraft {
  const draft = JSON.parse(JSON.stringify(call.environment)) as WindowsEnvironmentDraft
  if (draft.credential.kind === 'managed') {
    draft.credential = { kind: 'managed', credentialId: draft.credential.credentialId }
  }
  return draft
}

export function validateWindowsEnvironmentIntent(config: PersonalConfig, call: SaveCall): PersonalEnvironment | undefined {
  const previous = config.environments.find(environment => environment.environmentId === call.environment.environmentId)
  if (call.intent === 'create' && previous !== undefined) {
    throw new RemoteAdmissionError('environment-id-conflict', 'an SSH connection with this ID already exists')
  }
  if (call.intent === 'update' && previous === undefined) {
    throw new RemoteAdmissionError('environment-not-found', 'the SSH connection to edit no longer exists')
  }
  if (config.revision !== call.revision) {
    throw new RemoteAdmissionError('personal-config-conflict', 'the personal config revision changed; reload and retry')
  }
  return previous
}

const sameEndpoint = (left: PersonalEnvironment['endpoint'], right: PersonalEnvironment['endpoint']): boolean =>
  left.hostname === right.hostname && left.port === right.port && left.user === right.user

const sameOriginalCredential = (stored: PersonalEnvironment['credential'], draft: WindowsEnvironmentDraft['credential']): boolean =>
  draft.kind === 'managed'
    ? stored.kind === 'managed' && stored.credentialId === draft.credentialId
    : stored.kind === 'ssh-config' && stored.alias === draft.alias

/** Request-time identity reuse decides only whether an update may omit a fresh scan token. */
export function sameWindowsRequestIdentity(previous: PersonalEnvironment | undefined, draft: WindowsEnvironmentDraft): boolean {
  return previous !== undefined && previous.platform === draft.platform
    && sameEndpoint(previous.endpoint, draft.endpoint)
    && sameOriginalCredential(previous.credential, draft.credential)
}

/** Windows preserves a Helper only when target, account, custody kind, platform and confirmed host key all match. */
export function preservedWindowsHelper(environments: readonly PersonalEnvironment[], draft: WindowsEnvironmentDraft, hostKey: string): PersonalEnvironment['helper'] {
  const found = environments.find(environment => environment.environmentId === draft.environmentId)
  if (found === undefined) return null
  const compatible = found.platform === draft.platform
    && sameEndpoint(found.endpoint, draft.endpoint)
    && found.credential.kind === draft.credential.kind
    && found.hostKey === hostKey
  return compatible ? found.helper : null
}

export function requireWindowsHelperForExec(environments: readonly PersonalEnvironment[], draft: WindowsEnvironmentDraft, hostKey: string): void {
  if (draft.exec !== undefined && preservedWindowsHelper(environments, draft, hostKey) === null) {
    throw new RemoteAdmissionError('exec-requires-helper', 'exec requires an installed remote helper; save without exec, install the helper, then enable it')
  }
}

/** Build the durable environment edit under the outer management lock; all network identity I/O has already happened. */
export function buildWindowsEnvironmentSave(
  config: PersonalConfig, call: SaveCall, draft: WindowsEnvironmentDraft, credentialRoot: string,
): { readonly next: PersonalConfig; readonly previous: PersonalEnvironment | undefined; readonly environment: PersonalEnvironment } {
  const previous = validateWindowsEnvironmentIntent(config, call)
  const helper = preservedWindowsHelper(config.environments, draft, call.fingerprint)
  requireWindowsHelperForExec(config.environments, draft, call.fingerprint)
  let credential: PersonalEnvironment['credential']
  if (draft.credential.kind === 'managed') {
    const records = new WindowsCredentialStore(credentialRoot, undefined, undefined, false).list()
    const managedDraft = draft.credential
    if (!records.some(record => record.id === managedDraft.credentialId)) {
      throw new RemoteAdmissionError('credential-not-found', 'the SSH credential was not found')
    }
    let accessKeyId: string | undefined
    if (previous?.credential.kind === 'managed'
      && previous.credential.credentialId === managedDraft.credentialId
      && sameEndpoint(previous.endpoint, draft.endpoint)
      && previous.hostKey === call.fingerprint
      && previous.credential.accessKeyId !== undefined) {
      const priorAccessKeyId = previous.credential.accessKeyId
      const accessRecord = records.find(record => record.id === priorAccessKeyId)
      if (accessRecord?.purpose === 'access-key' && accessRecord.environmentId === draft.environmentId) accessKeyId = priorAccessKeyId
    }
    credential = { kind: 'managed', credentialId: managedDraft.credentialId, ...(accessKeyId === undefined ? {} : { accessKeyId }) }
  } else {
    credential = { kind: 'ssh-config', alias: draft.credential.alias }
  }
  const sameStoredIdentity = previous !== undefined && previous.platform === draft.platform
    && sameEndpoint(previous.endpoint, draft.endpoint)
    && sameOriginalCredential(previous.credential, draft.credential)
    && previous.hostKey === call.fingerprint
  const identityId = sameStoredIdentity ? previous.identityId : randomUUID()
  const environment: PersonalEnvironment = {
    ...draft,
    credential,
    hostKey: call.fingerprint,
    helper,
    ...(identityId === undefined ? {} : { identityId }),
  }
  return {
    previous,
    environment,
    next: {
      ...config,
      environments: [...config.environments.filter(entry => entry.environmentId !== draft.environmentId), environment],
    },
  }
}
