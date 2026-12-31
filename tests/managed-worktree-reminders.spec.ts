// @vitest-environment jsdom
import { createElement, StrictMode } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { duplexPair, type Duplex } from 'node:stream'
import * as Connection from '@deepseek-ai/dsh-client-connection'
import { PANEL_CHANNEL } from '../src/contract.ts'
import { currentSessionIdOf, subscribeSessions } from '../src/compat/client-session.ts'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { WorktreePrompt } from '../src/client/WorktreePrompt.tsx'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { AuthorityHost, SupervisedWorktreeDiscovery } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import type { ManagementView } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { GitWorktreeCandidate } from '@dsh-plugin-multi-root-workspace/adapters/git'
import { createWorktreeClient } from '../src/client/worktree-client.ts'
import { parseWorktreeCall } from '../src/worktrees-contract.ts'
import { installWorktreeSettings } from '../src/compat/worktree-settings.ts'
import { bindManagedWorktreeTracker, consumeManagedReminders, trackedWorktreeGuard } from '../src/production/managed-worktree-tracker.ts'
import { createManagedWorktreePanel } from '../src/production/managed-worktree-panel.ts'
import type { ReminderPort, ReminderRequest } from '../src/production/managed-worktree-reminders.ts'
import { emptySidecar, readSidecar, SIDECAR_DIRECTORY, writeSidecar } from '../src/worktrees/sidecar.ts'
import { primaryKey } from '../src/roots.ts'

vi.mock('../src/production/installed-authority.ts', () => ({ installedAuthority: (ctx: Context) => ctx }))
vi.mock('../src/production/root-gate.ts', () => ({
  rootOriginOf: (_: unknown, id: string) => ({ ok: true, value: { id } }),
  resolveRootLiveSession: (ctx: { sessions: Map<string, unknown> }, ref: { id: string }) =>
    ({ ok: true, value: ctx.sessions.get(ref.id) }),
  managedSessionOrigin: () => ({}),
  recheckLiveSession: (ctx: { live: boolean }) => ({ ok: ctx.live }),
  readInstalledRoots: async () => ({ ok: true, value: { rows: [] } }),
}))
vi.mock('../src/production/managed-session-ids.ts', () => ({ sessionProposalRef: () => ({ ok: true }) }))
vi.mock('../src/production/root-context.ts', () => ({ productionRootContext: (ctx: Context) => ctx }))
vi.mock('../src/production/managed-change.ts', () => ({
  changeInstalledRoot: (ctx: { add?: (...args: unknown[]) => unknown }, ...args: unknown[]) => {
    if (!ctx.add) throw new Error('a reminder attempted a grant')
    return ctx.add(...args)
  },
}))

const roots: string[] = []
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'gw-'))
  roots.push(root)
  const primary = join(root, 'primary')
  const directory = join(root, SIDECAR_DIRECTORY)
  const key = primaryKey(primary)
  const owner = { role: 'owner', generation: '1' } as AuthorityHost
  bindManagedWorktreeTracker(owner, root)
  const view = { version: { gen: '1' }, key: { primarySpelling: primary }, rows: [] } as unknown as ManagementView
  const candidates = ['A', 'B'].map(kind => ({
    kind, id: 'candidate-' + kind, proof: 'proof-' + kind,
    commonDir: join(root, 'common'), canonical: join(root, kind),
  })) as unknown as GitWorktreeCandidate[]
  const refs = candidates.map(({ id, proof }) => ({ id, proof }))
  function consume(request: ReminderRequest, held = () => true) {
    const rows = request.candidates.map(row => candidates.find(candidate => candidate.id === row.id)!)
    return consumeManagedReminders(owner, view, rows, request, held)
  }
  const port: ReminderPort = async (_ref, _budget, request) => {
    const answer = consume(request)
    if (!answer) throw new Error('stale revision')
    return { ok: true, value: { ...answer, epoch: 'original' } }
  }
  function mount(mode: 'workspace-write' | 'read-only', reminders: ReminderPort | null = port, local = false,
    pause?: (phase: 'discover' | 'snapshot') => Promise<void>, emptySession?: string) {
    let epoch = 1
    const sessions = new Map(['one', 'two'].map(id => [id, { session: { id }, sessionCwd: primary, primaryRoot: primary, policy: { mode } }]))
    const proof = { current: () => true, recheck: vi.fn(async () => ({ ok: true, value: true })) }
    const discover = Object.assign(async (origin: { id: string }) => {
      if (emptySession && origin.id === emptySession) return { ok: true, value: [] }
      if (pause) await pause('discover')
      return { ok: true, value: candidates }
    }, {
      primary: async () => ({ ok: true, value: proof }),
      guard: () => ({ ok: true, value: proof }),
      current: () => true, samePrimary: () => true,
      captureEnabled: () => {
        const captured = epoch
        return epoch ? () => epoch === captured : undefined
      },
      ...(reminders && { reminders }),
    }) as unknown as SupervisedWorktreeDiscovery
    const management: { discoverWorktrees: typeof discover; worktrees?: ReturnType<typeof createManagedWorktreePanel> } =
      { discoverWorktrees: discover }
    const host = Object.assign(local ? owner : { role: 'follower' }, {
      captureConnection: () => () => true, businessReady: true,
      async worktreeSnapshot(_origin: unknown, budget: unknown, verify: (b: unknown) => Promise<{ ok: boolean }>,
        consumeView: (value: ManagementView) => void) {
        if (pause) await pause('snapshot')
        if (!(await verify(budget)).ok) return { ok: false }
        consumeView(view)
        return { ok: true, value: view }
      },
    })
    const ctx = { live: true, sessions, management, host }
    const panel = createManagedWorktreePanel(ctx as unknown as Context, discover)
    management.worktrees = panel
    return { panel, ctx, proof, discover, rotate: (value: number) => { epoch = value } }
  }
  return { mount, consume, port, candidates, refs, key, primary, directory, owner, view }
}

it.each(['normal', 'strict', 'round-trip', 'during-discovery'])('delivers one fresh notice through the managed panel on %s', async scenario => {
  const { panel } = fixture().mount('workspace-write', null, true)
  const events: string[] = []
  const client = createWorktreeClient({ rpc: {
    async call(_channel: string, endpoint: string, payload: { sessionId: string; fresh?: boolean; promptIds: string[] }, signal: AbortSignal) {
      if (endpoint === 'worktreePromptSeen') {
        const value = await panel.seen(payload.sessionId, payload.promptIds, signal)
        events.push('seen-' + String(value.seen))
        return { ok: true, value }
      }
      if (endpoint !== 'worktreePrompt' || !payload.fresh) throw new Error(endpoint)
      events.push('start-' + payload.sessionId)
      try {
        const value = await panel.prompt(payload.sessionId, signal, payload.fresh)
        events.push('ready')
        return { ok: true, value }
      } catch (error) {
        events.push(signal.aborted ? 'cancelled' : 'rejected')
        throw error
      }
    },
  } } as unknown as ConnectionHandle)
  let session = 'one'
  let notify = () => {}
  const overlay = createElement(WorktreePrompt, {
    client, sessionId: () => session, t: key => key, previewOnly: false,
    subscribeSession: listener => { notify = listener; return () => {} },
  })
  render(scenario === 'strict' ? createElement(StrictMode, null, overlay) : overlay)
  if (scenario === 'during-discovery') {
    await Promise.resolve()
    expect(events).toEqual(['start-one'])
  }
  if (scenario === 'round-trip' || scenario === 'during-discovery') {
    act(() => {
      session = 'two'
      notify()
      session = 'one'
      notify()
    })
  }
  await act(async () => {})
  expect(events).toEqual([
    ...(scenario === 'during-discovery' ? ['start-one', 'ready'] : []),
    'start-one', 'ready', 'seen-2',
  ])
  expect(screen.getAllByText('worktree.toast')).toHaveLength(1)
})

type WebTransport = { fetch(input: string | URL, init: RequestInit): Promise<Response> }
type WebEntry = {
  installConnection?: (ctx: Context, options: { transport: WebTransport }) => void
  apply(ctx: Context): void
}
let webEntry: WebEntry

// The earliest published client entry is a page bundle. Capture its public
// registration during import; newer releases expose the same entry as ESM.
beforeAll(async () => {
  let page: WebEntry | undefined
  vi.stubGlobal('__ModuleLoader__', {
    load(entry: { id: string; factory(): WebEntry }) {
      expect(entry.id).toBe('@deepseek-ai/dsh-client-connection')
      page = entry.factory()
    },
  })
  try {
    const esm = await import('@deepseek-ai/dsh-client-connection/client')
    webEntry = page ?? esm as unknown as WebEntry
  } finally {
    vi.unstubAllGlobals()
  }
})

function installWeb(ctx: Context, transport: WebTransport) {
  if (typeof webEntry.installConnection === 'function') {
    webEntry.installConnection(ctx, { transport })
    return
  }
  vi.stubGlobal('__DSH_TRANSPORT__', transport)
  try { webEntry.apply(ctx) } finally { vi.unstubAllGlobals() }
}

// Use the installed Web RPC transport and HTTP bridge. The dispatcher only
// connects paired streams in memory, with no listener, DNS or network socket.
for (const phase of ['discover', 'snapshot'] as const) {
  it.each(['same-turn', 'separate-turns', 'empty-two', 'disable'])('drains a fresh Web RPC during ' + phase + ' on %s', async timing => {
    const entered = Promise.withResolvers<void>()
    const returned = Promise.withResolvers<void>()
    const events: string[] = []
    let first = true
    const { panel } = fixture().mount('workspace-write', null, true, async point => {
      if (point !== phase || !first) return
      first = false
      entered.resolve()
      // Keep the initial read in flight even if the runner is heavily loaded.
      await Promise.all([returned.promise, new Promise(resolve => setTimeout(resolve, 50))])
    }, 'two')
    const host = new Context()
    const web = new Context()
    type Route = { handler(req: IncomingMessage, res: ServerResponse, peer?: Connection.PeerScope): Promise<void> }
    let route: Route
    host.provide('webServer', {
      host: '127.0.0.1', protocol: 'http:', port: 0,
      register: (value: Route) => { route = value; return () => {} },
    } as never)
    // New routes take an admitted Peer. Older routes check the loopback
    // authority and call the installed browser authentication port themselves.
    const nested = typeof Connection.ConnectionAuthentication === 'function'
    if (nested) new Connection.ConnectionAuthentication(host)
    const connection: Connection.HostConnectionService = nested
      ? new Connection.HostConnectionService(host, [])
      : Reflect.construct(Connection.HostConnectionService, [host, [], {
        isAuthenticated: (request: IncomingMessage) => request.headers.host === '127.0.0.1',
      }])
    const peer = nested ? connection.createPeer({ principal: { kind: 'owner' } }) : undefined
    connection.rpc.handle(PANEL_CHANNEL, async (endpoint, payload, signal) => {
      const parsed = parseWorktreeCall(endpoint, payload)
      if (!parsed.ok) throw new Error(parsed.message)
      const call = parsed.value
      if (call.endpoint === 'worktreePromptSeen') {
        const value = await panel.seen(call.sessionId, call.promptIds!, signal)
        events.push('seen-' + String(value.seen))
        return { ok: true, value }
      }
      if (call.endpoint !== 'worktreePrompt' || !call.fresh) throw new Error(endpoint)
      events.push('start-' + call.sessionId)
      signal.addEventListener('abort', () => events.push('host-abort'), { once: true })
      try {
        const value = await panel.prompt(call.sessionId, signal, call.fresh)
        events.push('ready-' + call.sessionId)
        return { ok: true, value }
      } catch (error) {
        const code = (error as { code: string }).code
        events.push(code)
        return { ok: false, error: { code, message: 'stale', details: {} } }
      }
    })
    const server = createServer((req, res) => {
      void route.handler(req, res, peer).catch(() => res.destroy())
    })
    // Resolve the same Undici used by the test environment, independent of
    // the package manager's node_modules layout.
    const require = createRequire(import.meta.url)
    const { Agent } = createRequire(require.resolve('jsdom'))('undici')
    const dispatcher = new Agent({
      connect(_options: unknown, done: (error: null, socket: Duplex) => void) {
        const [client, serverSide] = duplexPair()
        // Node 22 does not propagate duplexPair destruction to the other end.
        // Close the stream only; the HTTP bridge must abort its own request.
        client.once('close', () => serverSide.destroy())
        server.emit('connection', serverSide)
        queueMicrotask(() => done(null, client))
      },
    })
    try {
      installWeb(web, {
        fetch: async (input, init) => {
          try {
            const route = new URL(String(input), 'http://127.0.0.1/')
            const url = new URL(route.pathname + route.search, 'http://127.0.0.1/')
            return await fetch(url, { ...init, dispatcher } as RequestInit)
          } catch (error) {
            events.push('client-abort')
            throw error
          }
        },
      })
      const client = createWorktreeClient(web.get('connection') as unknown as ConnectionHandle)
      let current = 'one'
      let enabled = true
      let settingsChanged = () => {}
      let notify = () => {}
      const sessions = { list: {
        getSnapshot: () => ({ current }),
        subscribe: (listener: () => void) => { notify = listener; return () => {} },
      } }
      render(createElement(WorktreePrompt, {
        client, sessionId: () => currentSessionIdOf(sessions), t: key => key, previewOnly: false,
        subscribeSession: listener => subscribeSessions(sessions, listener),
        readEnabled: () => enabled,
        subscribeEnabled: listener => { settingsChanged = listener; return () => {} },
      }))
      await entered.promise
      if (timing === 'disable') {
        act(() => { enabled = false; settingsChanged() })
        await vi.waitFor(() => expect(events).toContain('host-abort'))
        returned.resolve()
        await vi.waitFor(() => expect(events).toContain('worktree/session-stale'))
        expect(events).toEqual(['start-one', 'client-abort', 'host-abort', 'worktree/session-stale'])
        expect(screen.queryByText('worktree.toast')).toBeNull()
        return
      }
      if (timing === 'same-turn') {
        act(() => { current = 'two'; notify(); current = 'one'; notify() })
      } else {
        await act(async () => { current = timing === 'empty-two' ? 'two' : ''; notify() })
        if (timing === 'empty-two') {
          await vi.waitFor(() => expect(events).toContain('ready-two'), { interval: 1 })
        }
        act(() => { current = 'one'; notify() })
      }
      returned.resolve()
      await act(async () => {
        await vi.waitFor(() => expect(events).toContain('seen-2'))
      })
      expect(events).toEqual(['start-one', ...(timing === 'empty-two' ? ['start-two', 'ready-two'] : []),
        'ready-one', 'start-one', 'ready-one', 'seen-2'])
      expect(await screen.findByText('worktree.toast')).toBeTruthy()
    } finally {
      returned.resolve()
      cleanup()
      await dispatcher.destroy()
      server.closeAllConnections()
      await peer?.dispose()
      await web.fiber.dispose()
      await host.fiber.dispose()
    }
  }, 5000)
}

it('reads passively and rejects a follower without its trusted port', async () => {
  const { mount, directory } = fixture()
  await expect(mount('read-only', null).panel.prompt('one', undefined, true)).rejects.toThrow()
  expect(existsSync(directory)).toBe(false)
})

it.each(['workspace-write', 'read-only'] as const)('shares seen only within the same Host under %s', async mode => {
  const { mount, directory } = fixture()
  const { panel, rotate, ctx } = mount(mode)
  const fresh = () => panel.prompt('one', undefined, true)
  const { prompts } = await fresh()
  expect(prompts.map(row => row.kind)).toEqual(mode === 'read-only' ? ['worktree'] : ['main-checkout', 'worktree'])
  expect((await fresh()).prompts).toEqual(prompts)
  const ids = prompts.map(row => row.id)
  expect(await panel.seen('two', ids)).toEqual({ seen: 0 })
  expect(await panel.seen('one', [...ids, ...ids])).toEqual({ seen: ids.length })
  expect((await panel.prompt('two', undefined, true)).prompts).toHaveLength(0)
  expect((await panel.prompt('two')).prompts).toHaveLength(ids.length)
  expect((await mount(mode).panel.prompt('one', undefined, true)).prompts).toHaveLength(ids.length)
  rotate(0)
  await expect(fresh()).rejects.toThrow()
  rotate(2)
  expect(await panel.seen('one', ids)).toEqual({ seen: 0 })
  expect((await fresh()).prompts[0]!.id).not.toBe(ids[0])
  ctx.live = false
  await expect(fresh()).rejects.toThrow()
  expect(existsSync(directory)).toBe(false)
})

it('preserves B attribution and unrelated delays across conditional changes and reset', () => {
  const { key, primary, directory, consume, refs, owner, candidates, view } = fixture()
  const mapping = { rootId: 'member', adminId: 'admin', common: 'common', path: 'linked', addedAt: 'time',
    rootAddedAt: 'origin', mapRevision: 1, registryEpoch: '1', registryRevision: 1 }
  writeSidecar(directory, key, { ...emptySidecar(key, primary), revision: 1, worktreeRoots: [mapping] })
  const request = { op: 'snooze', candidates: refs.slice(1), mode: '30d', revision: 1, epoch: 'original' } as const
  expect(consume(request, () => false)).toBeUndefined()
  expect(consume({ ...request, candidates: [{ ...refs[1]!, proof: 'wrong' }] })).toBeUndefined()
  expect(consume({ ...request, candidates: [refs[1]!, refs[1]!] })).toBeUndefined()
  expect(consumeManagedReminders({ ...owner, role: 'follower' }, view, candidates.slice(1), request, () => true)).toBeUndefined()
  expect(consume(request)).toMatchObject({ revision: 2, snoozed: [refs[1]!.id] })
  expect(consume(request)).toBeUndefined()
  expect(consume({ ...request, op: 'ignore', candidates: refs.slice(0, 1), revision: 2 })).toMatchObject({ revision: 3 })
  expect(consume({ op: 'read', candidates: refs })).toEqual({
    revision: 3, ignored: [refs[0]!.id], snoozed: [refs[1]!.id],
  })
  expect(consume({ op: 'reset', candidates: [], revision: 3, epoch: 'original' })).toMatchObject({ revision: 4 })
  expect(readSidecar(directory, key, primary)).toEqual({ ok: true, exists: true,
    document: { ...emptySidecar(key, primary), revision: 4, worktreeRoots: [mapping] } })
})

it('synchronizes separate panels through the Owner projection and rejects late decisions', async () => {
  const { mount, port, refs } = fixture()
  const spy = vi.fn(port)
  const first = mount('read-only', spy).panel
  const second = mount('workspace-write').panel
  const one = (await first.prompt('one')).prompts[0]!
  const two = (await second.prompt('one')).prompts[1]!
  const snooze = { sessionId: 'one', endpoint: 'worktreePromptResolve', action: 'snooze',
    snooze: { mode: '7d' }, promptIds: [one.id] } as const
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  expect((await first.resolve(snooze)).resolved).toHaveLength(1)
  expect(spy.mock.calls[1]![2]).toEqual({ op: 'snooze', mode: '7d', revision: 0, epoch: 'original', candidates: [refs[1]] })
  expect((await first.resolve(snooze)).skipped).toHaveLength(1)
  await expect(second.resolve({ ...snooze, promptIds: [two.id] })).rejects.toThrow()
  expect((await second.prompt('one', undefined, true)).prompts.map(p => p.kind)).toEqual(['main-checkout'])
  expect((await first.prompt('one', undefined, true)).prompts).toHaveLength(0)
  clock.mockReturnValue(now + 7 * 86_400_000)
  const again = (await first.prompt('one', undefined, true)).prompts[0]!
  expect(again.kind).toBe('worktree')
  await first.resolve({ endpoint: 'worktreePromptResolve', sessionId: 'one', action: 'dismiss',
    dontRemind: true, promptIds: [again.id] })
  expect((await second.prompt('one')).prompts.map(row => row.kind)).toEqual(['main-checkout'])
  expect(await second.reset('one')).toEqual({ cleared: true })
  expect((await first.prompt('one')).prompts).toHaveLength(1)
})

it('drops a late read after switch rotation and keeps plain dismissal in memory', async () => {
  const { mount, port, directory } = fixture()
  const latch = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const { panel, rotate } = mount('read-only', async (...args) => {
    started.resolve()
    await latch.promise
    return port(...args)
  })
  const pending = panel.prompt('one', undefined, true)
  await started.promise
  rotate(2)
  latch.resolve()
  await expect(pending).rejects.toThrow()
  const row = (await panel.prompt('one')).prompts[0]!
  await panel.resolve({ endpoint: 'worktreePromptResolve', sessionId: 'one', action: 'dismiss', promptIds: [row.id] })
  expect((await panel.prompt('two')).prompts).toEqual([])
  expect(existsSync(directory)).toBe(false)
})


it('uses the local snapshot guard for writes, stops invalid waits and never replays a stale choice', async () => {
  const { mount, directory } = fixture()
  const { panel, proof } = mount('workspace-write', null, true)
  expect((await panel.wait('one')).status).toBe('unactivated')
  const answer = await panel.prompt('one', undefined, true)
  expect(existsSync(directory)).toBe(false)
  const controller = new AbortController()
  const waiting = panel.wait('one', answer.viewRevision, controller.signal)
  controller.abort()
  expect((await waiting).status).toBe('lost')
  const dismiss = { endpoint: 'worktreePromptResolve', sessionId: 'one', action: 'dismiss',
    dontRemind: true, promptIds: [answer.prompts[1]!.id] } as const
  proof.recheck.mockResolvedValueOnce({ ok: true, value: true }).mockResolvedValueOnce({ ok: false, value: false })
  await expect(panel.resolve(dismiss)).rejects.toThrow()
  expect(existsSync(directory)).toBe(false)
  const stale = await panel.resolve(dismiss)
  expect(stale.skipped).toHaveLength(1)
  const renewed = { ...dismiss, promptIds: [stale.prompts[1]!.id] }
  const next = await panel.resolve(renewed)
  expect(next.prompts.map(row => row.kind)).toEqual(['main-checkout'])
  expect((await panel.resolve(renewed)).skipped).toHaveLength(1)
  expect((await panel.wait('one', 'older')).status).toBe('prompt')
  await panel.reset('two')
  expect(await panel.seen('one', [next.prompts[0]!.id])).toEqual({ seen: 0 })
  expect((await panel.prompt('two', undefined, true)).prompts).toHaveLength(2)
})

it.each(['dismiss', 'snooze'] as const)('retains the second candidate across a confirmed %s', async action => {
  const { mount } = fixture()
  const { panel } = mount('workspace-write', null, true)
  const [one, two] = (await panel.prompt('one')).prompts
  const handle = (id: string) => panel.resolve({
    endpoint: 'worktreePromptResolve', sessionId: 'one', action, promptIds: [id],
    ...(action === 'dismiss' ? { dontRemind: true } : { snooze: { mode: 'until-new-worktree' } }),
  })
  await handle(one!.id)
  expect((await handle(two!.id)).resolved.map(row => row.id)).toEqual([two!.id])
  expect((await panel.prompt('one', undefined, true)).prompts).toHaveLength(0)
})

it.each(['dismiss', 'snooze', 'add', 'add-reset'] as const)('checks 65 original ids through the actual client for %s', async variant => {
  const interrupted = variant === 'add-reset'
  const action = interrupted ? 'add' : variant
  const { mount, candidates, primary, owner, key, directory } = fixture()
  const template = candidates[1]!
  candidates.splice(0, 2, ...Array.from({ length: 65 }, (_, index) => ({
    ...template, id: ('candidate-' + index) as typeof template.id, adminId: String(index),
    canonical: template.canonical + index, proof: ('proof-' + index) as typeof template.proof,
  })))
  const { panel, ctx } = mount('workspace-write', null, true)
  const batches: number[] = []
  if (action === 'add') {
    Object.assign(ctx.management, { confirm: () => true })
    Object.assign(ctx, {
      add(...args: unknown[]) {
        const { candidate, committed } = args.at(-1) as {
          candidate: GitWorktreeCandidate; committed: (value: { memberId: string }) => void
        }
        const guard = trackedWorktreeGuard(owner, primary, candidate, {
          kind: 'add', path: candidate.canonical, current: () => true, recheck: async () => ({ ok: true, value: true }),
        }, () => true)!
        const addition = { memberId: candidate.id, path: candidate.canonical, addedAt: 'now' }
        guard.track!(addition, '1' as never)
        committed(addition)
        candidates.splice(candidates.indexOf(candidate), 1)
        return { ok: true, value: { request: 'receipt' } }
      },
    })
  }
  const client = createWorktreeClient({ rpc: {
    async call(_channel: string, endpoint: string, payload: unknown) {
      const parsed = parseWorktreeCall(endpoint, payload)
      if (!parsed.ok) throw new Error(parsed.message)
      const call = parsed.value
      if (call.endpoint === 'worktreePrompt') return { ok: true, value: await panel.prompt(call.sessionId) }
      batches.push(call.promptIds!.length)
      if (interrupted && batches.length === 2) await mount('read-only').panel.reset('two')
      if (call.action === 'add') return panel.add(call.sessionId, call.promptIds!, [])
      return { ok: true, value: await panel.resolve(call) }
    },
  } } as Parameters<typeof createWorktreeClient>[0])
  const ids = (await client.prompt('one')).prompts.map(row => row.id)
  const result = action === 'snooze' ? await client.snooze('one', ids, { mode: '7d' })
    : await client.resolve('one', ids, action, action === 'dismiss' ? { dontRemind: true } : {})
  expect(batches).toEqual([64, 1])
  expect(result.skipped).toEqual(interrupted ? [{ id: ids[64], code: 'worktree/prompt-stale' }] : [])
  expect(result.resolved.map(row => row.id)).toEqual(interrupted ? ids.slice(0, 64) : ids)
  const stored = readSidecar(directory, key, primary)
  if (!stored.ok) throw new Error('missing reminder sidecar')
  expect(stored.document.revision).toBe(action === 'add' ? 65 : 2)
  expect(stored.document.worktreeRoots).toHaveLength(interrupted ? 64 : action === 'add' ? 65 : 0)
})

it('discards snooze observations from a wait superseded by a new seen claim', async () => {
  const { mount, port, refs } = fixture()
  const late = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let count = 0
  const { panel } = mount('read-only', async (...args) => {
    if (++count !== 2) return port(...args)
    started.resolve()
    await late.promise
    return { ok: true, value: { revision: 1, epoch: 'original', ignored: [], snoozed: [refs[1]!.id] } }
  })
  const row = (await panel.prompt('one')).prompts[0]!
  const pending = panel.wait('one', 'older')
  await started.promise
  expect(await panel.seen('one', [row.id])).toEqual({ seen: 1 })
  late.resolve()
  expect((await pending).status).toBe('timeout')
  expect((await panel.prompt('one', undefined, true)).prompts).toHaveLength(0)
})

it('wakes a pending wait on the live settings event without waiting for timeout', async () => {
  vi.useFakeTimers()
  const { panel, ctx, rotate } = fixture().mount('read-only')
  Object.assign(ctx, { inject: () => ({}) })
  const settings = (enabled: boolean) => installWorktreeSettings(ctx as unknown as Context, () => enabled, () => {})
  settings(true)
  const { viewRevision } = await panel.prompt('one')
  const pending = panel.wait('one', viewRevision)
  rotate(0)
  settings(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(await Promise.race([pending, Promise.resolve('blocked')])).toMatchObject({ status: 'lost' })
})

it.each(['revision', 'epoch', 'candidate', 'primary'] as const)(
  'rejects the untouched second id after external %s drift even following a confirmed write', async drift => {
    const { mount, port, candidates, consume } = fixture()
    let changed = false
    const { panel, discover } = mount('workspace-write', async (...args) => {
      const result = await port(...args)
      if (args[2].op === 'ignore') {
        changed = true
        if (drift === 'revision') {
          expect(consume({ op: 'reset', candidates: [], revision: 1, epoch: 'original' })).toMatchObject({ revision: 2 })
        }
        if (drift === 'candidate') candidates[1] = { ...candidates[1]!, proof: 'changed' as never }
      } else if (changed && drift === 'epoch' && result.ok) {
        return { ok: true, value: { ...result.value, epoch: 'reconnected' } }
      }
      return result
    })
    vi.spyOn(discover, 'samePrimary').mockImplementation(() => !(changed && drift === 'primary'))
    const [a, b] = (await panel.prompt('one')).prompts
    const dismiss = (id: string) => panel.resolve({ endpoint: 'worktreePromptResolve', sessionId: 'one',
      action: 'dismiss', dontRemind: true, promptIds: [id] })
    await dismiss(a!.id)
    expect((await dismiss(b!.id)).skipped).toEqual([{ id: b!.id, code: 'worktree/prompt-stale' }])
  })

it('distinguishes an empty active wait from a vanished offer and a lost primary', async () => {
  vi.useFakeTimers()
  const { candidates, mount } = fixture()
  const { panel, discover } = mount('workspace-write')
  const previous = await panel.prompt('one')
  candidates.length = 0
  const empty = await panel.prompt('one')
  expect((await panel.wait('one', previous.viewRevision)).status).toBe('stale')
  for (const revision of [undefined, empty.viewRevision]) {
    const pending = panel.wait('one', revision)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await pending).toEqual({ status: 'timeout', viewRevision: empty.viewRevision })
  }
  vi.spyOn(discover, 'primary').mockResolvedValue({ ok: true, value: {
    current: () => false, recheck: async () => ({ ok: true, value: true }),
  } })
  expect((await panel.wait('one', previous.viewRevision)).status).toBe('lost')
})

it('does not reclaim an expired or revoked snooze on a passive query', async () => {
  const { mount } = fixture()
  const { panel } = mount('read-only')
  const remote = mount('read-only').panel
  const fresh = () => panel.prompt('one', undefined, true)
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  for (const end of ['expired', 'revoked']) {
    const row = (await fresh()).prompts[0]!
    await panel.seen('one', [row.id])
    const other = (await remote.prompt('one')).prompts[0]!
    await remote.resolve({ sessionId: 'one', endpoint: 'worktreePromptResolve', action: 'snooze',
      promptIds: [other.id], snooze: { mode: '7d' } })
    expect((await fresh()).prompts).toHaveLength(0)
    if (end === 'expired') clock.mockReturnValue(now + 7 * 86_400_000)
    else await remote.reset('one')
    const available = await fresh()
    expect(available.prompts).toHaveLength(1)
    expect(await fresh()).toEqual(available)
  }
})

it('interrupts an in-flight wait read on switch closure and discards its late reply', async () => {
  const { mount, port } = fixture()
  const late = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let count = 0
  const { panel, ctx, rotate } = mount('read-only', async (...args) => {
    if (++count === 2) {
      started.resolve()
      await late.promise
    }
    return port(...args)
  })
  Object.assign(ctx, { inject: () => ({}) })
  const settings = (enabled: boolean) => installWorktreeSettings(ctx as unknown as Context, () => enabled, () => {})
  settings(true)
  const row = (await panel.prompt('one')).prompts[0]!
  const pending = panel.wait('one', 'old')
  await started.promise
  rotate(0)
  settings(false)
  expect((await pending).status).toBe('lost')
  rotate(2)
  settings(true)
  late.resolve()
  expect(await panel.seen('one', [row.id])).toEqual({ seen: 0 })
  expect((await panel.prompt('one', undefined, true)).prompts).toHaveLength(1)
})

it('rejects seen and plain dismissal of an old offer without requiring an intervening prompt', async () => {
  const { mount } = fixture()
  const first = mount('read-only').panel
  const second = mount('read-only').panel
  const { id } = (await first.prompt('one')).prompts[0]!
  await second.reset('two')
  const { seen } = await first.seen('one', [id])
  const { resolved } = await first.resolve({ endpoint: 'worktreePromptResolve', sessionId: 'one',
    action: 'dismiss', promptIds: [id] })
  expect([seen, resolved.length, (await first.prompt('one')).prompts.length]).toEqual([0, 0, 1])
})

it('does not enter the root change path with an offer predating another panel reset', async () => {
  const { mount } = fixture()
  const { panel, ctx } = mount('read-only', null, true)
  const add = vi.fn(() => ({ ok: false, error: { code: 'plan-mismatch' } }))
  Object.assign(ctx, { add })
  Object.assign(ctx.management, { confirm: () => true })
  const row = (await panel.prompt('one')).prompts[0]!
  await mount('workspace-write').panel.reset('two')
  const result = await panel.add('one', [row.id], [])
  expect(add).not.toHaveBeenCalled()
  expect(result).toMatchObject({ ok: true, value: { resolved: [], skipped: [{ id: row.id, code: 'worktree/prompt-stale' }] } })
})

it.each(['epoch', 'snooze', 'reset'] as const)('validates %s at consumption even without a refresh', async change => {
  const { mount, port } = fixture()
  let epoch = 'original'
  const { panel } = mount('read-only', async (...args) => {
    const answer = await port(...args)
    return answer.ok ? { ok: true, value: { ...answer.value, epoch } } : answer
  })
  const { id } = (await panel.prompt('one')).prompts[0]!
  const other = (await panel.prompt('two')).prompts[0]!
  if (change === 'epoch') epoch = 'replacement'
  else if (change === 'reset') await panel.reset('two')
  else await panel.resolve({ endpoint: 'worktreePromptResolve', sessionId: 'two',
    action: 'snooze', snooze: { mode: '7d' }, promptIds: [other.id] })
  expect(await panel.seen('one', [id])).toEqual({ seen: 0 })
  const result = await panel.resolve({ endpoint: 'worktreePromptResolve', sessionId: 'one',
    action: 'dismiss', promptIds: [id] })
  expect(result.skipped).toEqual([{ id, code: 'worktree/prompt-stale' }])
  expect(result.prompts).toHaveLength(1)
})

it('does not block a dialog wait or publish a seen claim retired during its Owner read', async () => {
  const { mount, port } = fixture()
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let reads = 0
  const { panel } = mount('read-only', async (...args) => {
    const result = await port(...args)
    if (++reads === 2) {
      started.resolve()
      await resume.promise
    }
    return result
  })
  const offer = (await panel.prompt('one')).prompts[0]!
  const pending = panel.seen('one', [offer.id])
  await started.promise
  await mount('workspace-write').panel.reset('two')
  expect((await panel.wait('one', 'older')).status).toBe('prompt')
  resume.resolve()
  expect(await pending).toEqual({ seen: 0 })
  expect((await panel.prompt('two', undefined, true)).prompts).toHaveLength(1)
})

it.each(['cancelled', 'outcome-unknown'])('attributes the receipt after a 10s wait expires mid-add (%s)', async code => {
  vi.useFakeTimers()
  const { panel, ctx } = fixture().mount('workspace-write', null, true)
  const prior = 'fb249431-1093-43a8-8bf9-079f6726b447'
  const current = 'ae5c4436-f52b-44d9-9b88-807d53a15953'
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const add = vi.fn()
    .mockImplementationOnce((...args: unknown[]) => {
      const guard = args.at(-1) as { committed: (value: { memberId: string }) => void }
      guard.committed({ memberId: 'first' })
      return { ok: true, value: { request: prior } }
    })
    .mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return { ok: false, error: { code, ...(code === 'outcome-unknown' && { correlation: current }) } }
    })
  Object.assign(ctx.management, { confirm: () => true })
  Object.assign(ctx, { add, inject: () => ({}) })
  installWorktreeSettings(ctx as unknown as Context, () => true, () => {})
  const view = await panel.prompt('one')
  const wait = panel.wait('one', view.viewRevision)
  const client = createWorktreeClient({ rpc: {
    call: async (_channel: string, endpoint: string, payload: unknown) => {
      const parsed = parseWorktreeCall(endpoint, payload)
      if (!parsed.ok) throw new Error(parsed.message)
      return panel.add(parsed.value.sessionId, parsed.value.promptIds!, [])
    },
  } } as Parameters<typeof createWorktreeClient>[0])
  const result = client.resolve('one', view.prompts.map(row => row.id), 'add')
  await entered.promise
  await vi.advanceTimersByTimeAsync(10_000)
  expect(await wait).toMatchObject({ status: 'timeout' })
  await expect(panel.wait('one', view.viewRevision)).rejects.toMatchObject({ code: 'worktree/session-stale' })
  release.resolve()
  await expect(result).rejects.toMatchObject({ code, change: code === 'cancelled'
    ? { state: 'partial', request: prior, reason: 'cancelled' }
    : { state: 'unknown', request: current, prior: true } })
  expect(add).toHaveBeenCalledTimes(2)
})
