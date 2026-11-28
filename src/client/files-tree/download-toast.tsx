/**
 * The remote download notice that survives the initiating menu (ADR-0054
 * P4): a `shell.overlay` Toast fed by a snapshot store the row-menu
 * contribution reports into. While bytes stream in, the banner holds up to
 * the transfer's own 120s bound and carries a `cancel` inline action; on
 * settle it announces the native handoff's reported status — `saved` (the
 * Desktop dialog confirmed), `requested` (the browser took the download —
 * it reports the request, never persistence) — then dismisses itself. A
 * failed or cancelled transfer clears the banner; `cancelled` is normal
 * and announces nothing.
 */
import type { ReactNode } from 'react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { IconWarningOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { NS } from '../locales.ts'

/** One notice the overlay renders; `seq` keys the banner so a repeat restarts it. */
export interface RemoteDownloadToastState {
  readonly seq: number
  /** The sanitized basename announced to the user — never a full path. */
  readonly name: string
  readonly received: number
  readonly total: number
  /**
   * `running` carries the cancel affordance; `handing` is the same progress
   * face WITHOUT it — the native save already owns the bytes, so a cancel
   * click would be fake. The rest are terminal announcements.
   */
  readonly status: 'running' | 'handing' | 'saved' | 'requested' | 'failed'
}

/**
 * The notice sink the row-menu contribution reports into. Every method is
 * seq-scoped: two concurrent transfers share the banner, each manages only
 * its own cancellation and dismissal — the newest shown notice displays,
 * and a still-running previous one reappears when the current entry is
 * dismissed.
 */
export interface RemoteDownloadToastSource {
  readonly hooks: { readonly toast: HostObservable<RemoteDownloadToastState | null> }
  /** Upsert this seq's notice — progress updates reuse the same `seq`. */
  readonly show: (state: RemoteDownloadToastState) => void
  /** Drop ONLY this seq's notice; the newest remaining one displays. */
  readonly dismiss: (seq: number) => void
  /** Arm or clear this seq's user-cancel affordance. */
  readonly arm: (seq: number, cancel: (() => void) | undefined) => void
  /** The Cancel action's press, delegated to this seq's armed transfer. */
  readonly cancel: (seq: number) => void
}

/** `running`/`handing` notices are transfers still in flight; the rest are terminal announcements. */
const inProgress = (notice: RemoteDownloadToastState): boolean =>
  notice.status === 'running' || notice.status === 'handing'

/** Create the one notice store the overlay entry shows. */
export function createRemoteDownloadToastSource(): RemoteDownloadToastSource {
  const store = createSnapshotStore<RemoteDownloadToastState | null>(null)
  const notices = new Map<number, RemoteDownloadToastState>()
  const cancels = new Map<number, (() => void) | undefined>()
  // The displayed notice is the newest live seq; dropping it restores the
  // newest still-live one (a still-running previous transfer resurfaces).
  const render = (): void => {
    let newest: RemoteDownloadToastState | null = null
    for (const [seq, state] of notices) {
      if (newest === null || seq > newest.seq) newest = state
    }
    store.set(newest)
  }
  return {
    hooks: { toast: store },
    show: state => {
      // A hidden terminal entry's Toast never renders, so its onDone can
      // never dismiss it — evict every stale terminal on each update rather
      // than resurrecting it when the current notice settles. The map then
      // stays bounded: the in-progress transfers plus one terminal entry.
      for (const [seq, notice] of notices) {
        if (seq !== state.seq && !inProgress(notice)) {
          notices.delete(seq)
          cancels.delete(seq)
        }
      }
      notices.set(state.seq, state)
      render()
    },
    dismiss: seq => { notices.delete(seq); cancels.delete(seq); render() },
    arm: (seq, cancel) => {
      if (cancel === undefined) cancels.delete(seq)
      else cancels.set(seq, cancel)
    },
    cancel: seq => { cancels.get(seq)?.() },
  }
}

/** Props of the `shell.overlay` entry: the notice store, its dismissal, and localized copy. */
export type RemoteDownloadToastProps = PropsRuntime<'shell.overlay'>
  & PropsLocale<typeof NS>
  & InjectFace<Omit<RemoteDownloadToastSource, 'show' | 'arm' | 'cancel'> & { cancel: RemoteDownloadToastSource['cancel'] }>

/** The longest a running banner may hold — the transfer's own deadline. */
const RUNNING_HOLD_MS = 120_000

const fmtBytes = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MiB`
    : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${bytes} B`

/** Render the download progress/settle banner, or null. */
export function RemoteDownloadToast({ useToast, dismiss, cancel, t }: RemoteDownloadToastProps): ReactNode {
  const toast = useToast(current => current)
  if (toast === null) return null
  // Status joins the key so settling remounts the banner: a `handing`
  // progress face would otherwise hold its 120s budget into the terminal
  // announcement instead of getting the terminal Toast's own hold.
  const key = `remote-download-${String(toast.seq)}-${toast.status}`
  if (toast.status === 'running' || toast.status === 'handing') {
    // Only `running` offers cancel — once the bytes are handed to the
    // native save the affordance would be fake.
    return <Toast key={key} holdMs={RUNNING_HOLD_MS}
      text={t('remoteFiles.download.progress', {
        name: toast.name, received: fmtBytes(toast.received), total: fmtBytes(toast.total),
      })}
      actions={toast.status === 'running'
        ? [{ label: t('remoteFiles.download.cancel'), onClick: () => cancel(toast.seq) }]
        : []}
      onDone={() => dismiss(toast.seq)} />
  }
  if (toast.status === 'failed') {
    return <Toast key={key} text={t('remoteFiles.menu.downloadFailed')}
      icon={<IconWarningOutlineRegular />} onDone={() => dismiss(toast.seq)} />
  }
  return <Toast key={key} tone="success"
    text={t(toast.status === 'saved' ? 'remoteFiles.download.saved' : 'remoteFiles.download.requested', { name: toast.name })}
    onDone={() => dismiss(toast.seq)} />
}
