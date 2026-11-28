/**
 * The remote row-menu contribution's regressions (ADR-0054 P2): the
 * captured target carries only the structured remote reference — never an
 * absolute path or a resource URI — and the resolver re-derives the copy
 * path from the live `RemotesView`, dying with the row's owner, the
 * registration, or a session switch.
 */
import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import { installRemoteRowMenus } from '../src/client/files-tree/remote-row-menu.ts'
import { createSshWorkspaceProvider } from '../src/client/files-tree/providers/ssh.ts'
import { rowActions } from '../src/client/files-tree/provider.ts'
import { createRemotePreviewPort } from '../src/client/file-preview/open-port.ts'
import type { RemotePreviewIntegration } from '../src/client/file-preview/install.tsx'
import type { SshFilesIdentity } from '../src/client/file-preview/authorization.ts'
import type { RemotesClient } from '../src/client/remotes-client.ts'
import type { RemotesView } from '../src/remote/panel-contract.ts'
import type { FilesMenuHook } from '../src/client/files-tree/context-menu.ts'
import type { zh } from '../src/client/locales/zh.ts'

const SESSION = 'session-1' as SessionId
const AUTH = 'a'.repeat(64)
const identity: SshFilesIdentity = {
  sessionId: SESSION,
  root: { kind: 'remote', environmentId: 'env-1', rootId: 'r-1' },
  incarnation: AUTH,
}
const t = ((key: string) => `localized:${key}`) as (key: keyof typeof zh) => string

const endpoint = {
  environmentId: 'env-1',
  rootId: 'r-1',
  path: '/srv/app',
  platform: 'linux',
  state: 'registered' as const,
  actions: ['read' as const],
  transfers: [],
  capabilities: { read: true, write: false, exec: false, receive: false, send: false },
  browseAuthorization: AUTH,
  preview: 'sftp-binary-v1',
}
const view = (endpoints: readonly (typeof endpoint)[] = [endpoint]): RemotesView => ({
  primaryRoot: '/home/me',
  mode: 'workspace-write',
  status: { state: 'ready' },
  endpoints,
})

/** One captured menu occurrence — the registry's contribution plus its service spy. */
function fixture(options: {
  readonly list?: RemotesClient['list']
  readonly session?: () => string | undefined
  readonly withService?: boolean
  readonly fileActions?: unknown
  readonly remoteFiles?: { download?: (...args: never[]) => unknown }
  readonly toast?: { show?: unknown; dismiss?: unknown; arm?: unknown; cancel?: unknown; hooks?: unknown }
} = {}) {
  interface Action {
    readonly id: string
    readonly label: string
    readonly failureLabel?: string
    readonly run?: () => void | Promise<void>
  }
  interface Contribution {
    readonly id: string
    readonly target: string
    readonly order: number
    resolve(value: never, signal: AbortSignal): Promise<readonly Action[]>
  }
  const active: { current: { readonly value?: unknown } | null } = { current: null }
  const registered: Contribution[] = []
  const service = {
    active: { getSnapshot: () => active.current },
    close: vi.fn(() => { active.current = null }),
    notify: vi.fn(),
    register: vi.fn((contribution: Contribution) => {
      registered.push(contribution)
      return () => {}
    }),
  }
  const services: Record<string, unknown> = options.withService === false ? {} : { contextMenus: service }
  if (options.fileActions !== undefined) services['fileActions'] = options.fileActions
  const ctx = {
    inject(_names: readonly string[], callback: (scope: unknown) => void): void {
      callback({
        get: (key: string) => services[key],
        effect: (run: () => (() => void) | undefined) => { run() },
      })
    },
  }
  const remotes: RemotesClient = {
    list: options.list ?? vi.fn(async () => view()),
    add: vi.fn(async () => view()),
    remove: vi.fn(async () => view()),
  }
  const currentSession = options.session ?? (() => SESSION)
  const binder = installRemoteRowMenus(ctx as never, {
    remotes, currentSession, t,
    remoteFiles: options.remoteFiles as never,
    toast: options.toast as never,
  })
  return { binder, registered, service, active, remotes, services }
}

/** A hook whose binder records the exact target and handlers it was asked for. */
const hookWith = (captured: { target?: unknown; handlers?: unknown }): FilesMenuHook => () => ({
  getTriggerProps: (target, handlers) => {
    captured.target = target
    captured.handlers = handlers
    return { 'data-menu-bound': '' }
  },
})

describe('the remote row-menu target', () => {
  it('captures only the structured remote reference — no path, no URI, no synthetic key', () => {
    const { binder } = fixture()
    const captured: { target?: unknown } = {}
    const rowMenu = binder!(hookWith(captured), identity)!
    const owner = new AbortController()
    const props = rowMenu({ root: identity.root, relativePath: 'src/app.ts' }, 'file', owner.signal)
    expect(props).toEqual({ 'data-menu-bound': '' })
    const target = captured.target as { kind: string; value: Record<string, unknown> }
    expect(target.kind).toBe('mrfw-remote-file')
    expect(target.value).toEqual({
      sessionId: SESSION,
      environmentId: 'env-1',
      rootId: 'r-1',
      authorization: AUTH,
      relativePath: 'src/app.ts',
      rowKind: 'file',
    })
    const spelling = JSON.stringify(target.value)
    expect(spelling).not.toContain('/srv/app')
    expect(spelling).not.toContain('/mrfw')
    expect(spelling).not.toContain('dsh-resource:')
  })

  it('exposes nothing without a host menu binder or a live registration', () => {
    const { binder } = fixture()
    expect(binder!(undefined, identity)).toBeUndefined()
    // No `contextMenus` service: the contribution never registered, so no row binds.
    const { binder: bare } = fixture({ withService: false })
    const rowMenu = bare!(hookWith({}), identity)!
    expect(rowMenu({ root: identity.root, relativePath: 'f.ts' }, 'file', new AbortController().signal))
      .toBeUndefined()
  })

  it('refuses foreign resources and a root-path file row', () => {
    const { binder } = fixture()
    const rowMenu = binder!(hookWith({}), identity)!
    const owner = new AbortController()
    expect(rowMenu({ root: { kind: 'remote', environmentId: 'env-1', rootId: 'other' }, relativePath: 'f' }, 'file', owner.signal)).toBeUndefined()
    expect(rowMenu({ root: identity.root, relativePath: '../escape' }, 'file', owner.signal)).toBeUndefined()
    expect(rowMenu({ root: identity.root, relativePath: '' }, 'file', owner.signal)).toBeUndefined()
  })
})

describe('the remote row-menu resolver', () => {
  const rowMenuTarget = async (
    fix: ReturnType<typeof fixture>,
    relativePath: string,
    kind: 'file' | 'directory',
    preview?: Parameters<NonNullable<ReturnType<typeof fixture>['binder']>>[2],
  ) => {
    const captured: { target?: unknown } = {}
    const owner = new AbortController()
    const rowMenu = fix.binder!(hookWith(captured), identity, preview)!
    rowMenu({ root: identity.root, relativePath }, kind, owner.signal)
    const value = (captured.target as { value: never }).value
    const resolution = new AbortController()
    const actions = await fix.registered[0]!.resolve(value, resolution.signal)
    return { actions, owner, resolution, value }
  }

  it('offers sidebar, float and copy on a file row — in that order', async () => {
    const fix = fixture()
    const preview = {
      canOpen: () => true,
      canOpenIn: (_resource: unknown, destination: 'sidebar' | 'float') => destination === 'sidebar' || destination === 'float',
      open: vi.fn(),
    }
    const { actions } = await rowMenuTarget(fix, 'src/app.ts', 'file', preview)
    expect(actions.map(action => action.id)).toEqual(['sidebar', 'float', 'copyPath'])
    expect(actions[0]!.label).toBe('localized:remoteFiles.menu.sidebar')
    expect(actions[1]!.label).toBe('localized:remoteFiles.menu.float')
    expect(actions[2]!.label).toBe('localized:remoteFiles.menu.copyFile')
    expect(actions[2]!.failureLabel).toBe('localized:remoteFiles.menu.copyFailed')
  })

  it('offers only the destination the port supports', async () => {
    const fix = fixture()
    const preview = {
      canOpen: () => true,
      canOpenIn: (_resource: unknown, destination: 'sidebar' | 'float') => destination === 'sidebar',
      open: vi.fn(),
    }
    const { actions } = await rowMenuTarget(fix, 'src/app.ts', 'file', preview)
    expect(actions.map(action => action.id)).toEqual(['sidebar', 'copyPath'])
  })

  it('offers only copy on a directory row, spelled for folders', async () => {
    const fix = fixture()
    const { actions } = await rowMenuTarget(fix, 'src', 'directory')
    expect(actions.map(action => action.id)).toEqual(['copyPath'])
    expect(actions[0]!.label).toBe('localized:remoteFiles.menu.copyFolder')
  })

  it('offers copy on a listing-only file row — no preview port needed', async () => {
    const fix = fixture()
    const { actions } = await rowMenuTarget(fix, 'src/app.ts', 'file')
    expect(actions.map(action => action.id)).toEqual(['copyPath'])
  })

  it('copies the server-advertised absolute path joined literally', async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      const fix = fixture()
      const { actions } = await rowMenuTarget(fix, 'src/app.ts', 'file')
      await actions[0]!.run?.()
      expect(writeText).toHaveBeenCalledWith('/srv/app/src/app.ts')
      expect(fix.service.notify).toHaveBeenCalledWith('localized:remoteFiles.menu.copied', true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('supplies no actions when the grant stopped matching the live view', async () => {
    for (const mismatch of [
      view([{ ...endpoint, browseAuthorization: 'b'.repeat(64) }]),
      view([{ ...endpoint, state: 'withheld' as const }]),
      view([{ ...endpoint, capabilities: { ...endpoint.capabilities, read: false } }]),
      view([]),
    ]) {
      const fix = fixture({ list: vi.fn(async () => mismatch) })
      const { actions } = await rowMenuTarget(fix, 'src/app.ts', 'file')
      expect(actions).toEqual([])
    }
  })

  it('answers no actions when the owner dies while the view is pending', async () => {
    let release: (value: RemotesView) => void = () => {}
    const fix = fixture({
      list: vi.fn(() => new Promise<RemotesView>(resolve => { release = resolve })),
    })
    const captured: { target?: unknown } = {}
    const owner = new AbortController()
    const rowMenu = fix.binder!(hookWith(captured), identity)!
    rowMenu({ root: identity.root, relativePath: 'f.ts' }, 'file', owner.signal)
    const value = (captured.target as { value: never }).value
    const resolution = new AbortController()
    const pending = fix.registered[0]!.resolve(value, resolution.signal)
    // A rapid root switch aborts the row's owner mid-resolution.
    owner.abort()
    release(view())
    expect(await pending).toEqual([])
    // A superseded resolution supplies nothing either.
    const second = fix.registered[0]!.resolve((captured.target as { value: never }).value, new AbortController().signal)
    resolution.abort()
    expect(await second).toEqual([])
  })

  it('closes its own open occurrence on owner abort — never another menu', async () => {
    const fix = fixture()
    const captured: { target?: unknown } = {}
    const owner = new AbortController()
    fix.binder!(hookWith(captured), identity)!({ root: identity.root, relativePath: 'f.ts' }, 'file', owner.signal)
    const value = (captured.target as { value: { value: unknown } }).value
    fix.active.current = { value }
    const pending = fix.registered[0]!.resolve(value as never, new AbortController().signal)
    owner.abort()
    await pending
    expect(fix.service.close).toHaveBeenCalledTimes(1)
    // A different occurrence's target is left alone.
    fix.active.current = { value: { other: true } }
    owner.abort()
    expect(fix.service.close).toHaveBeenCalledTimes(1)
  })

  it('a captured callback cannot open or write after abort or a session switch', async () => {
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      const session = { current: SESSION as string | undefined }
      const fix = fixture({ session: () => session.current })
      const preview = {
        canOpen: () => true,
        canOpenIn: () => true,
        open: vi.fn(),
      }
      const { actions, owner } = await rowMenuTarget(fix, 'src/app.ts', 'file', preview)
      owner.abort()
      await actions[0]!.run?.()
      await actions[2]!.run?.()
      expect(preview.open).not.toHaveBeenCalled()
      expect(writeText).not.toHaveBeenCalled()

      const live = await rowMenuTarget(fix, 'src/app.ts', 'file', preview)
      session.current = 'session-2'
      await live.actions[0]!.run?.()
      await live.actions[2]!.run?.()
      expect(preview.open).not.toHaveBeenCalled()
      expect(writeText).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('opens the file through the preview port with the exact destination union', async () => {
    const fix = fixture()
    const preview = { canOpen: () => true, canOpenIn: () => true, open: vi.fn() }
    const { actions } = await rowMenuTarget(fix, 'src/app.ts', 'file', preview)
    const resource = { root: identity.root, relativePath: 'src/app.ts' }
    await actions[0]!.run?.()
    expect(preview.open).toHaveBeenLastCalledWith(resource, { destination: 'sidebar' })
    await actions[1]!.run?.()
    expect(preview.open).toHaveBeenLastCalledWith(resource, { destination: 'float' })
  })
})

describe('the SSH provider menu surface', () => {
  const ref = { root: identity.root, relativePath: 'f.ts' }
  const client = { list: vi.fn(), wait: vi.fn(async () => {}) }

  it('carries the bound row menu and marks menu-only rows reachable', () => {
    const rowMenu = vi.fn(() => ({ 'data-bound': '' }))
    const provider = createSshWorkspaceProvider(identity, client as never, code => code, () => {}, undefined, rowMenu)
    expect(provider.menuOnlyRows).toBe(true)
    const rows = rowActions(provider, new AbortController().signal)
    expect(rows.menu?.menuOnlyRows).toBe(true)
    expect(rows.menu?.trigger('/mrfw/f.ts', 'file')).toEqual({ 'data-bound': '' })
    expect(rowMenu).toHaveBeenCalledWith(ref, 'file', expect.any(AbortSignal))
    // The open port stays guarded by canOpen — a menu-only row's click is a no-op.
    expect(rows.open).toBeUndefined()
  })

  it('stays exactly inert without a binder', () => {
    const provider = createSshWorkspaceProvider(identity, client as never, code => code, () => {})
    expect(provider.rowMenu).toBeUndefined()
    expect(provider.menuOnlyRows).toBeUndefined()
    const rows = rowActions(provider, new AbortController().signal)
    expect(rows.menu).toBeUndefined()
  })
})

describe('the remote preview port destinations', () => {
  const ref = { root: identity.root, relativePath: 'src/inner.ts' }
  const integration = (patch: Partial<RemotePreviewIntegration> = {}) => ({
    canRoute: () => true,
    open: vi.fn(),
    ...patch,
  })

  it('forwards destination and replace-tab placements verbatim', () => {
    const open = vi.fn()
    const port = createRemotePreviewPort(identity, 'prod box', integration({ open }))
    port.open(ref, { destination: 'sidebar' })
    expect(open).toHaveBeenLastCalledWith(identity, 'src/inner.ts', 'prod box', { destination: 'sidebar' }, undefined)
    port.open(ref, { destination: 'float' })
    expect(open).toHaveBeenLastCalledWith(identity, 'src/inner.ts', 'prod box', { destination: 'float' }, undefined)
    port.open(ref, { replaceTab: 'tab-1' as TabId })
    expect(open).toHaveBeenLastCalledWith(identity, 'src/inner.ts', 'prod box', { replaceTab: 'tab-1' }, undefined)
  })

  it('answers canOpenIn from the live route answer — false when the member is absent', () => {
    const destination = { sidebar: true, float: false }
    const port = createRemotePreviewPort(identity, 'prod box', integration({
      canRouteDestination: (_sessionId, d) => d === 'sidebar' ? destination.sidebar : destination.float,
    }))
    expect(port.canOpenIn?.(ref, 'sidebar')).toBe(true)
    expect(port.canOpenIn?.(ref, 'float')).toBe(false)
    // An integration without the member offers no destinations at all.
    const bare = createRemotePreviewPort(identity, 'prod box', integration())
    expect(bare.canOpenIn?.(ref, 'sidebar')).toBe(false)
    expect(bare.canOpenIn?.(ref, 'float')).toBe(false)
  })
})

describe('the remote row-menu download row', () => {
  const hinted = { ...endpoint, download: 'sftp-download-v1' as const }
  const dlView = (endpoints: readonly (typeof hinted)[] = [hinted]): RemotesView => view(endpoints)
  const save = vi.fn(async () => ({ status: 'saved' as const }))
  const fileActions = () => ({ canSaveAs: true, save: save })
  const dlFixture = (options: Parameters<typeof fixture>[0] = {}) => fixture({
    list: vi.fn(async () => dlView()),
    fileActions: fileActions(),
    remoteFiles: { download: vi.fn(async () => new Blob([new Uint8Array([1, 2])])) as never },
    ...options,
  })
  const dlRow = async (fix: ReturnType<typeof fixture>, relativePath = 'a/b.bin', kind: 'file' | 'directory' = 'file') => {
    const captured: { target?: unknown } = {}
    const owner = new AbortController()
    const rowMenu = fix.binder!(hookWith(captured), identity)!
    rowMenu({ root: identity.root, relativePath }, kind, owner.signal)
    const value = (captured.target as { value: never }).value
    const actions = await fix.registered[0]!.resolve(value, new AbortController().signal)
    return { actions, owner }
  }

  it('offers download after copyPath only when hint, port, fileActions and sha256 all hold', async () => {
    const fix = dlFixture()
    const { actions } = await dlRow(fix)
    expect(actions.map(action => action.id)).toEqual(['copyPath', 'download'])
    // The fixture's `fileActions` canSaveAs → the saveAs label and icon.
    expect(actions[1]!.label).toBe('localized:remoteFiles.menu.saveAs')
    expect(actions[1]!.failureLabel).toBe('localized:remoteFiles.menu.downloadFailed')
  })

  it('omits the row without the fresh hint, for a directory, or when a capability is missing', async () => {
    // No `download` hint on the endpoint.
    const noHint = dlFixture({ list: vi.fn(async () => view()) })
    expect((await dlRow(noHint)).actions.map(a => a.id)).toEqual(['copyPath'])
    // Directory rows never offer it.
    const dir = dlFixture()
    expect((await dlRow(dir, 'src', 'directory')).actions.map(a => a.id)).toEqual(['copyPath'])
    // No `fileActions` service on this composition.
    const noActions = dlFixture({ fileActions: undefined })
    expect((await dlRow(noActions)).actions.map(a => a.id)).toEqual(['copyPath'])
    // Client without the optional `download` port.
    const noPort = dlFixture({ remoteFiles: {} })
    expect((await dlRow(noPort)).actions.map(a => a.id)).toEqual(['copyPath'])
  })

  it('runs the verified transfer then hands the sanitized name to the native save', async () => {
    save.mockClear()
    const download = vi.fn(async () => new Blob([new Uint8Array([7, 8])]))
    const fix = dlFixture({ remoteFiles: { download: download as never } })
    const { actions } = await dlRow(fix, 'a/my file<>.bin')
    await actions.find(action => action.id === 'download')!.run!()
    expect(download).toHaveBeenCalledWith(
      { sessionId: SESSION, environmentId: 'env-1', rootId: 'r-1', authorization: AUTH, relativePath: 'a/my file<>.bin' },
      expect.any(AbortSignal), expect.any(Function))
    expect(save).toHaveBeenCalledTimes(1)
    const [source, mode] = save.mock.calls[0]!
    expect(source.url).toBe('about:blank')
    expect(source.name).toBe('my file.bin')
    expect(source.mediaType).toBe('application/octet-stream')
    expect(mode).toBe('saveAs')
    await expect(source.read(new AbortController().signal)).resolves.toBeInstanceOf(Blob)
  })

  it('uses download mode and the download label when the host cannot saveAs', async () => {
    save.mockClear()
    const fix = dlFixture({ fileActions: { canSaveAs: false, save } })
    const { actions } = await dlRow(fix)
    expect(actions[1]!.label).toBe('localized:remoteFiles.menu.download')
    await actions.find(action => action.id === 'download')!.run!()
    expect(save.mock.calls[0]![1]).toBe('download')
  })

  it('a swapped fileActions instance never receives the verified bytes', async () => {
    save.mockClear()
    const fix = dlFixture()
    const { actions } = await dlRow(fix)
    // The resolve-time probe captured the original; swap before the run.
    fix.services['fileActions'] = { canSaveAs: true, save: vi.fn(async () => ({ status: 'saved' as const })) }
    await actions.find(action => action.id === 'download')!.run!()
    expect(save).not.toHaveBeenCalled()
    expect((fix.services['fileActions'] as { save: unknown }).save).not.toHaveBeenCalled()
  })

  it('sanitizes Windows forbidden characters, trailing dots and reserved device names', async () => {
    save.mockClear()
    for (const [relativePath, expected] of [
      ['a/my file<>.bin', 'my file.bin'],
      ['CON.txt', '_CON.txt'],
      ['com3', '_com3'],
      ['a/lpt9.log', '_lpt9.log'],
      ['ok.txt', 'ok.txt'],
      ['a/name.', 'name'],
    ] as const) {
      const fix = dlFixture()
      const { actions } = await dlRow(fix, relativePath)
      save.mockClear()
      await actions.find(action => action.id === 'download')!.run!()
      expect(save.mock.calls[0]![0].name).toBe(expected)
    }
  })

  it('revalidates the live grant after the transfer and never reaches the native save on a revoke', async () => {
    save.mockClear()
    const fix = dlFixture({
      list: vi.fn()
        .mockResolvedValueOnce(dlView())       // resolve-time proof
        .mockResolvedValueOnce(dlView([{ ...hinted, download: undefined } as never])), // post-transfer revoke
    })
    const { actions } = await dlRow(fix)
    await actions.find(action => action.id === 'download')!.run!()
    expect(save).not.toHaveBeenCalled()
    expect(fix.service.notify).toHaveBeenCalledWith('localized:remoteFiles.menu.downloadFailed', false)
  })

  it('reports a transfer failure and reports nothing on user cancel', async () => {
    const failing = dlFixture({ remoteFiles: { download: vi.fn(async () => { throw new Error('wire broke') }) as never } })
    const { actions } = await dlRow(failing)
    await actions.find(action => action.id === 'download')!.run!()
    expect(failing.service.notify).toHaveBeenCalledWith('localized:remoteFiles.menu.downloadFailed', false)

    // A toast-armed cancel aborts the transfer mid-flight: quiet settle.
    let armedCancel: (() => void) | undefined
    const toast = {
      show: vi.fn(), dismiss: vi.fn(), cancel: vi.fn(),
      arm: vi.fn((_seq: number, next: (() => void) | undefined) => { armedCancel = next }),
    }
    const cancelling = dlFixture({
      toast: toast as never,
      remoteFiles: {
        download: vi.fn(async (_req: unknown, signal: AbortSignal) => {
          armedCancel?.()
          signal.throwIfAborted()
          return new Blob()
        }) as never,
      },
    })
    const { actions: cancelActions } = await dlRow(cancelling)
    await cancelActions.find(action => action.id === 'download')!.run!()
    expect(cancelling.service.notify).not.toHaveBeenCalledWith('localized:remoteFiles.menu.downloadFailed', false)
    expect(toast.dismiss).toHaveBeenCalled()
  })

  it('caps two concurrent transfers at the menu owner', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const download = vi.fn(async () => { await gate; return new Blob() })
    const fix = dlFixture({ remoteFiles: { download: download as never } })
    const { actions } = await dlRow(fix)
    const run = actions.find(action => action.id === 'download')!.run!
    const first = run(); const second = run(); const third = run()
    await Promise.resolve()
    expect(download).toHaveBeenCalledTimes(2)
    release()
    await Promise.all([first, second, third])
  })
})
