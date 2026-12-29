import { beforeEach, expect, it, vi } from 'vitest'
import { attachInstalledAuthority, type InstalledAuthority, startAuthorityHost, type AuthorityHostOptions } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { fakeBudget } from '../support/authority-owner-fakes.ts'

const f = vi.hoisted(() => ({
  inspect: vi.fn(), acquire: vi.fn(), consume: vi.fn(), binding: vi.fn(), migrations: vi.fn(), close: vi.fn(), release: vi.fn(),
  ownerClose: vi.fn(), follower: vi.fn(), disconnect: vi.fn(),
}))
vi.mock('../../packages/distribution/src/internal/profile-authority.ts', async importOriginal => ({
  ...await importOriginal<object>(), inspectProfileDirectory: f.inspect,
}))
vi.mock('@dsh-plugin-multi-root-workspace/adapters/platform', async importOriginal => ({
  ...await importOriginal<object>(), protectedStorePaths: () => ({}), verifyProtectedStore: () => ({ ok: true }),
  consumeLeaseContention: f.consume,
  createPlatformLeaseProvider: () => ({ acquire: f.acquire }),
}))
vi.mock('@dsh-plugin-multi-root-workspace/adapters/ipc', async importOriginal => ({
  ...await importOriginal<object>(), createNativeTransport: () => ({}),
}))
vi.mock('@dsh-plugin-multi-root-workspace/adapters/sqlite', async importOriginal => ({
  ...await importOriginal<object>(),
  openSqliteStore: async () => ({ ok: true, value: {
    identity: { binding: f.binding }, installationMigrations: f.migrations, dispose: f.close,
  } }),
}))
vi.mock('@dsh-plugin-multi-root-workspace/authority/owner', async importOriginal => {
  const real = await importOriginal<typeof import('@dsh-plugin-multi-root-workspace/authority/owner')>()
  return { ...real, createAuthorityOwner(options: Parameters<typeof real.createAuthorityOwner>[0]) {
    const owner = real.createAuthorityOwner(options)
    return { start: owner.start, async dispose() { await owner.dispose(); await f.ownerClose() } }
  } }
})
vi.mock('@dsh-plugin-multi-root-workspace/authority/follower', () => ({ createAuthorityFollower: f.follower }))

const denied = (code: string) => ({ ok: false, error: { code, message: 'original' } })
const broken = () => { throw new Error('private detail') }
function start() {
  return startAuthorityHost({
    profile: { id: 'a', anchor: 'b', store: 'c', bindingEpoch: '1', run: 'd' },
    locator: 'e', physical: {}, budget: fakeBudget(),
  } as unknown as AuthorityHostOptions)
}
beforeEach(() => {
  vi.resetAllMocks()
  f.acquire.mockResolvedValue({ ok: true, value: { store: 'c', dispose: f.release } })
  f.follower.mockReturnValue({ connect: async () => ({ ok: true }), generation: '1', dispose: f.disconnect })
})
function incomplete(code: string) {
  return { ok: false, error: { code, message: 'Authority startup failed and cleanup is incomplete' } }
}
it.each(['registry-contended', 'store-unavailable'])('stops after failed Owner disposal on %s', async code => {
  f.acquire.mockResolvedValue(denied(code))
  f.ownerClose.mockImplementation(broken)
  expect(await start()).toEqual(incomplete(code))
  expect(f.ownerClose).toHaveBeenCalledOnce()
  expect(f.consume).not.toHaveBeenCalled()
  expect(f.follower).not.toHaveBeenCalled()
})
it('reports failed Follower disposal without replacing connect denial', async () => {
  f.acquire.mockResolvedValue(denied('registry-contended'))
  f.consume.mockReturnValueOnce(true)
  f.follower.mockReturnValue({ connect: async () => denied('authority-unavailable'), dispose: f.disconnect })
  f.disconnect.mockRejectedValue(new Error('private detail'))
  expect(await start()).toEqual(incomplete('authority-unavailable'))
  expect(f.disconnect).toHaveBeenCalledOnce()
})
it('attaches only after clean lease contention', async () => {
  f.acquire.mockResolvedValue(denied('registry-contended'))
  f.consume.mockReturnValueOnce(true)
  const result = await start()
  expect(f.consume).toHaveBeenCalledOnce()
  expect(f.consume.mock.calls[0]![0].acquire).toBe(f.acquire)
  expect(f.consume.mock.calls[0]![1]).toBe(await f.acquire.mock.results[0]!.value)
  expect(f.ownerClose).toHaveBeenCalledBefore(f.consume)
  expect(f.consume).toHaveBeenCalledBefore(f.follower)
  expect(result.ok && result.value.role).toBe('follower')
  expect(f.ownerClose).toHaveBeenCalledBefore(f.follower)
})
it('keeps unconfirmed acquisition contention out of the Follower path', async () => {
  const refusal = denied('registry-contended')
  f.acquire.mockResolvedValue(refusal)
  f.consume.mockReturnValueOnce(false)
  expect(await start()).toBe(refusal)
  expect(f.consume).toHaveBeenCalledOnce()
  expect(f.follower).not.toHaveBeenCalled()
})
it('does not treat a binding denial as lease contention', async () => {
  f.binding.mockReturnValue(denied('registry-contended'))
  expect(await start()).toEqual(denied('registry-contended'))
  expect(f.follower).not.toHaveBeenCalled()
})
for (const [name, code, binding] of [
  ['missing', 'binding-stale', () => null],
  ['medium', 'legacy-writer-not-isolated', () => ({ operation: 'medium-v1:x' })],
  ['migration', 'migration-conflict', () => ({ operation: 'legacy-v1:x' })],
  ['identity throw', 'store-unavailable', broken],
  ['medium throw', 'store-unavailable', () => ({ get operation() { return broken() } })],
  ['migration throw', 'store-unavailable', () => ({ operation: 'legacy-v1:x' })],
] as const) {
  it(`closes before releasing the lease on ${name} even if close rejects`, async () => {
    f.binding.mockImplementation(() => ({ ok: true, value: binding() }))
    f.migrations.mockImplementation(name === 'migration throw' ? broken : () => ({ ok: true, value: [] }))
    f.close.mockRejectedValue(new Error('private detail'))
    const result = await start()
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.release).toHaveBeenCalledOnce()
    expect(f.close).toHaveBeenCalledBefore(f.release)
    expect(result).toEqual(incomplete(code))
  })
}

it.each(['refusal', 'throw'])('preserves final Profile %s before a single failed attached Host close', async fault => {
  f.acquire.mockResolvedValue(denied('registry-contended'))
  f.consume.mockReturnValueOnce(true)
  f.disconnect.mockImplementation(broken)
  f.inspect.mockResolvedValueOnce({ ok: true, value: { anchor: 'b', locator: 'e' } })
  if (fault === 'throw') {
    const pin = new Error('Profile disposal failed')
    f.inspect.mockRejectedValueOnce(new AggregateError([pin], 'retirement-incomplete', { cause: pin }))
  } else f.inspect.mockResolvedValueOnce(denied('profile-mismatch'))
  const error = await attachInstalledAuthority('private detail', {
    profile: { id: 'a', anchor: 'b', store: 'c', bindingEpoch: '1', run: 'd' },
    locator: 'e', budget: fakeBudget(),
  } as unknown as InstalledAuthority).catch((cause: unknown) => cause)
  expect(f.disconnect).toHaveBeenCalledOnce()
  expect(error).toBeInstanceOf(AggregateError)
  const { errors, cause } = error as AggregateError
  expect(cause).toBe(errors[0])
  expect(errors.map(item => item.message)).toEqual([
    fault === 'throw' ? 'retirement-incomplete' : 'profile-mismatch', 'Authority Host disposal failed',
  ])
  if (fault === 'throw') expect(errors[0].cause.message).toBe('Profile disposal failed')
})

it.each(['refusal', 'throw', 'success'])('handles final Profile %s with an attached Owner', async fault => {
  const owners = await import('@dsh-plugin-multi-root-workspace/authority/owner')
  const attached = vi.fn(async () => ({ ok: true as const, value: undefined }))
  const create = vi.spyOn(owners, 'createAuthorityOwner').mockReturnValue({
    start: attached, generation: '1', dispose: f.ownerClose,
  } as unknown as ReturnType<typeof owners.createAuthorityOwner>)
  const pin = new Error('Profile disposal failed')
  const failure = new AggregateError([pin], 'retirement-incomplete', { cause: pin })
  f.inspect.mockImplementation(async () => {
    if (attached.mock.calls.length && fault === 'throw') throw failure
    if (attached.mock.calls.length && fault === 'refusal') return denied('profile-mismatch')
    return { ok: true, value: { anchor: 'b', locator: 'e' } }
  })
  try {
    if (fault !== 'success') f.ownerClose.mockImplementation(broken)
    const result = attachInstalledAuthority('private detail', {
      profile: { id: 'a', anchor: 'b', store: 'c', bindingEpoch: '1', run: 'd' },
      locator: 'e', budget: fakeBudget(),
    } as unknown as InstalledAuthority)
    if (fault === 'success') {
      const host = await result
      if (!host.ok) throw new Error(host.error.code)
      expect(host.value.role).toBe('owner')
      expect(f.ownerClose).not.toHaveBeenCalled()
      await Promise.all([host.value.dispose(), host.value.dispose()])
    } else {
      const error = await result.catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(AggregateError)
      const { message, cause, errors } = error as AggregateError
      expect(message).toBe('retirement-incomplete')
      expect(cause).toBe(errors[0])
      if (fault === 'throw') expect(cause).toBe(failure)
      expect(errors.map(item => item.message)).toEqual([
        fault === 'throw' ? failure.message : 'profile-mismatch', 'Authority Host disposal failed',
      ])
      expect(errors[1].cause).toBeUndefined()
    }
    expect(f.ownerClose).toHaveBeenCalledOnce()
  } finally { create.mockRestore() }
})
