/**
 * Frozen wire/contract layer for the S6-5A Files/Search/Preview feature.
 *
 * This module is universal: no node builtins, no external packages. It owns
 * the fixed remote-files vocabulary, budgets, strict request/response parsers
 * and the pure error-classification helpers. Side-effectful operations live in
 * the feature engine and always pass the injected FeatureGate and RemoteFiles
 * authorization/IO ports.
 */

import { fail, ok, type Denial, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { defaultNewId, isRecord } from './contracts.ts'

export type FilesRootKind = 'primary' | 'additional' | 'remote'

/**
 * The only identity basis for a Files node. Display paths, remote spellings
 * and `user@host:port/path` are presentation metadata and never enter here.
 */
export type RootRef =
  | 'primary'
  | Readonly<{ kind: 'additional'; rootId: string }>
  | Readonly<{ kind: 'remote'; environmentId: string; rootId: string }>

/** Opaque tree-node identity key: root reference + relative path + incarnation. */
export type FileNodeKey = string

export type FilesErrorClass = 'terminal' | 'nonterminal'

/**
 * The seven authorization-class codes that terminate a remote provider and
 * fall back to the primary root. Every other vocabulary entry is a row or
 * single-request failure that keeps the tree ready.
 */
export const FILES_AUTH_ERROR_CODES = Object.freeze([
  'provider-unavailable',
  'capability-unsupported',
  'session-unavailable',
  'root-unregistered',
  'root-identity-changed',
  'binding-changed',
  'environment-changed',
] as const)

export type FilesAuthErrorCode = typeof FILES_AUTH_ERROR_CODES[number]

export const REMOTE_FILES_FAILURES = Object.freeze({
  'provider-unavailable': { message: 'the remote files service is not mounted', retryable: true },
  'capability-unsupported': { message: 'this remote root does not support the requested file capability', retryable: false },
  'session-unavailable': { message: 'the session is not live or has no resolvable workspace', retryable: true },
  'permission-denied': { message: 'the remote denied access to this path', retryable: false },
  'root-unregistered': { message: 'this remote root is not registered for the session primary', retryable: false },
  'root-identity-changed': { message: 'the remote root identity changed; re-list from the root', retryable: true },
  'binding-changed': { message: 'the remote binding changed since the view was issued; reload the list', retryable: true },
  'environment-changed': { message: 'the remote environment definition changed; reload the list', retryable: true },
  'connection-failed': { message: 'the remote connection could not be established', retryable: true },
  'connection-lost': { message: 'the remote connection was lost during the operation', retryable: true },
  'directory-not-found': { message: 'the remote directory does not exist', retryable: false },
  'not-directory': { message: 'the remote path is not a directory', retryable: false },
  'path-escapes-root': { message: 'the remote path resolves outside its registered root', retryable: false },
  'timeout': { message: 'the remote operation exceeded its deadline', retryable: true },
  'cancelled': { message: 'the remote operation was cancelled', retryable: true },
  'resource-budget': { message: 'the remote operation exceeded its resource budget', retryable: true },
  'invalid-request': { message: 'the remote request was rejected', retryable: false },
  'invalid-listing': { message: 'the remote returned a directory listing the host cannot trust', retryable: true },
  'preview-not-authorized': { message: 'file preview is not authorized for this remote root', retryable: false },
  'preview-expired': { message: 'the remote preview resource has expired', retryable: false },
  'file-not-found': { message: 'the remote file no longer exists', retryable: true },
  'not-regular-file': { message: 'the remote target is not a regular file', retryable: false },
  'file-too-large': { message: 'the remote file exceeds the operation limit', retryable: false },
  'file-changed': { message: 'the remote file changed during reading', retryable: true },
  'invalid-content': { message: 'the remote file response is invalid', retryable: false },
  'search-not-authorized': { message: 'workspace search is not authorized for this remote root', retryable: false },
  'invalid-search': { message: 'the remote search response is invalid', retryable: false },
  'download-not-authorized': { message: 'file download is not authorized for this remote root', retryable: false },
  'invalid-transfer': { message: 'the remote download request does not match the transfer', retryable: false },
  'invalid-download': { message: 'the remote download response is invalid', retryable: false },
  'download-offset-mismatch': { message: 'the remote download frame offset does not match the expected offset', retryable: false },
  'download-length-mismatch': { message: 'the remote download frame length does not match the transfer size', retryable: false },
  'download-sha256-mismatch': { message: 'the remote download content failed sha256 verification', retryable: false },
  'capability-missing': { message: 'the host capability required for this operations is absent', retryable: false },
} as const)

export type RemoteFilesErrorCode = keyof typeof REMOTE_FILES_FAILURES

export const REMOTE_FILES_ERROR_CODES = Object.freeze(
  Object.keys(REMOTE_FILES_FAILURES) as RemoteFilesErrorCode[],
)

export function remoteFilesFailureMessage(code: string): string {
  const entry = (REMOTE_FILES_FAILURES as Record<string, { message: string } | undefined>)[code]
  return entry?.message ?? REMOTE_FILES_FAILURES['invalid-request'].message
}

export function remoteFilesFailure(code: RemoteFilesErrorCode, extra: Omit<Partial<Denial>, 'code' | 'message'> = {}): Result<never> {
  return fail(code, REMOTE_FILES_FAILURES[code].message, extra)
}

export const REMOTE_FILES_LIMITS = Object.freeze({
  entries: 1024,
  responseBytes: 128 * 1024,
  wireBytes: 512 * 1024,
  deadlineMs: 12_000,
  concurrent: 4,
  pathBytes: 4096,
  absolutePathBytes: 8192,
  maxRelativeSegments: 64,
  waitConcurrent: 16,
  waitLeaseMs: 15_000,
  waitAdmissionMs: 4_000,
  previewBytes: 2 * 1024 * 1024,
  previewResources: 8,
  previewContentViews: 4,
  previewReadConcurrent: 2,
  searchConcurrent: 2,
  searchDeadlineMs: 20_000,
  searchEntries: 20_000,
  searchDirectories: 256,
  searchDepth: 32,
  searchMatches: 512,
  searchResponseBytes: 512 * 1024,
  downloadBytes: 16 * 1024 * 1024,
  downloadBlockBytes: 256 * 1024,
  downloadDeadlineMs: 120_000,
  downloadIdleMs: 12_000,
  downloadConcurrent: 2,
  read: Object.freeze({
    bytes: 2 * 1024 * 1024,
    blockBytes: 128 * 1024,
    maxReadRequests: 65,
    concurrent: 2,
    deadlineMs: 20_000,
  }),
  preview: Object.freeze({
    bytes: 2 * 1024 * 1024,
    blockBytes: 128 * 1024,
    maxReadRequests: 65,
    concurrent: 2,
    deadlineMs: 20_000,
    resources: 8,
    contentViews: 4,
    readConcurrent: 2,
  }),
  search: Object.freeze({
    concurrent: 2,
    deadlineMs: 20_000,
    excludedPaths: 64,
    entries: 20_000,
    directories: 256,
    depth: 32,
    matches: 512,
    responseBytes: 512 * 1024,
    ignoreFiles: 96,
    ignoreFileBytes: 32 * 1024,
    ignoreBytes: 512 * 1024,
    ignorePatternBytes: 512,
    ignorePatternWildcards: 8,
    ignoreWork: 2_000_000,
  }),
  download: Object.freeze({
    bytes: 16 * 1024 * 1024,
    blockBytes: 256 * 1024,
    deadlineMs: 120_000,
    idleMs: 12_000,
    concurrent: 2,
    maxReadRequests: 513,
  }),
} as const)

export const REMOTE_FILE_PREVIEW_TRANSPORT = 'sftp-binary-v1'
export const REMOTE_FILES_SEARCH_TRANSPORT = 'sftp-search-v1'
export const REMOTE_FILE_DOWNLOAD_TRANSPORT = 'sftp-download-v1'

export const REMOTE_FILES_ENDPOINTS = Object.freeze({
  list: 'remoteFiles.list',
  read: 'remoteFiles.read',
  search: 'remoteFiles.search',
  downloadStart: 'remoteFiles.downloadStart',
  downloadNext: 'remoteFiles.downloadNext',
  downloadCancel: 'remoteFiles.downloadCancel',
  previewOpen: 'remoteFiles.previewOpen',
  waitForAuthorizationChange: 'remotes.waitForAuthorizationChange',
  remotesList: 'remotes.list',
} as const)

export type RemoteFilesEndpoint = typeof REMOTE_FILES_ENDPOINTS[keyof typeof REMOTE_FILES_ENDPOINTS]

export const FILE_PREVIEW_RESOURCE_PREFIX = 'dsh-resource://mrfw-remote/'

export const REMOTE_PREVIEW_RESOURCE_PREFIX = FILE_PREVIEW_RESOURCE_PREFIX

export type RemoteFilesPurpose = 'list' | 'read' | 'search' | 'download' | 'preview'

/** The deployed binding assertions relevant to Files. */
export type RemoteFilesBinding = Readonly<{
  actions?: readonly string[] | undefined
  read?: boolean | undefined
  directoryListing?: string | null | undefined
  filePreview?: string | null | undefined
  fileSearch?: string | null | undefined
  fileDownload?: string | null | undefined
  transport?: string | undefined
  previewTransport?: string | undefined
  searchTransport?: string | undefined
  downloadTransport?: string | undefined
  preview?: string | null | undefined
  search?: string | null | undefined
  download?: string | null | undefined
  endpoint?: Readonly<{
    preview?: string | null | undefined
    search?: string | null | undefined
    download?: string | null | undefined
    previewTransport?: string | null | undefined
    searchTransport?: string | null | undefined
    downloadTransport?: string | null | undefined
  }> | undefined
  transports?: Readonly<{
    preview?: string | null | undefined
    search?: string | null | undefined
    download?: string | null | undefined
  }> | undefined
}>

function bindingHasRead(binding: RemoteFilesBinding): boolean {
  if (binding.actions !== undefined && binding.actions.includes('read')) return true
  return binding.read === true
}

function bindingHasListing(binding: RemoteFilesBinding): boolean {
  return binding.directoryListing === 'stable-path'
}

function bindingAdvertises(binding: RemoteFilesBinding, transport: 'preview' | 'search' | 'download'): boolean {
  const expected = transport === 'preview'
    ? REMOTE_FILE_PREVIEW_TRANSPORT
    : transport === 'search'
      ? REMOTE_FILES_SEARCH_TRANSPORT
      : REMOTE_FILE_DOWNLOAD_TRANSPORT
  const values: Array<string | null | undefined> = [
    transport === 'preview' ? binding.previewTransport : transport === 'search' ? binding.searchTransport : binding.downloadTransport,
    transport === 'preview' ? binding.preview : transport === 'search' ? binding.search : binding.download,
    binding.transport,
    binding.endpoint?.[transport],
    binding.endpoint?.[`${transport}Transport` as 'previewTransport' | 'searchTransport' | 'downloadTransport'],
    binding.transports?.[transport],
  ]
  return values.some(value => value === expected)
}

/**
 * Whether a deployed binding grants one operation right now. The independent
 * `stable-path` assertions are never inherited from one another, and a missing
 * prerequisite or endpoint transport advert rejects the operation.
 */
export function remoteFilesBindingAccepts(binding: RemoteFilesBinding, purpose: RemoteFilesPurpose): boolean {
  if (binding === null || typeof binding !== 'object') return false
  if (!bindingHasRead(binding) || !bindingHasListing(binding)) return false
  if (purpose === 'list') return true
  if (purpose === 'read' || purpose === 'preview') {
    return binding.filePreview === 'stable-path' && bindingAdvertises(binding, 'preview')
  }
  if (purpose === 'search') {
    return binding.fileSearch === 'stable-path' && bindingAdvertises(binding, 'search')
  }
  return binding.fileDownload === 'stable-path' && bindingAdvertises(binding, 'download')
}

/** Distinguish why {@link remoteFilesBindingAccepts} refused, using fixed codes. */
export function remoteFilesBindingRejection(binding: RemoteFilesBinding, purpose: RemoteFilesPurpose): RemoteFilesErrorCode {
  if (binding === null || typeof binding !== 'object' || !bindingHasRead(binding) || !bindingHasListing(binding)) {
    return 'capability-unsupported'
  }
  if (purpose === 'list') return 'capability-unsupported'
  if (purpose === 'preview' || purpose === 'read') {
    if (binding.filePreview !== 'stable-path') return 'preview-not-authorized'
    return bindingAdvertises(binding, 'preview') ? 'capability-unsupported' : 'capability-unsupported'
  }
  if (purpose === 'search') {
    if (binding.fileSearch !== 'stable-path') return 'search-not-authorized'
    return 'capability-unsupported'
  }
  if (binding.fileDownload !== 'stable-path') return 'download-not-authorized'
  return 'capability-unsupported'
}

/** Whether `code` is one of the seven terminal authorization class codes. */
export function isAuthorizedErrorCode(code: string): boolean {
  return (FILES_AUTH_ERROR_CODES as readonly string[]).includes(code)
}

export function classifyFilesError(code: string): FilesErrorClass {
  return isAuthorizedErrorCode(code) ? 'terminal' : 'nonterminal'
}

/** Opaque preview resource address carrying only a random UUID. */
export function createPreviewResourceId(newId: string | (() => string) = () => String(defaultNewId())): string {
  const id = typeof newId === 'string' ? newId : newId()
  if (!isUuidV4(id)) throw new RangeError('preview resource id must be a lowercase random UUID v4')
  return `${FILE_PREVIEW_RESOURCE_PREFIX}${id}`
}

export function isPreviewResourceAddress(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(FILE_PREVIEW_RESOURCE_PREFIX)) return false
  return isUuidV4(value.slice(FILE_PREVIEW_RESOURCE_PREFIX.length))
}

export function isUuidV4(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
}

export function utf8Length(text: string): number {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else bytes += 3
    } else bytes += 3
  }
  return bytes
}

function wellFormed(text: string): boolean {
  const check = (text as { isWellFormed?: () => boolean }).isWellFormed
  if (typeof check === 'function') return check.call(text)
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

function validRemoteSegment(segment: string): boolean {
  return segment !== ''
    && segment !== '.'
    && segment !== '..'
    && !segment.includes('\0')
    && utf8Length(segment) <= 255
    && wellFormed(segment)
}

export function validRemoteRelativePath(path: string): boolean {
  if (path === '') return true
  if (path.length > REMOTE_FILES_LIMITS.pathBytes || utf8Length(path) > REMOTE_FILES_LIMITS.pathBytes) return false
  if (!wellFormed(path) || path.includes('\0')) return false
  const segments = path.split('/')
  return segments.length <= REMOTE_FILES_LIMITS.maxRelativeSegments && segments.every(validRemoteSegment)
}

export function validRemoteName(name: string): boolean {
  return !name.includes('/') && validRemoteSegment(name)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key))
}

function invalidRequest(): Result<never> {
  return remoteFilesFailure('invalid-request')
}

const ID_PATTERN_SESSION = { min: 1, max: 256 }
const ENVIRONMENT_PATTERN = /^[a-z0-9][a-z0-9-]{2,62}$/u
const ROOT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u
const HASH_PATTERN = /^[0-9a-f]{64}$/u

function validSessionId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length >= ID_PATTERN_SESSION.min
    && value.length <= ID_PATTERN_SESSION.max
    && wellFormed(value)
    && !value.includes('\0')
}

function validEnvironmentId(value: unknown): value is string {
  return typeof value === 'string' && ENVIRONMENT_PATTERN.test(value) && value !== 'local'
}

function validRootId(value: unknown): value is string {
  return typeof value === 'string' && ROOT_PATTERN.test(value)
}

function validAuthorization(value: unknown): value is string {
  return typeof value === 'string' && HASH_PATTERN.test(value)
}

type BaseRequest = {
  readonly sessionId: string
  readonly environmentId: string
  readonly rootId: string
  readonly authorization: string
}

export type RemoteFilesListRequest = BaseRequest & {
  readonly relativePath: string
}

export type RemoteFilesReadRequest = BaseRequest & {
  readonly relativePath: string
}

export type RemoteFilesAuthorizationRequest = BaseRequest

export type RemoteFilesSearchRequest = BaseRequest & {
  readonly query: string
  readonly excludedPaths: readonly string[]
  readonly includeHidden: boolean
  readonly respectGitignore: boolean
}

export type RemoteFilesDownloadStartRequest = RemoteFilesReadRequest

export type RemoteFilesDownloadNextRequest = BaseRequest & {
  readonly relativePath: string
  readonly transferId: string
  readonly offset: number
}

export type RemoteFilesDownloadCancelRequest = BaseRequest & {
  readonly relativePath: string
  readonly transferId: string
}

export type RemoteFilesRemotesListRequest = Readonly<{ sessionId: string }>

export type ParsedRemoteFilesRequest =
  | RemoteFilesListRequest
  | RemoteFilesReadRequest
  | RemoteFilesSearchRequest
  | RemoteFilesDownloadStartRequest
  | RemoteFilesDownloadNextRequest
  | RemoteFilesDownloadCancelRequest
  | RemoteFilesRemotesListRequest

export type RemoteFilesEndpointKind =
  | 'list'
  | 'read'
  | 'search'
  | 'downloadStart'
  | 'downloadNext'
  | 'downloadCancel'
  | 'previewOpen'
  | 'waitForAuthorizationChange'
  | 'remotesList'

interface EndpointInfo {
  readonly kind: RemoteFilesEndpointKind
  readonly code: RemoteFilesErrorCode
}

function resolveEndpoint(endpoint: string): EndpointInfo | undefined {
  switch (endpoint) {
    case REMOTE_FILES_ENDPOINTS.list: return { kind: 'list', code: 'invalid-request' }
    case REMOTE_FILES_ENDPOINTS.read: return { kind: 'read', code: 'invalid-request' }
    case REMOTE_FILES_ENDPOINTS.search: return { kind: 'search', code: 'invalid-request' }
    case REMOTE_FILES_ENDPOINTS.downloadStart:
    case 'remoteFiles.download.start':
      return { kind: 'downloadStart', code: 'invalid-request' }
    case REMOTE_FILES_ENDPOINTS.downloadNext:
    case 'remoteFiles.download.next':
      return { kind: 'downloadNext', code: 'invalid-request' }
    case REMOTE_FILES_ENDPOINTS.downloadCancel:
    case 'remoteFiles.download.cancel':
      return { kind: 'downloadCancel', code: 'invalid-request' }
    case REMOTE_FILES_ENDPOINTS.previewOpen:
    case 'remoteFiles.preview.open':
      return { kind: 'previewOpen', code: 'invalid-request' }
    case REMOTE_FILES_ENDPOINTS.waitForAuthorizationChange:
      return { kind: 'waitForAuthorizationChange', code: 'invalid-request' }
    case REMOTE_FILES_ENDPOINTS.remotesList:
    case 'remotes':
      return { kind: 'remotesList', code: 'invalid-request' }
    default:
      return undefined
  }
}

function parseBase(raw: Record<string, unknown>): Result<BaseRequest> {
  const { sessionId, environmentId, rootId, authorization } = raw
  if (!validSessionId(sessionId) || !validEnvironmentId(environmentId)
    || !validRootId(rootId) || !validAuthorization(authorization)) {
    return invalidRequest()
  }
  return ok({ sessionId, environmentId, rootId, authorization })
}

/**
 * Strictly parse one panel request. Unknown fields (including raw remote
 * paths, primaryRoot, hostKey, pin, credentials or authorization objects) are
 * rejected with the fixed `invalid-request` code and never reach a port.
 */
export function parseRemoteFilesRequest(endpoint: string, raw: unknown): Result<ParsedRemoteFilesRequest> {
  const info = resolveEndpoint(endpoint)
  if (info === undefined || !isRecord(raw)) return invalidRequest()

  if (info.kind === 'remotesList') {
    if (!exactKeys(raw, ['sessionId']) || !validSessionId(raw.sessionId)) return invalidRequest()
    return ok({ sessionId: raw.sessionId })
  }

  if (info.kind === 'waitForAuthorizationChange') {
    if (!exactKeys(raw, ['sessionId', 'environmentId', 'rootId', 'authorization'])) return invalidRequest()
    return parseBase(raw)
  }

  if (info.kind === 'list' || info.kind === 'read' || info.kind === 'downloadStart' || info.kind === 'previewOpen') {
    if (!exactKeys(raw, ['sessionId', 'environmentId', 'rootId', 'relativePath', 'authorization'])) return invalidRequest()
    const base = parseBase(raw)
    if (!base.ok) return base
    const { relativePath } = raw
    if (typeof relativePath !== 'string' || !validRemoteRelativePath(relativePath)) return invalidRequest()
    if (info.kind !== 'list' && relativePath === '') return invalidRequest()
    return ok({ ...base.value, relativePath })
  }

  if (info.kind === 'downloadCancel') {
    if (!exactKeys(raw, ['sessionId', 'environmentId', 'rootId', 'relativePath', 'authorization', 'transferId'])) return invalidRequest()
    const base = parseBase(raw)
    if (!base.ok) return base
    const { relativePath, transferId } = raw
    if (typeof relativePath !== 'string' || relativePath === '' || !validRemoteRelativePath(relativePath)) return invalidRequest()
    if (!isUuid(transferId)) return invalidRequest()
    return ok({ ...base.value, relativePath, transferId })
  }

  if (info.kind === 'downloadNext') {
    if (!exactKeys(raw, ['sessionId', 'environmentId', 'rootId', 'relativePath', 'authorization', 'transferId', 'offset'])) return invalidRequest()
    const base = parseBase(raw)
    if (!base.ok) return base
    const { relativePath, transferId, offset } = raw
    if (typeof relativePath !== 'string' || relativePath === '' || !validRemoteRelativePath(relativePath)) return invalidRequest()
    if (!isUuid(transferId)) return invalidRequest()
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > REMOTE_FILES_LIMITS.downloadBytes) {
      return invalidRequest()
    }
    return ok({ ...base.value, relativePath, transferId, offset })
  }

  // search
  if (!exactKeys(raw, ['sessionId', 'environmentId', 'rootId', 'authorization', 'query', 'excludedPaths', 'includeHidden', 'respectGitignore'])) {
    return invalidRequest()
  }
  const base = parseBase(raw)
  if (!base.ok) return base
  const { query, excludedPaths, includeHidden, respectGitignore } = raw
  if (typeof query !== 'string' || query.length === 0 || query.length > 256
    || query !== query.trim() || query.includes('\0') || !wellFormed(query)) {
    return invalidRequest()
  }
  if (!Array.isArray(excludedPaths) || excludedPaths.length > REMOTE_FILES_LIMITS.search.excludedPaths) return invalidRequest()
  for (const excluded of excludedPaths) {
    if (typeof excluded !== 'string' || excluded.length < 1 || excluded.length > REMOTE_FILES_LIMITS.pathBytes
      || !validRemoteRelativePath(excluded)) {
      return invalidRequest()
    }
  }
  if (typeof includeHidden !== 'boolean' || typeof respectGitignore !== 'boolean') return invalidRequest()
  return ok({
    ...base.value,
    query,
    excludedPaths: [...excludedPaths as string[]],
    includeHidden,
    respectGitignore,
  })
}

export type RemoteEntryKind = 'file' | 'directory' | 'symlink' | 'other'

export type RemoteEntry = Readonly<{
  name: string
  type: RemoteEntryKind
}>

export type RemoteFilesListing = Readonly<{
  entries: readonly RemoteEntry[]
  truncated: boolean
}>

export type RemoteFilesReadContent = Readonly<{
  kind: 'file'
  size: number
  modifiedAt?: number
  complete: true
  bytes: Uint8Array
}>

export type RemoteFilesSearchMatch = Readonly<{
  path: string
  type: 'file' | 'directory'
}>

export type RemoteFilesSearchResult = Readonly<{
  matches: readonly RemoteFilesSearchMatch[]
  incomplete: boolean
  truncated: boolean
}>

export type RemoteFilesDownloadStartResult = Readonly<{
  transferId: string
  size: number
}>

export type RemoteFilesDownloadChunk =
  | Readonly<{ offset: number; done: false; bytes: Uint8Array }>
  | Readonly<{ offset: number; done: true; bytes: Uint8Array; sha256: string }>

export type RemoteFilesAuthorizationAnswer = Readonly<{ unchanged: true }>
export type RemoteFilesDownloadCancelResult = Readonly<{ cancelled: true }>

export type RemoteRemotesEndpointView = Readonly<{
  environmentId: string
  rootId: string
  path: string
  platform?: string
  displayName?: string
  target?: string
  state: 'unregistered' | 'registered' | 'withheld' | 'revoked'
  actions: readonly string[]
  transfers?: readonly Readonly<{ direction: 'import' | 'export'; environmentId: string; rootId: string }>[]
  capabilities?: Readonly<{
    read: boolean
    write: boolean
    exec: boolean
    receive: boolean
    send: boolean
  }>
  browseAuthorization?: string
  preview?: string
  search?: string
  download?: string
  reason?: string
}>

export type RemoteRemotesView = Readonly<{
  primaryRoot?: string
  mode?: 'read-only' | 'workspace-write' | 'danger-full-access'
  custodyMode?: 'personal' | 'team' | 'hardened'
  status?: Readonly<{ state: string; reason?: string; code?: string; diagnostic?: string }>
  endpoints: readonly RemoteRemotesEndpointView[]
}>

export type ParsedRemoteFilesResponse =
  | RemoteFilesListing
  | RemoteFilesReadContent
  | RemoteFilesSearchResult
  | RemoteFilesDownloadStartResult
  | RemoteFilesDownloadChunk
  | RemoteFilesDownloadCancelResult
  | RemoteFilesAuthorizationAnswer
  | RemoteRemotesView
  | Readonly<{ resource: string }>

function responseFailure(code: RemoteFilesErrorCode): Result<never> {
  return remoteFilesFailure(code)
}

function parseListing(raw: Record<string, unknown>, code: RemoteFilesErrorCode): Result<RemoteFilesListing> {
  if (!exactKeys(raw, ['entries', 'truncated'])) return responseFailure(code)
  if (!Array.isArray(raw.entries) || raw.entries.length > REMOTE_FILES_LIMITS.entries) return responseFailure(code)
  if (typeof raw.truncated !== 'boolean') return responseFailure(code)
  const names = new Set<string>()
  const entries: RemoteEntry[] = []
  for (const entry of raw.entries) {
    if (!isRecord(entry) || !exactKeys(entry, ['name', 'type'])) return responseFailure(code)
    const { name, type } = entry
    if (typeof name !== 'string' || !validRemoteName(name)) return responseFailure(code)
    if (names.has(name)) return responseFailure(code)
    if (type !== 'file' && type !== 'directory' && type !== 'symlink' && type !== 'other') return responseFailure(code)
    names.add(name)
    entries.push({ name, type })
  }
  const listing: RemoteFilesListing = { entries, truncated: raw.truncated }
  if (utf8Length(JSON.stringify(listing)) > REMOTE_FILES_LIMITS.responseBytes) return responseFailure(code)
  return ok(listing)
}

function parseReadContent(raw: Record<string, unknown>): Result<RemoteFilesReadContent> {
  if (!onlyKeys(raw, ['kind', 'size', 'complete', 'modifiedAt', 'bytes'])) return responseFailure('invalid-content')
  if (raw.kind !== 'file' || raw.complete !== true) return responseFailure('invalid-content')
  if (typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size < 0) return responseFailure('invalid-content')
  if (raw.size > REMOTE_FILES_LIMITS.previewBytes) return responseFailure('file-too-large')
  if (raw.modifiedAt !== undefined) {
    if (typeof raw.modifiedAt !== 'number' || !Number.isSafeInteger(raw.modifiedAt) || raw.modifiedAt < 0 || raw.modifiedAt > 0xffffffff) {
      return responseFailure('invalid-content')
    }
  }
  if (!(raw.bytes instanceof Uint8Array) || raw.bytes.byteLength !== raw.size) return responseFailure('invalid-content')
  if (raw.bytes.byteLength > REMOTE_FILES_LIMITS.previewBytes) return responseFailure('file-too-large')
  return ok({
    kind: 'file',
    size: raw.size,
    complete: true,
    ...(raw.modifiedAt === undefined ? {} : { modifiedAt: raw.modifiedAt }),
    bytes: raw.bytes,
  })
}

function parseSearchResult(raw: Record<string, unknown>): Result<RemoteFilesSearchResult> {
  if (!exactKeys(raw, ['matches', 'incomplete', 'truncated'])) return responseFailure('invalid-search')
  if (!Array.isArray(raw.matches) || raw.matches.length > REMOTE_FILES_LIMITS.search.matches) return responseFailure('invalid-search')
  if (typeof raw.incomplete !== 'boolean' || typeof raw.truncated !== 'boolean') return responseFailure('invalid-search')
  const matches: RemoteFilesSearchMatch[] = []
  for (const match of raw.matches) {
    if (!isRecord(match) || !exactKeys(match, ['path', 'type'])) return responseFailure('invalid-search')
    const { path, type } = match
    if (typeof path !== 'string' || path.length === 0 || !validRemoteRelativePath(path)) return responseFailure('invalid-search')
    if (type !== 'file' && type !== 'directory') return responseFailure('invalid-search')
    matches.push({ path, type })
  }
  const result: RemoteFilesSearchResult = { matches, incomplete: raw.incomplete, truncated: raw.truncated }
  if (utf8Length(JSON.stringify(result)) > REMOTE_FILES_LIMITS.search.responseBytes) return responseFailure('invalid-search')
  return ok(result)
}

function parseDownloadStart(raw: Record<string, unknown>): Result<RemoteFilesDownloadStartResult> {
  if (!exactKeys(raw, ['transferId', 'size'])) return responseFailure('invalid-download')
  if (!isUuid(raw.transferId)) return responseFailure('invalid-download')
  if (typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size < 0) return responseFailure('invalid-download')
  if (raw.size > REMOTE_FILES_LIMITS.downloadBytes) return responseFailure('file-too-large')
  return ok({ transferId: raw.transferId, size: raw.size })
}

function parseDownloadChunk(raw: Record<string, unknown>): Result<RemoteFilesDownloadChunk> {
  if (raw.done === false) {
    if (!exactKeys(raw, ['offset', 'done', 'bytes'])) return responseFailure('invalid-download')
    if (typeof raw.offset !== 'number' || !Number.isSafeInteger(raw.offset) || raw.offset < 0 || raw.offset > REMOTE_FILES_LIMITS.downloadBytes) {
      return responseFailure('invalid-download')
    }
    if (!(raw.bytes instanceof Uint8Array)) return responseFailure('invalid-download')
    if (raw.bytes.byteLength < 1 || raw.bytes.byteLength > REMOTE_FILES_LIMITS.download.blockBytes) {
      return responseFailure('invalid-download')
    }
    return ok({ offset: raw.offset, done: false, bytes: raw.bytes })
  }
  if (raw.done === true) {
    if (!exactKeys(raw, ['offset', 'done', 'bytes', 'sha256'])) return responseFailure('invalid-download')
    if (typeof raw.offset !== 'number' || !Number.isSafeInteger(raw.offset) || raw.offset < 0 || raw.offset > REMOTE_FILES_LIMITS.downloadBytes) {
      return responseFailure('invalid-download')
    }
    if (!(raw.bytes instanceof Uint8Array) || raw.bytes.byteLength !== 0) return responseFailure('invalid-download')
    if (typeof raw.sha256 !== 'string' || !HASH_PATTERN.test(raw.sha256)) return responseFailure('invalid-download')
    return ok({ offset: raw.offset, done: true, bytes: raw.bytes, sha256: raw.sha256 })
  }
  return responseFailure('invalid-download')
}

function parseRemotesEndpoint(entry: unknown): Result<RemoteRemotesEndpointView> {
  if (!isRecord(entry)) return responseFailure('invalid-listing')
  const allowed = [
    'environmentId', 'rootId', 'path', 'platform', 'displayName', 'target', 'state', 'actions',
    'transfers', 'capabilities', 'browseAuthorization', 'preview', 'search', 'download', 'reason',
  ]
  if (!onlyKeys(entry, allowed)) return responseFailure('invalid-listing')
  if (!validEnvironmentId(entry.environmentId) || !validRootId(entry.rootId)) return responseFailure('invalid-listing')
  if (typeof entry.path !== 'string' || entry.path.length === 0 || entry.path.includes('\0') || !wellFormed(entry.path)) {
    return responseFailure('invalid-listing')
  }
  if (entry.state !== 'unregistered' && entry.state !== 'registered' && entry.state !== 'withheld' && entry.state !== 'revoked') {
    return responseFailure('invalid-listing')
  }
  if (!Array.isArray(entry.actions)) return responseFailure('invalid-listing')
  const actions: string[] = []
  for (const action of entry.actions) {
    if (action !== 'read' && action !== 'write' && action !== 'exec') return responseFailure('invalid-listing')
    actions.push(action)
  }
  if (entry.platform !== undefined && typeof entry.platform !== 'string') return responseFailure('invalid-listing')
  if (entry.displayName !== undefined && typeof entry.displayName !== 'string') return responseFailure('invalid-listing')
  if (entry.target !== undefined && typeof entry.target !== 'string') return responseFailure('invalid-listing')
  if (entry.reason !== undefined && typeof entry.reason !== 'string') return responseFailure('invalid-listing')
  if (entry.browseAuthorization !== undefined && !validAuthorization(entry.browseAuthorization)) return responseFailure('invalid-listing')
  if (entry.preview !== undefined && entry.preview !== REMOTE_FILE_PREVIEW_TRANSPORT) return responseFailure('invalid-listing')
  if (entry.search !== undefined && entry.search !== REMOTE_FILES_SEARCH_TRANSPORT) return responseFailure('invalid-listing')
  if (entry.download !== undefined && entry.download !== REMOTE_FILE_DOWNLOAD_TRANSPORT) return responseFailure('invalid-listing')
  let transfers: RemoteRemotesEndpointView['transfers']
  if (entry.transfers !== undefined) {
    if (!Array.isArray(entry.transfers)) return responseFailure('invalid-listing')
    const parsed: Array<{ direction: 'import' | 'export'; environmentId: string; rootId: string }> = []
    for (const transfer of entry.transfers) {
      if (!isRecord(transfer) || !exactKeys(transfer, ['direction', 'environmentId', 'rootId'])
        || (transfer.direction !== 'import' && transfer.direction !== 'export')
        || typeof transfer.environmentId !== 'string' || typeof transfer.rootId !== 'string') {
        return responseFailure('invalid-listing')
      }
      parsed.push({ direction: transfer.direction, environmentId: transfer.environmentId, rootId: transfer.rootId })
    }
    transfers = parsed
  }
  let capabilities: RemoteRemotesEndpointView['capabilities']
  if (entry.capabilities !== undefined) {
    if (!isRecord(entry.capabilities) || !exactKeys(entry.capabilities, ['read', 'write', 'exec', 'receive', 'send'])) {
      return responseFailure('invalid-listing')
    }
    const capabilitiesRaw = entry.capabilities
    if (typeof capabilitiesRaw.read !== 'boolean' || typeof capabilitiesRaw.write !== 'boolean'
      || typeof capabilitiesRaw.exec !== 'boolean' || typeof capabilitiesRaw.receive !== 'boolean'
      || typeof capabilitiesRaw.send !== 'boolean') {
      return responseFailure('invalid-listing')
    }
    capabilities = {
      read: capabilitiesRaw.read,
      write: capabilitiesRaw.write,
      exec: capabilitiesRaw.exec,
      receive: capabilitiesRaw.receive,
      send: capabilitiesRaw.send,
    }
  }
  return ok({
    environmentId: entry.environmentId,
    rootId: entry.rootId,
    path: entry.path,
    state: entry.state,
    actions,
    ...(entry.platform === undefined ? {} : { platform: entry.platform }),
    ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
    ...(entry.target === undefined ? {} : { target: entry.target }),
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
    ...(entry.browseAuthorization === undefined ? {} : { browseAuthorization: entry.browseAuthorization }),
    ...(entry.preview === undefined ? {} : { preview: entry.preview }),
    ...(entry.search === undefined ? {} : { search: entry.search }),
    ...(entry.download === undefined ? {} : { download: entry.download }),
    ...(transfers === undefined ? {} : { transfers }),
    ...(capabilities === undefined ? {} : { capabilities }),
  })
}

function parseRemotesView(raw: Record<string, unknown>): Result<RemoteRemotesView> {
  const allowed = ['primaryRoot', 'mode', 'custodyMode', 'status', 'dependencies', 'endpoints']
  if (!onlyKeys(raw, allowed) || !Array.isArray(raw.endpoints)) return responseFailure('invalid-listing')
  if (raw.primaryRoot !== undefined && typeof raw.primaryRoot !== 'string') return responseFailure('invalid-listing')
  if (raw.mode !== undefined && raw.mode !== 'read-only' && raw.mode !== 'workspace-write' && raw.mode !== 'danger-full-access') {
    return responseFailure('invalid-listing')
  }
  if (raw.custodyMode !== undefined && raw.custodyMode !== 'personal' && raw.custodyMode !== 'team' && raw.custodyMode !== 'hardened') {
    return responseFailure('invalid-listing')
  }
  let status: RemoteRemotesView['status']
  if (raw.status !== undefined) {
    if (!isRecord(raw.status) || !onlyKeys(raw.status, ['state', 'reason', 'code', 'diagnostic'])
      || typeof raw.status.state !== 'string') {
      return responseFailure('invalid-listing')
    }
    if (raw.status.reason !== undefined && typeof raw.status.reason !== 'string') return responseFailure('invalid-listing')
    if (raw.status.code !== undefined && typeof raw.status.code !== 'string') return responseFailure('invalid-listing')
    if (raw.status.diagnostic !== undefined && typeof raw.status.diagnostic !== 'string') return responseFailure('invalid-listing')
    status = {
      state: raw.status.state,
      ...(raw.status.reason === undefined ? {} : { reason: raw.status.reason }),
      ...(raw.status.code === undefined ? {} : { code: raw.status.code }),
      ...(raw.status.diagnostic === undefined ? {} : { diagnostic: raw.status.diagnostic }),
    }
  }
  if (raw.dependencies !== undefined && !isRecord(raw.dependencies)) return responseFailure('invalid-listing')
  const endpoints: RemoteRemotesEndpointView[] = []
  for (const entry of raw.endpoints) {
    const parsed = parseRemotesEndpoint(entry)
    if (!parsed.ok) return parsed
    endpoints.push(parsed.value)
  }
  return ok({
    ...(raw.primaryRoot === undefined ? {} : { primaryRoot: raw.primaryRoot }),
    ...(raw.mode === undefined ? {} : { mode: raw.mode }),
    ...(raw.custodyMode === undefined ? {} : { custodyMode: raw.custodyMode }),
    ...(status === undefined ? {} : { status }),
    endpoints,
  })
}

/**
 * Strictly parse one panel response. Every failure is a fixed vocabulary code;
 * raw SSH text, unknown fields, oversized payloads and foreign binary shapes
 * never escape.
 */
function responseCodeFor(kind: RemoteFilesEndpointKind): RemoteFilesErrorCode {
  switch (kind) {
    case 'list':
    case 'remotesList':
      return 'invalid-listing'
    case 'read':
    case 'previewOpen':
      return 'invalid-content'
    case 'search':
      return 'invalid-search'
    case 'downloadStart':
    case 'downloadNext':
    case 'downloadCancel':
      return 'invalid-download'
    case 'waitForAuthorizationChange':
      return 'invalid-request'
  }
}

export function parseRemoteFilesResponse(endpoint: string, raw: unknown): Result<ParsedRemoteFilesResponse> {
  const info = resolveEndpoint(endpoint)
  if (info === undefined) return responseFailure('invalid-request')
  if (!isRecord(raw)) return responseFailure(responseCodeFor(info.kind))
  switch (info.kind) {
    case 'list': return parseListing(raw, 'invalid-listing')
    case 'read':
    case 'previewOpen':
      if (info.kind === 'previewOpen') {
        if (typeof raw.resource === 'string') {
          if (!isRecord(raw) || !exactKeys(raw, ['resource']) || !isPreviewResourceAddress(raw.resource)) return responseFailure('invalid-content')
          return ok({ resource: raw.resource })
        }
      }
      return parseReadContent(raw)
    case 'search': return parseSearchResult(raw)
    case 'downloadStart': return parseDownloadStart(raw)
    case 'downloadNext': return parseDownloadChunk(raw)
    case 'downloadCancel':
      if (!exactKeys(raw, ['cancelled']) || raw.cancelled !== true) return responseFailure('invalid-download')
      return ok({ cancelled: true })
    case 'waitForAuthorizationChange':
      if (!exactKeys(raw, ['unchanged']) || raw.unchanged !== true) return responseFailure('invalid-request')
      return ok({ unchanged: true })
    case 'remotesList': return parseRemotesView(raw)
  }
}
