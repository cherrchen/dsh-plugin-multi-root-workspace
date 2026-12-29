import { randomUUID } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { LocalReferenceTable, ok, type Key, type PlanExecution, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createWorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import { createAuthorityOwner } from '../../packages/authority/src/owner.ts'
import { AdapterClosures } from '../support/authority-closures.ts'
import {
  asId, asU64, fakeBudget, fakeHash, FakeAuthorityStore, FakeLeaseProvider,
  FakePhysical, FakeTransport, ZERO_U64,
} from '../support/authority-owner-fakes.ts'

const id = () => asId(randomUUID())

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

function fixture() {
  const profile = { id: id(), run: id(), store: 'store-cleanup' as Key['store'], bindingEpoch: asU64('1'), anchor: fakeHash('anchor') }
  const candidates = new LocalReferenceTable<string>()
  const physical = new FakePhysical(candidates)
  const leaseProvider = new FakeLeaseProvider(profile.store)
  const transport = new FakeTransport(() => ZERO_U64)
  const proofs = new LocalReferenceTable<PlanExecution>()
  const store = new FakeAuthorityStore({ store: profile.store, resolveProof: proof => proofs.resolve(proof) })
  store.identity.bind({ profile: profile.id, locator: profile.anchor, anchor: profile.anchor, store: profile.store,
    epoch: profile.bindingEpoch, phase: 'active', operation: null, sourceStore: null })
  const openStore = vi.fn(async () => ok(store))
  const owner = createAuthorityOwner({
    profile, candidates, physical, transport, leaseProvider, openStore,
    proofs, edits: new LocalReferenceTable(), selections: new LocalReferenceTable(),
    bindClosureLookup: new AdapterClosures().bind, platform: 'darwin', newId: id, now: Date.now,
  })
  return { owner, store, leaseProvider, transport, openStore, candidates, physical, profile }
}

it('retains the original startup and release exceptions locally and fences retries', async () => {
  const { owner, leaseProvider, openStore } = fixture()
  const cause = new Error('/private/open')
  const release = new Error('/private/close')
  const close = vi.fn(async () => { throw release })
  openStore.mockImplementationOnce(async () => {
    leaseProvider.lease!.dispose = close
    throw cause
  })
  const first = owner.start(fakeBudget())
  const second = owner.start(fakeBudget())
  const result = await first
  expect(await second).toEqual(result)
  expect(result).toMatchObject({ ok: false, error: { code: 'store-unavailable' } })
  expect(JSON.stringify(result)).not.toContain('/private')
  expect(JSON.stringify(result)).toContain('cleanup is incomplete')
  expect((await owner.start(fakeBudget())).ok).toBe(false)
  const failure = await owner.dispose().catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(AggregateError)
  if (!(failure instanceof AggregateError)) throw new Error('missing aggregate')
  expect(failure.errors).toHaveLength(2)
  expect(failure.errors[0]).toBe(cause)
  expect(failure.errors[1]).toBe(release)
  expect(leaseProvider.acquireCount).toBe(1)
  expect(close).toHaveBeenCalledTimes(1)
})

it('allows a fresh acquisition after clean rollback', async () => {
  const { owner, leaseProvider, openStore } = fixture()
  openStore.mockRejectedValueOnce(new Error('open'))
  expect((await owner.start(fakeBudget())).ok).toBe(false)
  expect((await owner.start(fakeBudget())).ok).toBe(true)
  expect(leaseProvider.acquireCount).toBe(2)
  await owner.dispose()
})

it('drains listener, Store and Lease once when shutdown races listen', async () => {
  const { owner, transport, store, leaseProvider } = fixture()
  const order: string[] = []
  const broken = (name: string) => async () => { order.push(name); throw new Error(name) }
  let shutdown: Promise<void> | undefined
  vi.spyOn(transport, 'listen').mockImplementation(async () => {
    store.dispose = broken('store')
    leaseProvider.lease!.dispose = broken('lease')
    shutdown = owner.dispose()
    return ok({ dispose: broken('listener') })
  })
  expect((await owner.start(fakeBudget())).ok).toBe(false)
  expect(owner.dispose()).toBe(shutdown)
  await expect(shutdown).rejects.toMatchObject({ errors: [
    expect.objectContaining({ code: 'authority-unavailable' }), Error('listener'), Error('store'), Error('lease'),
  ] })
  expect(order).toEqual(['listener', 'store', 'lease'])
})

it('rejects an unclosed add pin and withdraws same without losing a committed receipt', async () => {
  const { owner, candidates, physical, profile } = fixture()
  const api = owner.facade
  const b = fakeBudget()
  const key = value(createWorkspaceKey(profile.store, '/primary'))
  const ref = { session: id(), epoch: id(), hostRun: profile.run }
  const origin = { ...ref, key, agent: id(), cwd: key.primarySpelling, policy: fakeHash('policy') }
  value(await owner.start(b))
  value(await api.bindOrigin(origin, b))
  value(await api.register({
    runtime: { run: profile.run, processInstance: fakeHash('process'), install: fakeHash('install'),
      bindingEpoch: profile.bindingEpoch, composition: fakeHash('composition'), compositionEpoch: asU64('1'),
      capabilityEpoch: asU64('1'), mode: 'native', capabilities: fakeHash('capabilities') },
    binding: fakeHash('binding'), version: ZERO_U64, domains: [],
  }, b))
  physical.add('/extra')
  const pin = physical.pin.bind(physical)
  let broken = true
  physical.pin = async (...args) => {
    const result = await pin(...args)
    if (result.ok && broken) result.value.dispose = async () => { throw Error('/private/pin') }
    return result
  }
  const propose = () => api.propose({ kind: 'add', candidate: candidates.bind('/extra'), access: 'read-write', origin: ref }, b)
  expect(await propose()).toMatchObject({ ok: false, error: { code: 'identity-unverified' } })
  broken = false
  const plan = value(await propose())
  const interaction = value(await api.bindInteraction(plan.id, b))
  const token = value(await api.approve(plan.id, interaction, b))
  const request = id()
  const receipt = value(await api.submit(plan.id, token, request, b))
  expect(value(await api.refresh(origin, b)).rows[0]?.state).toBe('available')
  broken = true
  expect(value(await api.refresh(origin, b)).rows[0]?.state).not.toBe('available')
  expect(value(await api.receipt(origin, request, b))).toEqual(receipt)
  expect((await api.submit(plan.id, token, request, b)).ok).toBe(false)
  await owner.dispose()
})

it.each(['same turn', 'pending lease', 'pending store', 'pending recovery'] as const)(
  'stops shared startup at retirement during %s and releases only acquired resources',
  async stage => {
    const { owner, leaseProvider, openStore, store, transport } = fixture()
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const pause = async () => {
      entered.resolve()
      await resume.promise
    }
    const acquire = leaseProvider.acquire.bind(leaseProvider)
    const closeLease = vi.fn()
    const acquiring = vi.spyOn(leaseProvider, 'acquire').mockImplementation(async (...args) => {
      if (stage === 'pending lease') await pause()
      const result = await acquire(...args)
      if (result.ok) {
        const release = result.value.dispose.bind(result.value)
        result.value.dispose = async () => { closeLease(); await release() }
      }
      return result
    })
    openStore.mockImplementation(async () => {
      if (stage === 'pending store') await pause()
      return ok(store)
    })
    const recover = store.recover.bind(store)
    const recovering = vi.spyOn(store, 'recover').mockImplementation(async (...args) => {
      const result = await recover(...args)
      if (stage === 'pending recovery') await pause()
      return result
    })
    const mark = vi.spyOn(store, 'mutate')
    const listen = vi.spyOn(transport, 'listen')
    const closeStore = vi.spyOn(store, 'dispose')
    const starts = [owner.start(fakeBudget()), owner.start(fakeBudget())]
    if (stage !== 'same turn') await entered.promise
    const stop = owner.dispose()
    resume.resolve()
    for (const result of await Promise.all(starts)) {
      expect(result).toMatchObject({ ok: false, error: { code: 'authority-unavailable' } })
    }
    await stop
    expect(owner.dispose()).toBe(stop)
    expect(await owner.start(fakeBudget())).toMatchObject({ error: { code: 'authority-unavailable' } })
    expect(owner.connected).toBe(false)
    expect(owner.generation).toBe(ZERO_U64)
    const gotLease = stage === 'same turn' ? 0 : 1
    const gotStore = stage === 'pending store' || stage === 'pending recovery' ? 1 : 0
    expect(acquiring).toHaveBeenCalledTimes(gotLease)
    expect(closeLease).toHaveBeenCalledTimes(gotLease)
    expect(openStore).toHaveBeenCalledTimes(gotStore)
    expect(closeStore).toHaveBeenCalledTimes(gotStore)
    expect(recovering).toHaveBeenCalledTimes(stage === 'pending recovery' ? 1 : 0)
    if (stage === 'pending recovery') expect(store.meta.gen).toBe(asU64('1'))
    expect(mark).not.toHaveBeenCalled()
    expect(listen).not.toHaveBeenCalled()
  },
)

it('publishes one failing retirement before a listener can reenter disposal', async () => {
  const { owner, transport, store, leaseProvider } = fixture()
  let nested: Promise<void> | undefined
  const cause = Error('listener')
  const listener = vi.fn(async () => {
    nested = owner.dispose()
    throw cause
  })
  transport.listen = async () => ok({ dispose: listener })
  value(await owner.start(fakeBudget()))
  const closeStore = vi.spyOn(store, 'dispose')
  const closeLease = vi.spyOn(leaseProvider.lease!, 'dispose')
  const outer = owner.dispose()
  await expect(outer).rejects.toMatchObject({ errors: [cause] })
  expect(nested).toBe(outer)
  expect(owner.dispose()).toBe(outer)
  expect(listener).toHaveBeenCalledTimes(1)
  expect(closeStore).toHaveBeenCalledTimes(1)
  expect(closeLease).toHaveBeenCalledTimes(1)
  expect(await owner.start(fakeBudget())).toMatchObject({ error: { code: 'authority-unavailable' } })
})

it('retains recovery failure before both release failures without publishing the owner', async () => {
  const { owner, store, leaseProvider } = fixture()
  const errors = [Error('/private/recover'), Error('/private/store'), Error('/private/lease')]
  store.recover = async () => {
    leaseProvider.lease!.dispose = async () => { throw errors[2] }
    throw errors[0]
  }
  store.dispose = async () => { throw errors[1] }
  expect(JSON.stringify(await owner.start(fakeBudget()))).not.toContain('/private')
  expect(owner.connected).toBe(false)
  const stop = owner.dispose()
  await expect(stop).rejects.toMatchObject({ errors })
  expect(owner.dispose()).toBe(stop)
})

it('keeps a completed startup mutation without listening after retirement', async () => {
  const { owner, store, transport } = fixture()
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const mutate = store.mutate.bind(store)
  store.mutate = async (lease, gen, body, budget) => {
    const result = await mutate(lease, gen, body, budget)
    entered.resolve()
    await resume.promise
    return result
  }
  const listen = vi.spyOn(transport, 'listen')
  const pending = owner.start(fakeBudget())
  await entered.promise
  const stop = owner.dispose()
  resume.resolve()
  expect(await pending).toMatchObject({ error: { code: 'authority-unavailable' } })
  await stop
  expect(store.writes).toEqual(['mutate'])
  expect(store.meta.gen).toBe(asU64('1'))
  expect(owner.generation).toBe(ZERO_U64)
  expect(listen).not.toHaveBeenCalled()
})
