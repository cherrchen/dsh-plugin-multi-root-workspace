/** Win32 NTFS file state, staged writes and no-replace publish, all by handle.
 *
 * Foundational primitives for the Windows initiator: a source read handle and
 * an exclusive staging handle inside a pinned, NTFS-verified directory. The
 * directory's ancestor chain is pinned read/write-shared but never
 * delete-shared for the object's whole lifetime — deleting or moving a pinned
 * directory object itself is refused — and a dedicated, identity-verified
 * parent handle anchors every child operation: files are opened by `NtCreateFile`
 * relative to it and renamed by `NtSetInformationFile` relative to it, so no
 * absolute path is ever re-resolved against a mutable ancestor while mutating.
 *
 * Consumer imports do not grant a Windows initiator capability; the file
 * layer is not a transfer authority.
 * win32 x64/arm64 only; koffi is resolved lazily through the host copy.
 */

import { win32 } from 'node:path'
import { loadHostKoffiSync, type Koffi } from './koffi.ts'
import { windowsPrivateFileSecurity, windowsSecurityRefusalReason } from './windows-private-file-security.ts'
import { assertWindowsHandlePath, pinWindowsDirectoryChain, readWindowsPathIdentity, type WindowsPathGuard } from './windows-path-guard.ts'
import type { NativeApi, NativeFunction, NativePointer } from './windows-native.ts'

const GENERIC_READ = 0x80000000
/** GENERIC_READ | SYNCHRONIZE — FILE_SYNCHRONOUS_IO_NONALERT opens require the
 * SYNCHRONIZE right or NtCreateFile fails INVALID_PARAMETER. */
const SOURCE_ACCESS = 0x80100000
/** GENERIC_READ | GENERIC_WRITE | DELETE | SYNCHRONIZE — the stage must read
 * back its own bytes, rename itself and mark itself delete-on-close. */
const STAGE_ACCESS = 0xc0110000
const SHARE_READ = 0x1
const SHARE_READ_WRITE = 0x3
/** FILE_SHARE_DELETE — a rename-by-handle is itself a delete operation, so the
 * stage handle must permit it; still no read or write sharing for anyone else. */
const SHARE_DELETE = 0x4
const OPEN_EXISTING = 3
/** FILE_OPEN (relative open) / FILE_CREATE (relative create). */
const NT_OPEN = 1
const NT_CREATE = 2
/** BACKUP_SEMANTICS | OPEN_REPARSE_POINT for the parent handle. */
const HANDLE_FLAGS = 0x02200000
/** FILE_OPEN_REPARSE_POINT | FILE_NON_DIRECTORY_FILE |
 * FILE_SYNCHRONOUS_IO_NONALERT for relative file opens. */
const NT_OPEN_OPTIONS = 0x200060
/** FILE_OPEN_REPARSE_POINT | FILE_DIRECTORY_FILE |
 * FILE_SYNCHRONOUS_IO_NONALERT for the private-directory create. */
const NT_DIR_OPTIONS = 0x200021
const FILE_ATTRIBUTE_NORMAL = 0x80
const FILE_TYPE_DISK = 1
const FILE_ATTRIBUTE_DIRECTORY = 0x10
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
const FILE_BEGIN = 0
const FILE_INFO_BASIC = 0
const FILE_INFO_DISPOSITION = 4
const NT_INFO_RENAME = 10
const DRIVE_FIXED = 3
/** OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE. */
const OBJ_ATTRIBUTES = 0x1040
/** DOS device basenames (with extension or trailing space already split off). */
const DOS_DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])$/iu

const invalidPath = (): Error => withWindowsFileAccessReason(Object.assign(new Error('Invalid local Windows path'), { code: 'EINVAL' }), 'invalid-path')

/** Stable local refusals. They never carry a path, SID, DACL byte or secret;
 * callers map them to a fixed user-facing diagnostic. */
export type WindowsFileAccessReason =
  | 'unsupported-platform'
  | 'unsupported-filesystem'
  | 'invalid-path'
  | 'path-missing'
  | 'path-reparse-point'
  | 'path-not-directory'
  | 'path-redirected'
  | 'access-denied'
  | 'busy'
  | 'io-failed'
  | 'native-unavailable'
  | 'native-security-unavailable'
  | 'native-security-verification-failed'
  | 'native-verification-failed'
  | 'owner-mismatch'
  | 'dacl-missing'
  | 'dacl-inherited'
  | 'acl-inheritance-enabled'
  | 'dacl-malformed'
  | 'untrusted-ace'
  | 'owner-grant-missing'
  | 'file-reparse-point'
  | 'file-not-regular'
  | 'file-multiple-links'

/** Attach a stable reason to an error without changing its message or code. */
export function withWindowsFileAccessReason<T extends Error>(error: T, reason: WindowsFileAccessReason): T {
  Object.defineProperty(error, 'windowsFileReason', { value: reason, configurable: true })
  return error
}

function ownReason(error: unknown): WindowsFileAccessReason | undefined {
  const direct = (error as { windowsFileReason?: unknown } | undefined)?.windowsFileReason
  if (typeof direct === 'string') return direct as WindowsFileAccessReason
  const security = windowsSecurityRefusalReason(error)
  if (security !== undefined) return security
  return undefined
}

/** Classify a Windows store/open failure into a stable, path-free reason. */
export function windowsFileAccessReason(error: unknown): WindowsFileAccessReason | undefined {
  const seen = new Set<unknown>()
  const visit = (candidate: unknown): WindowsFileAccessReason | undefined => {
    if (candidate === null || typeof candidate !== 'object' || seen.has(candidate)) return undefined
    seen.add(candidate)
    const direct = ownReason(candidate)
    if (direct !== undefined) return direct
    const status = (candidate as { win32?: unknown }).win32
    if (typeof status === 'number') return status === 2 || status === 3 ? 'path-missing' : status === 5 ? 'access-denied' : status === 32 || status === 33 ? 'busy' : 'io-failed'
    const nested = (candidate as { errors?: unknown }).errors
    if (Array.isArray(nested)) {
      for (const child of nested) {
        const reason = visit(child)
        if (reason !== undefined) return reason
      }
    }
    const cause = (candidate as { cause?: unknown }).cause
    if (cause !== undefined) {
      const reason = visit(cause)
      if (reason !== undefined) return reason
    }
    const message = (candidate as { message?: unknown }).message
    if (typeof message === 'string') {
      if (message.includes('reparse point')) return 'path-reparse-point'
      if (message.includes('not a directory') || message.includes('plain directory')) return 'path-not-directory'
      if (message.includes('Invalid local Windows path')) return 'invalid-path'
      if (message.includes('inheritable')) return 'access-denied'
      if (message.includes('GetFileInformationByHandle') || message.includes('GetHandleInformation') || message.includes('GetFinalPathNameByHandleW')) return 'native-verification-failed'
      if (message.includes('path exceeds the final-name bound')) return 'path-redirected'
      if (message.includes('resolves to')) return 'path-redirected'
      if (message.includes('non-local device') || message.includes('network')) return 'unsupported-filesystem'
      if (message.includes('not a disk file')) return 'file-not-regular'
      if (message.includes('links')) return 'file-multiple-links'
      if (message.includes('requires win32')) return 'unsupported-platform'
      if (message.includes('(Win32 2)') || message.includes('(Win32 3)')) return 'path-missing'
      if (message.includes('(Win32 5)')) return 'access-denied'
    }
    return undefined
  }
  return visit(error)
}

/** A single lexical file name segment — never a path, stream, or device, and
 * short enough to fit a UNICODE_STRING MaximumLength. */
export function checkWindowsFileName(name: string): void {
  if (name.length === 0 || name.length > 255 || name === '.' || name === '..' || /[<>:"/\\|?*]/.test(name)
    || /[. ]$/.test(name) || DOS_DEVICE.test(name.split('.', 1)[0]!.trimEnd())) {
    throw invalidPath()
  }
  for (const char of name) {
    const code = char.charCodeAt(0)
    if (code < 32 || code === 127) throw invalidPath()
  }
}

/** Canonical drive-absolute DOS spelling; UNC, ADS, devices and traversal refuse. */
export function normalizeWindowsFilePath(path: string): string {
  const raw = path.replaceAll('/', '\\')
  if (!/^[a-z]:\\/i.test(raw)) throw invalidPath()
  // One trailing separator normalizes away; a repeated one leaves an empty
  // segment that refuses below.
  const trimmed = raw.length > 3 && raw.endsWith('\\') ? raw.slice(0, -1) : raw
  if (trimmed.length <= 3) return `${trimmed[0]}:\\`
  for (const segment of trimmed.slice(3).split('\\')) checkWindowsFileName(segment)
  return trimmed
}

/** Live byte state of a bound file, read fresh on every call. */
export interface WindowsFileState {
  readonly size: bigint
  readonly links: number
  readonly volumeSerial: number
  readonly fileIndex: bigint
  /** 100ns FILETIME units, signed like the kernel reports them. */
  readonly lastWrite: bigint
  readonly change: bigint
}

/** One open file bound to its parent directory. */
export interface WindowsBoundFile {
  readonly path: string
  readonly stage: boolean
  read(buffer: Buffer, position: number): number
  write(buffer: Buffer, position: number): void
  flush(): void
  state(): WindowsFileState
  /** Verify the handle still sits at `directory/name`. */
  assertAt(name: string): void
  /** Publish the staged bytes under `name`; never replaces an existing file. */
  renameNoReplace(name: string): void
  /** Publish the staged bytes over `name`, replacing it — only inside a
   * `requirePrivate` parent (revisioned stores). The parent's ACL and the
   * target's own protection are re-proven before the swap; absent or
   * untrusted targets refuse instead of being silently replaced. Ordinary
   * transfers keep using `renameNoReplace`. */
  replacePrivate(name: string, expected?: WindowsFileState): void
  /** Mark the staged file delete-on-close; refused once published. */
  removeOnClose(): void
  /** Re-prove the owner/DACL on this same live file and its private parent. */
  assertPrivate(): void
  close(): void
}

/** A pinned NTFS directory that hands out source and staging file handles. */
export interface WindowsFileDirectory {
  readonly path: string
  openRead(name: string): WindowsBoundFile
  createStage(name: string): WindowsBoundFile
  /** Create `name` as a new owner-protected directory; an existing child is
   * never adopted. */
  createPrivateDirectory(name: string): void
  /** Unlink only a proven, locally opened private file; absence is a no-op.
   * When `expected` is supplied, the opened file must be that same identity. */
  removePrivate(name: string, expected?: Pick<WindowsFileState, 'volumeSerial' | 'fileIndex'>): void
  /** Refused while any handed-out file handle is still open. */
  close(): void
}

interface WindowsFileBindings {
  readonly api: NativeApi
  readonly koffi: Koffi
  readonly privateSecurity: () => ReturnType<typeof windowsPrivateFileSecurity>
}

let nativeBindings: WindowsFileBindings | undefined

function bindings(): WindowsFileBindings {
  if (nativeBindings !== undefined) return nativeBindings
  const koffi = loadHostKoffiSync()
  const kernel32 = koffi.load('kernel32.dll')
  const ntdll = koffi.load('ntdll.dll')
  const bind = (library: ReturnType<Koffi['load']>, name: string, returns: string, args: readonly string[]): NativeFunction =>
    library.func(name, returns, [...args]) as unknown as NativeFunction
  const api: NativeApi = {
    createFileW: bind(kernel32, 'CreateFileW', 'intptr', ['str16', 'uint32', 'uint32', 'void*', 'uint32', 'uint32', 'void*']),
    getFileInformationByHandle: bind(kernel32, 'GetFileInformationByHandle', 'int', ['intptr', 'void*']),
    getFileInformationByHandleEx: bind(kernel32, 'GetFileInformationByHandleEx', 'int', ['intptr', 'int', 'void*', 'uint32']),
    getFinalPathNameByHandleW: bind(kernel32, 'GetFinalPathNameByHandleW', 'uint32', ['intptr', 'void*', 'uint32', 'uint32']),
    getHandleInformation: bind(kernel32, 'GetHandleInformation', 'int', ['intptr', 'void*']),
    getFileType: bind(kernel32, 'GetFileType', 'uint32', ['intptr']),
    setFilePointerEx: bind(kernel32, 'SetFilePointerEx', 'int', ['intptr', 'int64', 'void*', 'uint32']),
    readFile: bind(kernel32, 'ReadFile', 'int', ['intptr', 'void*', 'uint32', 'void*', 'void*']),
    writeFile: bind(kernel32, 'WriteFile', 'int', ['intptr', 'void*', 'uint32', 'void*', 'void*']),
    flushFileBuffers: bind(kernel32, 'FlushFileBuffers', 'int', ['intptr']),
    setFileInformationByHandle: bind(kernel32, 'SetFileInformationByHandle', 'int', ['intptr', 'int', 'void*', 'uint32']),
    closeHandle: bind(kernel32, 'CloseHandle', 'int', ['intptr']),
    getDriveTypeW: bind(kernel32, 'GetDriveTypeW', 'uint32', ['str16']),
    getVolumeInformationW: bind(kernel32, 'GetVolumeInformationW', 'int', ['str16', 'void*', 'uint32', 'void*', 'void*', 'void*', 'void*', 'uint32']),
    getLastError: bind(kernel32, 'GetLastError', 'uint32', []),
    ntCreateFile: bind(ntdll, 'NtCreateFile', 'int32', ['void*', 'uint32', 'void*', 'void*', 'void*', 'uint32', 'uint32', 'uint32', 'uint32', 'void*', 'uint32']),
    ntSetInformationFile: bind(ntdll, 'NtSetInformationFile', 'int32', ['intptr', 'void*', 'void*', 'uint32', 'int32']),
    rtlNtStatusToDosError: bind(ntdll, 'RtlNtStatusToDosError', 'uint32', ['int32']),
  }
  // ACL machinery binds lazily — only a stage create or a private check pays it.
  let security: ReturnType<typeof windowsPrivateFileSecurity> | undefined
  return nativeBindings = { api, koffi, privateSecurity: () => security ??= windowsPrivateFileSecurity(koffi) }
}

const isInvalidHandle = (handle: NativePointer): boolean =>
  handle === null || handle === undefined
    || BigInt(handle as bigint) === -1n || BigInt(handle as bigint) === 0n
    || BigInt(handle as bigint) === 0xffffffffffffffffn

/** Win32 status → errno code; `status` is either GetLastError or the
 * RtlNtStatusToDosError mapping of an NTSTATUS — never file bytes. */
function failure(api: NativeApi, operation: string, status = Number(api.getLastError!())): never {
  const code = status === 2 || status === 3 ? 'ENOENT'
    : status === 80 || status === 183 ? 'EEXIST'
    : status === 32 || status === 33 ? 'EBUSY'
    : status === 5 ? 'EACCES'
    : status === 39 || status === 112 ? 'ENOSPC'
    : 'EIO'
  const reason: WindowsFileAccessReason = status === 2 || status === 3 ? 'path-missing'
    : status === 5 ? 'access-denied'
    : status === 32 || status === 33 ? 'busy'
    : 'io-failed'
  throw withWindowsFileAccessReason(Object.assign(new Error(`${operation}: Win32 ${status}`), { code, win32: status }), reason)
}

/** Canonical-path, non-reparse real-directory verification shared by the
 * dedicated parent and freshly created private directories. */
function assertPlainDirectory(api: NativeApi, handle: NativePointer, expected: string): void {
  assertWindowsHandlePath(api, handle, expected)
  const identity = readWindowsPathIdentity(api, handle)
  if ((identity.attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
    throw withWindowsFileAccessReason(new Error(`the Windows file directory is a reparse point: ${expected}`), 'path-reparse-point')
  }
  if ((identity.attributes & FILE_ATTRIBUTE_DIRECTORY) === 0) {
    throw withWindowsFileAccessReason(new Error(`the Windows file directory is not a plain directory: ${expected}`), 'path-not-directory')
  }
}

/** Open `name` relative to the verified `parent` directory handle via
 * NtCreateFile — the kernel resolves the name against the handle, so a mutable
 * ancestor spelling can never be re-resolved mid-mutation. `descriptor` is an
 * optional security descriptor for the created object (stage/private only). */
function openRelative(koffi: Koffi, api: NativeApi, parent: NativePointer, name: string, mode: 'source' | 'stage' | 'directory' | 'delete', descriptor = 0n): NativePointer {
  const isDirectory = mode === 'directory'
  const stage = mode === 'stage'
  const remove = mode === 'delete'
  const nameBytes = Buffer.from(`${name}\0`, 'utf16le')
  const wide = koffi.alloc('uint8_t', nameBytes.length)
  const unicode = koffi.alloc('uint8_t', 16)
  try {
    koffi.encode(wide, 'uint8_t', nameBytes, nameBytes.length)
    // UNICODE_STRING { Length (no NUL), MaximumLength (with NUL), Buffer }.
    const us = Buffer.alloc(16)
    us.writeUInt16LE(nameBytes.length - 2, 0)
    us.writeUInt16LE(nameBytes.length, 2)
    us.writeBigUInt64LE(koffi.address(wide), 8)
    koffi.encode(unicode, 'uint8_t', us, us.length)
    // OBJECT_ATTRIBUTES { Length, RootDirectory, ObjectName, Attributes, … }.
    const oa = Buffer.alloc(48)
    oa.writeUInt32LE(oa.length, 0)
    oa.writeBigUInt64LE(BigInt(parent as number), 8)
    oa.writeBigUInt64LE(koffi.address(unicode), 16)
    oa.writeUInt32LE(OBJ_ATTRIBUTES, 24)
    oa.writeBigUInt64LE(descriptor, 32) // SecurityDescriptor
    const out = Buffer.alloc(8)
    const status = api.ntCreateFile!(out, stage ? STAGE_ACCESS : remove ? SOURCE_ACCESS | 0x10000 : SOURCE_ACCESS, oa, Buffer.alloc(16), null, FILE_ATTRIBUTE_NORMAL,
      stage ? SHARE_DELETE : isDirectory ? SHARE_READ_WRITE : remove ? 0 : SHARE_READ,
      mode === 'source' || remove ? NT_OPEN : NT_CREATE, isDirectory ? NT_DIR_OPTIONS : NT_OPEN_OPTIONS, null, 0)
    if (status !== 0) failure(api, mode === 'source' ? 'open relative source' : remove ? 'open private file for deletion' : isDirectory ? 'create relative directory' : 'create relative stage', Number(api.rtlNtStatusToDosError!(status)))
    return out.readBigInt64LE()
  } finally {
    koffi.free(unicode)
    koffi.free(wide)
  }
}

const sameWindowsFileState = (expected: WindowsFileState, actual: WindowsFileState): boolean =>
  actual.volumeSerial === expected.volumeSerial && actual.fileIndex === expected.fileIndex
  && actual.lastWrite === expected.lastWrite && actual.change === expected.change
  && actual.size === expected.size && actual.links === expected.links

function boundFile(api: NativeApi, handle: NativePointer, parent: NativePointer, directory: string, path: string, stage: boolean, onClosed: () => void, assertProtection: () => void, checkPrivateReplacement?: (name: string, expected?: WindowsFileState) => void): WindowsBoundFile {
  let closed = false
  let renamed = false
  const live = (): void => {
    if (closed) throw Object.assign(new Error('file handle is closed'), { code: 'EBADF' })
  }
  const stageOnly = (operation: string): void => {
    if (!stage) throw Object.assign(new Error(`${operation} requires a staging file handle`), { code: 'EPERM' })
  }
  const seek = (position: number): void => {
    if (!Number.isSafeInteger(position) || position < 0) throw invalidPath()
    if (api.setFilePointerEx!(handle, position, null, FILE_BEGIN) === 0) failure(api, 'seek file')
  }
  const publish = (name: string, replace: boolean, expected?: WindowsFileState): void => {
    live()
    stageOnly('rename file')
    if (renamed) throw Object.assign(new Error('a published file cannot be renamed again'), { code: 'EPERM' })
    // The stage handle is delete-shared and may have been displaced by another
    // caller: publish only the object still provably at its own staged name.
    assertWindowsHandlePath(api, handle, path)
    checkWindowsFileName(name)
    if (replace) {
      // Replacing publish is reserved for a verified private parent: re-prove
      // the directory ACL and the target's own protection before the kernel
      // swap so an absent or untrusted object is never silently replaced.
      if (checkPrivateReplacement === undefined) throw Object.assign(new Error('replacement requires a checked private directory'), { code: 'EPERM' })
      checkPrivateReplacement(name, expected)
    }
    const nameBytes = Buffer.from(name, 'utf16le')
    // FILE_RENAME_INFO: ReplaceIfExists @0, RootDirectory=parent @8,
    // FileNameLength (bytes) @16, UTF-16LE relative name @20.
    const info = Buffer.alloc(Math.max(24, 20 + nameBytes.length + 2))
    if (replace) info[0] = 1
    info.writeBigUInt64LE(BigInt(parent as number), 8)
    info.writeUInt32LE(nameBytes.length, 16)
    nameBytes.copy(info, 20)
    if (checkPrivateReplacement !== undefined) assertProtection()
    const status = api.ntSetInformationFile!(handle, Buffer.alloc(16), info, info.length, NT_INFO_RENAME)
    if (status !== 0) failure(api, replace ? 'replace private file' : 'rename file without replace', Number(api.rtlNtStatusToDosError!(status)))
    renamed = true
    try {
      assertWindowsHandlePath(api, handle, win32.join(directory, name))
      if (checkPrivateReplacement !== undefined) assertProtection()
    } catch (error) {
      throw Object.assign(new Error('the published name could not be verified'), { code: 'publish-unverified', cause: error })
    }
  }
  return {
    path, stage,
    read(buffer, position) {
      live()
      seek(position)
      const count = Buffer.alloc(4)
      if (api.readFile!(handle, buffer, buffer.length, count, null) === 0) failure(api, 'read file')
      return count.readUInt32LE(0)
    },
    write(buffer, position) {
      live()
      stageOnly('write file')
      seek(position)
      for (let offset = 0; offset < buffer.length;) {
        const count = Buffer.alloc(4)
        if (api.writeFile!(handle, buffer.subarray(offset), buffer.length - offset, count, null) === 0) failure(api, 'write file')
        const written = count.readUInt32LE(0)
        if (written === 0) throw Object.assign(new Error('write file: Win32 made no progress'), { code: 'EIO' })
        offset += written
      }
    },
    flush() {
      live()
      stageOnly('flush file')
      if (api.flushFileBuffers!(handle) === 0) failure(api, 'flush file')
    },
    state() {
      live()
      const info = Buffer.alloc(52) // BY_HANDLE_FILE_INFORMATION
      if (api.getFileInformationByHandle!(handle, info) === 0) failure(api, 'inspect file')
      const basic = Buffer.alloc(40) // FILE_BASIC_INFO
      if (api.getFileInformationByHandleEx!(handle, FILE_INFO_BASIC, basic, basic.length) === 0) failure(api, 'inspect file times')
      return {
        size: (BigInt(info.readUInt32LE(32)) << 32n) | BigInt(info.readUInt32LE(36)),
        links: info.readUInt32LE(40),
        volumeSerial: info.readUInt32LE(28),
        fileIndex: (BigInt(info.readUInt32LE(44)) << 32n) | BigInt(info.readUInt32LE(48)),
        lastWrite: basic.readBigInt64LE(16),
        change: basic.readBigInt64LE(24),
      }
    },
    assertAt(name) {
      live()
      checkWindowsFileName(name)
      assertWindowsHandlePath(api, handle, win32.join(directory, name))
    },
    renameNoReplace: name => publish(name, false),
    replacePrivate: (name, expected) => publish(name, true, expected),
    removeOnClose() {
      live()
      stageOnly('remove file')
      if (renamed) throw Object.assign(new Error('a published file cannot be marked delete-on-close'), { code: 'EPERM' })
      // A displaced stage must never be marked for deletion by name.
      assertWindowsHandlePath(api, handle, path)
      if (api.setFileInformationByHandle!(handle, FILE_INFO_DISPOSITION, Buffer.from([1]), 1) === 0) failure(api, 'mark file delete-on-close')
    },
    assertPrivate() {
      live()
      assertProtection()
    },
    close() {
      if (closed) return
      if (api.closeHandle!(handle) === 0) failure(api, 'close file')
      closed = true
      onClosed()
    },
  }
}

/**
 * Verify `path` is a canonical directory on a fixed local NTFS volume, pin its
 * ancestor chain read/write-shared but never delete-shared (renames of the
 * pinned objects themselves refuse), open a dedicated identity-verified parent
 * handle, and hand out file handles relative to it. Refuses to close while any
 * handed-out file handle is still open.
 */
export function openWindowsFileDirectory(path: string, options: { readonly requirePrivate?: boolean } = {}): WindowsFileDirectory {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) {
    throw withWindowsFileAccessReason(new Error('Windows NTFS file handles require win32 x64/arm64'), 'unsupported-platform')
  }
  const requirePrivate = options.requirePrivate === true
  let bound: WindowsFileBindings
  try {
    bound = bindings()
  } catch (error) {
    throw withWindowsFileAccessReason(error instanceof Error ? error : new Error('Windows file bindings are unavailable'), 'native-unavailable')
  }
  const { api, koffi, privateSecurity } = bound
  const directory = normalizeWindowsFilePath(path)
  const drive = win32.parse(directory).root
  if (api.getDriveTypeW!(drive) !== DRIVE_FIXED) {
    throw withWindowsFileAccessReason(invalidPath(), 'unsupported-filesystem')
  }
  const fsName = Buffer.alloc(64)
  if (api.getVolumeInformationW!(drive, null, 0, null, null, null, fsName, 32) === 0) {
    failure(api, 'inspect volume filesystem')
  }
  if (fsName.toString('utf16le').split('\0', 1)[0] !== 'NTFS') {
    throw withWindowsFileAccessReason(new Error(`the Windows file directory requires an NTFS volume: ${drive}`), 'unsupported-filesystem')
  }
  let pins: WindowsPathGuard | undefined
  let parent: NativePointer | undefined
  try {
    pins = pinWindowsDirectoryChain(api, [directory])
    // Dedicated parent handle: same canonical-path and non-reparse directory
    // verification as the pins, then it anchors every relative child call.
    parent = api.createFileW!(directory, GENERIC_READ, SHARE_READ_WRITE, null, OPEN_EXISTING, HANDLE_FLAGS, null)
    if (isInvalidHandle(parent)) failure(api, 'open file directory')
    assertPlainDirectory(api, parent, directory)
    // A private store additionally proves the directory's own ACL is
    // owner-bounded before any child handle is ever minted from it.
    if (requirePrivate) privateSecurity().assertPrivate(parent)
  } catch (error) {
    try {
      if (parent !== undefined && !isInvalidHandle(parent)) api.closeHandle!(parent)
    } finally {
      pins?.close()
    }
    throw error
  }
  let closed = false
  let liveFiles = 0
  const live = (): void => {
    if (closed) throw Object.assign(new Error('file directory is closed'), { code: 'EBADF' })
  }
  const proveFile = (handle: NativePointer, candidate: string, verifyPrivate: boolean): ReturnType<typeof readWindowsPathIdentity> => {
    assertWindowsHandlePath(api, handle, candidate)
    if (api.getFileType!(handle) !== FILE_TYPE_DISK) {
      throw withWindowsFileAccessReason(new Error(`the Windows file is not a disk file: ${candidate}`), 'file-not-regular')
    }
    const identity = readWindowsPathIdentity(api, handle)
    if ((identity.attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
      throw withWindowsFileAccessReason(new Error(`the Windows file is a reparse point: ${candidate}`), 'file-reparse-point')
    }
    if ((identity.attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0) {
      throw withWindowsFileAccessReason(new Error(`the Windows file is a directory: ${candidate}`), 'file-not-regular')
    }
    if (identity.links !== 1) {
      throw withWindowsFileAccessReason(new Error(`the Windows file has ${identity.links} links: ${candidate}`), 'file-multiple-links')
    }
    if (verifyPrivate) privateSecurity().assertPrivate(handle)
    return identity
  }
  const open = (name: string, stage: boolean): WindowsBoundFile => {
    live()
    checkWindowsFileName(name)
    const candidate = win32.join(directory, name)
    if (requirePrivate) privateSecurity().assertPrivate(parent!)
    // Every stage is born with an owner-only protected DACL — the POSIX-0600
    // analogue — applied at kernel object creation, never by path afterwards.
    const handle = stage
      ? privateSecurity().withDescriptor(descriptor => openRelative(koffi, api, parent!, name, 'stage', descriptor))
      : openRelative(koffi, api, parent!, name, 'source')
    try {
      // Stage handles always prove their create-time DACL stuck; a private
      // store applies the same boundary to source reads.
      proveFile(handle, candidate, stage || requirePrivate)
    } catch (error) {
      try {
        if (stage) api.setFileInformationByHandle!(handle, FILE_INFO_DISPOSITION, Buffer.from([1]), 1)
      } finally {
        api.closeHandle!(handle)
      }
      throw error
    }
    liveFiles += 1
    const assertProtection = (): void => {
      if (requirePrivate) privateSecurity().assertPrivate(parent!)
      privateSecurity().assertPrivate(handle)
    }
    // A private store also hands each stage a replacement gate: re-prove the
    // parent's ACL and re-verify the target through a fresh source open so a
    // replace publish can only ever land on an existing, trusted file.
    const checkPrivateReplacement = requirePrivate
      ? (target: string, expected?: WindowsFileState): void => {
        privateSecurity().assertPrivate(parent!)
        const targetHandle = open(target, false)
        try {
          if (expected !== undefined && !sameWindowsFileState(expected, targetHandle.state())) {
            throw Object.assign(new Error('the protected replacement target changed'), { code: 'EBUSY' })
          }
        } finally {
          targetHandle.close()
        }
      }
      : undefined
    return boundFile(api, handle, parent!, directory, candidate, stage, () => { liveFiles -= 1 }, assertProtection, checkPrivateReplacement)
  }
  return {
    path: directory,
    openRead: name => open(name, false),
    createStage: name => open(name, true),
    createPrivateDirectory(name) {
      live()
      checkWindowsFileName(name)
      if (requirePrivate) privateSecurity().assertPrivate(parent!)
      const handle = privateSecurity().withDescriptor(descriptor => openRelative(koffi, api, parent!, name, 'directory', descriptor))
      try {
        assertPlainDirectory(api, handle, win32.join(directory, name))
        privateSecurity().assertPrivate(handle)
      } finally {
        // On a failed proof the descriptor-protected artifact stays on disk —
        // reported, never deleted by path.
        if (api.closeHandle!(handle) === 0) failure(api, 'close private directory')
      }
    },
    removePrivate(name, expected) {
      live()
      checkWindowsFileName(name)
      if (!requirePrivate) throw Object.assign(new Error('deletion requires a checked private directory'), { code: 'EPERM' })
      privateSecurity().assertPrivate(parent!)
      let handle: NativePointer
      try {
        handle = openRelative(koffi, api, parent!, name, 'delete')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
      }
      try {
        const identity = proveFile(handle, win32.join(directory, name), true)
        if (expected !== undefined && (identity.fileIndex !== expected.fileIndex || identity.volumeSerial !== expected.volumeSerial)) {
          throw Object.assign(new Error('the protected file being removed was replaced'), { code: 'EBUSY' })
        }
        if (api.setFileInformationByHandle!(handle, FILE_INFO_DISPOSITION, Buffer.from([1]), 1) === 0) failure(api, 'mark private file delete-on-close')
      } finally {
        if (api.closeHandle!(handle) === 0) failure(api, 'close private file')
      }
    },
    close() {
      if (closed) return
      if (liveFiles > 0) {
        throw Object.assign(new Error(`${liveFiles} file handle(s) still open`), { code: 'EBUSY' })
      }
      closed = true
      try {
        if (api.closeHandle!(parent!) === 0) failure(api, 'close file directory')
      } finally {
        pins!.close()
      }
    },
  }
}
