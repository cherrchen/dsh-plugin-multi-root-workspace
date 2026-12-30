/** Private supervised remote Files panel, development only. The certified
 * source, the session/origin gate and the installed Authority are fixtures;
 * no deployment credentials or remote I/O. What is verified is the adapter's
 * own discipline: it serves only while mounted on the management row over a
 * live source, each request is re-decoded and resolved to its own session's
 * provenance ref, every await is re-proved before the reply is framed, and
 * only the frozen wire vocabulary — never a raw payload — reaches the wire. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { fail, ok, type Budget, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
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
} from '../../src/remote/files-contract.ts'
import type { ConnectionRpcHandlerResult } from '@deepseek-ai/dsh-client-connection'
import { apply as applyCommand } from '../../src/command.ts'
import { PANEL_CHANNEL } from '../../src/contract.ts'
import * as installed from '../../src/production/installed-authority.ts'
import * as gate from '../../src/production/root-gate.ts'
import {
  createManagedRemotePanel,
  MANAGED_REMOTE_FILES_ENDPOINTS,
  type ManagedRemoteFiles,
} from '../../src/production/managed-remote-panel.ts'

const AUTH = 'a'.repeat(64)
const TRANSFER = '11111111-2222-4333-8444-555555555555'

const endpointView = {
  environmentId: 'env-a1', rootId: 'root-1', path: '/data', platform: 'linux', state: 'registered',
  actions: ['read'], transfers: [], browseAuthorization: AUTH, search: REMOTE_FILES_SEARCH_TRANSPORT,
  capabilities: { read: true, write: false, exec: false, send: false, receive: false },
}
const view = { primaryRoot: '/primary', mode: 'read-only', status: { state: 'ready' }, endpoints: [endpointView] }

const requests = {
  list: (sessionId: string) => ({ sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: '', authorization: AUTH }),
  read: (sessionId: string) => ({ sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: 'dir/a.txt', authorization: AUTH }),
  search: (sessionId: string) => ({ sessionId, environmentId: 'env-a1', rootId: 'root-1', authorization: AUTH, query: 'needle', excludedPaths: [] as string[], includeHidden: false, respectGitignore: true }),
  downloadStart: (sessionId: string) => ({ sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: 'dir/a.txt', authorization: AUTH }),
  downloadNext: (sessionId: string, offset = 0) => ({ sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: 'dir/a.txt', authorization: AUTH, transferId: TRANSFER, offset }),
  downloadCancel: (sessionId: string) => ({ sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: 'dir/a.txt', authorization: AUTH, transferId: TRANSFER }),
  wait: (sessionId: string) => ({ sessionId, environmentId: 'env-a1', rootId: 'root-1', authorization: AUTH }),
} as const

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(ready => { resolve = ready })
  return { promise, resolve }
}

function fixture(options: { serve?: boolean } = {}) {
  const ctx = new Context()
  const sessionA = { id: 'session/原始', header: { cwd: '/primary' } }
  const sessionB = { id: 'session/二号', header: { cwd: '/primary' } }
  const originA = Object.freeze({ session: sessionA.id, epoch: 'epoch/a', hostRun: 'run/1' }) as unknown as OriginRef
  const originB = Object.freeze({ session: sessionB.id, epoch: 'epoch/b', hostRun: 'run/1' }) as unknown as OriginRef
  const origins = new Map<string, OriginRef>([[sessionA.id, originA], [sessionB.id, originB]])
  const lives = new Map<string, { session: unknown }>([[sessionA.id, { session: sessionA }], [sessionB.id, { session: sessionB }]])
  for (const live of lives.values()) Object.assign(live, { sessionCwd: sessionA.header.cwd })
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
    origins.has(sessionId)
      ? ok(origins.get(sessionId)!) as never
      : fail('session-unavailable', 'no live session') as never)
  // Provenance is object identity: the live session resolves only for the
  // exact ref the gate minted for it — a structural clone is never a source.
  vi.spyOn(gate, 'resolveRootLiveSession').mockImplementation((_ctx, ref) =>
    origins.get((ref as OriginRef).session) === ref && lives.has((ref as OriginRef).session)
      ? ok(lives.get((ref as OriginRef).session)!) as never
      : fail('session-stale', 'ref is not the live session provenance') as never)
  vi.spyOn(gate, 'recheckLiveSession').mockImplementation((_ctx, live) =>
    [...lives.values()].includes(live as { session: unknown })
      ? ok({}) as never
      : fail('session-stale', 'live session changed') as never)
  let serving = options.serve ?? true
  const call = (impl: () => Promise<Result<unknown>>) =>
    vi.fn(async (_origin: OriginRef, _request: unknown, _budget: Budget) => await impl())
  const mock = {
    discover: call(async () => ok(view)),
    list: call(async () => ok({ entries: [{ name: 'a.txt', type: 'file' }], truncated: false })),
    read: call(async () => ok({ kind: 'file', size: 4, modifiedAt: 7, complete: true, bytes: new Uint8Array([1, 2, 3, 4]) })),
    search: call(async () => ok({ matches: [{ path: 'dir/a.txt', type: 'file' }], incomplete: false, truncated: false })),
    downloadStart: call(async () => ok({ transferId: TRANSFER, size: 4 })),
    downloadNext: call(async () => ok({ offset: 4, done: true, bytes: new Uint8Array(0), sha256: AUTH })),
    downloadCancel: call(async () => ok({ cancelled: true })),
    authorizationWait: call(async () => ok({ unchanged: true })),
  }
  const source: ManagedRemoteFiles = { current: vi.fn(() => serving), metadataCurrent: () => true, ...mock }
  const registry = { remoteFilesService: { list: vi.fn(), read: vi.fn(), search: vi.fn(), downloadStart: vi.fn(), downloadNext: vi.fn(), downloadCancel: vi.fn(), waitForAuthorizationChange: vi.fn() } }
  ;(ctx as { multiRootRegistry?: unknown }).multiRootRegistry = registry
  const panel = createManagedRemotePanel(ctx, source)
  const mount = () => { management.remoteFiles = panel }
  const stop = () => { serving = false }
  return { ctx, sessionA, sessionB, originA, originB, lives, host, management, startup, source, mock, registry, panel, mount, stop }
}

const failCode = (result: { ok: boolean; error?: { code: string } }) =>
  result.ok ? undefined : result.error?.code

describe('managed remote files panel', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('routes supervised Files through the mounted panel and never through the compatibility Registry', async () => {
    const { ctx, mount, sessionA, mock, registry, originA, startup } = fixture()
    type Handler = (endpoint: string, payload: unknown, signal?: AbortSignal) => Promise<ConnectionRpcHandlerResult>
    const handlers = new Map<string, Handler>()
    ctx.provide('commands', { register: () => () => {} } as never)
    ctx.provide('webServer', {} as never)
    ctx.provide('connection', { rpc: {
      handle(channel: string, handler: Handler) {
        handlers.set(channel, handler)
        return () => handlers.delete(channel)
      },
    } } as never)
    mount()
    applyCommand(ctx)
    await vi.waitFor(() => expect([...handlers.keys()]).toEqual([PANEL_CHANNEL]))
    const invoke = handlers.get(PANEL_CHANNEL)!
    const id = sessionA.id
    const replies = [
      ['remotes', { sessionId: id }],
      [REMOTE_FILES_LIST, requests.list(id)],
      [REMOTE_FILES_READ, requests.read(id)],
      [REMOTE_FILES_SEARCH, requests.search(id)],
      [REMOTE_FILES_DOWNLOAD_START, requests.downloadStart(id)],
      [REMOTE_FILES_DOWNLOAD_NEXT, requests.downloadNext(id, 4)],
      [REMOTE_FILES_DOWNLOAD_CANCEL, requests.downloadCancel(id)],
      [REMOTE_FILES_AUTHORIZATION_WAIT, requests.wait(id)],
    ] as const
    for (const [endpoint, request] of replies) {
      const result = await invoke(endpoint, request)
      expect(result.ok, endpoint).toBe(true)
      if (result.ok && endpoint === REMOTE_FILES_READ) {
        expect(result.attachments?.[0]?.bytes).toEqual(new Uint8Array([1, 2, 3, 4]))
      }
    }
    for (const fn of Object.values(mock)) {
      expect(fn).toHaveBeenCalledTimes(1)
      expect(fn.mock.calls[0]?.[0]).toBe(originA)
    }
    const ctl = new AbortController()
    ctl.abort()
    expect(failCode(await invoke(REMOTE_FILES_LIST, requests.list(id), ctl.signal))).toBe('cancelled')
    startup.retired = true
    expect(failCode(await invoke(REMOTE_FILES_LIST, requests.list(id)))).toBe('provider-unavailable')
    vi.mocked(installed.installedAuthority).mockReturnValue(undefined)
    expect(failCode(await invoke(REMOTE_FILES_LIST, requests.list(id)))).toBe('provider-unavailable')
    expect(mock.list).toHaveBeenCalledTimes(1)
    for (const fn of Object.values(registry.remoteFilesService)) expect(fn).not.toHaveBeenCalled()
  })

  it('accepts only a session and a single registered read-only projection', async () => {
    const { panel, mount, mock, sessionA, stop } = fixture()
    mount()
    const request = { sessionId: sessionA.id }
    expect(failCode(await panel.dispatch('remotes', { ...request, rootId: 'root' }))).toBe('panel/bad-request')
    expect(mock.discover).not.toHaveBeenCalled()
    expect(await panel.dispatch('remotes', request)).toEqual(ok(view))
    for (const invalid of [
      { ...view, primaryRoot: '/other' }, { ...view, endpoints: [endpointView, endpointView] },
      { ...view, status: { state: 'ready', diagnostic: 'private' } },
      ...[{ target: 'private' }, { preview: 'extra' }, { path: '../bad' }, { browseAuthorization: '' },
        { actions: ['read', 'write'] }, { capabilities: { ...endpointView.capabilities, exec: true } },
      ].map(fields => ({ ...view, endpoints: [{ ...endpointView, ...fields }] })),
    ]) {
      mock.discover.mockResolvedValueOnce(ok(invalid))
      expect(failCode(await panel.dispatch('remotes', request))).toBe('provider-unavailable')
    }
    const pending = panel.dispatch('remotes', request)
    stop()
    expect(failCode(await pending)).toBe('provider-unavailable')
  })

  it('checks the original metadata budget after decoding discovery and wait replies', async () => {
    const { panel, mount, source, mock, sessionA } = fixture()
    mount()
    const check = vi.fn((_budget: Budget) => false)
    Object.assign(source, { metadataCurrent: check })
    for (const [endpoint, payload, method] of [
      ['remotes', { sessionId: sessionA.id }, mock.discover],
      [REMOTE_FILES_AUTHORIZATION_WAIT, requests.wait(sessionA.id), mock.authorizationWait],
    ] as const) {
      expect(failCode(await panel.dispatch(endpoint, payload))).toBe('provider-unavailable')
      expect(check.mock.lastCall?.[0]).toBe(method.mock.calls[0]![2])
    }
    expect(check.mock.calls[0]![0]).not.toBe(check.mock.calls[1]![0])
  })

  it('propagates cancellation to discovery and lease budgets and discards late success', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    for (const [endpoint, payload, method] of [
      ['remotes', { sessionId: sessionA.id }, mock.discover],
      [REMOTE_FILES_AUTHORIZATION_WAIT, requests.wait(sessionA.id), mock.authorizationWait],
    ] as const) {
      const controller = new AbortController()
      const pending = panel.dispatch(endpoint, payload, controller.signal)
      controller.abort()
      expect(method.mock.calls[0]![2].signal.aborted).toBe(true)
      expect(failCode(await pending)).toBe('cancelled')
    }
  })

  it('exposes only the seven frozen endpoints and nothing else', () => {
    expect(MANAGED_REMOTE_FILES_ENDPOINTS).toEqual([
      REMOTE_FILES_LIST,
      REMOTE_FILES_READ,
      REMOTE_FILES_SEARCH,
      REMOTE_FILES_DOWNLOAD_START,
      REMOTE_FILES_DOWNLOAD_NEXT,
      REMOTE_FILES_DOWNLOAD_CANCEL,
      REMOTE_FILES_AUTHORIZATION_WAIT,
    ])
  })

  it('refuses construction without the supervised Host and never invents one', async () => {
    const other = new Context()
    const { source } = fixture()
    expect(() => createManagedRemotePanel(other, source)).toThrow('supervised Host is unavailable')
  })

  it('refuses every endpoint until the panel is mounted on the management row', async () => {
    const { panel, mock, sessionA } = fixture()
    for (const endpoint of MANAGED_REMOTE_FILES_ENDPOINTS) {
      const payload = endpoint === REMOTE_FILES_LIST ? requests.list(sessionA.id)
        : endpoint === REMOTE_FILES_READ ? requests.read(sessionA.id)
        : endpoint === REMOTE_FILES_SEARCH ? requests.search(sessionA.id)
        : endpoint === REMOTE_FILES_DOWNLOAD_START ? requests.downloadStart(sessionA.id)
        : endpoint === REMOTE_FILES_DOWNLOAD_NEXT ? requests.downloadNext(sessionA.id)
        : endpoint === REMOTE_FILES_DOWNLOAD_CANCEL ? requests.downloadCancel(sessionA.id)
        : requests.wait(sessionA.id)
      expect(failCode(await panel.dispatch(endpoint, payload))).toBe('provider-unavailable')
    }
    expect(mock.list).not.toHaveBeenCalled()
    expect(mock.read).not.toHaveBeenCalled()
  })

  it('refuses when the managed source is missing or stops serving, and never substitutes the compatibility Registry', async () => {
    const { ctx, management, registry, sessionA } = fixture()
    const empty = createManagedRemotePanel(ctx)
    management.remoteFiles = empty
    expect(failCode(await empty.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id)))).toBe('provider-unavailable')
    management.remoteFiles = undefined

    const { panel, mount, stop, source } = fixture()
    mount()
    stop()
    for (const endpoint of [REMOTE_FILES_LIST, REMOTE_FILES_READ, REMOTE_FILES_SEARCH, REMOTE_FILES_DOWNLOAD_NEXT] as const) {
      const payload = endpoint === REMOTE_FILES_LIST ? requests.list(sessionA.id)
        : endpoint === REMOTE_FILES_READ ? requests.read(sessionA.id)
        : endpoint === REMOTE_FILES_SEARCH ? requests.search(sessionA.id)
        : requests.downloadNext(sessionA.id)
      expect(failCode(await panel.dispatch(endpoint, payload))).toBe('provider-unavailable')
    }
    expect(source.list).not.toHaveBeenCalled()
    expect(registry.remoteFilesService.list).not.toHaveBeenCalled()
    expect(registry.remoteFilesService.read).not.toHaveBeenCalled()
    expect(registry.remoteFilesService.search).not.toHaveBeenCalled()
    expect(registry.remoteFilesService.downloadNext).not.toHaveBeenCalled()
  })

  it('serves list, read, search and the download trio through the strict wire shapes', async () => {
    const { panel, mount, sessionA } = fixture()
    mount()
    expect(await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id))).toEqual({
      ok: true, value: { entries: [{ name: 'a.txt', type: 'file' }], truncated: false },
    })
    const read = await panel.dispatch(REMOTE_FILES_READ, requests.read(sessionA.id))
    expect(read).toEqual({
      ok: true,
      value: { kind: 'file', size: 4, modifiedAt: 7, complete: true, bytes: null },
      attachments: [{ path: ['bytes'], bytes: new Uint8Array([1, 2, 3, 4]) }],
    })
    expect(await panel.dispatch(REMOTE_FILES_SEARCH, requests.search(sessionA.id))).toEqual({
      ok: true, value: { matches: [{ path: 'dir/a.txt', type: 'file' }], incomplete: false, truncated: false },
    })
    expect(await panel.dispatch(REMOTE_FILES_DOWNLOAD_START, requests.downloadStart(sessionA.id))).toEqual({
      ok: true, value: { transferId: TRANSFER, size: 4 },
    })
    const chunk = await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, requests.downloadNext(sessionA.id, 4))
    expect(chunk).toEqual({
      ok: true,
      value: { offset: 4, done: true, bytes: null, sha256: AUTH },
      attachments: [{ path: ['bytes'], bytes: new Uint8Array(0) }],
    })
    expect(await panel.dispatch(REMOTE_FILES_DOWNLOAD_CANCEL, requests.downloadCancel(sessionA.id))).toEqual({
      ok: true, value: { cancelled: true },
    })
    expect(await panel.dispatch(REMOTE_FILES_AUTHORIZATION_WAIT, requests.wait(sessionA.id))).toEqual({
      ok: true, value: { unchanged: true },
    })
  })

  it('resolves each request to its own session provenance ref and hands it through untouched', async () => {
    const { panel, mount, mock, sessionA, sessionB, originA, originB } = fixture()
    mount()
    await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id))
    await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionB.id))
    const [first, second] = mock.list.mock.calls
    expect(first![0]).toBe(originA)
    expect(second![0]).toBe(originB)
    // A request naming no live session resolves nothing and calls nothing.
    expect(failCode(await panel.dispatch(REMOTE_FILES_LIST, requests.list('session/陌生')))).toBe('session-unavailable')
    expect(mock.list).toHaveBeenCalledTimes(2)
    // The origin and budget are all that cross the source boundary.
    expect(first![1]).toEqual(requests.list(sessionA.id))
    expect(first![2].signal).toBeInstanceOf(AbortSignal)
    expect(first![2].deadlineMonoMs).toBeGreaterThan(performance.now())
  })

  it('refuses a request whose session stopped being live, including mid-request', async () => {
    const { panel, mount, mock, sessionA, lives } = fixture()
    mount()
    const held = deferred<Result<unknown>>()
    mock.list.mockImplementationOnce(async () => await held.promise)
    const pending = panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id))
    lives.delete(sessionA.id)
    held.resolve(ok({ entries: [], truncated: false }))
    expect(failCode(await pending)).toBe('session-unavailable')
  })

  it('refuses a single throwing status read without probing again to classify it', async () => {
    const { panel, mount, source, mock, sessionA } = fixture()
    mount()
    const current = vi.mocked(source.current)
    const broken = () => { throw new Error('private source failure') }
    const request = requests.list(sessionA.id)
    current.mockImplementationOnce(broken)
    expect(failCode(await panel.dispatch(REMOTE_FILES_LIST, request))).toBe('provider-unavailable')
    expect(mock.list).not.toHaveBeenCalled()
    const pending = panel.dispatch(REMOTE_FILES_LIST, request)
    const remove = vi.spyOn(mock.list.mock.calls[0]![2].signal, 'removeEventListener')
    current.mockClear().mockImplementationOnce(broken)
    expect(failCode(await pending)).toBe('provider-unavailable')
    expect(current).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    expect((await panel.dispatch(REMOTE_FILES_LIST, request)).ok).toBe(true)
  })

  it('refuses a reply that arrives after the mount, the Authority or the connection changed', async () => {
    for (const disturb of ['unmount', 'retire', 'disconnect', 'unready', 'source-down'] as const) {
      const { panel, mount, mock, sessionA, management, startup, host, stop } = fixture()
      mount()
      const held = deferred<Result<unknown>>()
      mock.list.mockImplementationOnce(async () => await held.promise)
      const pending = panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id))
      if (disturb === 'unmount') management.remoteFiles = { replacement: true }
      else if (disturb === 'retire') startup.retired = true
      else if (disturb === 'disconnect') host.connection += 1
      else if (disturb === 'unready') host.ready = false
      else stop()
      held.resolve(ok({ entries: [], truncated: false }))
      expect(failCode(await pending), disturb).toBe('provider-unavailable')
    }
  })

  it.each(['cancelled', 'timeout'] as const)('keeps %s ahead of a throwing status check', async expected => {
    const { panel, mount, source, mock, sessionA } = fixture()
    mount()
    const caller = new AbortController()
    const pending = panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id), caller.signal)
    vi.mocked(source.current).mockImplementationOnce(() => { throw new Error('private source failure') })
    if (expected === 'cancelled') caller.abort()
    else vi.spyOn(performance, 'now').mockReturnValue(mock.list.mock.calls[0]![2].deadlineMonoMs)
    expect(failCode(await pending)).toBe(expected)
  })

  it('refuses a reply that arrives after the caller cancelled the request', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    const held = deferred<Result<unknown>>()
    mock.list.mockImplementationOnce(async () => await held.promise)
    const caller = new AbortController()
    const pending = panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id), caller.signal)
    caller.abort()
    held.resolve(ok({ entries: [], truncated: false }))
    expect(failCode(await pending)).toBe('cancelled')
  })

  it.each([
    ['timer alone', 'timeout'],
    ['timer then caller', 'timeout'],
    ['caller then timer', 'cancelled'],
    ['deadline then caller', 'timeout'],
    ['deadline alone', 'timeout'],
  ] as const)('preserves the first interruption when the reply is delayed (%s)', async (order, expected) => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    const held = deferred<Result<unknown>>()
    mock.list.mockImplementationOnce(async () => await held.promise)
    const caller = new AbortController()
    const timer = new AbortController()
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal)
    const pending = panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id),
      order === 'timer alone' ? undefined : caller.signal)
    const budget = mock.list.mock.calls[0]![2]
    expect(timeout).toHaveBeenCalledWith(REMOTE_FILES_LIMITS.deadlineMs)
    expect(budget.deadlineMonoMs).toBe(REMOTE_FILES_LIMITS.deadlineMs)
    const reason = new DOMException('fixture', 'TimeoutError')
    if (order === 'caller then timer') caller.abort(reason)
    if (order.startsWith('timer')) timer.abort(reason)
    if (!order.startsWith('timer')) clock.mockReturnValue(budget.deadlineMonoMs)
    if (order.endsWith('then caller')) caller.abort(reason)
    if (order === 'caller then timer') timer.abort(reason)
    expect(budget.signal.aborted).toBe(order !== 'deadline alone')
    held.resolve(ok({ entries: [], truncated: false }))
    expect(failCode(await pending)).toBe(expected)
  })

  it('bounds every endpoint by its contract budget, merged with the caller signal', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    const before = performance.now()
    await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id))
    const list = mock.list.mock.calls[0]![2]
    expect(list.deadlineMonoMs - before).toBeGreaterThan(REMOTE_FILES_LIMITS.deadlineMs - 2_000)
    expect(list.deadlineMonoMs - before).toBeLessThanOrEqual(REMOTE_FILES_LIMITS.deadlineMs + 1)
    await panel.dispatch(REMOTE_FILES_READ, requests.read(sessionA.id))
    expect(mock.read.mock.calls[0]![2].deadlineMonoMs - before)
      .toBeGreaterThan(REMOTE_FILE_PREVIEW_LIMITS.deadlineMs - 2_000)
    await panel.dispatch(REMOTE_FILES_SEARCH, requests.search(sessionA.id))
    expect(mock.search.mock.calls[0]![2].deadlineMonoMs - before)
      .toBeGreaterThan(REMOTE_FILES_SEARCH_LIMITS.deadlineMs - 2_000)
    await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, requests.downloadNext(sessionA.id))
    expect(mock.downloadNext.mock.calls[0]![2].deadlineMonoMs - before)
      .toBeGreaterThan(REMOTE_FILES_DOWNLOAD_LIMITS.idleMs - 2_000)
    await panel.dispatch(REMOTE_FILES_AUTHORIZATION_WAIT, requests.wait(sessionA.id))
    const wait = mock.authorizationWait.mock.calls[0]![2]
    expect(wait.deadlineMonoMs - before)
      .toBeGreaterThan(REMOTE_FILES_LIMITS.waitLeaseMs + REMOTE_FILES_LIMITS.waitAdmissionMs - 2_000)
    const caller = new AbortController()
    await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id), caller.signal)
    const merged = mock.list.mock.calls.at(-1)![2]
    caller.abort()
    expect(merged.signal.aborted).toBe(true)
  })

  it('rejects a whole file or a foreign offset posing as one download frame', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    // The remoteDownload whole-blob shape can never stand in for a transfer.
    mock.downloadStart.mockResolvedValueOnce(ok({ bytes: new Uint8Array([1, 2, 3, 4]), size: 4, sha256: AUTH }))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_START, requests.downloadStart(sessionA.id))))
      .toBe('invalid-download')
    // A commit frame carrying bytes is not a frame.
    mock.downloadNext.mockResolvedValueOnce(ok({ offset: 0, done: true, bytes: new Uint8Array([1]), sha256: AUTH }))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, requests.downloadNext(sessionA.id))))
      .toBe('invalid-download')
    // A data frame over the bounded block size is not a frame.
    mock.downloadNext.mockResolvedValueOnce(ok({ offset: 0, done: false, bytes: new Uint8Array(REMOTE_FILES_DOWNLOAD_LIMITS.blockBytes + 1) }))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, requests.downloadNext(sessionA.id))))
      .toBe('invalid-download')
    // A frame at an offset the request never asked for is not this pull's frame.
    mock.downloadNext.mockResolvedValueOnce(ok({ offset: 5, done: false, bytes: new Uint8Array([1]) }))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, requests.downloadNext(sessionA.id))))
      .toBe('invalid-download')
  })

  it.each([
    ['invalid-listing', REMOTE_FILES_LIST, 'list', { entries: 'not-an-array', truncated: false }],
    ['invalid-listing', REMOTE_FILES_LIST, 'list', { entries: [{ name: '../escape', type: 'file' }], truncated: false }],
    ['invalid-content', REMOTE_FILES_READ, 'read', { kind: 'file', size: 5, complete: true, bytes: new Uint8Array([1, 2, 3, 4]) }],
    ['invalid-content', REMOTE_FILES_READ, 'read', { kind: 'file', size: 4, complete: false, bytes: new Uint8Array([1, 2, 3, 4]) }],
    ['invalid-search', REMOTE_FILES_SEARCH, 'search', { matches: [{ path: '/absolute', type: 'file' }], incomplete: false, truncated: false }],
    ['invalid-download', REMOTE_FILES_DOWNLOAD_CANCEL, 'downloadCancel', { cancelled: false }],
    ['provider-unavailable', REMOTE_FILES_AUTHORIZATION_WAIT, 'authorizationWait', { unchanged: false }],
  ] as const)('rejects a malformed %s reply instead of framing it', async (code, endpoint, method, reply) => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    mock[method].mockResolvedValueOnce(ok(reply))
    const payload = endpoint === REMOTE_FILES_LIST ? requests.list(sessionA.id)
      : endpoint === REMOTE_FILES_READ ? requests.read(sessionA.id)
      : endpoint === REMOTE_FILES_SEARCH ? requests.search(sessionA.id)
      : endpoint === REMOTE_FILES_DOWNLOAD_CANCEL ? requests.downloadCancel(sessionA.id)
      : requests.wait(sessionA.id)
    expect(failCode(await panel.dispatch(endpoint, payload))).toBe(code)
  })

  it('maps source failures to the fixed vocabulary and hides everything else', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    mock.list.mockResolvedValueOnce(fail('directory-not-found', 'secret remote detail /home/ops/private'))
    const named = await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id))
    expect(named.ok).toBe(false)
    if (!named.ok) {
      expect(named.error.code).toBe('directory-not-found')
      expect(named.error.message).toBe(REMOTE_FILES_FAILURES['directory-not-found'].message)
      expect(named.error.details).toEqual({ retryable: false })
      expect(JSON.stringify(named)).not.toContain('secret')
    }
    mock.list.mockResolvedValueOnce(fail('ssh-internal-boom', 'stack of provider internals'))
    expect(failCode(await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id)))).toBe('provider-unavailable')
    mock.read.mockRejectedValueOnce(new Error('provider crashed'))
    expect(failCode(await panel.dispatch(REMOTE_FILES_READ, requests.read(sessionA.id)))).toBe('provider-unavailable')
    mock.read.mockRejectedValueOnce('a thrown literal')
    expect(failCode(await panel.dispatch(REMOTE_FILES_READ, requests.read(sessionA.id)))).toBe('provider-unavailable')
  })

  it('judges a download frame against the wire offset snapshotted before the source call', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    // A source that rewrites the decoded request during its own await must
    // not re-aim the frame check: the wire asked for offset 0, so an
    // offset-5 frame is refused no matter what the request object now says.
    mock.downloadNext.mockImplementationOnce(async (_origin, request) => {
      if (!request || typeof request !== 'object' || !('offset' in request)) throw new Error('missing offset')
      request.offset = 5
      return ok({ offset: 5, done: false, bytes: new Uint8Array([1]) }) as Result<unknown>
    })
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, requests.downloadNext(sessionA.id, 0))))
      .toBe('invalid-download')
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a primitive', 5],
    ['a plain object', { entries: [] }],
    ['a failure missing error', { ok: false }],
    ['a failure missing the code', { ok: false, error: {} }],
    ['a failure with a non-string code', { ok: false, error: { code: 7 } }],
    ['a non-Result shape', { value: { entries: [], truncated: false } }],
  ] as const)('folds %s into provider-unavailable instead of rejecting dispatch', async (_label, reply) => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    mock.list.mockResolvedValueOnce(reply as never)
    const result = await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id))
    expect(failCode(result)).toBe('provider-unavailable')
    expect(JSON.stringify(result)).not.toContain('TypeError')
  })

  it('folds a reply whose own accessors throw into provider-unavailable', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    const hostile: Record<string, unknown> = {}
    Object.defineProperty(hostile, 'ok', { get: () => { throw new Error('trapped getter') } })
    mock.list.mockResolvedValueOnce(hostile as never)
    const result = await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id))
    expect(failCode(result)).toBe('provider-unavailable')
    expect(JSON.stringify(result)).not.toContain('trapped')
  })

  it('reads each failure discriminator once and keeps the original failure', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    const code = vi.fn().mockReturnValueOnce('directory-not-found').mockReturnValue('invalid-search')
    const error = vi.fn(() => ({ get code() { return code() }, message: '' }))
    const status = vi.fn(() => false as const)
    mock.list.mockResolvedValueOnce({ get ok() { return status() }, get error() { return error() } })
    expect(failCode(await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id)))).toBe('directory-not-found')
    for (const read of [status, error, code]) expect(read).toHaveBeenCalledTimes(1)
  })

  it('folds exceptions during reply decoding without leaking source diagnostics', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    mock.list.mockResolvedValueOnce(ok({ get entries() { throw new Error('reader diagnostic') }, truncated: false }))
    const result = await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id))
    expect(failCode(result)).toBe('provider-unavailable')
    expect(JSON.stringify(result)).not.toContain('reader diagnostic')
  })

  it('keeps a well-formed failure code and ranks cancellation ahead of a malformed reply', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    mock.list.mockResolvedValueOnce({ ok: false, error: { code: 'directory-not-found', message: 'internal path' } })
    const named = await panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id))
    expect(failCode(named)).toBe('directory-not-found')
    expect(JSON.stringify(named)).not.toContain('internal path')
    const held = deferred<Result<unknown>>()
    mock.list.mockImplementationOnce(async () => await held.promise)
    const caller = new AbortController()
    const pending = panel.dispatch(REMOTE_FILES_LIST, requests.list(sessionA.id), caller.signal)
    caller.abort()
    held.resolve({ ok: false } as never)
    expect(failCode(await pending)).toBe('cancelled')
  })

  it('rejects malformed payloads without touching the source', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    const bad = 'panel/bad-request'
    expect(failCode(await panel.dispatch(REMOTE_FILES_LIST, { ...requests.list(sessionA.id), extra: 1 }))).toBe(bad)
    expect(failCode(await panel.dispatch(REMOTE_FILES_LIST, { ...requests.list(sessionA.id), relativePath: '../up' }))).toBe(bad)
    expect(failCode(await panel.dispatch(REMOTE_FILES_LIST, { ...requests.list(sessionA.id), authorization: 'short' }))).toBe(bad)
    expect(failCode(await panel.dispatch(REMOTE_FILES_READ, { ...requests.read(sessionA.id), relativePath: '' }))).toBe(bad)
    expect(failCode(await panel.dispatch(REMOTE_FILES_SEARCH, { ...requests.search(sessionA.id), query: '  ' }))).toBe(bad)
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, { ...requests.downloadNext(sessionA.id), transferId: 'not-a-uuid' }))).toBe(bad)
    expect(failCode(await panel.dispatch(REMOTE_FILES_AUTHORIZATION_WAIT, { ...requests.wait(sessionA.id), relativePath: '' }))).toBe(bad)
    expect(failCode(await panel.dispatch('remoteFiles.invented', requests.list(sessionA.id)))).toBe(bad)
    expect(mock.list).not.toHaveBeenCalled()
    expect(mock.read).not.toHaveBeenCalled()
    expect(mock.search).not.toHaveBeenCalled()
    expect(mock.downloadNext).not.toHaveBeenCalled()
    expect(mock.authorizationWait).not.toHaveBeenCalled()
  })
})
