/** Offline adapter fixtures do not certify the installed dispatch. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { remoteMetadata } from '../../packages/distribution/src/internal/managed-remote-metadata.ts'
import { managedRemoteSource } from '../../src/production/managed-remote-source.ts'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { expect, expectTypeOf, it, vi } from 'vitest'
import {
  createManagedFeatureGate, requireFeatureAdmission, type FeatureGateHost,
} from '../../packages/distribution/src/internal/feature-gate.ts'
import { supervisedReadGate } from '../../packages/distribution/src/internal/managed-files.ts'
import { createFilesFeature } from '../../packages/features/src/files.ts'
import type { openSupervised } from '../../src/production/native.ts'
import {
  remoteFilesAuthorizationRequest, remoteFilesDownloadCancelRequest, remoteFilesListRequest,
  remoteFilesReadRequest, remoteFilesSearchRequest,
} from '../../src/remote/files-contract.ts'
import { denialCode, denied, featureBudget, featureOrigin } from '../support/feature-fixtures.ts'

it('exposes only local Files methods to the supervised launcher', () => {
  type Files = Awaited<ReturnType<typeof openSupervised>>['files']
  expectTypeOf<keyof Files>().toEqualTypeOf<'read' | 'list' | 'stat' | 'readBytes' | 'search'>()
  expectTypeOf<Parameters<Files['list']>[1]>().toEqualTypeOf<'primary' | Readonly<{ kind: 'additional'; rootId: string }>>()
})

it('refuses every candidate business entry before authorization or I/O without a supervised slot', async () => {
  const origin = featureOrigin()
  const unexpected = vi.fn(async () => denied('unexpected'))
  const host = {
    binding: { hostRun: origin.hostRun }, precheck: () => ok({ effective: 'native' }), runManaged: unexpected,
  } as unknown as FeatureGateHost
  requireFeatureAdmission(host)
  const gate = supervisedReadGate(createManagedFeatureGate({
    host, rootsView: unexpected,
    sessions: () => [{ id: origin.session, epoch: origin.epoch, header: { cwd: '/workspace' }, live: true }],
  }))
  const run = vi.spyOn(gate, 'run')
  const files = createFilesFeature({
    gate, local: { canonicalize: unexpected, read: unexpected },
    authorization: { authorize: unexpected, watch: unexpected },
    remote: { list: unexpected, read: unexpected, downloadStart: unexpected, downloadNext: unexpected, downloadCancel: unexpected },
  })
  const base = remoteFilesAuthorizationRequest.parse({
    sessionId: origin.session, environmentId: 'env-a', rootId: 'root', authorization: 'a'.repeat(64),
  })
  const file = remoteFilesReadRequest.parse({ ...base, relativePath: 'dir/item' })
  const search = remoteFilesSearchRequest.parse({
    ...base, query: 'item', excludedPaths: [], includeHidden: false, respectGitignore: true,
  })
  const cancel = remoteFilesDownloadCancelRequest.parse({ ...file, transferId: '11111111-2222-4333-8444-555555555555' })
  const budget = featureBudget()
  try {
    const remote = files.remote
    const results = [
      await remote.list({ ...remoteFilesListRequest.parse({ ...base, relativePath: '' }), origin }, budget),
      await remote.search({ ...search, origin }, budget),
      await remote.openPreview({ ...file, origin }, budget),
      await remote.download({ ...file, origin }, budget),
      await remote.downloadCancel({ ...cancel, origin }, budget),
      await remote.waitForAuthorizationChange({ ...base, origin }, budget),
    ]
    expect(run.mock.calls.map(([request]) => request.operation)).toEqual([
      'files.remote.list', 'files.remote.search', 'files.remote.openPreview', 'files.remote.download',
      'files.remote.downloadCancel', 'files.remotes.waitForAuthorizationChange',
    ])
    for (const [request, limit] of run.mock.calls) {
      expect(request.origin).toBe(origin)
      expect(limit.deadlineMonoMs).toBeLessThanOrEqual(budget.deadlineMonoMs)
    }
    for (const result of results) expect(denialCode(result)).toBe('capability-condition-unavailable')
    expect(unexpected).not.toHaveBeenCalled()
  } finally {
    await files.dispose()
  }
})

const origin = featureOrigin()
const base = { sessionId: origin.session, environmentId: 'env-a', rootId: 'root', authorization: 'b'.repeat(64) }
const listing = { ...base, relativePath: '目 錄/a\\b' }
const query = { ...base, query: '項 目', excludedPaths: [listing.relativePath], includeHidden: true, respectGitignore: false }

function fixture() {
  const remote = {
    current: vi.fn(() => true),
    list: vi.fn(async () => ok({ entries: [], truncated: false })),
    search: vi.fn(async () => ok({ matches: [], incomplete: false, truncated: false })),
  }
  return { remote, source: managedRemoteSource(remote)!, budget: featureBudget() }
}

it('preserves wire operands and passes provenance and budget separately', async () => {
  const { remote, source, budget } = fixture()
  expect(await source.list(origin, listing, budget)).toEqual(ok({ entries: [], truncated: false }))
  expect(await source.search(origin, query, budget)).toEqual(ok({ matches: [], incomplete: false, truncated: false }))
  expect(remote.list).toHaveBeenCalledWith(origin, listing, budget)
  expect(remote.search).toHaveBeenCalledWith(origin, query, budget)
  for (const call of [...remote.list.mock.calls, ...remote.search.mock.calls] as unknown[][]) {
    expect(call[0]).toBe(origin)
    expect(call[2]).toBe(budget)
  }
  await source.list(origin, { ...base, relativePath: '' }, budget)
  expect(remote.list).toHaveBeenLastCalledWith(origin, { ...base, relativePath: '' }, budget)
})

it('requires a complete source and refuses mismatched or lossy requests before dispatch', async () => {
  const { remote, source, budget } = fixture()
  expect(managedRemoteSource(undefined)).toBeUndefined()
  expect(managedRemoteSource({ ...remote, get discover() { throw new Error('expired') } })).toBeUndefined()
  expect(managedRemoteSource({ ...remote, search: undefined })).toBeUndefined()
  for (const request of [{ ...listing, sessionId: 'other' }, { ...listing, relativePath: '../a' },
    { ...listing, authorization: '' }, { ...listing, components: ['x'] }]) {
    expect((await source.list(origin, request, budget)).ok).toBe(false)
  }
  for (const request of [{ ...query, sessionId: 'other' }, { ...query, relativePath: 'dir' },
    { ...query, excludedPaths: ['/abs'] }, { ...query, origin }]) {
    expect((await source.search(origin, request, budget)).ok).toBe(false)
  }
  expect(remote.list).not.toHaveBeenCalled()
  expect(remote.search).not.toHaveBeenCalled()
})

it('refuses a throwing source check before dispatch and after awaiting a reply', async () => {
  const { remote, source, budget } = fixture()
  const broken = () => { throw new Error('private source failure') }
  remote.current.mockImplementationOnce(broken)
  expect(source.current()).toBe(false)
  remote.current.mockImplementationOnce(broken)
  expect(denialCode(await source.list(origin, listing, budget))).toBe('provider-unavailable')
  expect(remote.list).not.toHaveBeenCalled()
  const pending = source.search(origin, query, budget)
  remote.current.mockImplementationOnce(broken)
  expect(denialCode(await pending)).toBe('provider-unavailable')
  expect(source.current()).toBe(true)
})

it('drops late replies, blocks stale calls and propagates business refusals', async () => {
  const { remote, source, budget } = fixture()
  remote.search.mockResolvedValueOnce(denied('binding-changed'))
  expect(denialCode(await source.search(origin, query, budget))).toBe('binding-changed')
  const pending = source.list(origin, listing, budget)
  remote.current.mockReturnValue(false)
  expect((await pending).ok).toBe(false)
  expect((await source.search(origin, query, budget)).ok).toBe(false)
  remote.current.mockReturnValue(true)
  expect((await source.search(origin, query, featureBudget(-1))).ok).toBe(false)
  expect(remote.search).toHaveBeenCalledTimes(1)
})

it('keeps all five other endpoints unavailable', async () => {
  const { source, budget } = fixture()
  const transfer = { ...listing, transferId: '11111111-2222-4333-8444-555555555555', offset: 0 }
  for (const result of await Promise.all([
    source.read(origin, listing, budget), source.downloadStart(origin, listing, budget),
    source.downloadNext(origin, transfer, budget), source.downloadCancel(origin, transfer, budget),
    source.authorizationWait(origin, base, budget),
  ])) expect(denialCode(result)).toBe('capability-unsupported')
})

it('forwards paired metadata operations with the original session and budget, refusing replacement', async () => {
  const { remote, budget } = fixture()
  const request = { sessionId: origin.session }
  const discover = vi.fn(async () => ok({ endpoints: [] }))
  const authorizationWait = vi.fn(async () => ok({ unchanged: true }))
  for (const partial of [{ discover }, { authorizationWait }, { discover, authorizationWait }, {}]) {
    const incomplete = managedRemoteSource({ ...remote, ...partial })!
    expect((await incomplete.discover!(origin, request, budget)).ok).toBe(false)
    expect((await incomplete.authorizationWait(origin, base, budget)).ok).toBe(false)
  }
  const pair = { ...remote, discover, authorizationWait, metadataCurrent: () => true }
  const source = managedRemoteSource(pair)!
  expect((await source.discover!(origin, { sessionId: 'other' }, budget)).ok).toBe(false)
  expect((await source.authorizationWait(origin, { ...base, authorization: '' }, budget)).ok).toBe(false)
  expect(discover).not.toHaveBeenCalled()
  expect(authorizationWait).not.toHaveBeenCalled()
  expect((await source.discover!(origin, request, budget)).ok).toBe(true)
  expect(await source.authorizationWait(origin, base, budget)).toEqual(ok({ unchanged: true }))
  expect(discover).toHaveBeenCalledWith(origin, request, budget)
  expect(authorizationWait).toHaveBeenCalledWith(origin, base, budget)
  const pending = source.authorizationWait(origin, base, budget)
  pair.discover = vi.fn(async () => ok({ endpoints: [] }))
  expect((await pending).ok).toBe(false)
  expect(source.current()).toBe(false)
})

function metadataFixture() {
  const owner = new AbortController()
  const session = new AbortController()
  const deployment = new AbortController()
  const active = new AsyncLocalStorage<() => boolean>()
  const authorize = vi.fn(async ({ purpose }: { purpose: string }) => ok({
    environmentId: base.environmentId, rootId: base.rootId, purpose, grantDigest: base.authorization,
    path: '/srv/root', capabilities: { read: true, list: true, 'sftp-search-v1': true },
  }))
  const primary = '/workspace'
  const source = remoteMetadata({ primary, environmentId: base.environmentId, rootId: base.rootId,
    platform: 'linux', search: true }, { authorize } as unknown as Parameters<typeof remoteMetadata>[1],
  ref => ref === origin ? { primary, owner: owner.signal, session: session.signal, current: () => true } : undefined,
  deployment.signal, active, () => true)
  const budget = { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 30_000 }
  const wait = () => source.authorizationWait(origin, base, budget)
  return { owner, session, deployment, authorize, source, budget, wait }
}

it('requires the original session and a matching grant for metadata leases', async () => {
  const { source, budget, authorize } = metadataFixture()
  expect((await source.discover({ ...origin }, base, budget)).ok).toBe(false)
  expect(authorize).not.toHaveBeenCalled()
  expect((await source.discover(origin, base, budget)).ok).toBe(true)
  expect(authorize.mock.calls.map(([request]) => request.purpose)).toEqual(['list', 'search'])
  expect((await source.authorizationWait(origin, { ...base, authorization: 'a'.repeat(64) }, budget)).ok).toBe(false)
})

it.each(['session', 'owner', 'deployment'] as const)('wakes a quiet lease on %s withdrawal', async key => {
  const fixture = metadataFixture()
  const pending = fixture.wait()
  await vi.waitFor(() => expect(fixture.authorize).toHaveBeenCalledOnce())
  fixture[key].abort()
  expect(await pending).toMatchObject({ ok: false, error: { code: 'binding-changed' } })
  expect(fixture.authorize).toHaveBeenCalledOnce()
})

it('bounds simultaneous leases and rechecks each grant after the quiet interval', async () => {
  vi.useFakeTimers()
  try {
    const { wait, authorize } = metadataFixture()
    const pending = Array.from({ length: 16 }, wait)
    expect(await wait()).toMatchObject({ ok: false, error: { code: 'resource-budget' } })
    await vi.advanceTimersByTimeAsync(14_999)
    expect(authorize).toHaveBeenCalledTimes(16)
    await vi.advanceTimersByTimeAsync(1)
    expect(await Promise.all(pending)).toEqual(Array(16).fill(ok({ unchanged: true })))
    expect(authorize).toHaveBeenCalledTimes(32)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it('interrupts a stalled metadata reader at the admission deadline', async () => {
  vi.useFakeTimers()
  try {
    const { wait, authorize } = metadataFixture()
    authorize.mockImplementation(() => new Promise(() => {}))
    const pending = Array.from({ length: 16 }, wait)
    await vi.advanceTimersByTimeAsync(4_000)
    for (const answer of await Promise.all(pending)) expect(denialCode(answer)).toBe('timeout')
    expect(denialCode(await wait())).toBe('resource-budget')
    expect(authorize).toHaveBeenCalledTimes(16)
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it.each(['digest', 'path', 'admission-denied', 'capability-missing'])('handles search evidence %s', async mode => {
  const { source, budget, authorize } = metadataFixture()
  const grant = authorize.getMockImplementation()!
  authorize.mockImplementation(async request => {
    const result = await grant(request)
    if (request.purpose !== 'search' || !result.ok) return result
    if (mode === 'digest') return ok({ ...result.value, grantDigest: 'a'.repeat(64) })
    if (mode === 'path') return ok({ ...result.value, path: '/other' })
    return denied(mode)
  })
  const answer = await source.discover(origin, base, budget)
  if (mode !== 'capability-missing') expect(answer.ok).toBe(false)
  else {
    expect(authorize.mock.calls.map(([request]) => request.purpose)).toEqual(['list', 'search', 'list'])
    expect(answer).toMatchObject({ ok: true, value: { endpoints: [{ browseAuthorization: base.authorization }] } })
    expect(answer).not.toHaveProperty('value.endpoints.0.search')
  }
})

it('holds cancelled lease slots until ignored admissions settle', async () => {
  const { source, authorize, wait } = metadataFixture()
  const stalled = Promise.withResolvers<never>()
  authorize.mockImplementation(() => stalled.promise)
  for (let i = 0; i < 16; i++) {
    const controller = new AbortController()
    const pending = source.authorizationWait(origin, base, { ...featureBudget(), signal: controller.signal })
    controller.abort()
    expect((await pending).ok).toBe(false)
  }
  expect(denialCode(await wait())).toBe('resource-budget')
  expect(authorize).toHaveBeenCalledTimes(16)
  stalled.reject(new Error('late failure'))
  await stalled.promise.catch(() => {})
  expect(denialCode(await wait())).toBe('binding-changed')
  expect(authorize).toHaveBeenCalledTimes(17)
})

it.each(['discover', 'authorizationWait'] as const)('drops %s after successful metadata loses its Owner', async method => {
  vi.useFakeTimers()
  try {
    const { source, owner, budget } = metadataFixture()
    const remote = { ...fixture().remote, ...source }
    const bound = managedRemoteSource({ ...remote, [method]: (...args: Parameters<typeof source.authorizationWait>) => {
      const pending = source[method](...args)
      void pending.then(result => { if (result.ok) owner.abort() })
      return pending
    } })!
    const pending = method === 'discover'
      ? bound.discover!(origin, { sessionId: origin.session }, budget)
      : bound.authorizationWait(origin, base, budget)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(owner.signal.aborted).toBe(true)
    expect(denialCode(await pending)).toBe('provider-unavailable')
  } finally { vi.useRealTimers() }
})

it.each(['resolve', 'reject'] as const)('holds the last admission slot through late %s', async outcome => {
  vi.useFakeTimers()
  try {
    const { wait, authorize, session } = metadataFixture()
    const grant = authorize.getMockImplementation()!
    const barrier = Promise.withResolvers<void>()
    authorize.mockImplementation(async request => {
      if (authorize.mock.calls.length > 16) await barrier.promise
      return grant(request)
    })
    const pending = Array.from({ length: 16 }, wait)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(authorize).toHaveBeenCalledTimes(32)
    await vi.advanceTimersByTimeAsync(4_000)
    for (const response of await Promise.all(pending)) expect(response.ok).toBe(false)
    expect(denialCode(await wait())).toBe('resource-budget')
    if (outcome === 'resolve') barrier.resolve()
    else barrier.reject(new Error('late refusal'))
    await vi.advanceTimersByTimeAsync(0)
    const resumed = Array.from({ length: 16 }, wait)
    expect(authorize).toHaveBeenCalledTimes(48)
    expect(denialCode(await wait())).toBe('resource-budget')
    session.abort()
    for (const response of await Promise.all(resumed)) expect(denialCode(response)).toBe('binding-changed')
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})
