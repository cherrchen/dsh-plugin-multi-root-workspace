/** Stage-6R audit: how the REAL managed remote metadata drives the client's
 * remote row menu — preview and download display, hidden unauthorized
 * operations, and stale-session state.
 *
 * Production functions driven by in-memory fixtures: panelTarget(manifest) ->
 * remoteMetadata(...) -> managedRemoteSource(...) -> createManagedRemotePanel
 * -> dispatch('remotes'). The managed endpoint the metadata projector emits
 * carries actions:['read'], transfers:[], optional search and NO preview/download
 * transport hints; the real row-menu contribution's resolver re-proves the
 * grant against that view at open time.
 *
 * Simulated boundary: `deps.remotes.list` — the browser's RemotesClient
 * RPC transport. The original cases replay the panel value without client
 * parsing. Authority, session gates, observation, authorization, host and
 * list/search ports are in-memory fixtures. The `contextMenus` registry is a host spy (same pattern as
 * client-remote-row-menu.spec.ts); `fileActions` is a host-composition stub.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fail, ok, type Budget, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  REMOTE_FILE_DOWNLOAD_TRANSPORT,
  REMOTE_FILE_PREVIEW_TRANSPORT,
  REMOTE_FILES_SEARCH_TRANSPORT,
} from '../src/remote/files-contract.ts'
import * as installed from '../src/production/installed-authority.ts'
import * as gate from '../src/production/root-gate.ts'
import { createManagedRemotePanel } from '../src/production/managed-remote-panel.ts'
import { managedRemoteSource } from '../src/production/managed-remote-source.ts'
import { panelTarget, remoteMetadata } from '../packages/distribution/src/internal/managed-remote-metadata.ts'
import { installRemoteRowMenus } from '../src/client/files-tree/remote-row-menu.ts'
import { createRemotesClient, type RemotesClient } from '../src/client/remotes-client.ts'
import type { RemotesView } from '../src/remote/panel-contract.ts'
import type { SshFilesIdentity } from '../src/client/file-preview/authorization.ts'
import type { FilesMenuHook } from '../src/client/files-tree/context-menu.ts'
import type { zh } from '../src/client/locales/zh.ts'
import { PANEL_CHANNEL } from '../src/contract.ts'
import { featureOrigin } from './support/feature-fixtures.ts'

const AUTH = 'a'.repeat(64)
const PRIMARY = '/workspace'
const MANAGED_GRANT = 'c'.repeat(64)
const t = ((key: string) => `localized:${key}`) as (key: keyof typeof zh) => string

/** The managed manifest the distribution hands panelTarget: one environment,
 * one binding, stable-path listing, read only — never transfers or extras. */
const MANIFEST = {
  environments: [{ environmentId: 'env-a', platform: 'linux' }],
  bindings: [{
    environmentId: 'env-a', rootId: 'root', primary: PRIMARY,
    directoryListing: 'stable-path', actions: ['read'], fileSearch: 'stable-path',
  }],
}

/** Real metadata chain: manifest -> target -> remoteMetadata -> bound source
 * -> mounted panel. Returns the pieces tests inspect plus the framed view. */
function managedChain() {
  const ctx = { marker: true } as never
  const origin = featureOrigin({ session: 'session/one' })
  const session = { id: origin.session, header: { cwd: PRIMARY } }
  const lives = new Map([[session.id, { session, sessionCwd: PRIMARY }]])
  const host = {
    connection: 1,
    ready: true,
    captureConnection(this: { connection: number }) {
      const original = this.connection
      return () => this.connection === original
    },
    get businessReady() { return this.ready },
  }
  const management: { remoteFiles?: unknown } = {}
  const startup = { host, management, launch: { supervisedEntry: true }, retired: false }
  vi.spyOn(installed, 'installedAuthority').mockImplementation(target => target === ctx ? startup as never : undefined)
  vi.spyOn(gate, 'rootOriginOf').mockImplementation((_ctx, sessionId) =>
    sessionId === origin.session ? ok(origin) as never : fail('session-unavailable', 'no live session') as never)
  vi.spyOn(gate, 'resolveRootLiveSession').mockImplementation((_ctx, ref) =>
    ref === origin && lives.has(session.id)
      ? ok(lives.get(session.id)!) as never
      : fail('session-stale', 'ref is not the live session provenance') as never)
  vi.spyOn(gate, 'recheckLiveSession').mockImplementation((_ctx, live) =>
    Object.is(lives.get(session.id), live) ? ok({}) as never : fail('session-stale', 'live session changed') as never)

  const target = panelTarget(MANIFEST)
  const owner = new AbortController()
  const sessionSignal = new AbortController()
  const deployment = new AbortController()
  const authorize = vi.fn(async ({ purpose }: { purpose: string }) => ok({
    environmentId: 'env-a', rootId: 'root', purpose, grantDigest: MANAGED_GRANT,
    path: '/srv/root', capabilities: { read: true, list: true, 'sftp-search-v1': true },
  }))
  const metadata = remoteMetadata(target!, { authorize } as never,
    ref => ref === origin
      ? { primary: PRIMARY, owner: owner.signal, session: sessionSignal.signal, current: () => true }
      : undefined,
    deployment.signal, new AsyncLocalStorage<() => boolean>(), () => true)
  const remote = {
    current: vi.fn(() => true),
    list: vi.fn(async () => ok({ entries: [{ name: 'a.txt', type: 'file' }], truncated: false })),
    search: vi.fn(async () => ok({ matches: [], incomplete: false, truncated: false })),
    ...metadata,
  }
  const bound = managedRemoteSource(remote)!
  const panel = createManagedRemotePanel(ctx, bound)
  management.remoteFiles = panel
  const managedView = async () => {
    const reply = await panel.dispatch('remotes', { sessionId: origin.session })
    expect(reply.ok).toBe(true)
    if (!reply.ok) throw new Error(reply.error.code)
    return reply.value as RemotesView
  }
  return { ctx, origin, session, lives, management, bound, authorize, panel, managedView, owner, sessionSignal, deployment }
}

/** The menu fixture: host contextMenus registry spy + a remotes client that
 * replays the given view without invoking Connection RPC. */
function menuFixture(options: {
  readonly noHost?: boolean
  readonly list?: RemotesClient['list']
  readonly session?: () => string | undefined
  readonly fileActions?: unknown
  readonly remoteFiles?: { download?: (...args: never[]) => unknown }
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
  const services: Record<string, unknown> = { contextMenus: service }
  if (options.noHost) delete services['contextMenus']
  if (options.fileActions !== undefined) services['fileActions'] = options.fileActions
  const ctx = {
    inject(_names: readonly string[], callback: (scope: unknown) => void): void {
      callback({
        get: (key: string) => (services as Record<string, unknown>)[key],
        effect: (run: () => (() => void) | undefined) => { run() },
      })
    },
  }
  const remotes: RemotesClient = {
    list: options.list ?? vi.fn(async () => { throw new Error('remotes.list unset') }),
    add: vi.fn(async () => { throw new Error('unused') }),
    remove: vi.fn(async () => { throw new Error('unused') }),
  }
  const binder = installRemoteRowMenus(ctx as never, {
    remotes, currentSession: options.session ?? (() => 'session/one'), t,
    remoteFiles: options.remoteFiles as never,
  })
  return { binder, registered, service, active }
}

const hookWith = (captured: { target?: unknown }): FilesMenuHook => () => ({
  getTriggerProps: target => {
    captured.target = target
    return { 'data-menu-bound': '' }
  },
})

const identityFor = (sessionId: string, authorization: string): SshFilesIdentity => ({
  sessionId: sessionId as SshFilesIdentity['sessionId'],
  root: { kind: 'remote', environmentId: 'env-a', rootId: 'root' },
  incarnation: authorization,
})

async function rowMenuTarget(
  fix: ReturnType<typeof menuFixture>,
  identity: SshFilesIdentity,
  relativePath: string,
  kind: 'file' | 'directory',
  preview?: Parameters<NonNullable<ReturnType<typeof menuFixture>['binder']>>[2],
) {
  const captured: { target?: unknown } = {}
  const owner = new AbortController()
  const rowMenu = fix.binder!(hookWith(captured), identity, preview)!
  rowMenu({ root: identity.root, relativePath }, kind, owner.signal)
  const value = (captured.target as { value: never }).value
  const resolution = new AbortController()
  const actions = await fix.registered[0]!.resolve(value, resolution.signal)
  return { actions, owner, resolution, value, captured }
}

const previewPort = () => ({
  canOpen: () => true,
  canOpenIn: () => true,
  open: vi.fn(),
})
const downloadPort = () => ({
  download: vi.fn(async () => new Blob([new Uint8Array([1])])),
})
const fileActions = () => ({ canSaveAs: true, save: vi.fn(async () => ({ status: 'saved' as const })) })

afterEach(() => { vi.restoreAllMocks() })

describe('the real managed metadata drives the row menu', () => {
  it('emits one read-only endpoint: actions [read], transfers [], no preview/download hints', async () => {
    const { managedView, authorize } = managedChain()
    const view = await managedView()
    expect(view.mode).toBe('read-only')
    expect(view.primaryRoot).toBe(PRIMARY)
    expect(view.endpoints).toHaveLength(1)
    const endpoint = view.endpoints[0]!
    expect(endpoint.state).toBe('registered')
    expect(endpoint.actions).toEqual(['read'])
    expect(endpoint.transfers).toEqual([])
    expect(endpoint.capabilities).toEqual({
      read: true, write: false, exec: false, send: false, receive: false,
    })
    expect(endpoint.browseAuthorization).toBe(MANAGED_GRANT)
    expect(endpoint.search).toBe(REMOTE_FILES_SEARCH_TRANSPORT)
    // The menu's preview/download gates key on transport hints the managed
    // endpoint structurally never carries.
    expect('preview' in endpoint).toBe(false)
    expect('download' in endpoint).toBe(false)
    expect(authorize.mock.calls.map(([request]) => request.purpose)).toEqual(['list', 'search'])
  })

  it('shows only copyPath on a file row though preview and download ports exist', async () => {
    const { managedView, origin } = managedChain()
    const view = await managedView()
    const fix = menuFixture({
      list: vi.fn(async () => view),
      fileActions: fileActions(),
      remoteFiles: downloadPort(),
    })
    const identity = identityFor(origin.session, MANAGED_GRANT)
    const preview = previewPort()
    const { actions } = await rowMenuTarget(fix, identity, 'dir/a.txt', 'file', preview)
    expect(actions.map(action => action.id)).toEqual(['copyPath'])
  })

  it('hides preview and download on a directory row too — copyFolder only', async () => {
    const { managedView, origin } = managedChain()
    const view = await managedView()
    const fix = menuFixture({
      list: vi.fn(async () => view), fileActions: fileActions(), remoteFiles: downloadPort(),
    })
    const { actions } = await rowMenuTarget(fix, identityFor(origin.session, MANAGED_GRANT), 'dir', 'directory', previewPort())
    expect(actions.map(action => action.id)).toEqual(['copyPath'])
    expect(actions[0]!.label).toBe('localized:remoteFiles.menu.copyFolder')
  })

  it('copies the managed advertised path joined with the row spelling', async () => {
    const { managedView, origin } = managedChain()
    const view = await managedView()
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      const fix = menuFixture({ list: vi.fn(async () => view) })
      const { actions } = await rowMenuTarget(fix, identityFor(origin.session, MANAGED_GRANT), 'dir/a.txt', 'file')
      await actions[0]!.run?.()
      expect(writeText).toHaveBeenCalledWith('/srv/root/dir/a.txt')
      expect(fix.service.notify).toHaveBeenCalledWith('localized:remoteFiles.menu.copied', true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('answers capability-unsupported if a client calls the managed download trio anyway', async () => {
    const { panel, origin } = managedChain()
    const request = {
      sessionId: origin.session, environmentId: 'env-a', rootId: 'root',
      relativePath: 'dir/a.txt', authorization: MANAGED_GRANT,
    }
    const transfer = { ...request, transferId: '11111111-2222-4333-8444-555555555555' }
    for (const [endpoint, input] of [
      ['remoteFiles.downloadStart', request],
      ['remoteFiles.downloadNext', { ...transfer, offset: 0 }],
      ['remoteFiles.downloadCancel', transfer],
    ] as const) {
      const result = await panel.dispatch(endpoint, input)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.code).toBe('capability-unsupported')
    }
  })
})

describe('the plain remote endpoint keeps its own independent authorization', () => {
  it('offers sidebar, float, copy and download when its view advertises both transports', async () => {
    const plain: RemotesView['endpoints'][number] = {
      environmentId: 'env-a', rootId: 'root', path: '/srv/plain', platform: 'linux',
      state: 'registered' as const, actions: ['read' as const], transfers: [],
      capabilities: { read: true, write: false, exec: false, receive: false, send: false },
      browseAuthorization: AUTH,
      preview: REMOTE_FILE_PREVIEW_TRANSPORT,
      download: REMOTE_FILE_DOWNLOAD_TRANSPORT,
    }
    const view: RemotesView = {
      primaryRoot: '/home/me', mode: 'workspace-write',
      status: { state: 'ready' }, endpoints: [plain],
    }
    const fix = menuFixture({
      list: vi.fn(async () => view),
      fileActions: fileActions(),
      remoteFiles: downloadPort(),
    })
    const preview = previewPort()
    const { actions } = await rowMenuTarget(fix, identityFor('session/one', AUTH), 'a/b.bin', 'file', preview)
    expect(actions.map(action => action.id)).toEqual(['sidebar', 'float', 'copyPath', 'download'])
  })

  it('hands the endpoint grant — not a managed one — to the download port', async () => {
    const plain: RemotesView['endpoints'][number] = {
      environmentId: 'env-a', rootId: 'root', path: '/srv/plain', platform: 'linux',
      state: 'registered' as const, actions: ['read' as const], transfers: [],
      capabilities: { read: true, write: false, exec: false, receive: false, send: false },
      browseAuthorization: AUTH, download: REMOTE_FILE_DOWNLOAD_TRANSPORT,
    }
    const view: RemotesView = {
      primaryRoot: '/home/me', mode: 'workspace-write',
      status: { state: 'ready' }, endpoints: [plain],
    }
    const download = downloadPort()
    const fix = menuFixture({
      list: vi.fn(async () => view),
      fileActions: fileActions(),
      remoteFiles: download,
    })
    const { actions } = await rowMenuTarget(fix, identityFor('session/one', AUTH), 'a/b.bin', 'file')
    const row = actions.find(action => action.id === 'download')
    expect(row).toBeDefined()
    await row!.run!()
    expect(download.download).toHaveBeenCalledWith(
      { sessionId: 'session/one', environmentId: 'env-a', rootId: 'root', authorization: AUTH, relativePath: 'a/b.bin' },
      expect.any(AbortSignal), expect.any(Function))
  })
})

describe('a stale session or dead surface retires the managed rows', () => {
  it('supplies no actions once the current session no longer matches the row', async () => {
    const { managedView, origin } = managedChain()
    const view = await managedView()
    const session = { current: origin.session as string | undefined }
    const fix = menuFixture({
      list: vi.fn(async () => view), session: () => session.current,
      fileActions: fileActions(), remoteFiles: downloadPort(),
    })
    const identity = identityFor(origin.session, MANAGED_GRANT)
    session.current = 'session/two'
    const { actions } = await rowMenuTarget(fix, identity, 'dir/a.txt', 'file', previewPort())
    expect(actions).toEqual([])
  })

  it('kills the captured copyPath callback after a session switch', async () => {
    const { managedView, origin } = managedChain()
    const view = await managedView()
    const session = { current: origin.session as string | undefined }
    const fix = menuFixture({ list: vi.fn(async () => view), session: () => session.current })
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      const identity = identityFor(origin.session, MANAGED_GRANT)
      const { actions } = await rowMenuTarget(fix, identity, 'dir/a.txt', 'file')
      session.current = 'session/two'
      await actions[0]!.run?.()
      expect(writeText).not.toHaveBeenCalled()
      expect(fix.service.notify).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('refuses a discover issued under a different session at the metadata level', async () => {
    const { bound } = managedChain()
    const budget: Budget = Object.freeze({
      signal: new AbortController().signal, deadlineMonoMs: performance.now() + 60_000,
    })
    const foreign = featureOrigin({ session: 'session/two' })
    const result: Result<unknown> = await bound.discover!(foreign, { sessionId: foreign.session }, budget)
    // observe() has no observation for a foreign origin — the metadata
    // projector answers binding-changed; the bound source relays the refusal.
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('binding-changed')
  })

  it('supplies no actions when the refreshed view drops the managed grant or registration', async () => {
    const { managedView, origin } = managedChain()
    const view = await managedView()
    const rotated: RemotesView = {
      ...view,
      endpoints: [{ ...view.endpoints[0]!, browseAuthorization: 'd'.repeat(64) }],
    }
    const gone: RemotesView = { ...view, endpoints: [] }
    const withheld: RemotesView = {
      ...view,
      endpoints: [{ ...view.endpoints[0]!, state: 'withheld' as const }],
    }
    for (const mismatch of [rotated, gone, withheld]) {
      const fix = menuFixture({ list: vi.fn(async () => mismatch) })
      const { actions } = await rowMenuTarget(fix, identityFor(origin.session, MANAGED_GRANT), 'dir/a.txt', 'file', previewPort())
      expect(actions).toEqual([])
    }
  })
})

describe('independent checks with an in-memory Connection RPC seam', () => {
  it.each(['sessionSignal', 'owner', 'deployment'] as const)(
    're-parses the exact managed reply and withdraws a repeated open after %s abort', async kind => {
      const chain = managedChain()
      const call = vi.fn(async (_channel: string, endpoint: string, data: unknown, signal?: AbortSignal) =>
        chain.panel.dispatch(endpoint, data, signal))
      const client = createRemotesClient({ rpc: { call } })
      const fix = menuFixture({ list: client.list, fileActions: fileActions(), remoteFiles: downloadPort() })
      const row = await rowMenuTarget(fix, identityFor(chain.origin.session, MANAGED_GRANT), 'a/b', 'file', previewPort())
      expect(row.actions.map(x => x.id)).toEqual(['copyPath'])
      expect(row.captured.target).toEqual({ kind: 'mrfw-remote-file', value: {
        sessionId: chain.origin.session, environmentId: 'env-a', rootId: 'root', authorization: MANAGED_GRANT,
        relativePath: 'a/b', rowKind: 'file',
      } })
      expect(call).toHaveBeenCalledWith(PANEL_CHANNEL, 'remotes', { sessionId: chain.origin.session }, expect.any(AbortSignal))
      expect(chain.authorize).toHaveBeenCalledTimes(2)
      row.resolution.abort()
      chain[kind].abort()
      expect(await fix.registered[0]!.resolve(row.value, new AbortController().signal)).toEqual([])
      expect(call).toHaveBeenCalledTimes(2)
      expect(chain.authorize).toHaveBeenCalledTimes(2)
    })

  it('refuses a stale discovery during a pending authorization', async () => {
    const chain = managedChain()
    const held = Promise.withResolvers<Awaited<ReturnType<typeof chain.authorize>>>()
    chain.authorize.mockReturnValueOnce(held.promise)
    const client = createRemotesClient({ rpc: { call: (_ch, ep, data, signal) => chain.panel.dispatch(ep, data, signal) } })
    const fix = menuFixture({ list: client.list })
    const pending = rowMenuTarget(fix, identityFor(chain.origin.session, MANAGED_GRANT), 'a/b', 'file')
    expect(chain.authorize).toHaveBeenCalledTimes(1)
    chain.deployment.abort()
    held.resolve(ok({ environmentId: 'env-a', rootId: 'root', purpose: 'list', grantDigest: MANAGED_GRANT,
      path: '/srv/root', capabilities: { read: true, list: true, 'sftp-search-v1': true } }))
    expect((await pending).actions).toEqual([])
    expect(chain.authorize).toHaveBeenCalledTimes(1)
  })

  it('keeps a live list without search when the list grant lacks the hint', async () => {
    const chain = managedChain()
    chain.authorize.mockResolvedValueOnce(ok({ environmentId: 'env-a', rootId: 'root', purpose: 'list', grantDigest: MANAGED_GRANT,
      path: '/srv/root', capabilities: { read: true, list: true, 'sftp-search-v1': false } }))
    const view = await chain.managedView()
    expect(view.endpoints[0]?.search).toBeUndefined()
    expect(chain.authorize).toHaveBeenCalledOnce()
  })

  it('keeps the trigger inert without a menu registry', () => {
    const fix = menuFixture({ noHost: true })
    const identity = identityFor('session/one', MANAGED_GRANT)
    const captured: { target?: unknown } = {}
    const render = fix.binder!(hookWith(captured), identity)
    expect(render?.({ root: identity.root, relativePath: 'file' }, 'file', new AbortController().signal)).toBeUndefined()
    expect(fix.registered).toEqual([])
    expect(captured.target).toBeUndefined()
  })

  it.each(['same', 'rotated', 'hint', 'read'] as const)(
    'checks both the grant and download hint before fake save for ordinary view %s', async change => {
      const ep: RemotesView['endpoints'][number] = {
        environmentId: 'env-a', rootId: 'root', path: '/srv/plain', platform: 'linux', state: 'registered',
        actions: ['read'], transfers: [], capabilities: { read: true, write: false, exec: false, receive: false, send: false },
        browseAuthorization: AUTH, download: REMOTE_FILE_DOWNLOAD_TRANSPORT,
      }
      const initial: RemotesView = { primaryRoot: PRIMARY, mode: 'workspace-write', status: { state: 'ready' }, endpoints: [ep] }
      const later: RemotesView = { ...initial, endpoints: [{ ...ep,
        browseAuthorization: change === 'rotated' ? MANAGED_GRANT : AUTH,
        download: change === 'hint' ? undefined : REMOTE_FILE_DOWNLOAD_TRANSPORT,
        capabilities: { ...ep.capabilities, read: change !== 'read' },
      }] }
      const list = vi.fn(async () => later).mockResolvedValueOnce(initial)
      const save = fileActions()
      const port = downloadPort()
      const fix = menuFixture({ list, fileActions: save, remoteFiles: port })
      const row = await rowMenuTarget(fix, identityFor('session/one', AUTH), 'a/b', 'file', previewPort())
      expect(row.actions.map(x => x.id)).toEqual(['copyPath', 'download'])
      await row.actions[1]!.run!()
      expect(list).toHaveBeenCalledTimes(2)
      expect(port.download).toHaveBeenCalledOnce()
      expect(save.save).toHaveBeenCalledTimes(change === 'same' ? 1 : 0)
    })
})

it.each(['row', 'resolution', 'session'] as const)(
  'drops an in-flight menu answer after %s expiry and bounds its refresh', async kind => {
    const chain = managedChain()
    const view = await chain.managedView()
    const held = Promise.withResolvers<RemotesView>()
    let session: string = chain.origin.session
    const list = vi.fn(async (_id: string, _signal?: AbortSignal) => held.promise)
    const fix = menuFixture({ list, session: () => session })
    const owner = new AbortController()
    const resolution = new AbortController()
    const target: { target?: unknown } = {}
    const identity = identityFor(session, MANAGED_GRANT)
    fix.binder!(hookWith(target), identity)!({ root: identity.root, relativePath: 'dir/a.txt' }, 'file', owner.signal)
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const pending = fix.registered[0]!.resolve((target.target as { value: never }).value, resolution.signal)
    expect(timeout).toHaveBeenCalledWith(3000)
    expect(list).toHaveBeenCalledWith(session, expect.any(AbortSignal))
    if (kind === 'row') owner.abort()
    else if (kind === 'resolution') resolution.abort()
    else session = 'changed'
    if (kind !== 'session') expect(list.mock.calls[0]![1]?.aborted).toBe(true)
    held.resolve(view)
    expect(await pending).toEqual([])
  })
