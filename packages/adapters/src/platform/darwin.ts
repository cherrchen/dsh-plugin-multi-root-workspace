/**
 * Darwin physical identity and the platform PhysicalIdentity adapter.
 *
 * A candidate directory is resolved from its recorded spelling (one that may
 * traverse symlinks; the canonical target is pinned, so a retargeted link
 * yields changed evidence), opened with O_DIRECTORY|O_NOFOLLOW, and observed
 * through its directory descriptor. The
 * evidence binds the canonical path, the volume UUID and ATTR_VOL_CAPABILITIES
 * validity and capability bits from ATTR_CMN_FILEID (64-bit), and the mount
 * point read with fstatfs. A volume without VOL_CAP_FMT_PATH_FROM_ID and
 * 64-bit object identifiers is unverified; dev/ino alone is never accepted.
 * Other platforms return an honest capability-missing.
 *
 * beneath() returns an adapter-issued Opaque reference of the documented form
 * "mrw-relative:<adapter instance>:<sequence>" bound to the canonical child
 * path; it is not a raw path string. The same adapter resolves it in pin() and
 * through resolve(); other adapters and caller tables treat it as unknown.
 * compare() answers "missing" when the held descriptor's path no longer exists
 * (pin() already reports root-missing for absent candidates), "changed" when
 * the volume, object or canonical path is proven different, "unprovable" when
 * the recorded proof fields or capability evidence do not match, and "same"
 * only when every proof field and coordinate matches.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/platform/darwin
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
} from 'node:fs'
import type { BigIntStats } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { getSystemErrorName } from 'node:util'
import type {
  Anchored,
  Budget,
  PhysicalAnchor,
  PhysicalIdentity,
  Relative,
  Result,
  Task,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { physicalAnchorDigest } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Hash, Opaque, Platform } from '@dsh-plugin-multi-root-workspace/domain'
import { linuxIdentity } from './linux.ts'
import { darwinAclWidening } from './acl.ts'
import { loadHostKoffiSync, type HostKoffi, type KoffiFunction } from './koffi.ts'
import {
  describeError,
  errorCodeOf,
  PLATFORM_ERROR_CODES,
  platformBudgetDenial,
  resolveHostPlatform,
} from './shared.ts'

const CLOEXEC = 0x1000000
const O_DIRECTORY = constants.O_DIRECTORY
const O_NOFOLLOW = constants.O_NOFOLLOW
const O_NONBLOCK = constants.O_NONBLOCK
const OPEN_DIRECTORY_FLAGS = constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | CLOEXEC

const F_GETPATH = 50

const ATTR_BIT_MAP_COUNT = 5
const FSOPT_NOFOLLOW = 0x00000001
const FSOPT_ATTR_CMN_EXTENDED = 0x00000020
const ATTR_CMN_RETURNED_ATTRS = 0x80000000
const ATTR_CMN_FILEID = 0x02000000
const ATTR_CMN_GEN_COUNT = 0x00080000
const ATTR_VOL_INFO = 0x80000000
const ATTR_VOL_UUID = 0x00040000
const ATTR_VOL_CAPABILITIES = 0x00020000
const VOL_CAP_FMT_PATH_FROM_ID = 0x00004000
const VOL_CAP_FMT_64BIT_OBJECT_IDS = 0x00020000

const ATTRIBUTE_BUFFER_BYTES = 4096
const HEADER_BYTES = 24
const MAX_RELATIVE_COMPONENTS = 64
const MAX_REFERENCES = 4096

const SHA256_HEX = /^[0-9a-f]{64}$/u
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const WINDOWS_DRIVE = /^[A-Za-z]:/u
const WINDOWS_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu

/** Versioned proof provenance recorded in every Darwin PhysicalAnchor. */
export const DARWIN_PHYSICAL_PROOF = {
  proofKind: 'darwin.volume-uuid.fileid.path-from-id',
  format: 'darwin-attrlist-v1',
  method: 'fgetattrlist-dir-fd+getattrlist-path+fstatfs',
  version: '1',
} as const

/** One candidate resolver accepted by {@link createPhysicalIdentity}. */
export type CandidateResolver = (candidate: Opaque) => string | undefined

/** A resolver function or a LocalReferenceTable-like object exposing resolve. */
export type CandidateSource = CandidateResolver | { resolve(candidate: Opaque): string | undefined }

/** Options for {@link createPhysicalIdentity}. */
export type PhysicalIdentityOptions = {
  /** Resolves caller-issued Opaque candidate references to absolute path spellings. */
  readonly resolveCandidate: CandidateSource
  /** Optional target platform; non-Darwin or cross-platform requests return capability-missing. */
  readonly platform?: Platform
  /** Expected owner uid for the candidate and its ancestors; defaults to this process's uid. Root (0) is trusted. */
  readonly uid?: number
}

/** PhysicalIdentity plus the adapter's own resolution of beneath-issued references. */
export interface PhysicalIdentityAdapter extends PhysicalIdentity {
  /** Platform whose evidence this adapter can produce. */
  readonly platform: Platform
  /**
   * Proof-method-aware comparison against a full recorded PhysicalAnchor.
   * @param fd - pinned descriptor.
   * @param recorded - recorded anchor evidence.
   * @returns comparison verdict.
   */
  compareAnchor(fd: Anchored, recorded: PhysicalAnchor): Result<'same' | 'missing' | 'changed' | 'unprovable'>
  /**
   * Resolve an Opaque reference issued by this adapter's beneath() to its canonical child path.
   * @param reference - reference previously returned by beneath() on this adapter.
   * @returns the canonical child path, or undefined for a foreign or unknown reference.
   */
  resolve(reference: Opaque): string | undefined
}

interface DarwinNative {
  readonly koffi: HostKoffi
  readonly fgetattrlist: KoffiFunction
  readonly getattrlist: KoffiFunction
  readonly fstatfs: KoffiFunction
  readonly fcntl: KoffiFunction
  readonly openat: KoffiFunction
}

let nativeState: { readonly value?: DarwinNative; readonly failure?: string } | undefined

function darwinNative(): Result<DarwinNative> {
  if (nativeState === undefined) {
    try {
      const koffi = loadHostKoffiSync()
      const libc = koffi.load('/usr/lib/libSystem.B.dylib')
      nativeState = {
        value: {
          koffi,
          fgetattrlist: libc.func('int fgetattrlist(int fd, void *attrList, void *attrBuf, uint64 attrBufSize, uint options)'),
          getattrlist: libc.func('int getattrlist(const char *path, void *attrList, void *attrBuf, uint64 attrBufSize, uint options)'),
          fstatfs: libc.func('int fstatfs(int fd, void *buf)'),
          fcntl: libc.func('int fcntl(int fd, int cmd, ...)'),
          openat: libc.func('int openat(int dirfd, const char *name, int flags, ...)'),
        },
      }
    } catch (error) {
      nativeState = { failure: describeError(error) }
    }
  }
  if (nativeState.value !== undefined) return ok(nativeState.value)
  return fail(
    PLATFORM_ERROR_CODES.identityUnverified,
    'Darwin attribute evidence is unavailable: ' + (nativeState.failure ?? 'unknown host Koffi failure'),
  )
}

function errnoText(native: DarwinNative): string {
  const value = native.koffi.errno()
  if (value <= 0) return 'errno=' + String(value)
  try {
    return getSystemErrorName(-value) + ' (' + String(value) + ')'
  } catch {
    return 'errno=' + String(value)
  }
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function sha256Hex(value: string): Hash {
  return createHash('sha256').update(value, 'utf8').digest('hex') as Hash
}

function formatUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex')
  return (hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20, 32)).toLowerCase()
}

function attributeList(common: number, volume: number): Buffer {
  const buffer = Buffer.alloc(HEADER_BYTES)
  buffer.writeUInt16LE(ATTR_BIT_MAP_COUNT, 0)
  buffer.writeUInt16LE(0, 2)
  buffer.writeUInt32LE(common >>> 0, 4)
  buffer.writeUInt32LE(volume >>> 0, 8)
  buffer.writeUInt32LE(0, 12)
  buffer.writeUInt32LE(0, 16)
  buffer.writeUInt32LE(0, 20)
  return buffer
}

interface AttributeResponse {
  readonly common: number
  readonly volume: number
  readonly length: number
  readonly data: Buffer
}

function callFdAttributes(native: DarwinNative, fd: number, common: number, volume: number, options: number): Result<AttributeResponse> {
  const data = Buffer.alloc(ATTRIBUTE_BUFFER_BYTES)
  const result = native.fgetattrlist(fd, attributeList(common, volume), data, ATTRIBUTE_BUFFER_BYTES, options)
  if (result !== 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'fgetattrlist failed: ' + errnoText(native))
  }
  const length = data.readUInt32LE(0)
  if (length < HEADER_BYTES || length > data.length) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'fgetattrlist returned an invalid length ' + String(length))
  }
  return ok({
    common: data.readUInt32LE(4),
    volume: data.readUInt32LE(8),
    length,
    data,
  })
}

function callPathAttributes(native: DarwinNative, path: string, common: number, volume: number, options: number): Result<AttributeResponse> {
  const data = Buffer.alloc(ATTRIBUTE_BUFFER_BYTES)
  const result = native.getattrlist(path, attributeList(common, volume), data, ATTRIBUTE_BUFFER_BYTES, options)
  if (result !== 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'getattrlist failed for ' + path + ': ' + errnoText(native))
  }
  const length = data.readUInt32LE(0)
  if (length < HEADER_BYTES || length > data.length) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'getattrlist returned an invalid length ' + String(length))
  }
  return ok({
    common: data.readUInt32LE(4),
    volume: data.readUInt32LE(8),
    length,
    data,
  })
}

function readPathFromFd(native: DarwinNative, fd: number): Result<string> {
  const buffer = Buffer.alloc(1024)
  const result = native.fcntl(fd, F_GETPATH, 'void *', buffer)
  if (result !== 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'F_GETPATH failed on the directory descriptor: ' + errnoText(native))
  }
  const end = buffer.indexOf(0)
  const text = buffer.subarray(0, end < 0 ? buffer.length : end).toString('utf8')
  if (text.length === 0 || !isAbsolute(text) || hasControlCharacters(text)) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'F_GETPATH returned an invalid canonical path')
  }
  return ok(text)
}

interface DirectoryAttributes {
  readonly fileId: bigint
  readonly generation: number | null
}

function readDirectoryAttributes(native: DarwinNative, fd: number): Result<DirectoryAttributes> {
  const response = callFdAttributes(
    native,
    fd,
    ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_FILEID | ATTR_CMN_GEN_COUNT,
    0,
    FSOPT_ATTR_CMN_EXTENDED,
  )
  if (!response.ok) return response
  const { common, length, data } = response.value
  if ((common & ATTR_CMN_RETURNED_ATTRS) === 0 || (common & ATTR_CMN_FILEID) === 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the directory response did not return ATTR_CMN_FILEID')
  }
  if ((common & ~(ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_FILEID | ATTR_CMN_GEN_COUNT)) !== 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the directory response returned unexpected attribute bits')
  }
  let cursor = HEADER_BYTES
  let generation: number | null = null
  if ((common & ATTR_CMN_GEN_COUNT) !== 0) {
    if (cursor + 4 > length) return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the directory response is truncated before ATTR_CMN_GEN_COUNT')
    generation = data.readUInt32LE(cursor)
    cursor += 4
  }
  if (cursor + 8 > length) return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the directory response is truncated before ATTR_CMN_FILEID')
  const fileId = data.readBigUInt64LE(cursor)
  cursor += 8
  if (cursor !== length) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the directory attribute layout does not match the expected header')
  }
  return ok({ fileId, generation })
}

function readPathFileId(native: DarwinNative, path: string): Result<bigint> {
  const response = callPathAttributes(native, path, ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_FILEID, 0, FSOPT_NOFOLLOW)
  if (!response.ok) return response
  const { common, length, data } = response.value
  if ((common & ATTR_CMN_RETURNED_ATTRS) === 0 || (common & ATTR_CMN_FILEID) === 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the resolved path did not return ATTR_CMN_FILEID')
  }
  if ((common & ~(ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_FILEID)) !== 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the path response returned unexpected attribute bits')
  }
  const cursor = HEADER_BYTES
  if (cursor + 8 > length) return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the path FILEID response is truncated')
  const fileId = data.readBigUInt64LE(cursor)
  if (cursor + 8 !== length) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the path attribute layout does not match the expected header')
  }
  return ok(fileId)
}

interface VolumeAttributes {
  readonly uuid: string
  readonly formatValid: number
  readonly formatCapabilities: number
}

function readVolumeAttributes(native: DarwinNative, fd: number): Result<VolumeAttributes> {
  const response = callFdAttributes(
    native,
    fd,
    ATTR_CMN_RETURNED_ATTRS,
    ATTR_VOL_INFO | ATTR_VOL_CAPABILITIES | ATTR_VOL_UUID,
    0,
  )
  if (!response.ok) return response
  const { common, volume, length, data } = response.value
  if ((common & ATTR_CMN_RETURNED_ATTRS) === 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the volume response did not return ATTR_CMN_RETURNED_ATTRS')
  }
  if ((volume & ATTR_VOL_CAPABILITIES) === 0 || (volume & ATTR_VOL_UUID) === 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the volume response did not return capabilities and UUID')
  }
  if ((volume & ~(ATTR_VOL_CAPABILITIES | ATTR_VOL_UUID)) !== 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the volume response returned unexpected attribute bits')
  }
  let cursor = HEADER_BYTES
  let formatCapabilities = 0
  let formatValid = 0
  if (cursor + 32 > length) return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the volume response is truncated before capabilities')
  formatCapabilities = data.readUInt32LE(cursor)
  formatValid = data.readUInt32LE(cursor + 16)
  cursor += 32
  if (cursor + 16 > length) return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the volume response is truncated before the UUID')
  const uuidBytes = Buffer.from(data.subarray(cursor, cursor + 16))
  cursor += 16
  if (cursor !== length) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the volume attribute layout does not match the expected header')
  }
  if (uuidBytes.every(byte => byte === 0)) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the volume UUID is all zeroes')
  }
  const uuid = formatUuid(uuidBytes)
  if (!UUID_TEXT.test(uuid)) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the volume UUID is not canonical')
  }
  const required = VOL_CAP_FMT_PATH_FROM_ID | VOL_CAP_FMT_64BIT_OBJECT_IDS
  if ((formatValid & required) !== required || (formatCapabilities & required) !== required) {
    return fail(
      PLATFORM_ERROR_CODES.identityUnverified,
      'the volume does not prove VOL_CAP_FMT_PATH_FROM_ID and VOL_CAP_FMT_64BIT_OBJECT_IDS (valid=0x' + formatValid.toString(16) + ', capabilities=0x' + formatCapabilities.toString(16) + ')',
    )
  }
  return ok({ uuid, formatValid, formatCapabilities })
}

interface MountAttributes {
  readonly filesystemType: string
  readonly mountPoint: string
  readonly mountSource: string
}

function cString(buffer: Buffer, start: number, end: number): string {
  const slice = buffer.subarray(start, end)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul < 0 ? slice.length : nul).toString('utf8')
}

function readMountAttributes(native: DarwinNative, fd: number): Result<MountAttributes> {
  const buffer = Buffer.alloc(4096)
  const result = native.fstatfs(fd, buffer)
  if (result !== 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'fstatfs failed on the directory descriptor: ' + errnoText(native))
  }
  const filesystemType = cString(buffer, 72, 88)
  const mountPoint = cString(buffer, 88, 1112)
  const mountSource = cString(buffer, 1112, 2136)
  if (filesystemType === '' || mountPoint === '' || !isAbsolute(mountPoint) || mountSource === '') {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'fstatfs returned an incomplete mount description')
  }
  return ok({ filesystemType, mountPoint, mountSource })
}

function ancestorFailure(canonical: string, expectedUid: number): string | undefined {
  let current = dirname(canonical)
  for (;;) {
    let info: BigIntStats
    try {
      info = lstatSync(current, { bigint: true })
    } catch (error) {
      return 'cannot inspect ancestor ' + current + ': ' + describeError(error)
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return 'ancestor is not a real directory: ' + current
    const owner = Number(info.uid)
    const mode = Number(info.mode)
    if (owner !== expectedUid && owner !== 0) return 'ancestor is owned by untrusted uid ' + String(owner) + ': ' + current
    if ((mode & 0o022) !== 0 && !(owner === 0 && (mode & 0o1000) !== 0)) {
      return 'ancestor is replaceable (group or other writable): ' + current
    }
    const widened = darwinAclWidening(current, owner)
    if (widened !== undefined) return widened
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

interface DarwinEvidence {
  readonly canonical: string
  readonly volume: Hash
  readonly object: Hash
  readonly reuse: Hash
  readonly volumeUuid: string
  readonly fileId: bigint
  readonly generation: number | null
  readonly formatCapabilities: number
  readonly formatValid: number
  readonly mountPoint: string
  readonly filesystemType: string
  readonly mountSource: string
}

function collectDarwinEvidence(fd: number, canonical: string, expectedUid: number): Result<DarwinEvidence> {
  const native = darwinNative()
  if (!native.ok) return native
  let fdStat: BigIntStats
  try {
    fdStat = fstatSync(fd, { bigint: true })
  } catch (error) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'cannot fstat the opened directory descriptor: ' + describeError(error))
  }
  if (!fdStat.isDirectory()) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the opened descriptor is not a directory')
  }
  const owner = Number(fdStat.uid)
  const mode = Number(fdStat.mode)
  if (owner !== expectedUid && owner !== 0) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the candidate directory is owned by untrusted uid ' + String(owner) + '; expected ' + String(expectedUid) + ' or root')
  }
  if ((mode & 0o022) !== 0 && !(owner === 0 && (mode & 0o1000) !== 0)) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the candidate directory is replaceable (group or other writable)')
  }
  const trusted = ancestorFailure(canonical, expectedUid)
  if (trusted !== undefined) return fail(PLATFORM_ERROR_CODES.identityUnverified, trusted)

  let pathStat: BigIntStats
  try {
    pathStat = statSync(canonical, { bigint: true })
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === 'ENOENT') return fail(PLATFORM_ERROR_CODES.rootMissing, 'the resolved directory disappeared: ' + canonical)
    if (code === 'ENOTDIR') return fail(PLATFORM_ERROR_CODES.notADirectory, 'the resolved candidate is not a directory: ' + canonical)
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'cannot stat the resolved directory: ' + describeError(error))
  }
  if (!pathStat.isDirectory()) {
    return fail(PLATFORM_ERROR_CODES.notADirectory, 'the resolved candidate is not a directory: ' + canonical)
  }
  if (pathStat.dev !== fdStat.dev || pathStat.ino !== fdStat.ino) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the resolved path no longer names the opened directory')
  }

  const pathFromFd = readPathFromFd(native.value, fd)
  if (!pathFromFd.ok) return pathFromFd
  if (pathFromFd.value !== canonical) {
    return fail(
      PLATFORM_ERROR_CODES.identityUnverified,
      'F_GETPATH ' + pathFromFd.value + ' does not match the resolved canonical path ' + canonical,
    )
  }

  const directory = readDirectoryAttributes(native.value, fd)
  if (!directory.ok) return directory
  if (directory.value.fileId === 0n) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'ATTR_CMN_FILEID returned zero')
  }
  if (directory.value.fileId !== fdStat.ino) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'ATTR_CMN_FILEID does not match the directory inode')
  }
  const pathFileId = readPathFileId(native.value, canonical)
  if (!pathFileId.ok) return pathFileId
  if (pathFileId.value !== directory.value.fileId) {
    return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the path and descriptor FILEID observations differ')
  }

  const volume = readVolumeAttributes(native.value, fd)
  if (!volume.ok) return volume
  const mount = readMountAttributes(native.value, fd)
  if (!mount.ok) return mount

  const directMount = mount.value.mountPoint === '/'
    ? true
    : canonical === mount.value.mountPoint || canonical.startsWith(mount.value.mountPoint + '/')
  if (!directMount) {
    // macOS 15 mounts the data volume at /System/Volumes/Data and maps /private/var
    // through a firmlink; verify that the visible path reaches the same object
    // through the volume's mount point before trusting the volume attributes.
    const mapped = mount.value.mountPoint === '/' ? canonical : mount.value.mountPoint + canonical
    try {
      const mappedStat = statSync(mapped, { bigint: true })
      if (mappedStat.dev !== fdStat.dev || mappedStat.ino !== fdStat.ino || !mappedStat.isDirectory()) {
        return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the canonical path is not reachable through the volume mount point ' + mount.value.mountPoint)
      }
    } catch (error) {
      return fail(
        PLATFORM_ERROR_CODES.identityUnverified,
        'the canonical path is not reachable through the volume mount point ' + mount.value.mountPoint + ': ' + describeError(error),
      )
    }
  }

  const volumeUuid = volume.value.uuid
  const fileId = directory.value.fileId
  const volumeHash = sha256Hex('mrw-physical-v1|volume|darwin|' + volumeUuid)
  const objectHash = sha256Hex('mrw-physical-v1|object|darwin|' + fileId.toString(10))
  const pathFromIdEvidence = (volume.value.formatValid & VOL_CAP_FMT_PATH_FROM_ID) !== 0 && (volume.value.formatCapabilities & VOL_CAP_FMT_PATH_FROM_ID) !== 0
  const objectIdWidthEvidence = (volume.value.formatValid & VOL_CAP_FMT_64BIT_OBJECT_IDS) !== 0 && (volume.value.formatCapabilities & VOL_CAP_FMT_64BIT_OBJECT_IDS) !== 0
  const reuseInput = [
    'mrw-physical-v1',
    'reuse',
    DARWIN_PHYSICAL_PROOF.proofKind,
    DARWIN_PHYSICAL_PROOF.format,
    DARWIN_PHYSICAL_PROOF.method,
    DARWIN_PHYSICAL_PROOF.version,
    volumeUuid,
    fileId.toString(10),
    'path-from-id=' + String(pathFromIdEvidence),
    'object-id-64=' + String(objectIdWidthEvidence),
  ].join('|')
  const reuseHash = sha256Hex(reuseInput)

  return ok({
    canonical,
    volume: volumeHash,
    object: objectHash,
    reuse: reuseHash,
    volumeUuid,
    fileId,
    generation: directory.value.generation,
    formatCapabilities: volume.value.formatCapabilities,
    formatValid: volume.value.formatValid,
    mountPoint: mount.value.mountPoint,
    filesystemType: mount.value.filesystemType,
    mountSource: mount.value.mountSource,
  })
}

/** One pinned directory: an open descriptor, its evidence and a versioned anchor. */
export class AnchoredDirectory implements Anchored {
  readonly platform: Platform = 'darwin'
  /** Open directory descriptor; valid until dispose() closes it. */
  readonly fd: number
  readonly canonical: string
  readonly volume: Hash
  readonly object: Hash
  readonly reuse: Hash
  readonly anchor: PhysicalAnchor
  /** Canonical lowercase volume UUID observed from ATTR_VOL_UUID. */
  readonly volumeUuid: string
  /** Complete 64-bit ATTR_CMN_FILEID of the directory. */
  readonly fileId: bigint
  /** ATTR_CMN_GEN_COUNT content-change counter; not an anti-reuse basis. */
  readonly generation: number | null
  /** Mount point reported by fstatfs. */
  readonly mountPoint: string
  /** Filesystem type reported by fstatfs. */
  readonly filesystemType: string
  /** Mount source reported by fstatfs. */
  readonly mountSource: string
  /** ATTR_VOL_CAPABILITIES format capability bits. */
  readonly formatCapabilities: number
  /** ATTR_VOL_CAPABILITIES format validity bits. */
  readonly formatValid: number
  private closedFlag = false

  /**
   * @param fd - open O_DIRECTORY|O_NOFOLLOW descriptor owned by this anchor.
   * @param evidence - verified Darwin evidence collected from that descriptor.
   */
  constructor(fd: number, evidence: DarwinEvidence) {
    this.fd = fd
    this.canonical = evidence.canonical
    this.volume = evidence.volume
    this.object = evidence.object
    this.reuse = evidence.reuse
    this.volumeUuid = evidence.volumeUuid
    this.fileId = evidence.fileId
    this.generation = evidence.generation
    this.mountPoint = evidence.mountPoint
    this.filesystemType = evidence.filesystemType
    this.mountSource = evidence.mountSource
    this.formatCapabilities = evidence.formatCapabilities
    this.formatValid = evidence.formatValid
    this.anchor = {
      platform: 'darwin',
      proofKind: DARWIN_PHYSICAL_PROOF.proofKind,
      format: DARWIN_PHYSICAL_PROOF.format,
      method: DARWIN_PHYSICAL_PROOF.method,
      version: DARWIN_PHYSICAL_PROOF.version,
      canonical: evidence.canonical,
      volume: evidence.volume,
      object: evidence.object,
      reuse: evidence.reuse,
    }
  }

  /** Whether dispose() has closed the directory descriptor. */
  get closed(): boolean {
    return this.closedFlag
  }

  /**
   * Close the directory descriptor. Idempotent.
   * @returns resolves after the descriptor is closed.
   */
  async dispose(): Promise<void> {
    if (this.closedFlag) return
    this.closedFlag = true
    try {
      closeSync(this.fd)
    } catch (error) {
      if (errorCodeOf(error) !== 'EBADF') throw error
    }
  }
}

function recordedFailure(recorded: PhysicalAnchor): string | undefined {
  if (recorded.platform !== 'darwin') return 'the recorded anchor is not a Darwin proof'
  if (recorded.proofKind !== DARWIN_PHYSICAL_PROOF.proofKind) return 'the recorded proofKind differs from the current evidence method'
  if (recorded.format !== DARWIN_PHYSICAL_PROOF.format) return 'the recorded proof format differs from the current evidence format'
  if (recorded.method !== DARWIN_PHYSICAL_PROOF.method) return 'the recorded proof method differs from the current evidence method'
  if (recorded.version !== DARWIN_PHYSICAL_PROOF.version) return 'the recorded proof version differs from the current evidence version'
  if (typeof recorded.canonical !== 'string' || recorded.canonical.length === 0 || !isAbsolute(recorded.canonical) || hasControlCharacters(recorded.canonical)) {
    return 'the recorded canonical path is not an absolute path'
  }
  for (const [label, value] of [['volume', recorded.volume], ['object', recorded.object], ['reuse', recorded.reuse]] as const) {
    if (typeof value !== 'string' || !SHA256_HEX.test(value)) return 'the recorded ' + label + ' hash is malformed'
  }
  return undefined
}

function componentFailure(component: string): string | undefined {
  if (typeof component !== 'string' || component.length === 0) return 'empty relative component'
  if (component === '.' || component === '..') return 'dot relative component'
  if (component.includes('/') || component.includes('\\') || component.includes('\0') || hasControlCharacters(component)) {
    return 'relative component contains a separator, NUL or control character'
  }
  if (WINDOWS_DRIVE.test(component)) return 'relative component is a Windows drive escape'
  if (WINDOWS_DEVICE.test(component)) return 'relative component is a device name'
  return undefined
}

function relativeComponents(relative: Relative): Result<readonly string[]> {
  if (typeof relative !== 'object' || relative === null || !Array.isArray(relative.components)) {
    return fail(PLATFORM_ERROR_CODES.relativePathRejected, 'the relative target has no component list')
  }
  if (relative.components.length === 0) {
    return fail(PLATFORM_ERROR_CODES.relativePathRejected, 'the relative target is empty')
  }
  if (relative.components.length > MAX_RELATIVE_COMPONENTS) {
    return fail(PLATFORM_ERROR_CODES.relativePathRejected, 'the relative target exceeds ' + String(MAX_RELATIVE_COMPONENTS) + ' components')
  }
  for (const component of relative.components) {
    const reason = componentFailure(component)
    if (reason !== undefined) return fail(PLATFORM_ERROR_CODES.relativePathRejected, reason + ': ' + String(component).slice(0, 80))
  }
  return ok(relative.components)
}

function unavailablePhysicalIdentity(platform: Platform, reason: string): PhysicalIdentityAdapter {
  return {
    platform,
    async pin(_candidate: Opaque, _b: Budget): Task<Anchored> {
      return fail(PLATFORM_ERROR_CODES.capabilityMissing, reason)
    },
    compare(_fd: Anchored, _recorded: Hash): Result<'same' | 'missing' | 'changed' | 'unprovable'> {
      return ok('unprovable')
    },
    compareAnchor(_fd: Anchored, _recorded: PhysicalAnchor): Result<'same' | 'missing' | 'changed' | 'unprovable'> {
      return ok('unprovable')
    },
    beneath(_fd: Anchored, _relative: Relative): Result<Opaque> {
      return fail(PLATFORM_ERROR_CODES.capabilityMissing, reason)
    },
    resolve(_reference: Opaque): string | undefined {
      return undefined
    },
  }
}

function normalizeResolver(source: CandidateSource): CandidateResolver {
  if (typeof source === 'function') return source
  return candidate => source.resolve(candidate)
}

/**
 * Create the physical identity adapter for the current host.
 *
 * On Darwin, pin() opens the resolved candidate directory with
 * O_DIRECTORY|O_NOFOLLOW and collects volume UUID, FileID, capability and
 * mount evidence; compare() re-collects from the pinned descriptor; beneath()
 * opens children component by component without following links and returns
 * an adapter-issued Opaque that only this adapter resolves in pin()/resolve().
 * On every other platform pin/beneath fail capability-missing and compare
 * answers unprovable without simulating evidence.
 * @param options - candidate resolver, optional platform and expected owner uid.
 * @returns a PhysicalIdentity adapter bound to this process's local references.
 */
export function createPhysicalIdentity(options: PhysicalIdentityOptions): PhysicalIdentityAdapter {
  const host = resolveHostPlatform(options.platform)
  if (!host.ok) {
    const target = options.platform ?? (process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin')
    return unavailablePhysicalIdentity(target, host.error.message)
  }
  if (host.value === 'linux') {
    try { return linuxIdentity(normalizeResolver(options.resolveCandidate), relativeComponents) }
    catch (error) { return unavailablePhysicalIdentity('linux', describeError(error)) }
  }
  if (host.value !== 'darwin') {
    return unavailablePhysicalIdentity(
      host.value,
      'physical identity requires Darwin volume UUID, FileID and VOL_CAP_FMT_PATH_FROM_ID evidence; ' + host.value + ' physical identity is not implemented (NOT_VERIFIED)',
    )
  }
  const expectedUid = options.uid ?? process.getuid?.()
  if (expectedUid === undefined) {
    return unavailablePhysicalIdentity('darwin', 'the expected uid is unavailable in this process')
  }
  const resolveCandidate = normalizeResolver(options.resolveCandidate)
  const ownedReferences = new Map<Opaque, string>()
  const referenceToken = randomUUID()
  let referenceSequence = 0

  const resolveReference = (candidate: Opaque): string | undefined => ownedReferences.get(candidate) ?? resolveCandidate(candidate)

  const issueReference = (path: string): Opaque => {
    referenceSequence += 1
    const reference = ('mrw-relative:' + referenceToken + ':' + String(referenceSequence)) as Opaque
    if (ownedReferences.size >= MAX_REFERENCES) {
      const oldest = ownedReferences.keys().next().value
      if (oldest !== undefined) ownedReferences.delete(oldest)
    }
    ownedReferences.set(reference, path)
    return reference
  }

  const pin = async (candidate: Opaque, b: Budget): Task<Anchored> => {
    const denied = platformBudgetDenial(b)
    if (denied !== undefined) return denied
    const resolved = resolveReference(candidate)
    if (resolved === undefined) {
      return fail(PLATFORM_ERROR_CODES.rootMissing, 'the candidate reference does not resolve to a path')
    }
    if (resolved.length === 0 || resolved.includes('\0') || hasControlCharacters(resolved) || !isAbsolute(resolved)) {
      return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the candidate path is not a trusted absolute spelling')
    }
    let canonical: string
    try {
      canonical = realpathSync.native(resolved)
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === 'ENOENT') return fail(PLATFORM_ERROR_CODES.rootMissing, 'the root candidate does not exist: ' + resolved)
      if (code === 'ENOTDIR' || code === 'ELOOP') {
        return fail(PLATFORM_ERROR_CODES.notADirectory, 'the root candidate is not a directory: ' + resolved)
      }
      return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the root candidate cannot be resolved: ' + describeError(error))
    }
    let fd: number
    try {
      fd = openSync(canonical, OPEN_DIRECTORY_FLAGS)
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === 'ENOENT') return fail(PLATFORM_ERROR_CODES.rootMissing, 'the root candidate disappeared: ' + canonical)
      if (code === 'ENOTDIR' || code === 'ELOOP') {
        return fail(PLATFORM_ERROR_CODES.notADirectory, 'the root candidate is not a directory: ' + resolved)
      }
      return fail(PLATFORM_ERROR_CODES.identityUnverified, 'the root candidate cannot be opened as a directory: ' + describeError(error))
    }
    const evidence = collectDarwinEvidence(fd, canonical, expectedUid)
    if (!evidence.ok) {
      closeSync(fd)
      return evidence
    }
    return ok(new AnchoredDirectory(fd, evidence.value))
  }

  const compareAnchor = (anchored: Anchored, recorded: PhysicalAnchor): Result<'same' | 'missing' | 'changed' | 'unprovable'> => {
    if (!(anchored instanceof AnchoredDirectory) || anchored.platform !== 'darwin' || anchored.closed) return ok('unprovable')
    const recordedProblem = recordedFailure(recorded)
    if (recordedProblem !== undefined) return ok('unprovable')
    const native = darwinNative()
    if (!native.ok) return ok('unprovable')
    const currentPath = readPathFromFd(native.value, anchored.fd)
    if (!currentPath.ok) return ok('unprovable')
    let pathInfo: BigIntStats
    try {
      pathInfo = lstatSync(currentPath.value, { bigint: true })
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return ok('missing')
      return ok('unprovable')
    }
    let heldInfo: BigIntStats
    try {
      heldInfo = fstatSync(anchored.fd, { bigint: true })
    } catch {
      /* a closed or replaced descriptor cannot prove the object */
      return ok('unprovable')
    }
    if (!pathInfo.isDirectory() || pathInfo.dev !== heldInfo.dev || pathInfo.ino !== heldInfo.ino) {
      return ok('changed')
    }
    const evidence = collectDarwinEvidence(anchored.fd, currentPath.value, expectedUid)
    if (!evidence.ok) {
      return evidence.error.code === PLATFORM_ERROR_CODES.rootMissing ? ok('missing') : ok('unprovable')
    }
    const current = evidence.value
    if (current.volume !== recorded.volume || current.object !== recorded.object || current.canonical !== recorded.canonical) {
      return ok('changed')
    }
    if (current.reuse !== recorded.reuse) return ok('unprovable')
    return ok('same')
  }

  const compare = (anchored: Anchored, recorded: Hash): Result<'same' | 'missing' | 'changed' | 'unprovable'> => {
    if (!(anchored instanceof AnchoredDirectory) || anchored.platform !== 'darwin' || anchored.closed) return ok('unprovable')
    if (typeof recorded !== 'string' || !SHA256_HEX.test(recorded)) return ok('unprovable')
    const native = darwinNative()
    if (!native.ok) return ok('unprovable')
    const currentPath = readPathFromFd(native.value, anchored.fd)
    if (!currentPath.ok) return ok('unprovable')
    let pathInfo: BigIntStats
    try {
      pathInfo = lstatSync(currentPath.value, { bigint: true })
    } catch (error) {
      return ok(errorCodeOf(error) === 'ENOENT' ? 'missing' : 'unprovable')
    }
    let heldInfo: BigIntStats
    try {
      heldInfo = fstatSync(anchored.fd, { bigint: true })
    } catch {
      return ok('unprovable')
    }
    if (!pathInfo.isDirectory() || pathInfo.dev !== heldInfo.dev || pathInfo.ino !== heldInfo.ino) {
      return ok('changed')
    }
    const evidence = collectDarwinEvidence(anchored.fd, currentPath.value, expectedUid)
    if (!evidence.ok) {
      return ok(evidence.error.code === PLATFORM_ERROR_CODES.rootMissing ? 'missing' : 'unprovable')
    }
    const current = evidence.value
    const observed: PhysicalAnchor = {
      platform: 'darwin',
      proofKind: DARWIN_PHYSICAL_PROOF.proofKind,
      format: DARWIN_PHYSICAL_PROOF.format,
      method: DARWIN_PHYSICAL_PROOF.method,
      version: DARWIN_PHYSICAL_PROOF.version,
      canonical: current.canonical,
      volume: current.volume,
      object: current.object,
      reuse: current.reuse,
    }
    return ok(physicalAnchorDigest(observed) === recorded ? 'same' : 'changed')
  }

  const beneath = (anchored: Anchored, relative: Relative): Result<Opaque> => {
    if (!(anchored instanceof AnchoredDirectory) || anchored.platform !== 'darwin' || anchored.closed) {
      return fail(PLATFORM_ERROR_CODES.relativePathRejected, 'the anchor handle is closed or was not issued by this adapter')
    }
    const components = relativeComponents(relative)
    if (!components.ok) return components
    const native = darwinNative()
    if (!native.ok) return fail(PLATFORM_ERROR_CODES.identityUnverified, native.error.message)
    let currentFd = anchored.fd
    let expectedParent = anchored.canonical
    const opened: number[] = []
    try {
      for (let index = 0; index < components.value.length; index += 1) {
        const name = components.value[index]
        if (name === undefined) return fail(PLATFORM_ERROR_CODES.relativePathRejected, 'the relative target is malformed')
        const last = index === components.value.length - 1
        const flags = constants.O_RDONLY | O_NOFOLLOW | CLOEXEC | O_NONBLOCK | (last ? 0 : O_DIRECTORY)
        const childFd = native.value.openat(currentFd, name, flags)
        if (childFd < 0) {
          const value = native.value.koffi.errno()
          let code: string = 'EIO'
          if (value > 0) {
            try {
              code = getSystemErrorName(-value)
            } catch {
              code = 'EIO'
            }
          }
          if (code === 'ENOENT') return fail(PLATFORM_ERROR_CODES.relativeMissing, 'the relative child does not exist: ' + name)
          if (code === 'ENOTDIR') return fail(PLATFORM_ERROR_CODES.notADirectory, 'a relative component is not a directory: ' + name)
          if (code === 'ELOOP') return fail(PLATFORM_ERROR_CODES.relativePathRejected, 'the relative child is a symbolic link: ' + name)
          return fail(PLATFORM_ERROR_CODES.relativePathRejected, 'the relative child cannot be opened: ' + name + ' (' + code + ')')
        }
        opened.push(childFd)
        let info: BigIntStats
        try {
          info = fstatSync(childFd, { bigint: true })
        } catch (error) {
          return fail(PLATFORM_ERROR_CODES.identityUnverified, 'cannot inspect the relative child: ' + describeError(error))
        }
        const childPath = readPathFromFd(native.value, childFd)
        if (!childPath.ok) return childPath
        if (dirname(childPath.value) !== expectedParent) {
          return fail(PLATFORM_ERROR_CODES.relativePathRejected, 'the relative child is no longer beneath the anchored directory')
        }
        if (!last) {
          if (!info.isDirectory()) {
            return fail(PLATFORM_ERROR_CODES.notADirectory, 'a relative component is not a directory: ' + name)
          }
          currentFd = childFd
          expectedParent = childPath.value
          continue
        }
        if (!info.isFile() && !info.isDirectory()) {
          return fail(PLATFORM_ERROR_CODES.relativePathRejected, 'the relative target is not a regular file or directory: ' + name)
        }
        return ok(issueReference(childPath.value))
      }
      return fail(PLATFORM_ERROR_CODES.relativePathRejected, 'the relative target is empty')
    } finally {
      for (const fd of opened) {
        try {
          closeSync(fd)
        } catch {
          /* the child descriptor is already closed or invalidated; the anchor descriptor is never in this list */
        }
      }
    }
  }

  return {
    platform: 'darwin',
    pin,
    compare,
    compareAnchor,
    beneath,
    resolve: reference => ownedReferences.get(reference),
  }
}
