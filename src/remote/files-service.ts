/**
 * The `remoteFiles.list` service (ADR-0052 P3): the only code path that turns a
 * browser's "show me this registered remote root" into SFTP directory I/O.
 *
 * The security model is deliberately narrow: a listing runs ONLY when the
 * deployment binding carries `directoryListing: 'stable-path'` — the
 * operator's assertion that no untrusted remote process can swap workspace or
 * ancestor directories while the Host browses. Path canonicalization alone
 * cannot defeat an ABA symlink swap on SFTP, so the opt-in is the boundary;
 * without it every request fails `capability-unsupported` before any I/O.
 * Helper transports may carry object-target grants for exec/copy, but browsing
 * never interprets that object identity as a path grant: it is admitted only
 * when the same opted-in binding also passed registration's independent SFTP
 * path probe, and every listing re-probes the canonical path on its owned
 * SFTP channel.
 *
 * Concurrency: at most {@link REMOTE_FILES_LIMITS.concurrent} listings are
 * active; a fifth request fails `resource-budget` immediately — there is no
 * queue. A claimed slot is held until the work actually unwinds. Every
 * listing runs under one 12s wall deadline that includes admission.
 *
 * Fail-closed by construction: the browser's opaque `authorization` must
 * equal the hash of the live epoch, grant incarnation, binding digest and
 * environment digest — computed twice, before AND after the network I/O — and
 * the service cancels in-flight work only when THIS endpoint's admission
 * stops matching; an unrelated registry write never aborts a listing.
 */
import { createHash, randomUUID, type Hash } from 'node:crypto'
import { RemoteAdmissionError, type RemoteEndpointRef } from './contract.ts'
import { remoteFilesAuthorization } from './files-authorization.ts'
import {
  RemoteFilesError,
  remoteFilesDownloadCancelRequest,
  remoteFilesDownloadNextRequest,
  remoteFilesDownloadStartRequest,
  remoteFilesReadRequest,
  remoteFilesSearchRequest,
  REMOTE_FILE_PREVIEW_LIMITS,
  REMOTE_FILES_DOWNLOAD_LIMITS,
  REMOTE_FILES_LIMITS,
  REMOTE_FILES_SEARCH_LIMITS,
  type RemoteFilesAuthorizationRequest,
  type RemoteFilesDownloadCancelRequest,
  type RemoteFilesDownloadCancelResult,
  type RemoteFilesDownloadChunk,
  type RemoteFilesDownloadNextRequest,
  type RemoteFilesDownloadStartRequest,
  type RemoteFilesDownloadStartResult,
  type RemoteFilesFailureCode,
  type RemoteFilesListRequest,
  type RemoteFilesListing,
  type RemoteFilesReadContent,
  type RemoteFilesReadRequest,
  type RemoteFilesSearchRequest,
  type RemoteFilesSearchResult,
} from './files-contract.ts'
import { searchRemoteWorkspace } from './files-search.ts'
import { bindingDigest, environmentDigest, type DeploymentManifest, type RemoteBinding } from './manifest.ts'
import { SftpClient, SftpConnectionLost, SftpInvalidContent, SftpStatusError, SSH_FX_NO_SUCH_FILE, SSH_FX_PERMISSION_DENIED } from './sftp.ts'
import { SshEnvironmentError, type SftpEnvironment } from './ssh-environment.ts'
import { primaryKey } from '../roots.ts'

export { remoteFilesAuthorization } from './files-authorization.ts'

/** The registry surface the service needs — satisfied by MultiRootRegistry. */
export interface RemoteFilesRegistry {
  remoteManifest: DeploymentManifest | undefined
  withRemoteFilesRead<T>(sessionId: string, endpoint: RemoteEndpointRef, body: (operation: {
    readonly identity: {
      readonly primaryRoot: string
      readonly authorityEpoch: string | undefined
    }
    readonly endpoints: readonly {
      readonly environmentId: string
      readonly rootId: string
      readonly displayPath: string
      readonly verifiedTarget: { readonly kind: 'object' | 'path'; readonly value: string } | null
      readonly bindingDigest: string | null
      readonly environmentDigest: string | null
      readonly incarnation?: string
      readonly localRoot: unknown
    }[]
  }) => T | Promise<T>): Promise<T>
  onRemoteChange(listener: () => void): () => void
}

/** The connection surface the service needs — satisfied by SshEnvironmentManager. */
export interface RemoteFilesManager {
  readonly deployment: DeploymentManifest
  /**
   * The host's SSH capability verdict (`SshEnvironmentManager.capability`):
   * a manager that lost its gate may not advertise browse support. Absent
   * on test doubles, which then count as ungated.
   */
  readonly capability?: { readonly eligible: boolean } | undefined
  readonly filesAvailable?: boolean
  openFilesSftp(environmentId: string, signal: AbortSignal, expectedDigest: string): Promise<SftpEnvironment & { live(): boolean }>
}

/** The immutable grant facts extracted inside one admission callback. */
interface AdmittedGrant {
  readonly path: string
  readonly environmentDigest: string
  readonly token: string
}

/**
 * One outstanding pull on a transfer (ADR-0054 P4): the client's awaited
 * `downloadNext`. Exactly one exists at a time — no queue, no prefetch; the
 * Host answers it only after the bytes were verified into the hash sequence.
 */
interface DownloadPull {
  readonly offset: number
  readonly reply: PromiseWithResolvers<RemoteFilesDownloadChunk>
}

/** The bounded per-transfer state inside {@link RemoteFilesService.downloads}. */
interface DownloadTransfer {
  readonly transferId: string
  readonly request: RemoteFilesDownloadStartRequest
  readonly controller: AbortController
  readonly ready: PromiseWithResolvers<RemoteFilesDownloadStartResult>
  readonly deadline: ReturnType<typeof setTimeout>
  /** The pull `downloadNext` parked and the consume loop is serving. */
  pending: DownloadPull | undefined
  /** The consume loop's wait slot for the next pull. */
  waiter: PromiseWithResolvers<DownloadPull> | undefined
  /** The commit pull (offset === size), answered only after ordered cleanup. */
  finalPull: DownloadPull | undefined
  nextOffset: number
  size: number
  reads: number
  hash: Hash | undefined
  readySettled: boolean
  settled: boolean
  /** The run's revocation domain — aborted when re-admission drift kills the transfer. */
  revocation?: AbortSignal
}

/** RemoteAdmissionError code → vocabulary entry; everything else degrades. */
const ADMISSION_CODES: Record<string, RemoteFilesFailureCode> = {
  'remote-unavailable': 'provider-unavailable',
  'session-unavailable': 'session-unavailable',
  'session-policy-unavailable': 'session-unavailable',
  'local-root-unavailable': 'session-unavailable',
  'endpoint-not-registered': 'root-unregistered',
  'endpoint-revoked': 'root-unregistered',
  'endpoint-withheld': 'root-unregistered',
  'mode-denies': 'permission-denied',
  'tool-capped': 'permission-denied',
  'action-not-allowed': 'permission-denied',
  'invalid-arguments': 'invalid-request',
  'stale-epoch': 'environment-changed',
  'binding-changed': 'binding-changed',
  'config-digest-mismatch': 'environment-changed',
}

function environmentCode(code: string): RemoteFilesFailureCode {
  if (code === 'unknown-environment' || code === 'stale') return 'environment-changed'
  if (code === 'binding-changed') return 'binding-changed'
  if (code === 'remote-unavailable') return 'provider-unavailable'
  if (code === 'files-unavailable' || code === 'transfer-unavailable') return 'resource-budget'
  if (code === 'credential-isolation-unattested' || code === 'permission-denied') return 'permission-denied'
  if (code.startsWith('ssh-capability-absent') || code === 'capability-unsupported'
    || code === 'publish-unsupported' || code === 'transport-not-helper' || code === 'workspace-invalid') {
    return 'capability-unsupported'
  }
  return 'connection-failed'
}

export class RemoteFilesService {
  /** Separate pools for listings, content reads, searches and downloads (ADR-0053 P3, ADR-0054 P4/P5). */
  private readonly active = { list: 0, read: 0, search: 0, download: 0 }
  /** Live download transfers, keyed by the opaque transfer id — lookup only, never authority. */
  private readonly downloads = new Map<string, DownloadTransfer>()
  private waits = 0
  private live = true
  private readonly jobs = new Set<Promise<void>>()
  private readonly shutdown = new AbortController()

  constructor(
    private readonly registry: RemoteFilesRegistry,
    private readonly manager: RemoteFilesManager,
    private readonly logger: { debug(message: string): void; warn(message: string): void },
    /**
     * The preview flag is a LIVE gate (transport/version/mode), consulted on
     * every `supportsPreview` and every read admission — never a snapshot.
     */
    private readonly previewEnabled: () => boolean = () => false,
  ) {}

  /** Whether one binding may be browsed RIGHT NOW — the explicit opt-in and live capability gate. */
  supports(environmentId: string, binding: RemoteBinding): boolean {
    if (!this.live || typeof this.manager.openFilesSftp !== 'function') return false
    if (this.manager.filesAvailable === false || this.manager.capability?.eligible === false) return false
    return this.registry.remoteManifest?.environments.some(entry => entry.environmentId === environmentId) === true
      && binding.directoryListing === 'stable-path'
  }

  /**
   * Whether one binding may be PREVIEW-READ right now (ADR-0053 P3): the
   * browse gate plus the live preview flag, the `filePreview` opt-in and the
   * `read` action — the same triple the operation-side admission re-checks.
   */
  supportsPreview(environmentId: string, binding: RemoteBinding): boolean {
    return this.previewEnabled() && this.supports(environmentId, binding)
      && binding.filePreview === 'stable-path' && binding.actions.includes('read')
  }

  /**
   * Whether one binding may be WORKSPACE-SEARCHED right now (ADR-0054 P5):
   * the browse gate plus the same live transport/version flag the preview
   * feature carries, the `fileSearch` opt-in and the `read` action — the
   * same triple the operation-side admission re-checks.
   */
  supportsSearch(environmentId: string, binding: RemoteBinding): boolean {
    return this.previewEnabled() && this.supports(environmentId, binding)
      && binding.fileSearch === 'stable-path' && binding.actions.includes('read')
  }

  /**
   * Whether one binding may be DOWNLOADED right now (ADR-0054 P4): the
   * browse gate plus the same live transport/version flag, the `fileDownload`
   * opt-in and the `read` action — the same triple the per-pull admission
   * re-checks.
   */
  supportsDownload(environmentId: string, binding: RemoteBinding): boolean {
    return this.previewEnabled() && this.supports(environmentId, binding)
      && binding.fileDownload === 'stable-path' && binding.actions.includes('read')
  }

  /**
   * Stop admitting work, abort every in-flight listing and wait for its
   * unwind. The manager owns the physical channels; this only ends ours.
   */
  async dispose(): Promise<void> {
    if (!this.live) return
    this.live = false
    this.shutdown.abort()
    await Promise.allSettled([...this.jobs])
  }

  async list(request: RemoteFilesListRequest, callerSignal?: AbortSignal): Promise<RemoteFilesListing> {
    return await this.execute('list', request, callerSignal, async (client, admitted, signal) => {
      const target = await this.probe(client, admitted, request.relativePath, signal)
      const listing = await client.readdirBounded(target, signal)
      signal.throwIfAborted()
      // SFTP offers no fd-bound listing: the same canonical probes repeat
      // AFTER the read so a swap landing mid-listing still fails closed.
      await this.probe(client, admitted, request.relativePath, signal)
      return listing
    })
  }

  /**
   * One bounded file read (ADR-0053 P3): the same ordered-admission + owned
   * channel + post-I/O re-admission frame as {@link list}, on the separate
   * `read` pool with the preview budgets — the whole read runs on ONE owned
   * channel at pipeline depth 1.
   */
  async read(request: RemoteFilesReadRequest, callerSignal?: AbortSignal): Promise<RemoteFilesReadContent> {
    const parsed = remoteFilesReadRequest.safeParse(request)
    if (!parsed.success) throw new RemoteFilesError('invalid-request')
    return await this.execute('read', parsed.data, callerSignal, (client, admitted, signal) =>
      this.readFile(client, admitted, parsed.data.relativePath, signal))
  }

  /**
   * One bounded in-root workspace search (ADR-0054 P5): the same
   * ordered-admission + owned channel + post-I/O re-admission frame as
   * {@link list}, on the separate `search` pool with the search budgets.
   * Every absolute path assembled for I/O — including the ignore-file and
   * traversal paths the algorithm generates — is UTF-8-bound before it
   * reaches the wire.
   */
  async search(request: RemoteFilesSearchRequest, callerSignal?: AbortSignal): Promise<RemoteFilesSearchResult> {
    const parsed = remoteFilesSearchRequest.safeParse(request)
    if (!parsed.success) throw new RemoteFilesError('invalid-request')
    return await this.execute('search', { ...parsed.data, relativePath: '' }, callerSignal, (client, admitted, signal) => {
      const checkAbsolutePathBound = (relative: string): void => {
        if (Buffer.byteLength(`${admitted.path}/${relative}`, 'utf8') > REMOTE_FILES_LIMITS.absolutePathBytes) {
          throw new RemoteFilesError('invalid-request')
        }
      }
      // Raw SFTP/I/O failures are translated into RemoteFilesError codes so
      // the algorithm can classify an unreadable descendant as `incomplete`
      // while connection, identity and abort failures stay fatal.
      return searchRemoteWorkspace(parsed.data, {
        list: async relative => {
          checkAbsolutePathBound(relative)
          try {
            const dir = await this.probe(client, admitted, relative, signal)
            const listing = await client.readdirBounded(dir, signal)
            signal.throwIfAborted()
            // The same canonical probes repeat AFTER the listing — a swap
            // landing mid-listing still fails closed.
            await this.probe(client, admitted, relative, signal)
            return listing
          } catch (error) {
            throw this.translateError(error) ?? error
          }
        },
        readIgnore: async (relative, maxBytes) => {
          checkAbsolutePathBound(relative)
          try {
            return (await this.readFile(client, admitted, relative, signal, maxBytes)).bytes
          } catch (error) {
            throw this.translateError(error) ?? error
          }
        },
      }, signal)
    })
  }

  /**
   * Mint one bounded pull-rendezvous transfer (ADR-0054 P4): the request is
   * the read request verbatim — full session/environment/root/grant identity
   * plus a nonempty root-relative path. The transfer id is a random lookup
   * key ONLY: `downloadNext`/`downloadCancel` must re-send the whole minting
   * identity AND the same path before they may operate. The start answers
   * with the verified size once OPEN + FSTAT proved the target; a lost start
   * response still unwinds through the per-pull idle budget and the 120s
   * overall deadline.
   */
  async downloadStart(request: RemoteFilesDownloadStartRequest, callerSignal?: AbortSignal): Promise<RemoteFilesDownloadStartResult> {
    const parsed = remoteFilesDownloadStartRequest.safeParse(request)
    if (!parsed.success) throw new RemoteFilesError('invalid-request')
    if (!this.live) throw new RemoteFilesError('provider-unavailable')
    if (this.downloads.size >= REMOTE_FILES_DOWNLOAD_LIMITS.concurrent) throw new RemoteFilesError('resource-budget')
    if (callerSignal?.aborted) throw new RemoteFilesError('cancelled')
    const transferId = randomUUID()
    const state: DownloadTransfer = {
      transferId,
      request: parsed.data,
      controller: new AbortController(),
      ready: Promise.withResolvers<RemoteFilesDownloadStartResult>(),
      deadline: setTimeout(() => state.controller.abort(new RemoteFilesError('timeout')), REMOTE_FILES_DOWNLOAD_LIMITS.deadlineMs),
      pending: undefined,
      waiter: undefined,
      finalPull: undefined,
      nextOffset: 0,
      size: 0,
      reads: 0,
      hash: undefined,
      readySettled: false,
      settled: false,
    }
    state.deadline.unref()
    // The map entry exists BEFORE `execute` so a pull racing the start can
    // never mint a second transfer, and a lost start response still leaves
    // a state the idle budget reaps.
    this.downloads.set(transferId, state)
    const onStartAbort = (): void => {
      // The controller's abort domain is internal: the first cause reaching
      // it must be a service-minted reason, never the caller's raw reason.
      state.controller.abort(new RemoteFilesError('cancelled'))
    }
    callerSignal?.addEventListener('abort', onStartAbort, { once: true })
    const run = this.execute('download', parsed.data, state.controller.signal, (client, admitted, signal) =>
      this.runDownload(state, client, admitted, signal), state.controller.signal,
      revocation => { state.revocation = revocation })
    // Settle EVERY awaiter from the run's own terminal state — the consume
    // loop only answers pulls while it runs.
    void run.then(
      () => this.finishDownload(state, undefined),
      (error: unknown) => this.finishDownload(state, error),
    )
    try {
      const result = await state.ready.promise
      // A caller abort that landed while the file was being verified must
      // not report a minted transfer — the idle budget reaps the orphan.
      if (callerSignal?.aborted) throw new RemoteFilesError('cancelled')
      return result
    } finally {
      callerSignal?.removeEventListener('abort', onStartAbort)
    }
  }

  /**
   * Serve the next pull frame: the request must re-send the minting identity
   * AND path, the offset must be exactly `nextOffset` (the commit pull uses
   * `offset === size`), and no other pull may be in flight. An in-flight
   * request abort tears the whole transfer down — hashed bytes cannot un-
   * happen — and the handler detaches on settle.
   */
  async downloadNext(request: RemoteFilesDownloadNextRequest, callerSignal?: AbortSignal): Promise<RemoteFilesDownloadChunk> {
    const parsed = remoteFilesDownloadNextRequest.safeParse(request)
    if (!parsed.success) throw new RemoteFilesError('invalid-request')
    const data = parsed.data
    const state = this.downloads.get(data.transferId)
    if (state === undefined || state.settled) throw new RemoteFilesError('invalid-transfer')
    if (data.sessionId !== state.request.sessionId
      || data.environmentId !== state.request.environmentId
      || data.rootId !== state.request.rootId
      || data.authorization !== state.request.authorization
      || data.relativePath !== state.request.relativePath) {
      throw new RemoteFilesError('invalid-transfer')
    }
    if (data.offset !== state.nextOffset || state.pending !== undefined || state.finalPull !== undefined) {
      throw new RemoteFilesError('invalid-transfer')
    }
    // A pre-aborted caller never parks a pull nor consumes the offset —
    // same "not started" rule as a pre-aborted `downloadStart`.
    if (callerSignal?.aborted) throw new RemoteFilesError('cancelled')
    const pull: DownloadPull = { offset: data.offset, reply: Promise.withResolvers<RemoteFilesDownloadChunk>() }
    state.pending = pull
    const waiter = state.waiter
    state.waiter = undefined
    waiter?.resolve(pull)
    const onAbort = (): void => {
      // An internal first cause already recorded — the transfer controller's
      // (timeout/cancel) or the run's revocation domain's (admission drift) —
      // owns this pull's settlement: the unwind rejects it via
      // `finishDownload` with that cause. A late caller abort may not
      // overwrite `timeout` or a recorded revocation with `cancelled`; the
      // reverse order still cancels normally.
      if (state.controller.signal.aborted || state.revocation?.aborted === true) return
      pull.reply.reject(new RemoteFilesError('cancelled'))
      state.controller.abort(new RemoteFilesError('cancelled'))
    }
    callerSignal?.addEventListener('abort', onAbort, { once: true })
    try {
      return await pull.reply.promise
    } finally {
      callerSignal?.removeEventListener('abort', onAbort)
      if (state.pending === pull) state.pending = undefined
    }
  }

  /**
   * End a transfer: idempotent for an unknown id, and a known id operates
   * only when the request re-sends the whole minting identity AND path —
   * nothing is checked or mutated before that proof.
   */
  async downloadCancel(request: RemoteFilesDownloadCancelRequest, _callerSignal?: AbortSignal): Promise<RemoteFilesDownloadCancelResult> {
    const parsed = remoteFilesDownloadCancelRequest.safeParse(request)
    if (!parsed.success) throw new RemoteFilesError('invalid-request')
    const state = this.downloads.get(parsed.data.transferId)
    if (state === undefined || state.settled) return { cancelled: true }
    const data = parsed.data
    if (data.sessionId !== state.request.sessionId
      || data.environmentId !== state.request.environmentId
      || data.rootId !== state.request.rootId
      || data.authorization !== state.request.authorization
      || data.relativePath !== state.request.relativePath) {
      throw new RemoteFilesError('invalid-transfer')
    }
    state.controller.abort(new RemoteFilesError('cancelled'))
    return { cancelled: true }
  }

  /**
   * The consume side of the transfer, inside the owned-channel execution
   * frame: the initial OPEN + FSTAT (inside {@link withVerifiedFile}) mints
   * the start answer; each pull then re-admits the live grant, reads its
   * exact 256 KiB frame out of strictly bounded SFTP READs, folds it into
   * the running sha256 and answers the waiting `downloadNext`. The pull at
   * `offset === size` is returned UNANSWERED: its wire frame is resolved
   * only after the channel's ordered cleanup and the final admission.
   */
  private async runDownload(state: DownloadTransfer, client: SftpClient, admitted: AdmittedGrant, signal: AbortSignal): Promise<void> {
    await this.withVerifiedFile(client, admitted, state.request.relativePath, signal, REMOTE_FILES_DOWNLOAD_LIMITS.bytes,
      (handle, offset, length) => client.readDownload(handle, offset, length),
      async (handle, size) => {
        state.size = size
        state.hash = createHash('sha256')
        // The start answer exists only after the verified OPEN + FSTAT.
        state.readySettled = true
        state.ready.resolve({ transferId: state.transferId, size })
        while (state.nextOffset < size) {
          const pull = await this.waitForPull(state, signal)
          // Every frame re-proves the live grant — the ordered admission is
          // what stops a mid-transfer revoke from shipping more bytes.
          await this.admit(state.request, admitted.token, 'download')
          signal.throwIfAborted()
          // downloadNext validates the offset before parking the pull; a
          // drift here would mean the immutable sequence broke — never
          // answer a frame at an offset the pull did not ask for.
          if (pull.offset !== state.nextOffset) throw new RemoteFilesError('invalid-transfer')
          const want = Math.min(REMOTE_FILES_DOWNLOAD_LIMITS.blockBytes, size - state.nextOffset)
          const frame = await this.readDownloadBlock(state, client, handle, state.nextOffset, want, signal)
          // The I/O that filled the frame is done — prove the grant again
          // before the bytes join the hash and the wire.
          await this.admit(state.request, admitted.token, 'download')
          signal.throwIfAborted()
          state.hash.update(frame)
          state.nextOffset += frame.byteLength
          signal.throwIfAborted()
          pull.reply.resolve({ offset: pull.offset, done: false, bytes: new Uint8Array(frame) })
          // `pending` stays occupied until the reply is out — a racing pull
          // is refused, never queued or double-served.
          state.pending = undefined
        }
        // The commit pull is returned UNANSWERED: its wire frame resolves
        // only after the channel's ordered cleanup and the final admission
        // — `finishDownload` owns that ordering.
        state.finalPull = await this.waitForPull(state, signal)
        // The commit pull arrived — prove the grant once more before the
        // trailing EOF + recheck I/O commits the transfer.
        await this.admit(state.request, admitted.token, 'download')
        signal.throwIfAborted()
        return state.finalPull
      })
  }

  /**
   * Wait for one pull — the consume loop's rendezvous with `downloadNext`.
   * An idle window with no pull aborts the transfer `timeout`-coded; the
   * caller's signal rejection and the timer are both detached in `finally`.
   */
  private waitForPull(state: DownloadTransfer, signal: AbortSignal): Promise<DownloadPull> {
    if (state.pending !== undefined) return Promise.resolve(state.pending)
    const waiter = Promise.withResolvers<DownloadPull>()
    state.waiter = waiter
    const idle = setTimeout(() => state.controller.abort(new RemoteFilesError('timeout')), REMOTE_FILES_DOWNLOAD_LIMITS.idleMs)
    idle.unref()
    const onAbort = (): void => {
      waiter.reject(signal.reason instanceof Error ? signal.reason : new RemoteFilesError('cancelled'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    return waiter.promise.finally(() => {
      clearTimeout(idle)
      signal.removeEventListener('abort', onAbort)
      if (state.waiter === waiter) state.waiter = undefined
    })
  }

  /**
   * One exact wire frame: `length` bytes out of strictly bounded sequential
   * SFTP READs — each bounded by the preview block size because a server may
   * refuse or cap a larger single READ — concatenated ONLY into the one
   * 256 KiB frame buffer, never a whole-file host buffer. EOF before the
   * count is `file-changed`; the read-request cap is `invalid-download`.
   */
  private async readDownloadBlock(state: DownloadTransfer, client: SftpClient, handle: Buffer, offset: number, length: number, signal: AbortSignal): Promise<Uint8Array> {
    const frame = new Uint8Array(length)
    for (let filled = 0; filled < length;) {
      signal.throwIfAborted()
      // `>=` reserves the final request slot for the trailing EOF probe:
      // data READs stop at 512 of the 513-request budget.
      if (++state.reads >= REMOTE_FILES_DOWNLOAD_LIMITS.maxReadRequests) throw new RemoteFilesError('invalid-download')
      const want = Math.min(REMOTE_FILE_PREVIEW_LIMITS.blockBytes, length - filled)
      const chunk = await client.readDownload(handle, offset + filled, want)
      signal.throwIfAborted()
      if (chunk === undefined) throw new RemoteFilesError('file-changed')
      if (chunk.byteLength < 1 || chunk.byteLength > want) throw new RemoteFilesError('invalid-download')
      frame.set(chunk, filled)
      filled += chunk.byteLength
    }
    return frame
  }

  /** Settle every awaiter from the run's terminal state and forget the transfer. */
  private finishDownload(state: DownloadTransfer, error: unknown): void {
    if (state.settled) return
    state.settled = true
    clearTimeout(state.deadline)
    this.downloads.delete(state.transferId)
    const failure = error === undefined ? undefined
      : (this.translateError(error) ?? new RemoteFilesError('connection-failed'))
    if (!state.readySettled) {
      state.readySettled = true
      state.ready.reject(failure ?? new RemoteFilesError('connection-failed'))
    }
    if (failure === undefined) {
      // Ordered cleanup finished: the commit frame answers LAST, after the
      // channel close and the final ordered admission inside `execute`.
      const final = state.finalPull ?? state.pending
      if (final !== undefined) {
        final.reply.resolve({
          offset: state.size, done: true, bytes: new Uint8Array(0),
          sha256: state.hash?.digest('hex') ?? '',
        })
      }
    } else {
      state.pending?.reply.reject(failure)
      state.finalPull?.reply.reject(failure)
    }
    state.pending = undefined
    state.finalPull = undefined
    state.waiter?.reject(failure ?? new RemoteFilesError('connection-failed'))
    state.waiter = undefined
  }

  /**
   * The shared execution frame for `list`, `read`, `search` and `download`
   * (ADR-0053 P3, ADR-0054 P4/P5): per-purpose
   * slot pool and deadline, the abort race, and the owned-lifecycle contract —
   * a claimed slot is held until the work actually unwinds, never when the
   * race merely returned early.
   */
  private async execute<T>(
    purpose: 'list' | 'read' | 'search' | 'download',
    request: RemoteFilesListRequest,
    callerSignal: AbortSignal | undefined,
    consume: (client: SftpClient, admitted: AdmittedGrant, signal: AbortSignal) => Promise<T>,
    internalAbort?: AbortSignal,
    exposeStateAbort?: (signal: AbortSignal) => void,
  ): Promise<T> {
    const limits = purpose === 'read' ? REMOTE_FILE_PREVIEW_LIMITS
      : purpose === 'search' ? REMOTE_FILES_SEARCH_LIMITS
        : purpose === 'download' ? REMOTE_FILES_DOWNLOAD_LIMITS : REMOTE_FILES_LIMITS
    if (!this.live) throw new RemoteFilesError('provider-unavailable')
    // 0 waiting: a request that cannot start immediately never queues.
    if (this.active[purpose] >= limits.concurrent) throw new RemoteFilesError('resource-budget')
    const deadline = new AbortController()
    const stateAbort = new AbortController()
    // The download transfer records this domain so a parked pull's caller
    // abort defers to an already-recorded revocation instead of overwriting it.
    exposeStateAbort?.(stateAbort.signal)
    const signal = AbortSignal.any(
      callerSignal === undefined
        ? [this.shutdown.signal, deadline.signal, stateAbort.signal]
        : [this.shutdown.signal, deadline.signal, stateAbort.signal, callerSignal],
    )
    // The abort race: a backend operation that ignores the signal still
    // loses the operation; the owned channel is closed by run's own listener.
    const aborted = Promise.withResolvers<never>()
    const onAbort = (): void => {
      aborted.reject(signal.reason instanceof Error ? signal.reason : new RemoteFilesError('cancelled'))
    }
    // A pre-aborted request never claims a slot nor reaches admission.
    if (signal.aborted) throw this.normalize(signal.reason, deadline, stateAbort, callerSignal, internalAbort)
    this.active[purpose]++
    const job = Promise.withResolvers<void>()
    this.jobs.add(job.promise)
    const timer = setTimeout(() => deadline.abort(), limits.deadlineMs)
    timer.unref()
    try {
      signal.addEventListener('abort', onAbort, { once: true })
      const run = this.run(request, signal, stateAbort, callerSignal, deadline, purpose, consume, internalAbort).finally(() => {
        // The slot, job record and timer are released only when the task
        // ACTUALLY unwound — never when the race merely returned early.
        clearTimeout(timer)
        this.active[purpose]--
        this.jobs.delete(job.promise)
        job.resolve()
      })
      try {
        const value = await Promise.race([run, aborted.promise])
        // A cancellation landing between the last I/O and now must not
        // report success.
        signal.throwIfAborted()
        return value
      } catch (error) {
        throw this.normalize(error, deadline, stateAbort, callerSignal, internalAbort)
      }
    } finally {
      // The race already consumed any abort; removing the listener keeps a
      // late abort from rejecting a promise nobody awaits.
      signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * One authorization lease (ADR-0052 P4): an authenticated metadata wait on
   * the grant's live identity — NOT a filesystem watch. It resolves only when
   * the 15s window expires AFTER a final admission still matches; any drift in
   * this endpoint's hashed identity rejects with the same fixed vocabulary a
   * listing would report, so the browser retires the tree instead of drawing a
   * stale one. There is no SSH probing, no file data, and no auto-relist —
   * only the control plane answers, and the lease ends on caller abort,
   * disconnect, service unmount or the cap.
   */
  async waitForAuthorizationChange(request: RemoteFilesAuthorizationRequest, callerSignal?: AbortSignal): Promise<void> {
    if (!this.live) throw new RemoteFilesError('provider-unavailable')
    // 0 waiting, and independent of the listing pool.
    if (this.waits >= REMOTE_FILES_LIMITS.waitConcurrent) throw new RemoteFilesError('resource-budget')
    const stateAbort = new AbortController()
    const signal = AbortSignal.any(
      callerSignal === undefined
        ? [this.shutdown.signal, stateAbort.signal]
        : [this.shutdown.signal, stateAbort.signal, callerSignal],
    )
    const aborted = Promise.withResolvers<never>()
    const onAbort = (): void => {
      aborted.reject(signal.reason instanceof Error ? signal.reason : new RemoteFilesError('cancelled'))
    }
    // A pre-aborted lease never claims a slot nor reaches admission.
    if (signal.aborted) throw this.normalize(signal.reason, undefined, stateAbort, callerSignal)
    this.waits++
    const job = Promise.withResolvers<void>()
    this.jobs.add(job.promise)
    try {
      signal.addEventListener('abort', onAbort, { once: true })
      const run = this.wait(request, signal, stateAbort).finally(() => {
        // The lease slot is released only when the body actually unwinds.
        this.waits--
        this.jobs.delete(job.promise)
        job.resolve()
      })
      try {
        await Promise.race([run, aborted.promise])
        signal.throwIfAborted()
      } catch (error) {
        throw this.normalize(error, undefined, stateAbort, callerSignal)
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * One lease end to end: the change listener installs BEFORE the first
   * admission (a drift between them cannot slip), notifications coalesce
   * through a dirty flag while one re-admission is pending, and the lease
   * timer's answer requires a final matching admission. Every admission is
   * bounded by {@link REMOTE_FILES_LIMITS.waitAdmissionMs} so an ordered-owner
   * stall — an expired session, a stuck manifest read — cannot outlive the
   * lease.
   */
  private async wait(request: RemoteFilesAuthorizationRequest, signal: AbortSignal, stateAbort: AbortController): Promise<void> {
    signal.throwIfAborted()
    // Every engine task this lease started — tracked so the caller's slot
    // stays claimed until the LAST underlying admission actually settles:
    // a cancelled race does not free the budget while the ordered registry
    // call still runs, so cancel+resubmit can never bypass the cap.
    const pending = new Set<Promise<AdmittedGrant>>()
    // At most one admission engine call runs per lease at a time: a
    // recheck for the SAME token reuses the in-flight admission instead of
    // stacking another ordered call behind it.
    let inFlight: { readonly token: string | undefined; readonly promise: Promise<AdmittedGrant> } | undefined
    const admitBounded = async (expectedToken?: string): Promise<AdmittedGrant> => {
      // A dead lease never starts the timer nor the ordered engine call.
      signal.throwIfAborted()
      const bound = new AbortController()
      const timer = setTimeout(() => bound.abort(new RemoteFilesError('timeout')), REMOTE_FILES_LIMITS.waitAdmissionMs)
      timer.unref()
      const combined = AbortSignal.any([signal, bound.signal])
      const failed = Promise.withResolvers<never>()
      const onAbort = (): void => {
        failed.reject(combined.reason instanceof Error ? combined.reason : new RemoteFilesError('timeout'))
      }
      try {
        // Checked BEFORE launching: an aborted lease creates no engine task.
        combined.throwIfAborted()
        let admission: Promise<AdmittedGrant> | undefined
        if (inFlight !== undefined && inFlight.token === expectedToken) {
          admission = inFlight.promise
        } else {
          const created = this.admit(request, expectedToken).finally(() => {
            pending.delete(created)
            if (inFlight?.promise === created) inFlight = undefined
          })
          admission = created
          pending.add(created)
          inFlight = { token: expectedToken, promise: created }
        }
        combined.addEventListener('abort', onAbort, { once: true })
        // An abort landing between creation and listener registration is
        // still honored — the engine task stays tracked in `pending` and is
        // drained by the lease's own finally.
        combined.throwIfAborted()
        return await Promise.race([admission, failed.promise])
      } finally {
        clearTimeout(timer)
        combined.removeEventListener('abort', onAbort)
      }
    }
    let done = false
    let dirty = false
    let rechecking: Promise<void> | undefined
    let admitted: AdmittedGrant | undefined
    const unsubscribe = this.registry.onRemoteChange(() => {
      if (done) return
      if (rechecking !== undefined) { dirty = true; return }
      rechecking = (async () => {
        try {
          do {
            dirty = false
            await admitBounded(admitted?.token)
          } while (dirty && !done)
        } catch (error: unknown) {
          if (!done) stateAbort.abort(error)
        } finally {
          rechecking = undefined
        }
      })()
    })
    try {
      admitted = await admitBounded()
      await new Promise<void>((resolve, reject) => {
        const bail = (): void => {
          clearTimeout(timer)
          reject(signal.reason instanceof Error ? signal.reason : new RemoteFilesError('cancelled'))
        }
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', bail)
          resolve()
        }, REMOTE_FILES_LIMITS.waitLeaseMs)
        timer.unref()
        if (signal.aborted) bail()
        else signal.addEventListener('abort', bail, { once: true })
      })
      // A lease may only answer "unchanged" after a FINAL admission still
      // matches — never a blind timer success. The expiry sequence is
      // deliberate: stop accepting notifications, let any in-flight re-
      // admission unwind, then require a NEW ordered admission — a pending
      // recheck that ordered BEFORE a newer revoke must never stand in for
      // the final proof.
      done = true
      unsubscribe()
      if (rechecking !== undefined) await rechecking
      signal.throwIfAborted()
      inFlight = undefined
      await admitBounded(admitted.token)
      signal.throwIfAborted()
    } catch (error) {
      // Wake the caller's race BEFORE draining engine tasks — but only for
      // a real coded failure: a reason that is merely the abort artifact
      // (caller/shutdown cancellation already fired, and it wins) changes
      // nothing and would pollute normalization.
      if (!signal.aborted && !stateAbort.signal.aborted
        && (error instanceof RemoteFilesError || error instanceof RemoteAdmissionError)) {
        stateAbort.abort(error)
      }
      throw error
    } finally {
      done = true
      unsubscribe()
      await Promise.allSettled([...pending])
    }
  }

  /**
   * One operation end to end: admit → verify → owned channel → consume
   * (list probes + bounded READDIR, or the read pipeline) → re-admit → value.
   * Network I/O always happens OUTSIDE the registry's ordered admission. The
   * re-admission listener subscribes BEFORE the first admission — a drift
   * landing between admit and subscribe cannot slip; while one re-admission
   * is in flight, further notifications coalesce into the dirty flag and
   * drain in a do-loop — never a second pending admit.
   */
  private async run<T>(
    request: RemoteFilesListRequest,
    signal: AbortSignal,
    stateAbort: AbortController,
    callerSignal: AbortSignal | undefined,
    deadline: AbortController,
    purpose: 'list' | 'read' | 'search' | 'download',
    consume: (client: SftpClient, admitted: AdmittedGrant, signal: AbortSignal) => Promise<T>,
    internalAbort?: AbortSignal,
  ): Promise<T> {
    signal.throwIfAborted()
    // Cancel only when THIS endpoint's facts stop matching; an unrelated
    // registry write re-admits cleanly and the operation continues.
    let done = false
    let dirty = false
    let rechecking: Promise<void> | undefined
    let admitted: AdmittedGrant | undefined
    const recheck = (): void => {
      if (done) return
      // Before the first admission there is no token to re-prove: the
      // notification is remembered and replayed as soon as one lands.
      if (admitted === undefined || rechecking !== undefined) { dirty = true; return }
      const token = admitted.token
      rechecking = (async () => {
        try {
          do {
            dirty = false
            await this.admit(request, token, purpose)
          } while (dirty && !done)
        } catch (error: unknown) {
          if (!done) stateAbort.abort(error)
        } finally {
          rechecking = undefined
        }
      })()
    }
    const unsubscribe = this.registry.onRemoteChange(recheck)
    let env: (SftpEnvironment & { live(): boolean }) | undefined
    // envReady gates the close promise so an abort landing while
    // openFilesSftp is still pending still disposes the late-arriving
    // channel rather than closing "nothing".
    const envReady = Promise.withResolvers<void>()
    let closing: Promise<void> | undefined
    const closeOwned = (): Promise<void> => closing ??= envReady.promise.then(async () => {
      // Exactly-once, and only ever OUR channel: env.dispose is idempotent
      // and the shared/transfer sessions are different manager records.
      if (env === undefined) return
      await env.dispose().catch(() => {
        this.logger.warn('multi-root remote: files channel cleanup failed')
      })
    })
    try {
      const close = (): void => { void closeOwned() }
      signal.addEventListener('abort', close, { once: true })
      try {
        admitted = await this.admit(request, undefined, purpose)
        // A notification admitted while the first admission ran must be
        // re-proved now — the initial admit cannot speak for the drift.
        if (dirty) {
          recheck()
          if (rechecking !== undefined) await rechecking
        }
        signal.throwIfAborted()
        // The computed absolute lookup path is bounded BEFORE the channel
        // opens: binding root + '/' + relative must fit `absolutePathBytes`
        // — the manifest bound each piece separately, so the assembly is
        // refused here, without spending an SFTP open on it.
        if (Buffer.byteLength(`${admitted.path}/${request.relativePath}`, 'utf8') > REMOTE_FILES_LIMITS.absolutePathBytes) {
          throw new RemoteFilesError('invalid-request')
        }
        env = await this.manager.openFilesSftp(request.environmentId, signal, admitted.environmentDigest)
          .then(acquired => {
            // Assign BEFORE resolving envReady so a close racing the open
            // always sees the channel it must dispose.
            env = acquired
            envReady.resolve()
            return acquired
          }, (error: unknown) => {
            envReady.resolve()
            throw this.normalize(error, deadline, stateAbort, callerSignal, internalAbort)
          })
        // The open may have resolved after the abort fired: the listener
        // already scheduled disposal; never proceed on a dead signal.
        signal.throwIfAborted()
        const value = await consume(env.client, admitted, signal)
        signal.throwIfAborted()
        if (!env.live()) throw new RemoteFilesError('connection-lost')
        // A read cannot publish bytes while a revoke may still be in flight
        // behind an unfinished dispose: the owned channel is closed BEFORE
        // the final admission (idempotent with the finally's cleanup), with
        // the recheck listener still attached for the duration of the close.
        // The handle itself is already closed strictly inside consume.
        if (purpose !== 'list') {
          await closeOwned()
          signal.throwIfAborted()
        }
        // Finish in the authorization lease's order: stop taking newer
        // notifications, drain the recheck already admitted into the dirty
        // loop, then require a NEW ordered admission. A recheck that ordered
        // before a newer revoke can never stand in for the final proof.
        done = true
        unsubscribe()
        if (rechecking !== undefined) await rechecking
        signal.throwIfAborted()
        await this.admit(request, admitted.token, purpose)
        signal.throwIfAborted()
        // The read already proved liveness before its intentional close;
        // only the listing still checks the channel is live here.
        if (purpose === 'list' && !env.live()) throw new RemoteFilesError('connection-lost')
        return value
      } finally {
        done = true
        signal.removeEventListener('abort', close)
        // A throw BEFORE the open settled leaves envReady pending; resolve
        // it so a close scheduled during the wait cannot deadlock.
        envReady.resolve()
        await closeOwned()
      }
    } finally {
      unsubscribe()
      // A notification already admitted into the dirty-loop is part of this
      // operation's ordered work. Drain it before `run` settles: the caller
      // may still win the cancellation race early, but the slot and the
      // service-dispose barrier never release ahead of the registry request.
      if (rechecking !== undefined) await rechecking
    }
  }

  /**
   * One ordered admission: re-binds the session, re-checks the grant's live
   * digests and the opt-in, and returns ONLY the immutable facts the network
   * phase needs. With `expectedToken` this is the re-admission: any drift in
   * the hashed identity fails the operation before its bytes are trusted.
   * `purpose: 'read'` additionally requires the live preview flag and the
   * binding's `filePreview` opt-in — enforced here, on every admission, not
   * only at the surface (ADR-0053 P3).
   */
  private async admit(
    request: { readonly sessionId: string; readonly environmentId: string; readonly rootId: string; readonly authorization: string },
    expectedToken?: string,
    purpose: 'list' | 'read' | 'search' | 'download' = 'list',
  ): Promise<AdmittedGrant> {
    return await this.registry.withRemoteFilesRead(
      request.sessionId,
      { environmentId: request.environmentId, rootId: request.rootId },
      operation => {
        const endpoint = operation.endpoints.find(
          entry => entry.environmentId === request.environmentId && entry.rootId === request.rootId,
        )
        if (endpoint === undefined || endpoint.localRoot !== null) throw new RemoteFilesError('root-unregistered')
        const epoch = operation.identity.authorityEpoch
        if (epoch === undefined || endpoint.incarnation === undefined
          || endpoint.bindingDigest === null || endpoint.environmentDigest === null) {
          throw new RemoteFilesError('root-identity-changed')
        }
        if (endpoint.verifiedTarget === null) throw new RemoteFilesError('root-identity-changed')
        const token = remoteFilesAuthorization(epoch, endpoint.incarnation, endpoint.bindingDigest, endpoint.environmentDigest)
        if (request.authorization !== token || (expectedToken !== undefined && token !== expectedToken)) {
          throw new RemoteFilesError('binding-changed')
        }
        const deployment = this.manager.deployment
        const environment = deployment.environments.find(entry => entry.environmentId === request.environmentId)
        const binding = deployment.bindings.find(entry => entry.environmentId === request.environmentId
          && entry.rootId === request.rootId && primaryKey(entry.primary) === operation.identity.primaryRoot)
        if (environment === undefined || environmentDigest(environment) !== endpoint.environmentDigest) {
          throw new RemoteFilesError('environment-changed')
        }
        if (binding === undefined || bindingDigest(environment, binding) !== endpoint.bindingDigest
          || endpoint.displayPath !== binding.path) {
          throw new RemoteFilesError('binding-changed')
        }
        // SFTP registrations are path-targeted and must still name the same
        // path. Helper registrations stay object-targeted for exec/copy; the
        // opt-in's separate SFTP path probe is what authorizes browse-only
        // listing, never the object identity domain.
        if (endpoint.verifiedTarget.kind === 'path' && endpoint.verifiedTarget.value !== binding.path) {
          throw new RemoteFilesError('root-identity-changed')
        }
        if (endpoint.verifiedTarget.kind === 'object' && environment.transport !== 'helper') {
          throw new RemoteFilesError('root-identity-changed')
        }
        // Same gate `supports` announces: a manager that lost eligibility
        // (Helper-less channel gone, broker demoted) may not announce a
        // matching token — listings AND authorization waits fail identically.
        // Manager-shaped fixtures without `capability` stay admitted.
        if (binding.directoryListing !== 'stable-path' || this.manager.capability?.eligible === false || this.manager.filesAvailable === false) {
          throw new RemoteFilesError('capability-unsupported')
        }
        // The preview gate is enforced AT THE OPERATION, not only where the
        // view advertises it: a forged or stale request hits the same wall.
        if (purpose === 'read') {
          if (!this.previewEnabled()) throw new RemoteFilesError('capability-unsupported')
          if (binding.filePreview !== 'stable-path' || !binding.actions.includes('read')) {
            throw new RemoteFilesError('preview-not-authorized')
          }
        }
        // The search gate is likewise enforced AT THE OPERATION: the live
        // transport/version flag plus the `fileSearch` opt-in on every
        // admission — a non-invalidating refusal, since search loss must
        // never tear down the browsed tree (ADR-0054 P5).
        if (purpose === 'search') {
          if (!this.previewEnabled()) throw new RemoteFilesError('capability-unsupported')
          if (binding.fileSearch !== 'stable-path' || !binding.actions.includes('read')) {
            throw new RemoteFilesError('search-not-authorized')
          }
        }
        // The download gate (ADR-0054 P4): the live transport/version flag
        // plus the `fileDownload` opt-in on every admission — including the
        // re-admission before each frame pull. Non-invalidating: losing the
        // flag never tears the browsed tree down.
        if (purpose === 'download') {
          if (!this.previewEnabled()) throw new RemoteFilesError('capability-unsupported')
          if (binding.fileDownload !== 'stable-path' || !binding.actions.includes('read')) {
            throw new RemoteFilesError('download-not-authorized')
          }
        }
        return { path: binding.path, environmentDigest: endpoint.environmentDigest, token }
      },
    )
  }

  /**
   * The canonical-path probes, built by appending validated segments with '/'
   * — never a host path API. The root's `realpath` must return the declared
   * path verbatim (else `root-identity-changed`); every ancestor must be a
   * real directory, never a symlink; the target's `realpath` must equal the
   * assembled path (else `path-escapes-root`). Runs before AND after the
   * bounded listing.
   */
  private async probe(client: SftpClient, admitted: AdmittedGrant, relativePath: string, signal: AbortSignal): Promise<string> {
    // The root's own lstat runs BEFORE realpath: a root swapped for a
    // symlink is refused outright, never followed.
    const rootKind = await this.kindOf(client, admitted.path, true)
    if (rootKind !== 'directory') throw new RemoteFilesError('root-identity-changed')
    signal.throwIfAborted()
    const real = await client.realpath(admitted.path).catch((error: unknown) => { throw this.probeError(error, true) })
    if (real !== admitted.path) throw new RemoteFilesError('root-identity-changed')
    const segments = relativePath === '' ? [] : relativePath.split('/')
    let target = admitted.path
    for (let i = 0; i < segments.length; i++) {
      signal.throwIfAborted()
      target = `${target === '/' ? '' : target}/${segments[i]}`
      // lstat BEFORE realpath on the target as well: a swapped-in symlink
      // fails closed instead of being resolved.
      const kind = await this.kindOf(client, target, false)
      if (kind === 'symlink') throw new RemoteFilesError('path-escapes-root')
      if (kind !== 'directory') throw new RemoteFilesError('not-directory')
      if (i === segments.length - 1) {
        const realTarget = await client.realpath(target).catch((error: unknown) => { throw this.probeError(error, false) })
        if (realTarget !== target) throw new RemoteFilesError('path-escapes-root')
      }
    }
    signal.throwIfAborted()
    return target
  }

  /**
   * The read pipeline (ADR-0053 P3) — all on the caller's ONE owned channel,
   * pipeline depth 1, no filesystem or temp fallback: canonical parent probe
   * (reusing the listing's root/ancestor assertions), LSTAT + realpath on the
   * target, strict read-only OPEN, FSTAT, serial bounded READs ending in an
   * exact EOF probe, FSTAT and path probes again before publication, then a
   * strict CLOSE while the channel is still live. Post-open anomalies are
   * `file-changed`, never a re-run of the first-pass vocabulary.
   */
  private async readFile(client: SftpClient, admitted: AdmittedGrant, relativePath: string, signal: AbortSignal,
    maxBytes: number = REMOTE_FILE_PREVIEW_LIMITS.bytes): Promise<RemoteFilesReadContent> {
    const verified = await this.withVerifiedFile(client, admitted, relativePath, signal, maxBytes,
      (handle, offset, length) => client.readPreview(handle, offset, length),
      async (handle, size) => {
        const bytes = new Uint8Array(size)
        for (let offset = 0, requests = 0; offset < bytes.byteLength;) {
          signal.throwIfAborted()
          if (++requests >= REMOTE_FILE_PREVIEW_LIMITS.maxReadRequests) throw new RemoteFilesError('invalid-content')
          const length = Math.min(bytes.byteLength - offset, REMOTE_FILE_PREVIEW_LIMITS.blockBytes)
          const chunk = await client.readPreview(handle, offset, length)
          signal.throwIfAborted()
          if (chunk === undefined) throw new RemoteFilesError('file-changed')
          if (chunk.byteLength < 1 || chunk.byteLength > length) throw new RemoteFilesError('invalid-content')
          bytes.set(chunk, offset)
          offset += chunk.byteLength
        }
        return bytes
      })
    return {
      kind: 'file', size: verified.size, complete: true,
      ...(verified.mtime === undefined ? {} : { modifiedAt: verified.mtime }), bytes: verified.value,
    }
  }

  /**
   * The verified-file frame both `readFile` and the download transfer share:
   * canonical parent probe (reusing the listing's root/ancestor assertions),
   * LSTAT + realpath on the target, strict read-only OPEN, FSTAT, the
   * caller's `consume`, an exact trailing EOF probe, FSTAT and path probes
   * again before publication, then a strict CLOSE while the channel is
   * still live. Post-open anomalies are `file-changed`, never a re-run of
   * the first-pass vocabulary.
   */
  private async withVerifiedFile<T>(
    client: SftpClient, admitted: AdmittedGrant, relativePath: string, signal: AbortSignal,
    maxBytes: number,
    read: (handle: Buffer, offset: number, length: number) => Promise<Buffer | undefined>,
    consume: (handle: Buffer, size: number, signal: AbortSignal) => Promise<T>,
  ): Promise<{ size: number; mtime?: number; value: T }> {
    const slash = relativePath.lastIndexOf('/')
    const parent = slash < 0 ? '' : relativePath.slice(0, slash)
    const name = relativePath.slice(slash + 1)
    // The parent directory is probed with the full listing assertions
    // (canonical root, real dirs, realpath equality); the file operand keeps
    // '/'-joining only — no host path API.
    type SftpAttrs = Awaited<ReturnType<SftpClient['lstat']>>
    const checkFileAttrs = (attrs: SftpAttrs, post: boolean): { readonly size: number; readonly mtime?: number } => {
      // A non-regular FSTAT answer is drift the contract refuses, never a
      // readable file — no READ may be served for it either way.
      if (((attrs.permissions ?? 0) & 0o170000) !== 0o100000) {
        throw new RemoteFilesError(post ? 'file-changed' : 'not-regular-file')
      }
      // Flags outside the v3 bit set (size|owner|perms|times|extended) or a
      // missing size are a response the contract cannot interpret.
      if ((attrs.flags & 0x7ffffff0) !== 0 || attrs.size === undefined || !Number.isSafeInteger(attrs.size) || attrs.size < 0) {
        throw new RemoteFilesError('invalid-content')
      }
      if (attrs.size > maxBytes) {
        if (post) throw new RemoteFilesError('file-changed')
        throw new RemoteFilesError('file-too-large')
      }
      return { size: attrs.size, ...(attrs.mtime === undefined ? {} : { mtime: attrs.mtime }) }
    }
    // File-operand failures: a missing target is file-not-found BEFORE the
    // open and file-changed after; permission stays permission-denied;
    // everything coded or carrier-shaped passes through.
    const fileError = (error: unknown, post: boolean): Error => {
      if (error instanceof RemoteFilesError || error instanceof SftpConnectionLost || error instanceof SftpInvalidContent) return error
      if (error instanceof SftpStatusError) {
        if (error.code === SSH_FX_PERMISSION_DENIED) return new RemoteFilesError('permission-denied')
        if (error.code === SSH_FX_NO_SUCH_FILE) return new RemoteFilesError(post ? 'file-changed' : 'file-not-found')
        return new RemoteFilesError('connection-failed')
      }
      return error as Error
    }
    const targetAttrs = async (post: boolean): Promise<{ readonly target: string; readonly size: number; readonly mtime?: number }> => {
      signal.throwIfAborted()
      // EVERY pass re-proves the canonical root and the ancestor chain: a
      // mid-read ancestor swap is refused even while the target's own
      // lstat/realpath still answer plausibly. The file operand itself keeps
      // '/'-joining only — no host path API.
      const parentPath = await this.probe(client, admitted, parent, signal)
      const target = `${parentPath === '/' ? '' : parentPath}/${name}`
      let attrs: SftpAttrs
      try {
        attrs = await client.lstat(target)
      } catch (error: unknown) {
        throw fileError(error, post)
      }
      signal.throwIfAborted()
      const kind = (attrs.permissions ?? 0) & 0o170000
      // A symlinked target is refused BEFORE realpath — never followed.
      if (kind === 0o120000) throw new RemoteFilesError('path-escapes-root')
      if (kind !== 0o100000) {
        if (post) throw new RemoteFilesError('file-changed')
        throw new RemoteFilesError('not-regular-file')
      }
      const real = await client.realpath(target).catch((error: unknown) => { throw fileError(error, post) })
      signal.throwIfAborted()
      if (real !== target) throw new RemoteFilesError('path-escapes-root')
      return { target, ...checkFileAttrs(attrs, post) }
    }
    const compare = (a: { readonly size: number; readonly mtime?: number }, b: { readonly size: number; readonly mtime?: number }): void => {
      if (a.size !== b.size || a.mtime !== b.mtime) throw new RemoteFilesError('file-changed')
    }

    const before = await targetAttrs(false)
    signal.throwIfAborted()
    const handle = await client.openPreview(before.target).catch((error: unknown) => { throw fileError(error, false) })
    let succeeded = false
    try {
      signal.throwIfAborted()
      const opened = checkFileAttrs(await client.fstatPreview(handle).catch((error: unknown) => { throw fileError(error, true) }), true)
      compare(before, opened)
      const value = await consume(handle, opened.size, signal)
      signal.throwIfAborted()
      if (await read(handle, opened.size, 1) !== undefined) throw new RemoteFilesError('file-changed')
      signal.throwIfAborted()
      compare(opened, checkFileAttrs(await client.fstatPreview(handle).catch((error: unknown) => { throw fileError(error, true) }), true))
      compare(opened, await targetAttrs(true))
      signal.throwIfAborted()
      succeeded = true
      return { size: opened.size, ...(opened.mtime === undefined ? {} : { mtime: opened.mtime }), value }
    } finally {
      if (!signal.aborted) {
        if (succeeded) await client.closePreview(handle)
        else await client.closePreview(handle).catch(() => {})
      }
    }
  }

  private async kindOf(client: SftpClient, path: string, root: boolean): Promise<'directory' | 'symlink' | 'other'> {
    const attrs = await client.lstat(path).catch((error: unknown) => { throw this.probeError(error, root) })
    const kind = (attrs.permissions ?? 0) & 0o170000
    return kind === 0o040000 ? 'directory' : kind === 0o120000 ? 'symlink' : 'other'
  }

  /** Path-probe failures: root failures are identity; descendants keep the distinct vocabulary. */
  private probeError(error: unknown, root: boolean): Error {
    if (error instanceof RemoteFilesError || error instanceof SftpConnectionLost) return error
    if (error instanceof SftpStatusError) {
      if (error.code === SSH_FX_PERMISSION_DENIED) return new RemoteFilesError('permission-denied')
      if (root) return new RemoteFilesError('root-identity-changed')
      if (error.code === SSH_FX_NO_SUCH_FILE) return new RemoteFilesError('directory-not-found')
      return new RemoteFilesError('connection-failed')
    }
    return root ? new RemoteFilesError('root-identity-changed') : error as Error
  }

  /** Everything leaving this service is a vocabulary entry — never raw error text. */
  private normalize(error: unknown, deadline: AbortController | undefined, stateAbort: AbortController, callerSignal: AbortSignal | undefined, internalAbort?: AbortSignal): RemoteFilesError {
    // Abort-state checks come FIRST: an abort racing a coded failure reports
    // the abort's own classification, not whichever error landed alongside.
    if (stateAbort.signal.aborted) {
      const reason: unknown = stateAbort.signal.reason
      if (reason instanceof RemoteFilesError) return reason
      // An admission rejection carries its own code — do not collapse it
      // into a root-identity failure.
      if (reason instanceof RemoteAdmissionError) {
        return new RemoteFilesError(ADMISSION_CODES[reason.code] ?? 'provider-unavailable')
      }
      return new RemoteFilesError('root-identity-changed')
    }
    // An abort domain this service mints (the download transfer controller)
    // reports ITS typed reason — timeout vs cancelled stays distinguishable.
    // External callers never reach it: every forwarder aborts the controller
    // with a service-minted `cancelled`, so an arbitrary caller reason can
    // never rewrite this classification.
    if (internalAbort?.aborted && internalAbort.reason instanceof RemoteFilesError) return internalAbort.reason
    if (callerSignal?.aborted) return new RemoteFilesError('cancelled')
    if (deadline?.signal.aborted === true) return new RemoteFilesError('timeout')
    if (this.shutdown.signal.aborted || !this.live) return new RemoteFilesError('provider-unavailable')
    return this.translateError(error) ?? new RemoteFilesError('connection-failed')
  }

  /**
   * The error-type half of {@link normalize} — everything that is not an
   * abort/timeout/shutdown outcome — reused by the search callbacks so an
   * in-descendant SFTP failure arrives at the algorithm as the same
   * RemoteFilesError vocabulary `list`/`read` would surface.
   */
  private translateError(error: unknown): RemoteFilesError | undefined {
    if (error instanceof RemoteFilesError) return error
    if (error instanceof RemoteAdmissionError) return new RemoteFilesError(ADMISSION_CODES[error.code] ?? 'provider-unavailable')
    if (error instanceof SftpStatusError) {
      if (error.message === 'invalid-listing') return new RemoteFilesError('invalid-listing')
      if (error.code === SSH_FX_NO_SUCH_FILE) return new RemoteFilesError('directory-not-found')
      if (error.code === SSH_FX_PERMISSION_DENIED) return new RemoteFilesError('permission-denied')
      return new RemoteFilesError('connection-failed')
    }
    if (error instanceof SftpInvalidContent) return new RemoteFilesError('invalid-content')
    if (error instanceof SftpConnectionLost) return new RemoteFilesError('connection-lost')
    if (error instanceof SshEnvironmentError) return new RemoteFilesError(environmentCode(error.code))
    return undefined
  }
}
