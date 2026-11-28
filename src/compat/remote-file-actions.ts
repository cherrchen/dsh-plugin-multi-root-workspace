/**
 * Structural probe for the host's `fileActions` service (ADR-0054 P4): the
 * native save/download handoff the remote row menu's "Download file" action
 * finishes through. The service exists on current Web and Desktop
 * compositions but is not injected by name, so every use site re-probes the
 * live instance — a trimmed composition answers `undefined` and the menu
 * simply omits the row instead of faking a path write.
 *
 * The probe verifies `canSaveAs` and `save` are callable on the CURRENT
 * object; nothing about the global environment or a sibling version leaks
 * into the call. `source.read` is the only byte channel: the Blob it hands
 * out was already integrity-verified before the handoff, and the callback
 * re-checks the operation's still-live owner+signal just before resolving.
 * `url` is a non-network sentinel (`about:blank`) — the native side must
 * never fetch; there is no downloads-URL server and no host-local path on
 * the wire.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/compat/remote-file-actions
 */

/** The verified source object `fileActions.save` consumes. */
export interface RemoteFileSaveSource {
  /** A non-network sentinel; native code reads bytes via `read` only. */
  readonly url: string
  /** The sanitized basename offered to the native save dialog. */
  readonly name: string
  readonly mediaType: string
  /**
   * Hand the ALREADY integrity-verified bytes to the native save pipeline.
   * The caller's signal is re-checked inside the implementation just before
   * the Blob resolves — a cancelled transfer never publishes content.
   */
  read(signal: AbortSignal): Promise<Blob>
}

/** The outcome the native handoff reports. */
export interface RemoteFileSaveResult {
  /**
   * `saved` — Desktop saveAs confirmed (native dialog owns overwrite);
   * `requested` — a Web download was handed to the browser (it reports the
   * request, not persistence); `cancelled` — the user declined the dialog.
   */
  readonly status: 'saved' | 'requested' | 'cancelled'
}

/** The `fileActions` service slice this plugin consumes (structural). */
export interface RemoteFileActions {
  /** `saveAs` capability — the Web answers false and uses `download` mode. */
  readonly canSaveAs: boolean
  save(source: RemoteFileSaveSource, mode: 'saveAs' | 'download'): Promise<RemoteFileSaveResult>
}

/**
 * Probe the live `fileActions` service.
 * @param get - the client context's service lookup (`scope.get`).
 * @returns the verified service slice, or `undefined` on a trimmed host.
 */
export function remoteFileActions(get: (name: string) => unknown): RemoteFileActions | undefined {
  const candidate = get('fileActions') as {
    canSaveAs?: unknown
    save?: unknown
  } | null | undefined
  if (candidate === null || candidate === undefined || typeof candidate !== 'object') return undefined
  if (typeof candidate.canSaveAs !== 'boolean' || typeof candidate.save !== 'function') return undefined
  return candidate as RemoteFileActions
}
