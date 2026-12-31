/** Stage-6R audit: classification propagation on the supervised remote Files
 * DOWNLOAD surface (remoteFiles.downloadStart/downloadNext/downloadCancel).
 * Two layers, deliberately kept apart:
 *
 *   1. Simulated port — a hand-rolled ManagedRemoteFiles object lets the real
 *      createManagedRemotePanel assembly be exercised: every wire request is
 *      re-decoded, bound to its provenance OriginRef and per-request budget,
 *      and each reply is re-validated before framing. These tests pin that
 *      every fixed-vocabulary failure reaches the wire verbatim, that
 *      foreign codes degrade to provider-unavailable, that a stale offset is
 *      invalid-download, that interruption reports timeout/cancelled, and
 *      that a mid-pull session loss, unmount or Authority retirement
 *      outranks any resolved reply.
 *
 *   2. Real bound source — managedRemoteSource() is the ONLY production
 *      binding (native.ts). Its returned object hard-wires
 *      read/downloadStart/downloadNext/downloadCancel to
 *      capability-unsupported, so through the real assembly the three
 *      download endpoints can never serve a transfer; only list/search
 *      forward. These tests pin that fail-closed boundary plus the source's
 *      own session/pairing/liveness guards, without a transfer ever forming.
 *
 * Development-only fixtures: in-memory source, mocked authority/session
 * gates; no deployment credentials, no remote I/O, no managed panel outside
 * this file's own Context.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { fail, ok, type Budget, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  REMOTE_FILES_DOWNLOAD_CANCEL,
  REMOTE_FILES_DOWNLOAD_LIMITS,
  REMOTE_FILES_DOWNLOAD_NEXT,
  REMOTE_FILES_DOWNLOAD_START,
  REMOTE_FILES_FAILURES,
  REMOTE_FILES_LIST,
  type RemoteFilesFailureCode,
} from '../../src/remote/files-contract.ts'
import * as installed from '../../src/production/installed-authority.ts'
import * as gate from '../../src/production/root-gate.ts'
import {
  createManagedRemotePanel,
  type ManagedRemoteFiles,
} from '../../src/production/managed-remote-panel.ts'
import { managedRemoteSource } from '../../src/production/managed-remote-source.ts'

const AUTH = 'a'.repeat(64)
const SHA = 'b'.repeat(64)
const TRANSFER = '11111111-2222-4333-8444-555555555555'
const BLOCK = REMOTE_FILES_DOWNLOAD_LIMITS.blockBytes

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(ready => { resolve = ready })
  return { promise, resolve }
}

const failCode = (result: { ok: boolean; error?: { code: string } }) =>
  result.ok ? undefined : result.error?.code

const codeOf = (result: Result<unknown>) => (result.ok ? undefined : result.error.code)

const liveBudget = (): Budget =>
  Object.freeze({ signal: new AbortController().signal, deadlineMonoMs: performance.now() + 60_000 })

const sourceListRequest = (sessionId: string) => ({
  sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: '', authorization: AUTH,
})

function fixture() {
  const ctx = new Context()
  const session = { id: 'session/主', header: { cwd: '/primary' } }
  const origin = Object.freeze({ session: session.id, epoch: 'epoch/a', hostRun: 'run/1' }) as unknown as OriginRef
  const lives = new Map<string, { session: unknown; sessionCwd: string }>([
    [session.id, { session, sessionCwd: '/primary' }],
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
    sessionId === session.id ? ok(origin) as never : fail('session-unavailable', 'no live session') as never)
  vi.spyOn(gate, 'resolveRootLiveSession').mockImplementation((_ctx, ref) =>
    ref === origin && lives.has(session.id)
      ? ok(lives.get(session.id)!) as never
      : fail('session-stale', 'ref is not the live session provenance') as never)
  vi.spyOn(gate, 'recheckLiveSession').mockImplementation((_ctx, live) =>
    lives.get(session.id) === live
      ? ok({}) as never
      : fail('session-stale', 'live session changed') as never)
  const serving = { value: true }
  const calls = {
    downloadStart: vi.fn(),
    downloadNext: vi.fn(),
    downloadCancel: vi.fn(),
  }
  // The simulated port: only the download trio is wired; the never-called
  // members are stubs so the record shows any unexpected reach.
  const source: ManagedRemoteFiles = {
    current: () => serving.value,
    list: vi.fn(async () => ok({ entries: [], truncated: false })),
    read: vi.fn(async () => fail('capability-unsupported', 'unused')),
    search: vi.fn(async () => ok({ matches: [], incomplete: false, truncated: false })),
    downloadStart: calls.downloadStart,
    downloadNext: calls.downloadNext,
    downloadCancel: calls.downloadCancel,
    authorizationWait: vi.fn(async () => fail('capability-unsupported', 'unused')),
  }
  const panel = createManagedRemotePanel(ctx, source)
  const mount = () => { management.remoteFiles = panel }
  return { ctx, session, origin, lives, host, management, startup, serving, source, calls, panel, mount }
}

const startRequest = (sessionId: string) => ({
  sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: 'dir/a.txt', authorization: AUTH,
})
const nextRequest = (sessionId: string, offset = 0, transferId = TRANSFER) => ({
  sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: 'dir/a.txt', authorization: AUTH,
  transferId, offset,
})
const cancelRequest = (sessionId: string, transferId = TRANSFER) => ({
  sessionId, environmentId: 'env-a1', rootId: 'root-1', relativePath: 'dir/a.txt', authorization: AUTH,
  transferId,
})

describe('managed remote files panel — download classification propagation (simulated port)', () => {
  afterEach(() => { vi.restoreAllMocks() })

  // Every code in the fixed vocabulary reaches the wire unchanged — the
  // message and retryable flag come from REMOTE_FILES_FAILURES, never the
  // source's own error text.
  it.each(Object.keys(REMOTE_FILES_FAILURES) as RemoteFilesFailureCode[])(
    'propagates the source\'s %s failure verbatim through downloadStart',
    async code => {
      const { panel, mount, calls, session } = fixture()
      mount()
      calls.downloadStart.mockResolvedValueOnce(fail(code, 'source wording must not reach the wire'))
      const reply = await panel.dispatch(REMOTE_FILES_DOWNLOAD_START, startRequest(session.id))
      expect(reply).toEqual({
        ok: false,
        error: {
          code,
          message: REMOTE_FILES_FAILURES[code].message,
          details: { retryable: REMOTE_FILES_FAILURES[code].retryable },
        },
      })
    })

  it('propagates the same vocabulary through downloadNext and downloadCancel', async () => {
    const { panel, mount, calls, session } = fixture()
    mount()
    calls.downloadNext.mockResolvedValueOnce(fail('root-unregistered', 'x'))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id))))
      .toBe('root-unregistered')
    // Synthetic failure forwarding only. Ordinary retired-ID cancellation is idempotent.
    calls.downloadNext.mockResolvedValueOnce(fail('invalid-transfer', 'x'))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id))))
      .toBe('invalid-transfer')
    calls.downloadCancel.mockResolvedValueOnce(fail('invalid-transfer', 'x'))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_CANCEL, cancelRequest(session.id))))
      .toBe('invalid-transfer')
    calls.downloadCancel.mockResolvedValueOnce(fail('cancelled', 'x'))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_CANCEL, cancelRequest(session.id))))
      .toBe('cancelled')
  })

  it.each([
    'endpoint-not-registered',
    'ssh-protocol-violation',
    'not-a-vocabulary-code',
  ])('degrades a foreign failure code %s to provider-unavailable', async code => {
    const { panel, mount, calls, session } = fixture()
    mount()
    calls.downloadStart.mockResolvedValueOnce(fail(code, 'x'))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_START, startRequest(session.id))))
      .toBe('provider-unavailable')
    calls.downloadNext.mockResolvedValueOnce(fail(code, 'x'))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id))))
      .toBe('provider-unavailable')
  })

  it('classifies a chunk whose offset disagrees with the wire request as invalid-download', async () => {
    const { panel, mount, calls, session } = fixture()
    mount()
    // Stale offset: the source answers the next offset instead of the asked one.
    calls.downloadNext.mockResolvedValueOnce(ok({ offset: 4, done: false, bytes: new Uint8Array([1]) }))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id, 0))))
      .toBe('invalid-download')
    // The asked offset is snapshotted from the wire before the source call:
    // mutating the decoded request cannot move the judged expectation.
    calls.downloadNext.mockImplementationOnce(async (_o: OriginRef, request: { offset: number }) => {
      request.offset = 9
      return ok({ offset: 9, done: false, bytes: new Uint8Array([1]) })
    })
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id, 0))))
      .toBe('invalid-download')
    // The commit frame is bound to the asked offset too.
    calls.downloadNext.mockResolvedValueOnce(ok({ offset: 0, done: true, bytes: new Uint8Array(0), sha256: SHA }))
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id, 4))))
      .toBe('invalid-download')
  })

  it.each([
    ['downloadStart replies a non-uuid transfer id', REMOTE_FILES_DOWNLOAD_START, () => startRequest(''),
      { transferId: 'not-a-uuid', size: 4 }],
    ['downloadStart replies an oversized size', REMOTE_FILES_DOWNLOAD_START, () => startRequest(''),
      { transferId: TRANSFER, size: REMOTE_FILES_DOWNLOAD_LIMITS.bytes + 1 }],
    ['downloadNext replies an empty mid chunk', REMOTE_FILES_DOWNLOAD_NEXT, () => nextRequest(''),
      { offset: 0, done: false, bytes: new Uint8Array(0) }],
    ['downloadNext replies a chunk past the block limit', REMOTE_FILES_DOWNLOAD_NEXT, () => nextRequest(''),
      { offset: 0, done: false, bytes: new Uint8Array(BLOCK + 1) }],
    ['downloadCancel replies cancelled:false', REMOTE_FILES_DOWNLOAD_CANCEL, () => cancelRequest(''),
      { cancelled: false }],
    ['downloadCancel replies an extra key', REMOTE_FILES_DOWNLOAD_CANCEL, () => cancelRequest(''),
      { cancelled: true, extra: 1 }],
  ])('refuses a malformed reply: %s', async (_label, endpoint, request, value) => {
    const { panel, mount, calls, session } = fixture()
    mount()
    const key = endpoint === REMOTE_FILES_DOWNLOAD_START ? 'downloadStart'
      : endpoint === REMOTE_FILES_DOWNLOAD_NEXT ? 'downloadNext' : 'downloadCancel'
    calls[key].mockResolvedValueOnce(ok(value))
    const req = request() as Record<string, unknown>
    req.sessionId = session.id
    expect(failCode(await panel.dispatch(endpoint, req))).toBe('invalid-download')
  })

  it.each([
    ['a non-Result value', async () => 'not a result' as unknown as Result<unknown>],
    ['a Result-shaped object without a code', async () => ({ ok: false, error: {} }) as Result<unknown>],
    ['a thrown exception', async () => { throw new Error('source blew up') }],
  ])('reports provider-unavailable when the source yields %s', async (_label, impl) => {
    const { panel, mount, calls, session } = fixture()
    mount()
    calls.downloadNext.mockImplementationOnce(impl)
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id))))
      .toBe('provider-unavailable')
  })

  it('frames a good chunk with bytes split into the single attachment', async () => {
    const { panel, mount, calls, session } = fixture()
    mount()
    const bytes = new Uint8Array([1, 2, 3, 4])
    calls.downloadNext.mockResolvedValueOnce(ok({ offset: 0, done: false, bytes }))
    expect(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id, 0))).toEqual({
      ok: true,
      value: { offset: 0, done: false, bytes: null },
      attachments: [{ path: ['bytes'], bytes }],
    })
    calls.downloadNext.mockResolvedValueOnce(ok({ offset: 4, done: true, bytes: new Uint8Array(0), sha256: SHA }))
    expect(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id, 4))).toEqual({
      ok: true,
      value: { offset: 4, done: true, bytes: null, sha256: SHA },
      attachments: [{ path: ['bytes'], bytes: new Uint8Array(0) }],
    })
    calls.downloadCancel.mockResolvedValueOnce(ok({ cancelled: true }))
    expect(await panel.dispatch(REMOTE_FILES_DOWNLOAD_CANCEL, cancelRequest(session.id)))
      .toEqual({ ok: true, value: { cancelled: true } })
  })

  it('passes the decoded request, origin and exact per-call budget for all three simulated methods', async () => {
    const { panel, mount, calls, session, origin } = fixture()
    mount()
    vi.spyOn(performance, 'now').mockReturnValue(41)
    for (const [key, endpoint, request, limit] of [
      ['downloadStart', REMOTE_FILES_DOWNLOAD_START, startRequest(session.id), 120_000],
      ['downloadNext', REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id), 12_000],
      ['downloadCancel', REMOTE_FILES_DOWNLOAD_CANCEL, cancelRequest(session.id), 12_000],
    ] as const) {
      const caller = new AbortController()
      calls[key].mockResolvedValueOnce(fail('invalid-transfer', 'synthetic'))
      expect(failCode(await panel.dispatch(endpoint, request, caller.signal))).toBe('invalid-transfer')
      expect(calls[key]).toHaveBeenCalledTimes(1)
      const [ref, input, budget] = calls[key].mock.calls[0]!
      expect(ref).toBe(origin)
      expect(input).toEqual(request)
      expect(input).not.toBe(request)
      expect(budget.deadlineMonoMs).toBe(41 + limit)
      expect(budget.signal).not.toBe(caller.signal)
      expect(budget.signal.aborted).toBe(false)
      caller.abort()
      expect(budget.signal.aborted).toBe(true)
    }
  })

  it('maps the full fixed vocabulary on simulated next and cancel', async () => {
    const { panel, mount, calls, session } = fixture()
    mount()
    for (const code of Object.keys(REMOTE_FILES_FAILURES) as RemoteFilesFailureCode[]) {
      for (const [key, endpoint, request] of [
        ['downloadNext', REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id)],
        ['downloadCancel', REMOTE_FILES_DOWNLOAD_CANCEL, cancelRequest(session.id)],
      ] as const) {
        calls[key].mockResolvedValueOnce(fail(code, 'synthetic private text'))
        const { message, retryable } = REMOTE_FILES_FAILURES[code]
        expect(await panel.dispatch(endpoint, request)).toEqual({ ok: false, error: { code, message, details: { retryable } } })
      }
    }
  })

  it.each(['caller', 'timer', 'exact', 'connection', 'source'] as const)(
    'refuses a late simulated chunk after %s', async first => {
      const { panel, mount, calls, session, serving, host } = fixture()
      mount()
      const timer = new AbortController()
      const caller = new AbortController()
      let now = 41
      vi.spyOn(performance, 'now').mockImplementation(() => now)
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timer.signal)
      const held = deferred<Result<unknown>>()
      calls.downloadNext.mockReturnValueOnce(held.promise)
      const pending = panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id), caller.signal)
      expect(calls.downloadNext).toHaveBeenCalledOnce()
      if (first === 'source') serving.value = false
      else if (first === 'connection') host.connection++
      else {
        if (first === 'timer') timer.abort()
        if (first === 'exact') now += 12_000
        caller.abort(new DOMException('synthetic', 'TimeoutError'))
        timer.abort()
        now += 12_000
      }
      held.resolve(ok({ offset: 0, done: false, bytes: new Uint8Array([1]) }))
      const answer = await pending
      expect(answer).not.toHaveProperty('attachments')
      expect(failCode(answer)).toBe(first === 'caller' ? 'cancelled' :
        first === 'timer' || first === 'exact' ? 'timeout' : 'provider-unavailable')
    })

  it('reports cancelled for a caller abort and never calls the source on a pre-aborted signal', async () => {
    const { panel, mount, calls, session } = fixture()
    mount()
    // Mid-pull abort: the parked answer is discarded as cancelled.
    const held = deferred<Result<unknown>>()
    calls.downloadNext.mockImplementationOnce(async () => await held.promise)
    const caller = new AbortController()
    const pending = panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id), caller.signal)
    caller.abort()
    held.resolve(ok({ offset: 0, done: false, bytes: new Uint8Array([1]) }))
    expect(failCode(await pending)).toBe('cancelled')
    // Already aborted at dispatch: refused before the source sees anything.
    const dead = new AbortController()
    dead.abort()
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id), dead.signal)))
      .toBe('cancelled')
    expect(calls.downloadNext).toHaveBeenCalledTimes(1)
  })

  it('reports timeout when the per-request budget expires mid-call, discarding the late reply', async () => {
    const { panel, mount, calls, session } = fixture()
    mount()
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const held = deferred<Result<unknown>>()
    calls.downloadNext.mockImplementationOnce(async () => await held.promise)
    const pending = panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id))
    now = REMOTE_FILES_DOWNLOAD_LIMITS.idleMs + 1
    held.resolve(ok({ offset: 0, done: false, bytes: new Uint8Array([1]) }))
    expect(failCode(await pending)).toBe('timeout')
    expect(calls.downloadNext).toHaveBeenCalledTimes(1)
  })

  it('outranks a resolved chunk when the session died mid-pull', async () => {
    const { panel, mount, calls, session, lives } = fixture()
    mount()
    const held = deferred<Result<unknown>>()
    calls.downloadNext.mockImplementationOnce(async () => await held.promise)
    const pending = panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id))
    lives.delete(session.id)
    held.resolve(ok({ offset: 0, done: false, bytes: new Uint8Array([1]) }))
    expect(failCode(await pending)).toBe('session-unavailable')
  })

  it('outranks a resolved reply when the panel unmounts or the Authority retires mid-call', async () => {
    const { panel, mount, calls, session, management, startup } = fixture()
    mount()
    const held = deferred<Result<unknown>>()
    calls.downloadCancel.mockImplementationOnce(async () => await held.promise)
    const pending = panel.dispatch(REMOTE_FILES_DOWNLOAD_CANCEL, cancelRequest(session.id))
    management.remoteFiles = undefined
    held.resolve(ok({ cancelled: true }))
    expect(failCode(await pending)).toBe('provider-unavailable')
    mount()
    const held2 = deferred<Result<unknown>>()
    calls.downloadStart.mockImplementationOnce(async () => await held2.promise)
    const pending2 = panel.dispatch(REMOTE_FILES_DOWNLOAD_START, startRequest(session.id))
    startup.retired = true
    held2.resolve(ok({ transferId: TRANSFER, size: 4 }))
    expect(failCode(await pending2)).toBe('provider-unavailable')
  })
})

describe('managed remote files — the real bound source (managedRemoteSource)', () => {
  afterEach(() => { vi.restoreAllMocks() })

  const remote = (overrides: Record<string, unknown> = {}) => ({
    current: vi.fn(() => true),
    list: vi.fn(async (_origin: OriginRef, _request: unknown, _budget: Budget) =>
      ok({ entries: [{ name: 'a.txt', type: 'file' }], truncated: false })),
    search: vi.fn(async (_origin: OriginRef, _request: unknown, _budget: Budget) =>
      ok({ matches: [], incomplete: false, truncated: false })),
    ...overrides,
  })

  it('binds list/search but pins the download trio and read to capability-unsupported', async () => {
    const forbidden = vi.fn(async () => ok({}))
    const stub = remote({ downloadStart: forbidden, downloadNext: forbidden, downloadCancel: forbidden, read: forbidden })
    const bound = managedRemoteSource(stub)
    expect(bound).toBeDefined()
    const origin = { session: 's/1' } as unknown as OriginRef
    const request = sourceListRequest('s/1')
    expect(await bound!.list(origin, request, liveBudget()))
      .toEqual({ ok: true, value: { entries: [{ name: 'a.txt', type: 'file' }], truncated: false } })
    const query = { sessionId: 's/1', environmentId: 'env-a1', rootId: 'root-1', authorization: AUTH,
      query: 'txt', excludedPaths: [], includeHidden: false, respectGitignore: true }
    expect(await bound!.search(origin, query, liveBudget())).toEqual(ok({ matches: [], incomplete: false, truncated: false }))
    expect(stub.search).toHaveBeenCalledOnce()
    expect(codeOf(await bound!.downloadStart(origin, startRequest('s/1'), liveBudget())))
      .toBe('capability-unsupported')
    expect(codeOf(await bound!.downloadNext(origin, nextRequest('s/1'), liveBudget())))
      .toBe('capability-unsupported')
    expect(codeOf(await bound!.downloadCancel(origin, cancelRequest('s/1'), liveBudget())))
      .toBe('capability-unsupported')
    expect(codeOf(await bound!.read(origin, startRequest('s/1'), liveBudget())))
      .toBe('capability-unsupported')
    expect(forbidden).not.toHaveBeenCalled()
  })

  it('serves the download trio as capability-unsupported through the real panel too', async () => {
    const { ctx, session, management } = fixture()
    const bound = managedRemoteSource(remote())
    const panel = createManagedRemotePanel(ctx, bound)
    management.remoteFiles = panel
    expect((await panel.dispatch(REMOTE_FILES_LIST, {
      sessionId: session.id, environmentId: 'env-a1', rootId: 'root-1', relativePath: '', authorization: AUTH,
    })).ok).toBe(true)
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_START, startRequest(session.id))))
      .toBe('capability-unsupported')
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_NEXT, nextRequest(session.id))))
      .toBe('capability-unsupported')
    expect(failCode(await panel.dispatch(REMOTE_FILES_DOWNLOAD_CANCEL, cancelRequest(session.id))))
      .toBe('capability-unsupported')
  })

  it('refuses a provenance session that does not match the request sessionId', async () => {
    const bound = managedRemoteSource(remote())!
    const foreign = { session: 's/other' } as unknown as OriginRef
    expect(codeOf(await bound.list(foreign, sourceListRequest('s/1'), liveBudget())))
      .toBe('session-unavailable')
  })

  it('reports provider-unavailable on a dead source, an aborted budget or an expired deadline', async () => {
    const dead = managedRemoteSource(remote({ current: () => false }))!
    const origin = { session: 's/1' } as unknown as OriginRef
    const request = sourceListRequest('s/1')
    expect(codeOf(await dead.list(origin, request, liveBudget())))
      .toBe('provider-unavailable')
    const bound = managedRemoteSource(remote())!
    const aborted = new AbortController()
    aborted.abort()
    expect(codeOf(await bound.list(origin, request,
      Object.freeze({ signal: aborted.signal, deadlineMonoMs: performance.now() + 60_000 }))))
      .toBe('provider-unavailable')
    expect(codeOf(await bound.list(origin, request,
      Object.freeze({ signal: new AbortController().signal, deadlineMonoMs: performance.now() - 1 }))))
      .toBe('provider-unavailable')
  })

  it('loses its certification when the discover pair is tampered after binding', async () => {
    const supervised = {
      current: vi.fn(() => true),
      metadataCurrent: vi.fn(() => true),
      discover: vi.fn(async (_o: OriginRef, _r: { sessionId: string }, _b: Budget) => ok({})),
      authorizationWait: vi.fn(async (_o: OriginRef, _r: unknown, _b: Budget) => ok({})),
      list: vi.fn(async () => ok({ entries: [], truncated: false })),
      search: vi.fn(async () => ok({ matches: [], incomplete: false, truncated: false })),
    }
    const bound = managedRemoteSource(supervised)!
    expect(bound.current()).toBe(true)
    supervised.discover = vi.fn(async () => ok({}))
    expect(bound.current()).toBe(false)
    const origin = { session: 's/1' } as unknown as OriginRef
    expect(codeOf(await bound.list(origin, sourceListRequest('s/1'), liveBudget())))
      .toBe('provider-unavailable')
  })

  it('rejects a remote without the certified method surface', () => {
    expect(managedRemoteSource(undefined)).toBeUndefined()
    expect(managedRemoteSource({})).toBeUndefined()
    expect(managedRemoteSource(remote({ search: undefined }))).toBeUndefined()
    expect(managedRemoteSource(remote({ list: 'not a function' }))).toBeUndefined()
  })
})
