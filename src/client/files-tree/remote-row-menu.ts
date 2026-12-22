/**
 * The SSH root's row context menus (ADR-0054 P2): a dedicated
 * `'mrfw-remote-file'` contribution on the host's context-menu registry,
 * bound per row through the same `useContextMenu` trigger binder the local
 * seat uses.
 *
 * The captured target carries ONLY the structured remote reference —
 * session, environment, root, the opaque grant token, and the root-relative
 * path — never an absolute path or a resource URI. At resolve time the
 * contribution re-derives the server-advertised root path from the live
 * `RemotesView` (the plain GET remotes view, no SSH channel): the copied
 * path exists only while the endpoint is still registered under the exact
 * grant the row was captured for.
 *
 * Lifetimes mirror the native resolver: the row's owner signal is captured
 * with the target; a superseded resolution supplies no actions, an owner
 * abort closes only the occurrence bound to this exact target, and every
 * action re-checks the owner, the registration, and the current Session —
 * never the resolution signal, which the host's registry aborts before it
 * runs a selected action.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/client/files-tree/remote-row-menu
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import {
  REMOTE_FILE_DOWNLOAD_TRANSPORT,
  REMOTE_FILE_PREVIEW_TRANSPORT,
  validRemoteRelativePath,
} from '../../remote/files-contract.ts'
import { remoteFileActions, type RemoteFileActions } from '../../compat/remote-file-actions.ts'
import type { RemotesClient } from '../remotes-client.ts'
import { filesPreviewDestinationAvailable } from '@dsh-plugin-multi-root-workspace/distribution/client'
import { RemoteFilesError } from '../../remote/files-contract.ts'
import type { RemoteFilesClient } from '../remote-files-client.ts'
import type { RemoteDownloadToastSource } from './download-toast.tsx'
import type { Translate } from '../WorkspaceFoldersAction.tsx'
import type { SshFilesIdentity } from '../file-preview/authorization.ts'
import {
  belongsTo,
  type WorkspaceFilesProvider,
  type WorkspaceResourceRef,
} from './provider.ts'
import {
  filesMenuBindings,
  type FilesMenuHook,
  type FilesMenuTriggerProps,
  type FilesRowKind,
  type RemoteFilesMenuTarget,
} from './context-menu.ts'

/** The contribution's registered target kind. */
const REMOTE_MENU_KIND = 'mrfw-remote-file' as const
type RemoteMenuValue = RemoteFilesMenuTarget['value']

/** One menu action the host draws; resolved per open occurrence. */
interface RemoteMenuAction {
  readonly id: string
  readonly label: string
  readonly icon?: { readonly key: string }
  readonly failureLabel?: string
  readonly run?: () => void | Promise<void>
}

/** The contribution object the host's registry keeps. */
interface RemoteMenuContribution {
  readonly id: string
  readonly target: string
  readonly order: number
  readonly resolve: (value: RemoteMenuValue, signal: AbortSignal) => Promise<readonly RemoteMenuAction[]>
}

/** The `contextMenus` service slice this contribution needs (structural). */
interface RemoteMenuService {
  /** The currently open occurrence; `value` is the target's own value object. */
  readonly active?: { readonly getSnapshot: () => { readonly value?: unknown } | null }
  register(contribution: RemoteMenuContribution): () => void
  close(): void
  notify(text: string, success?: boolean): void
}

/** The `ctx` members workspace-menu relies on, plus `get` for the service. */
interface ClientCtx {
  inject(
    names: readonly string[],
    callback: (scope: {
      get(key: string): unknown
      effect(callback: () => (() => void) | undefined, label: string): void
    }) => void,
  ): void
}

/** What one captured row keeps behind its target value. */
interface CapturedRow {
  readonly identity: SshFilesIdentity
  readonly resource: WorkspaceResourceRef
  readonly kind: FilesRowKind
  /** The owning surface's lifetime — the tree bucket the row was drawn in. */
  readonly owner: AbortSignal
  readonly preview: WorkspaceFilesProvider['preview']
}

/**
 * The shared remote menu binder `resolveProvider` and the preview Folder
 * call: returns the provider's `rowMenu` port, or `undefined` when this
 * host cannot bind menus at all.
 */
export type RemoteRowMenuBinder = (
  hook: FilesMenuHook | undefined,
  identity: SshFilesIdentity,
  preview?: WorkspaceFilesProvider['preview'],
) => WorkspaceFilesProvider['rowMenu']

export interface RemoteRowMenuDeps {
  /** The `remotes` REST client — proof of the current grant, GET only. */
  readonly remotes: RemotesClient
  /** The current Session — a parked session's menu supplies nothing. */
  readonly currentSession: () => string | undefined
  /** The plugin dictionary. */
  readonly t: Translate
  /**
   * The remote-files channel client (ADR-0054 P4); its optional `download`
   * member is what the menu's save row calls. Absent on browsing-only
   * fixtures — the row is then never emitted.
   */
  readonly remoteFiles?: Pick<RemoteFilesClient, 'download'> | undefined
  /**
   * The `shell.overlay` download notice the action reports progress,
   * settle and the armed cancel affordance through. Absent keeps the menu
   * row working — progress then rides on the transient `notify` alone.
   */
  readonly toast?: RemoteDownloadToastSource | undefined
}

/**
 * A POSIX remote basename offered to the native save dialog: Windows's
 * forbidden characters (`/\?%*:|"<>` and controls) are stripped, trailing
 * dots and spaces trimmed, and an empty result falls back to a neutral
 * name. Unicode and the extension are preserved.
 */
function downloadName(relativePath: string): string {
  const base = relativePath.slice(relativePath.lastIndexOf('/') + 1)
  // oxlint-disable-next-line eslint/no-control-regex -- the basename deliberately strips control characters before a native save dialog sees it.
  const cleaned = base.replace(/[/\\?%*:|"<>\u0000-\u001f]/g, '').replace(/[. ]+$/, '')
  if (cleaned === '') return 'download'
  // Windows reserved device names are refused by the native save dialog for
  // ANY extension (`CON.txt` is `CON`) — an upfront underscore keeps the
  // name and the extension intact.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/iu.test(cleaned)) return `_${cleaned}`
  return cleaned
}

/** Whether this runtime can verify the transfer's sha256 — required to offer the row. */
const canDigest = (): boolean =>
  typeof crypto !== 'undefined' && typeof crypto.subtle?.digest === 'function'

/**
 * Install the `'mrfw-remote-file'` contribution and return the binder that
 * turns a remote provider identity into row trigger props.
 * @param ctx - the plugin client context.
 * @param deps - the remotes client, the session source, and the dictionary.
 * @returns the shared binder, or `undefined` without a client context.
 */
export function installRemoteRowMenus(ctx: ClientContext, deps: RemoteRowMenuDeps): RemoteRowMenuBinder | undefined {
  const clientCtx = ctx as unknown as ClientCtx
  if (typeof clientCtx.inject !== 'function') return undefined

  /** The live registration; `undefined` before the effect runs and after teardown. */
  let registration: {
    readonly service: RemoteMenuService
    /** The live service lookup — `fileActions` is re-probed on it at resolve AND before the handoff, never snapshot. */
    readonly get: (key: string) => unknown
    /** Aborted when the registration dies — combined into every in-flight transfer's signal. */
    readonly owner: AbortController
  } | undefined
  /** Row state behind each target value — keyed by object, never by spelling. */
  const captured = new WeakMap<RemoteMenuValue, CapturedRow>()
  /** Transfers in flight, capped at the owner's 2 with NO wait — a third menu open omits the row. */
  let downloadsInFlight = 0
  /** Sequence key so a repeated notice restarts the overlay banner. */
  let noticeSeq = 0

  /**
   * The menu actions for one open occurrence: prove the grant against the
   * live remotes view, then offer the preview routes the port supports and
   * the absolute-path copy — nothing else.
   */
  const resolve = async (value: RemoteMenuValue, signal: AbortSignal): Promise<readonly RemoteMenuAction[]> => {
    const row = captured.get(value)
    // Per-registration object equality, not just service identity: a
    // registration torn down and reinstalled on the SAME service must never
    // revive a resolve or an action minted under the dead one.
    const reg = registration
    if (row === undefined || reg === undefined) return []
    const service = reg.service
    // The run guards use the OWNER, the registration, and the session — the
    // resolution signal dies before the host runs a selected action.
    const live = (): boolean =>
      registration === reg
      && !row.owner.aborted
      && deps.currentSession() === row.identity.sessionId
    if (!live() || signal.aborted) return []
    // An owner abort while this occurrence is open closes THAT menu only —
    // `active` may already name another row's target, which stays open.
    const closeOnAbort = (): void => {
      const snapshot = service.active?.getSnapshot()
      if (snapshot !== null && snapshot !== undefined && snapshot.value === value) service.close()
    }
    row.owner.addEventListener('abort', closeOnAbort, { once: true })
    signal.addEventListener('abort', () => { row.owner.removeEventListener('abort', closeOnAbort) }, { once: true })

    // The absolute path exists only while the endpoint is still registered
    // under the exact grant the row was captured for — a rebound root, a
    // revoked token, or a read-less capability answers no actions at all.
    let absolute: string | undefined
    let previewLive = false
    let downloadLive = false
    try {
      const view = await deps.remotes.list(
        row.identity.sessionId,
        AbortSignal.any([signal, row.owner, AbortSignal.timeout(3000)]),
      )
      const endpoint = view.endpoints.find(item =>
        item.environmentId === value.environmentId
        && item.rootId === value.rootId
        && item.state === 'registered'
        && item.capabilities.read === true
        && item.browseAuthorization === value.authorization)
      if (endpoint !== undefined) {
        absolute = value.relativePath === ''
          ? endpoint.path
          : `${endpoint.path === '/' ? '' : endpoint.path}/${value.relativePath}`
        // Sidebar/float are emitted only while the FRESH endpoint still
        // advertises the preview transport — a hint drop since the row was
        // drawn leaves the copy action alone.
        previewLive = endpoint.preview === REMOTE_FILE_PREVIEW_TRANSPORT
        // Download is likewise re-proved on the FRESH endpoint: a hint drop
        // since the row was drawn drops only this action.
        downloadLive = endpoint.download === REMOTE_FILE_DOWNLOAD_TRANSPORT
      }
    } catch {
      absolute = undefined
    }
    if (absolute === undefined || !live() || signal.aborted) return []

    const t = deps.t
    const actions: RemoteMenuAction[] = []
    if (row.kind === 'file' && row.preview !== undefined && previewLive) {
      const preview = row.preview
      if (filesPreviewDestinationAvailable(preview, row.resource, 'sidebar')) {
        actions.push({
          id: 'sidebar',
          icon: { key: 'open-in-app.sidebar' },
          label: t('remoteFiles.menu.sidebar'),
          run: () => { if (live()) preview.open(row.resource, { destination: 'sidebar' }) },
        })
      }
      if (filesPreviewDestinationAvailable(preview, row.resource, 'float')) {
        actions.push({
          id: 'float',
          icon: { key: 'open-in-app.float' },
          label: t('remoteFiles.menu.float'),
          run: () => { if (live()) preview.open(row.resource, { destination: 'float' }) },
        })
      }
    }
    const copied = absolute
    actions.push({
      id: 'copyPath',
      icon: { key: 'open-in-app.copy' },
      label: t(row.kind === 'directory' ? 'remoteFiles.menu.copyFolder' : 'remoteFiles.menu.copyFile'),
      failureLabel: t('remoteFiles.menu.copyFailed'),
      run: async () => {
        if (!live()) return
        await navigator.clipboard.writeText(copied)
        if (!live()) return
        service.notify(t('remoteFiles.menu.copied'), true)
      },
    })
    // The save/download row sits after copyPath and only ever on file rows:
    // it needs the fresh endpoint's download hint, the client's `download`
    // method, a `fileActions` service probed on THIS registration's live
    // lookup at resolve time, sha256 support, and one of the owner's two
    // in-flight slots.
    const download = deps.remoteFiles?.download
    const currentFileActions = (): RemoteFileActions | undefined => remoteFileActions(reg.get)
    const fileActions = currentFileActions()
    if (row.kind === 'file' && downloadLive && download !== undefined
      && fileActions !== undefined && canDigest() && downloadsInFlight < 2) {
      const name = downloadName(value.relativePath)
      // The label and icon follow the native handoff the row will actually
      // take: saveAs on Desktop, download on Web.
      const saveAs = fileActions.canSaveAs
      actions.push({
        id: 'download',
        icon: { key: saveAs ? 'file-actions.save' : 'file-actions.download' },
        label: saveAs ? t('remoteFiles.menu.saveAs') : t('remoteFiles.menu.download'),
        failureLabel: t('remoteFiles.menu.downloadFailed'),
        run: async () => {
          if (!live() || downloadsInFlight >= 2) return
          downloadsInFlight++
          const seq = ++noticeSeq
          const cancel = new AbortController()
          // The transfer's lifetime: the row's owner, the registration's
          // owner, the toast's Cancel affordance, and the client-side 120s
          // budget the Host mirrors.
          const signal = AbortSignal.any([row.owner, reg.owner.signal, cancel.signal, AbortSignal.timeout(120_000)])
          const toast = deps.toast
          toast?.arm(seq, () => cancel.abort())
          toast?.show({ seq, name, received: 0, total: 0, status: 'running' })
          // A failure is announced exactly once: on the overlay when it
          // exists, on the transient notify only as the fallback.
          let settled = false
          const fail = (): void => {
            settled = true
            if (toast !== undefined) toast.show({ seq, name, received: 0, total: 0, status: 'failed' })
            else service.notify(t('remoteFiles.menu.downloadFailed'), false)
          }
          try {
            const blob = await download({
              sessionId: value.sessionId,
              environmentId: value.environmentId,
              rootId: value.rootId,
              authorization: value.authorization,
              relativePath: value.relativePath,
            }, signal, (received, total) => {
              toast?.show({ seq, name, received, total, status: 'running' })
            })
            if (blob === undefined || !live() || signal.aborted) return
            // Independent revalidation AFTER the last verified frame and
            // BEFORE the native handoff: the fresh view must still name the
            // exact grant AND the download hint — a mid-transfer revoke
            // stops the bytes from reaching the save dialog.
            const fresh = await deps.remotes.list(row.identity.sessionId,
              AbortSignal.any([signal, AbortSignal.timeout(3000)]))
            const still = fresh.endpoints.find(item =>
              item.environmentId === value.environmentId
              && item.rootId === value.rootId
              && item.state === 'registered'
              && item.capabilities.read === true
              && item.browseAuthorization === value.authorization
              && item.download === REMOTE_FILE_DOWNLOAD_TRANSPORT)
            if (still === undefined) {
              fail()
              return
            }
            // The fileActions probed at resolve must still be the SAME live
            // instance — a swapped or trimmed service never receives bytes.
            if (!live() || signal.aborted || currentFileActions() !== fileActions) return
            // The point of no return: the native saveAs/download owns the
            // dialog lifecycle from here — bytes are never recalled, and the
            // OS's own dialog handles overwrite and cancel. The cancel
            // affordance is dead from here: armed is cleared and the banner
            // drops to the `handing` face that shows no cancel.
            toast?.arm(seq, undefined)
            toast?.show({ seq, name, received: blob.size, total: blob.size, status: 'handing' })
            const result = await fileActions.save({
              url: 'about:blank',
              name,
              mediaType: 'application/octet-stream',
              read: async readSignal => {
                // Only verified bytes leave, and only while the operation's
                // owner is still live — a stale handoff resolves nothing.
                AbortSignal.any([signal, readSignal]).throwIfAborted()
                if (!live()) throw new RemoteFilesError('cancelled')
                return blob
              },
            }, fileActions.canSaveAs ? 'saveAs' : 'download')
            if (result.status === 'cancelled') {
              settled = true
              toast?.dismiss(seq)
              return
            }
            settled = true
            toast?.show({ seq, name, received: 0, total: 0, status: result.status })
          } catch {
            if (cancel.signal.aborted || row.owner.aborted) {
              // User cancel is normal — announce nothing.
              settled = true
              toast?.dismiss(seq)
              return
            }
            fail()
          } finally {
            toast?.arm(seq, undefined)
            // Nothing terminal was announced — clear only this seq's own
            // pending progress so a concurrent transfer's banner survives.
            if (!settled) toast?.dismiss(seq)
            downloadsInFlight--
          }
        },
      })
    }
    return actions
  }

  clientCtx.inject(['contextMenus'], (scope) => {
    scope.effect(() => {
      const service = scope.get('contextMenus') as RemoteMenuService | undefined
      if (typeof service?.register !== 'function') return undefined
      let dispose: () => void
      try {
        dispose = service.register({
          id: 'multi-root-workspace-remote-file',
          target: REMOTE_MENU_KIND,
          order: 100,
          resolve,
        })
      } catch {
        // The registry died between the probe and the register — no menu.
        return undefined
      }
      // The retained `get` re-probes `fileActions` against the LIVE
      // composition at every resolve and again right before the handoff —
      // a trimmed host keeps the row absent, a reinstall re-probes; the
      // owner aborts every in-flight transfer the registration dies under.
      const owner = new AbortController()
      registration = { service, get: key => scope.get(key), owner }
      return () => {
        registration = undefined
        owner.abort(new RemoteFilesError('cancelled'))
        try {
          dispose()
        } catch {
          // The host already tore the registry down underneath us.
        }
      }
    }, 'multi-root workspace: remote row menus')
  })

  return (hook, identity, preview) => {
    const bindings = filesMenuBindings(hook)
    if (bindings === undefined) return undefined
    return (resource, kind, signal): FilesMenuTriggerProps | undefined => {
      // The trigger props pin the registration they were minted under: a
      // removal-plus-reinstall on the same service leaves these props dead
      // — the guard keeps swallowing the gesture rather than reviving the
      // old binding.
      const reg = registration
      if (signal.aborted || reg === undefined) return undefined
      // The row must spell a resource inside THIS grant; a file kind also
      // requires a non-root path — the tree never draws a root row anyway.
      if (!belongsTo(identity, resource) || !validRemoteRelativePath(resource.relativePath)) return undefined
      if (kind === 'file' && resource.relativePath === '') return undefined
      const value: RemoteMenuValue = {
        sessionId: identity.sessionId,
        environmentId: identity.root.environmentId,
        rootId: identity.root.rootId,
        authorization: identity.incarnation,
        relativePath: resource.relativePath,
        rowKind: kind,
      }
      captured.set(value, { identity, resource, kind, owner: signal, preview })
      // The guards run before the host's handlers: a dead owner, a session
      // switch, or a dead registration keeps the menu shut — including the
      // browser's own native menu.
      const guard = (event: { preventDefault(): void }): void => {
        if (signal.aborted || registration !== reg || deps.currentSession() !== identity.sessionId) {
          event.preventDefault()
        }
      }
      return bindings.getTriggerProps(
        { kind: REMOTE_MENU_KIND, value },
        { onContextMenu: guard, onKeyDown: guard },
      )
    }
  }
}
