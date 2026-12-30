/**
 * Remote Files/Search/Download/Preview engine.
 *
 * Strict request/response parsing lives in files-contract.ts. This module owns
 * the ordered FeatureGate admissions, injected authorization metadata checks,
 * bounded DFS search, pull-framed download verification, the bounded opaque
 * preview resource registry and the metadata-only authorization lease.
 */

import type { Budget, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  checkBudget,
  defaultScheduler,
  digestBytes,
  digestValue,
  isHashText,
  isRecord,
  sameOrigin,
  type FeatureGateContext,
  type FeatureScheduler,
  type FeatureScope,
} from './contracts.ts'
import {
  FILE_PREVIEW_RESOURCE_PREFIX,
  REMOTE_FILES_ENDPOINTS,
  REMOTE_FILES_LIMITS,
  REMOTE_FILE_DOWNLOAD_TRANSPORT,
  REMOTE_FILE_PREVIEW_TRANSPORT,
  REMOTE_FILES_SEARCH_TRANSPORT,
  classifyFilesError,
  createPreviewResourceId,
  isPreviewResourceAddress,
  parseRemoteFilesRequest,
  parseRemoteFilesResponse,
  remoteFilesBindingAccepts,
  remoteFilesBindingRejection,
  remoteFilesFailure,
  utf8Length,
  validRemoteRelativePath,
  type ParsedRemoteFilesRequest,
  type RemoteFilesBinding,
  type RemoteFilesDownloadCancelRequest,
  type RemoteFilesDownloadChunk,
  type RemoteFilesDownloadStartRequest,
  type RemoteFilesListRequest,
  type RemoteFilesDownloadStartResult,
  type RemoteFilesEndpoint,
  type RemoteFilesErrorCode,
  type RemoteFilesListing,
  type RemoteFilesPurpose,
  type RemoteFilesReadContent,
  type RemoteFilesSearchMatch,
  type RemoteFilesSearchRequest,
  type RemoteFilesSearchResult,
  type RemoteRemotesView,
} from './files-contract.ts'
import type { RemotePreviewDestination, ViewerCandidatesPort } from './files-local.ts'
import type { FeatureAdmissionBinding, FilesRuntime } from './files-runtime.ts'
import { ensureSessionMatches, sameScopeIdentity } from './files-runtime.ts'
import {
  deriveFilesCapabilitySurfaces,
  filesCapabilityAvailable,
  filesViewerDestinations,
} from './files-local.ts'

export type { RemotePreviewDestination, ViewerCandidatesPort } from './files-local.ts'

export type RemoteFilesAuthorizationInput = Readonly<{
  sessionId: string
  environmentId: string
  rootId: string
  authorization?: string
  purpose?: RemoteFilesPurpose
  origin?: OriginRef
}>

export type RemoteFilesAuthorizationGrant = Readonly<{
  sessionId?: string
  environmentId?: string
  rootId?: string
  path?: string
  rootPath?: string
  absolutePath?: string
  binding?: RemoteFilesBinding
  actions?: readonly string[]
  read?: boolean
  directoryListing?: string | null
  filePreview?: string | null
  fileSearch?: string | null
  fileDownload?: string | null
  transport?: string
  previewTransport?: string
  searchTransport?: string
  downloadTransport?: string
  preview?: string | null
  search?: string | null
  download?: string | null
  endpoint?: RemoteFilesBinding['endpoint']
  transports?: RemoteFilesBinding['transports']
  authorization?: string
  token?: string
  browseAuthorization?: string
  incarnation?: string
  rootIncarnation?: string
  bindingDigest?: string
  environmentDigest?: string
}>

export type RemoteFilesUnsubscribe = () => void | Promise<void>

export type RemoteFilesWatchResult =
  | RemoteFilesUnsubscribe
  | Readonly<{ dispose(): void | Promise<void> }>
  | Readonly<{ unsubscribe(): void | Promise<void> }>
  | Readonly<{ close(): void | Promise<void> }>

export interface RemoteFilesAuthorizationPort {
  authorize(input: RemoteFilesAuthorizationInput, budget: Budget): Promise<Result<RemoteFilesAuthorizationGrant> | RemoteFilesAuthorizationGrant>
  watch?(
    input: RemoteFilesAuthorizationInput,
    listener: () => void,
  ): Result<RemoteFilesWatchResult> | RemoteFilesWatchResult | Promise<Result<RemoteFilesWatchResult> | RemoteFilesWatchResult>
  subscribe?(
    listener: () => void,
  ): Result<RemoteFilesWatchResult> | RemoteFilesWatchResult | Promise<Result<RemoteFilesWatchResult> | RemoteFilesWatchResult>
  listRemotes?(
    input: Readonly<{ sessionId: string; origin?: OriginRef }>,
    budget: Budget,
  ): Promise<Result<unknown> | unknown>
}

export type RemoteIoBase = Readonly<{
  /** Host-local authorization response. Never accepted on the wire. */
  source?: object
  sessionId: string
  environmentId: string
  rootId: string
  authorization: string
  rootPath?: string
}>

export type RemoteIoListRequest = RemoteIoBase & Readonly<{ relativePath: string }>
export type RemoteIoReadRequest = RemoteIoBase & Readonly<{ relativePath: string; maxBytes?: number }>
export type RemoteIoDownloadStartRequest = RemoteIoBase & Readonly<{ relativePath: string }>
export type RemoteIoDownloadNextRequest = RemoteIoBase & Readonly<{ relativePath: string; transferId: string; offset: number }>
export type RemoteIoDownloadCancelRequest = RemoteIoBase & Readonly<{ relativePath: string; transferId: string }>

/** Injected remote transport. Raw answers pass the strict contract parsers. */
export interface RemoteFilesIoPort {
  list?(input: RemoteIoListRequest, budget: Budget): Promise<Result<unknown> | unknown>
  read?(input: RemoteIoReadRequest, budget: Budget): Promise<Result<unknown> | unknown>
  downloadStart?(input: RemoteIoDownloadStartRequest, budget: Budget): Promise<Result<unknown> | unknown>
  downloadNext?(input: RemoteIoDownloadNextRequest, budget: Budget): Promise<Result<unknown> | unknown>
  downloadCancel?(input: RemoteIoDownloadCancelRequest, budget: Budget): Promise<Result<unknown> | unknown>
  remotesList?(
    input: Readonly<{ sessionId: string; origin?: OriginRef }>,
    budget: Budget,
  ): Promise<Result<unknown> | unknown>
}

export type RemoteControlInput = Readonly<{
  sessionId?: string
  session?: string
  origin?: OriginRef
  budget?: Budget
  signal?: AbortSignal
  timeoutMs?: number
}>

export type RemoteRootInput = RemoteControlInput & Readonly<{
  environmentId: string
  rootId: string
  relativePath?: string | readonly string[]
  components?: readonly string[]
  path?: string
  authorization?: string
}>

export type RemoteListInput = RemoteRootInput

export type RemoteSearchInput = RemoteRootInput & Readonly<{
  query: string
  excludedPaths?: readonly string[]
  includeHidden?: boolean
  respectGitignore?: boolean
}>

export type RemoteDownloadInput = RemoteRootInput

export type RemoteDownloadResult = Readonly<{
  bytes: Uint8Array
  sha256: string
  size: number
}>

export type RemoteDownloadCancelInput = RemoteRootInput & Readonly<{ transferId: string }>

export type RemotePreviewOpenInput = RemoteRootInput & Readonly<{ rowKind?: 'file' | 'directory' }>

/**
 * A remote preview is read-only by construction: this feature exposes no edit,
 * write, watch, poll, diff, LSP, download or open-in-app operation on a
 * preview resource. Bytes never pass through ctx.resources.
 */
export type RemotePreviewOpenResult = Readonly<{
  resource: string
  address: string
  reused: boolean
  sessionId: string
  environmentId: string
  rootId: string
  relativePath: string
}>

export type ReadPreviewInput = RemoteControlInput & Readonly<{
  resource?: string
  sessionId?: string
}>

export type RemotePreviewContent = RemoteFilesReadContent & Readonly<{
  resource: string
}>

export type RemotePreviewDestinationCheck = Readonly<{
  resource: string
  destination: RemotePreviewDestination
  openable: boolean
  allowed: boolean
}>

export type RemoteRowMenuRef = Readonly<{
  sessionId: string
  environmentId: string
  rootId: string
  authorization: string
  relativePath: string
  rowKind?: 'file' | 'directory'
}>

export type RemoteRowMenuTarget = Readonly<{
  kind: 'mrfw-remote-file'
  value: Readonly<{
    sessionId: string
    environmentId: string
    rootId: string
    authorization: string
    relativePath: string
    rowKind: 'file' | 'directory'
  }>
}>

export type RemoteCopyPathInput = RemoteRowMenuRef | Readonly<{ kind: 'mrfw-remote-file'; value: RemoteRowMenuRef }>

export type RemoteAuthorizationLeaseInput = Readonly<{
  sessionId?: string
  session?: string
  origin?: OriginRef
  environmentId: string
  rootId: string
  authorization: string
  budget?: Budget
  signal?: AbortSignal
  timeoutMs?: number
}>

export type RemoteAuthorizationChangeResult = Readonly<{
  changed: boolean
  unchanged: boolean
  code?: RemoteFilesErrorCode
}>

export type RemoteFilesEngineDeps = Readonly<{
  runtime: FilesRuntime
  remote: RemoteFilesIoPort | undefined
  authorization: RemoteFilesAuthorizationPort | undefined
  viewerCandidates?: ViewerCandidatesPort | undefined
  newId: () => string
  scheduler?: FeatureScheduler
  nowMonoMs?: () => number
  limits?: typeof REMOTE_FILES_LIMITS
}>

type NormalizedGrant = Readonly<{
  source: object
  sessionId: string
  environmentId: string
  rootId: string
  path?: string
  binding: RemoteFilesBinding
  authorization: string
  incarnation: string
  bindingDigest?: string
  environmentDigest?: string
  metadataKey: string
}>

type PreviewRecord = {
  readonly origin: OriginRef
  readonly address: string
  readonly id: string
  readonly key: string
  readonly sessionId: string
  readonly environmentId: string
  readonly rootId: string
  readonly relativePath: string
  readonly authorization: string
  readonly incarnation: string
  readonly bindingDigest?: string
  readonly environmentDigest?: string
  readonly metadataKey: string
  readonly rootPath?: string
  readonly scopeIncarnation: string
  readonly controller: AbortController
  expired: boolean
  contentLoaded: boolean
}

/**
 * The remote-only private admission callback of one trusted operation. Every
 * call is a fresh substantive check against the real authorizer and carries
 * nothing but the gate-verified original OriginRef plus the bound session-
 * consistency fields — never a FeatureScope, an Admission or a parsed origin
 * copy. `admit` is the substantive pre-I/O check, `verify` a fresh metadata
 * recheck, and `deliver` additionally requires the grant bound to this same
 * operation at first admission.
 */
type RemoteAdmission = Readonly<{
  admit(context: Pick<FeatureGateContext, 'origin'>, budget: Budget, use?: 'metadata' | 'io'): Promise<Result<NormalizedGrant>>
  verify(context: Pick<FeatureGateContext, 'origin'>, budget: Budget): Promise<Result<NormalizedGrant>>
  deliver(context: Pick<FeatureGateContext, 'origin'>, grant: NormalizedGrant, budget: Budget): Promise<Result<NormalizedGrant>>
}>

type RemoteAdmissionBinding = Readonly<{
  purpose: RemoteFilesPurpose
  sessionId: string
  environmentId: string
  rootId: string
  authorization?: string
  callerOrigin?: OriginRef
}>

/**
 * Digest fields binding one remote gate request to its complete wire request
 * and deadline. The authorization token never enters the digest.
 */
function remoteAdmissionBind(
  operation: string,
  kind: string,
  request: Readonly<Record<string, unknown>>,
  deadlineMonoMs: number,
): FeatureAdmissionBinding {
  const { authorization: _authorization, ...withoutToken } = request
  return {
    argsHash: digestValue({ operation, kind, request: withoutToken }),
    limitsHash: digestValue({ deadlineMonoMs }),
  }
}

type RemoteOpSpec<T, Req extends ParsedRemoteFilesRequest> = Readonly<{
  operation: string
  kind: string
  purpose: RemoteFilesPurpose
  endpoint: RemoteFilesEndpoint
  timeoutMs: number
  onDiscard?: () => void
  buildWire?: (input: RemoteRootInput, sessionId: string, authorization: string, relativePath: string) => Result<ParsedRemoteFilesRequest>
  run: (
    context: Pick<FeatureGateContext, 'origin'>,
    grant: NormalizedGrant,
    request: Req,
    budget: Budget,
    io: RemoteFilesIoPort,
    admission: RemoteAdmission,
  ) => Promise<Result<T>>
}>

const KNOWN_ERROR_CODES = new Set<string>([
  'provider-unavailable', 'capability-unsupported', 'session-unavailable', 'permission-denied',
  'root-unregistered', 'root-identity-changed', 'binding-changed', 'environment-changed',
  'connection-failed', 'connection-lost', 'directory-not-found', 'not-directory', 'path-escapes-root',
  'timeout', 'cancelled', 'resource-budget', 'invalid-request', 'invalid-listing', 'preview-not-authorized',
  'preview-expired', 'file-not-found', 'not-regular-file', 'file-too-large', 'file-changed',
  'invalid-content', 'search-not-authorized', 'invalid-search', 'download-not-authorized',
  'invalid-transfer', 'invalid-download', 'download-offset-mismatch', 'download-length-mismatch',
  'download-sha256-mismatch', 'capability-missing',
])

function isKnownErrorCode(code: string): code is RemoteFilesErrorCode {
  return KNOWN_ERROR_CODES.has(code)
}

function fixedDenial(code: string, fallback: RemoteFilesErrorCode = 'connection-failed'): Result<never> {
  const chosen: RemoteFilesErrorCode = isKnownErrorCode(code) ? code : fallback
  return remoteFilesFailure(chosen)
}

function normalizePortResult<T>(value: unknown, fallback: RemoteFilesErrorCode = 'connection-failed'): Result<T> {
  if (isRecord(value) && typeof value.ok === 'boolean') {
    if (value.ok === true) {
      // The port result contract types `value.value` as T on success.
      return ok(value.value as T)
    }
    const error = value.error
    if (isRecord(error) && typeof error.code === 'string') return fixedDenial(error.code, fallback)
    return remoteFilesFailure(fallback)
  }
  // A bare port answer is the generic T shape.
  return ok(value as T)
}

async function callIo<T>(
  call: () => Promise<Result<unknown> | unknown>,
  fallback: RemoteFilesErrorCode = 'connection-failed',
): Promise<Result<T>> {
  try {
    return normalizePortResult<T>(await call(), fallback)
  } catch {
    return remoteFilesFailure(fallback)
  }
}

function validRemoteAbsolutePrefix(prefix: string): boolean {
  if (!prefix.startsWith('/') || prefix.includes('\0')) return false
  const stripped = prefix.replace(/\/+$/u, '')
  if (stripped === '') return true
  const segments = stripped.slice(1).split('/')
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function nullableStringField(record: Record<string, unknown>, key: string): string | null | undefined {
  const value = record[key]
  if (value === null) return null
  return typeof value === 'string' ? value : undefined
}

function extractBinding(raw: Record<string, unknown>): RemoteFilesBinding {
  const source = isRecord(raw.binding) ? raw.binding : raw
  const actions = Array.isArray(source.actions)
    ? source.actions.filter((action): action is string => typeof action === 'string')
    : undefined
  const endpointSource = isRecord(source.endpoint) ? source.endpoint : undefined
  const transportsSource = isRecord(source.transports) ? source.transports : undefined
  const binding: RemoteFilesBinding = {
    ...(actions === undefined ? {} : { actions }),
    ...(typeof source.read === 'boolean' ? { read: source.read } : {}),
    ...(source.directoryListing === null || typeof source.directoryListing === 'string'
      ? { directoryListing: source.directoryListing } : {}),
    ...(source.filePreview === null || typeof source.filePreview === 'string'
      ? { filePreview: source.filePreview } : {}),
    ...(source.fileSearch === null || typeof source.fileSearch === 'string'
      ? { fileSearch: source.fileSearch } : {}),
    ...(source.fileDownload === null || typeof source.fileDownload === 'string'
      ? { fileDownload: source.fileDownload } : {}),
    ...(stringField(source, 'transport') === undefined ? {} : { transport: stringField(source, 'transport') }),
    ...(stringField(source, 'previewTransport') === undefined ? {} : { previewTransport: stringField(source, 'previewTransport') }),
    ...(stringField(source, 'searchTransport') === undefined ? {} : { searchTransport: stringField(source, 'searchTransport') }),
    ...(stringField(source, 'downloadTransport') === undefined ? {} : { downloadTransport: stringField(source, 'downloadTransport') }),
    ...(source.preview === null || typeof source.preview === 'string' ? { preview: source.preview } : {}),
    ...(source.search === null || typeof source.search === 'string' ? { search: source.search } : {}),
    ...(source.download === null || typeof source.download === 'string' ? { download: source.download } : {}),
    ...(endpointSource === undefined ? {} : {
      endpoint: {
        ...(nullableStringField(endpointSource, 'preview') === undefined ? {} : { preview: nullableStringField(endpointSource, 'preview') }),
        ...(nullableStringField(endpointSource, 'search') === undefined ? {} : { search: nullableStringField(endpointSource, 'search') }),
        ...(nullableStringField(endpointSource, 'download') === undefined ? {} : { download: nullableStringField(endpointSource, 'download') }),
        ...(nullableStringField(endpointSource, 'previewTransport') === undefined ? {} : { previewTransport: nullableStringField(endpointSource, 'previewTransport') }),
        ...(nullableStringField(endpointSource, 'searchTransport') === undefined ? {} : { searchTransport: nullableStringField(endpointSource, 'searchTransport') }),
        ...(nullableStringField(endpointSource, 'downloadTransport') === undefined ? {} : { downloadTransport: nullableStringField(endpointSource, 'downloadTransport') }),
      },
    }),
    ...(transportsSource === undefined ? {} : {
      transports: {
        ...(nullableStringField(transportsSource, 'preview') === undefined ? {} : { preview: nullableStringField(transportsSource, 'preview') }),
        ...(nullableStringField(transportsSource, 'search') === undefined ? {} : { search: nullableStringField(transportsSource, 'search') }),
        ...(nullableStringField(transportsSource, 'download') === undefined ? {} : { download: nullableStringField(transportsSource, 'download') }),
      },
    }),
  }
  return binding
}

function metadataKeyOf(input: {
  sessionId: string
  environmentId: string
  rootId: string
  authorization: string
  incarnation: string
  bindingDigest?: string
  environmentDigest?: string
  path?: string
  binding: RemoteFilesBinding
}): string {
  return digestValue([
    input.sessionId,
    input.environmentId,
    input.rootId,
    input.authorization,
    input.incarnation,
    input.bindingDigest ?? null,
    input.environmentDigest ?? null,
    input.path ?? null,
    digestValue(input.binding),
  ])
}

function normalizeGrant(
  raw: unknown,
  input: RemoteFilesAuthorizationInput,
): Result<NormalizedGrant> {
  if (!isRecord(raw)) return remoteFilesFailure('invalid-content')
  const sessionId = stringField(raw, 'sessionId') ?? input.sessionId
  const environmentId = stringField(raw, 'environmentId') ?? input.environmentId
  const rootId = stringField(raw, 'rootId') ?? input.rootId
  if (sessionId !== input.sessionId) return remoteFilesFailure('session-unavailable')
  if (environmentId !== input.environmentId) return remoteFilesFailure('environment-changed')
  if (rootId !== input.rootId) return remoteFilesFailure('root-identity-changed')
  const binding = extractBinding(raw)
  const path = stringField(raw, 'path') ?? stringField(raw, 'rootPath') ?? stringField(raw, 'absolutePath')
  const rawToken = stringField(raw, 'authorization') ?? stringField(raw, 'token') ?? stringField(raw, 'browseAuthorization')
  const bindingDigest = stringField(raw, 'bindingDigest')
  const environmentDigest = stringField(raw, 'environmentDigest')
  const rawIncarnation = stringField(raw, 'incarnation') ?? stringField(raw, 'rootIncarnation')
  const incarnation = rawIncarnation !== undefined && rawIncarnation.length > 0
    ? rawIncarnation
    : digestValue({
      environmentId,
      rootId,
      path: path ?? null,
      bindingDigest: bindingDigest ?? null,
      environmentDigest: environmentDigest ?? null,
      binding,
    })
  let authorization: string
  if (rawToken !== undefined) {
    authorization = isHashText(rawToken) ? rawToken : digestValue({ authorization: rawToken })
  } else if (input.authorization !== undefined) {
    authorization = input.authorization
  } else {
    authorization = digestValue({ environmentId, rootId, incarnation, bindingDigest: bindingDigest ?? null, environmentDigest: environmentDigest ?? null })
  }
  if (input.authorization !== undefined) {
    const expected = isHashText(input.authorization) ? input.authorization : digestValue({ authorization: input.authorization })
    if (authorization !== expected) return remoteFilesFailure('binding-changed')
  }
  if (!isHashText(authorization)) return remoteFilesFailure('invalid-request')
  const metadataKey = metadataKeyOf({
    sessionId,
    environmentId,
    rootId,
    authorization,
    incarnation,
    ...(bindingDigest === undefined ? {} : { bindingDigest }),
    ...(environmentDigest === undefined ? {} : { environmentDigest }),
    ...(path === undefined ? {} : { path }),
    binding,
  })
  return ok({
    source: raw,
    sessionId,
    environmentId,
    rootId,
    ...(path === undefined ? {} : { path }),
    binding,
    authorization,
    incarnation,
    ...(bindingDigest === undefined ? {} : { bindingDigest }),
    ...(environmentDigest === undefined ? {} : { environmentDigest }),
    metadataKey,
  })
}

function previewRecordMatchesGrant(record: PreviewRecord, grant: NormalizedGrant): boolean {
  return record.environmentId === grant.environmentId
    && record.rootId === grant.rootId
    && record.authorization === grant.authorization
    && record.incarnation === grant.incarnation
    && (record.bindingDigest ?? undefined) === (grant.bindingDigest ?? undefined)
    && (record.environmentDigest ?? undefined) === (grant.environmentDigest ?? undefined)
    && record.metadataKey === grant.metadataKey
}

function relativeInputOf(input: RemoteRootInput): Result<string> {
  const components = input.components
  if (components !== undefined && !Array.isArray(components)) return remoteFilesFailure('invalid-request')
  const relative = components ?? input.relativePath
  let value: string
  if (Array.isArray(relative)) {
    const parts: string[] = []
    for (const part of relative) {
      if (typeof part !== 'string' || part.length === 0 || part === '.' || part === '..' || part.includes('/')) {
        return remoteFilesFailure('invalid-request')
      }
      parts.push(part)
    }
    value = parts.join('/')
  } else if (typeof relative === 'string') {
    value = relative
  } else {
    const path = input.path
    value = typeof path === 'string' ? path : ''
  }
  if (!validRemoteRelativePath(value)) return remoteFilesFailure('invalid-request')
  return ok(value)
}

const REMOTE_COMMON_KEYS = ['sessionId', 'session', 'origin', 'budget', 'signal', 'timeoutMs', 'environmentId', 'rootId', 'authorization']
const REMOTE_ROOT_KEYS = [...REMOTE_COMMON_KEYS, 'relativePath', 'components', 'path']

function checkInputKeys(input: unknown, allowed: readonly string[]): Result<never> | undefined {
  if (!isRecord(input)) return remoteFilesFailure('invalid-request')
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) return remoteFilesFailure('invalid-request')
  }
  return undefined
}

function sessionIdOf(input: RemoteControlInput, origin: OriginRef): string {
  return input.sessionId ?? input.session ?? origin.session
}

/**
 * Collects the caller-controlled fields of one operation exactly once: every
 * property is read a single time at entry, before the first suspension, so a
 * later caller-side rewrite cannot move the executed request away from the
 * admitted digest. Only references are captured, so the caller's signal and
 * budget stay live and the presented origin keeps its original reference.
 */
function remoteControlOf(input: RemoteControlInput, explicitBudget?: Budget): RemoteControlInput {
  const sessionId = input.sessionId
  const session = input.session
  const origin = input.origin
  // Keep the original input intact for key checks and non-enumerable fields.
  const budget = explicitBudget ?? input.budget
  const signal = input.signal
  const timeoutMs = input.timeoutMs
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(session === undefined ? {} : { session }),
    ...(origin === undefined ? {} : { origin }),
    ...(budget === undefined ? {} : { budget }),
    ...(signal === undefined ? {} : { signal }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }
}

function makeWireBase(input: RemoteRootInput, sessionId: string, authorization: string): {
  sessionId: string
  environmentId: string
  rootId: string
  authorization: string
} {
  return {
    sessionId,
    environmentId: input.environmentId,
    rootId: input.rootId,
    authorization,
  }
}

function remoteWireRequest(
  endpoint: RemoteFilesEndpoint,
  input: RemoteRootInput,
  sessionId: string,
  authorization: string,
  relativePath: string,
  extra: Record<string, unknown> = {},
): Result<ParsedRemoteFilesRequest> {
  const raw: Record<string, unknown> = {
    ...makeWireBase(input, sessionId, authorization),
    ...(endpoint === REMOTE_FILES_ENDPOINTS.waitForAuthorizationChange ? {} : { relativePath }),
    ...extra,
  }
  return parseRemoteFilesRequest(endpoint, raw)
}

function previewKey(record: {
  sessionId: string
  environmentId: string
  rootId: string
  incarnation: string
  authorization: string
  bindingDigest?: string
  environmentDigest?: string
  relativePath: string
}): string {
  return JSON.stringify([
    'mrfw-preview',
    record.sessionId,
    record.environmentId,
    record.rootId,
    record.incarnation,
    record.authorization,
    record.bindingDigest ?? null,
    record.environmentDigest ?? null,
    record.relativePath,
  ])
}

const SEARCH_DESCENDANT_CODES = new Set<string>([
  'permission-denied', 'directory-not-found', 'not-directory', 'path-escapes-root',
  'invalid-listing', 'file-not-found', 'not-regular-file', 'file-too-large',
  'file-changed', 'invalid-content',
])

const SEARCH_MISSING_OK_CODES = new Set<string>(['file-not-found', 'directory-not-found', 'not-directory'])

const VCS_NAMES = new Set(['.git', '.svn', '.hg', '.bzr', '.jj', '.sl'])

interface IgnoreRule {
  readonly base: string
  readonly tier: number
  readonly depth: number
  readonly pattern: string
  readonly negate: boolean
  readonly directory: boolean
  readonly anchored: boolean
  readonly regex: RegExp
}

interface IgnoreSource {
  readonly tier: number
  readonly depth: number
  readonly base: string
  readonly rules: readonly IgnoreRule[]
}

function escapeRegexChar(char: string): string {
  return /[\\^$.*+?()[\]{}|]/u.test(char) ? `\\${char}` : char
}

function globToRegex(pattern: string): RegExp {
  let out = '^'
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index += 1
        if (pattern[index + 1] === '/') {
          index += 1
          out += '(?:.*/)?'
        } else {
          out += '.*'
        }
      } else {
        out += '[^/]*'
      }
    } else if (char === '?') {
      out += '[^/]'
    } else if (char === '[') {
      const close = pattern.indexOf(']', index + 1)
      if (close === -1) {
        out += '\\['
      } else {
        let group = pattern.slice(index + 1, close)
        if (group.startsWith('!')) group = `^${group.slice(1)}`
        out += `[${group.replace(/\\/g, '\\\\')}]`
        index = close
      }
    } else {
      out += escapeRegexChar(char)
    }
  }
  out += '$'
  return new RegExp(out, 'u')
}

function compileIgnoreRules(
  text: string,
  base: string,
  tier: number,
  depth: number,
  limits: typeof REMOTE_FILES_LIMITS.search,
  onIncomplete: () => void,
): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const rawLine of text.split(/\r?\n/u)) {
    if (rawLine === '' || rawLine.startsWith('#')) continue
    if (utf8Length(rawLine) > limits.ignorePatternBytes
      || (rawLine.match(/\*+|\?|\[/gu)?.length ?? 0) > limits.ignorePatternWildcards) {
      onIncomplete()
      continue
    }
    let line = rawLine
    let negate = false
    if (line.startsWith('!')) {
      negate = true
      line = line.slice(1)
    }
    if (line.length === 0) continue
    let directory = false
    if (line.endsWith('/')) {
      directory = true
      line = line.slice(0, -1)
    }
    if (line.length === 0) continue
    const anchored = line.startsWith('/') || line.includes('/')
    if (line.startsWith('/')) line = line.slice(1)
    if (line.length === 0) continue
    let regex: RegExp
    try {
      regex = globToRegex(line)
    } catch {
      onIncomplete()
      continue
    }
    rules.push({ base, tier, depth, pattern: line, negate, directory, anchored, regex })
  }
  return rules
}

/**
 * Feature engine for remote browsing, search, download and preview.
 */
export class RemoteFilesEngine {
  private readonly runtime: FilesRuntime
  private readonly remote: RemoteFilesIoPort | undefined
  private readonly authorization: RemoteFilesAuthorizationPort | undefined
  private readonly viewerCandidates: ViewerCandidatesPort | undefined
  private readonly newId: () => string
  private readonly scheduler: FeatureScheduler
  private readonly nowMonoMs: () => number
  private readonly limits: typeof REMOTE_FILES_LIMITS
  private readonly active = { list: 0, search: 0, download: 0, previewRead: 0 }
  private waits = 0
  private disposed = false
  private readonly previews = new Map<string, PreviewRecord>()
  private readonly previewByKey = new Map<string, string>()
  private readonly contentViews = new Set<string>()
  private readonly expiredAddresses = new Set<string>()

  constructor(deps: RemoteFilesEngineDeps) {
    this.runtime = deps.runtime
    this.remote = deps.remote
    this.authorization = deps.authorization
    this.viewerCandidates = deps.viewerCandidates
    this.newId = deps.newId
    this.scheduler = deps.scheduler ?? defaultScheduler
    this.nowMonoMs = deps.nowMonoMs ?? runtimeNowMono(deps.runtime)
    this.limits = deps.limits ?? REMOTE_FILES_LIMITS
  }

  private async authorize(
    input: RemoteFilesAuthorizationInput,
    budget: Budget,
    use: 'metadata' | 'io' = 'metadata',
  ): Promise<Result<NormalizedGrant>> {
    const port = this.authorization
    if (port === undefined || typeof port.authorize !== 'function') {
      return remoteFilesFailure('provider-unavailable')
    }
    // A metadata check (including the delivery check) never opens an I/O
    // window. Only the preflight body owns a budget that outlives authorize.
    const metadata = use === 'metadata' ? requestWindow(budget) : undefined
    const limit = metadata?.budget ?? budget
    try {
      const raw = await callIo<RemoteFilesAuthorizationGrant>(
        () => port.authorize(input, limit),
        'provider-unavailable',
      )
      const stopped = cancellation(limit, this.runtime)
      if (stopped) return stopped
      if (!raw.ok) return raw as Result<never>
      return normalizeGrant(raw.value, input)
    } finally {
      metadata?.end()
    }
  }

  /**
   * Private remote admission callback bound to one trusted operation. Every
   * call is a fresh substantive check against the real authorizer through the
   * original OriginRef the gate re-verified — not a FeatureScope, an
   * Admission, or a parsed copy. `admit` is the substantive pre-I/O check and
   * forwards the gate-verified origin only when the caller itself proved that
   * original reference; `verify` is a fresh metadata recheck; `deliver` is
   * the delivery recheck that additionally requires the grant bound to this
   * same operation at first admission. A lost or replaced session, binding or
   * grant refuses instead of borrowing the earlier grant.
   */
  private remoteAdmission(bound: RemoteAdmissionBinding): RemoteAdmission {
    const purpose = bound.purpose
    const fields = (authorization: string | undefined): RemoteFilesAuthorizationInput => ({
      sessionId: bound.sessionId,
      environmentId: bound.environmentId,
      rootId: bound.rootId,
      ...(authorization === undefined ? {} : { authorization }),
      purpose,
    })
    return {
      admit: async (context, budget, use = 'metadata') => {
        if (bound.callerOrigin !== undefined && !sameOrigin(bound.callerOrigin, context.origin)) {
          return remoteFilesFailure('session-unavailable')
        }
        return await this.authorize({
          ...fields(bound.authorization),
          ...(bound.callerOrigin === undefined ? {} : { origin: context.origin }),
        }, budget, use)
      },
      verify: async (context, budget) => {
        return await this.authorize({ ...fields(bound.authorization), origin: context.origin }, budget)
      },
      deliver: async (context, grant, budget) => {
        const fresh = await this.authorize({
          ...fields(grant.authorization),
          sessionId: grant.sessionId,
          environmentId: grant.environmentId,
          rootId: grant.rootId,
          origin: context.origin,
        }, budget)
        if (!fresh.ok) return fresh as Result<never>
        if (fresh.value.metadataKey !== grant.metadataKey) {
          return remoteFilesFailure('binding-changed')
        }
        if (!remoteFilesBindingAccepts(fresh.value.binding, purpose)) {
          return remoteFilesFailure(remoteFilesBindingRejection(fresh.value.binding, purpose))
        }
        return fresh
      },
    }
  }

  private expirePreview(record: PreviewRecord): void {
    if (record.expired) return
    record.expired = true
    record.controller.abort()
    this.previews.delete(record.address)
    if (this.previewByKey.get(record.key) === record.address) this.previewByKey.delete(record.key)
    this.contentViews.delete(record.address)
    if (this.expiredAddresses.size < 256) this.expiredAddresses.add(record.address)
  }

  private reconcilePreviewsForScope(scope: FeatureScope): void {
    for (const record of [...this.previews.values()]) {
      if (!sameOrigin(record.origin, scope.origin) || record.sessionId !== scope.session || record.scopeIncarnation !== scope.incarnation) {
        this.expirePreview(record)
      }
    }
  }

  private reconcilePreviewsForGrant(grant: NormalizedGrant): void {
    for (const record of [...this.previews.values()]) {
      if (record.environmentId === grant.environmentId && record.rootId === grant.rootId) {
        if (!previewRecordMatchesGrant(record, grant)) this.expirePreview(record)
      }
    }
  }

  // A one-use entry belongs to the private authorizer wrapper. No field
  // of the wire request or ambient gate context can select this path.
  private takeRead(input: RemoteRootInput): (() => boolean) | undefined {
    const table = this.authorization && Object.getOwnPropertyDescriptor(this.authorization, 'supervisedRemoteReads')?.value
    if (!(table instanceof WeakMap)) return undefined
    const current = table.get(input)
    table.delete(input)
    return current
  }

  private async runRemoteOp<T, Req extends ParsedRemoteFilesRequest>(
    input: RemoteRootInput,
    explicitBudget: Budget | undefined,
    spec: RemoteOpSpec<T, Req>,
    current?: () => boolean,
  ): Promise<Result<T>> {
    const runtime = this.runtime
    if (this.disposed || runtime.disposed()) return remoteFilesFailure('provider-unavailable')
    // The legal parameters of one operation are collected exactly once, at
    // entry and before the first suspension: a caller-side rewrite after
    // handoff cannot move the admitted digest away from the executed
    // request. Only references are captured, so the caller's signal and
    // budget stay live and the presented origin keeps its original
    // reference.
    const control = remoteControlOf(input, explicitBudget)
    const environmentId = input.environmentId
    const rootId = input.rootId
    const authorization = input.authorization
    const relativeRes = relativeInputOf(input)
    const origin = await runtime.originFor(control)
    if (!origin.ok) return origin
    const sessionId = sessionIdOf(control, origin.value)
    if (!relativeRes.ok) return relativeRes as Result<never>
    const endpoint = spec.endpoint
    const wireBaseAuth = authorization ?? '0'.repeat(64)
    if (!isHashText(wireBaseAuth)) return remoteFilesFailure('invalid-request')
    const wireInput: RemoteRootInput = { environmentId, rootId }
    const buildWire = spec.buildWire ?? ((rawInput: RemoteRootInput, sid: string, auth: string, relative: string) =>
      remoteWireRequest(endpoint, rawInput, sid, auth, relative))
    const preliminary = buildWire(wireInput, sessionId, wireBaseAuth, relativeRes.value)
    if (!preliminary.ok) return preliminary as Result<never>
    const budget = runtime.budgetFor(control, spec.timeoutMs)
    const cancelledEarly = cancellation(budget, runtime)
    if (cancelledEarly !== undefined) return cancelledEarly
    const targets = undefined
    const request = runtime.admission(origin.value, spec.operation, control, spec.kind, targets,
      remoteAdmissionBind(spec.operation, spec.kind, preliminary.value as unknown as Record<string, unknown>, budget.deadlineMonoMs))
    const admission = this.remoteAdmission({
      purpose: spec.purpose,
      sessionId,
      environmentId,
      rootId,
      ...(authorization === undefined ? {} : { authorization }),
      ...(control.origin === undefined ? {} : { callerOrigin: control.origin }),
    })
    const { budget: ioBudget, end } = requestWindow(budget)
    const execute = async (context: Pick<FeatureGateContext, 'origin'>): Promise<Result<{ value: T; grant: NormalizedGrant }>> => {
      const grantRes = await admission.admit(context, ioBudget, 'io')
      if (!grantRes.ok) return grantRes as Result<never>
      if (current && !current()) return remoteFilesFailure('session-unavailable')
      const grant = grantRes.value
      this.reconcilePreviewsForGrant(grant)
      if (!remoteFilesBindingAccepts(grant.binding, spec.purpose)) {
        return remoteFilesFailure(remoteFilesBindingRejection(grant.binding, spec.purpose))
      }
      const wire = buildWire(wireInput, sessionId, grant.authorization, relativeRes.value)
      if (!wire.ok) return wire as Result<never>
      if (spec.endpoint === REMOTE_FILES_ENDPOINTS.list || spec.endpoint === REMOTE_FILES_ENDPOINTS.read || spec.endpoint === REMOTE_FILES_ENDPOINTS.search) {
        const relative = (wire.value as { relativePath?: string }).relativePath
        if (relative !== undefined && grant.path !== undefined
          && utf8Length(`${grant.path}/${relative}`) > this.limits.absolutePathBytes) {
          return remoteFilesFailure('invalid-request')
        }
      }
      const io = this.remote
      if (io === undefined) return remoteFilesFailure('provider-unavailable')
      const value = await spec.run(context, grant, wire.value as Req, ioBudget, io, admission)
      if (!value.ok) return value
      return ok({ value: value.value, grant })
    }
    if (current) {
      const context = { origin: origin.value }
      const live = () => current() && !this.disposed && !runtime.disposed() &&
        control.origin === context.origin && sessionId === context.origin.session &&
        (control.session === undefined || control.session === sessionId)
      try {
        if ((spec.purpose !== 'list' && spec.purpose !== 'search') || !live()) {
          return remoteFilesFailure('session-unavailable')
        }
        const result = await execute(context)
        if (!result.ok) return result
        if (!live()) return remoteFilesFailure('session-unavailable')
        const fresh = await admission.deliver(context, result.value.grant, budget)
        if (!fresh.ok) return fresh
        return live() ? ok(result.value.value) : remoteFilesFailure('session-unavailable')
      } finally {
        end()
      }
    }
    const pre = await runtime.gate.run(request, budget, async context => {
      runtime.updateScope(context.scope)
      const sessionCheck = ensureSessionMatches(context.scope, { sessionId })
      if (!sessionCheck.ok) return sessionCheck
      this.reconcilePreviewsForScope(context.scope)
      const result = await execute(context)
      return result.ok ? ok({ ...result.value, scope: context.scope }) : result
    }).finally(end)
    if (!pre.ok) return pre as Result<never>
    const post = await runtime.gate.run(request, budget, async context => {
      runtime.updateScope(context.scope)
      const afterCancel = cancellation(budget, runtime)
      if (afterCancel !== undefined) {
        spec.onDiscard?.()
        return afterCancel
      }
      const stale = scopeStale(pre.value.scope, context.scope)
      if (stale !== undefined) {
        spec.onDiscard?.()
        return remoteFilesFailure(stale)
      }
      const fresh = await admission.deliver(context, pre.value.grant, budget)
      if (!fresh.ok) {
        spec.onDiscard?.()
        return fresh as Result<never>
      }
      return ok(pre.value.value)
    })
    return post
  }

  async list(input: RemoteListInput, explicitBudget?: Budget): Promise<Result<RemoteFilesListing>> {
    const keyCheck = checkInputKeys(input, REMOTE_ROOT_KEYS)
    if (keyCheck !== undefined) return keyCheck
    if (this.active.list >= this.limits.concurrent) return remoteFilesFailure('resource-budget')
    this.active.list += 1
    try {
      return await this.runRemoteOp<RemoteFilesListing, ParsedRemoteFilesRequest>(input, explicitBudget, {
        operation: 'files.remote.list',
        kind: 'list',
        purpose: 'list',
        endpoint: REMOTE_FILES_ENDPOINTS.list,
        timeoutMs: this.limits.deadlineMs,
        run: async (_context, grant, request, budget, io) => {
          if (typeof io.list !== 'function') return remoteFilesFailure('provider-unavailable')
          const req = request as RemoteFilesListRequest
          const raw = await callIo<unknown>(() => io.list!({
            source: grant.source,
            sessionId: req.sessionId,
            environmentId: req.environmentId,
            rootId: req.rootId,
            relativePath: req.relativePath,
            authorization: req.authorization,
            ...(grant.path === undefined ? {} : { rootPath: grant.path }),
          }, budget))
          if (!raw.ok) return raw as Result<never>
          const parsed = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.list, raw.value)
          if (!parsed.ok) return parsed as Result<never>
          const listing = parsed.value as RemoteFilesListing
          if (listing.entries.length > this.limits.entries) return remoteFilesFailure('invalid-listing')
          if (utf8Length(JSON.stringify(listing)) > this.limits.responseBytes) return remoteFilesFailure('invalid-listing')
          return ok(listing)
        },
      }, this.takeRead(input))
    } finally {
      this.active.list -= 1
    }
  }

  async search(input: RemoteSearchInput, explicitBudget?: Budget): Promise<Result<RemoteFilesSearchResult>> {
    const keyCheck = checkInputKeys(input, [...REMOTE_ROOT_KEYS, 'query', 'excludedPaths', 'includeHidden', 'respectGitignore'])
    if (keyCheck !== undefined) return keyCheck
    // Every legal parameter is sampled exactly once into this snapshot, at
    // entry and before the first suspension: validation, the admitted digest
    // and the executed request all observe the same values.
    // Object rest drops non-enumerable controls, including cancellation.
    const control = remoteControlOf(input, explicitBudget)
    const { query, excludedPaths: exclusions, includeHidden: hidden, respectGitignore: respect,
      environmentId, rootId, authorization, components } = input
    if (typeof query !== 'string' || query.length === 0) return remoteFilesFailure('invalid-request')
    if (this.active.search >= this.limits.search.concurrent) return remoteFilesFailure('resource-budget')
    const rawExcluded = exclusions ?? []
    const includeHidden = hidden ?? false
    const respectGitignore = respect ?? true
    if (!Array.isArray(rawExcluded)) return remoteFilesFailure('invalid-request')
    // The exclusion list is copied before it is validated so the executed
    // request carries exactly the snapshot that passed validation.
    const excludedPaths = [...rawExcluded]
    if (excludedPaths.some(path => typeof path !== 'string' || !validRemoteRelativePath(path))) {
      return remoteFilesFailure('invalid-request')
    }
    const queryText = query
    const searchInput: RemoteRootInput = {
      ...control,
      environmentId,
      rootId,
      ...(authorization === undefined ? {} : { authorization }),
      ...(components === undefined ? {} : { components }),
      relativePath: '',
    }
    this.active.search += 1
    try {
      const current = this.takeRead(input)
      return await this.runRemoteOp<RemoteFilesSearchResult, RemoteFilesSearchRequest>(searchInput, undefined, {
        operation: 'files.remote.search',
        kind: 'search',
        purpose: 'search',
        endpoint: REMOTE_FILES_ENDPOINTS.search,
        timeoutMs: this.limits.search.deadlineMs,
        buildWire: (rawInput, sid, auth) => parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.search, {
          sessionId: sid,
          environmentId: rawInput.environmentId,
          rootId: rawInput.rootId,
          authorization: auth,
          query: queryText,
          excludedPaths: [...excludedPaths],
          includeHidden,
          respectGitignore,
        }),
        run: async (_context, grant, request, budget, io) => {
          return await this.searchDfs(grant, request, budget, io, {
            query: queryText,
            excludedPaths,
            includeHidden,
            respectGitignore,
          }, current)
        },
      }, current)
    } finally {
      this.active.search -= 1
    }
  }

  private async searchDfs(
    grant: NormalizedGrant,
    request: RemoteFilesSearchRequest,
    budget: Budget,
    io: RemoteFilesIoPort,
    options: Readonly<{ query: string; excludedPaths: readonly string[]; includeHidden: boolean; respectGitignore: boolean }>,
    current?: () => boolean,
  ): Promise<Result<RemoteFilesSearchResult>> {
    if (typeof io.list !== 'function' || typeof io.read !== 'function') {
      return remoteFilesFailure('provider-unavailable')
    }
    const limits = this.limits.search
    const queryLower = options.query.toLowerCase()
    const byPath = options.query.includes('/')
    const exclusions = new Set(options.excludedPaths)
    const matches = new Map<string, RemoteFilesSearchMatch>()
    let incomplete = false
    let truncated = false
    let exhausted = false
    let checked = 0
    let directories = 0
    let ignoreAttempts = 0
    let ignoreBytesUsed = 0
    let ignoreWork = 0
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const baseIo = {
      source: grant.source,
      sessionId: request.sessionId,
      environmentId: request.environmentId,
      rootId: request.rootId,
      authorization: request.authorization,
      ...(grant.path === undefined ? {} : { rootPath: grant.path }),
    }
    const listRemote = async (relative: string): Promise<Result<RemoteFilesListing>> => {
      if (current && !current()) return remoteFilesFailure('session-unavailable')
      const raw = await callIo<unknown>(() => io.list!({ ...baseIo, relativePath: relative }, budget))
      if (!raw.ok) return raw as Result<never>
      const parsed = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.list, raw.value)
      if (!parsed.ok) return parsed as Result<never>
      return parsed as Result<RemoteFilesListing>
    }
    const readIgnore = async (relative: string, maxBytes: number): Promise<Result<Uint8Array>> => {
      if (!validRemoteRelativePath(relative) || relative === '') return remoteFilesFailure('invalid-content')
      if (current && !current()) return remoteFilesFailure('session-unavailable')
      const raw = await callIo<unknown>(() => io.read!({ ...baseIo, relativePath: relative, maxBytes }, budget))
      if (!raw.ok) return raw as Result<never>
      const parsed = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.read, raw.value)
      if (!parsed.ok) return parsed as Result<never>
      const content = parsed.value as RemoteFilesReadContent
      if (content.bytes.byteLength > maxBytes) return remoteFilesFailure('invalid-content')
      return ok(content.bytes)
    }
    const readRules = async (relative: string, tier: number, base: string, depth: number, missingOk: boolean): Promise<Result<IgnoreSource | undefined>> => {
      if (ignoreAttempts >= limits.ignoreFiles || exhausted) {
        incomplete = true
        return ok(undefined)
      }
      const maxBytes = Math.min(limits.ignoreFileBytes, limits.ignoreBytes - ignoreBytesUsed)
      if (maxBytes <= 0) {
        incomplete = true
        return ok(undefined)
      }
      ignoreAttempts += 1
      const bytes = await readIgnore(relative, maxBytes)
      if (!bytes.ok) {
        if (missingOk && SEARCH_MISSING_OK_CODES.has(bytes.error.code)) return ok(undefined)
        if (!SEARCH_DESCENDANT_CODES.has(bytes.error.code)) return bytes
        incomplete = true
        return ok(undefined)
      }
      ignoreBytesUsed += bytes.value.byteLength
      let text: string
      try {
        text = decoder.decode(bytes.value)
      } catch {
        incomplete = true
        return ok(undefined)
      }
      const rules = compileIgnoreRules(text, base, tier, depth, limits, () => { incomplete = true })
      return ok({ tier, depth, base, rules })
    }
    const depthOf = (rel: string): number => rel === '' ? 0 : rel.split('/').length
    const ignoreDecision = (path: string, directory: boolean, sources: readonly IgnoreSource[]): 'ignored' | 'unignored' | undefined => {
      let verdict: 'ignored' | 'unignored' | undefined
      for (const source of sources) {
        for (const rule of source.rules) {
          if (!rule.negate && rule.tier !== source.tier) continue
          if (rule.base !== '' && !path.startsWith(`${rule.base}/`)) continue
          const relativePath = rule.base === '' ? path : path.slice(rule.base.length + 1)
          if (relativePath === '') continue
          ignoreWork += 1 + relativePath.length
          if (ignoreWork > limits.ignoreWork) {
            incomplete = true
            exhausted = true
            return undefined
          }
          const target = rule.anchored ? relativePath : relativePath.slice(relativePath.lastIndexOf('/') + 1)
          if (!rule.regex.test(target)) continue
          if (rule.directory && !directory) continue
          verdict = rule.negate ? 'unignored' : 'ignored'
        }
      }
      return verdict
    }
    const admit = (path: string, type: 'file' | 'directory'): void => {
      const candidate = byPath ? path : path.slice(path.lastIndexOf('/') + 1)
      if (candidate.toLowerCase().includes(queryLower)) matches.set(path, { path, type })
    }
    const excluded = (name: string, path: string): boolean => exclusions.has(name) || exclusions.has(path)

    interface Frame {
      readonly rel: string
      readonly inRepo: boolean
      readonly sources: readonly IgnoreSource[]
    }
    const pending: Frame[] = [{ rel: '', inRepo: false, sources: [] }]
    while (pending.length !== 0 && !exhausted) {
      const frame = pending.pop()!
      const cancel = checkBudget(budget, this.nowMonoMs)
      if (!cancel.ok) return cancel as Result<never>
      directories += 1
      if (directories > limits.directories) {
        incomplete = true
        break
      }
      const listed = await listRemote(frame.rel)
      if (!listed.ok) {
        if (frame.rel === '' || !SEARCH_DESCENDANT_CODES.has(listed.error.code)) return listed as Result<never>
        incomplete = true
        continue
      }
      const listing = listed.value
      if (listing.truncated) incomplete = true
      const entries = [...listing.entries].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
      const gitMarker = entries.find(entry => entry.name === '.git' && (entry.type === 'file' || entry.type === 'directory'))
      const inRepo = frame.inRepo || gitMarker !== undefined
      const inherited = gitMarker === undefined
        ? frame.sources
        : frame.sources.filter(source => source.tier < 2)
      const ownSources: IgnoreSource[] = []
      if (options.respectGitignore && !exhausted) {
        const ignoreNames: Array<readonly [string, number]> = [['.rgignore', 0], ['.ignore', 1], ['.gitignore', 2]]
        for (const [name, tier] of ignoreNames) {
          if (exhausted) break
          if (tier === 2 && !inRepo) continue
          if (!entries.some(entry => entry.name === name && entry.type === 'file')) continue
          const rules = await readRules(frame.rel === '' ? name : `${frame.rel}/${name}`, tier, frame.rel, depthOf(frame.rel), false)
          if (!rules.ok) return rules
          if (rules.value !== undefined) ownSources.push(rules.value)
        }
        if (!exhausted && gitMarker?.type === 'directory') {
          const rules = await readRules(`${frame.rel === '' ? '' : `${frame.rel}/`}.git/info/exclude`, 3, frame.rel, depthOf(frame.rel), true)
          if (!rules.ok) return rules
          if (rules.value !== undefined) ownSources.push(rules.value)
        }
      }
      const sources = [...inherited, ...ownSources].sort((left, right) => right.tier - left.tier || right.depth - left.depth)
      const descend: Frame[] = []
      for (const entry of entries) {
        checked += 1
        if (checked > limits.entries) {
          incomplete = true
          exhausted = true
          break
        }
        const path = frame.rel === '' ? entry.name : `${frame.rel}/${entry.name}`
        if (!validRemoteRelativePath(path)) {
          incomplete = true
          continue
        }
        if (VCS_NAMES.has(entry.name)) continue
        if (excluded(entry.name, path)) continue
        if (entry.type !== 'file' && entry.type !== 'directory') continue
        const directory = entry.type === 'directory'
        const decision = options.respectGitignore ? ignoreDecision(path, directory, sources) : undefined
        if (exhausted) break
        if (decision === 'ignored') continue
        if (!options.includeHidden && entry.name.startsWith('.') && decision !== 'unignored') continue
        if (directory) {
          if (depthOf(path) > limits.depth) {
            incomplete = true
            continue
          }
          descend.push({ rel: path, inRepo, sources })
        } else {
          admit(path, 'file')
          let end = path.lastIndexOf('/')
          while (end !== -1) {
            admit(path.slice(0, end), 'directory')
            end = path.lastIndexOf('/', end - 1)
          }
        }
      }
      for (let index = descend.length - 1; index >= 0; index -= 1) pending.push(descend[index]!)
    }
    const sorted = [...matches.values()].sort(
      (left, right) => left.path.split('/').length - right.path.split('/').length
        || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
    )
    if (sorted.length > limits.matches) {
      sorted.length = limits.matches
      truncated = true
    }
    const result: { matches: RemoteFilesSearchMatch[]; incomplete: boolean; truncated: boolean } = {
      matches: sorted,
      incomplete,
      truncated,
    }
    while (result.matches.length !== 0
      && utf8Length(JSON.stringify(result)) > limits.responseBytes) {
      result.matches.pop()
      result.truncated = true
    }
    return ok(result)
  }

  private async cancelTransfer(io: RemoteFilesIoPort, request: RemoteFilesDownloadCancelRequest, grant: NormalizedGrant, budget: Budget): Promise<void> {
    if (typeof io.downloadCancel !== 'function') return
    try {
      await io.downloadCancel({
        source: grant.source,
        sessionId: request.sessionId,
        environmentId: request.environmentId,
        rootId: request.rootId,
        relativePath: request.relativePath,
        authorization: request.authorization,
        transferId: request.transferId,
        ...(grant.path === undefined ? {} : { rootPath: grant.path }),
      }, budget)
    } catch {
      // Best-effort cleanup; the transfer id is single-use and never retried.
    }
  }

  async download(input: RemoteDownloadInput, explicitBudget?: Budget): Promise<Result<RemoteDownloadResult>> {
    const keyCheck = checkInputKeys(input, REMOTE_ROOT_KEYS)
    if (keyCheck !== undefined) return keyCheck
    if (this.active.download >= this.limits.download.concurrent) {
      return remoteFilesFailure('resource-budget')
    }
    this.active.download += 1
    try {
      return await this.runRemoteOp<RemoteDownloadResult, RemoteFilesDownloadStartRequest>(input, explicitBudget, {
        operation: 'files.remote.download',
        kind: 'read',
        purpose: 'download',
        endpoint: REMOTE_FILES_ENDPOINTS.downloadStart,
        timeoutMs: this.limits.download.deadlineMs,
        run: async (context, grant, startRequest, budget, io, admission) => {
          if (startRequest.relativePath === '') return remoteFilesFailure('invalid-request')
          if (typeof io.downloadStart !== 'function' || typeof io.downloadNext !== 'function') {
            return remoteFilesFailure('provider-unavailable')
          }
          const base = {
            source: grant.source,
            sessionId: startRequest.sessionId,
            environmentId: startRequest.environmentId,
            rootId: startRequest.rootId,
            relativePath: startRequest.relativePath,
            authorization: startRequest.authorization,
            ...(grant.path === undefined ? {} : { rootPath: grant.path }),
          }
          const startRaw = await callIo<unknown>(() => io.downloadStart!(base, budget))
          if (!startRaw.ok) return startRaw as Result<never>
          const started = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.downloadStart, startRaw.value)
          if (!started.ok) return started as Result<never>
          const start = started.value as RemoteFilesDownloadStartResult
          if (start.size > this.limits.download.bytes) return remoteFilesFailure('file-too-large')
          const bytes = new Uint8Array(start.size)
          const cancelRequest: RemoteFilesDownloadCancelRequest = {
            sessionId: startRequest.sessionId,
            environmentId: startRequest.environmentId,
            rootId: startRequest.rootId,
            relativePath: startRequest.relativePath,
            authorization: startRequest.authorization,
            transferId: start.transferId,
          }
          let offset = 0
          const failDownload = async (code: RemoteFilesErrorCode): Promise<Result<never>> => {
            await this.cancelTransfer(io, cancelRequest, grant, budget)
            return remoteFilesFailure(code)
          }
          while (offset < start.size) {
            const cancel = cancellation(budget, this.runtime)
            if (cancel !== undefined) {
              await this.cancelTransfer(io, cancelRequest, grant, budget)
              return cancel
            }
            const authRecheck = await admission.deliver(context, grant, budget)
            if (!authRecheck.ok) {
              await this.cancelTransfer(io, cancelRequest, grant, budget)
              return authRecheck as Result<never>
            }
            const nextWireRaw: Record<string, unknown> = {
              sessionId: startRequest.sessionId,
              environmentId: startRequest.environmentId,
              rootId: startRequest.rootId,
              relativePath: startRequest.relativePath,
              authorization: startRequest.authorization,
              transferId: start.transferId,
              offset,
            }
            const parseNext = parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.downloadNext, nextWireRaw)
            if (!parseNext.ok) return await failDownload('invalid-request')
            const nextRequest = parseNext.value as { sessionId: string; environmentId: string; rootId: string; relativePath: string; authorization: string; transferId: string; offset: number }
            const pull = await this.pullWithBudget(
              () => io.downloadNext!({ ...base, transferId: start.transferId, offset }, budget),
              budget,
              this.limits.download.idleMs,
            )
            if (!pull.ok) {
              await this.cancelTransfer(io, cancelRequest, grant, budget)
              return pull
            }
            const rawChunk = pull.value
            if (isRecord(rawChunk) && rawChunk.done === false) {
              if (typeof rawChunk.offset === 'number' && rawChunk.offset !== offset) {
                return await failDownload('download-offset-mismatch')
              }
              if (rawChunk.bytes instanceof Uint8Array) {
                const length = rawChunk.bytes.byteLength
                if (length < 1 || length > this.limits.download.blockBytes || offset + length > start.size) {
                  return await failDownload('download-length-mismatch')
                }
              }
            }
            const chunkParsed = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.downloadNext, pull.value)
            if (!chunkParsed.ok) {
              await this.cancelTransfer(io, cancelRequest, grant, budget)
              return chunkParsed
            }
            const chunk = chunkParsed.value as RemoteFilesDownloadChunk
            if (chunk.offset !== offset) return await failDownload('download-offset-mismatch')
            if (chunk.done) return await failDownload('download-length-mismatch')
            if (chunk.bytes.byteLength < 1 || chunk.bytes.byteLength > this.limits.download.blockBytes
              || offset + chunk.bytes.byteLength > start.size) {
              return await failDownload('download-length-mismatch')
            }
            bytes.set(chunk.bytes, offset)
            offset += chunk.bytes.byteLength
            void nextRequest
          }
          const cancelCheck = cancellation(budget, this.runtime)
          if (cancelCheck !== undefined) {
            await this.cancelTransfer(io, cancelRequest, grant, budget)
            return cancelCheck
          }
          const authRecheck = await admission.deliver(context, grant, budget)
          if (!authRecheck.ok) {
            await this.cancelTransfer(io, cancelRequest, grant, budget)
            return authRecheck as Result<never>
          }
          const commitRaw: Record<string, unknown> = {
            sessionId: startRequest.sessionId,
            environmentId: startRequest.environmentId,
            rootId: startRequest.rootId,
            relativePath: startRequest.relativePath,
            authorization: startRequest.authorization,
            transferId: start.transferId,
            offset: start.size,
          }
          const parseCommit = parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.downloadNext, commitRaw)
          if (!parseCommit.ok) return await failDownload('invalid-request')
          const commitPull = await this.pullWithBudget(
            () => io.downloadNext!({ ...base, transferId: start.transferId, offset: start.size }, budget),
            budget,
            this.limits.download.idleMs,
          )
          if (!commitPull.ok) {
            await this.cancelTransfer(io, cancelRequest, grant, budget)
            return commitPull
          }
          const rawCommit = commitPull.value
          if (isRecord(rawCommit)) {
            if (typeof rawCommit.offset === 'number' && rawCommit.offset !== start.size) {
              return await failDownload('download-offset-mismatch')
            }
            if (rawCommit.bytes instanceof Uint8Array && rawCommit.bytes.byteLength !== 0) {
              return await failDownload('download-length-mismatch')
            }
            if (rawCommit.done === false) return await failDownload('download-length-mismatch')
          }
          const commitParsed = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.downloadNext, commitPull.value)
          if (!commitParsed.ok) {
            await this.cancelTransfer(io, cancelRequest, grant, budget)
            return commitParsed
          }
          const commit = commitParsed.value as RemoteFilesDownloadChunk
          if (commit.offset !== start.size) return await failDownload('download-offset-mismatch')
          if (!commit.done) return await failDownload('download-length-mismatch')
          if (commit.bytes.byteLength !== 0) return await failDownload('download-length-mismatch')
          const digest = digestBytes(bytes)
          if (digest !== commit.sha256) return await failDownload('download-sha256-mismatch')
          return ok({ bytes, sha256: digest, size: start.size })
        },
      })
    } finally {
      this.active.download -= 1
    }
  }

  private async pullWithBudget(
    call: () => Promise<Result<unknown> | unknown>,
    budget: Budget,
    idleMs: number,
  ): Promise<Result<unknown>> {
    if (budget.signal.aborted) return remoteFilesFailure('cancelled')
    const remaining = budget.deadlineMonoMs - this.nowMonoMs()
    if (remaining <= 0) return remoteFilesFailure('timeout')
    const delay = Math.min(idleMs, remaining)
    const pending = Promise.withResolvers<Result<unknown>>()
    let settled = false
    let handle: unknown
    let abortListener: (() => void) | undefined
    const finish = (result: Result<unknown>): void => {
      if (settled) return
      settled = true
      if (handle !== undefined) this.scheduler.clear(handle)
      if (abortListener !== undefined) budget.signal.removeEventListener('abort', abortListener)
      pending.resolve(result)
    }
    abortListener = () => finish(remoteFilesFailure('cancelled'))
    budget.signal.addEventListener('abort', abortListener, { once: true })
    handle = this.scheduler.set(delay, () => finish(remoteFilesFailure('timeout')))
    void Promise.resolve()
      .then(call)
      .then(value => finish(normalizePortResult<unknown>(value)), () => finish(remoteFilesFailure('connection-failed')))
    return await pending.promise
  }

  async cancelDownload(input: RemoteDownloadCancelInput, explicitBudget?: Budget): Promise<Result<Readonly<{ cancelled: true }>>> {
    const keyCheck = checkInputKeys(input, [...REMOTE_ROOT_KEYS, 'transferId'])
    if (keyCheck !== undefined) return keyCheck
    // One entry collection; the validated value, the admitted digest and the
    // executed cancel are one sample even if the caller rewrites `input`.
    const transferId = input.transferId
    if (typeof transferId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(transferId)) {
      return remoteFilesFailure('invalid-request')
    }
    const relativeRes = relativeInputOf(input)
    if (!relativeRes.ok) return relativeRes as Result<never>
    const relativePath = relativeRes.value
    if (relativePath === '') return remoteFilesFailure('invalid-request')
    const control = remoteControlOf(input, explicitBudget)
    const environmentId = input.environmentId
    const rootId = input.rootId
    const authorization = input.authorization
    const origin = await this.runtime.originFor(control)
    if (!origin.ok) return origin
    const sessionId = sessionIdOf(control, origin.value)
    const budget = this.runtime.budgetFor(control, this.limits.deadlineMs)
    const request = this.runtime.admission(origin.value, 'files.remote.downloadCancel', control, 'read', undefined,
      remoteAdmissionBind('files.remote.downloadCancel', 'read', {
        sessionId,
        environmentId,
        rootId,
        relativePath,
        transferId,
      }, budget.deadlineMonoMs))
    const admission = this.remoteAdmission({
      purpose: 'download',
      sessionId,
      environmentId,
      rootId,
      ...(authorization === undefined ? {} : { authorization }),
      ...(control.origin === undefined ? {} : { callerOrigin: control.origin }),
    })
    const { budget: ioBudget, end } = requestWindow(budget)
    const pre = await this.runtime.gate.run(request, budget, async context => {
      this.runtime.updateScope(context.scope)
      const sessionCheck = ensureSessionMatches(context.scope, { sessionId })
      if (!sessionCheck.ok) return sessionCheck
      this.reconcilePreviewsForScope(context.scope)
      const grantRes = await admission.admit(context, ioBudget, 'io')
      if (!grantRes.ok) return grantRes as Result<never>
      const grant = grantRes.value
      this.reconcilePreviewsForGrant(grant)
      if (!remoteFilesBindingAccepts(grant.binding, 'download')) {
        return remoteFilesFailure(remoteFilesBindingRejection(grant.binding, 'download'))
      }
      const io = this.remote
      if (io === undefined || typeof io.downloadCancel !== 'function') return remoteFilesFailure('provider-unavailable')
      const raw = await callIo<unknown>(() => io.downloadCancel!({
        source: grant.source,
        sessionId,
        environmentId,
        rootId,
        relativePath,
        authorization: grant.authorization,
        transferId,
        ...(grant.path === undefined ? {} : { rootPath: grant.path }),
      }, ioBudget))
      if (!raw.ok) return raw as Result<never>
      const parsed = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.downloadCancel, raw.value)
      if (!parsed.ok) return parsed as Result<never>
      return ok({ result: parsed.value as Readonly<{ cancelled: true }>, scope: context.scope, metadataKey: grant.metadataKey, grant })
    }).finally(end)
    if (!pre.ok) return pre as Result<never>
    const post = await this.runtime.gate.run(request, budget, async context => {
      this.runtime.updateScope(context.scope)
      const afterCancel = cancellation(budget, this.runtime)
      if (afterCancel !== undefined) return afterCancel
      const stale = scopeStale(pre.value.scope, context.scope)
      if (stale !== undefined) return remoteFilesFailure(stale)
      const fresh = await admission.deliver(context, pre.value.grant, budget)
      if (!fresh.ok) return fresh as Result<never>
      return ok(pre.value.result)
    })
    return post
  }
  async openPreview(input: RemotePreviewOpenInput, explicitBudget?: Budget): Promise<Result<RemotePreviewOpenResult>> {
    const keyCheck = checkInputKeys(input, [...REMOTE_ROOT_KEYS, 'rowKind'])
    if (keyCheck !== undefined) return keyCheck
    if (this.disposed || this.runtime.disposed()) return remoteFilesFailure('provider-unavailable')
    const relativeRes = relativeInputOf(input)
    if (!relativeRes.ok) return relativeRes as Result<never>
    if (relativeRes.value === '') return remoteFilesFailure('invalid-request')
    // One entry collection before the first suspension; the admitted digest
    // and the executed request stay one value on a later caller-side rewrite.
    const control = remoteControlOf(input, explicitBudget)
    const environmentId = input.environmentId
    const rootId = input.rootId
    const authorization = input.authorization
    const origin = await this.runtime.originFor(control)
    if (!origin.ok) return origin
    const sessionId = sessionIdOf(control, origin.value)
    const wireInput: RemoteRootInput = { environmentId, rootId }
    const preliminary = remoteWireRequest(
      REMOTE_FILES_ENDPOINTS.previewOpen,
      wireInput,
      sessionId,
      authorization ?? '0'.repeat(64),
      relativeRes.value,
    )
    if (!preliminary.ok) return preliminary as Result<never>
    const budget = this.runtime.budgetFor(control, this.limits.deadlineMs)
    const request = this.runtime.admission(origin.value, 'files.remote.openPreview', control, 'preview', undefined,
      remoteAdmissionBind('files.remote.openPreview', 'preview', preliminary.value as unknown as Record<string, unknown>, budget.deadlineMonoMs))
    const admission = this.remoteAdmission({
      purpose: 'preview',
      sessionId,
      environmentId,
      rootId,
      ...(authorization === undefined ? {} : { authorization }),
      ...(control.origin === undefined ? {} : { callerOrigin: control.origin }),
    })
    type PreviewOpenPre = {
      data: RemotePreviewOpenResult
      scope: FeatureScope
      grant: NormalizedGrant
      key: string
      newRecord: PreviewRecord | undefined
    }
    const pre = await this.runtime.gate.run<PreviewOpenPre>(request, budget, async context => {
      this.runtime.updateScope(context.scope)
      const sessionCheck = ensureSessionMatches(context.scope, { sessionId })
      if (!sessionCheck.ok) return sessionCheck
      this.reconcilePreviewsForScope(context.scope)
      const grantRes = await admission.admit(context, budget)
      if (!grantRes.ok) return grantRes as Result<never>
      const grant = grantRes.value
      this.reconcilePreviewsForGrant(grant)
      if (!remoteFilesBindingAccepts(grant.binding, 'preview')) {
        return remoteFilesFailure(remoteFilesBindingRejection(grant.binding, 'preview'))
      }
      const wire = remoteWireRequest(
        REMOTE_FILES_ENDPOINTS.previewOpen,
        wireInput,
        sessionId,
        grant.authorization,
        relativeRes.value,
      )
      if (!wire.ok) return wire as Result<never>
      if (grant.path !== undefined
        && utf8Length(`${grant.path}/${relativeRes.value}`) > this.limits.absolutePathBytes) {
        return remoteFilesFailure('invalid-request')
      }
      const key = previewKey({
        sessionId,
        environmentId: grant.environmentId,
        rootId: grant.rootId,
        incarnation: grant.incarnation,
        authorization: grant.authorization,
        ...(grant.bindingDigest === undefined ? {} : { bindingDigest: grant.bindingDigest }),
        ...(grant.environmentDigest === undefined ? {} : { environmentDigest: grant.environmentDigest }),
        relativePath: relativeRes.value,
      })
      const existingAddress = this.previewByKey.get(key)
      if (existingAddress !== undefined) {
        const existing = this.previews.get(existingAddress)
        if (existing !== undefined && !existing.expired) {
          return ok({
            data: {
              resource: existing.address,
              address: existing.address,
              reused: true,
              sessionId: existing.sessionId,
              environmentId: existing.environmentId,
              rootId: existing.rootId,
              relativePath: existing.relativePath,
            },
            scope: context.scope,
            grant,
            key,
            newRecord: undefined,
          })
        }
      }
      if (this.previews.size >= this.limits.previewResources) {
        return remoteFilesFailure('resource-budget')
      }
      let address: string
      try {
        address = createPreviewResourceId(this.newId)
      } catch {
        return remoteFilesFailure('invalid-content')
      }
      if (this.previews.has(address) || this.expiredAddresses.has(address)) {
        return remoteFilesFailure('invalid-content')
      }
      const record: PreviewRecord = {
        origin: context.origin,
        address,
        id: address.slice(FILE_PREVIEW_RESOURCE_PREFIX.length),
        key,
        sessionId,
        environmentId: grant.environmentId,
        rootId: grant.rootId,
        relativePath: relativeRes.value,
        authorization: grant.authorization,
        incarnation: grant.incarnation,
        ...(grant.bindingDigest === undefined ? {} : { bindingDigest: grant.bindingDigest }),
        ...(grant.environmentDigest === undefined ? {} : { environmentDigest: grant.environmentDigest }),
        metadataKey: grant.metadataKey,
        ...(grant.path === undefined ? {} : { rootPath: grant.path }),
        scopeIncarnation: context.scope.incarnation,
        controller: new AbortController(),
        expired: false,
        contentLoaded: false,
      }
      this.previews.set(address, record)
      this.previewByKey.set(key, address)
      return ok({
        data: {
          resource: address,
          address,
          reused: false,
          sessionId,
          environmentId: grant.environmentId,
          rootId: grant.rootId,
          relativePath: relativeRes.value,
        },
        scope: context.scope,
        grant,
        key,
        newRecord: record,
      })
    })
    if (!pre.ok) return pre as Result<never>
    const post = await this.runtime.gate.run(request, budget, async context => {
      this.runtime.updateScope(context.scope)
      const stale = scopeStale(pre.value.scope, context.scope)
      if (stale !== undefined) {
        if (pre.value.newRecord !== undefined) this.expirePreview(pre.value.newRecord)
        return remoteFilesFailure(stale)
      }
      const fresh = await admission.deliver(context, pre.value.grant, budget)
      if (!fresh.ok) {
        if (pre.value.newRecord !== undefined) this.expirePreview(pre.value.newRecord)
        return fresh as Result<never>
      }
      return ok(pre.value.data)
    })
    return post
  }

  async readPreview(
    resourceOrInput: string | ReadPreviewInput,
    maybeControl?: RemoteControlInput,
  ): Promise<Result<RemotePreviewContent>> {
    let resource: string | undefined
    let control: RemoteControlInput
    if (typeof resourceOrInput === 'string') {
      resource = resourceOrInput
      control = maybeControl ?? {}
    } else {
      const keyCheck = checkInputKeys(resourceOrInput, ['resource', ...REMOTE_COMMON_KEYS])
      if (keyCheck !== undefined) return keyCheck
      const resourceField = resourceOrInput.resource
      resource = typeof resourceField === 'string' ? resourceField : undefined
      control = resourceOrInput
    }
    if (resource === undefined || !isPreviewResourceAddress(resource)) return remoteFilesFailure('preview-expired')
    if (this.disposed || this.runtime.disposed()) return remoteFilesFailure('preview-expired')
    const record = this.previews.get(resource)
    if (record === undefined || record.expired) return remoteFilesFailure('preview-expired')
    if (this.active.previewRead >= this.limits.previewReadConcurrent) {
      return remoteFilesFailure('resource-budget')
    }
    if (!record.contentLoaded && this.contentViews.size >= this.limits.previewContentViews) {
      return remoteFilesFailure('resource-budget')
    }
    this.active.previewRead += 1
    try {
      const controlIn = remoteControlOf(control)
      const origin = await this.runtime.originFor({ ...controlIn, origin: controlIn.origin ?? record.origin, sessionId: controlIn.sessionId ?? record.sessionId })
      if (!origin.ok) return origin
      const budget = this.runtime.budgetFor(controlIn, this.limits.read.deadlineMs)
      const request = this.runtime.admission(origin.value, 'files.remote.readPreview', controlIn, 'preview', undefined,
        remoteAdmissionBind('files.remote.readPreview', 'preview', {
          resource,
          sessionId: record.sessionId,
        }, budget.deadlineMonoMs))
      const admission = this.remoteAdmission({
        purpose: 'preview',
        sessionId: record.sessionId,
        environmentId: record.environmentId,
        rootId: record.rootId,
        authorization: record.authorization,
        callerOrigin: record.origin,
      })
      const { budget: readBudget, end } = requestWindow(budget, record.controller.signal)
      const pre = await this.runtime.gate.run(request, budget, async context => {
        this.runtime.updateScope(context.scope)
        const sessionCheck = ensureSessionMatches(context.scope, { sessionId: record.sessionId })
        if (!sessionCheck.ok) return sessionCheck
        this.reconcilePreviewsForScope(context.scope)
        if (record.expired || this.previews.get(resource) !== record) return remoteFilesFailure('preview-expired')
        const authRes = await admission.admit(context, readBudget, 'io')
        if (!authRes.ok) {
          if (!record.expired && retryablePreview(authRes.error.code)) return authRes as Result<never>
          this.expirePreview(record)
          return remoteFilesFailure('preview-expired')
        }
        const grant = authRes.value
        if (!previewRecordMatchesGrant(record, grant)) {
          this.expirePreview(record)
          return remoteFilesFailure('preview-expired')
        }
        this.reconcilePreviewsForGrant(grant)
        if (!remoteFilesBindingAccepts(grant.binding, 'preview')) {
          this.expirePreview(record)
          return remoteFilesFailure('preview-expired')
        }
        const io = this.remote
        if (io === undefined || typeof io.read !== 'function') return remoteFilesFailure('provider-unavailable')
        const wire = remoteWireRequest(
          REMOTE_FILES_ENDPOINTS.read,
          {
            environmentId: record.environmentId,
            rootId: record.rootId,
            relativePath: record.relativePath,
            authorization: record.authorization,
            sessionId: record.sessionId,
          },
          record.sessionId,
          record.authorization,
          record.relativePath,
        )
        if (!wire.ok) return wire as Result<never>
        const raw = await callIo<unknown>(() => io.read!({
          source: grant.source,
          sessionId: record.sessionId,
          environmentId: record.environmentId,
          rootId: record.rootId,
          relativePath: record.relativePath,
          authorization: record.authorization,
          maxBytes: this.limits.previewBytes,
          ...(record.rootPath === undefined ? {} : { rootPath: record.rootPath }),
        }, readBudget))
        if (!raw.ok) {
          if (raw.error.code === 'file-too-large') {
            this.expirePreview(record)
            return raw as Result<never>
          }
          if (record.expired) return remoteFilesFailure('preview-expired')
          return raw as Result<never>
        }
        if (record.expired || this.previews.get(resource) !== record) return remoteFilesFailure('preview-expired')
        const parsed = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.read, raw.value)
        if (!parsed.ok) {
          if (parsed.error.code === 'file-too-large') {
            this.expirePreview(record)
            return parsed as Result<never>
          }
          return parsed as Result<never>
        }
        const content = parsed.value as RemoteFilesReadContent
        if (content.size > this.limits.previewBytes) {
          this.expirePreview(record)
          return remoteFilesFailure('file-too-large')
        }
        return ok({ data: { ...content, resource: record.address }, scope: context.scope, grant, record })
      }).finally(end)
      if (!pre.ok) {
        if (retryablePreview(pre.error.code)
          || pre.error.code === 'file-too-large' || pre.error.code === 'invalid-content'
          || pre.error.code === 'permission-denied' || pre.error.code === 'file-not-found'
          || pre.error.code === 'not-regular-file' || pre.error.code === 'file-changed') {
          return pre as Result<never>
        }
        this.expirePreview(record)
        return remoteFilesFailure('preview-expired')
      }
      const post = await this.runtime.gate.run(request, budget, async context => {
        this.runtime.updateScope(context.scope)
        const afterCancel = cancellation(budget, this.runtime)
        if (afterCancel !== undefined) return afterCancel
        if (pre.value.record.expired || this.previews.get(resource) !== pre.value.record) {
          return remoteFilesFailure('preview-expired')
        }
        const stale = scopeStale(pre.value.scope, context.scope)
        if (stale !== undefined) {
          this.expirePreview(pre.value.record)
          return remoteFilesFailure('preview-expired')
        }
        const fresh = await admission.verify(context, budget)
        if (!fresh.ok && retryablePreview(fresh.error.code)) return fresh as Result<never>
        if (!fresh.ok || !previewRecordMatchesGrant(pre.value.record, fresh.value)) {
          this.expirePreview(pre.value.record)
          return remoteFilesFailure('preview-expired')
        }
        if (!remoteFilesBindingAccepts(fresh.value.binding, 'preview')) {
          this.expirePreview(pre.value.record)
          return remoteFilesFailure('preview-expired')
        }
        if (!pre.value.record.contentLoaded) {
          pre.value.record.contentLoaded = true
          this.contentViews.add(pre.value.record.address)
        }
        return ok(pre.value.data)
      })
      if (!post.ok) {
        if (!retryablePreview(post.error.code)) {
          this.expirePreview(pre.value.record)
          return remoteFilesFailure('preview-expired')
        }
        return post
      }
      return post
    } finally {
      this.active.previewRead -= 1
    }
  }

  async disposePreview(
    resource?: string,
    control: RemoteControlInput = {},
  ): Promise<Result<Readonly<{ disposed: boolean; count: number }>>> {
    if (typeof resource !== 'string' || resource.length === 0) return remoteFilesFailure('invalid-request')
    const controlIn = remoteControlOf(control)
    const record = this.previews.get(resource)
    if (controlIn.sessionId !== undefined && record !== undefined && controlIn.sessionId !== record.sessionId) {
      return remoteFilesFailure('preview-expired')
    }
    const origin = await this.runtime.originFor({
      ...controlIn,
      ...(controlIn.sessionId === undefined && record !== undefined ? { sessionId: record.sessionId } : {}),
    })
    if (!origin.ok) return origin
    const budget = this.runtime.budgetFor(controlIn, this.limits.deadlineMs)
    const request = this.runtime.admission(origin.value, 'files.remote.disposePreview', {
      ...controlIn,
      sessionId: controlIn.sessionId ?? origin.value.session,
    }, 'preview', undefined,
      remoteAdmissionBind('files.remote.disposePreview', 'preview', {
        resource,
        sessionId: controlIn.sessionId ?? origin.value.session,
      }, budget.deadlineMonoMs))
    return await this.runtime.gate.run(request, budget, async context => {
      this.runtime.updateScope(context.scope)
      const target = this.previews.get(resource)
      if (target === undefined) {
        return ok<Readonly<{ disposed: boolean; count: number }>>({ disposed: false, count: 0 })
      }
      if (target.sessionId !== context.scope.session) return remoteFilesFailure('preview-expired')
      this.expirePreview(target)
      return ok<Readonly<{ disposed: boolean; count: number }>>({ disposed: true, count: 1 })
    })
  }
  async previewDestination(
    resource: string,
    destination: RemotePreviewDestination,
    control: RemoteControlInput = {},
  ): Promise<Result<RemotePreviewDestinationCheck>> {
    if (destination !== 'sidebar' && destination !== 'float') return remoteFilesFailure('invalid-request')
    if (!isPreviewResourceAddress(resource)) return remoteFilesFailure('preview-expired')
    const capabilities = deriveFilesCapabilitySurfaces({ viewerCandidates: this.viewerCandidates })
    if (!filesCapabilityAvailable(capabilities.viewer)) return remoteFilesFailure('capability-missing')
    const destinations = filesViewerDestinations(
      this.viewerCandidates,
      this.viewerCandidates?.hasFloatController?.() === true,
    )
    if (!destinations.includes(destination)) return remoteFilesFailure('capability-missing')
    const record = this.previews.get(resource)
    if (record === undefined || record.expired) return remoteFilesFailure('preview-expired')
    const controlIn = remoteControlOf(control)
    const origin = await this.runtime.originFor({ ...controlIn, origin: controlIn.origin ?? record.origin, sessionId: controlIn.sessionId ?? record.sessionId })
    if (!origin.ok) return origin
    const budget = this.runtime.budgetFor(controlIn, this.limits.deadlineMs)
    const request = this.runtime.admission(origin.value, 'files.remote.previewDestination', controlIn, 'preview', undefined,
      remoteAdmissionBind('files.remote.previewDestination', 'preview', {
        resource,
        destination,
        sessionId: record.sessionId,
      }, budget.deadlineMonoMs))
    const admission = this.remoteAdmission({
      purpose: 'preview',
      sessionId: record.sessionId,
      environmentId: record.environmentId,
      rootId: record.rootId,
      authorization: record.authorization,
      callerOrigin: record.origin,
    })
    const pre = await this.runtime.gate.run(request, budget, async context => {
      this.runtime.updateScope(context.scope)
      const sessionCheck = ensureSessionMatches(context.scope, { sessionId: record.sessionId })
      if (!sessionCheck.ok) return sessionCheck
      this.reconcilePreviewsForScope(context.scope)
      if (record.expired || this.previews.get(resource) !== record) return remoteFilesFailure('preview-expired')
      const authRes = await admission.admit(context, budget)
      if (!authRes.ok && retryablePreview(authRes.error.code)) return authRes as Result<never>
      if (!authRes.ok || !previewRecordMatchesGrant(record, authRes.value)
        || !remoteFilesBindingAccepts(authRes.value.binding, 'preview')) {
        this.expirePreview(record)
        return remoteFilesFailure('preview-expired')
      }
      let verdict: Result<boolean>
      try {
        verdict = normalizePortResult<boolean>(await this.viewerCandidates!.canOpen(resource, destination), 'capability-missing')
      } catch {
        return remoteFilesFailure('capability-missing')
      }
      if (!verdict.ok) return verdict as Result<never>
      const openable = verdict.value === true
      return ok({ data: { resource, destination, openable, allowed: openable }, scope: context.scope })
    })
    if (!pre.ok) {
      if (!retryablePreview(pre.error.code) && pre.error.code !== 'capability-missing') {
        this.expirePreview(record)
        return remoteFilesFailure('preview-expired')
      }
      return pre as Result<never>
    }
    const post = await this.runtime.gate.run(request, budget, async context => {
      this.runtime.updateScope(context.scope)
      const afterCancel = cancellation(budget, this.runtime)
      if (afterCancel !== undefined) return afterCancel
      if (pre.value.scope.origin.session !== context.scope.origin.session
        || pre.value.scope.incarnation !== context.scope.incarnation) {
        this.expirePreview(record)
        return remoteFilesFailure('preview-expired')
      }
      if (record.expired || this.previews.get(resource) !== record) return remoteFilesFailure('preview-expired')
      const fresh = await admission.verify(context, budget)
      if (!fresh.ok && retryablePreview(fresh.error.code)) return fresh as Result<never>
      if (!fresh.ok || !previewRecordMatchesGrant(record, fresh.value)
        || !remoteFilesBindingAccepts(fresh.value.binding, 'preview')) {
        this.expirePreview(record)
        return remoteFilesFailure('preview-expired')
      }
      return ok(pre.value.data)
    })
    return post
  }

  async previewDestinations(
    resource: string,
    control: RemoteControlInput = {},
  ): Promise<Result<readonly RemotePreviewDestination[]>> {
    if (!isPreviewResourceAddress(resource)) return remoteFilesFailure('preview-expired')
    const record = this.previews.get(resource)
    if (record === undefined || record.expired) return remoteFilesFailure('preview-expired')
    const capabilities = deriveFilesCapabilitySurfaces({ viewerCandidates: this.viewerCandidates })
    if (!filesCapabilityAvailable(capabilities.viewer)) return remoteFilesFailure('capability-missing')
    const controlIn = remoteControlOf(control)
    const origin = await this.runtime.originFor({ ...controlIn, origin: controlIn.origin ?? record.origin, sessionId: controlIn.sessionId ?? record.sessionId })
    if (!origin.ok) return origin
    const budget = this.runtime.budgetFor(controlIn, this.limits.deadlineMs)
    const request = this.runtime.admission(origin.value, 'files.remote.previewDestinations', controlIn, 'preview', undefined,
      remoteAdmissionBind('files.remote.previewDestinations', 'preview', {
        resource,
        sessionId: record.sessionId,
      }, budget.deadlineMonoMs))
    const admission = this.remoteAdmission({
      purpose: 'preview',
      sessionId: record.sessionId,
      environmentId: record.environmentId,
      rootId: record.rootId,
      authorization: record.authorization,
      callerOrigin: record.origin,
    })
    const candidates = filesViewerDestinations(
      this.viewerCandidates,
      this.viewerCandidates?.hasFloatController?.() === true,
    )
    const pre = await this.runtime.gate.run(request, budget, async context => {
      this.runtime.updateScope(context.scope)
      const sessionCheck = ensureSessionMatches(context.scope, { sessionId: record.sessionId })
      if (!sessionCheck.ok) return sessionCheck
      this.reconcilePreviewsForScope(context.scope)
      if (record.expired || this.previews.get(resource) !== record) return remoteFilesFailure('preview-expired')
      const authRes = await admission.admit(context, budget)
      if (!authRes.ok && retryablePreview(authRes.error.code)) return authRes as Result<never>
      if (!authRes.ok || !previewRecordMatchesGrant(record, authRes.value)
        || !remoteFilesBindingAccepts(authRes.value.binding, 'preview')) {
        this.expirePreview(record)
        return remoteFilesFailure('preview-expired')
      }
      const allowed: RemotePreviewDestination[] = []
      for (const destination of candidates) {
        try {
          const verdict = normalizePortResult<boolean>(
            await this.viewerCandidates!.canOpen(resource, destination),
            'capability-missing',
          )
          if (verdict.ok && verdict.value === true) allowed.push(destination)
        } catch {
          // A failed candidate check leaves that destination unavailable.
        }
      }
      return ok({ allowed, scope: context.scope })
    })
    if (!pre.ok) {
      if (!retryablePreview(pre.error.code) && pre.error.code !== 'capability-missing') {
        this.expirePreview(record)
        return remoteFilesFailure('preview-expired')
      }
      return pre as Result<never>
    }
    const post = await this.runtime.gate.run(request, budget, async context => {
      this.runtime.updateScope(context.scope)
      const afterCancel = cancellation(budget, this.runtime)
      if (afterCancel !== undefined) return afterCancel
      if (pre.value.scope.origin.session !== context.scope.origin.session
        || pre.value.scope.incarnation !== context.scope.incarnation) {
        this.expirePreview(record)
        return remoteFilesFailure('preview-expired')
      }
      if (record.expired || this.previews.get(resource) !== record) return remoteFilesFailure('preview-expired')
      const fresh = await admission.verify(context, budget)
      if (!fresh.ok && retryablePreview(fresh.error.code)) return fresh as Result<never>
      if (!fresh.ok || !previewRecordMatchesGrant(record, fresh.value)
        || !remoteFilesBindingAccepts(fresh.value.binding, 'preview')) {
        this.expirePreview(record)
        return remoteFilesFailure('preview-expired')
      }
      return ok(pre.value.allowed)
    })
    return post
  }

  async copyRemotePath(input: RemoteCopyPathInput): Promise<Result<string>> {
    let ref: RemoteRowMenuRef
    if (isRecord(input) && 'kind' in input) {
      if (input.kind !== 'mrfw-remote-file') return remoteFilesFailure('invalid-request')
      const refValue = input.value
      if (!isRecord(refValue)) return remoteFilesFailure('invalid-request')
      const check = checkInputKeys(refValue, ['sessionId', 'environmentId', 'rootId', 'authorization', 'relativePath', 'rowKind'])
      if (check !== undefined) return check
      ref = refValue as unknown as RemoteRowMenuRef
    } else {
      const check = checkInputKeys(input, ['sessionId', 'environmentId', 'rootId', 'authorization', 'relativePath', 'rowKind'])
      if (check !== undefined) return check
      ref = input as unknown as RemoteRowMenuRef
    }
    // One entry collection; the validated fields, the admitted digest and
    // the executed lookup are one sample even if the caller rewrites `ref`.
    const refSessionId = ref.sessionId
    const refEnvironmentId = ref.environmentId
    const refRootId = ref.rootId
    const refAuthorization = ref.authorization
    const refRelativePath = ref.relativePath
    const refRowKind = ref.rowKind
    if (typeof refSessionId !== 'string' || refSessionId.length === 0
      || typeof refEnvironmentId !== 'string' || typeof refRootId !== 'string'
      || typeof refAuthorization !== 'string' || !isHashText(refAuthorization)
      || typeof refRelativePath !== 'string' || refRelativePath === ''
      || !validRemoteRelativePath(refRelativePath)) {
      return remoteFilesFailure('invalid-request')
    }
    if (refRowKind !== undefined && refRowKind !== 'file' && refRowKind !== 'directory') {
      return remoteFilesFailure('invalid-request')
    }
    const origin = await this.runtime.originFor({ sessionId: refSessionId })
    if (!origin.ok) return origin
    const budget = this.runtime.budgetFor({ sessionId: refSessionId }, this.limits.deadlineMs)
    const request = this.runtime.admission(origin.value, 'files.remote.copyRemotePath', { sessionId: refSessionId }, 'read', undefined,
      remoteAdmissionBind('files.remote.copyRemotePath', 'read', {
        sessionId: refSessionId,
        environmentId: refEnvironmentId,
        rootId: refRootId,
        relativePath: refRelativePath,
        ...(refRowKind === undefined ? {} : { rowKind: refRowKind }),
      }, budget.deadlineMonoMs))
    const admission = this.remoteAdmission({
      purpose: 'list',
      sessionId: refSessionId,
      environmentId: refEnvironmentId,
      rootId: refRootId,
      authorization: refAuthorization,
      callerOrigin: origin.value,
    })
    const pre = await this.runtime.gate.run(request, budget, async context => {
      this.runtime.updateScope(context.scope)
      const sessionCheck = ensureSessionMatches(context.scope, { sessionId: refSessionId })
      if (!sessionCheck.ok) return sessionCheck
      this.reconcilePreviewsForScope(context.scope)
      const authPort = this.authorization
      let grant: NormalizedGrant | undefined
      if (authPort !== undefined && typeof authPort.authorize === 'function') {
        const grantRes = await admission.admit(context, budget)
        if (!grantRes.ok) return grantRes as Result<never>
        grant = grantRes.value
      }
      const listRemotes = authPort?.listRemotes ?? this.remote?.remotesList
      if (typeof listRemotes !== 'function') return remoteFilesFailure('capability-missing')
      const raw = await callIo<unknown>(() => listRemotes.call(authPort?.listRemotes !== undefined ? authPort : this.remote, {
        sessionId: refSessionId,
        origin: context.origin,
      }, budget), 'provider-unavailable')
      if (!raw.ok) return raw as Result<never>
      const parsed = parseRemoteFilesResponse(REMOTE_FILES_ENDPOINTS.remotesList, raw.value)
      if (!parsed.ok) return parsed as Result<never>
      const view = parsed.value as RemoteRemotesView
      if (view.status !== undefined && view.status.state !== 'ready') {
        return remoteFilesFailure('provider-unavailable')
      }
      const endpoint = view.endpoints.find(candidate =>
        candidate.environmentId === refEnvironmentId && candidate.rootId === refRootId)
      if (endpoint === undefined) return remoteFilesFailure('root-unregistered')
      if (endpoint.state !== 'registered') return remoteFilesFailure('root-unregistered')
      if (!endpoint.actions.includes('read')) return remoteFilesFailure('capability-unsupported')
      if (endpoint.browseAuthorization === undefined) return remoteFilesFailure('binding-changed')
      if (endpoint.browseAuthorization !== refAuthorization) return remoteFilesFailure('binding-changed')
      const prefix = endpoint.path
      if (!validRemoteAbsolutePrefix(prefix)) return remoteFilesFailure('invalid-listing')
      if (utf8Length(`${prefix === '/' ? '' : prefix}/${refRelativePath}`) > this.limits.absolutePathBytes) {
        return remoteFilesFailure('invalid-request')
      }
      const copied = prefix === '/'
        ? `/${refRelativePath}`
        : `${prefix.replace(/\/+$/u, '')}/${refRelativePath}`
      if (!copied.startsWith('/') || copied.includes('\0') || !validRemoteRelativePath(refRelativePath)) {
        return remoteFilesFailure('invalid-request')
      }
      return ok({ copied, scope: context.scope, grant })
    })
    if (!pre.ok) return pre as Result<never>
    const post = await this.runtime.gate.run(request, budget, async context => {
      this.runtime.updateScope(context.scope)
      const stale = scopeStale(pre.value.scope, context.scope)
      if (stale !== undefined) return remoteFilesFailure(stale)
      if (pre.value.grant !== undefined && this.authorization !== undefined) {
        const fresh = await admission.deliver(context, pre.value.grant, budget)
        if (!fresh.ok) return fresh as Result<never>
      }
      return ok(pre.value.copied)
    })
    return post
  }

  rowMenuTarget(input: RemoteRowMenuRef): Result<RemoteRowMenuTarget> {
    if (!isRecord(input)) return remoteFilesFailure('invalid-request')
    const keys = Object.keys(input)
    for (const key of keys) {
      if (!['sessionId', 'environmentId', 'rootId', 'authorization', 'relativePath', 'rowKind'].includes(key)) {
        return remoteFilesFailure('invalid-request')
      }
    }
    // One sample per field: the emitted target carries exactly the values
    // that passed validation.
    const sessionId = input.sessionId
    const environmentId = input.environmentId
    const rootId = input.rootId
    const authorization = input.authorization
    const relativePath = input.relativePath
    const rowKindField = input.rowKind
    if (typeof sessionId !== 'string' || sessionId.length === 0
      || typeof environmentId !== 'string' || environmentId.length === 0
      || typeof rootId !== 'string' || rootId.length === 0
      || typeof authorization !== 'string' || !isHashText(authorization)
      || typeof relativePath !== 'string' || relativePath === ''
      || !validRemoteRelativePath(relativePath)) {
      return remoteFilesFailure('invalid-request')
    }
    const rowKind = rowKindField === undefined ? 'file' : rowKindField
    if (rowKind !== 'file' && rowKind !== 'directory') return remoteFilesFailure('invalid-request')
    return ok({
      kind: 'mrfw-remote-file',
      value: {
        sessionId,
        environmentId,
        rootId,
        authorization,
        relativePath,
        rowKind,
      },
    })
  }

  async waitForAuthorizationChange(input: RemoteAuthorizationLeaseInput, explicitBudget?: Budget): Promise<Result<RemoteAuthorizationChangeResult>> {
    const keyCheck = checkInputKeys(input, ['sessionId', 'session', 'origin', 'environmentId', 'rootId', 'authorization', 'budget', 'signal', 'timeoutMs'])
    if (keyCheck !== undefined) return keyCheck
    if (this.disposed || this.runtime.disposed()) return remoteFilesFailure('provider-unavailable')
    // One entry collection; the validated token, the admitted digest, the
    // watch registration and every recheck are one sample of `input`.
    const authorization = input.authorization
    if (typeof authorization !== 'string' || !isHashText(authorization)) return remoteFilesFailure('invalid-request')
    const authPort = this.authorization
    if (authPort === undefined) return remoteFilesFailure('provider-unavailable')
    if (this.waits >= this.limits.waitConcurrent) return remoteFilesFailure('resource-budget')
    this.waits += 1
    try {
      const control = remoteControlOf(input, explicitBudget)
      const environmentId = input.environmentId
      const rootId = input.rootId
      const origin = await this.runtime.originFor(control)
      if (!origin.ok) return origin
      const sessionId = sessionIdOf(control, origin.value)
      const check = parseRemoteFilesRequest(REMOTE_FILES_ENDPOINTS.waitForAuthorizationChange, {
        sessionId,
        environmentId,
        rootId,
        authorization,
      })
      if (!check.ok) return check as Result<never>
      const budget = this.runtime.budgetFor(control, this.limits.waitLeaseMs)
      const admissionRequest = this.runtime.admission(origin.value, 'files.remotes.waitForAuthorizationChange', control, 'list', undefined,
        remoteAdmissionBind('files.remotes.waitForAuthorizationChange', 'list', check.value as unknown as Record<string, unknown>, budget.deadlineMonoMs))
      const admission = this.remoteAdmission({
        purpose: 'list',
        sessionId,
        environmentId,
        rootId,
        authorization,
        ...(control.origin === undefined ? {} : { callerOrigin: control.origin }),
      })
      const initial = await this.runtime.gate.run(admissionRequest, budget, async context => {
        this.runtime.updateScope(context.scope)
        const sessionCheck = ensureSessionMatches(context.scope, { sessionId })
        if (!sessionCheck.ok) return sessionCheck
        this.reconcilePreviewsForScope(context.scope)
        const authRes = await admission.admit(context, budget)
        if (!authRes.ok) return authRes as Result<never>
        if (!remoteFilesBindingAccepts(authRes.value.binding, 'list')) {
          return remoteFilesFailure(remoteFilesBindingRejection(authRes.value.binding, 'list'))
        }
        return ok({ grant: authRes.value, scope: context.scope })
      })
      if (!initial.ok) return initial as Result<never>
      const initialKey = initial.value.grant.metadataKey
      const changedOutcome = (code?: string): RemoteAuthorizationChangeResult => ({
        changed: true,
        unchanged: false,
        ...(code !== undefined && isKnownErrorCode(code) ? { code } : {}),
      })
      const unchangedOutcome: RemoteAuthorizationChangeResult = { changed: false, unchanged: true }
      const pending = Promise.withResolvers<Result<RemoteAuthorizationChangeResult>>()
      let settled = false
      let timerHandle: unknown
      let abortHandler: (() => void) | undefined
      let unsubscribe: (() => void | Promise<void>) | undefined
      let cleanupDone = false
      const stopWatching = async (): Promise<void> => {
        if (cleanupDone) return
        cleanupDone = true
        if (timerHandle !== undefined) this.scheduler.clear(timerHandle)
        timerHandle = undefined
        if (abortHandler !== undefined) budget.signal.removeEventListener('abort', abortHandler)
        abortHandler = undefined
        const release = unsubscribe
        unsubscribe = undefined
        if (release !== undefined) {
          try {
            await release()
          } catch {
            // Cleanup is best-effort; the waiter slot releases after this settles.
          }
        }
      }
      const settle = (result: Result<RemoteAuthorizationChangeResult>): void => {
        if (settled) return
        settled = true
        pending.resolve(result)
      }
      const authorizeFresh = async (timeoutMs: number): Promise<Result<NormalizedGrant>> => {
        return await this.authorize({
          origin: origin.value,
          sessionId,
          environmentId,
          rootId,
          authorization,
          purpose: 'list',
        }, this.runtime.budgetFor({ signal: budget.signal, timeoutMs }))
      }
      const finalCheck = async (): Promise<Result<RemoteAuthorizationChangeResult>> => {
        return await this.runtime.gate.run(admissionRequest, budget, async context => {
          this.runtime.updateScope(context.scope)
          if (!sameOrigin(initial.value.scope.origin, context.scope.origin)) return ok(changedOutcome())
          if (context.scope.incarnation !== initial.value.scope.incarnation) return ok(changedOutcome())
          const authRes = await admission.verify(context, budget)
          if (!authRes.ok) {
            return isAuthorizedError(authRes.error.code)
              ? ok(changedOutcome(authRes.error.code))
              : authRes as Result<never>
          }
          if (authRes.value.metadataKey !== initialKey) return ok(changedOutcome())
          return ok(unchangedOutcome)
        })
      }
      const listener = (): void => {
        if (settled) return
        void (async () => {
          const authRes = await authorizeFresh(this.limits.waitAdmissionMs)
          if (settled) return
          if (!authRes.ok) {
            await stopWatching()
            if (isAuthorizedError(authRes.error.code)) settle(ok(changedOutcome(authRes.error.code)))
            else settle(authRes)
            return
          }
          if (authRes.value.metadataKey !== initialKey) {
            await stopWatching()
            settle(ok(changedOutcome()))
          }
        })()
      }
      abortHandler = () => {
        if (settled) return
        void (async () => {
          await stopWatching()
          settle(remoteFilesFailure('cancelled'))
        })()
      }
      if (budget.signal.aborted) {
        await stopWatching()
        settle(remoteFilesFailure('cancelled'))
      } else {
        budget.signal.addEventListener('abort', abortHandler, { once: true })
        timerHandle = this.scheduler.set(this.limits.waitLeaseMs, () => {
          void (async () => {
            if (settled) return
            await stopWatching()
            if (settled) return
            const final = await finalCheck()
            settle(final)
          })()
        })
        try {
          let rawWatch: Result<RemoteFilesWatchResult> | RemoteFilesWatchResult
          if (typeof authPort.watch === 'function') {
            rawWatch = await Promise.resolve(authPort.watch({
              origin: origin.value,
              sessionId,
              environmentId,
              rootId,
              authorization,
              purpose: 'list',
            }, listener))
          } else if (typeof authPort.subscribe === 'function') {
            rawWatch = await Promise.resolve(authPort.subscribe(listener))
          } else {
            rawWatch = ok(() => undefined)
          }
          const normalized = normalizeWatchHandle(rawWatch)
          if (!normalized.ok) {
            await stopWatching()
            settle(normalized)
          } else if (settled) {
            try {
              await normalized.value()
            } catch {
              // The waiter already settled; dispose the late subscription.
            }
          } else {
            unsubscribe = normalized.value
          }
        } catch {
          await stopWatching()
          settle(remoteFilesFailure('provider-unavailable'))
        }
      }
      const outcome = await pending.promise
      await stopWatching()
      return outcome
    } finally {
      this.waits -= 1
    }
  }

  expireAllPreviews(): void {
    for (const record of [...this.previews.values()]) this.expirePreview(record)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.expireAllPreviews()
  }

  previewCount(): number {
    return this.previews.size
  }
}

function runtimeNowMono(runtime: FilesRuntime): () => number {
  return () => runtime.nowMonoMs()
}

// The caller's signal may outlive any number of requests. End each inner
// budget independently, including denied preflights and delivery-only reads.
function requestWindow(parent: Budget, resource?: AbortSignal) {
  const controller = new AbortController()
  const signals = [parent.signal, controller.signal]
  if (resource) signals.push(resource)
  return {
    budget: { signal: AbortSignal.any(signals), deadlineMonoMs: parent.deadlineMonoMs },
    end: () => controller.abort(),
  }
}

function retryablePreview(code: string): boolean {
  return code === 'cancelled' || code === 'timeout' || code === 'resource-budget'
}

function cancellation(budget: Budget, runtime: FilesRuntime): Result<never> | undefined {
  if (runtime.disposed()) return remoteFilesFailure('provider-unavailable')
  const checked = checkBudget(budget, runtime.nowMonoMs)
  if (!checked.ok) {
    return checked.error.code === 'timeout'
      ? remoteFilesFailure('timeout')
      : remoteFilesFailure('cancelled')
  }
  return undefined
}

function scopeStale(pre: FeatureScope, post: FeatureScope): RemoteFilesErrorCode | undefined {
  if (!sameOrigin(pre.origin, post.origin) || pre.session !== post.session || pre.sessionEpoch !== post.sessionEpoch) {
    return 'session-unavailable'
  }
  if (!sameScopeIdentity(pre, post)) return 'root-identity-changed'
  return undefined
}

function isAuthorizedError(code: string): boolean {
  return classifyFilesError(code) === 'terminal'
}

function normalizeWatchHandle(value: unknown): Result<() => void | Promise<void>> {
  if (isRecord(value) && typeof value.ok === 'boolean') {
    if (value.ok === false) {
      const error = value.error
      if (isRecord(error) && typeof error.code === 'string') return fixedDenial(error.code, 'provider-unavailable')
      return remoteFilesFailure('provider-unavailable')
    }
    return normalizeWatchHandle(value.value)
  }
  if (typeof value === 'function') {
    const fn = value as () => void | Promise<void>
    return ok(async () => { await fn() })
  }
  if (isRecord(value)) {
    if (typeof value.dispose === 'function') {
      const fn = value.dispose as () => void | Promise<void>
      return ok(async () => { await fn.call(value) })
    }
    if (typeof value.unsubscribe === 'function') {
      const fn = value.unsubscribe as () => void | Promise<void>
      return ok(async () => { await fn.call(value) })
    }
    if (typeof value.close === 'function') {
      const fn = value.close as () => void | Promise<void>
      return ok(async () => { await fn.call(value) })
    }
  }
  return remoteFilesFailure('provider-unavailable')
}

// Keep the protocol constants referenced for type-level documentation and
// ensure they are not accidentally tree-shaken from declaration output.
export const REMOTE_FILES_TRANSPORTS = Object.freeze({
  preview: REMOTE_FILE_PREVIEW_TRANSPORT,
  search: REMOTE_FILES_SEARCH_TRANSPORT,
  download: REMOTE_FILE_DOWNLOAD_TRANSPORT,
})
