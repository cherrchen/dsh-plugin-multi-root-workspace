/** Offline adapter fixtures do not certify the installed dispatch. */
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
