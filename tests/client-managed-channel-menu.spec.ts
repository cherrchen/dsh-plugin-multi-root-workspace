/** Stage-6R audit: the managed remote row menu driven over a production
 * Connection route with an in-memory HTTP carrier.
 *
 * Production functions: panelTarget -> remoteMetadata ->
 * managedRemoteSource -> createManagedRemotePanel -> dispatch, mounted on a
 * real HostConnectionService whose rpc.handle registers the production
 * webServer route (prefix + auth + the node:http bridge + the rpcFetchHandler
 * envelope decode + fullResponse framing), carried over a synthetic
 * node:http request/response pair with the service's real owner Peer, then
 * decoded by the real createRemotesClient (envelope unwrap + parseRemotesView
 * schema validation) into the real row-menu resolver.
 *
 * Test doubles, named: the installedAuthority / root-gate / live-session
 * seams (no live managed boot exists offline), the `authorizer` admission
 * port, the `webServer` route registry (the route itself is production), the
 * legacy browser authentication port (loopback Host only), the
 * synthetic IncomingMessage/ServerResponse carrier (no sockets, but the real
 * bridge runs), the `contextMenus` host registry, clipboard, preview, download and `fileActions` ports. The
 * client-side rpc.call signal is NOT wired into the synthetic carrier — the
 * panel's own budgets apply — so caller-abort propagation across the channel
 * is out of scope here.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { RemoteEndpointView, RemotesView } from '../src/remote/panel-contract.ts'
import { PANEL_CHANNEL } from '../src/contract.ts'
import {
  REMOTE_FILES_DOWNLOAD_START, REMOTE_FILES_DOWNLOAD_NEXT, REMOTE_FILES_DOWNLOAD_CANCEL,
  REMOTE_FILE_DOWNLOAD_TRANSPORT,
  REMOTE_FILE_PREVIEW_TRANSPORT,
} from '../src/remote/files-contract.ts'
import * as installed from '../src/production/installed-authority.ts'
import * as gate from '../src/production/root-gate.ts'
import { createManagedRemotePanel } from '../src/production/managed-remote-panel.ts'
import { managedRemoteSource } from '../src/production/managed-remote-source.ts'
import { panelTarget, remoteMetadata } from '../packages/distribution/src/internal/managed-remote-metadata.ts'
import { createRemotesClient, type RemotesClient } from '../src/client/remotes-client.ts'
import { PanelError } from '../src/client/panel-client.ts'
import { installRemoteRowMenus } from '../src/client/files-tree/remote-row-menu.ts'
import type { SshFilesIdentity } from '../src/client/file-preview/authorization.ts'
import type { FilesMenuHook } from '../src/client/files-tree/context-menu.ts'
import type { zh } from '../src/client/locales/zh.ts'
import { featureOrigin } from './support/feature-fixtures.ts'

const PRIMARY = '/workspace'
const MANAGED_GRANT = 'c'.repeat(64)
const ROTATED_GRANT = 'd'.repeat(64)
const t = ((key: string) => `localized:${key}`) as (key: keyof typeof zh) => string

const MANIFEST = {
  environments: [{ environmentId: 'env-a', platform: 'linux' }],
  bindings: [{
    environmentId: 'env-a', rootId: 'root', primary: PRIMARY,
    directoryListing: 'stable-path', actions: ['read'],
  }],
}

interface WebRoute {
  readonly kind: string
  readonly path: string
  readonly auth: string
  handler(req: IncomingMessage, res: unknown, peer: unknown): Promise<void>
}

function hasPeerAuth(api: typeof Connection): api is typeof Connection & {
  ConnectionAuthentication: new (ctx: Context) => unknown
  HostConnectionService: new (ctx: Context, trustedHosts: readonly string[]) => Connection.HostConnectionService
} {
  return 'ConnectionAuthentication' in api && typeof api.ConnectionAuthentication === 'function'
}

/** Bind the production route to the in-memory carrier. */
async function realChannel(overrides: { grant?: string } = {}) {
  // The panel host side: managed seams mocked exactly as the managed specs do.
  const panelCtx = { marker: true } as unknown as Context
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
  vi.spyOn(installed, 'installedAuthority').mockImplementation(target => target === panelCtx ? startup as never : undefined)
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
  const grant = overrides.grant ?? MANAGED_GRANT
  const authorize = vi.fn(async ({ purpose }: { purpose: string }) => ok({
    environmentId: 'env-a', rootId: 'root', purpose, grantDigest: grant,
    path: '/srv/root', capabilities: { read: true, list: true },
  }))
  const metadata = remoteMetadata(target!, { authorize } as never,
    ref => ref === origin
      ? { primary: PRIMARY, owner: owner.signal, session: sessionSignal.signal, current: () => true }
      : undefined,
    deployment.signal, new AsyncLocalStorage<() => boolean>(), () => true)
  const remote = {
    current: vi.fn(() => true),
    list: vi.fn(async () => ok({ entries: [], truncated: false })),
    search: vi.fn(async () => ok({ matches: [], incomplete: false, truncated: false })),
    ...metadata,
  }
  const bound = managedRemoteSource(remote)!
  const panel = createManagedRemotePanel(panelCtx, bound)
  management.remoteFiles = panel

  // The real Connection host: WebServer registry is the fixture, the route is
  // production code. The owner Peer is the service's own trusted principal.
  const connCtx = new Context()
  const routes: WebRoute[] = []
  connCtx.provide('webServer', {
    host: '127.0.0.1', protocol: 'http:', port: 0,
    register(route: WebRoute) {
      routes.push(route)
      return () => { routes.splice(routes.indexOf(route), 1) }
    },
  } as never)
  // Older routes authenticate the HTTP request themselves. Newer routes
  // receive the owner Peer admitted by the web server.
  const api = Connection
  const peerAuth = hasPeerAuth(api)
  if (peerAuth) new api.ConnectionAuthentication(connCtx)
  const connection: Connection.HostConnectionService = peerAuth
    ? new api.HostConnectionService(connCtx, [])
    : Reflect.construct(Connection.HostConnectionService, [connCtx, [], {
      isAuthenticated: (request: IncomingMessage) => request.headers.host === '127.0.0.1',
    }])
  const peer = peerAuth ? connection.browserPeer : undefined
  await connection.rpc.handle(PANEL_CHANNEL, async (endpoint, payload, signal) =>
    panel.dispatch(endpoint, payload, signal))
  const route = routes.find(candidate => candidate.path === PANEL_CHANNEL)!

  // One in-memory exchange over the production route: a synthetic
  // IncomingMessage carrying the client-request envelope, a synthetic
  // ServerResponse collecting the framed bytes.
  const exchange = async (endpoint: string, payload: unknown) => {
    const body = Buffer.from(JSON.stringify({
      type: 'client-request', rpcId: 'menu-audit', method: endpoint, payload,
    }))
    const req = Readable.from([body]) as unknown as IncomingMessage
    req.method = 'POST'
    req.url = `${PANEL_CHANNEL}/${endpoint}`
    req.headers = { host: '127.0.0.1', 'content-type': 'application/json' }
    const emitter = new EventEmitter()
    const chunks: Buffer[] = []
    const head = { status: 0, headers: {} as Record<string, string> }
    const res = {
      destroyed: false,
      writableEnded: false,
      on: emitter.on.bind(emitter),
      once: emitter.once.bind(emitter),
      off: emitter.off.bind(emitter),
      writeHead(status: number, headers?: Record<string, string>) {
        head.status = status
        Object.assign(head.headers, headers)
      },
      write(chunk: Uint8Array) { chunks.push(Buffer.from(chunk)); return true },
      end() { res.writableEnded = true },
    }
    await route.handler(req, res, peer)
    return { status: head.status, headers: head.headers, body: Buffer.concat(chunks) }
  }

  // The client half: real createRemotesClient over a shim that only moves the
  // framed bytes — every envelope crossing is the production one.
  const remotes: RemotesClient = createRemotesClient({
    rpc: {
      call: async (channel, endpoint, payload) => {
        expect(channel).toBe(PANEL_CHANNEL)
        const reply = await exchange(endpoint, payload)
        expect(reply.status).toBe(200)
        return (JSON.parse(reply.body.toString('utf8')) as { result: unknown }).result
      },
    },
  })
  return {
    origin, session, lives, management, startup, bound, authorize, panel,
    owner, sessionSignal, deployment, exchange, remotes, connCtx,
  }
}

/** The menu fixture — host registry + service lookup stubs. */
function menuFixture(options: {
  readonly remotes: RemotesClient
  readonly session?: () => string | undefined
  readonly fileActions?: unknown
  readonly remoteFiles?: { download?: (...args: never[]) => unknown }
}) {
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
  if (options.fileActions !== undefined) services['fileActions'] = options.fileActions
  const ctx = {
    inject(_names: readonly string[], callback: (scope: unknown) => void): void {
      callback({
        get: (key: string) => services[key],
        effect: (run: () => (() => void) | undefined) => { run() },
      })
    },
  }
  const binder = installRemoteRowMenus(ctx as never, {
    remotes: options.remotes, currentSession: options.session ?? (() => 'session/one'), t,
    remoteFiles: options.remoteFiles as never,
  })
  return { binder, registered, service }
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
  const actions = await fix.registered[0]!.resolve(value, new AbortController().signal)
  return { actions, owner }
}

const previewPort = () => ({ canOpen: () => true, canOpenIn: () => true, open: vi.fn() })
const downloadPort = () => ({ download: vi.fn(async () => new Blob([new Uint8Array([1])])) })
const fileActions = () => ({ canSaveAs: true, save: vi.fn(async () => ({ status: 'saved' as const })) })

const disposals: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (disposals.length > 0) await disposals.pop()!()
})

describe('the managed view over the real Connection channel', () => {
  it('carries the real framed discovery view through createRemotesClient decoding', async () => {
    const chain = await realChannel()
    disposals.push(async () => { await chain.connCtx.fiber.dispose() })
    const view = await chain.remotes.list(chain.origin.session)
    expect(view.mode).toBe('read-only')
    expect(view.primaryRoot).toBe(PRIMARY)
    expect(view.endpoints).toHaveLength(1)
    const endpoint = view.endpoints[0]!
    expect(endpoint.state).toBe('registered')
    expect(endpoint.actions).toEqual(['read'])
    expect(endpoint.transfers).toEqual([])
    expect(endpoint.browseAuthorization).toBe(MANAGED_GRANT)
    expect('preview' in endpoint).toBe(false)
    expect('download' in endpoint).toBe(false)
    // This manifest omits fileSearch: 'stable-path' and the grant lacks search.
    expect('search' in endpoint).toBe(false)
  })

  it('fails closed on a request the panel schema rejects', async () => {
    const chain = await realChannel()
    disposals.push(async () => { await chain.connCtx.fiber.dispose() })
    // sessionId missing → strict request decode refuses before any admission.
    const reply = await chain.exchange('remotes', {})
    const framed = JSON.parse(reply.body.toString('utf8')) as { result: { ok: boolean; error?: { code: string } } }
    expect(framed.result).toMatchObject({ ok: false, error: { code: 'panel/bad-request' } })
    // An endpoint the panel does not serve refuses the same way.
    const unknown = await chain.exchange('remotes.downloadSomething', { sessionId: chain.origin.session })
    const framed2 = JSON.parse(unknown.body.toString('utf8')) as { result: { ok: boolean } }
    expect(framed2.result).toMatchObject({ ok: false, error: { code: 'panel/bad-request' } })
  })

  it('shows only copyPath on the managed file row when the view crossed the real wire', async () => {
    const chain = await realChannel()
    disposals.push(async () => { await chain.connCtx.fiber.dispose() })
    const fix = menuFixture({
      remotes: chain.remotes, fileActions: fileActions(), remoteFiles: downloadPort(),
    })
    const { actions } = await rowMenuTarget(fix, identityFor(chain.origin.session, MANAGED_GRANT), 'dir/a.txt', 'file', previewPort())
    expect(actions.map(action => action.id)).toEqual(['copyPath'])
  })

  it('copies the managed advertised path through the real wire too', async () => {
    const chain = await realChannel()
    disposals.push(async () => { await chain.connCtx.fiber.dispose() })
    const writeText = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    try {
      const fix = menuFixture({ remotes: chain.remotes })
      const { actions } = await rowMenuTarget(fix, identityFor(chain.origin.session, MANAGED_GRANT), 'dir/a.txt', 'file')
      await actions[0]!.run?.()
      expect(writeText).toHaveBeenCalledWith('/srv/root/dir/a.txt')
      expect(fix.service.notify).toHaveBeenCalledWith('localized:remoteFiles.menu.copied', true)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('session and revocation counterexamples over the real channel', () => {
  it('reports session-unavailable as a PanelError for an unresolvable sessionId', async () => {
    const chain = await realChannel()
    disposals.push(async () => { await chain.connCtx.fiber.dispose() })
    await expect(chain.remotes.list('session/two')).rejects.toThrow(PanelError)
    await expect(chain.remotes.list('session/two')).rejects.toMatchObject({ code: 'session-unavailable' })
    // The resolver converts that refusal into zero actions, not an error row
    // — keep the row's session live so the LIST refusal is what empties it.
    const fix = menuFixture({ remotes: chain.remotes, session: () => 'session/two' })
    const { actions } = await rowMenuTarget(fix, identityFor('session/two', MANAGED_GRANT), 'dir/a.txt', 'file')
    expect(actions).toEqual([])
  })

  it('supplies no actions after the session the row was captured on switched', async () => {
    const chain = await realChannel()
    disposals.push(async () => { await chain.connCtx.fiber.dispose() })
    const session = { current: 'session/one' as string | undefined }
    const fix = menuFixture({ remotes: chain.remotes, session: () => session.current })
    session.current = 'session/two'
    const { actions } = await rowMenuTarget(fix, identityFor(chain.origin.session, MANAGED_GRANT), 'dir/a.txt', 'file')
    expect(actions).toEqual([])
  })

  it('drops all actions when the managed grant digest rotates on a re-list', async () => {
    const chain = await realChannel()
    disposals.push(async () => { await chain.connCtx.fiber.dispose() })
    const list = vi.spyOn(chain.remotes, 'list')
    const initial = await chain.remotes.list(chain.origin.session)
    const captured = initial.endpoints[0]!.browseAuthorization!
    expect(captured).toBe(MANAGED_GRANT)
    const base = chain.authorize.getMockImplementation()!
    chain.authorize.mockImplementation(async request => {
      const result = await base(request)
      if (!result.ok) return result
      return ok({ ...result.value, grantDigest: ROTATED_GRANT })
    })
    const fix = menuFixture({ remotes: chain.remotes })
    const { actions } = await rowMenuTarget(fix, identityFor(chain.origin.session, captured), 'dir/a.txt', 'file')
    expect(list).toHaveBeenCalledTimes(2)
    const refreshed = await list.mock.results[1]!.value as RemotesView
    expect(refreshed.endpoints[0]!.browseAuthorization).toBe(ROTATED_GRANT)
    expect(actions).toEqual([])
  })

  it.each(['owner', 'sessionSignal', 'deployment'] as const)(
    'fails the re-list binding-changed once the %s epoch withdraws, leaving no actions', async key => {
      const chain = await realChannel()
      disposals.push(async () => { await chain.connCtx.fiber.dispose() })
      chain[key].abort()
      await expect(chain.remotes.list(chain.origin.session)).rejects.toMatchObject({ code: 'binding-changed' })
      const fix = menuFixture({ remotes: chain.remotes })
      const { actions } = await rowMenuTarget(fix, identityFor(chain.origin.session, MANAGED_GRANT), 'dir/a.txt', 'file')
      expect(actions).toEqual([])
    })

  it('answers provider-unavailable once the panel unmounts mid-surface', async () => {
    const chain = await realChannel()
    disposals.push(async () => { await chain.connCtx.fiber.dispose() })
    chain.management.remoteFiles = undefined
    await expect(chain.remotes.list(chain.origin.session)).rejects.toMatchObject({ code: 'provider-unavailable' })
    const fix = menuFixture({ remotes: chain.remotes })
    const { actions } = await rowMenuTarget(fix, identityFor(chain.origin.session, MANAGED_GRANT), 'dir/a.txt', 'file')
    expect(actions).toEqual([])
  })
})

describe('menu fixture and managed channel controls', () => {
  it('a plain view offering both transports keeps sidebar, float, copy and download', async () => {
    // The plain (unmanaged) view is a fixture — it does not come through the
    // channel or client decoder. This control exercises the resolver alone.
    const plain: RemoteEndpointView = {
      environmentId: 'env-a', rootId: 'root', path: '/srv/plain', platform: 'linux',
      state: 'registered' as const, actions: ['read' as const], transfers: [],
      capabilities: { read: true, write: false, exec: false, receive: false, send: false },
      browseAuthorization: 'a'.repeat(64),
      preview: REMOTE_FILE_PREVIEW_TRANSPORT,
      download: REMOTE_FILE_DOWNLOAD_TRANSPORT,
    }
    const remotes: RemotesClient = {
      list: vi.fn(async (): Promise<RemotesView> => ({
        primaryRoot: '/home/me', mode: 'workspace-write',
        status: { state: 'ready' }, endpoints: [plain],
      })),
      add: vi.fn(async () => { throw new Error('unused') }),
      remove: vi.fn(async () => { throw new Error('unused') }),
    }
    const fix = menuFixture({ remotes, fileActions: fileActions(), remoteFiles: downloadPort() })
    const identity = identityFor('session/one', 'a'.repeat(64))
    const { actions } = await rowMenuTarget(fix, identity, 'a/b.bin', 'file', previewPort())
    expect(actions.map(action => action.id)).toEqual(['sidebar', 'float', 'copyPath', 'download'])
  })

  it('the managed bound source keeps refusing the download trio as capability-unsupported', async () => {
    const chain = await realChannel()
    disposals.push(async () => { await chain.connCtx.fiber.dispose() })
    const request = {
      sessionId: chain.origin.session, environmentId: 'env-a', rootId: 'root',
      relativePath: 'dir/a.txt', authorization: MANAGED_GRANT,
    }
    const transferId = '11111111-2222-4333-8444-555555555555'
    for (const [method, payload] of [
      [REMOTE_FILES_DOWNLOAD_START, request],
      [REMOTE_FILES_DOWNLOAD_NEXT, { ...request, transferId, offset: 0 }],
      [REMOTE_FILES_DOWNLOAD_CANCEL, { ...request, transferId }],
    ] as const) {
      const reply = await chain.exchange(method, payload)
      expect(reply.status).toBe(200)
      expect(JSON.parse(reply.body.toString('utf8')).result).toMatchObject({
        ok: false, error: { code: 'capability-unsupported' },
      })
    }
  })
})
