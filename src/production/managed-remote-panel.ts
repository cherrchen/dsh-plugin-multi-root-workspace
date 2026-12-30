/** Private supervised remote Files panel: the seven frozen browser endpoints
 * over one narrow certified remote source. Every wire request is re-decoded
 * by the same strict schemas as the unsupervised branch, the request's own
 * session is resolved into its provenance OriginRef, and each reply is
 * re-validated against the same wire shapes before framing — including the
 * metadata/attachment split for `bytes`. The source performs the real
 * admission; this adapter adds no protocol, no authority and no deployment
 * judgment, and it never consults the compatibility Registry. Until trusted
 * assembly mounts this panel on the management row every request refuses. */

import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionRpcHandlerResult } from '@deepseek-ai/dsh-client-connection'
import type { Budget, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { z } from 'zod'
import {
  REMOTE_FILES_AUTHORIZATION_WAIT,
  REMOTE_FILES_DOWNLOAD_CANCEL,
  REMOTE_FILES_DOWNLOAD_LIMITS,
  REMOTE_FILES_DOWNLOAD_NEXT,
  REMOTE_FILES_DOWNLOAD_START,
  REMOTE_FILES_FAILURES,
  REMOTE_FILES_LIMITS,
  REMOTE_FILES_LIST,
  REMOTE_FILES_READ,
  REMOTE_FILES_SEARCH,
  REMOTE_FILES_SEARCH_LIMITS,
  REMOTE_FILES_SEARCH_TRANSPORT,
  REMOTE_FILE_PREVIEW_LIMITS,
  remoteFilesAuthorizationAnswer,
  remoteFilesAuthorizationRequest,
  remoteFilesDownloadCancelRequest,
  remoteFilesDownloadCancelResult,
  remoteFilesDownloadChunk,
  remoteFilesDownloadNextRequest,
  remoteFilesDownloadStartRequest,
  remoteFilesDownloadStartResult,
  remoteFilesListing,
  remoteFilesListRequest,
  remoteFilesReadContent,
  remoteFilesReadRequest,
  remoteFilesSearchRequest,
  remoteFilesSearchResult,
  type RemoteFilesAuthorizationRequest,
  type RemoteFilesDownloadCancelRequest,
  type RemoteFilesDownloadChunk,
  type RemoteFilesDownloadNextRequest,
  type RemoteFilesDownloadStartRequest,
  type RemoteFilesFailureCode,
  type RemoteFilesListRequest,
  type RemoteFilesReadRequest,
  type RemoteFilesSearchRequest,
} from '../remote/files-contract.ts'
import { checkRemotePath } from '../remote/manifest.ts'
import { installedAuthority } from './installed-authority.ts'
import { recheckLiveSession, resolveRootLiveSession, rootOriginOf } from './root-gate.ts'

export const discoveryRequest = remoteFilesAuthorizationRequest.pick({ sessionId: true }).strict()

const identity = remoteFilesAuthorizationRequest.shape
const discoveryView = z.object({
  primaryRoot: z.string().min(1),
  mode: z.literal('read-only'),
  status: z.object({ state: z.literal('ready') }).strict(),
  endpoints: z.tuple([z.object({
    environmentId: identity.environmentId,
    rootId: identity.rootId,
    path: z.string().refine(path => {
      try {
        checkRemotePath(path)
        return true
      } catch {
        return false
      }
    }),
    platform: z.enum(['linux', 'darwin']),
    state: z.literal('registered'),
    actions: z.tuple([z.literal('read')]),
    transfers: z.tuple([]),
    capabilities: z.object({
      read: z.literal(true), write: z.literal(false), exec: z.literal(false),
      receive: z.literal(false), send: z.literal(false),
    }).strict(),
    browseAuthorization: identity.authorization,
    search: z.literal(REMOTE_FILES_SEARCH_TRANSPORT).optional(),
  }).strict()]),
}).strict()

export const MANAGED_REMOTE_FILES_ENDPOINTS = [
  REMOTE_FILES_LIST,
  REMOTE_FILES_READ,
  REMOTE_FILES_SEARCH,
  REMOTE_FILES_DOWNLOAD_START,
  REMOTE_FILES_DOWNLOAD_NEXT,
  REMOTE_FILES_DOWNLOAD_CANCEL,
  REMOTE_FILES_AUTHORIZATION_WAIT,
] as const

/**
 * The certified remote callbacks the trusted assembly hands this panel. Only
 * an origin provenance ref, the decoded wire request and the request budget
 * cross this boundary — never a grant, Admission, scope or path spelling the
 * panel fabricated. `current()` is the source's own liveness; a source that
 * stopped serving makes every request refuse, it is never replaced by the
 * compatibility Registry.
 */
export type ManagedRemoteFiles = Readonly<{
  current(): boolean
  metadataCurrent?(budget: Budget): boolean
  discover?(origin: OriginRef, request: { sessionId: string }, budget: Budget): Promise<Result<unknown>>
  list(origin: OriginRef, request: RemoteFilesListRequest, budget: Budget): Promise<Result<unknown>>
  read(origin: OriginRef, request: RemoteFilesReadRequest, budget: Budget): Promise<Result<unknown>>
  search(origin: OriginRef, request: RemoteFilesSearchRequest, budget: Budget): Promise<Result<unknown>>
  downloadStart(origin: OriginRef, request: RemoteFilesDownloadStartRequest, budget: Budget): Promise<Result<unknown>>
  downloadNext(origin: OriginRef, request: RemoteFilesDownloadNextRequest, budget: Budget): Promise<Result<unknown>>
  downloadCancel(origin: OriginRef, request: RemoteFilesDownloadCancelRequest, budget: Budget): Promise<Result<unknown>>
  authorizationWait(origin: OriginRef, request: RemoteFilesAuthorizationRequest, budget: Budget): Promise<Result<unknown>>
}>

type Began = Readonly<{
  origin: OriginRef
  budget: Budget
  source: ManagedRemoteFiles
  sessionCwd: string
  refusal(): RemoteFilesFailureCode | undefined
}>

const requestBudget = (deadlineMs: number, signal?: AbortSignal) => {
  const deadline = performance.now() + deadlineMs
  const timer = AbortSignal.timeout(deadlineMs)
  const merged = AbortSignal.any(signal === undefined ? [timer] : [timer, signal])
  const budget = Object.freeze({ signal: merged, deadlineMonoMs: deadline })
  // Capture before the source can react. The timer and monotonic deadline
  // can lead one another, and the caller controls its own abort reason.
  let cause: 'timeout' | 'cancelled' | undefined
  const capture = () => {
    if (merged.aborted) cause ??= timer.aborted || !(performance.now() < deadline) ? 'timeout' : 'cancelled'
  }
  if (merged.aborted) capture()
  else merged.addEventListener('abort', capture)
  return {
    budget,
    interruption: () => cause ?? (performance.now() < deadline ? undefined : 'timeout'),
    dispose: () => merged.removeEventListener('abort', capture),
  }
}

const badRequest = (message: string): ConnectionRpcHandlerResult => ({
  ok: false,
  error: { code: 'panel/bad-request', message, details: {} },
})

const failure = (code: RemoteFilesFailureCode): ConnectionRpcHandlerResult => ({
  ok: false,
  error: {
    code,
    message: REMOTE_FILES_FAILURES[code].message,
    details: { retryable: REMOTE_FILES_FAILURES[code].retryable },
  },
})

/** Only fixed-vocabulary codes may reach the wire; anything else degrades. */
const mapped = (code: string): RemoteFilesFailureCode =>
  Object.hasOwn(REMOTE_FILES_FAILURES, code) ? code as RemoteFilesFailureCode : 'provider-unavailable'

/** A reply is a Result or it is a refusal: non-Result values and malformed
 * failures normalize to `undefined`, and the normalized copy can be re-read
 * after the source let go of the object it resolved. */
const asResult = (value: unknown): Result<unknown> | undefined => {
  if (typeof value !== 'object' || value === null) return undefined
  const replied = value as { ok?: unknown; value?: unknown; error?: { code?: unknown } | null }
  const status = replied.ok
  if (status === true) return ok(replied.value)
  if (status !== false) return undefined
  const error = replied.error
  if (typeof error !== 'object' || error === null) return undefined
  const code = error.code
  return typeof code === 'string' ? fail(code, '') : undefined
}

const bytesFrame = (value: { bytes: Uint8Array }): ConnectionRpcHandlerResult => {
  const { bytes, ...metadata } = value
  return { ok: true, value: { ...metadata, bytes: null }, attachments: [{ path: ['bytes'], bytes }] }
}

export function createManagedRemotePanel(ctx: Context, source?: ManagedRemoteFiles) {
  const startup = installedAuthority(ctx)
  const host = startup?.host
  if (!startup || !host) throw new Error('multi-root remote files: supervised Host is unavailable')
  const owner = startup
  const peer = host
  const connected = host.captureConnection()

  const mounted = () =>
    (owner.management as Readonly<{ remoteFiles?: unknown }> | undefined)?.remoteFiles === panel

  /**
   * One request: resolve the request's own session into the original live
   * Session and its provenance OriginRef — never a clone, a stored ref, or a
   * ref minted for another session — then bind the original budget and the
   * validity predicate every later await must re-prove before delivery.
   */
  function begin(sessionId: string, control: ReturnType<typeof requestBudget>): Result<Began> {
    const { budget, interruption } = control
    const current = (candidate: ManagedRemoteFiles) => {
      try {
        return candidate.current()
      } catch {
        return false
      }
    }
    if (!mounted() || source === undefined || !current(source)) {
      return fail('provider-unavailable', 'the managed remote files source is not mounted')
    }
    const origin = rootOriginOf(ctx, sessionId)
    if (!origin.ok) return fail('session-unavailable', 'the session is not live or has no resolvable workspace')
    const live = resolveRootLiveSession(ctx, origin.value)
    if (!live.ok) return fail('session-unavailable', 'the session is not live or has no resolvable workspace')
    const bound = source
    // Classify each observation once. A transient failure may disappear on a second read.
    const refusal = (): RemoteFilesFailureCode | undefined => {
      const available = mounted() && installedAuthority(ctx) === owner && !owner.retired &&
        owner.host === peer && peer.businessReady && connected() && current(bound)
      const liveSession = available && recheckLiveSession(ctx, live.value).ok
      const stopped = interruption()
      if (stopped !== undefined) return stopped
      if (!available) return 'provider-unavailable'
      return liveSession ? undefined : 'session-unavailable'
    }
    return ok({ origin: origin.value, budget, source: bound, sessionCwd: live.value.sessionCwd, refusal })
  }

  /**
   * Shared strict frame for every endpoint: mount/session/budget before the
   * call, the same checks again after each await, the reply re-validated
   * against the frozen wire shape — a malformed or oversized reply can never
   * pose as the answer, and a reply that outlived its request is refused.
   */
  async function serve<Req extends { sessionId: string }, Res>(
    request: Req,
    deadlineMs: number,
    signal: AbortSignal | undefined,
    call: (source: ManagedRemoteFiles, origin: OriginRef, request: Req, budget: Budget) => Promise<Result<unknown>>,
    schema: z.ZodType<Res>,
    invalid: RemoteFilesFailureCode,
    extra: ((request: Req, value: Res, sessionCwd: string) => boolean) | undefined,
    frame: (value: Res) => ConnectionRpcHandlerResult,
    metadata = false,
  ): Promise<ConnectionRpcHandlerResult> {
    const control = requestBudget(deadlineMs, signal)
    const { budget } = control
    try {
      const began = begin(request.sessionId, control)
      if (!began.ok) return failure(mapped(began.error.code))
      const { origin, source: bound, refusal } = began.value
      let reason = refusal()
      if (reason !== undefined) return failure(reason)
      let result: Result<unknown> | undefined
      try {
        result = asResult(await call(bound, origin, request, budget))
      } catch {
        result = undefined
      }
      reason = refusal()
      if (reason !== undefined) return failure(reason)
      if (result === undefined) return failure('provider-unavailable')
      if (!result.ok) return failure(mapped(result.error.code))
      // Schema validation can itself read a throwing property of the reply.
      let checked: ReturnType<typeof schema.safeParse>
      try {
        checked = schema.safeParse(result.value)
      } catch {
        return failure(refusal() ?? 'provider-unavailable')
      }
      if (!checked.success || (extra !== undefined && !extra(request, checked.data, began.value.sessionCwd))) return failure(invalid)
      reason = refusal()
      if (reason !== undefined) return failure(reason)
      if (metadata) {
        try {
          if (bound.metadataCurrent?.(budget) !== true) return failure('provider-unavailable')
        } catch { return failure('provider-unavailable') }
      }
      return frame(checked.data)
    } finally {
      control.dispose()
    }
  }

  const pass = (value: unknown): ConnectionRpcHandlerResult => ({ ok: true, value })

  const panel = Object.freeze({
    async dispatch(endpoint: string, payload: unknown, signal?: AbortSignal): Promise<ConnectionRpcHandlerResult> {
      switch (endpoint) {
        case 'remotes': {
          const parsed = discoveryRequest.safeParse(payload)
          if (!parsed.success) return badRequest('invalid remotes request')
          return await serve(parsed.data, REMOTE_FILES_LIMITS.deadlineMs, signal,
            async (bound, origin, request, budget) =>
              typeof bound.discover === 'function' && typeof bound.authorizationWait === 'function'
                ? bound.discover(origin, request, budget)
                : fail('provider-unavailable', 'remote discovery unavailable'),
            discoveryView, 'provider-unavailable', (_request, view, cwd) => view.primaryRoot === cwd, pass, true)
        }
        case REMOTE_FILES_LIST: {
          const parsed = remoteFilesListRequest.safeParse(payload)
          if (!parsed.success) return badRequest('invalid remoteFiles.list request')
          return await serve(parsed.data, REMOTE_FILES_LIMITS.deadlineMs, signal,
            (bound, origin, request, budget) => bound.list(origin, request, budget),
            remoteFilesListing, 'invalid-listing', undefined, pass)
        }
        case REMOTE_FILES_READ: {
          const parsed = remoteFilesReadRequest.safeParse(payload)
          if (!parsed.success) return badRequest('invalid remoteFiles.read request')
          return await serve(parsed.data, REMOTE_FILE_PREVIEW_LIMITS.deadlineMs, signal,
            (bound, origin, request, budget) => bound.read(origin, request, budget),
            remoteFilesReadContent, 'invalid-content', undefined, bytesFrame)
        }
        case REMOTE_FILES_SEARCH: {
          const parsed = remoteFilesSearchRequest.safeParse(payload)
          if (!parsed.success) return badRequest('invalid remoteFiles.search request')
          return await serve(parsed.data, REMOTE_FILES_SEARCH_LIMITS.deadlineMs, signal,
            (bound, origin, request, budget) => bound.search(origin, request, budget),
            remoteFilesSearchResult, 'invalid-search', undefined, pass)
        }
        case REMOTE_FILES_DOWNLOAD_START: {
          const parsed = remoteFilesDownloadStartRequest.safeParse(payload)
          if (!parsed.success) return badRequest('invalid remoteFiles.downloadStart request')
          return await serve(parsed.data, REMOTE_FILES_DOWNLOAD_LIMITS.deadlineMs, signal,
            (bound, origin, request, budget) => bound.downloadStart(origin, request, budget),
            remoteFilesDownloadStartResult, 'invalid-download', undefined, pass)
        }
        case REMOTE_FILES_DOWNLOAD_NEXT: {
          const parsed = remoteFilesDownloadNextRequest.safeParse(payload)
          if (!parsed.success) return badRequest('invalid remoteFiles.downloadNext request')
          // One pull answers with exactly one bounded frame at the requested
          // offset — a whole file can never pose as a frame on this wire.
          // The asked offset is snapshotted before the source call: the
          // decoded request may pass through source hands, but the frame is
          // always judged against the wire value, never a mutated object.
          const expectedOffset = parsed.data.offset
          return await serve(parsed.data, REMOTE_FILES_DOWNLOAD_LIMITS.idleMs, signal,
            (bound, origin, request, budget) => bound.downloadNext(origin, request, budget),
            remoteFilesDownloadChunk, 'invalid-download',
            (_request: RemoteFilesDownloadNextRequest, chunk: RemoteFilesDownloadChunk) => chunk.offset === expectedOffset,
            bytesFrame)
        }
        case REMOTE_FILES_DOWNLOAD_CANCEL: {
          const parsed = remoteFilesDownloadCancelRequest.safeParse(payload)
          if (!parsed.success) return badRequest('invalid remoteFiles.downloadCancel request')
          return await serve(parsed.data, REMOTE_FILES_DOWNLOAD_LIMITS.idleMs, signal,
            (bound, origin, request, budget) => bound.downloadCancel(origin, request, budget),
            remoteFilesDownloadCancelResult, 'invalid-download', undefined, pass)
        }
        case REMOTE_FILES_AUTHORIZATION_WAIT: {
          const parsed = remoteFilesAuthorizationRequest.safeParse(payload)
          if (!parsed.success) return badRequest('invalid remotes.waitForAuthorizationChange request')
          return await serve(parsed.data, REMOTE_FILES_LIMITS.waitLeaseMs + REMOTE_FILES_LIMITS.waitAdmissionMs, signal,
            (bound, origin, request, budget) => bound.authorizationWait(origin, request, budget),
            remoteFilesAuthorizationAnswer, 'provider-unavailable', undefined, pass, true)
        }
        default:
          return badRequest('unsupported remote files endpoint')
      }
    },
  })
  return panel
}

export type ManagedRemotePanel = ReturnType<typeof createManagedRemotePanel>
