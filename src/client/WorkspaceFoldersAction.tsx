/**
 * The Workspace Folders panel: one sidebar footer action that opens a dialog
 * listing this session's workspace root and the additional roots registered for
 * it, with the actions the milestone requires — Add (through the composed
 * directory picker), Remove, Alias, Copy Path, and Reveal. A confirmed-missing
 * worktree root collapses to name/access/path plus a red delete and its menu,
 * and that delete shares one host-Modal confirmation with the batch action on
 * the section title (ADR-0043).
 *
 * Why a footer action and its own dialog, instead of a first-class panel: the
 * slots that can host a full panel (`sidebar.panellist` + the keyed `main`
 * panel) are not offered by every supported host, while `sidebar.footer.action`
 * is — and `sidebar.workspaces` is a single slot already owned by the workspace
 * browser, so it cannot be extended in place.
 *
 * Styling is the host's, not this file's: the elements carry `mrfw-*` classes
 * resolved by the stylesheet the client entry injects (`styles.ts`), and every
 * color in that sheet is a host `--dsw-*` token, so the panel inherits the
 * native look — sidebar trigger, modal card, capsule buttons — in both themes
 * without naming a single color here (see ADR-0006).
 *
 * The dialog itself is also exported: the Files-tab root switcher opens the
 * same manager through its trailing menu item instead of carrying a second
 * dialog.
 *
 * @module @dsh-electron/dsh-plugin-multi-root-workspace/client/WorkspaceFoldersAction
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { sshLocation } from '../remote/ssh-location.ts'
import { Input, Menu, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  IconAccessInherit,
  IconAccessReadOnly,
  IconAccessReadWrite,
  IconEdit,
  IconEllipsis,
  IconFolderOpen,
  IconLink,
  IconPlus,
  IconRefresh,
  IconTrash,
  IconWorkspaceTree,
} from '../compat/client-icons.ts'
import { errorKeyOf, PanelError, type PanelClient } from './panel-client.ts'
import {
  DIRECTORY_BROWSER_SURFACE_GRACE_MS,
  directoryBrowserSurfaceRendered,
  type DirectoryFlowRenderer,
} from '../compat/directory-browser.ts'
import type { WorkspaceFoldersDialogController } from './workspace-folders-dialog.ts'
import type { RemotesClient } from './remotes-client.ts'
import type { SshClient } from './ssh-client.ts'
import { SshManagementDialog, SshWorkspaceBindingsDialog, type SshDialogTab } from './ssh-panel.tsx'
import { RemoteWizard } from './wizard/add-remote.tsx'
import { AddRootConfirm } from './add-root-confirm.tsx'
import { RemoteRootMenu } from './remote-root-menu.tsx'
import { Action, IconButton } from './panel-buttons.tsx'
import { StatusLine } from './pending.tsx'
import { ErrorToast, PanelErrorToast } from './error-toast.tsx'
import { WorkspaceRow } from './workspace-row.tsx'
import { requestWorktreePrompt } from './worktree-prompt-bus.ts'
import { measureRootRowHeight } from './root-row-room.ts'
import type { Key } from './locales.ts'
import type { RootAccess, RootEntryView, RootState, RootView, RootsView, WorktreeRootView } from '../contract.ts'
import type { WorktreeClient } from './worktree-client.ts'
import type { RemoteCapabilitiesView, RemoteEndpointView, RemotesView } from '../remote/panel-contract.ts'

/** Translate one key of this plugin's namespace. */
export type Translate = (key: Key, params?: Record<string, unknown>) => string

/** What the registered action receives from the plugin body. */
export interface WorkspaceFoldersActionProps {
  /** The channel client; absent when this composition has no host Connection. */
  readonly panel: PanelClient | undefined
  /** The remote-environment section's client; absent when this host cannot serve it. */
  readonly remotes?: RemotesClient | undefined
  /** The personal-custody management client; absent when this host cannot serve it. */
  readonly ssh?: SshClient | undefined
  /** The shared remote-tools settings form; absent when the host exposes no config form. */
  readonly subscribeRemoteSettings?: ((listener: () => void) => () => void) | undefined
  /** Whether the remote-tools settings switch is on — the `+` control's two forms ride on it. */
  readonly remoteEnabled?: (() => boolean) | undefined
  /**
   * Opens the composed directory picker, when one is composed.
   * @returns the picked path, `null` on cancel, or `undefined` when the picker service is not composed.
   */
  readonly pickDirectory: (() => Promise<string | null | undefined>) | undefined
  /**
   * Renders the upstream root-scope `directory.browser` Factory when the slot
   * runtime supplies `renderFactorySlot`. The Factory routes to the Host's
   * selected native or in-app chooser; the legacy `pickDirectory` above is the
   * fallback for releases without that Factory.
   */
  readonly renderDirectoryBrowser?: DirectoryFlowRenderer | undefined
  /** Bound translator for this plugin's namespace. */
  readonly t: Translate
  /**
   * The current session id, read when a request is built. A function rather
   * than a value because the selection changes while the panel stays mounted.
   */
  readonly sessionId?: () => string | undefined
  readonly subscribeSession?: (listener: () => void) => () => void
  /** Whether the sidebar renders wide content (`false` in the icon rail). */
  readonly wide?: boolean
  /** Icon-only launcher in the upstream Files tab's public actions slot. */
  readonly compact?: boolean
  /**
   * The client-scoped dialog controller. Only the footer registration passes
   * it, together with {@link dialogOwner}; the Files compact launcher and the
   * Files-tab switcher keep their own local dialog state.
   */
  readonly dialogController?: WorkspaceFoldersDialogController
  /**
   * Whether this instance owns the shared dialog. Exactly one registration
   * (the footer) sets it, so a second Files-tab instance never becomes a
   * second owner.
   */
  readonly dialogOwner?: boolean
  /**
   * The worktree endpoints' client. Optional: the dialog stays a plain root
   * manager on compositions that do not mount the feature.
   */
  readonly worktrees?: WorktreeClient | undefined
  /**
   * Whether the worktree suggestion feature is enabled. The panel gains a
   * manual entry only while the overlay would accept it; an unknown setting
   * (older hosts without the settings form) keeps the entry visible.
   */
  readonly worktreePromptEnabled?: (() => boolean) | undefined
}

/** A skill is a reusable instruction document; the star denotes its capability. */
function SkillsIcon({ enabled }: { enabled: boolean }): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 13.5H3a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1V7M4.5 4.5h5M4.5 7h3" />
      <path d="m11.5 8 .85 2.65L15 11.5l-2.65.85-.85 2.65-.85-2.65L8 11.5l2.65-.85Z" />
      {enabled ? null : <path d="m2 14 12-12" />}
    </svg>
  )
}

/** The 16px close glyph of the dialog's header button. */
function CloseIcon(): ReactNode {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  )
}

/** The panel key for one worktree lifecycle state, in every shipped language. */
export function worktreeStateKey(state: WorktreeRootView['state']): Key {
  switch (state) {
    case 'directory-missing': return 'worktree.state.directory-missing'
    case 'unregistered': return 'worktree.state.unregistered'
    case 'moved': return 'worktree.state.moved'
    case 'changed': return 'worktree.state.changed'
    case 'active': return 'worktree.state.active'
  }
}

/** The locale key for one reported root state. */
export function stateKey(state: RootState): Key {
  switch (state) {
    case 'available': return 'state.available'
    case 'missing': return 'state.missing'
    case 'redirected': return 'state.redirected'
    case 'invalid': return 'state.invalid'
  }
}

/** The `useSyncExternalStore` no-op for compositions without the settings signal. */
const noRemoteSettings = (): (() => void) => () => {}

/** The locale key for one registration's access level. */
export function accessKey(access: RootAccess): Key {
  switch (access) {
    case 'inherit': return 'access.inherit'
    case 'read-only': return 'access.readOnly'
    case 'read-write': return 'access.readWrite'
  }
}

/**
 * Whether moving FROM `from` TO `to` could widen the agent's write authority
 * under some session mode. The three levels are not a total order — `inherit`
 * is weaker than `read-write` under a read-only session but never weaker
 * under the others — so the check is spelled out per pair rather than
 * computed from a rank. Only a widening change asks for confirmation.
 */
export function widensAccess(from: RootAccess, to: RootAccess): boolean {
  if (from === 'read-only') return to !== 'read-only'
  return (from === 'inherit' && to === 'read-write') || (from === 'read-write' && to === 'inherit')
}

/** The final segment of an absolute path, on either platform separator. */
export function basename(path: string): string {
  const segments = path.split(/[\\/]/).filter(segment => segment !== '')
  return segments[segments.length - 1] ?? path
}

/**
 * The primary text of one row: the stored alias when set, otherwise the
 * directory's own name — the display the registration was added with.
 */
export function displayNameOf(root: RootView): string {
  return root.alias ?? basename(root.path)
}

/** Display-only path matching; the host remains the sole authority for grants. */
function workingRootOf(view: RootsView | undefined): string | undefined {
  if (view?.effectiveCwd === undefined) return undefined
  const normalize = (path: string): string => {
    const windows = /^[a-z]:[\\/]/i.test(path) || path.startsWith('\\')
    const normalized = (windows ? path.replace(/\\/g, '/').toLowerCase() : path).replace(/\/+$/, '')
    return normalized || '/'
  }
  const cwd = normalize(view.effectiveCwd)
  // Longest boundary match is equivalent to walking up to the nearest listed root.
  return [view.primaryRoot, ...view.roots.map(root => root.path)]
    .filter(path => {
      const root = normalize(path)
      return cwd === root || cwd.startsWith(root.endsWith('/') ? root : `${root}/`)
    })
    .sort((a, b) => normalize(b).length - normalize(a).length)[0]
}

/** The sidebar footer action plus the dialog it opens. */
export function WorkspaceFoldersAction(props: WorkspaceFoldersActionProps): ReactNode {
  const [open, setOpen] = useState(false)
  /**
   * The session an external caller (the workspace context menu) pinned this
   * dialog to. `undefined` means "follow the current session", which is both
   * the footer's own behavior and the fallback when no pin is active.
   */
  const [targetSessionId, setTargetSessionId] = useState<string | undefined>(undefined)
  const rail = props.wide === false
  const openWith = useCallback((sessionId?: string) => {
    setTargetSessionId(sessionId)
    setOpen(true)
  }, [])
  const close = useCallback(() => {
    setOpen(false)
    setTargetSessionId(undefined)
  }, [])
  // Exactly one instance owns the shared dialog: the footer registration.
  // The Files compact launcher and the Files-tab switcher keep their local
  // state, so their registration must never overwrite this controller's
  // owner (and their own dialog behavior stays untouched).
  useEffect(() => {
    if (props.dialogOwner !== true || props.dialogController === undefined) return
    return props.dialogController.registerOwner(openWith)
  }, [props.dialogOwner, props.dialogController, openWith])
  // A changed identity is what makes the dialog re-read the pinned session:
  // its own refresh effect keys on this function, and its stale-response
  // guards compare the session the request was built for with this one.
  const dialogSessionId = useCallback(
    () => targetSessionId ?? props.sessionId?.(),
    [targetSessionId, props.sessionId],
  )
  return (
    <>
      {/* The row wrapper mirrors the host `.triggerRow` of both generations:
          the legacy 2px-side overhang through the negative margin, and the
          token-era exact column width through the paint-inset fallbacks
          (styles.ts, ADR-0044 §D2). The trigger's icon is the workspace-tree
          glyph this plugin's other entries use, so this row reads as the same
          action as the Hero entry and the workspace menu item. */}
      <div className={props.compact ? 'mrfw-fileLauncher' : rail ? 'mrfw-triggerRow mrfw-railRow' : 'mrfw-triggerRow'}>
        <button
          type="button"
          className={props.compact ? 'mrfw-btn mrfw-btnGhost mrfw-iconBtn' : rail ? 'mrfw-trigger mrfw-triggerRail' : 'mrfw-trigger'}
          title={props.t('action.title')}
          aria-label={props.compact === true ? props.t('action.title') : undefined}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            // The footer keeps its original toggle. Closing through it also
            // drops an external pin, so the next open follows the selection.
            if (open) close()
            else openWith(undefined)
          }}
        >
          <span className="mrfw-triggerIcon" aria-hidden="true"><IconWorkspaceTree size={rail ? 18 : 16} /></span>
          {rail || props.compact === true ? null : <span className="mrfw-triggerLabel">{props.t('action.label')}</span>}
        </button>
      </div>
      {open ? <WorkspaceFoldersDialog {...props} sessionId={dialogSessionId} onClose={close} /> : null}
    </>
  )
}

/** State of one dialog instance. */
interface DialogState {
  readonly view: RootsView | undefined
  readonly error: PanelError | undefined
  readonly busy: boolean
  /** True when the client has no current session and must not call the host. */
  readonly noSession: boolean
}

/** The exact row reference the browsing endpoints and mutations carry. */
export function entryOf(root: RootView): RootEntryView {
  return { ordinal: root.ordinal, id: root.id, path: root.path, addedAt: root.addedAt }
}

function rowKey(root: RootView): string {
  return `${root.ordinal}\u0000${root.id}\u0000${root.path}\u0000${root.addedAt}`
}

/** The operator-facing reason for one remote control-plane state. */
function remoteStatusText(status: RemotesView['status'], t: Translate): string {
  // A stable host code wins over the raw socket/connect text; the raw reason
  // stays available for diagnostics but is not the operator-facing sentence.
  if (status.code === 'owner-without-remote-plane') return t('remote.status.ownerWithoutRemotePlane')
  return status.reason ?? status.state
}

/** The locale key for one remote registration state. */
function remoteStateKey(state: RemoteEndpointView['state']): Key {
  switch (state) {
    case 'unregistered': return 'remote.state.unregistered'
    case 'registered': return 'remote.state.registered'
    case 'withheld': return 'remote.state.withheld'
    case 'revoked': return 'remote.state.revoked'
  }
}

/** Render the effective remote capabilities as one localized list. */
function remoteCapabilityList(capabilities: RemoteCapabilitiesView, t: Translate): string {
  const names: string[] = []
  if (capabilities.read) names.push(t('remote.capability.read'))
  if (capabilities.write) names.push(t('remote.capability.write'))
  if (capabilities.exec) names.push(t('remote.capability.exec'))
  if (capabilities.receive) names.push(t('remote.capability.receive'))
  if (capabilities.send) names.push(t('remote.capability.send'))
  return names.length === 0 ? t('panel.remoteNoCapabilities') : names.join(', ')
}

/**
 * The dialog: reads the view once per open, then after every mutation.
 *
 * Two shapes travel back over the channel, and they are handled separately on
 * purpose: every mutating endpoint answers with the whole refreshed view, while
 * `reveal` answers with the path it revealed and leaves the list untouched
 * (see `contract.ts`). Treating a reveal answer as a roots view is exactly the
 * contract mismatch this split removes.
 */
export function WorkspaceFoldersDialog(props: WorkspaceFoldersActionProps & { onClose: () => void }): ReactNode {
  const { panel, t, pickDirectory, renderDirectoryBrowser } = props
  const [state, setState] = useState<DialogState>({
    view: undefined,
    error: undefined,
    busy: false,
    noSession: false,
  })
  /** The picked path waiting on the trust dialog's confirmation. */
  const [addCandidate, setAddCandidate] = useState<string | undefined>(undefined)
  /**
   * Set while the upstream `directory.browser` Factory is open. The Factory
   * owns the native or in-app interaction; the panel only observes its
   * picked/cancelled/error conversation.
   */
  const [pickerOpen, setPickerOpen] = useState(false)
  /** Set while an async legacy `pickDirectory()` call is in flight. */
  const [legacyPicking, setLegacyPicking] = useState(false)
  /** Manual absolute-path entry, opened when no usable picker is composed. */
  const [manualAdd, setManualAdd] = useState<{ readonly reason?: string; readonly noPicker?: true } | undefined>(undefined)
  const [manualPath, setManualPath] = useState('')
  /** The `+` control's dropdown, only ever opened while the remote feature is on. */
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  /** The add-remote guided flow's open state. */
  const [remoteWizard, setRemoteWizard] = useState(false)
  /** The widening access change waiting on the confirmation's red button. */
  const [upgradeFor, setUpgradeFor] = useState<{ root: RootView; access: RootAccess } | undefined>(undefined)
  const [aliasFor, setAliasFor] = useState<string | undefined>(undefined)
  const [aliasDraft, setAliasDraft] = useState('')
  const [aliasField, setAliasField] = useState<'alias' | 'aliasId'>('alias')
  const [copiedId, setCopiedId] = useState<string | undefined>(undefined)
  const copyFeedbackTimer = useRef<number | undefined>(undefined)
  const [menuFor, setMenuFor] = useState<string | undefined>(undefined)
  /**
   * Tracked worktree roots awaiting the operator's cleanup confirmation. The
   * section-title batch action and the per-row red delete share this state and
   * therefore one confirmation Modal.
   */
  const [cleanupFor, setCleanupFor] = useState<readonly string[] | undefined>(undefined)
  /** The remote section, read independently of the roots view. */
  const [remoteState, setRemoteState] = useState<{ view?: RemotesView; error?: PanelError }>({})
  /** The standalone SSH management dialog's requested tab; undefined when closed. */
  const [sshDialog, setSshDialog] = useState<SshDialogTab | undefined>(undefined)
  const [sshBindingsOpen, setSshBindingsOpen] = useState(false)
  /** The binding the row menu's Edit entry lands on inside the bindings dialog. */
  const [sshBindingEdit, setSshBindingEdit] = useState<{ environmentId: string; rootId: string } | undefined>(undefined)
  /** The remote row whose register/remove request is in flight, keyed like `copyKey`. */
  const [remoteOp, setRemoteOp] = useState<{ key: string; action: 'register' | 'remove' | 'unbind' } | undefined>(undefined)
  /** Why the last cleanup request failed; it belongs to the confirmation only. */
  const [cleanupError, setCleanupError] = useState<PanelError | undefined>(undefined)
  /**
   * Mirror of `cleanupFor` for async results: a failure that lands after the
   * operator closed the confirmation must go to the panel's own alert instead
   * of reopening it.
   */
  const cleanupForRef = useRef<readonly string[] | undefined>(undefined)
  const rootListRef = useRef<HTMLDivElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const requestEpoch = useRef(0)
  /**
   * Identity of the current legacy `pickDirectory()` invocation. Besides
   * preventing concurrent invocations before React re-renders, it keeps a
   * superseded invocation's settlement from clearing a newer invocation's
   * busy state after a session reset.
   */
  const legacyPickingRef = useRef<object | undefined>(undefined)
  const sessionIdRef = useRef(props.sessionId)
  sessionIdRef.current = props.sessionId
  /** Prevents a missing Factory's fallback effect from firing more than once per request. */
  const factoryMissing = useRef(false)
  /** Subtree in which the upstream directory Factory occurrence mounts. */
  const factoryFrameRef = useRef<HTMLSpanElement | null>(null)
  /** The local-add trigger a picker was launched from, for focus restoration after cancellation. */
  const addButtonRef = useRef<HTMLButtonElement | null>(null)
  /** Set when a picker ends without a candidate; consumed only after the trigger is enabled again. */
  const restoreAddFocus = useRef(false)
  /** Fences remote-section answers independently of roots answers. */
  const remoteEpoch = useRef(0)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      requestEpoch.current += 1
      window.clearTimeout(copyFeedbackTimer.current)
    }
  }, [])

  const requestBase = useCallback((): { sessionId: string } | undefined => {
    const current = props.sessionId?.()
    return current === undefined || current === '' ? undefined : { sessionId: current }
  }, [props.sessionId])

  // The dialog is modal: it takes focus when it opens, Escape closes it, and
  // Tab cycles within it instead of escaping into the sidebar behind it.
  useEffect(() => { dialogRef.current?.focus() }, [])

  // Measure the tallest row after roots change and when rows wrap or unwrap.
  // CSS uses this as the list floor, bounded by the viewport cap.
  useLayoutEffect(() => {
    const list = rootListRef.current
    if (list === null) return undefined
    const apply = (): void => {
      const height = measureRootRowHeight(list)
      if (height > 0) list.style.setProperty('--mrfw-root-row-height', `${height}px`)
      else list.style.removeProperty('--mrfw-root-row-height')
    }
    apply()
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(apply)
    list.querySelectorAll<HTMLElement>('.mrfw-row').forEach(row => observer.observe(row))
    return () => {
      observer.disconnect()
      list.style.removeProperty('--mrfw-root-row-height')
    }
  }, [state.view?.roots])
  const picking = pickerOpen || legacyPicking

  // Disabling the Add trigger while a renderless native picker runs drops its
  // DOM focus. Cancellation produces no follow-up modal, so once React has
  // enabled the trigger again put focus back there; if the trigger itself is
  // unavailable, the dialog is the safe in-modal fallback.
  useEffect(() => {
    if (!restoreAddFocus.current || picking) return
    restoreAddFocus.current = false
    const trigger = addButtonRef.current
    if (trigger?.isConnected === true && !trigger.disabled) {
      trigger.focus()
      return
    }
    dialogRef.current?.focus()
  }, [picking])

  const onDialogKeyDown = (event: ReactKeyboardEvent): void => {
    if (event.key === 'Escape') {
      // An open menu or the upgrade confirmation owns Escape: its own
      // listener closes just that layer, and this handler must not close the
      // dialog underneath it — the portaled dropdown and Modal bubble their
      // events through this dialog's React tree too.
      if (menuFor !== undefined || addMenuOpen || addCandidate !== undefined || remoteWizard || legacyPicking || manualAdd !== undefined
        || upgradeFor !== undefined || cleanupFor !== undefined || sshDialog !== undefined || sshBindingsOpen) return
      event.stopPropagation()
      props.onClose()
      return
    }
    if (event.key !== 'Tab') return
    // While a confirmation owns the topmost modal, Tab belongs to its own
    // focus trap. The portaled Modal still bubbles keys through this dialog's
    // React tree (like Escape above), and trapping here would yank focus to a
    // control behind the active confirmation.
    if (upgradeFor !== undefined || cleanupFor !== undefined || sshDialog !== undefined || sshBindingsOpen
      || addCandidate !== undefined || remoteWizard || legacyPicking || manualAdd !== undefined) return
    const dialog = dialogRef.current
    if (dialog === null) return
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>('button, input, select, [href], [tabindex]:not([tabindex="-1"])'),
    ).filter(element => !element.hasAttribute('disabled'))
    if (focusable.length === 0) {
      event.preventDefault()
      return
    }
    const first = focusable[0]!
    const last = focusable[focusable.length - 1]!
    const active = dialog.ownerDocument.activeElement
    if (event.shiftKey && (active === first || !(active instanceof HTMLElement) || !dialog.contains(active))) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (active === last || !(active instanceof HTMLElement) || !dialog.contains(active))) {
      event.preventDefault()
      first.focus()
    }
  }

  const refresh = useCallback(async () => {
    if (panel === undefined) {
      setState({
        view: undefined,
        error: new PanelError('unavailable', 'no connection'),
        busy: false,
        noSession: false,
      })
      return
    }
    const base = requestBase()
    if (base === undefined) {
      setState({ view: undefined, error: undefined, busy: false, noSession: true })
      return
    }
    const epoch = ++requestEpoch.current
    setState(previous => ({ ...previous, busy: true, noSession: false }))
    try {
      const view = await panel.call('list', base)
      if (!mounted.current || epoch !== requestEpoch.current || props.sessionId?.() !== base.sessionId) return
      setState({ view, error: undefined, busy: false, noSession: false })
      // NOTE: an explicit list is also the host's explicit re-activation
      // request, but it must NOT pop a notice or re-open the Dialog (ADR-0039
      // 第二十次修订 §3.2). The overlay only checks on a session activation.
    } catch (error: unknown) {
      if (!mounted.current || epoch !== requestEpoch.current || props.sessionId?.() !== base.sessionId) return
      setState({ view: undefined, error: asPanelError(error), busy: false, noSession: false })
    }
  }, [panel, requestBase])

  /**
   * Read the remote section. This never opens a remote connection: the host
   * answers from the control-plane state, the deployment manifest, and the
   * registered grants alone. The epoch fences an answer that arrives after a
   * session switch or a newer read.
   */
  const refreshRemotes = useCallback(async (): Promise<void> => {
    const client = props.remotes
    if (client === undefined) return
    const base = requestBase()
    if (base === undefined) return
    const epoch = ++remoteEpoch.current
    try {
      const view = await client.list(base.sessionId)
      if (!mounted.current || epoch !== remoteEpoch.current || props.sessionId?.() !== base.sessionId) return
      setRemoteState({ view })
    } catch (error: unknown) {
      if (!mounted.current || epoch !== remoteEpoch.current) return
      // Keep the last good view like `mutateRemote` does: a transient list
      // failure must not blank the section or drop an open SSH dialog's
      // status into a permanent "loading" state.
      setRemoteState(previous => ({ ...previous, error: asPanelError(error) }))
    }
  }, [props.remotes, requestBase, props.sessionId])

  /** The dialog's "state changed" signal; keeps one refresh path for the section. */
  const refreshRemoteSection = useCallback(() => { void refreshRemotes() }, [refreshRemotes])

  /**
   * Register, remove, or unbind one endpoint. Registration is the host's
   * explicit verify-and-commit action; the section adopts the refreshed view.
   * `unbind` is the personal-custody remove: it revokes the registration first
   * (when one exists), then drops the workspace binding at the current
   * revision, and finally re-reads the section.
   */
  const mutateRemote = useCallback(async (action: 'register' | 'remove' | 'unbind', endpoint: RemoteEndpointView): Promise<void> => {
    const client = props.remotes
    if (client === undefined) return
    const base = requestBase()
    if (base === undefined) return
    const epoch = ++remoteEpoch.current
    setRemoteOp({ key: `remote:${endpoint.environmentId}/${endpoint.rootId}`, action })
    setState(previous => ({ ...previous, busy: true }))
    try {
      let view: RemotesView
      if (action === 'unbind') {
        const ssh = props.ssh
        if (ssh === undefined) throw new PanelError('unavailable', 'personal SSH management is not available')
        // The registration goes first: a failure here leaves a still-bound,
        // retryable row instead of an orphan registration without a binding.
        if (endpoint.state !== 'unregistered') {
          await client.remove(base.sessionId, endpoint.environmentId, endpoint.rootId)
        }
        try {
          const sshState = await ssh.state(base.sessionId)
          await ssh.bindingRemove(base.sessionId, sshState.revision, endpoint.environmentId, endpoint.rootId)
        } catch (error: unknown) {
          // The registration may already be gone: refresh before surfacing
          // the failure so the row shows its real state, then report it.
          try {
            const latest = await client.list(base.sessionId)
            if (mounted.current && epoch === remoteEpoch.current && props.sessionId?.() === base.sessionId) {
              setRemoteState({ view: latest })
            }
          } catch {
            // The list failure must not hide the binding failure.
          }
          throw error
        }
        view = await client.list(base.sessionId)
      } else {
        view = action === 'register'
          ? await client.add(base.sessionId, endpoint.environmentId, endpoint.rootId)
          : await client.remove(base.sessionId, endpoint.environmentId, endpoint.rootId)
      }
      if (!mounted.current || epoch !== remoteEpoch.current || props.sessionId?.() !== base.sessionId) return
      setRemoteState({ view })
    } catch (error: unknown) {
      if (!mounted.current || epoch !== remoteEpoch.current) return
      setRemoteState(previous => ({ ...previous, error: asPanelError(error) }))
    } finally {
      if (mounted.current) {
        setRemoteOp(undefined)
        setState(previous => ({ ...previous, busy: false }))
      }
    }
  }, [props.remotes, props.ssh, requestBase, props.sessionId])

  useEffect(() => { void refresh() }, [refresh])
  useEffect(() => {
    let previous = props.sessionId?.()
    return props.subscribeSession?.(() => {
      const current = props.sessionId?.()
      if (current === previous) return
      previous = current
      requestEpoch.current += 1
      remoteEpoch.current += 1
      setState({ view: undefined, error: undefined, busy: false, noSession: current === undefined })
      setMenuFor(undefined)
      setAddMenuOpen(false)
      setPickerOpen(false)
      legacyPickingRef.current = undefined
      setLegacyPicking(false)
      restoreAddFocus.current = false
      setManualAdd(undefined)
      setManualPath('')
      setAddCandidate(undefined)
      setUpgradeFor(undefined)
      setAliasFor(undefined)
      cleanupForRef.current = undefined
      setCleanupFor(undefined)
      setRemoteState({})
      setSshBindingsOpen(false)
      setSshBindingEdit(undefined)
      setCleanupError(undefined)
      void refresh()
      void refreshRemotes()
    })
  }, [props.subscribeSession, props.sessionId, refresh, refreshRemotes])

  useEffect(() => { void refreshRemotes() }, [refreshRemotes])
  // The settings switch lives on another surface. Follow the shared remote
  // form so an open dialog reflects an enable/disable or custody-mode write
  // immediately, instead of waiting for a remount or a DSH restart.
  useEffect(() => {
    return props.subscribeRemoteSettings?.(() => { void refreshRemotes() })
  }, [props.subscribeRemoteSettings, refreshRemotes])

  /**
   * Submit one change to the host and adopt the view it answers with.
   * @returns whether the host accepted it (the caller decides whether to clear
   *   the input it came from).
   */
  const mutate = useCallback(async (endpoint: 'add' | 'remove' | 'alias' | 'move' | 'setAccess' | 'setAliasId' | 'setSkillsEnabled', payload: Record<string, unknown>): Promise<boolean> => {
    if (panel === undefined) return false
    const base = requestBase()
    if (base === undefined) {
      setState({ view: undefined, error: undefined, busy: false, noSession: true })
      return false
    }
    const epoch = ++requestEpoch.current
    setState(previous => ({ ...previous, busy: true, noSession: false }))
    try {
      const view = await panel.call(endpoint, { ...base, ...payload })
      if (!mounted.current || epoch !== requestEpoch.current || props.sessionId?.() !== base.sessionId) return false
      setState({ view, error: undefined, busy: false, noSession: false })
      return true
    } catch (error: unknown) {
      if (!mounted.current || epoch !== requestEpoch.current || props.sessionId?.() !== base.sessionId) return false
      setState(previous => ({ ...previous, error: asPanelError(error), busy: false }))
      return false
    }
  }, [panel, requestBase])

  /**
   * Open the shared cleanup confirmation for exactly these ids. Any other
   * floating layer closes first, so at most one confirmation is ever visible;
   * a stale error from an earlier attempt never leaks into the new one.
   */
  const openCleanup = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return
    cleanupForRef.current = ids
    setCleanupError(undefined)
    setUpgradeFor(undefined)
    setMenuFor(undefined)
    setCleanupFor(ids)
  }, [])

  /** Dismiss the confirmation without sending anything. */
  const closeCleanup = useCallback(() => {
    cleanupForRef.current = undefined
    setCleanupFor(undefined)
    setCleanupError(undefined)
  }, [])

  /**
   * Drop the confirmation only while it still names this exact id array: a
   * late answer for an older request must never close a re-opened one, and the
   * same ids opened again are a new array.
   */
  const clearCleanupIfCurrent = useCallback((ids: readonly string[]) => {
    if (cleanupForRef.current === ids) cleanupForRef.current = undefined
    setCleanupFor(current => (current === ids ? undefined : current))
  }, [])

  /**
   * Clean up the exact tracked roots the operator selected. Only the worktree
   * channel can perform this: the ids must be sidecar mappings and the owner
   * re-verifies each path. Nothing is removed automatically.
   */
  const runCleanup = useCallback(async (ids: readonly string[]) => {
    const worktrees = props.worktrees
    if (worktrees === undefined || ids.length === 0) return
    const base = requestBase()
    if (base === undefined) {
      setState({ view: undefined, error: undefined, busy: false, noSession: true })
      return
    }
    const epoch = ++requestEpoch.current
    setState(previous => ({ ...previous, busy: true, noSession: false }))
    try {
      const answer = await worktrees.cleanup(base.sessionId, ids)
      if (!mounted.current || epoch !== requestEpoch.current || props.sessionId?.() !== base.sessionId) return
      setState({ view: answer.roots, error: undefined, busy: false, noSession: false })
      clearCleanupIfCurrent(ids)
    } catch (error: unknown) {
      if (!mounted.current || epoch !== requestEpoch.current || props.sessionId?.() !== base.sessionId) return
      const failure = asPanelError(error)
      if (cleanupForRef.current === ids) {
        // The confirmation is still on screen: its own body owns the message,
        // and the panel's alert keeps whatever unrelated error it showed.
        setState(previous => ({ ...previous, busy: false }))
        setCleanupError(failure)
      } else {
        // Closed while the request was in flight: report through the panel's
        // alert instead of reopening the confirmation.
        setState(previous => ({ ...previous, error: failure, busy: false }))
      }
    }
  }, [props.worktrees, props.sessionId, requestBase, clearCleanupIfCurrent])

  /** Close the manual-path dialog without staging anything. */
  const closeManualAdd = useCallback(() => {
    setManualAdd(undefined)
    setManualPath('')
  }, [])

  /** Stage one confirmed path for the trust dialog; an empty or cancelled pick stages nothing. */
  const stagePicked = useCallback((picked: string | null): void => {
    setPickerOpen(false)
    if (picked === null || picked.trim() === '') {
      restoreAddFocus.current = true
      return
    }
    restoreAddFocus.current = false
    setAddCandidate(picked)
  }, [])

  /** A picker dismissal has no follow-up surface; return focus once the trigger is enabled. */
  const cancelPicker = useCallback((): void => {
    restoreAddFocus.current = true
    setPickerOpen(false)
  }, [])

  /**
   * Open the absolute-path entry. Used when no composed picker can answer
   * (no Factory, no legacy picker, or a picker failure), so the operator is not
   * left with a click that silently does nothing. The Host still validates the
   * path in the add request.
   */
  const openManualAdd = useCallback((reason?: string): void => {
    restoreAddFocus.current = false
    setPickerOpen(false)
    setAddMenuOpen(false)
    setManualPath('')
    const trimmed = reason?.trim()
    setManualAdd(trimmed === undefined || trimmed === '' ? {} : { reason: trimmed })
  }, [])

  /** Open manual entry with the dedicated no-picker copy, not as a nested failure reason. */
  const openManualAddNoPicker = useCallback((): void => {
    restoreAddFocus.current = false
    setPickerOpen(false)
    setAddMenuOpen(false)
    setManualPath('')
    setManualAdd({ noPicker: true })
  }, [])

  /**
   * Legacy picker path for hosts without the reusable `directory.browser`
   * Factory. A failure falls through to absolute-path entry instead of a
   * generic toast.
   */
  const addViaPicker = useCallback(async () => {
    if (pickDirectory === undefined) {
      openManualAddNoPicker()
      return
    }
    if (legacyPickingRef.current !== undefined) return
    const invocation = {}
    legacyPickingRef.current = invocation
    setLegacyPicking(true)
    const epoch = requestEpoch.current
    const session = sessionIdRef.current?.()
    try {
      const picked = await pickDirectory()
      if (!mounted.current || epoch !== requestEpoch.current || sessionIdRef.current?.() !== session) return
      if (picked === undefined) {
        openManualAddNoPicker()
        return
      }
      stagePicked(picked)
    } catch (error: unknown) {
      if (!mounted.current || epoch !== requestEpoch.current || sessionIdRef.current?.() !== session) return
      openManualAdd(error instanceof Error ? error.message : String(error))
    } finally {
      if (legacyPickingRef.current === invocation) {
        legacyPickingRef.current = undefined
        if (mounted.current) setLegacyPicking(false)
      }
    }
  }, [pickDirectory, stagePicked, openManualAdd, openManualAddNoPicker])

  /** Render the upstream Factory when present; a missing Factory presses the legacy path once. */
  const factoryMissingFallback = useCallback(() => {
    if (factoryMissing.current) return
    factoryMissing.current = true
    setPickerOpen(false)
    void addViaPicker()
  }, [addViaPicker])

  const startAdd = useCallback(() => {
    // The trigger stays keyboard-focusable while a renderless picker runs so
    // Escape still bubbles through the dialog; repeat activation is blocked
    // here rather than by the native disabled state that evicts DOM focus.
    if (pickerOpen || legacyPickingRef.current !== undefined) return
    if (renderDirectoryBrowser === undefined) {
      void addViaPicker()
      return
    }
    factoryMissing.current = false
    setPickerOpen(true)
  }, [pickerOpen, renderDirectoryBrowser, addViaPicker])

  // The unified Factory renders literally nothing when its selected provider
  // is absent and, by upstream design, never calls back in that state. Give a
  // dynamically loading provider one short grace period, then take the same
  // legacy-picker chain as a missing Factory instead of leaving the dialog
  // with an invisible dead end.
  useEffect(() => {
    if (!pickerOpen || renderDirectoryBrowser === undefined) return undefined
    const timer = window.setTimeout(() => {
      if (!mounted.current || directoryBrowserSurfaceRendered(factoryFrameRef.current)) return
      setPickerOpen(false)
      void addViaPicker()
    }, DIRECTORY_BROWSER_SURFACE_GRACE_MS)
    return () => { window.clearTimeout(timer) }
  }, [pickerOpen, renderDirectoryBrowser, addViaPicker])

  const submitManualPath = useCallback(() => {
    const path = manualPath.trim()
    if (path === '') return
    setAddCandidate(path)
    closeManualAdd()
  }, [manualPath, closeManualAdd])

  /**
   * Re-register one MISSING root in place. The request carries the stored
   * path and deliberately NO access: `registry.add` treats the call as a
   * revive — it keeps the record's access, alias, and identity instead of
   * creating a new registration — which is also why the root limit must not
   * gate this button: a revive consumes no slot. Only `missing` rows get it:
   * a `redirected` registration now names a different directory, and revive
   * never changes the grant's target — replacing it is the explicit
   * remove-then-add flow the redirected hint describes (ADR-0027).
   */
  const reRegister = useCallback(async (root: RootView) => {
    await mutate('add', { path: root.path })
  }, [mutate])

  /** Reveal one root: the answer is the revealed path, not a new view. */
  const reveal = useCallback(async (root: RootView) => {
    if (panel === undefined) return
    const base = requestBase()
    if (base === undefined) {
      setState({ view: undefined, error: undefined, busy: false, noSession: true })
      return
    }
    const epoch = ++requestEpoch.current
    setState(previous => ({ ...previous, busy: true, noSession: false }))
    try {
      await panel.call('reveal', { ...base, entry: entryOf(root) })
      if (!mounted.current || epoch !== requestEpoch.current || props.sessionId?.() !== base.sessionId) return
      setState(previous => ({ ...previous, error: undefined, busy: false }))
    } catch (error: unknown) {
      if (!mounted.current || epoch !== requestEpoch.current || props.sessionId?.() !== base.sessionId) return
      setState(previous => ({ ...previous, error: asPanelError(error), busy: false }))
    }
  }, [panel, requestBase])

  const copyPath = useCallback(async (key: string, path: string) => {
    try {
      await navigator.clipboard.writeText(path)
      if (!mounted.current) return
      window.clearTimeout(copyFeedbackTimer.current)
      setCopiedId(key)
      setState(previous => ({ ...previous, error: undefined }))
      copyFeedbackTimer.current = window.setTimeout(() => { setCopiedId(undefined) }, 1500)
    } catch (error: unknown) {
      // A clipboard refusal is the browser environment's, not the host's, so it
      // is reported here with its own code rather than left silent.
      if (!mounted.current) return
      window.clearTimeout(copyFeedbackTimer.current)
      setCopiedId(undefined)
      setState(previous => ({
        ...previous,
        error: new PanelError('copy-failed', error instanceof Error ? error.message : String(error)),
      }))
    }
  }, [])

  // Retained for a future drag-to-reorder interaction; no ordering controls are shown.
  const _move = useCallback(async (root: RootView, before: RootView | undefined) => {
    await mutate('move', before === undefined
      ? { entry: entryOf(root) }
      : { entry: entryOf(root), beforeEntry: entryOf(before) })
  }, [mutate])

  const roots = state.view?.roots ?? []
  // The host refuses the add as `root-limit-reached` anyway; disabling here is
  // what makes the refusal explain itself before the operator clicks.
  const atLimit = state.view !== undefined && state.view.count >= state.view.limit
  // The settings switch alone picks the `+` control's form — a missing form
  // reads as off, and the remote item additionally needs both clients to run.
  const remoteFeatureOn = useSyncExternalStore(
    props.subscribeRemoteSettings ?? noRemoteSettings,
    () => props.remoteEnabled?.() === true,
    () => false,
  )
  const dependencies = remoteState.view?.dependencies
  const remoteDepsReady = dependencies === undefined || dependencies.code === 'ready'
  const remoteAddPossible = props.remotes !== undefined && props.ssh !== undefined && remoteDepsReady
  // Captured as consts: narrowing does not reach the onCopy closures below.
  const primaryPath = state.view?.primaryRoot
  const workingRoot = workingRootOf(state.view)
  const sessionId = requestBase()?.sessionId
  return (
    <>
    {/* The overlay lives under document.body, not beside the trigger: the
        right sidebar / dockkit panes apply transform/backdrop-filter, which
        would make position:fixed relative to the pane and clip the dialog.
        Key events still reach onDialogKeyDown through React's portal
        bubbling, and the handler's stopPropagation keeps them off upstream
        pane listeners. */}
    {createPortal(
    <div className="mrfw-overlay" role="presentation">
      <div
        className="mrfw-mask"
        role="presentation"
        onClick={event => { if (event.target === event.currentTarget) props.onClose() }}
      />
      <div
        ref={dialogRef}
        tabIndex={-1}
        onKeyDown={onDialogKeyDown}
        className="mrfw-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('panel.title')}
      >
        <div className="mrfw-header">
          <h2 className="mrfw-title">{t('panel.title')}</h2>
          <button
            type="button"
            className="mrfw-close"
            title={t('panel.close')}
            aria-label={t('panel.close')}
            onClick={props.onClose}
          >
            <CloseIcon />
          </button>
        </div>
        <div className="mrfw-body">
          {state.noSession ? (
            <p className="mrfw-note">{t('panel.noSession')}</p>
          ) : (
            <>
          {state.view?.toolAccessInvalid ? <p className="mrfw-note">{t('panel.invalidCap')}</p>
            : (state.view?.cappedTools?.length ?? 0) > 0 ? <p className="mrfw-note">
              {t('panel.toolCaps', { tools: state.view!.cappedTools!.join(', ') })}
            </p> : null}

          <PanelErrorToast error={state.error} t={t} />
          <ErrorToast error={state.view?.unavailable} format={message => message} />
          <section className="mrfw-section">
            <div className="mrfw-sectionTitleRow">
              <span className="mrfw-sectionTitle">{t('panel.primary')}</span>
              <span className="mrfw-sectionNote">{t('panel.primaryNote')}</span>
            </div>
            <WorkspaceRow
              bare
              t={t}
              name={(
                <span className="mrfw-rootNameText">
                  {state.view === undefined ? '…' : (state.view.primaryName ?? basename(state.view.primaryRoot))}
                </span>
              )}
              badges={primaryPath !== undefined && workingRoot === primaryPath ? <span className="mrfw-cwdTag">{t('panel.currentAgentCwd')}</span> : null}
              path={primaryPath}
              copied={copiedId === 'primary'}
              onCopy={primaryPath === undefined ? undefined : () => { void copyPath('primary', primaryPath) }}
            />
          </section>

          <section className="mrfw-section mrfw-sectionAdditional">
            <div className="mrfw-sectionTitleRow mrfw-sectionTitleRowAction">
              <span className="mrfw-sectionTitle">{t('panel.additional')}</span>
              {/* The batch entry sits on its own section's title: it acts on
                  the rows right below it, and the footer keeps its width. */}
              {(state.view?.worktreeCleanupCount ?? 0) > 0 ? (
                <span className="mrfw-sectionAction">
                  <Action
                    variant="danger"
                    pending={state.busy}
                    onClick={() => {
                      openCleanup((state.view?.roots ?? [])
                        .filter(root => root.worktree?.cleanupEligible === true)
                        .map(root => root.id))
                    }}
                  >
                    {t('worktree.cleanupBatch', { count: state.view?.worktreeCleanupCount ?? 0 })}
                  </Action>
                </span>
              ) : null}
            </div>
            <div className="mrfw-rootList" ref={rootListRef}>
              {state.view === undefined ? <p className="mrfw-note">{t('panel.loading')}</p> : null}
              {state.view !== undefined && roots.length === 0 ? (
                <p className="mrfw-note">
                  {t('panel.empty')} {t('panel.emptyHint')}
                </p>
              ) : null}
              {roots.map(root => {
                const key = rowKey(root)
                const IconAccess = root.access === 'read-only' ? IconAccessReadOnly
                  : root.access === 'read-write' ? IconAccessReadWrite : IconAccessInherit
                // Only a confirmed-missing tracked worktree may be cleaned up;
                // every other row keeps its full action set and status text.
                const cleanable = root.worktree?.cleanupEligible === true
                return <WorkspaceRow
                  key={key}
                  t={t}
                  name={<span className="mrfw-rootNameText">{displayNameOf(root)}</span>}
                  badges={<>
                    {workingRoot === root.path ? <span className="mrfw-cwdTag">{t('panel.currentAgentCwd')}</span> : null}
                    {/* The access level rides beside the name as read-only
                        text; changing it stays behind the row's … menu. */}
                    <span className="mrfw-accessBadge">
                      {IconAccess === undefined ? null : <IconAccess size={14} />}
                      {root.effectiveAccess === undefined ? t(accessKey(root.access)) : t('panel.accessEffective', {
                        access: t(accessKey(root.access)),
                        effective: t(`effective.${root.effectiveAccess}`),
                      })}
                    </span>
                  </>}
                  path={root.path}
                  copied={copiedId === key}
                  onCopy={() => { void copyPath(key, root.path) }}
                  trailing={<>
                    {cleanable || root.state === 'available' ? null : (
                      <span title={root.detail} className="mrfw-stateWarn">
                        {t(stateKey(root.state))}
                      </span>
                    )}
                    {cleanable || root.worktree === undefined || root.worktree.state === 'active' ? null : (
                      <span className="mrfw-stateWarn">{t(worktreeStateKey(root.worktree.state))}</span>
                    )}
                    {cleanable || root.worktree?.state !== 'changed' ? null : (
                      <span className="mrfw-note">{t('worktree.pathReused')}</span>
                    )}
                    {cleanable || root.state !== 'missing' ? null : (
                      <IconButton
                        pending={state.busy}
                        onClick={() => { void reRegister(root) }}
                        icon={<IconRefresh />}
                        label={t('panel.reRegister')}
                      />
                    )}
                    {root.state === 'redirected' ? (
                      <span className="mrfw-note">{t('panel.redirectedHint')}</span>
                    ) : null}
                    {cleanable || root.skillsEnabled === undefined ? null : (
                      <IconButton
                        pending={state.busy}
                        pressed={root.skillsEnabled}
                        onClick={() => { void mutate('setSkillsEnabled', { entry: entryOf(root), skillsEnabled: !root.skillsEnabled }) }}
                        icon={<SkillsIcon enabled={root.skillsEnabled} />}
                        label={t('panel.skills')}
                        hint={t(root.skillsEnabled ? 'panel.skillsEnabled' : 'panel.skillsDisabled')}
                      />
                    )}
                    {cleanable ? (
                      // The row's primary action: a red delete that opens the same
                      // confirmation the batch entry does — the path-reuse warning
                      // lives there, not in the row.
                      <IconButton
                        variant="danger"
                        pending={state.busy}
                        onClick={() => { openCleanup([root.id]) }}
                        icon={<IconTrash />}
                        label={t('worktree.cleanup')}
                      />
                    ) : (
                      <IconButton
                        pending={state.busy}
                        onClick={() => { void reveal(root) }}
                        icon={<IconFolderOpen />}
                        label={t('panel.reveal')}
                      />
                    )}
                    <Menu
                      open={menuFor === key}
                      onClose={() => { setMenuFor(undefined) }}
                      items={[
                        { id: 'rename', label: t('panel.rename'), icon: <IconEdit /> },
                        { id: 'alias-id', label: t('panel.aliasIdEdit'), disabled: state.busy },
                        { id: 'access:inherit', label: t('panel.accessInherit'), icon: IconAccessInherit === undefined ? undefined : <IconAccessInherit />, disabled: state.busy || root.access === 'inherit' },
                        { id: 'access:read-only', label: t('panel.accessReadOnly'), icon: IconAccessReadOnly === undefined ? undefined : <IconAccessReadOnly />, disabled: state.busy || root.access === 'read-only' },
                        { id: 'access:read-write', label: t('panel.accessReadWrite'), icon: IconAccessReadWrite === undefined ? undefined : <IconAccessReadWrite />, disabled: state.busy || root.access === 'read-write' },
                        ...(root.worktree?.cleanupEligible === true
                          ? [{ id: 'worktree-cleanup', label: t('worktree.cleanup'), icon: <IconTrash />, danger: true, disabled: state.busy }]
                          : []),
                        { id: 'remove', label: t('panel.remove'), icon: <IconTrash />, danger: true, disabled: state.busy },
                      ]}
                      onSelect={(id) => {
                        setMenuFor(undefined)
                        if (id === 'alias-id') {
                          setAliasField('aliasId')
                          setAliasFor(key)
                          setAliasDraft(root.aliasId ?? '')
                        }
                        if (id === 'rename') {
                          setAliasField('alias')
                          setAliasFor(key)
                          setAliasDraft(root.alias ?? '')
                        }
                        if (id.startsWith('access:')) {
                          const access = id.slice('access:'.length) as RootAccess
                          // Widening what the agent may modify — under ANY session
                          // mode — asks first, through the confirmation layered
                          // over this dialog, not the browser's window.confirm.
                          // Only one confirmation may own the screen: opening
                          // the upgrade layer drops an open cleanup confirmation.
                          if (widensAccess(root.access, access)) { closeCleanup(); setUpgradeFor({ root, access }); return }
                          void mutate('setAccess', { entry: entryOf(root), access })
                        }
                        if (id === 'worktree-cleanup') openCleanup([root.id])
                        if (id === 'remove') void mutate('remove', { entry: entryOf(root) })
                      }}
                      portal
                      align="end"
                      closeOnPointerLeave
                      anchor={(
                        <IconButton
                          pending={state.busy}
                          onClick={() => { setMenuFor(current => (current === key ? undefined : key)) }}
                          icon={<IconEllipsis />}
                          label={t('panel.more')}
                        />
                      )}
                    />
                  </>}
                >
                  {aliasFor === key ? (
                    <span className="mrfw-aliasEditor">
                      <input
                        autoFocus
                        className="mrfw-input mrfw-inputInline"
                        value={aliasDraft}
                        placeholder={t(aliasField === 'aliasId' ? 'panel.aliasIdPlaceholder' : 'panel.aliasPlaceholder')}
                        onChange={event => { setAliasDraft(event.target.value) }}
                      />
                      <Action pending={state.busy} onClick={() => { void mutate(aliasField === 'aliasId' ? 'setAliasId' : 'alias', { entry: entryOf(root), [aliasField]: aliasDraft }).then(ok => { if (ok) setAliasFor(undefined) }) }}>
                        {t('panel.aliasSave')}
                      </Action>
                      <Action onClick={() => { setAliasFor(undefined) }}>{t('panel.aliasCancel')}</Action>
                    </span>
                  ) : null}
                </WorkspaceRow>
              })}
            </div>
          </section>

          {props.remotes === undefined || (remoteState.view !== undefined && (remoteState.view.status.state === 'disabled' || remoteState.view.custodyMode !== 'personal')) ? null : (
            <section className="mrfw-section">
              <div className="mrfw-sectionTitleRow mrfw-sectionTitleRowAction">
                <span className="mrfw-sectionTitle">{t('panel.remoteList')}</span>
                <div className="mrfw-sectionAction mrfw-sshAddRow">
                  <Action disabled={remoteState.view === undefined} onClick={() => setSshDialog('connections')}>
                    {t('panel.remoteManage')}
                  </Action>
                  {remoteDepsReady && props.ssh !== undefined && remoteState.view?.custodyMode === 'personal' && remoteState.view.status.state === 'ready' ? (
                    <Action onClick={() => { setSshBindingEdit(undefined); setSshBindingsOpen(true) }}>{t('panel.remoteBindings')}</Action>
                  ) : null}
                </div>
              </div>
              <PanelErrorToast error={remoteState.error} t={t} />
              {remoteState.view?.custodyMode === 'personal' && remoteState.view.endpoints.some(endpoint => endpoint.state !== 'registered') ? (
                <p className="mrfw-note">{t('panel.remoteRegisterGuide')}</p>
              ) : null}
              {remoteState.view === undefined
                ? (remoteState.error === undefined ? <p className="mrfw-note">{t('panel.loading')}</p> : null)
                : !remoteDepsReady ? <p className="mrfw-note">{t(errorKeyOf(dependencies!.code))}</p>
                : remoteState.view.status.state !== 'ready' ? (
                  <p className="mrfw-note">
                    {t('panel.remoteUnavailable', { reason: remoteStatusText(remoteState.view.status, t) })}
                  </p>
                ) : remoteState.view.endpoints.length === 0 ? (
                  <p className="mrfw-note">{t('panel.remoteEmpty')}</p>
                ) : remoteState.view.endpoints.map(endpoint => {
                  const key = `${endpoint.environmentId}/${endpoint.rootId}`
                  const copyKey = `remote:${key}`
                  const capabilities = remoteCapabilityList(endpoint.capabilities, t)
                  const folderName = endpoint.path.slice(endpoint.path.lastIndexOf('/') + 1) || endpoint.path
                  const IconAccess = endpoint.capabilities.write || endpoint.capabilities.exec || endpoint.capabilities.receive
                    ? IconAccessReadWrite : endpoint.capabilities.read || endpoint.capabilities.send ? IconAccessReadOnly : undefined
                  // The panel row shows where the workspace lives, not just
                  // its POSIX path: personal targets carry the resolved port,
                  // deployment manifests have no port to show.
                  const location = sshLocation(endpoint.target, endpoint.path)
                  return <WorkspaceRow
                    key={key}
                    t={t}
                    name={<span className="mrfw-rootNameText">{folderName}</span>}
                    badges={<>
                      <span className="mrfw-cwdTag" title={endpoint.displayName ?? endpoint.environmentId}>{endpoint.displayName ?? endpoint.environmentId}</span>
                      <span className="mrfw-accessBadge" title={t(remoteStateKey(endpoint.state))}>
                        {IconAccess === undefined ? null : <IconAccess size={14} />}
                        {capabilities}
                      </span>
                    </>}
                    path={location}
                    copied={copiedId === copyKey}
                    onCopy={() => { void copyPath(copyKey, location) }}
                    details={remoteOp?.key === copyKey ? (
                      <StatusLine state="ongoing">
                        {t(remoteOp.action === 'register' ? 'panel.remoteRegistering' : 'panel.remoteRemoving')}
                      </StatusLine>
                    ) : undefined}
                    trailing={<RemoteRootMenu
                      key={sessionId + '/' + endpoint.path}
                      endpoint={endpoint}
                      ssh={remoteState.view?.custodyMode === 'personal' ? props.ssh : undefined}
                      sessionId={sessionId}
                      roots={state.view}
                      t={t}
                      pending={state.busy}
                      open={menuFor === copyKey}
                      onClose={() => setMenuFor(current => current === copyKey ? undefined : current)}
                      onRegistration={action => {
                        setMenuFor(undefined)
                        if (!state.busy) void mutateRemote(action, endpoint)
                      }}
                      onChanged={refreshRemoteSection}
                      onEditBinding={remoteState.view?.status.state === 'ready' ? () => {
                        setMenuFor(undefined)
                        setSshBindingEdit({ environmentId: endpoint.environmentId, rootId: endpoint.rootId })
                        setSshBindingsOpen(true)
                      } : undefined}
                      anchor={<IconButton pending={state.busy}
                        loading={remoteOp?.key === copyKey}
                        onClick={() => setMenuFor(current => current === copyKey ? undefined : copyKey)}
                        icon={<IconEllipsis />} label={t('panel.more')} />}
                    />}
                  />
                })}
            </section>
          )}
          {/* The dialog outlives the section's own render gate: a remote
              switch-off must not unmount it mid-form and lose the operator's
              drafts — `canManage` inside degrades to an unavailable note. */}
          {sshDialog === undefined ? null : (
            <SshManagementDialog
              initialTab={sshDialog}
              ssh={props.ssh}
              sessionId={requestBase()?.sessionId}
              custodyMode={remoteState.view?.custodyMode}
              status={remoteState.view?.status}
              dependencies={dependencies}
              onClose={() => { setSshDialog(undefined) }}
              onChanged={refreshRemoteSection}
              t={t}
            />
          )}
          {sshBindingsOpen && remoteDepsReady && props.ssh !== undefined && sessionId !== undefined
            && remoteState.view?.custodyMode === 'personal' && remoteState.view.status.state === 'ready' ? (
              <SshWorkspaceBindingsDialog key={sessionId} ssh={props.ssh} sessionId={sessionId} remotes={props.remotes} roots={state.view}
                initialEdit={sshBindingEdit}
                onClose={() => { setSshBindingsOpen(false); setSshBindingEdit(undefined) }} onChanged={refreshRemoteSection} t={t} />
            ) : null}
            </>
          )}

          <div className="mrfw-actions">
            {/* A full root store is a state of this add row, not another
                control squeezed between the buttons: the hint takes the line
                above the controls, and both lines sit below the sheet's
                divider (the footer's top border). */}
            {atLimit ? <p className="mrfw-note mrfw-actionsNote">{t('panel.limitReached')}</p> : null}
            {/* With the remote feature ON, `+` carries a hover-open dropdown —
                local addition and the remote guided flow — so the trigger is
                an opener, not the action itself. With it OFF, `+` IS the
                action: a click runs the whole local-add flow (picker, then the
                trust dialog). The wrap stretches so the worktree satellite
                pins right, but the hover-open zone is the trigger alone: the
                wrap's dead space neither opens the menu nor sits outside the
                close region the Menu watches. */}
            {state.noSession ? null : remoteFeatureOn ? (
              <span className="mrfw-addWrap">
                <Menu
                  open={addMenuOpen}
                  onClose={() => setAddMenuOpen(false)}
                  portal
                  side="top"
                  align="start"
                  closeOnPointerLeave
                  className="mrfw-addMenu"
                  items={[
                    {
                      id: 'local',
                      label: t('panel.addLocal'),
                      icon: <IconFolderOpen />,
                      disabled: state.busy || atLimit || picking,
                    },
                    {
                      id: 'remote',
                      label: t('panel.addRemote'),
                      icon: <IconLink />,
                      disabled: state.busy || picking || !remoteAddPossible,
                    },
                  ]}
                  onSelect={id => {
                    setAddMenuOpen(false)
                    if (id === 'local') startAdd()
                    else if (id === 'remote') setRemoteWizard(true)
                  }}
                  anchor={(
                    <button
                      ref={addButtonRef}
                      type="button"
                      className="mrfw-btn mrfw-btnOutline mrfw-addBtn"
                      aria-label={t('panel.add')}
                      aria-haspopup="menu"
                      aria-expanded={addMenuOpen}
                      aria-busy={state.busy || picking || undefined}
                      aria-disabled={state.busy || picking || undefined}
                      onPointerEnter={() => { if (!state.busy && !picking) setAddMenuOpen(true) }}
                      onClick={() => { if (!state.busy && !picking) setAddMenuOpen(open => !open) }}
                    >
                      <IconPlus />
                    </button>
                  )}
                />
              </span>
            ) : (
              <button
                ref={addButtonRef}
                type="button"
                className="mrfw-btn mrfw-btnOutline mrfw-addBtn"
                aria-label={atLimit ? t('panel.limitReached') : t('panel.add')}
                aria-busy={state.busy || picking || undefined}
                aria-disabled={state.busy || atLimit || picking || undefined}
                disabled={state.busy || atLimit}
                onClick={() => { startAdd() }}
              >
                <IconPlus />
              </button>
            )}
            {state.noSession ? null : (
              <Action
                variant="outline"
                disabled={state.busy || atLimit || picking}
                onClick={() => { openManualAdd() }}
              >
                {t('panel.addManual')}
              </Action>
            )}
            {props.worktrees !== undefined && !state.noSession
              && (props.worktreePromptEnabled === undefined || props.worktreePromptEnabled())
              ? (
                <Action
                  variant="outline"
                  onClick={() => {
                    const base = requestBase()
                    if (base !== undefined && requestWorktreePrompt(base.sessionId)) props.onClose()
                  }}
                >
                  {t('worktree.panelOpen')}
                </Action>
              )
              : null}
          </div>
        </div>
      </div>
    </div>,
    document.body,
    )}
    {/* The Host-selected directory picker, rendered through the upstream
        `directory.browser` Factory. A missing Factory (pre-0.2.3-alpha.4
        releases) or a non-slot test harness takes the fallback once. */}
    {pickerOpen && renderDirectoryBrowser !== undefined
      ? (
        <span ref={factoryFrameRef} style={{ display: 'contents' }}>
          {renderDirectoryBrowser(
            'directory.browser',
            {
              open: true,
              busy: false,
              onPicked: stagePicked,
              onCancel: cancelPicker,
              onError: openManualAdd,
            },
            { fallback: <DirectoryFactoryFallback onMissing={factoryMissingFallback} /> },
          )}
        </span>
      )
      : null}
    {/* Manual absolute-path entry when no usable picker is composed or the
        picker itself fails. The Host still validates the path at add. */}
    <Modal
      open={manualAdd !== undefined}
      onClose={closeManualAdd}
      title={t('panel.addManualTitle')}
      description={t('panel.addManualDescription')}
      closeLabel={t('panel.close')}
      className="mrfw-trustDialog"
      footer={(
        <>
          <Action onClick={closeManualAdd}>{t('panel.aliasCancel')}</Action>
          <Action variant="primary" disabled={manualPath.trim() === ''} onClick={submitManualPath}>{t('panel.addConfirm')}</Action>
        </>
      )}
    >
      {manualAdd?.noPicker === true ? (
        <p className="mrfw-note mrfw-manualReason">{t('panel.addManualNoPicker')}</p>
      ) : manualAdd?.reason === undefined ? null : (
        <p className="mrfw-note mrfw-manualReason">{t('panel.addManualReason', { message: manualAdd.reason })}</p>
      )}
      <Input
        data-modal-autofocus=""
        className="mrfw-manualInput"
        aria-label={t('panel.addManualLabel')}
        placeholder={t('panel.addManualPlaceholder')}
        value={manualPath}
        onChange={event => { setManualPath(event.currentTarget.value) }}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || manualPath.trim() === '') return
          event.preventDefault()
          submitManualPath()
        }}
      />
    </Modal>
    {/* The picked path's trust step: the grant is named here together with
        its access level, so only an explicit selection travels in the add. */}
    {addCandidate === undefined ? null : (
      <AddRootConfirm
        path={addCandidate}
        pending={state.busy}
        t={t}
        onCancel={() => setAddCandidate(undefined)}
        onConfirm={access => {
          const path = addCandidate
          void mutate('add', { path, ...(access === undefined ? {} : { access }) })
            .then(ok => { if (ok) setAddCandidate(undefined) })
        }}
      />
    )}
    {/* The add-remote guided flow: environment → binding → registration. */}
    {remoteWizard && remoteDepsReady ? (
      <RemoteWizard
        ssh={props.ssh}
        remotes={props.remotes}
        sessionId={sessionId}
        roots={state.view}
        onClose={() => setRemoteWizard(false)}
        onChanged={refreshRemoteSection}
        t={t}
      />
    ) : null}
    {/* A widening access change asks first: a host-modal confirmation layered
        over this dialog — cancel or a mask click dismisses, the red button
        commits the setAccess mutation. Narrowing changes skip it entirely. */}
    <Modal
      open={upgradeFor !== undefined}
      onClose={() => { setUpgradeFor(undefined) }}
      title={t('panel.accessUpgradeTitle')}
      description={upgradeFor === undefined ? '' : t('panel.accessUpgradeConfirm', { access: t(accessKey(upgradeFor.access)) })}
      closeLabel={t('panel.close')}
      footer={(
        <>
          <Action onClick={() => { setUpgradeFor(undefined) }}>{t('panel.aliasCancel')}</Action>
          <Action
            variant="danger"
            pending={state.busy}
            onClick={() => {
              const pending = upgradeFor
              setUpgradeFor(undefined)
              if (pending !== undefined) {
                void mutate('setAccess', { entry: entryOf(pending.root), access: pending.access })
              }
            }}
          >
            {t('panel.accessUpgradeDo')}
          </Action>
        </>
      )}
    />
    {/* The one cleanup confirmation, shared by the batch title action, the row
        delete and the row menu. It deliberately has its own error slot: a
        cleanup failure belongs to this irreversible action, not to whatever
        unrelated alert the panel body is showing. While the request is in
        flight the footer's cancel disables, and the Modal's own close control
        only dismisses the dialog — the submitted request keeps running and
        still adopts its answer. */}
    <Modal
      open={cleanupFor !== undefined}
      onClose={closeCleanup}
      title={t('worktree.cleanupTitle')}
      description={cleanupFor === undefined ? '' : t('worktree.cleanupConfirm', { count: cleanupFor.length })}
      closeLabel={t('panel.close')}
      footer={(
        <>
          <Action disabled={state.busy} onClick={closeCleanup}>{t('panel.aliasCancel')}</Action>
          <Action
            variant="danger"
            pending={state.busy}
            onClick={() => {
              const ids = cleanupFor
              if (ids !== undefined) void runCleanup(ids)
            }}
          >
            {t('worktree.cleanupDo')}
          </Action>
        </>
      )}
    >
      {cleanupFor === undefined ? null : (
        <p className="mrfw-note">
          {t(cleanupFor.length === 1 ? 'worktree.pathReuse' : 'worktree.pathReuseMany')}
        </p>
      )}
      <PanelErrorToast error={cleanupError} t={t} />
    </Modal>
    </>
  )
}

/**
 * Invisible fallback handed to `renderFactorySlot`. It fires once when the
 * composition has no `directory.browser` definition, taking the legacy picker
 * path without treating a missing Factory as a picker failure.
 * @param props - callback invoked once after the fallback mounts.
 * @returns nothing.
 */
function DirectoryFactoryFallback({ onMissing }: { readonly onMissing: () => void }): ReactNode {
  const fired = useRef(false)
  useEffect(() => {
    if (fired.current) return
    fired.current = true
    onMissing()
  }, [onMissing])
  return null
}

/** Normalize any thrown value into a `PanelError` the dialog can render. */
function asPanelError(error: unknown): PanelError {
  if (error instanceof PanelError) return error
  return new PanelError('fallback', error instanceof Error ? error.message : String(error))
}
