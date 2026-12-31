/**
 * Node filesystem and protected JSON store adapters for the S6-5 feature
 * ports. Every operation is bounded, returns structured `Result` denials
 * instead of throwing, and never treats a symlink leaf as a trusted target
 * when the caller asks for no-follow semantics.
 *
 * @module @dsh-plugin-multi-root-workspace/adapters/platform/feature-fs
 */

import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import type { BigIntStats, Dirent, Stats } from 'node:fs'
import { watch as fsWatch } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, realpath, rename, stat, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fail, ok, type Budget, type Profile, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'

import { createPlatformLeaseProvider } from './lease.ts'
import { createWindowsPrivateFile } from './windows.ts'

/** Stable denial codes returned by the local filesystem adapter. */
export const LOCAL_FS_ERROR_CODES = {
  notFound: 'not-found',
  permissionDenied: 'permission-denied',
  notAFile: 'not-a-file',
  notADirectory: 'not-a-directory',
  fileTooLarge: 'file-too-large',
  resourceBudget: 'resource-budget',
  invalidPath: 'invalid-path',
  invalidContent: 'invalid-content',
  invalidEncoding: 'invalid-encoding',
  alreadyExists: 'already-exists',
  ioError: 'io-error',
  cancelled: 'cancelled',
  timeout: 'timeout',
  storePathUnsafe: 'store-path-unsafe',
} as const

export type LocalFsErrorCode = (typeof LOCAL_FS_ERROR_CODES)[keyof typeof LOCAL_FS_ERROR_CODES]

export type LocalPathKind = 'file' | 'dir' | 'other'

export type LocalStat = Readonly<{
  kind: LocalPathKind
  size: number
  isFile: boolean
  isDirectory: boolean
  isSymbolicLink: boolean
  dev: string
  ino: string
  canonical: string
}>

export type LocalDirEntry = Readonly<{ name: string; kind: LocalPathKind }>

export type LocalTextFile = Readonly<{
  content: string
  size: number
  canonical: string
  isFile: boolean
}>

export type LocalSearchMatch = Readonly<{ path: string; type: 'file' | 'dir' }>

export type LocalSearchInput = Readonly<{
  root: string
  query: string
  excludedPaths?: readonly string[]
  includeHidden?: boolean
  respectGitignore?: boolean
  maxMatches?: number
  maxVisited?: number
  maxReadBytes?: number
  signal?: AbortSignal
}>

export type LocalSearchResult = Readonly<{
  matches: readonly LocalSearchMatch[]
  truncated: boolean
  incomplete: boolean
}>

export type LocalWatchFrame =
  | Readonly<{ type: 'change'; eventType: 'rename' | 'change'; filename: string | null }>
  | Readonly<{ type: 'error'; code: string }>

/** Feature-layer entry kinds used by files/context ports. */
export type FeatureLocalEntryKind = 'file' | 'directory' | 'symlink' | 'other'

export type FeatureLocalFileEntry = Readonly<{ name: string; type: FeatureLocalEntryKind }>
export type FeatureLocalListing = Readonly<{ entries: readonly FeatureLocalFileEntry[]; truncated: boolean }>
export type FeatureLocalStat = Readonly<{
  kind: FeatureLocalEntryKind
  size?: number
  modifiedAt?: number
  absolutePath?: string
}>
export type FeatureLocalTextContent = Readonly<{ text: string; size?: number }>
export type FeatureLocalByteContent = Readonly<{ bytes: Uint8Array; size?: number }>
export type FeatureLocalPathRequest = Readonly<{
  path: string
  rootPath?: string
  requestedPath?: string
  relative?: readonly string[]
}>
export type FeatureLocalReadRequest = FeatureLocalPathRequest & Readonly<{ maxBytes?: number }>
export type FeatureLocalByteReadRequest = FeatureLocalPathRequest & Readonly<{
  offset?: number
  limit?: number
  length?: number
  maxBytes?: number
}>
export type FeatureLocalRelatedRequest = FeatureLocalPathRequest & Readonly<{
  basePath?: string
  relativePath?: string
}>
export type FeatureLocalSearchRequest = Readonly<{
  rootPath: string
  requestedRootPath?: string
  query: string
  excludedPaths?: readonly string[]
  includeHidden?: boolean
  respectGitignore?: boolean
}>
export type FeatureLocalSearchMatch = Readonly<{ path: string; type: 'file' | 'directory' }>
export type FeatureLocalSearchResult = Readonly<{
  matches: readonly FeatureLocalSearchMatch[]
  truncated: boolean
  incomplete: boolean
}>
export type FeatureLocalWatchFrame = Readonly<{
  kind: string
  relativePath?: string
  components?: readonly string[]
  timestamp?: number
  error?: string
}>
export type ContextFsPathKind = 'file' | 'directory' | 'symlink' | 'other'
export type ContextFsPathStat = Readonly<{ kind: ContextFsPathKind; size?: number; stamp?: string }>
export type ContextFsDirEntry = Readonly<{ name: string; kind: ContextFsPathKind }>

export interface NodeContextFsPort {
  canonicalize(path: string): Promise<Result<string>>
  stat(path: string): Promise<Result<ContextFsPathStat>>
  readDir(path: string): Promise<Result<readonly ContextFsDirEntry[]>>
  readText(path: string, options?: Readonly<{ maxBytes?: number }>): Promise<Result<string>>
  readHead(path: string, maxBytes: number): Promise<Result<string>>
}

export type LocalStatSignal = AbortSignal | Budget

export type LocalFilesPortOptions = Readonly<{
  /** Maximum entries returned by one listing. Default 5000. */
  maxListEntries?: number
  /** Alias for maxListEntries. */
  maxEntries?: number
  /** Maximum bytes accepted by one read/readText call. Default 64 MiB. */
  maxReadBytes?: number
  /** Default bounded-ignore read budget for search. Default 256 KiB. */
  searchMaxReadBytes?: number
  /** Default search match cap. Default 5000. */
  searchMaxMatches?: number
  /** Default search visited-entry cap. Default 20 000. */
  searchMaxVisited?: number
  /** Whether `read` follows a leaf symlink. Default true. */
  followSymlinks?: boolean
}>

export interface LocalFilesPort {
  canonicalize(path: string, signalOrBudget?: LocalStatSignal): Promise<Result<string>>
  realpath(path: string, signalOrBudget?: LocalStatSignal): Promise<Result<string>>
  stat(path: string, signal?: AbortSignal): Promise<Result<LocalStat>>
  stat(input: FeatureLocalPathRequest, budget?: Budget | AbortSignal): Promise<Result<FeatureLocalStat>>
  lstat(path: string, signal?: AbortSignal): Promise<Result<LocalStat>>
  list(path: string, signal?: AbortSignal): Promise<Result<readonly LocalDirEntry[]>>
  list(input: FeatureLocalPathRequest, budget?: Budget | AbortSignal): Promise<Result<FeatureLocalListing>>
  listDir(path: string, signal?: AbortSignal): Promise<Result<readonly LocalDirEntry[]>>
  read(path: string, maxBytes: number, signal?: AbortSignal): Promise<Result<Uint8Array>>
  read(input: FeatureLocalReadRequest, budget?: Budget | AbortSignal): Promise<Result<FeatureLocalTextContent>>
  readAll(input: FeatureLocalReadRequest, budget?: Budget | AbortSignal): Promise<Result<FeatureLocalTextContent>>
  readRelated(input: FeatureLocalRelatedRequest, budget?: Budget | AbortSignal): Promise<Result<FeatureLocalTextContent>>
  readBytes(path: string, maxBytes: number, signal?: AbortSignal): Promise<Result<Uint8Array>>
  readBytes(input: FeatureLocalByteReadRequest, budget?: Budget | AbortSignal): Promise<Result<FeatureLocalByteContent>>
  readText(path: string, maxBytes: number, signal?: AbortSignal): Promise<Result<LocalTextFile>>
  readText(path: string, options?: Readonly<{ maxBytes?: number }>): Promise<Result<string>>
  readFileText(path: string, maxBytes: number, signal?: AbortSignal): Promise<Result<LocalTextFile>>
  readDir(path: string): Promise<Result<readonly ContextFsDirEntry[]>>
  readHead(path: string, maxBytes: number): Promise<Result<string>>
  search(input: LocalSearchInput): Promise<Result<LocalSearchResult>>
  search(input: FeatureLocalSearchRequest, budget?: Budget | AbortSignal): Promise<Result<FeatureLocalSearchResult>>
  watch(path: string, onFrame: (frame: LocalWatchFrame) => void, signal?: AbortSignal): Promise<Result<() => void>>
  watch(
    input: FeatureLocalPathRequest,
    onFrame: (frame: FeatureLocalWatchFrame) => void,
    budget?: Budget | AbortSignal,
  ): Promise<Result<() => void>>
  changes(
    input: FeatureLocalPathRequest,
    onFrame: (frame: FeatureLocalWatchFrame) => void,
    budget?: Budget | AbortSignal,
  ): Promise<Result<() => void>>
  writeNoReplace(
    path: string,
    bytes: Uint8Array,
    options?: { readonly mode?: number; readonly signal?: AbortSignal },
  ): Promise<Result<LocalTextFile & { readonly path: string }>>
  writeAtomic(
    path: string,
    bytes: Uint8Array,
    options?: { readonly mode?: number; readonly signal?: AbortSignal },
  ): Promise<Result<LocalTextFile & { readonly path: string }>>
}

const DEFAULT_MAX_LIST_ENTRIES = 5000
const DEFAULT_MAX_READ_BYTES = 64 * 1024 * 1024
const DEFAULT_SEARCH_MAX_READ_BYTES = 256 * 1024
const DEFAULT_SEARCH_MAX_MATCHES = 5000
const DEFAULT_SEARCH_MAX_VISITED = 20_000
const MAX_IGNORE_FILE_BYTES = 64 * 1024
const MAX_IGNORE_LINE_BYTES = 1024
const MAX_IGNORE_RULES = 4000

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0
const NONBLOCK = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0
const DIRECTORY_OPEN_FLAGS = fsConstants.O_RDONLY
const WRITE_ONLY = fsConstants.O_WRONLY ?? 1
const CREATE_EXCLUSIVE = (fsConstants.O_CREAT ?? 64) | (fsConstants.O_EXCL ?? 128)

function errorCodeOfFs(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const candidate = error as { code?: unknown }
  return typeof candidate.code === 'string' ? candidate.code : undefined
}

function mapFsFailure<T>(error: unknown, operation: string): Result<T> {
  const code = errorCodeOfFs(error)
  switch (code) {
    case 'ENOENT':
      return fail(LOCAL_FS_ERROR_CODES.notFound, `the path is missing during ${operation}`)
    case 'ENOTDIR':
      return fail(LOCAL_FS_ERROR_CODES.notADirectory, `a path component is not a directory during ${operation}`)
    case 'EACCES':
    case 'EPERM':
      return fail(LOCAL_FS_ERROR_CODES.permissionDenied, `the path is not accessible during ${operation}`)
    case 'ELOOP':
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, `the path is a symlink loop during ${operation}`)
    case 'EISDIR':
      return fail(LOCAL_FS_ERROR_CODES.notAFile, `the path is a directory during ${operation}`)
    case 'EEXIST':
      return fail(LOCAL_FS_ERROR_CODES.alreadyExists, `the path already exists during ${operation}`)
    case 'ENAMETOOLONG':
    case 'EINVAL':
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, `the path is invalid during ${operation}`)
    default:
      return fail(LOCAL_FS_ERROR_CODES.ioError, `the filesystem operation ${operation} failed`)
  }
}

function cancelledResult<T>(signal?: AbortSignal): Result<T> | undefined {
  return signal?.aborted === true
    ? fail(LOCAL_FS_ERROR_CODES.cancelled, 'the local filesystem operation was cancelled')
    : undefined
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function validatePath(path: unknown): Result<string> {
  if (typeof path !== 'string' || path.length === 0) {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the local filesystem path must be a non-empty string')
  }
  if (path.includes('\0') || hasControlCharacters(path)) {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the local filesystem path contains control characters')
  }
  if (!isAbsolute(path)) {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the local filesystem path must be absolute')
  }
  return ok(path)
}

function statView(info: BigIntStats, canonical: string): LocalStat {
  const isFile = info.isFile()
  const isDirectory = info.isDirectory()
  return {
    kind: isFile ? 'file' : isDirectory ? 'dir' : 'other',
    size: Number(info.size),
    isFile,
    isDirectory,
    isSymbolicLink: info.isSymbolicLink(),
    dev: info.dev.toString(),
    ino: info.ino.toString(),
    canonical,
  }
}

function validateMaxBytes(maxBytes: number, limit: number): Result<number> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the byte ceiling must be a non-negative safe integer')
  }
  if (maxBytes > limit) {
    return fail(LOCAL_FS_ERROR_CODES.resourceBudget, 'the requested byte ceiling exceeds the adapter limit')
  }
  return ok(maxBytes)
}

async function canonicalizePath(path: string, signal?: AbortSignal): Promise<Result<string>> {
  const valid = validatePath(path)
  if (!valid.ok) return valid
  const cancelled = cancelledResult<string>(signal)
  if (cancelled !== undefined) return cancelled
  try {
    const resolved = await realpath(path)
    const after = cancelledResult<string>(signal)
    if (after !== undefined) return after
    if (resolved.includes('\0') || hasControlCharacters(resolved)) {
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the resolved path contains control characters')
    }
    return ok(resolved)
  } catch (error) {
    return mapFsFailure(error, 'realpath')
  }
}

async function lstatPath(path: string, signal?: AbortSignal): Promise<Result<LocalStat>> {
  const valid = validatePath(path)
  if (!valid.ok) return valid
  const cancelled = cancelledResult<LocalStat>(signal)
  if (cancelled !== undefined) return cancelled
  try {
    const info = await lstat(path, { bigint: true })
    let canonical = resolve(path)
    if (!info.isSymbolicLink()) {
      try {
        canonical = await realpath(path)
      } catch {
        canonical = resolve(path)
      }
    } else {
      try {
        canonical = await realpath(path)
      } catch {
        canonical = resolve(path)
      }
    }
    const after = cancelledResult<LocalStat>(signal)
    if (after !== undefined) return after
    return ok(statView(info, canonical))
  } catch (error) {
    return mapFsFailure(error, 'lstat')
  }
}

async function statPath(path: string, signal?: AbortSignal): Promise<Result<LocalStat>> {
  const valid = validatePath(path)
  if (!valid.ok) return valid
  const cancelled = cancelledResult<LocalStat>(signal)
  if (cancelled !== undefined) return cancelled
  try {
    const canonical = await realpath(path)
    const info = await stat(canonical, { bigint: true })
    const after = cancelledResult<LocalStat>(signal)
    if (after !== undefined) return after
    return ok(statView(info, canonical))
  } catch (error) {
    return mapFsFailure(error, 'stat')
  }
}

interface DetailedDirEntry {
  readonly name: string
  readonly kind: LocalPathKind
  readonly type: FeatureLocalEntryKind
}

async function listPathDetailed(path: string, maxEntries: number, signal?: AbortSignal): Promise<Result<readonly DetailedDirEntry[]>> {
  const valid = validatePath(path)
  if (!valid.ok) return valid
  const cancelled = cancelledResult<readonly DetailedDirEntry[]>(signal)
  if (cancelled !== undefined) return cancelled
  try {
    const entries: Dirent[] = await readdir(path, { withFileTypes: true })
    const after = cancelledResult<readonly DetailedDirEntry[]>(signal)
    if (after !== undefined) return after
    if (entries.length > maxEntries) {
      return fail(LOCAL_FS_ERROR_CODES.resourceBudget, 'the directory contains more entries than the listing bound')
    }
    const result: DetailedDirEntry[] = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) result.push({ name: entry.name, kind: 'other', type: 'symlink' })
      else if (entry.isDirectory()) result.push({ name: entry.name, kind: 'dir', type: 'directory' })
      else if (entry.isFile()) result.push({ name: entry.name, kind: 'file', type: 'file' })
      else result.push({ name: entry.name, kind: 'other', type: 'other' })
    }
    result.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    return ok(result)
  } catch (error) {
    return mapFsFailure(error, 'list')
  }
}

async function listPath(path: string, maxEntries: number, signal?: AbortSignal): Promise<Result<readonly LocalDirEntry[]>> {
  const detailed = await listPathDetailed(path, maxEntries, signal)
  if (!detailed.ok) return detailed
  return ok(detailed.value.map(entry => ({ name: entry.name, kind: entry.kind })))
}

function featureKindOf(value: LocalStat): FeatureLocalEntryKind {
  if (value.isSymbolicLink) return 'symlink'
  if (value.isFile) return 'file'
  if (value.isDirectory) return 'directory'
  return 'other'
}

function featureKindOfDetailed(entry: DetailedDirEntry): FeatureLocalEntryKind {
  return entry.type
}

function budgetOf(value: unknown): Budget | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { signal?: unknown; deadlineMonoMs?: unknown }
  if (typeof record.deadlineMonoMs !== 'number') return undefined
  const signal = record.signal
  if (typeof signal !== 'object' || signal === null || !('aborted' in signal)) return undefined
  return value as Budget
}

function signalOf(value: unknown): AbortSignal | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { aborted?: unknown; addEventListener?: unknown; removeEventListener?: unknown }
  if (typeof record.aborted === 'boolean' && typeof record.addEventListener === 'function' && typeof record.removeEventListener === 'function') {
    return value as AbortSignal
  }
  return undefined
}

function signalOrBudgetDenial(value: unknown, operation: string): { signal?: AbortSignal; denial?: Result<never> } {
  const budget = budgetOf(value)
  if (budget !== undefined) {
    if (budget.signal.aborted) return { denial: fail(LOCAL_FS_ERROR_CODES.cancelled, `the ${operation} was cancelled`) }
    if (performance.now() > budget.deadlineMonoMs) return { denial: fail(LOCAL_FS_ERROR_CODES.timeout, `the ${operation} deadline elapsed`) }
    return { signal: budget.signal }
  }
  const signal = signalOf(value)
  return signal === undefined ? {} : { signal }
}

function isPathRequest(value: unknown): value is FeatureLocalPathRequest {
  return typeof value === 'object' && value !== null && typeof (value as { path?: unknown }).path === 'string'
}

/** The opened object is still the admitted path entry: same device, inode and
 * live canonical spelling. A swapped or rebound target fails closed. */
async function stillBound(path: string, info: BigIntStats, expectedCanonical: string, kind: 'file' | 'directory'): Promise<boolean> {
  try {
    const entry = await lstat(path, { bigint: true })
    return (kind === 'file' ? entry.isFile() : entry.isDirectory()) && info.ino !== 0n &&
      entry.dev === info.dev && entry.ino === info.ino && await realpath(path) === expectedCanonical
  } catch {
    return false
  }
}

/** Capture the live entry identity of an admitted directory or file before a
 * bounded operation; the caller re-checks stillBound against the same
 * admitted spelling before returning, never a fresh realpath. */
async function boundEntry(path: string, directoryOnly: boolean): Promise<Result<Readonly<{ info: BigIntStats; kind: 'file' | 'directory' }>>> {
  try {
    const info = await lstat(path, { bigint: true })
    const kind = info.isDirectory() ? 'directory' as const : 'file' as const
    if ((directoryOnly && kind !== 'directory') || !await stillBound(path, info, path, kind)) {
      return fail<never>(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted path changed')
    }
    return ok({ info, kind })
  } catch (error) {
    return mapFsFailure(error, 'lstat')
  }
}

async function readRangeBounded(
  path: string,
  offset: number,
  length: number,
  maxAllowed: number,
  options: { readonly followSymlinks: boolean; readonly signal?: AbortSignal; readonly expectedCanonical?: string },
): Promise<Result<Uint8Array>> {
  const valid = validatePath(path)
  if (!valid.ok) return valid
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
    return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the byte range is invalid')
  }
  if (offset + length > maxAllowed || offset > maxAllowed) {
    return fail(LOCAL_FS_ERROR_CODES.resourceBudget, 'the byte range exceeds the adapter ceiling')
  }
  if (length === 0 && options.expectedCanonical === undefined) return ok(new Uint8Array(0))
  const cancelled = cancelledResult<Uint8Array>(options.signal)
  if (cancelled !== undefined) return cancelled
  let handle: FileHandle | undefined
  try {
    if (options.expectedCanonical !== undefined && await realpath(path) !== options.expectedCanonical) {
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted file changed')
    }
    const flags = fsConstants.O_RDONLY | (options.followSymlinks ? 0 : NO_FOLLOW) |
      (options.expectedCanonical === undefined ? 0 : NONBLOCK)
    handle = await open(path, flags)
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) return fail(LOCAL_FS_ERROR_CODES.notAFile, 'the path is not a regular file')
    if (options.expectedCanonical !== undefined &&
      !await stillBound(path, info, options.expectedCanonical, 'file')) {
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted file changed')
    }
    const size = Number(info.size)
    if (offset >= size) {
      if (options.expectedCanonical !== undefined &&
        !await stillBound(path, info, options.expectedCanonical, 'file')) {
        return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted file changed')
      }
      return ok(new Uint8Array(0))
    }
    const wanted = Math.min(length, size - offset)
    const buffer = Buffer.allocUnsafe(wanted)
    let readOffset = 0
    while (readOffset < wanted) {
      const after = cancelledResult<Uint8Array>(options.signal)
      if (after !== undefined) return after
      const read = await handle.read(buffer, readOffset, wanted - readOffset, offset + readOffset)
      if (read.bytesRead === 0) break
      readOffset += read.bytesRead
    }
    if (options.expectedCanonical !== undefined &&
      !await stillBound(path, info, options.expectedCanonical, 'file')) {
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted file changed')
    }
    return ok(new Uint8Array(buffer.buffer, buffer.byteOffset, readOffset).slice())
  } catch (error) {
    return mapFsFailure(error, 'read')
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
  }
}

async function featureStat(path: string, signal?: AbortSignal): Promise<Result<FeatureLocalStat>> {
  const statResult = await lstatPath(path, signal)
  if (!statResult.ok) return statResult
  let modifiedAt: number | undefined
  try {
    const info = await lstat(path, { bigint: true })
    modifiedAt = Number(info.mtimeNs / 1_000_000n)
  } catch {
    modifiedAt = undefined
  }
  const value = statResult.value
  return ok({
    kind: featureKindOf(value),
    size: value.size,
    ...(modifiedAt === undefined ? {} : { modifiedAt }),
    absolutePath: value.canonical,
  })
}

async function readHeadText(
  path: string,
  maxBytes: number,
  options: { readonly followSymlinks: boolean; readonly maxAllowed: number; readonly expectedCanonical?: string },
): Promise<Result<string>> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the head byte ceiling is invalid')
  const bytes = await readRangeBounded(path, 0, maxBytes, Math.min(maxBytes, options.maxAllowed),
    { followSymlinks: options.followSymlinks, ...(options.expectedCanonical === undefined ? {} : { expectedCanonical: options.expectedCanonical }) })
  if (!bytes.ok) return bytes
  try {
    return ok(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.value))
  } catch {
    return fail(LOCAL_FS_ERROR_CODES.invalidEncoding, 'the file is not valid UTF-8')
  }
}

function contextStamp(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}

// Only the supervised Skills read supplies this private callback. Keep the
// physical identity, byte ceiling and decoder on the original strict port.
type SkillBinding = {
  stamp: string
  record(proof: {
    path: string
    bound(): boolean
    verify(budget: Budget, content: string, digest: string): boolean
  }): void
}

function bindSkill(path: string, stamp: string, text: string, ceiling: number) {
  const expected = createHash('sha256').update(text).digest('hex')
  const matches = (s: BigIntStats) => s.isFile() && s.ino !== 0n && contextStamp(s) === stamp
  const bound = () => {
    try {
      return matches(lstatSync(path, { bigint: true })) && realpathSync(path) === path
    } catch {
      return false
    }
  }
  const verify = (budget: Budget, content: string, digest: string) => {
    const active = () => !budget.signal.aborted && performance.now() < budget.deadlineMonoMs
    if (!active() || !bound()) return false
    try {
      const fd = openSync(path, fsConstants.O_RDONLY | NO_FOLLOW | NONBLOCK)
      try {
        const info = fstatSync(fd, { bigint: true })
        if (!matches(info) || info.size > BigInt(ceiling) || !bound()) return false
        const length = Number(info.size)
        const buffer = Buffer.allocUnsafe(Math.min(length, 64 * 1024))
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        const hash = createHash('sha256')
        for (let offset = 0; offset < length;) {
          if (!active()) return false
          const count = readSync(fd, buffer, 0, Math.min(buffer.length, length - offset), offset)
          if (!count) return false
          hash.update(decoder.decode(buffer.subarray(0, count), { stream: true }))
          offset += count
        }
        if (hash.update(decoder.decode()).digest('hex') !== expected || !active()) return false
        // Hash the rendered input separately, without splitting surrogate pairs.
        const body = createHash('sha256')
        for (let start = 0; start < content.length;) {
          if (!active()) return false
          let end = Math.min(start + 64 * 1024, content.length)
          if (end < content.length && /[\uD800-\uDBFF]/u.test(content[end - 1]!)) end--
          body.update(content.slice(start, end))
          start = end
        }
        return body.digest('hex') === digest && matches(fstatSync(fd, { bigint: true })) && bound() && active()
      } finally {
        closeSync(fd)
      }
    } catch {
      return false
    }
  }
  return Object.freeze({ path, bound, verify })
}

async function contextStat(path: string): Promise<Result<ContextFsPathStat>> {
  const result = await lstatPath(path)
  if (!result.ok) return result
  let stamp: string | undefined
  try {
    const info = await lstat(path, { bigint: true })
    stamp = contextStamp(info)
  } catch {
    stamp = undefined
  }
  const value = result.value
  return ok({
    kind: featureKindOf(value),
    size: value.size,
    ...(stamp === undefined ? {} : { stamp }),
  })
}

async function contextReadDir(path: string, maxEntries: number): Promise<Result<readonly ContextFsDirEntry[]>> {
  const detailed = await listPathDetailed(path, maxEntries)
  if (!detailed.ok) return detailed
  return ok(detailed.value.map(entry => ({ name: entry.name, kind: featureKindOfDetailed(entry) })))
}

async function readBoundedBytes(
  path: string,
  maxBytes: number,
  options: {
    readonly followSymlinks: boolean
    readonly maxAllowed: number
    readonly signal?: AbortSignal
    readonly expectedCanonical?: string
  },
  destination: 'bytes' | 'text-decoder' = 'bytes',
): Promise<Result<Uint8Array>> {
  const valid = validatePath(path)
  if (!valid.ok) return valid
  const ceiling = validateMaxBytes(maxBytes, options.maxAllowed)
  if (!ceiling.ok) return ceiling
  const cancelled = cancelledResult<Uint8Array>(options.signal)
  if (cancelled !== undefined) return cancelled

  let handle: FileHandle | undefined
  try {
    if (options.expectedCanonical !== undefined && await realpath(path) !== options.expectedCanonical) {
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted file changed')
    }
    if (!options.followSymlinks) {
      if (process.platform === 'win32') {
        const entry = await lstat(path)
        if (entry.isSymbolicLink()) {
          return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the leaf path is a symlink')
        }
      }
    }
    const flags = fsConstants.O_RDONLY | (options.followSymlinks ? 0 : NO_FOLLOW) |
      (options.expectedCanonical === undefined ? 0 : NONBLOCK)
    handle = await open(path, flags)
    const info = await handle.stat({ bigint: true })
    if (!info.isFile()) {
      return fail(LOCAL_FS_ERROR_CODES.notAFile, 'the path is not a regular file')
    }
    if (options.expectedCanonical !== undefined &&
      !await stillBound(path, info, options.expectedCanonical, 'file')) {
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted file changed')
    }
    if (info.size > BigInt(maxBytes)) {
      return fail(LOCAL_FS_ERROR_CODES.fileTooLarge, 'the file exceeds the byte ceiling')
    }
    const expected = Number(info.size)
    if (expected > maxBytes) {
      return fail(LOCAL_FS_ERROR_CODES.fileTooLarge, 'the file exceeds the byte ceiling')
    }
    // Start one byte above the fstat size so growth is observed without
    // allocating an unbounded buffer; the cap grows only up to maxBytes + 1.
    let buffer = Buffer.allocUnsafe(Math.min(expected + 1, maxBytes + 1))
    let offset = 0
    for (;;) {
      const after = cancelledResult<Uint8Array>(options.signal)
      if (after !== undefined) return after
      if (offset >= buffer.length) {
        if (buffer.length >= maxBytes + 1) break
        const grown = Buffer.allocUnsafe(Math.min(buffer.length * 2, maxBytes + 1))
        buffer.copy(grown, 0, 0, offset)
        buffer = grown
      }
      const read = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (read.bytesRead === 0) break
      offset += read.bytesRead
    }
    if (offset > maxBytes) {
      return fail(LOCAL_FS_ERROR_CODES.fileTooLarge, 'the file grew beyond the byte ceiling')
    }
    const after = cancelledResult<Uint8Array>(options.signal)
    if (after !== undefined) return after
    if (options.expectedCanonical !== undefined &&
      !await stillBound(path, info, options.expectedCanonical, 'file')) {
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted file changed')
    }
    // Only the internal decoder consumes a view. Byte callers must never
    // see unused capacity or other allocations in the backing buffer.
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, offset)
    return ok(destination === 'text-decoder' ? bytes : bytes.slice())
  } catch (error) {
    return mapFsFailure(error, 'read')
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close()
      } catch {
        // The read outcome is already decided; a close failure cannot be
        // surfaced as a new result.
      }
    }
  }
}

async function readTextBounded(
  path: string,
  maxBytes: number,
  options: {
    readonly followSymlinks: boolean
    readonly maxAllowed: number
    readonly signal?: AbortSignal
    readonly expectedCanonical?: string
  },
): Promise<Result<LocalTextFile>> {
  const canonical = await canonicalizePath(path, options.signal)
  if (!canonical.ok) return canonical
  if (options.expectedCanonical !== undefined && canonical.value !== options.expectedCanonical) {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted file changed')
  }
  const bytes = await readBoundedBytes(path, maxBytes, options, 'text-decoder')
  if (!bytes.ok) return bytes
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.value)
  } catch {
    return fail(LOCAL_FS_ERROR_CODES.invalidEncoding, 'the file is not valid UTF-8')
  }
  return ok({
    content,
    size: bytes.value.byteLength,
    canonical: canonical.value,
    isFile: true,
  })
}

function abortError(signal?: AbortSignal): Result<never> | undefined {
  return cancelledResult<never>(signal)
}

async function writeBytesAtomic(
  path: string,
  bytes: Uint8Array,
  mode: number,
  signal?: AbortSignal,
): Promise<Result<LocalTextFile & { readonly path: string }>> {
  const valid = validatePath(path)
  if (!valid.ok) return valid
  const cancelled = cancelledResult<LocalTextFile & { readonly path: string }>(signal)
  if (cancelled !== undefined) return cancelled
  if (!Number.isSafeInteger(mode) || mode < 0 || mode > 0o777) {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the file mode is invalid')
  }
  const directory = dirname(path)
  const directoryCheck = await checkDirectoryNotSymlink(directory, LOCAL_FS_ERROR_CODES.storePathUnsafe)
  if (!directoryCheck.ok) return directoryCheck
  const temp = join(directory, `.${basename(path)}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`)
  let handle: FileHandle | undefined
  let committed = false
  let failure: Result<LocalTextFile & { readonly path: string }> | undefined
  try {
    handle = await open(temp, WRITE_ONLY | CREATE_EXCLUSIVE | NO_FOLLOW, mode)
    let offset = 0
    while (offset < bytes.byteLength) {
      const after = cancelledResult<LocalTextFile & { readonly path: string }>(signal)
      if (after !== undefined) {
        failure = after
        break
      }
      const chunk = bytes.subarray(offset)
      const written = await handle.write(chunk, 0, chunk.byteLength, offset)
      if (written.bytesWritten <= 0) {
        failure = fail(LOCAL_FS_ERROR_CODES.ioError, 'the atomic write made no progress')
        break
      }
      offset += written.bytesWritten
    }
    if (failure === undefined) {
      const afterWrite = cancelledResult<LocalTextFile & { readonly path: string }>(signal)
      if (afterWrite === undefined) {
        if (process.platform !== 'win32') {
          await handle.chmod(mode)
        }
        await handle.sync()
        await handle.close()
        handle = undefined
        const beforeRename = cancelledResult<LocalTextFile & { readonly path: string }>(signal)
        if (beforeRename === undefined) {
          await rename(temp, path)
          committed = true
          await syncDirectoryBestEffort(directory)
          const canonical = await realpath(path).catch(() => resolve(path))
          return ok({ path, canonical, content: '', size: bytes.byteLength, isFile: true })
        }
        failure = beforeRename
      } else {
        failure = afterWrite
      }
    }
  } catch (error) {
    failure = mapFsFailure(error, 'writeAtomic')
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
    if (!committed) await unlink(temp).catch(() => {})
  }
  return failure ?? fail(LOCAL_FS_ERROR_CODES.ioError, 'the atomic write failed')
}

async function writeBytesNoReplace(
  path: string,
  bytes: Uint8Array,
  mode: number,
  signal?: AbortSignal,
): Promise<Result<LocalTextFile & { readonly path: string }>> {
  const valid = validatePath(path)
  if (!valid.ok) return valid
  const cancelled = cancelledResult<LocalTextFile & { readonly path: string }>(signal)
  if (cancelled !== undefined) return cancelled
  if (!Number.isSafeInteger(mode) || mode < 0 || mode > 0o777) {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the file mode is invalid')
  }
  const directory = dirname(path)
  const directoryCheck = await checkDirectoryNotSymlink(directory, LOCAL_FS_ERROR_CODES.storePathUnsafe)
  if (!directoryCheck.ok) return directoryCheck
  let handle: FileHandle | undefined
  let created = false
  let completed = false
  let failure: Result<LocalTextFile & { readonly path: string }> | undefined
  try {
    handle = await open(path, WRITE_ONLY | CREATE_EXCLUSIVE | NO_FOLLOW, mode)
    created = true
    let offset = 0
    while (offset < bytes.byteLength) {
      const after = cancelledResult<LocalTextFile & { readonly path: string }>(signal)
      if (after !== undefined) {
        failure = after
        break
      }
      const chunk = bytes.subarray(offset)
      const written = await handle.write(chunk, 0, chunk.byteLength, offset)
      if (written.bytesWritten <= 0) {
        failure = fail(LOCAL_FS_ERROR_CODES.ioError, 'the exclusive write made no progress')
        break
      }
      offset += written.bytesWritten
    }
    if (failure === undefined) {
      const afterWrite = cancelledResult<LocalTextFile & { readonly path: string }>(signal)
      if (afterWrite === undefined) {
        if (process.platform !== 'win32') {
          await handle.chmod(mode)
        }
        await handle.sync()
        await handle.close()
        handle = undefined
        await syncDirectoryBestEffort(directory)
        const canonical = await realpath(path).catch(() => resolve(path))
        completed = true
        return ok({ path, canonical, content: '', size: bytes.byteLength, isFile: true })
      }
      failure = afterWrite
    }
  } catch (error) {
    failure = mapFsFailure(error, 'writeNoReplace')
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
    if (created && !completed) await unlink(path).catch(() => {})
  }
  return failure ?? fail(LOCAL_FS_ERROR_CODES.ioError, 'the exclusive write failed')
}

/* -------------------------------------------------------------------------- */
/* Bounded local search                                                       */
/* -------------------------------------------------------------------------- */

interface IgnoreRule {
  readonly base: string
  readonly regex: RegExp
  readonly negate: boolean
  readonly directoryOnly: boolean
  readonly basenameOnly: boolean
}

function globToRegex(pattern: string): RegExp | undefined {
  let source = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!
    if (character === '*') {
      if (pattern[index + 1] === '*') {
        source += '.*'
        index += 1
        if (pattern[index + 1] === '/') index += 1
      } else {
        source += '[^/]*'
      }
    } else if (character === '?') {
      source += '[^/]'
    } else if (character === '[') {
      const end = pattern.indexOf(']', index + 1)
      if (end <= index + 1) {
        source += '\\['
      } else {
        const inner = pattern.slice(index + 1, end)
        const safe = inner.replace(/^!/u, '^').replace(/[\\\]^]/gu, match => '\\' + match)
        source += `[${safe}]`
        index = end
      }
    } else if ('\\^$.|+(){}'.includes(character)) {
      source += '\\' + character
    } else {
      source += character
    }
  }
  try {
    return new RegExp('^' + source + '$', 'u')
  } catch {
    return undefined
  }
}

function parseIgnoreRules(text: string, base: string, budget: { incomplete: boolean }): readonly IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const rawLine of text.split(/\r?\n/u)) {
    if (rules.length >= MAX_IGNORE_RULES) {
      budget.incomplete = true
      break
    }
    if (Buffer.byteLength(rawLine, 'utf8') > MAX_IGNORE_LINE_BYTES) {
      budget.incomplete = true
      continue
    }
    let line = rawLine.trimEnd()
    if (line === '' || line.startsWith('#')) continue
    let negate = false
    if (line.startsWith('!')) {
      negate = true
      line = line.slice(1)
    } else if (line.startsWith('\\#') || line.startsWith('\\!')) {
      line = line.slice(1)
    }
    if (line === '') continue
    let directoryOnly = false
    if (line.endsWith('/')) {
      directoryOnly = true
      line = line.slice(0, -1)
    }
    if (line === '') continue
    let anchored = false
    if (line.startsWith('/')) {
      anchored = true
      line = line.slice(1)
    }
    const basenameOnly = !anchored && !line.includes('/')
    const regex = globToRegex(line)
    if (regex === undefined) {
      budget.incomplete = true
      continue
    }
    rules.push({ base, regex, negate, directoryOnly, basenameOnly })
  }
  return rules
}

function ignoreDecision(
  rules: readonly IgnoreRule[],
  relativeToRoot: string,
  directory: boolean,
): 'ignored' | 'unignored' | undefined {
  let decision: 'ignored' | 'unignored' | undefined
  for (const rule of rules) {
    if (rule.directoryOnly && !directory) continue
    let candidate = relativeToRoot
    if (!rule.basenameOnly) {
      if (rule.base !== '') {
        if (!relativeToRoot.startsWith(rule.base + '/')) continue
        candidate = relativeToRoot.slice(rule.base.length + 1)
      }
    } else {
      candidate = relativeToRoot.slice(relativeToRoot.lastIndexOf('/') + 1)
    }
    if (rule.regex.test(candidate)) {
      decision = rule.negate ? 'unignored' : 'ignored'
    }
  }
  return decision
}

async function readIgnoreFile(
  absolutePath: string,
  budget: { remaining: number; incomplete: boolean },
  signal?: AbortSignal,
  supervised = false,
): Promise<string | undefined> {
  const cancelled = cancelledResult<string>(signal)
  if (cancelled !== undefined) throw new LocalCancelled()
  try {
    const info = await lstat(absolutePath)
    if (info.isSymbolicLink() || !info.isFile()) return undefined
    if (info.size > budget.remaining) {
      budget.incomplete = true
      return undefined
    }
    if (info.size > MAX_IGNORE_FILE_BYTES) {
      budget.incomplete = true
      return undefined
    }
    const read = await readBoundedBytes(absolutePath, Math.min(budget.remaining, MAX_IGNORE_FILE_BYTES), {
      followSymlinks: false,
      maxAllowed: Math.max(budget.remaining, MAX_IGNORE_FILE_BYTES),
      ...(signal === undefined ? {} : { signal }),
      ...(supervised ? { expectedCanonical: absolutePath } : {}),
    })
    if (!read.ok) {
      if (read.error.code === LOCAL_FS_ERROR_CODES.notFound) return undefined
      budget.incomplete = true
      return undefined
    }
    budget.remaining -= read.value.byteLength
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.value)
    } catch {
      budget.incomplete = true
      return undefined
    }
  } catch (error) {
    if (error instanceof LocalCancelled) throw error
    const code = errorCodeOfFs(error)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') budget.incomplete = true
    return undefined
  }
}

class LocalCancelled extends Error {}

function normalizeExcludedPath(value: string): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || hasControlCharacters(value)) return undefined
  return value.replaceAll('\\', '/').replace(/\/+$/u, '')
}

async function searchTree(input: LocalSearchInput, supervised = false): Promise<Result<LocalSearchResult>> {
  if (typeof input.query !== 'string') {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the search query must be a string')
  }
  const rootResult = await canonicalizePath(input.root, input.signal)
  if (!rootResult.ok) return rootResult
  const root = rootResult.value
  if (supervised && root !== input.root) {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted search root changed')
  }
  const rootEntry = await lstatPath(root, input.signal)
  if (!rootEntry.ok) return rootEntry
  if (!rootEntry.value.isDirectory) {
    return fail(LOCAL_FS_ERROR_CODES.notADirectory, 'the search root is not a directory')
  }
  const original = supervised ? await boundEntry(root, true) : undefined
  if (original !== undefined && !original.ok) return original
  const maxMatches = input.maxMatches ?? DEFAULT_SEARCH_MAX_MATCHES
  const maxVisited = input.maxVisited ?? DEFAULT_SEARCH_MAX_VISITED
  const maxReadBytes = input.maxReadBytes ?? DEFAULT_SEARCH_MAX_READ_BYTES
  if (!Number.isSafeInteger(maxMatches) || maxMatches < 1) {
    return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'maxMatches must be a positive integer')
  }
  if (!Number.isSafeInteger(maxVisited) || maxVisited < 1) {
    return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'maxVisited must be a positive integer')
  }
  if (!Number.isSafeInteger(maxReadBytes) || maxReadBytes < 0) {
    return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'maxReadBytes must be a non-negative integer')
  }
  const includeHidden = input.includeHidden ?? false
  const respectGitignore = input.respectGitignore ?? true
  const excluded = new Set<string>()
  for (const candidate of input.excludedPaths ?? []) {
    const normalized = normalizeExcludedPath(candidate)
    if (normalized !== undefined) excluded.add(normalized)
  }
  const needle = input.query.toLowerCase()
  const byPath = input.query.includes('/')

  const matches: LocalSearchMatch[] = []
  let truncated = false
  let incomplete = false
  let visited = 0
  let searchStopped = false

  const ignoreBudget = { remaining: maxReadBytes, incomplete: false }
  const rootGitInfo: { rules: IgnoreRule[] } = { rules: [] }
  if (respectGitignore) {
    const gitRoot = join(root, '.git')
    const gitEntry = await lstat(gitRoot).catch(() => undefined)
    if (gitEntry !== undefined && gitEntry.isDirectory() && !gitEntry.isSymbolicLink()) {
      const info = await lstat(join(gitRoot, 'info')).catch(() => undefined)
      if (info !== undefined && info.isDirectory() && !info.isSymbolicLink()) {
        const text = await readIgnoreFile(join(gitRoot, 'info', 'exclude'), ignoreBudget, input.signal, supervised)
        if (text !== undefined) {
          rootGitInfo.rules.push(...parseIgnoreRules(text, '', ignoreBudget))
        }
      }
    }
  }
  if (ignoreBudget.incomplete) incomplete = true

  interface Frame {
    readonly abs: string
    readonly rel: string
    readonly rules: readonly IgnoreRule[]
  }

  const stack: Frame[] = [{ abs: root, rel: '', rules: rootGitInfo.rules }]
  try {
    while (stack.length > 0) {
      const cancelled = cancelledResult<LocalSearchResult>(input.signal)
      if (cancelled !== undefined) return cancelled
      if (searchStopped) break
      const frame = stack.pop()!
      const before = supervised ? await boundEntry(frame.abs, true) : undefined
      if (before !== undefined && !before.ok) return before
      let rules = frame.rules
      if (respectGitignore) {
        const localRules: IgnoreRule[] = []
        for (const ignoreName of ['.gitignore', '.ignore', '.rgignore']) {
          const text = await readIgnoreFile(join(frame.abs, ignoreName), ignoreBudget, input.signal, supervised)
          if (text !== undefined) {
            const parsed = parseIgnoreRules(text, frame.rel, ignoreBudget)
            localRules.push(...parsed)
          }
        }
        if (ignoreBudget.incomplete) incomplete = true
        if (localRules.length > 0) rules = [...rules, ...localRules]
      }
      let entries: Dirent[]
      try {
        entries = await readdir(frame.abs, { withFileTypes: true })
      } catch (error) {
        if (frame.rel === '') return mapFsFailure(error, 'search')
        incomplete = true
        continue
      }
      if (before !== undefined && !await stillBound(frame.abs, before.value.info, frame.abs, 'directory')) {
        return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the search directory changed')
      }
      entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
      const childFrames: Frame[] = []
      for (const entry of entries) {
        const cancelled = cancelledResult<LocalSearchResult>(input.signal)
        if (cancelled !== undefined) return cancelled
        if (searchStopped) break
        const name = entry.name
        if (name === '.' || name === '..') continue
        visited += 1
        if (visited > maxVisited) {
          incomplete = true
          searchStopped = true
          break
        }
        if (name === '.git') continue
        if (!includeHidden && name.startsWith('.')) continue
        const rel = frame.rel === '' ? name : `${frame.rel}/${name}`
        if (excluded.has(name) || excluded.has(rel)) continue
        const isSymlink = entry.isSymbolicLink()
        if (isSymlink) continue
        let isDir = entry.isDirectory()
        let isFile = entry.isFile()
        if (!isDir && !isFile) {
          // Some filesystems report DT_UNKNOWN; resolve with lstat without
          // following a leaf symlink.
          try {
            const info = await lstat(join(frame.abs, name))
            if (info.isSymbolicLink()) continue
            isDir = info.isDirectory()
            isFile = info.isFile()
          } catch {
            incomplete = true
            continue
          }
        }
        if (!isDir && !isFile) continue
        if (respectGitignore && rules.length > 0) {
          const verdict = ignoreDecision(rules, rel, isDir)
          if (verdict === 'ignored') continue
        }
        const matchTarget = byPath ? rel : name
        if (matchTarget.toLowerCase().includes(needle)) {
          if (matches.length >= maxMatches) {
            truncated = true
            searchStopped = true
            break
          }
          matches.push({ path: rel, type: isDir ? 'dir' : 'file' })
        }
        if (isDir) {
          childFrames.push({ abs: join(frame.abs, name), rel, rules })
        }
      }
      for (let index = childFrames.length - 1; index >= 0; index -= 1) {
        stack.push(childFrames[index]!)
      }
    }
  } catch (error) {
    if (error instanceof LocalCancelled) {
      return fail(LOCAL_FS_ERROR_CODES.cancelled, 'the local search was cancelled')
    }
    return mapFsFailure(error, 'search')
  }
  if (abortError(input.signal) !== undefined) {
    return fail(LOCAL_FS_ERROR_CODES.cancelled, 'the local search was cancelled')
  }
  if (original !== undefined && !await stillBound(root, original.value.info, root, 'directory')) {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the search root changed')
  }
  if (ignoreBudget.incomplete) incomplete = true
  return ok({ matches, truncated, incomplete })
}

/* -------------------------------------------------------------------------- */
/* Watch                                                                      */
/* -------------------------------------------------------------------------- */

async function watchPath(
  path: string,
  onFrame: (frame: LocalWatchFrame) => void,
  options: { readonly recursive: boolean; readonly debounceMs: number; readonly signal?: AbortSignal },
): Promise<Result<() => void>> {
  const valid = validatePath(path)
  if (!valid.ok) return valid
  const cancelled = cancelledResult<() => void>(options.signal)
  if (cancelled !== undefined) return cancelled
  let watcher: Awaited<ReturnType<typeof fsWatch>> | undefined
  try {
    try {
      watcher = await fsWatch(path, { recursive: options.recursive, persistent: true })
    } catch (error) {
      const code = errorCodeOfFs(error)
      if (options.recursive && (code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' || code === 'ERR_INVALID_ARG_VALUE' || code === 'ENOSYS')) {
        watcher = await fsWatch(path, { recursive: false, persistent: true })
      } else {
        throw error
      }
    }
  } catch (error) {
    return mapFsFailure(error, 'watch')
  }
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending: { eventType: 'rename' | 'change'; filename: string | null } | undefined

  const closeWatcher = async (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!disposed) {
      disposed = true
      try {
        await watcher?.close()
      } catch {
        // The watcher is already unusable.
      }
    }
  }
  const onAbort = (): void => {
    void closeWatcher()
  }
  const flush = (): void => {
    timer = undefined
    if (disposed || pending === undefined) return
    const frame = pending
    pending = undefined
    try {
      onFrame({ type: 'change', eventType: frame.eventType, filename: frame.filename })
    } catch {
      // A consumer callback error cannot break the watcher lifecycle.
    }
  }
  watcher.on('change', (eventType: 'rename' | 'change', filename: string | Buffer | null) => {
    if (disposed) return
    if (options.signal?.aborted === true) {
      void closeWatcher()
      return
    }
    const name = filename === null ? null : typeof filename === 'string' ? filename : filename.toString('utf8')
    const nextEvent = eventType === 'rename' ? 'rename' : 'change'
    pending = (pending !== undefined && pending.eventType === 'rename') || nextEvent === 'rename'
      ? { eventType: 'rename', filename: name }
      : { eventType: nextEvent, filename: name }
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(flush, options.debounceMs)
    timer.unref?.()
  })
  watcher.on('error', (error: unknown) => {
    if (disposed) return
    const code = errorCodeOfFs(error) ?? 'watch-error'
    try {
      onFrame({ type: 'error', code })
    } catch {
      // ignore consumer callback failure
    }
    void closeWatcher()
  })
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      await closeWatcher()
      return fail(LOCAL_FS_ERROR_CODES.cancelled, 'the local watch was cancelled')
    }
    options.signal.addEventListener('abort', onAbort, { once: true })
  }
  const dispose = (): void => {
    options.signal?.removeEventListener('abort', onAbort)
    void closeWatcher()
  }
  return ok(dispose)
}

/* -------------------------------------------------------------------------- */
/* Protected atomic JSON store                                                */
/* -------------------------------------------------------------------------- */

async function checkDirectoryNotSymlink(directory: string, code: string): Promise<Result<true>> {
  const valid = validatePath(directory)
  if (!valid.ok) return valid
  try {
    const info = await lstat(directory)
    if (info.isSymbolicLink()) {
      return fail(code, 'the parent directory is a symlink')
    }
    if (!info.isDirectory()) {
      return fail(code, 'the parent path is not a directory')
    }
    return ok(true)
  } catch (error) {
    return mapFsFailure(error, 'inspect-directory')
  }
}

async function syncDirectoryBestEffort(directory: string): Promise<void> {
  if (process.platform === 'win32') return
  let handle: FileHandle | undefined
  try {
    handle = await open(directory, DIRECTORY_OPEN_FLAGS)
    await handle.sync()
  } catch {
    // Directory fsync is a durability enhancement; the rename already
    // happened atomically.
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
  }
}

async function ensurePrivateDirectory(
  directory: string,
  mode: number,
  signal?: AbortSignal,
): Promise<Result<true>> {
  const valid = validatePath(directory)
  if (!valid.ok) return valid
  const cancelled = cancelledResult<true>(signal)
  if (cancelled !== undefined) return cancelled
  try {
    const existing = await lstat(directory)
    if (existing.isSymbolicLink()) {
      return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the protected directory is a symlink')
    }
    if (!existing.isDirectory()) {
      return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the protected directory path is not a directory')
    }
    if (process.platform !== 'win32') {
      await chmod(directory, mode)
    }
    return ok(true)
  } catch (error) {
    if (errorCodeOfFs(error) !== 'ENOENT') return mapFsFailure(error, 'ensure-directory')
  }
  const parent = dirname(directory)
  if (parent !== directory) {
    try {
      const parentInfo = await lstat(parent)
      if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
        return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the parent directory is not a real directory')
      }
    } catch (error) {
      if (errorCodeOfFs(error) !== 'ENOENT' && errorCodeOfFs(error) !== 'ENOTDIR') {
        return mapFsFailure(error, 'ensure-directory')
      }
    }
  }
  try {
    await mkdir(directory, { recursive: true, mode })
    const created = await lstat(directory)
    if (created.isSymbolicLink() || !created.isDirectory()) {
      return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the protected directory is not a real directory')
    }
    if (process.platform !== 'win32') {
      await chmod(directory, mode)
    }
    return ok(true)
  } catch (error) {
    return mapFsFailure(error, 'ensure-directory')
  }
}

export type NodeAtomicJsonStoreOptions = Readonly<{
  /** Exact protected JSON file path; takes precedence over directory/name. */
  file?: string
  /** Protected directory holding the JSON file. */
  directory?: string
  /** File name inside `directory`. Default `state.json`. */
  name?: string
  /** File mode on POSIX. Default 0600. */
  mode?: number
  /** Maximum serialized/read bytes. Default 4 MiB. */
  maxBytes?: number
  /** Custom deterministic serializer. Default `JSON.stringify`. */
  serialize?: (value: unknown) => string
}>

export interface NodeAtomicJsonStore<T = unknown> {
  readonly file: string
  withExclusiveLock<U>(profile: Profile, task: () => Promise<Result<U>>): Promise<Result<U>>
  read(): Promise<Result<T | null>>
  write(value: T): Promise<Result<void>>
  remove(): Promise<Result<void>>
  dispose(): Promise<void>
}

function resolveStoreFile(options: NodeAtomicJsonStoreOptions): Result<string> {
  if (options.file !== undefined) {
    const valid = validatePath(options.file)
    if (!valid.ok) return valid
    return ok(options.file)
  }
  if (options.directory === undefined) {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the JSON store requires a file or directory option')
  }
  const validDirectory = validatePath(options.directory)
  if (!validDirectory.ok) return validDirectory
  const name = options.name ?? 'state.json'
  if (name.length === 0 || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0') || hasControlCharacters(name)) {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the JSON store name is invalid')
  }
  return ok(join(options.directory, name))
}

export function createNodeAtomicJsonStore<T = unknown>(options: NodeAtomicJsonStoreOptions): NodeAtomicJsonStore<T> {
  const resolved = resolveStoreFile(options)
  const file = resolved.ok ? resolved.value : ''
  const directory = file === '' ? '' : dirname(file)
  const mode = options.mode ?? 0o600
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024
  const serialize = options.serialize ?? ((value: unknown) => JSON.stringify(value))
  const active = resolved.ok

  const safeFailure = <U>(message: string): Promise<Result<U>> =>
    Promise.resolve(fail(LOCAL_FS_ERROR_CODES.invalidPath, message))

  return {
    file,
    async withExclusiveLock<U>(profile: Profile, task: () => Promise<Result<U>>): Promise<Result<U>> {
      if (!active) return safeFailure<U>('the JSON store path is invalid')
      const ready = await ensurePrivateDirectory(directory, 0o700)
      if (!ready.ok) return ready
      const leaseFile = basename(file) + '.lease'
      if (process.platform === 'win32') {
        try {
          await lstat(join(directory, leaseFile))
        } catch (error) {
          if (errorCodeOfFs(error) !== 'ENOENT') return mapFsFailure(error, 'inspect-directory')
          const created = createWindowsPrivateFile(join(directory, leaseFile))
          if (!created.ok) return created
        }
      }
      const provider = createPlatformLeaseProvider({ directory, store: profile.store, leaseFile })
      const lease = await provider.acquire(profile, { signal: AbortSignal.timeout(5000), deadlineMonoMs: performance.now() + 5000 })
      if (!lease.ok) return lease
      try {
        return await task()
      } finally {
        await lease.value.dispose()
      }
    },
    async read(): Promise<Result<T | null>> {
      if (!active) return safeFailure<T | null>('the JSON store path is invalid')
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
        return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the JSON store byte ceiling is invalid')
      }
      try {
        try {
          const directoryInfo = await lstat(directory)
          if (directoryInfo.isSymbolicLink()) {
            return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the parent directory is a symlink')
          }
          if (!directoryInfo.isDirectory()) {
            return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the parent path is not a directory')
          }
        } catch (error) {
          const code = errorCodeOfFs(error)
          if (code === 'ENOENT' || code === 'ENOTDIR') return ok(null)
          return mapFsFailure(error, 'inspect-directory')
        }
        let info: Stats
        try {
          info = await lstat(file)
        } catch (error) {
          if (errorCodeOfFs(error) === 'ENOENT') return ok(null)
          return mapFsFailure(error, 'read-store')
        }
        if (info.isSymbolicLink()) {
          return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the JSON store file is a symlink')
        }
        if (!info.isFile()) {
          return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the JSON store path is not a regular file')
        }
        if (info.size > maxBytes) {
          return fail(LOCAL_FS_ERROR_CODES.resourceBudget, 'the JSON store file exceeds the byte ceiling')
        }
        const read = await readBoundedBytes(file, maxBytes, {
          followSymlinks: false,
          maxAllowed: maxBytes,
        })
        if (!read.ok) return read
        let parsed: unknown
        try {
          parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.value)) as unknown
        } catch {
          return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the JSON store content is invalid')
        }
        return ok(parsed as T)
      } catch (error) {
        return mapFsFailure(error, 'read-store')
      }
    },
    async write(value: T): Promise<Result<void>> {
      if (!active) return safeFailure<void>('the JSON store path is invalid')
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
        return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the JSON store byte ceiling is invalid')
      }
      let text: string
      try {
        text = serialize(value)
      } catch {
        return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the JSON store serializer failed')
      }
      if (typeof text !== 'string') {
        return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the JSON store serializer returned a non-string')
      }
      const bytes = Buffer.from(text, 'utf8')
      if (bytes.byteLength > maxBytes) {
        return fail(LOCAL_FS_ERROR_CODES.resourceBudget, 'the JSON store value exceeds the byte ceiling')
      }
      const directoryReady = await ensurePrivateDirectory(directory, 0o700)
      if (!directoryReady.ok) return directoryReady
      try {
        const existing = await lstat(file)
        if (existing.isSymbolicLink()) {
          return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the JSON store file is a symlink')
        }
        if (!existing.isFile()) {
          return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the JSON store path is not a regular file')
        }
      } catch (error) {
        if (errorCodeOfFs(error) !== 'ENOENT') return mapFsFailure(error, 'write-store')
      }
      const written = await writeBytesAtomic(file, bytes, mode)
      if (!written.ok) return fail(written.error.code, written.error.message)
      return ok(undefined)
    },
    async remove(): Promise<Result<void>> {
      if (!active) return safeFailure<void>('the JSON store path is invalid')
      try {
        try {
          const directoryInfo = await lstat(directory)
          if (directoryInfo.isSymbolicLink()) {
            return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the parent directory is a symlink')
          }
          if (!directoryInfo.isDirectory()) {
            return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the parent path is not a directory')
          }
        } catch (error) {
          const code = errorCodeOfFs(error)
          if (code === 'ENOENT' || code === 'ENOTDIR') return ok(undefined)
          return mapFsFailure(error, 'remove-store')
        }
        const info = await lstat(file)
        if (info.isSymbolicLink()) {
          return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the JSON store file is a symlink')
        }
        if (!info.isFile()) {
          return fail(LOCAL_FS_ERROR_CODES.storePathUnsafe, 'the JSON store path is not a regular file')
        }
        await unlink(file)
        await syncDirectoryBestEffort(directory)
        return ok(undefined)
      } catch (error) {
        if (errorCodeOfFs(error) === 'ENOENT') return ok(undefined)
        return mapFsFailure(error, 'remove-store')
      }
    },
    async dispose(): Promise<void> {
      // The atomic store has no live descriptors or subscriptions.
    },
  }
}

export interface NodeWorktreeSidecarStore {
  read(primaryKey: string): Promise<Result<unknown | null>>
  write(primaryKey: string, value: unknown): Promise<Result<void>>
  remove(primaryKey: string): Promise<Result<void>>
  fileFor(primaryKey: string): string
  dispose(): Promise<void>
}

function sidecarFileFor(directory: string, primaryKey: string): Result<string> {
  if (typeof primaryKey !== 'string' || primaryKey.length === 0) {
    return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the sidecar primary key must be a non-empty string')
  }
  const hash = createHash('sha256').update(primaryKey, 'utf8').digest('hex')
  return ok(join(directory, `${hash}.json`))
}

export function createNodeWorktreeSidecarStore(directory: string): NodeWorktreeSidecarStore {
  const validDirectory = validatePath(directory)
  const fileFor = (primaryKey: string): string => {
    const file = sidecarFileFor(validDirectory.ok ? validDirectory.value : '', primaryKey)
    return file.ok ? file.value : ''
  }
  const storeFor = (primaryKey: string): Result<NodeAtomicJsonStore<unknown>> => {
    if (!validDirectory.ok) return validDirectory
    const file = sidecarFileFor(validDirectory.value, primaryKey)
    if (!file.ok) return file
    return ok(createNodeAtomicJsonStore<unknown>({ directory: validDirectory.value, name: basename(file.value), mode: 0o600 }))
  }
  return {
    fileFor,
    async read(primaryKey: string): Promise<Result<unknown | null>> {
      const store = storeFor(primaryKey)
      if (!store.ok) return store
      return await store.value.read()
    },
    async write(primaryKey: string, value: unknown): Promise<Result<void>> {
      const store = storeFor(primaryKey)
      if (!store.ok) return store
      return await store.value.write(value)
    },
    async remove(primaryKey: string): Promise<Result<void>> {
      const store = storeFor(primaryKey)
      if (!store.ok) return store
      return await store.value.remove()
    },
    async dispose(): Promise<void> {
      // Each operation is a standalone atomic file operation.
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Factory                                                                    */
/* -------------------------------------------------------------------------- */

export function createNodeLocalFilesPort(options: LocalFilesPortOptions = {}): LocalFilesPort {
  const maxListEntries = options.maxListEntries ?? options.maxEntries ?? DEFAULT_MAX_LIST_ENTRIES
  const maxReadLimit = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES
  const followSymlinks = options.followSymlinks ?? true
  const searchDefaults = {
    maxMatches: options.searchMaxMatches,
    maxVisited: options.searchMaxVisited,
    maxReadBytes: options.searchMaxReadBytes,
  }

  const readOptions = (signal?: AbortSignal) => ({
    followSymlinks,
    maxAllowed: maxReadLimit,
    ...(signal === undefined ? {} : { signal }),
  })

  const canonicalize = async (path: unknown, budgetOrSignal?: unknown): Promise<Result<string>> => {
    if (typeof path !== 'string') return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the local filesystem path must be a string')
    const context = signalOrBudgetDenial(budgetOrSignal, 'canonicalize')
    if (context.denial !== undefined) return context.denial
    return await canonicalizePath(path, context.signal)
  }

  const list = async (input: unknown, budgetOrSignal?: unknown): Promise<Result<unknown>> => {
    if (typeof input === 'string') {
      const context = signalOrBudgetDenial(budgetOrSignal, 'list')
      if (context.denial !== undefined) return context.denial
      return await listPath(input, maxListEntries, context.signal)
    }
    if (!isPathRequest(input)) return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the local listing path is invalid')
    const context = signalOrBudgetDenial(budgetOrSignal, 'list')
    if (context.denial !== undefined) return context.denial
    const path = input.path
    const before = !followSymlinks ? await boundEntry(path, true) : undefined
    if (before !== undefined && !before.ok) return before
    const detailed = await listPathDetailed(path, maxListEntries, context.signal)
    if (!detailed.ok) return detailed
    if (before !== undefined && !await stillBound(path, before.value.info, path, 'directory')) {
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted directory changed')
    }
    return ok({
      entries: detailed.value.map(entry => ({ name: entry.name, type: entry.type })),
      truncated: false,
    })
  }

  const stat = async (input: unknown, budgetOrSignal?: unknown): Promise<Result<unknown>> => {
    if (typeof input === 'string') {
      const context = signalOrBudgetDenial(budgetOrSignal, 'stat')
      if (context.denial !== undefined) return context.denial
      return await statPath(input, context.signal)
    }
    if (!isPathRequest(input)) return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the local stat path is invalid')
    const context = signalOrBudgetDenial(budgetOrSignal, 'stat')
    if (context.denial !== undefined) return context.denial
    const path = input.path
    const bound = !followSymlinks ? await boundEntry(path, false) : undefined
    if (bound !== undefined && !bound.ok) return bound
    const stated = await featureStat(path, context.signal)
    if (!stated.ok) return stated
    if (bound !== undefined && !await stillBound(path, bound.value.info, path, bound.value.kind)) {
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted path changed')
    }
    return stated
  }

  const readTextFile = async (path: string, maxBytes: number, signal?: AbortSignal): Promise<Result<LocalTextFile>> =>
    await readTextBounded(path, maxBytes, readOptions(signal))

  const readFeatureContent = async (input: unknown, budgetOrSignal?: unknown): Promise<Result<FeatureLocalTextContent>> => {
    if (!isPathRequest(input)) return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the local read path is invalid')
    const context = signalOrBudgetDenial(budgetOrSignal, 'read')
    if (context.denial !== undefined) return context.denial
    const requestedMax = (input as FeatureLocalReadRequest).maxBytes
    const maxBytes = typeof requestedMax === 'number' ? requestedMax : maxReadLimit
    const read = await readTextBounded(input.path, maxBytes, {
      ...readOptions(context.signal),
      ...(!followSymlinks ? { expectedCanonical: input.path } : {}),
    })
    if (!read.ok) return read
    return ok({ text: read.value.content, size: read.value.size })
  }

  const readText = async (path: unknown, optionsOrBytes?: unknown, signalArg?: unknown): Promise<Result<unknown>> => {
    if (typeof path !== 'string') return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the local read path must be a string')
    if (typeof optionsOrBytes === 'number') {
      const context = signalOrBudgetDenial(signalArg, 'readText')
      if (context.denial !== undefined) return context.denial
      return await readTextFile(path, optionsOrBytes, context.signal)
    }
    const options = typeof optionsOrBytes === 'object' && optionsOrBytes !== null
      ? optionsOrBytes as { maxBytes?: unknown }
      : {}
    const context = signalOrBudgetDenial(signalArg, 'readText')
    if (context.denial !== undefined) return context.denial
    const maxBytes = typeof options.maxBytes === 'number' ? options.maxBytes : maxReadLimit
    const read = await readTextBounded(path, maxBytes, readOptions(context.signal))
    if (!read.ok) return read
    return ok(read.value.content)
  }

  const readBytes = async (input: unknown, second?: unknown, third?: unknown): Promise<Result<unknown>> => {
    if (typeof input === 'string') {
      if (typeof second !== 'number') return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the byte ceiling must be a number')
      const context = signalOrBudgetDenial(third, 'readBytes')
      if (context.denial !== undefined) return context.denial
      return await readBoundedBytes(input, second, readOptions(context.signal))
    }
    if (!isPathRequest(input)) return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the local byte read path is invalid')
    const context = signalOrBudgetDenial(second, 'readBytes')
    if (context.denial !== undefined) return context.denial
    const request = input as FeatureLocalByteReadRequest
    const offset = request.offset ?? 0
    if (!Number.isSafeInteger(offset) || offset < 0) return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the read offset is invalid')
    const ceiling = request.maxBytes ?? maxReadLimit
    if (!Number.isSafeInteger(ceiling) || ceiling < 0) return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the byte ceiling is invalid')
    let length = request.length ?? request.limit ?? Math.max(0, ceiling - offset)
    if (!Number.isSafeInteger(length) || length < 0) return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the read length is invalid')
    if (request.maxBytes !== undefined) length = Math.min(length, request.maxBytes)
    if (offset + length > maxReadLimit) return fail(LOCAL_FS_ERROR_CODES.resourceBudget, 'the byte range exceeds the adapter ceiling')
    const bytes = await readRangeBounded(input.path, offset, length, maxReadLimit, {
      followSymlinks,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      ...(!followSymlinks ? { expectedCanonical: input.path } : {}),
    })
    if (!bytes.ok) return bytes
    return ok({ bytes: bytes.value, size: bytes.value.byteLength })
  }

  const search = async (input: unknown, budgetOrSignal?: unknown): Promise<Result<unknown>> => {
    const context = signalOrBudgetDenial(budgetOrSignal, 'search')
    if (context.denial !== undefined) return context.denial
    if (typeof input !== 'object' || input === null) return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the search input is invalid')
    const record = input as Record<string, unknown>
    if (typeof record.rootPath === 'string' && typeof record.root !== 'string') {
      const query = typeof record.query === 'string' ? record.query : ''
      const result = await searchTree({
        root: record.rootPath,
        query,
        ...(Array.isArray(record.excludedPaths) ? { excludedPaths: record.excludedPaths as readonly string[] } : {}),
        ...(typeof record.includeHidden === 'boolean' ? { includeHidden: record.includeHidden } : {}),
        ...(typeof record.respectGitignore === 'boolean' ? { respectGitignore: record.respectGitignore } : {}),
        ...(searchDefaults.maxMatches === undefined ? {} : { maxMatches: searchDefaults.maxMatches }),
        ...(searchDefaults.maxVisited === undefined ? {} : { maxVisited: searchDefaults.maxVisited }),
        ...(searchDefaults.maxReadBytes === undefined ? {} : { maxReadBytes: searchDefaults.maxReadBytes }),
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      }, !followSymlinks)
      if (!result.ok) return result
      return ok({
        matches: result.value.matches.map(match => ({
          path: match.path,
          type: match.type === 'dir' ? 'directory' : 'file',
        })),
        truncated: result.value.truncated,
        incomplete: result.value.incomplete,
      })
    }
    return await searchTree({
      ...(record as unknown as LocalSearchInput),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      ...(searchDefaults.maxMatches === undefined ? {} : { maxMatches: searchDefaults.maxMatches }),
      ...(searchDefaults.maxVisited === undefined ? {} : { maxVisited: searchDefaults.maxVisited }),
      ...(searchDefaults.maxReadBytes === undefined ? {} : { maxReadBytes: searchDefaults.maxReadBytes }),
    })
  }

  const watch = async (input: unknown, listener: unknown, budgetOrSignal?: unknown): Promise<Result<unknown>> => {
    if (typeof input === 'string') {
      if (typeof listener !== 'function') return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'a watch listener is required')
      const context = signalOrBudgetDenial(budgetOrSignal, 'watch')
      if (context.denial !== undefined) return context.denial
      return await watchPath(input, listener as (frame: LocalWatchFrame) => void, {
        recursive: true,
        debounceMs: 50,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      })
    }
    if (!isPathRequest(input)) return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the local watch path is invalid')
    if (typeof listener !== 'function') return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'a watch listener is required')
    const context = signalOrBudgetDenial(budgetOrSignal, 'watch')
    if (context.denial !== undefined) return context.denial
    const onFeatureFrame = listener as (frame: FeatureLocalWatchFrame) => void
    const rootPath = input.rootPath ?? input.path
    return await watchPath(input.path, (frame) => {
      if (frame.type === 'error') {
        onFeatureFrame({ kind: 'error', timestamp: Date.now(), error: frame.code })
        return
      }
      const featureFrame: {
        kind: string
        relativePath?: string
        components?: readonly string[]
        timestamp: number
      } = {
        kind: frame.eventType,
        timestamp: Date.now(),
      }
      if (frame.filename !== null) {
        const absolute = join(input.path, frame.filename)
        const rel = relative(rootPath, absolute)
        if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) {
          const components = rel.split(/[\\/]+/u).filter(component => component.length > 0)
          featureFrame.relativePath = rel.replaceAll('\\', '/')
          featureFrame.components = components
        }
      }
      try {
        onFeatureFrame(featureFrame)
      } catch {
        // A consumer callback error cannot break the watcher lifecycle.
      }
    }, {
      recursive: true,
      debounceMs: 50,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    })
  }

  const readAllHandler = async (input: unknown, budgetOrSignal?: unknown): Promise<Result<unknown>> => {
    return await readFeatureContent(input, budgetOrSignal)
  }

  const readDir = async (path: unknown): Promise<Result<readonly ContextFsDirEntry[]>> => {
    if (typeof path !== 'string') return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the readDir path must be a string')
    return await contextReadDir(path, maxListEntries)
  }

  const readHead = async (path: unknown, maxBytes: unknown): Promise<Result<string>> => {
    if (typeof path !== 'string') return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the readHead path must be a string')
    if (typeof maxBytes !== 'number') return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the head byte ceiling must be a number')
    return await readHeadText(path, maxBytes, { followSymlinks, maxAllowed: maxReadLimit })
  }

  const writeNoReplace = async (path: unknown, bytes: unknown, writeOptions?: unknown): Promise<Result<LocalTextFile & { readonly path: string }>> => {
    if (typeof path !== 'string' || !(bytes instanceof Uint8Array)) {
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the exclusive write requires a path and bytes')
    }
    const optionsRecord = typeof writeOptions === 'object' && writeOptions !== null ? writeOptions as { mode?: number; signal?: AbortSignal } : {}
    return await writeBytesNoReplace(path, bytes, optionsRecord.mode ?? 0o600, optionsRecord.signal)
  }

  const writeAtomic = async (path: unknown, bytes: unknown, writeOptions?: unknown): Promise<Result<LocalTextFile & { readonly path: string }>> => {
    if (typeof path !== 'string' || !(bytes instanceof Uint8Array)) {
      return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the atomic write requires a path and bytes')
    }
    const optionsRecord = typeof writeOptions === 'object' && writeOptions !== null ? writeOptions as { mode?: number; signal?: AbortSignal } : {}
    return await writeBytesAtomic(path, bytes, optionsRecord.mode ?? 0o600, optionsRecord.signal)
  }

  const implementation = {
    canonicalize,
    realpath: canonicalize,
    stat,
    lstat: async (path: unknown, signal?: unknown) => {
      if (typeof path !== 'string') return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the lstat path must be a string')
      const context = signalOrBudgetDenial(signal, 'lstat')
      if (context.denial !== undefined) return context.denial
      return await lstatPath(path, context.signal)
    },
    list,
    listDir: list,
    read: async (path: unknown, maxBytes?: unknown, signal?: unknown) => {
      if (isPathRequest(path)) return await readFeatureContent(path, maxBytes)
      if (typeof path !== 'string') return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the local read path must be a string')
      if (typeof maxBytes !== 'number') return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'the byte ceiling must be a number')
      const context = signalOrBudgetDenial(signal, 'read')
      if (context.denial !== undefined) return context.denial
      return await readBoundedBytes(path, maxBytes, readOptions(context.signal))
    },
    readAll: readAllHandler,
    readRelated: readAllHandler,
    readBytes,
    readText,
    readFileText: async (path: unknown, maxBytes: unknown, signal?: unknown) => {
      if (typeof path !== 'string' || typeof maxBytes !== 'number') {
        return fail(LOCAL_FS_ERROR_CODES.invalidContent, 'readFileText requires a path and byte ceiling')
      }
      const context = signalOrBudgetDenial(signal, 'readFileText')
      if (context.denial !== undefined) return context.denial
      return await readTextFile(path, maxBytes, context.signal)
    },
    readDir,
    readHead,
    search,
    watch,
    changes: watch,
    writeNoReplace,
    writeAtomic,
  }
  return implementation as unknown as LocalFilesPort
}

/** Context-feature filesystem port with context-shaped stat/readDir/readText/readHead. */
export function createNodeContextFsPort(options: LocalFilesPortOptions = {}): NodeContextFsPort {
  const maxListEntries = options.maxListEntries ?? options.maxEntries ?? DEFAULT_MAX_LIST_ENTRIES
  const maxReadLimit = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES
  const followSymlinks = options.followSymlinks ?? true
  const inspect = async <T>(path: string, directoryOnly: boolean, read: () => Promise<Result<T>>): Promise<Result<T>> => {
    if (followSymlinks) return read()
    const bound = await boundEntry(path, directoryOnly)
    if (!bound.ok) return bound
    const result = await read()
    if (!result.ok) return result
    return await stillBound(path, bound.value.info, path, bound.value.kind)
      ? result
      : fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted context path changed')
  }
  return {
    canonicalize: async (path: string) => await canonicalizePath(path),
    stat: async (path: string) => await inspect(path, false, () => contextStat(path)),
    readDir: async (path: string) => await inspect(path, true, () => contextReadDir(path, maxListEntries)),
    readText: async (path: string, readOptionsArg?: Readonly<{ maxBytes?: number }>) => {
      const maxBytes = readOptionsArg?.maxBytes ?? maxReadLimit
      const read = await readTextBounded(path, maxBytes,
        { followSymlinks, maxAllowed: maxReadLimit, ...(!followSymlinks ? { expectedCanonical: path } : {}) })
      if (!read.ok) return read
      if (!followSymlinks && readOptionsArg && Object.hasOwn(readOptionsArg, 'managedSkill')) {
        const binding = (readOptionsArg as { managedSkill: SkillBinding }).managedSkill
        const proof = bindSkill(path, binding.stamp, read.value.content, maxBytes)
        if (!proof.bound()) return fail(LOCAL_FS_ERROR_CODES.invalidPath, 'the admitted skill changed')
        binding.record(proof)
      }
      return ok(read.value.content)
    },
    readHead: async (path: string, maxBytes: number) => await readHeadText(path, maxBytes,
      { followSymlinks, maxAllowed: maxReadLimit, ...(!followSymlinks ? { expectedCanonical: path } : {}) }),
  }
}
