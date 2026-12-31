/** Stage-6R audit rechecks for the supervised remote Files panel and the
 * managed deployment lease — development-only fixtures, no deployment
 * credentials or remote I/O. These cover the review gaps left by
 * managed-remote-panel.spec.ts: the metadata endpoints' own guards on a
 * source whose discover pair or metadataCurrent is absent, per-session
 * isolation of concurrent in-flight requests, interruption priority over a
 * mid-request session loss, an Authority *replacement* (not just its
 * absence), the discovery view judged against each request's own session
 * cwd, the download-start deadline, and the strict two-key metadata shape
 * of the deployment lease load. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { fail, ok, type Budget, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  REMOTE_FILES_AUTHORIZATION_WAIT,
  REMOTE_FILES_DOWNLOAD_CANCEL,
  REMOTE_FILES_DOWNLOAD_LIMITS,
  REMOTE_FILES_DOWNLOAD_START,
  REMOTE_FILES_LIST,
  REMOTE_FILES_SEARCH_TRANSPORT,
} from '../../src/remote/files-contract.ts'
import * as installed from '../../src/production/installed-authority.ts'
import * as gate from '../../src/production/root-gate.ts'
import { captureRemoteSource } from '../../src/production/managed-remote-deployment.ts'
import {
  createManagedRemotePanel,
  type ManagedRemoteFiles,
} from '../../src/production/managed-remote-panel.ts'
import type { Hash, Id, StoreId, U64 } from '@dsh-plugin-multi-root-workspace/domain'

// Local brand helpers — identical to the shared fixture's casts; importing the
// support module would pull unrelated domain typings this file does not need.
const asId = (value: string): Id => value as Id
const asStoreId = (value: string): StoreId => value as StoreId
const asHash = (value: string): Hash => value as Hash
const asU64 = (value: string): U64 => value as U64

const AUTH = 'a'.repeat(64)
const TRANSFER = '11111111-2222-4333-8444-555555555555'

const endpointView = {
  environmentId: 'env-a1', rootId: 'root-1', path: '/data', platform: 'linux', state: 'registered',
  actions: ['read'], transfers: [], browseAuthorization: AUTH, search: REMOTE_FILES_SEARCH_TRANSPORT,
  capabilities: { read: true, write: false, exec: false, send: false, receive: false },
}

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(ready => { resolve = ready })
  return { promise, resolve }
}

const failCode = (result: { ok: boolean; error?: { code: string } }) =>
  result.ok ? undefined : result.error?.code

/** Two sessions on different primary roots: each request must be judged
 * against its own session's resolved cwd, never another session's. */
function fixture(options: { serve?: boolean } = {}) {
  const ctx = new Context()
  const sessionA = { id: 'session/原始', header: { cwd: '/primary' } }
  const sessionB = { id: 'session/二号', header: { cwd: '/other-root' } }
  const originA = Object.freeze({ session: sessionA.id, epoch: 'epoch/a', hostRun: 'run/1' }) as unknown as OriginRef
  const originB = Object.freeze({ session: sessionB.id, epoch: 'epoch/b', hostRun: 'run/1' }) as unknown as OriginRef
  const origins = new Map<string, OriginRef>([[sessionA.id, originA], [sessionB.id, originB]])
  const lives = new Map<string, { session: unknown; sessionCwd: string }>([
    [sessionA.id, { session: sessionA, sessionCwd: '/primary' }],
    [sessionB.id, { session: sessionB, sessionCwd: '/other-root' }],
  ])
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
  vi.spyOn(gate, 'resolveRootLiveSession').mockImplementation((_ctx, ref) =>
    origins.get((ref as OriginRef).session) === ref && lives.has((ref as OriginRef).session)
      ? ok(lives.get((ref as OriginRef).session)!) as never
      : fail('session-stale', 'ref is not the live session provenance') as never)
  vi.spyOn(gate, 'recheckLiveSession').mockImplementation((_ctx, live) =>
    [...lives.values()].includes(live as { session: unknown; sessionCwd: string })
      ? ok({}) as never
      : fail('session-stale', 'live session changed') as never)
  const serving = options.serve ?? true
  const call = (impl: () => Promise<Result<unknown>>) =>
    vi.fn(async (_origin: OriginRef, _request: unknown, _budget: Budget): Promise<Result<unknown>> => impl())
  const mock = {
    discover: call(async () => ok({
      primaryRoot: '/primary', mode: 'read-only', status: { state: 'ready' }, endpoints: [endpointView],
    })),
    list: call(async () => ok({ entries: [{ name: 'a.txt', type: 'file' }], truncated: false })),
    read: call(async () => ok({ kind: 'file', size: 4, modifiedAt: 7, complete: true, bytes: new Uint8Array([1, 2, 3, 4]) })),
    search: call(async () => ok({ matches: [{ path: 'dir/a.txt', type: 'file' }], incomplete: false, truncated: false })),
    downloadStart: call(async () => ok({ transferId: TRANSFER, size: 4 })),
    downloadNext: call(async () => ok({ offset: 0, done: false, bytes: new Uint8Array(0), sha256: AUTH })),
    downloadCancel: call(async () => ok({ cancelled: true })),
    authorizationWait: call(async () => ok({ unchanged: true })),
  }
  const source: ManagedRemoteFiles = { current: vi.fn(() => serving), metadataCurrent: () => true, ...mock }
  const panel = createManagedRemotePanel(ctx, source)
  const mount = () => { management.remoteFiles = panel }
  return { ctx, sessionA, sessionB, originA, originB, lives, host, management, startup, source, mock, panel, mount }
}

const listRequest = (sessionId: string) => ({
  sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: '', authorization: AUTH,
})
const waitRequest = (sessionId: string) => ({
  sessionId, environmentId: 'env-a1', rootId: 'root-1', authorization: AUTH,
})
const downloadStartRequest = (sessionId: string) => ({
  sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: 'dir/a.txt', authorization: AUTH,
})
const downloadCancelRequest = (sessionId: string) => ({
  sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: 'dir/a.txt', authorization: AUTH, transferId: TRANSFER,
})

describe('managed remote files panel — lifecycle rechecks', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('refuses the metadata endpoints when the mounted source lacks the discover pair or metadataCurrent', async () => {
    const { ctx, mock, sessionA, management, source } = fixture()
    // A source without the metadata pair still serves the transfer endpoints;
    // the metadata endpoints must refuse, never silently weaken to list-only.
    // The runtime may hand the panel a source whose required member is simply
    // absent — the cast marks that deliberately incomplete object.
    const { discover: _noDiscover, authorizationWait: _noWait, ...withoutPair } = source
    const thin = withoutPair as ManagedRemoteFiles
    const stripped = createManagedRemotePanel(ctx, thin)
    management.remoteFiles = stripped
    expect(failCode(await stripped.dispatch('remotes', { sessionId: sessionA.id }))).toBe('provider-unavailable')
    expect(failCode(await stripped.dispatch(REMOTE_FILES_AUTHORIZATION_WAIT, waitRequest(sessionA.id)))).toBe('provider-unavailable')
    expect((await stripped.dispatch(REMOTE_FILES_LIST, listRequest(sessionA.id))).ok).toBe(true)
    expect(mock.discover).not.toHaveBeenCalled()
    // discover alone is not the pair.
    const { authorizationWait: _missingWait, ...withoutWait } = source
    const half = withoutWait as ManagedRemoteFiles
    const halved = createManagedRemotePanel(ctx, half)
    management.remoteFiles = halved
    expect(failCode(await halved.dispatch('remotes', { sessionId: sessionA.id }))).toBe('provider-unavailable')
    expect(failCode(await halved.dispatch(REMOTE_FILES_AUTHORIZATION_WAIT, waitRequest(sessionA.id)))).toBe('provider-unavailable')
    expect(mock.discover).not.toHaveBeenCalled()
    // The pair without metadataCurrent: a well-formed reply is still refused
    // because the post-reply metadata proof cannot be produced.
    const unproven: ManagedRemoteFiles = { current: () => true, ...mock }
    const unprovenPanel = createManagedRemotePanel(ctx, unproven)
    management.remoteFiles = unprovenPanel
    expect(failCode(await unprovenPanel.dispatch('remotes', { sessionId: sessionA.id }))).toBe('provider-unavailable')
    expect(failCode(await unprovenPanel.dispatch(REMOTE_FILES_AUTHORIZATION_WAIT, waitRequest(sessionA.id)))).toBe('provider-unavailable')
    expect(mock.discover).toHaveBeenCalledOnce()
    expect(mock.authorizationWait).toHaveBeenCalledOnce()
  })

  it('isolates concurrent sessions: losing one live session refuses only that request', async () => {
    const { panel, mount, mock, sessionA, sessionB, lives } = fixture()
    mount()
    const heldA = deferred<Result<unknown>>()
    const heldB = deferred<Result<unknown>>()
    mock.list
      .mockImplementationOnce(async () => await heldA.promise)
      .mockImplementationOnce(async () => await heldB.promise)
    const pendingA = panel.dispatch(REMOTE_FILES_LIST, listRequest(sessionA.id))
    const pendingB = panel.dispatch(REMOTE_FILES_LIST, listRequest(sessionB.id))
    lives.delete(sessionB.id)
    heldB.resolve(ok({ entries: [], truncated: false }))
    expect(failCode(await pendingB)).toBe('session-unavailable')
    heldA.resolve(ok({ entries: [{ name: 'kept.txt', type: 'file' }], truncated: false }))
    expect(await pendingA).toEqual({
      ok: true, value: { entries: [{ name: 'kept.txt', type: 'file' }], truncated: false },
    })
    // Each request resolved only its own session's provenance ref.
    expect(mock.list.mock.calls[0]![0].session).toBe(sessionA.id)
    expect(mock.list.mock.calls[1]![0].session).toBe(sessionB.id)
  })

  it('ranks cancellation ahead of a mid-request session loss', async () => {
    const { panel, mount, mock, sessionA, lives } = fixture()
    mount()
    const held = deferred<Result<unknown>>()
    mock.list.mockImplementationOnce(async () => await held.promise)
    const caller = new AbortController()
    const pending = panel.dispatch(REMOTE_FILES_LIST, listRequest(sessionA.id), caller.signal)
    lives.delete(sessionA.id)
    caller.abort()
    held.resolve(ok({ entries: [], truncated: false }))
    expect(failCode(await pending)).toBe('cancelled')
  })

  it('refuses a reply that outlives an Authority replacement, not only its absence', async () => {
    const { ctx, panel, mount, mock, sessionA, startup } = fixture()
    mount()
    const held = deferred<Result<unknown>>()
    mock.list.mockImplementationOnce(async () => await held.promise)
    const pending = panel.dispatch(REMOTE_FILES_LIST, listRequest(sessionA.id))
    // A different startup object is a different generation — identical shape
    // is not the same Authority.
    const replacement = { ...startup }
    vi.mocked(installed.installedAuthority).mockImplementation(target => target === ctx ? replacement as never : undefined)
    held.resolve(ok({ entries: [], truncated: false }))
    expect(failCode(await pending)).toBe('provider-unavailable')
  })

  it('judges the discovery view against the requesting session cwd, not the other session', async () => {
    const { panel, mount, mock, sessionA, sessionB } = fixture()
    mount()
    // sessionB lives on /other-root; a view answering /primary is refused for it.
    expect(failCode(await panel.dispatch('remotes', { sessionId: sessionB.id }))).toBe('provider-unavailable')
    const otherView = {
      primaryRoot: '/other-root', mode: 'read-only', status: { state: 'ready' }, endpoints: [endpointView],
    }
    mock.discover.mockResolvedValueOnce(ok(otherView))
    expect(await panel.dispatch('remotes', { sessionId: sessionB.id })).toEqual({ ok: true, value: otherView })
    // The same reply is refused for sessionA, whose cwd is /primary.
    mock.discover.mockResolvedValueOnce(ok(otherView))
    expect(failCode(await panel.dispatch('remotes', { sessionId: sessionA.id }))).toBe('provider-unavailable')
    // And the /primary view serves sessionA.
    expect((await panel.dispatch('remotes', { sessionId: sessionA.id })).ok).toBe(true)
  })

  it('bounds downloadStart by the transfer deadline and downloadCancel by the idle budget', async () => {
    const { panel, mount, mock, sessionA } = fixture()
    mount()
    // Fixed clock: the deadline must equal the contract constant exactly, so a
    // misreported deadline fails the assertion while real-clock drift cannot.
    vi.spyOn(performance, 'now').mockReturnValue(0)
    await panel.dispatch(REMOTE_FILES_DOWNLOAD_START, downloadStartRequest(sessionA.id))
    expect(mock.downloadStart.mock.calls[0]![2].deadlineMonoMs).toBe(120_000)
    expect(REMOTE_FILES_DOWNLOAD_LIMITS.deadlineMs).toBe(120_000)
    await panel.dispatch(REMOTE_FILES_DOWNLOAD_CANCEL, downloadCancelRequest(sessionA.id))
    expect(mock.downloadCancel.mock.calls[0]![2].deadlineMonoMs).toBe(12_000)
    expect(REMOTE_FILES_DOWNLOAD_LIMITS.idleMs).toBe(12_000)
  })
})

describe('managed remote deployment lease — rechecks', () => {
  afterEach(() => { vi.restoreAllMocks() })

  const profile = Object.freeze({
    id: asId('profile'), store: asStoreId('store'), bindingEpoch: asU64('1'),
    run: asId('run'), anchor: asHash('a'.repeat(64)),
  })
  const install = asHash('b'.repeat(64))
  const metadata = { connections: [], hostKeys: [] }
  function leaseFixture(read = async (_signal: AbortSignal) => metadata) {
    const controller = new AbortController()
    const proof = Object.freeze({
      profileId: profile.id, store: profile.store, bindingEpoch: profile.bindingEpoch, anchor: profile.anchor,
      install, version: 'v1', manifest: JSON.stringify({ schemaVersion: 1, configVersion: 'v1', environments: [], bindings: [] }),
      enabled: true, riskConfirmed: true, controlPlaneReady: true, deploymentVerified: true,
      signal: controller.signal, read: vi.fn(read),
    } as const)
    const source = { inspectRemoteFiles: vi.fn(() => proof) }
    const bind = captureRemoteSource(source)!({}, profile)!
    return { controller, proof, source, bind, open: (live = () => true) => bind({ profile, install }, live)! }
  }

  it.each([
    ['a third state key', { connections: [], hostKeys: [], settings: {} }],
    ['a non-array connections field', { connections: 'ssh', hostKeys: [] }],
    ['a non-array hostKeys field', { connections: [], hostKeys: {} }],
    ['a missing hostKeys field', { connections: [] }],
    ['a missing connections field', { hostKeys: [] }],
  ])('latches a metadata reply carrying %s', async (_label, reply) => {
    const { open, proof } = leaseFixture(async () => reply as typeof metadata)
    const lease = open()
    expect(await lease.store.load()).toMatchObject({ ok: false, error: { code: 'storage-failed' } })
    // One malformed reply retires the lease permanently: later reads refuse
    // without calling the installer again.
    expect(lease.current()).toBe(false)
    expect((await lease.store.load()).ok).toBe(false)
    expect(proof.read).toHaveBeenCalledTimes(1)
  })

  it('revokes on lease.disposal and never reloads the installer read', async () => {
    const { open, proof } = leaseFixture()
    const lease = open()
    expect((await lease.store.load()).ok).toBe(true)
    await lease.store.dispose()
    expect(lease.signal.aborted).toBe(true)
    expect(lease.current()).toBe(false)
    expect((await lease.store.load()).ok).toBe(false)
    expect(lease.read()).toBeUndefined()
    expect(proof.read).toHaveBeenCalledTimes(1)
  })

  it('refuses a bind whose live predicate already fails and stays retired', async () => {
    const { open } = leaseFixture()
    let live = false
    const lease = open(() => live)
    // A live predicate that failed at bind time still opened a lease; the
    // first current() check retires it — never serving while dead.
    expect(lease.current()).toBe(false)
    live = true
    expect(lease.current()).toBe(false)
    expect((await lease.store.load()).ok).toBe(false)
  })
})
