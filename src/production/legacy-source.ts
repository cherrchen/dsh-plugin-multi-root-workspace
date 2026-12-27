/** Private installer adapter. No panel request or profile setting supplies the attestation. */
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AuthorityHostOptions } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import type { Hash, Id, Profile } from '@dsh-plugin-multi-root-workspace/domain'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { existingStoreIdentity } from '../authority/native.ts'
import { RegistryAuthorityLease } from '../registry-lease.ts'

type Source = NonNullable<ReturnType<NonNullable<AuthorityHostOptions['migrationSource']>>>
type Claim = {
  profile: Profile['id']
  store: Profile['store']
  epoch: Profile['bindingEpoch']
  op: Id
  claims: NonNullable<Source['claims']>
  isolation: NonNullable<Source['isolation']>
}

function documentAt(path: string): Buffer | undefined {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!entry) return undefined
  if (!entry.isFile() || entry.nlink !== 1n) throw new Error('legacy-source-unsafe')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0))
  try {
    const held = fstatSync(fd, { bigint: true })
    if (!held.isFile() || held.dev !== entry.dev || held.ino !== entry.ino || held.nlink !== 1n) throw new Error('legacy-source-changed')
    const bytes = readFileSync(fd)
    const after = lstatSync(path, { bigint: true })
    if (after.dev !== held.dev || after.ino !== held.ino || after.ctimeNs !== held.ctimeNs ||
      after.size !== BigInt(bytes.length) || after.nlink !== 1n) throw new Error('legacy-source-changed')
    return bytes
  } finally { closeSync(fd) }
}

function digest(bytes: Buffer): Hash {
  return createHash('sha256').update(bytes).digest('hex') as Hash
}

/**
 * Keep the old writer lock through import and confirmation. The installation
 * supervisor must independently verify writer retirement and future exclusion
 * on every read. Failure never falls back to the legacy follower.
 */
export async function lockLegacySource(root: string, profile: Profile, claim: Claim, verify: (claim: Claim) => boolean, createLock = true) {
  const saved = structuredClone(claim)
  const { isolation, op, claims } = saved
  const lockPath = join(root, 'multi_root_workspace.lock')
  const trusted = () => {
    const medium = existingStoreIdentity(root)
    return medium.root === root && isolation.medium.legacyRoot === root && isolation.medium.identity === medium.id &&
      isolation.lock.path === lockPath && isolation.lock.heldExclusive === true &&
      saved.profile === profile.id && saved.store === profile.store && saved.epoch === profile.bindingEpoch &&
      Array.isArray(claims) && claims.length > 0 && isolation.controlledInstall.excludesOldWriter === true &&
      verify(structuredClone(saved)) === true
  }
  if (!trusted()) throw new Error('legacy-writer-not-isolated')
  const lease = await RegistryAuthorityLease.acquire(lockPath, createLock)
  // An independent check may overlap a document replacement or lease
  // disposal. Bind both checks to the names observed before reading bytes.
  const isolated = () => lease.isCurrent() && trusted() && lease.isCurrent()
  const read = (requested: Id): Source | undefined => {
    try {
      if (requested !== op || !lease.isCurrent()) return undefined
      const entries = pinLegacyEntries(root)
      if (!isolated() || !entries.current()) return undefined
      const local = documentAt(join(root, 'multi_root_workspace.json'))
      const remote = documentAt(join(root, 'multi_root_workspace_remote.json'))
      if (!local) return undefined
      const source = remote ? sha256Hex(canonicalJson({ v: 1, local: digest(local), remote: digest(remote) })) : digest(local)
      if (source !== isolation.sourceDigest || !isolated() || !entries.current()) return undefined
      if (process.platform !== 'darwin' && process.platform !== 'linux' && process.platform !== 'win32') return undefined
      return { local, ...(remote && { remote }), claims: structuredClone(claims), isolation: structuredClone(isolation), platform: process.platform }
    } catch { return undefined }
  }
  if (!read(op)) {
    await lease.release()
    throw new Error('legacy-conflict')
  }
  return Object.freeze({
    profile: saved.profile, store: saved.store, epoch: saved.epoch, op, read,
    current: isolated, dispose: () => lease.release(),
  })
}

function pinLegacyEntries(root: string) {
  const medium = existingStoreIdentity(root)
  const lock = join(medium.root, 'multi_root_workspace.lock')
  const documents = ['multi_root_workspace.json', 'multi_root_workspace_remote.json'].map(name => join(medium.root, name))
  const observe = () => {
    if (existingStoreIdentity(root).id !== medium.id) throw new Error('legacy-medium-changed')
    return [...documents, ...(process.platform === 'win32' ? [] : [lock])].map(path => {
      const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      if (!entry && path !== lock) return null
      if (!entry?.isFile() || entry.nlink !== 1n) throw new Error('legacy-source-unsafe')
      return [entry.dev, entry.ino, entry.ctimeNs, entry.size].join(':')
    })
  }
  const before = observe()
  const current = () => {
    try { return observe().every((value, index) => before[index] === value) } catch { return false }
  }
  return { medium, lock, documents, before, current }
}

/** Cold attachment never creates the old medium. Bind both documents and
 * the stable lock name to the physical directory chosen during installation.
 * After checking bytes once, recheck the held names on each live operation. */
export function observeInstallationMedium(root: string) {
  const { medium, lock, documents, before, current } = pinLegacyEntries(root)
  const contents = documents.map(path => {
    const bytes = documentAt(path)
    return bytes ? digest(bytes) : null
  })
  if (!current()) throw new Error('legacy-medium-changed')
  return { lock, current, digest: sha256Hex(canonicalJson({ medium: medium.id, contents, files: before })) }
}

/** Presence alone can veto legacy startup. It can never select an Authority. */
export function installerDirectory(root: string): string {
  return join(root, '.multi-root-installation-v1')
}

export function legacyWriterBlocked(root: string): boolean {
  try { return !!lstatSync(installerDirectory(root), { throwIfNoEntry: false }) }
  catch { return true }
}
