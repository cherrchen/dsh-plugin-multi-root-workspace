/**
 * The remote file preview's host integration (ADR-0053 P5): one singleton
 * installation that owns the preview resource provider, the tab-type
 * definition, the keyed body registration, the book's session bookkeeping,
 * and the `RemotePreviewIntegration` P6 calls to route opens.
 *
 * Every host service is reached structurally (`ctx.get`/`ctx.inject` slices
 * in this file — no deep import): a host without `resources`,
 * `sidebarRightTabs`, `sidebarRight` or the pane-tab seat simply never
 * mounts the preview, and a failed/absent registration disables ONLY this
 * surface — the Files tree is untouched.
 *
 * The resource stream carries lifetime facts only (`{ available: true }`,
 * then one coded error on grant death): upstream retains the last `ok`
 * value on failure frames, so byte frames would smuggle stale content —
 * content reads stay on `RemotePreviewBook`'s content views (P4).
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/client/file-preview/install
 */
import { createElement, useSyncExternalStore, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { FileTypeIcon, Toast, classifyFileType } from '@deepseek-ai/dsh-client-ui-primitives'
import { REMOTE_FILE_PREVIEW_LIMITS, RemoteFilesError, type RemoteFilesFailureCode } from '../../remote/files-contract.ts'
import { REMOTE_PREVIEW_KIND, REMOTE_PREVIEW_RESOURCE_TYPE, remoteFileAddress, remoteFileId } from './resource-address.ts'
import type { RemotePreviewBook, RemotePreviewRecord } from './resource-book.ts'
import type { SshFilesIdentity } from './authorization.ts'
import { RemotePreviewViewer } from './Viewer.tsx'
import { RemotePreviewFolder } from './Folder.tsx'
import type { FilesPreviewPlacement } from '../files-tree/provider.ts'
import { nativeTreeRenderer } from '../../compat/files-tree.ts'
import type { RemoteRowMenuBinder } from '../files-tree/remote-row-menu.ts'
import { createFilesTreeSurface } from '../files-tree/adapter.tsx'
import type { createFilesTreeSeats } from '../files-tree/adapter.tsx'
import { REMOTE_FILES_FAILURE_GROUPS } from '../files-tree/providers/ssh.ts'

/** The registered tab-type definition id — also the keyed body slot's key. */
const DEFINITION_ID = 'multi-root-remote-preview'

/** A canonical v4 mint used only to probe the tab registry — never a record. */
const SENTINEL_ADDRESS = remoteFileAddress('00000000-0000-4000-8000-000000000000')!

/** The tab-info slice the body reads — a structural subset of the framework's. */
export interface PreviewTabInfo {
  readonly panel: { readonly id: TabId; readonly isFloating: boolean }
  readonly tab: {
    readonly id: TabId
    readonly contentId: string
    /** The registry-captured chip title when the framework exposes it. */
    readonly title?: string | undefined
    readonly visible: boolean
    readonly signal: AbortSignal
    readonly actions: { bindCommands(commands: { refresh?: () => void }): () => void }
    /** The replacing open's navigation params — carries the Folder-open marker. */
    readonly navigation?: { readonly params?: unknown } | undefined
  }
}

/** What P6 calls to route a remote file into a preview tab. */
export interface RemotePreviewIntegration {
  /** Whether an open for this session would actually reach a live preview tab. */
  canRoute(sessionId: string): boolean
  /**
   * Whether an explicit host destination is routable for this session:
   * `'sidebar'` follows `canRoute`; `'float'` additionally requires the
   * host's float/dock controllers. Absent on integrations that cannot
   * answer — `canOpenIn` then refuses every destination.
   */
  canRouteDestination?(sessionId: string, destination: 'sidebar' | 'float'): boolean
  /**
   * Register + route one remote file; silently no-ops where routing is
   * unavailable. `searchHint` is the live endpoint's search transport hint,
   * carried onto the record for the Folder's provider (ADR-0054 P6).
   */
  open(identity: SshFilesIdentity, relativePath: string, label: string, options?: FilesPreviewPlacement,
    searchHint?: 'sftp-search-v1'): void
}

/** One resource-stream frame — lifetime facts only, never content. */
type PreviewFrame =
  | { readonly ok: true; readonly value: { readonly available: true } }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly retryable: boolean } }

/** The `resources` service slice this surface registers against. */
interface ResourcesSlice {
  register(provider: {
    readonly protocol: string
    readonly open: (address: string, context: { readonly signal: AbortSignal }) => AsyncIterable<PreviewFrame>
  }): () => void
}

/** The `sidebarRightTabs` viewer registry slice. */
interface ViewerTabsSlice {
  register(definition: {
    readonly id: string
    readonly kind: string
    readonly priority: string
    readonly keepMounted: boolean
    readonly patterns: readonly string[]
    readonly canOpen: (address: string) => boolean
    readonly title: (address: string) => string
  }): () => void
  candidates(address: string): readonly { readonly id?: unknown }[]
}

/** The `sidebarRight` controller's open slice. */
interface SidebarRightSlice {
  openResourceIn?(sessionId: string, address: string, options?: {
    readonly replaceTab?: TabId
    readonly destination?: 'sidebar' | 'float'
    readonly params?: unknown
  }): void
  tabsIn?(sessionId: string): readonly { readonly id: TabId; readonly kind: string; readonly contentId: string }[]
  /** The host's float/dock controllers — published on every SSH-tag host. */
  float?: unknown
  dock?: unknown
}

/** The `slots` service slice for the keyed body seat. */
interface SlotsSlice {
  inject(key: string, callback: () => () => void): () => void
  register(
    options: { readonly name: string; readonly key: string; readonly store?: unknown; readonly inject?: unknown },
    body: (props: PreviewBodyProps) => ReactNode,
  ): () => void
}

/** The composed props the body actually reads. */
interface PreviewBodyProps {
  readonly sessionId?: string | undefined
  readonly useTabInfo?: (() => PreviewTabInfo) | undefined
}

const DEAD_SIGNAL = ((): AbortSignal => {
  const controller = new AbortController()
  controller.abort()
  return controller.signal
})()

/** The synthetic tab info for a surface that binds no `useTabInfo` — dead by construction. */
const FALLBACK_INFO: PreviewTabInfo = {
  panel: { id: '' as TabId, isFloating: false },
  tab: {
    id: '' as TabId,
    contentId: '',
    visible: false,
    signal: DEAD_SIGNAL,
    actions: { bindCommands: () => () => {} },
  },
}

const fallbackUseTabInfo = (): PreviewTabInfo => FALLBACK_INFO

function basenameOf(relativePath: string): string {
  const parts = relativePath.split('/')
  return parts[parts.length - 1]! === '' ? relativePath : parts[parts.length - 1]!
}

function frameOf(failure: RemoteFilesError): PreviewFrame {
  return { ok: false, error: { code: failure.code, message: failure.message, retryable: failure.retryable } }
}

/** The group → plugin-dictionary fallback for compositions binding no localizer. */
const FALLBACK_LOCALIZE = (code: RemoteFilesFailureCode): string => `remoteFiles.error.${REMOTE_FILES_FAILURE_GROUPS[code]}`

export interface RemotePreviewDeps {
  readonly book: RemotePreviewBook
  readonly currentSession: () => string | undefined
  readonly subscribeSession: (listener: () => void) => () => void
  readonly t: TranslateNS<'multiRootWorkspace'>
  /** The `sidebarFiles` translate the Folder's tree surface binds. */
  readonly filesTreeT: Parameters<typeof createFilesTreeSurface>[1]
  readonly seats: ReturnType<typeof createFilesTreeSeats>
  /**
   * The shared remote row-menu binder (ADR-0054 P2): merged into the
   * Folder's surface so its navigator rows get the same menu the Files
   * page's do. Absent without the `remotes` channel.
   */
  readonly remoteRowMenu?: RemoteRowMenuBinder | undefined
}

/**
 * Install the preview surface. Registrations live inside `ctx.inject`
 * scopes so each service's own lifetime owns them; the returned connector
 * routes opens and is what P6 binds to the Files row.
 */
export function installRemotePreview(ctx: ClientContext, deps: RemotePreviewDeps): RemotePreviewIntegration {
  const { book, t } = deps
  const limitNotice = createSnapshotStore<number | undefined>(undefined)
  let noticeSequence = 0
  let resourcesReady = false
  let tabsReady = false
  let bodyReady = false
  const readService = <T,>(name: string): T | undefined =>
    (ctx as unknown as { get(key: string): unknown }).get(name) as T | undefined
  const injectServices = ctx as unknown as {
    inject(names: readonly string[], callback: (scope: ClientContext) => void): void
  }
  const scopeGet = <T,>(scope: ClientContext, name: string): T | undefined =>
    (scope as unknown as { get(key: string): unknown }).get(name) as T | undefined
  const scopeEffect = (scope: ClientContext, body: () => () => void, label: string): void => {
    (scope as unknown as { effect(body: () => () => void, label: string): void }).effect(body, label)
  }

  /**
   * The chip title, closed over the book so a framework whose tab object does
   * not expose the captured title can still classify the record's basename.
   * It uses only lifetime metadata and never reads file bytes.
   */
  const previewTitle = function RemotePreviewTitle(props: PreviewBodyProps): ReactNode {
    const useTabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo : fallbackUseTabInfo
    const { tab } = useTabInfo()
    const sessionId = props.sessionId ?? deps.currentSession()
    const record = sessionId === undefined ? undefined : book.get(tab.contentId, sessionId)
    const title = tab.title ?? (record === undefined ? t('preview.title') : basenameOf(record.relativePath))
    return (
      <>
        <FileTypeIcon kind={classifyFileType(title)} size={16} className="mrfw-previewTitleIcon" />
        {title}
      </>
    )
  }

  // The provider: pin the record for the stream's lifetime, emit the
  // available marker, then one coded error if the grant dies under the pin.
  const open = async function* (address: string, context: { readonly signal: AbortSignal }): AsyncGenerator<PreviewFrame> {
    const signal = context.signal
    const record = book.pin(address, signal)
    if (record === undefined) {
      if (!signal.aborted) yield frameOf(new RemoteFilesError('root-unregistered'))
      return
    }
    const combined = AbortSignal.any([signal, record.signal])
    if (!combined.aborted) yield { ok: true, value: { available: true } }
    await new Promise<void>(resolve => {
      if (combined.aborted) {
        resolve()
        return
      }
      combined.addEventListener('abort', () => { resolve() }, { once: true })
    })
    if (record.signal.aborted && !signal.aborted) {
      const reason: unknown = record.signal.reason
      yield frameOf(reason instanceof RemoteFilesError ? reason : new RemoteFilesError('root-unregistered'))
    }
  }

  injectServices.inject(['resources'], scope => {
    const service = scopeGet<ResourcesSlice>(scope, 'resources')
    if (service === undefined || typeof service.register !== 'function') return
    scopeEffect(scope, () => {
      try {
        const dispose = service.register({ protocol: REMOTE_PREVIEW_RESOURCE_TYPE, open })
        resourcesReady = true
        return () => {
          resourcesReady = false
          dispose()
        }
      } catch {
        // Another provider already owns the protocol — no preview, no break.
        return () => {}
      }
    }, 'multi-root workspace: remote preview resource')
  })

  injectServices.inject(['sidebarRightTabs'], scope => {
    const service = scopeGet<ViewerTabsSlice>(scope, 'sidebarRightTabs')
    if (service === undefined || typeof service.register !== 'function' || typeof service.candidates !== 'function') return
    scopeEffect(scope, () => {
      try {
        const dispose = service.register({
          id: DEFINITION_ID,
          kind: REMOTE_PREVIEW_KIND,
          priority: 'extension',
          keepMounted: false,
          patterns: [`dsh-resource://${REMOTE_PREVIEW_RESOURCE_TYPE}/[\\s\\S]+`],
          canOpen: address => remoteFileId(address) !== undefined,
          title: address => {
            const sessionId = deps.currentSession()
            const record = sessionId === undefined ? undefined : book.get(address, sessionId)
            return record === undefined ? t('preview.title') : basenameOf(record.relativePath)
          },
        })
        tabsReady = true
        return () => {
          tabsReady = false
          dispose()
        }
      } catch {
        return () => {}
      }
    }, 'multi-root workspace: remote preview tab type')
  })

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: `${DEFINITION_ID}.limit-notice`,
  }, function RemotePreviewLimitNotice(): ReactNode {
    const notice = useSyncExternalStore(limitNotice.subscribe, limitNotice.getSnapshot)
    if (notice === undefined) return null
    return <Toast
      key={notice}
      text={t('preview.resourceLimit', { count: REMOTE_FILE_PREVIEW_LIMITS.clientResources })}
      holdMs={8000}
      onDone={() => { if (limitNotice.getSnapshot() === notice) limitNotice.set(undefined) }}
    />
  }))

  // The keyed body seat — the same store/inject shares the Files seats
  // declare, per the P1 probe wiring. It is consumed ONLY inside the
  // preview services' inject scope: a trimmed composition that has neither
  // `resources` nor `sidebarRightTabs` never touches the preview-specific
  // slot at all, and a host without a slots service simply never renders a
  // body.
  injectServices.inject(['resources', 'sidebarRightTabs'], scope => {
    const slots = (scope as unknown as { readonly slots?: SlotsSlice }).slots
    if (slots === undefined || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
    slots.inject('sidebar.right.pane.tab', () => {
      let dispose: () => void
      try {
        dispose = slots.register(
          {
            name: 'sidebar.right.pane.tab',
            key: DEFINITION_ID,
            store: deps.seats.store,
            inject: deps.seats.inject,
          },
          function RemotePreviewBody(props: PreviewBodyProps): ReactNode {
            const useTabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo : fallbackUseTabInfo
            const info = useTabInfo()
            // The Folder navigator's tree surface — rebuilt per render like
            // the Files-page callers do; every member it composes is a
            // framework-stable prop. `undefined` keeps the body file-only.
            const surface = createFilesTreeSurface(
              props as Parameters<typeof createFilesTreeSurface>[0],
              deps.filesTreeT,
              deps.remoteRowMenu === undefined ? deps.seats : { ...deps.seats, remoteRowMenu: deps.remoteRowMenu },
            )
            const client = deps.seats.remoteFiles
            const renderFolder = surface === undefined || client === undefined
              ? undefined
              : (record: RemotePreviewRecord): ReactNode => createElement(RemotePreviewFolder, {
                record,
                info,
                surface,
                client,
                preview: integration,
                localize: deps.seats.remoteFilesLocalize ?? FALLBACK_LOCALIZE,
                nativeTree: nativeTreeRenderer((props as { readonly renderFactorySlot?: unknown }).renderFactorySlot),
              })
            return createElement(RemotePreviewViewer, {
              sessionId: props.sessionId,
              info,
              book,
              currentSession: deps.currentSession,
              subscribeSession: deps.subscribeSession,
              t,
              renderFolder,
            })
          },
        )
      } catch {
        // A genuine registration fault disables only this optional surface.
        return () => {}
      }
      bodyReady = true
      return () => {
        bodyReady = false
        dispose()
      }
    })
  })

  // The chip title seat is independent of the body: a composition without it
  // keeps the fully functional preview and merely shows the registry's bare
  // title, exactly as upstream's optional title-slot pattern does.
  injectServices.inject(['sidebarRightTabs'], scope => {
    const slots = (scope as unknown as { readonly slots?: SlotsSlice }).slots
    if (slots === undefined || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
    slots.inject('sidebar.right.pane.tab.title', () => {
      try {
        return slots.register(
          { name: 'sidebar.right.pane.tab.title', key: DEFINITION_ID },
          previewTitle,
        )
      } catch {
        return () => {}
      }
    })
  })

  // Book lifetime: disposed with this context; a session switch stops the
  // previous session's content views without touching its records.
  ctx.effect(() => {
    let previous = deps.currentSession()
    const unsubscribe = deps.subscribeSession(() => {
      const next = deps.currentSession()
      const before = previous
      previous = next
      if (before !== undefined && before !== next) book.stopSession(before)
    })
    return () => {
      unsubscribe()
      book.dispose()
    }
  }, 'multi-root workspace: remote preview book')

  const canRoute = (sessionId: string): boolean => {
    try {
      if (!resourcesReady || !tabsReady || !bodyReady) return false
      if (deps.currentSession() !== sessionId) return false
      const sidebar = readService<SidebarRightSlice>('sidebarRight')
      if (typeof sidebar?.openResourceIn !== 'function') return false
      if (typeof globalThis.crypto?.randomUUID !== 'function') return false
      const tabs = readService<ViewerTabsSlice>('sidebarRightTabs')
      return tabs?.candidates(SENTINEL_ADDRESS).some(candidate => candidate.id === DEFINITION_ID) === true
    } catch {
      return false
    }
  }

  const canRouteDestination = (sessionId: string, destination: 'sidebar' | 'float'): boolean => {
    try {
      if (!canRoute(sessionId)) return false
      const sidebar = readService<SidebarRightSlice>('sidebarRight')
      return destination === 'sidebar'
        || (typeof sidebar?.float === 'function' && typeof sidebar.dock === 'function')
    } catch {
      return false
    }
  }

  const integration: RemotePreviewIntegration = {
    canRoute,
    canRouteDestination,
    open(identity: SshFilesIdentity, relativePath: string, label: string, options?: FilesPreviewPlacement,
      searchHint?: 'sftp-search-v1'): void {
      if (!canRoute(identity.sessionId)) return
      const replaceTab = options?.replaceTab
      // An explicit destination is guarded here again, not only by the
      // caller's `canOpenIn`: a stale row can never force an unsupported
      // float through this port.
      if (options?.destination !== undefined && !canRouteDestination(identity.sessionId, options.destination)) return
      let address: string | undefined
      try {
        const sessionId = identity.sessionId
        const sidebar = readService<SidebarRightSlice>('sidebarRight')
        if (typeof sidebar?.openResourceIn !== 'function') return
        const readTabs = () => sidebar.tabsIn?.(sessionId) ?? []
        const openTabs = replaceTab === undefined ? [] : readTabs()
        const outgoing = openTabs.find(tab => tab.id === replaceTab)
        if (replaceTab !== undefined && outgoing?.kind !== REMOTE_PREVIEW_KIND) return
        // A resource can have more than one occurrence, so a provider pin
        // alone cannot tell us whether a tab is the last holder of its slot.
        const replacement = outgoing === undefined ? undefined : {
          address: outgoing.contentId,
          committed: (incoming: string): boolean => {
            const tabs = readTabs()
            return !tabs.some(tab => tab.contentId === outgoing.contentId)
              && tabs.some(tab => tab.kind === REMOTE_PREVIEW_KIND && tab.contentId === incoming)
          },
        }
        const canTransfer = replacement !== undefined
          && openTabs.filter(tab => tab.contentId === replacement.address).length === 1
        address = book.register(identity, relativePath, label, canTransfer ? replacement : undefined, searchHint)
        if (address === undefined) return
        const tabs = readService<ViewerTabsSlice>('sidebarRightTabs')
        const claimed = tabs?.candidates(address).some(candidate => candidate.id === DEFINITION_ID) === true
        if (!claimed) {
          book.forgetUnpinned(address)
          return
        }
        // A replace-in-place open — only ever the Folder's own tree — marks
        // the fresh tab so its Folder mounts open instead of closed.
        sidebar.openResourceIn(sessionId, address, replaceTab === undefined ? options ?? {} : { replaceTab, params: { mrfwFolder: true } })
        if (outgoing !== undefined && !readTabs().some(tab => tab.contentId === address)) book.forgetUnpinned(address)
      } catch (error) {
        // A thrown mint/route never escapes the gesture; only a minted
        // address gets forgotten (TTL covers the rest).
        if (address !== undefined) book.forgetUnpinned(address)
        if (error instanceof RemoteFilesError && error.code === 'resource-budget') {
          limitNotice.set(++noticeSequence)
        }
      }
    },
  }
  return integration
}
