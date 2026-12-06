/** Durable Windows personal configuration edits under the W5 management transaction lease. */
import { randomUUID } from 'node:crypto'
import { posix, win32 } from 'node:path'
import type { MultiRootRegistry } from '../../registry.ts'
import { primaryKey } from '../../roots.ts'
import { RemoteAdmissionError } from '../contract.ts'
import { ManifestError, type RemoteBinding } from '../manifest.ts'
import type { SshCall } from '../personal-contract.ts'
import { loadPersonalConfig, savePersonalConfig, type PersonalConfig } from './config.ts'
import { renderWindowsSshConfig } from './windows-ssh-files.ts'
import { WindowsCredentialStore } from './windows-credentials.ts'
import { unlockWindowsPrivateKey } from '../initiator/windows-key-unlock.ts'
import { loadWindowsInitiatorSelection } from './windows-initiator-selection.ts'
import { openWindowsPersonalFiles } from './windows-config-file.ts'
import { withWindowsManagementLock } from './windows-management-lock.ts'

export interface WindowsPersonalPaths {
  readonly personalPath: string
  readonly credentialRoot: string
}

export function requireWindowsPersonal(registry: MultiRootRegistry): WindowsPersonalPaths {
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

/** Read the protected Windows personal configuration without exposing OS or parser detail. */
export function readWindowsPersonalConfig(personalPath: string): PersonalConfig {
  try {
    return loadPersonalConfig(personalPath)
  } catch (error) {
    if (error instanceof ManifestError) throw new ManifestError(error.code, 'the protected Windows SSH configuration could not be read', error.diagnostic === undefined ? undefined : { diagnostic: error.diagnostic })
    throw new ManifestError('manifest-unreadable', 'the protected Windows SSH configuration could not be read')
  }
}

const readSelection = (personalPath: string): ReturnType<typeof loadWindowsInitiatorSelection> => {
  try {
    return loadWindowsInitiatorSelection(personalPath)
  } catch (error) {
    if (error instanceof ManifestError) throw new ManifestError(error.code, 'the protected Windows SSH initiator selection could not be read', error.diagnostic === undefined ? undefined : { diagnostic: error.diagnostic })
    throw new ManifestError('manifest-unreadable', 'the protected Windows SSH initiator selection could not be read')
  }
}

const sameSelection = (left: ReturnType<typeof loadWindowsInitiatorSelection>['selection'], right: ReturnType<typeof loadWindowsInitiatorSelection>['selection']): boolean => {
  if (left === null || right === null) return left === right
  return left.kind === right.kind && (left.kind !== 'wsl' || right.kind === 'wsl' && left.distribution === right.distribution)
}

/** Capture the exact initiator generation and sidecar revision a management transaction is allowed to commit against. */
export function captureWindowsPersonalWrite(registry: MultiRootRegistry, paths: WindowsPersonalPaths): {
  readonly registry: MultiRootRegistry
  readonly paths: WindowsPersonalPaths
  readonly initiator: MultiRootRegistry['remoteInitiator']
  readonly assertCurrent: () => void
} {
  const initiator = registry.remoteInitiator
  const stored = readSelection(paths.personalPath)
  const authority = {
    registry, paths, initiator,
    assertCurrent() {
      if (!registry.remoteEnabled || registry.remoteMode !== 'personal'
        || registry.remotePersonalPath !== paths.personalPath || registry.remoteCredentialRoot !== paths.credentialRoot
        || registry.remoteInitiator !== initiator) {
        throw new ManifestError('personal-config-conflict', 'the Windows SSH management store or initiator changed; reload and retry')
      }
      const current = readSelection(paths.personalPath)
      if (current.revision !== stored.revision || !sameSelection(current.selection, stored.selection)) {
        throw new ManifestError('personal-config-conflict', 'the Windows SSH management store or initiator changed; reload and retry')
      }
    },
  }
  authority.assertCurrent()
  return authority
}

/** Mutate only local credential custody under the protected management lease; this never edits environments or refreshes admission. */
export async function mutateWindowsLocalCredentials<T>(
  authority: ReturnType<typeof captureWindowsPersonalWrite>,
  use: (store: WindowsCredentialStore, inUse: (id: string) => boolean) => Promise<T>,
  initialize = true,
): Promise<T> {
  // A management mutation is a write: it owns the same first-write bootstrap as
  // any other personal-store write (createParent=true; only a missing directory
  // is created, inside the already-existing shared parent).
  return await withWindowsManagementLock(authority.paths.personalPath, true, async () => {
    authority.assertCurrent()
    const inUse = (id: string): boolean => readWindowsPersonalConfig(authority.paths.personalPath).environments.some(({ credential }) =>
      credential.kind === 'managed' && (credential.credentialId === id || credential.accessKeyId === id))
    return await use(new WindowsCredentialStore(
      authority.paths.credentialRoot,
      undefined,
      async (key, pass) => await unlockWindowsPrivateKey(authority.paths.credentialRoot, key, pass, () => authority.assertCurrent()),
      initialize,
      () => authority.assertCurrent(),
    ), inUse)
  })
}

export interface WindowsPersonalEdit {
  readonly next: PersonalConfig
  readonly beforePublish?: (() => void) | undefined
  readonly afterPublish?: (() => Promise<void>) | undefined
}

/** Commit one edit through the protected config CAS while the caller owns the per-Host management queue. */
export async function commitWindowsPersonalConfig(
  authority: ReturnType<typeof captureWindowsPersonalWrite>, expectedRevision: number,
  edit: (current: PersonalConfig) => WindowsPersonalEdit,
): Promise<void> {
  if (!Number.isSafeInteger(expectedRevision + 1)) throw new ManifestError('personal-config-conflict', 'the personal config revision changed; reload and retry')
  const { paths } = authority
  let mayHaveChanged = false
  try {
    await withWindowsManagementLock(paths.personalPath, true, async () => {
      authority.assertCurrent()
      const current = readWindowsPersonalConfig(paths.personalPath)
      if (current.revision !== expectedRevision) {
        throw new ManifestError('personal-config-conflict', 'the personal config revision changed; reload and retry')
      }
      const { next, beforePublish, afterPublish } = edit(current)
      authority.assertCurrent()
      if (next === current) return
      try {
        await savePersonalConfig(paths.personalPath, { ...next, revision: expectedRevision + 1 }, expectedRevision, () => {
          authority.assertCurrent()
          mayHaveChanged = true
          beforePublish?.()
        }, authority.initiator)
      } catch (error) {
        if (error instanceof ManifestError) throw new ManifestError(error.code, 'the protected Windows SSH configuration could not be saved; reload and retry', error.diagnostic === undefined ? undefined : { diagnostic: error.diagnostic })
        if (error instanceof RemoteAdmissionError) throw error
        throw new ManifestError('personal-config-invalid', 'the protected Windows SSH configuration could not be saved; reload and retry')
      }
      await afterPublish?.()
    })
  } finally {
    if (mayHaveChanged) await authority.registry.refreshRemotePersonal().catch(() => {})
  }
}

function sameMembers(left: readonly string[], right: readonly string[]): boolean {
  const first = new Set(left)
  const second = new Set(right)
  return first.size === second.size && [...second].every(entry => first.has(entry))
}

function transferKeys(transfers: RemoteBinding['transfers']): string[] {
  return (transfers ?? []).map(({ direction, peer }) => JSON.stringify([direction, peer.environmentId, peer.rootId]))
}

function newBindingRootId(path: string, used: ReadonlySet<string>): string {
  const slug = posix.basename(path).normalize('NFKD').toLowerCase()
    .replace(/\p{M}+/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-/, '')
    .slice(0, 63)
    .replace(/-$/, '')
  if (slug !== '' && !used.has(slug)) return slug
  let id: string
  do {
    id = randomUUID().slice(0, 8)
  } while (used.has(id))
  return id
}

/** Pure binding edit shared by save and remove; it never dials and never inspects initiator readiness. */
export function editWindowsBinding(
  current: PersonalConfig, primary: string,
  call: Extract<SshCall, { endpoint: 'sshBindingSave' | 'sshBindingRemove' }>,
): WindowsPersonalEdit {
  const key = primaryKey(primary)
  if (call.endpoint === 'sshBindingRemove') {
    return {
      next: {
        ...current,
        bindings: current.bindings.filter(binding => !(binding.environmentId === call.environmentId && binding.rootId === call.rootId && primaryKey(binding.primary) === key)),
      },
    }
  }

  const draft = call.binding
  const siblings = current.bindings.filter(binding => binding.environmentId === draft.environmentId && primaryKey(binding.primary) === key)
  const existing = draft.rootId === undefined
    ? siblings.find(binding => binding.path === draft.path)
    : siblings.find(binding => binding.rootId === draft.rootId)
  if (draft.rootId !== undefined && existing === undefined) {
    throw new RemoteAdmissionError('personal-config-conflict', 'the Workspace binding to edit no longer exists; reload and retry')
  }
  const existingTransfers = transferKeys(existing?.transfers)
  for (const transfer of draft.transfers ?? []) {
    const transferKey = JSON.stringify([transfer.direction, transfer.peer.environmentId, transfer.peer.rootId])
    if (transfer.peer.environmentId !== 'local' && (existing?.path !== draft.path || !existingTransfers.includes(transferKey))) {
      throw new RemoteAdmissionError('personal-config-invalid', 'a personal binding can only add local transfer peers')
    }
  }
  if (existing !== undefined && existing.path === draft.path
    && existing.directoryListing === draft.directoryListing
    && existing.filePreview === draft.filePreview
    && existing.fileSearch === draft.fileSearch
    && existing.fileDownload === draft.fileDownload
    && sameMembers(existing.actions, draft.actions) && sameMembers(existingTransfers, transferKeys(draft.transfers))) {
    return { next: current }
  }

  const rootId = draft.rootId ?? existing?.rootId ?? newBindingRootId(draft.path, new Set(siblings.map(binding => binding.rootId)))
  const nextBinding: RemoteBinding = {
    primary,
    environmentId: draft.environmentId,
    rootId,
    bindingId: randomUUID(),
    path: draft.path,
    ...(draft.directoryListing === undefined ? {} : { directoryListing: draft.directoryListing }),
    ...(draft.filePreview === undefined ? {} : { filePreview: draft.filePreview }),
    ...(draft.fileSearch === undefined ? {} : { fileSearch: draft.fileSearch }),
    ...(draft.fileDownload === undefined ? {} : { fileDownload: draft.fileDownload }),
    actions: [...draft.actions],
    ...(draft.transfers === undefined ? {} : { transfers: draft.transfers.map(transfer => ({ ...transfer, peer: { ...transfer.peer } })) }),
  }
  return { next: { ...current, bindings: [...current.bindings.filter(binding => binding !== existing), nextBinding] } }
}

/** Pure environment removal plus best-effort local derived revocation after publication. */
export function editWindowsEnvironmentRemoval(config: PersonalConfig, environmentId: string, paths: WindowsPersonalPaths): WindowsPersonalEdit {
  if (config.bindings.some(binding => binding.environmentId === environmentId)) {
    throw new RemoteAdmissionError('environment-in-use', 'the SSH environment is still referenced by a Workspace binding')
  }
  const removed = config.environments.find(environment => environment.environmentId === environmentId)
  const next: PersonalConfig = { ...config, environments: config.environments.filter(environment => environment.environmentId !== environmentId) }
  return {
    next,
    afterPublish: async () => {
      if (removed?.credential.kind !== 'managed') return
      try {
        const sshConfig = win32.join(paths.credentialRoot, 'ssh_config')
        const derived = openWindowsPersonalFiles(sshConfig)
        try {
          if (derived.fileState(sshConfig) !== undefined) renderWindowsSshConfig(next, paths.credentialRoot)
        } finally {
          derived.close()
        }
      } catch { /* stale derived state fails closed at consumers */ }
      const accessKeyId = removed.credential.accessKeyId
      if (accessKeyId === undefined) return
      try {
        const store = new WindowsCredentialStore(paths.credentialRoot, undefined, undefined, false)
        const record = store.list().find(entry => entry.id === accessKeyId)
        if (record?.purpose === 'access-key' && record.environmentId === environmentId) {
          await store.remove(accessKeyId, id => next.environments.some(environment => environment.credential.kind === 'managed'
            && (environment.credential.credentialId === id || environment.credential.accessKeyId === id)))
        }
      } catch { /* cleanup failure never restores the authoritative config */ }
    },
  }
}
