import { isAbsolutePath, validateCanonicalPath, isWindowsNetworkOrDevicePath, pathRelation, protectedOverlap } from './geometry.ts'
import type { Access, Hash, Id, Platform, U64, WorkspaceKey } from './identity.ts'

export type RootId = Id

export type RootAnchor =
  | Readonly<{ kind: 'verified'; canonical: string; volume: Hash; object: Hash; reuse: Hash }>
  | Readonly<{ kind: 'pending-record'; canonical: string }>

export type Root = Readonly<{ ref: RootId; anchor: RootAnchor }>

export type Membership = Readonly<{
  key: WorkspaceKey
  memberId: Id
  rootRef: RootId
  spelling: string
  alias?: string
  aliasId?: string
  addedAt: string
  position: number
  skillsEnabled: boolean
}>

export type Grant = Readonly<{
  key: WorkspaceKey
  memberId: Id
  rootRef: RootId
  access: Access
  canonical: string
  anchor: RootAnchor
  grantEpoch: U64
  availabilityEpoch: U64
  incarnation: Id
}>

export type AuthorizationIncarnation = Readonly<{
  bindingEpoch: U64
  key: WorkspaceKey
  memberId: Id
  grantEpoch: U64
  availabilityEpoch: U64
  bindingDigest?: Hash
  deploymentEpoch?: U64
}>

/** Compares every authorization incarnation coordinate, including optional presence. */
export function sameAuthorizationIncarnation(
  left: AuthorizationIncarnation,
  right: AuthorizationIncarnation,
): boolean {
  return left.bindingEpoch === right.bindingEpoch
    && left.key.store === right.key.store
    && left.key.primarySpelling === right.key.primarySpelling
    && left.memberId === right.memberId
    && left.grantEpoch === right.grantEpoch
    && left.availabilityEpoch === right.availabilityEpoch
    && left.bindingDigest === right.bindingDigest
    && left.deploymentEpoch === right.deploymentEpoch
}

export type StoredRootRecord = Readonly<{
  id: Id
  path: string
  recordedPath?: unknown
  readOnlyRecordedPath?: unknown
  readWriteRecordedPath?: unknown
  alias?: unknown
  aliasId?: unknown
  skillsEnabled?: unknown
  addedAt?: string
}>

export type DecodedStoredAccess =
  | Readonly<{ ok: true; access: Access; recordedPath: string }>
  | Readonly<{ ok: false; code: 'missing-grant' | 'ambiguous-grant' | 'invalid-grant' }>

function isGenericAbsoluteSpelling(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || isWindowsNetworkOrDevicePath(value)
}

/**
 * Decodes the single grant field. An explicit `access` property on the record
 * is never consulted: the persisted field layout is the only authority.
 */
export function decodeStoredAccess(record: StoredRootRecord): DecodedStoredAccess {
  const present: Array<{ readonly access: Access; readonly value: string }> = []
  if (typeof record.recordedPath === 'string' && record.recordedPath !== '') {
    present.push({ access: 'inherit', value: record.recordedPath })
  }
  if (typeof record.readOnlyRecordedPath === 'string' && record.readOnlyRecordedPath !== '') {
    present.push({ access: 'read-only', value: record.readOnlyRecordedPath })
  }
  if (typeof record.readWriteRecordedPath === 'string' && record.readWriteRecordedPath !== '') {
    present.push({ access: 'read-write', value: record.readWriteRecordedPath })
  }
  if (present.length === 0) return { ok: false, code: 'missing-grant' }
  if (present.length > 1) return { ok: false, code: 'ambiguous-grant' }
  const only = present[0]!
  if (only.value.includes('\0') || !isGenericAbsoluteSpelling(only.value)) {
    return { ok: false, code: 'invalid-grant' }
  }
  return { ok: true, access: only.access, recordedPath: only.value }
}

export type ProtectedBoundary = Readonly<{
  kind: 'dsh-home' | 'registry-medium' | 'registry-lease'
  path: string
}>

export type RootObservation = Readonly<{
  canonical: string
  status: 'present' | 'missing' | 'changed' | 'unprovable'
  identity: 'same' | 'changed' | 'missing' | 'unprovable' | 'pending'
  isDirectory?: boolean
}>

export type RootState = 'available' | 'missing' | 'redirected' | 'invalid' | 'withheld'

export type RootClassificationReason =
  | 'missing-grant'
  | 'ambiguous-grant'
  | 'invalid-path'
  | 'duplicate-id'
  | 'not-absolute'
  | 'unsupported-path'
  | 'protected-path'
  | 'primary-overlap'
  | 'membership-conflict'
  | 'missing'
  | 'redirected'
  | 'identity-unverified'
  | 'legacy-unconfirmed'
  | 'not-a-directory'

export type ClassifiedRoot = Readonly<{
  id: Id
  access?: Access
  recordedPath?: string
  canonical?: string
  state: RootState
  reason?: RootClassificationReason
  denyBoundary?: string
  alias?: string
  aliasId?: string
  skillsEnabled?: boolean
  addedAt?: string
  position: number
}>

export type ClassifyRootsInput = Readonly<{
  key: WorkspaceKey
  records: readonly StoredRootRecord[]
  observations: Readonly<Record<string, RootObservation>>
  primaryRoot: string
  protectedPaths?: readonly ProtectedBoundary[]
  platform?: Platform
}>

type PathSpellingCheck =
  | Readonly<{ ok: true }>
  | Readonly<{ ok: false; reason: 'invalid-path' | 'not-absolute' | 'unsupported-path' }>

function checkStoredPath(path: unknown, platform: Platform): PathSpellingCheck {
  if (typeof path !== 'string' || path.length === 0) return { ok: false, reason: 'invalid-path' }
  if (path.includes('\0')) return { ok: false, reason: 'invalid-path' }
  if (platform === 'win32' && isWindowsNetworkOrDevicePath(path)) return { ok: false, reason: 'unsupported-path' }
  if (!isAbsolutePath(path, platform)) return { ok: false, reason: 'not-absolute' }
  const validated = validateCanonicalPath(path, platform)
  if (!validated.ok) return { ok: false, reason: 'invalid-path' }
  return { ok: true }
}

type StoredMetadata = Readonly<{
  alias?: string
  aliasId?: string
  skillsEnabled?: boolean
  addedAt?: string
}>

function decodeMetadata(record: StoredRootRecord): StoredMetadata {
  return {
    ...(typeof record.alias === 'string' && record.alias !== '' ? { alias: record.alias } : {}),
    ...(typeof record.aliasId === 'string' && record.aliasId !== '' ? { aliasId: record.aliasId } : {}),
    ...(typeof record.skillsEnabled === 'boolean' ? { skillsEnabled: record.skillsEnabled } : {}),
    ...(typeof record.addedAt === 'string' && record.addedAt !== '' ? { addedAt: record.addedAt } : {}),
  }
}

function observationStatusValid(status: unknown): boolean {
  return status === 'present' || status === 'missing' || status === 'changed' || status === 'unprovable'
}

function observationIdentityValid(identity: unknown): boolean {
  return identity === 'same'
    || identity === 'changed'
    || identity === 'missing'
    || identity === 'unprovable'
    || identity === 'pending'
}

/**
 * Classifies stored records in two passes: structural trust / recorded
 * boundary rules / current observation first, then pairwise recorded-boundary
 * overlap over all structurally sound records.
 */
export function classifyRoots(input: ClassifyRootsInput): readonly ClassifiedRoot[] {
  const platform = input.platform ?? 'linux'
  const records = input.records
  const protectedPaths = input.protectedPaths ?? []
  const seenIds = new Set<string>()
  const duplicatedIds = new Set<string>()
  for (const record of records) {
    const id: unknown = record.id
    if (typeof id !== 'string' || id === '') continue
    if (seenIds.has(id)) duplicatedIds.add(id)
    else seenIds.add(id)
  }

  const firstPass: ClassifiedRoot[] = []
  const boundaries: Array<string | undefined> = []

  for (let position = 0; position < records.length; position += 1) {
    const record = records[position]!
    const metadata = decodeMetadata(record)
    const decoded = decodeStoredAccess(record)
    const decodedFields = decoded.ok
      ? { access: decoded.access, recordedPath: decoded.recordedPath }
      : {}
    const structural = (reason?: RootClassificationReason): ClassifiedRoot => ({
      id: record.id,
      ...decodedFields,
      ...metadata,
      state: 'invalid',
      ...(reason === undefined ? {} : { reason }),
      position,
    })

    if (typeof record.id !== 'string' || record.id === '') {
      firstPass.push(structural())
      boundaries.push(undefined)
      continue
    }
    if (duplicatedIds.has(record.id)) {
      firstPass.push(structural('duplicate-id'))
      boundaries.push(undefined)
      continue
    }
    const pathCheck = checkStoredPath(record.path, platform)
    if (!pathCheck.ok) {
      firstPass.push(structural(pathCheck.reason))
      boundaries.push(undefined)
      continue
    }
    if (!decoded.ok) {
      const reason: RootClassificationReason = decoded.code === 'missing-grant'
        ? 'missing-grant'
        : decoded.code === 'ambiguous-grant'
          ? 'ambiguous-grant'
          : 'not-absolute'
      firstPass.push(structural(reason))
      boundaries.push(undefined)
      continue
    }
    const recordedCheck = checkStoredPath(decoded.recordedPath, platform)
    if (!recordedCheck.ok) {
      firstPass.push(structural(recordedCheck.reason))
      boundaries.push(undefined)
      continue
    }

    const access = decoded.access
    const recordedPath = decoded.recordedPath
    const observation = input.observations[record.id]
      ?? input.observations[record.path]
      ?? input.observations[recordedPath]
    const observedCanonical = observation !== undefined && typeof observation.canonical === 'string'
      ? observation.canonical
      : recordedPath

    const protectedConflict = protectedOverlap(recordedPath, protectedPaths, platform)
    if (protectedConflict !== undefined) {
      firstPass.push({
        id: record.id,
        access,
        recordedPath,
        canonical: observedCanonical,
        state: 'withheld',
        reason: 'protected-path',
        denyBoundary: recordedPath,
        ...metadata,
        position,
      })
      boundaries.push(recordedPath)
      continue
    }
    if (pathRelation(recordedPath, input.primaryRoot, platform) !== 'disjoint') {
      firstPass.push({
        id: record.id,
        access,
        recordedPath,
        canonical: observedCanonical,
        state: 'withheld',
        reason: 'primary-overlap',
        denyBoundary: recordedPath,
        ...metadata,
        position,
      })
      boundaries.push(recordedPath)
      continue
    }

    let state: RootState
    let reason: RootClassificationReason | undefined
    if (observation === undefined) {
      state = 'withheld'
      reason = 'identity-unverified'
    } else if (observation.identity === 'pending') {
      state = 'withheld'
      reason = 'legacy-unconfirmed'
    } else if (
      observation.status === 'unprovable'
      || observation.identity === 'unprovable'
      || !observationStatusValid(observation.status)
      || !observationIdentityValid(observation.identity)
    ) {
      state = 'withheld'
      reason = 'identity-unverified'
    } else if (observation.status === 'missing' || observation.identity === 'missing') {
      state = 'missing'
      reason = 'missing'
    } else if (observation.isDirectory === false) {
      state = 'missing'
      reason = 'not-a-directory'
    } else if (observation.status === 'changed' || observation.identity === 'changed') {
      state = 'redirected'
      reason = 'redirected'
    } else if (typeof observation.canonical !== 'string' || pathRelation(observation.canonical, recordedPath, platform) !== 'same') {
      state = 'redirected'
      reason = 'redirected'
    } else {
      state = 'available'
    }

    firstPass.push({
      id: record.id,
      access,
      recordedPath,
      canonical: observedCanonical,
      state,
      ...(reason === undefined ? {} : { reason }),
      denyBoundary: recordedPath,
      ...metadata,
      position,
    })
    boundaries.push(recordedPath)
  }

  const conflictIndexes = new Set<number>()
  for (let index = 0; index < boundaries.length; index += 1) {
    const boundary = boundaries[index]
    if (boundary === undefined) continue
    for (let other = index + 1; other < boundaries.length; other += 1) {
      const otherBoundary = boundaries[other]
      if (otherBoundary === undefined) continue
      if (pathRelation(boundary, otherBoundary, platform) !== 'disjoint') {
        conflictIndexes.add(index)
        conflictIndexes.add(other)
      }
    }
  }
  if (conflictIndexes.size === 0) return firstPass

  return firstPass.map((root, index) => {
    if (!conflictIndexes.has(index)) return root
    if (root.state === 'invalid') return root
    if (root.reason === 'protected-path' || root.reason === 'primary-overlap') return root
    return {
      ...root,
      state: 'withheld',
      reason: 'membership-conflict',
    }
  })
}

/**
 * The recorded deny boundary a classified root still reserves. Structural
 * invalids carry none; trustworthy boundaries remain reserved even though
 * membership is withheld.
 */
export function reservedRootBoundary(status: ClassifiedRoot): string | undefined {
  if (status.denyBoundary === undefined || status.denyBoundary === '') return undefined
  if (
    status.state === 'invalid'
    && status.reason !== 'protected-path'
    && status.reason !== 'primary-overlap'
  ) {
    return undefined
  }
  return status.denyBoundary
}
