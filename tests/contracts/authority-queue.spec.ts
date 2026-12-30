/**
 * Owner Store-request budget (MAX_STORE_REQUESTS = 256) on both denial sites
 * in packages/authority/src/owner.ts:
 *   - runQueued():          pending() + active() >= 256  -> 'queue-overflow'
 *   - handleWireRequest():  o.inFlight >= 256            -> 'queue-overflow'
 *
 * A real createAuthorityOwner + createAuthorityFollower pair runs over the
 * deterministic in-memory FakeTransport (same fixture family as
 * authority.spec.ts; no deployment, sockets or real timing). One queued task
 * is parked behind a gated physical.pin so the budget is saturated by count,
 * not by waiting.
 */
import { randomUUID } from 'node:crypto'
import { setImmediate as tick } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import type {
  Access,
  BoundSelection,
  Budget,
  Key,
  Origin,
  PlanExecution,
  Profile,
  Result,
  RootEdit,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { LocalReferenceTable as ReferenceTable, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createWorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import { createAuthorityFollower } from '../../packages/authority/src/follower.ts'
import { createAuthorityOwner, MAX_STORE_REQUESTS, type AuthorityOwner } from '../../packages/authority/src/owner.ts'
import {
  asId,
  asU64,
  FakeAuthorityStore,
  FakeLeaseProvider,
  FakePhysical,
  FakeTransport,
  fakeBudget,
  fakeHash,
  ZERO_U64,
} from '../support/authority-owner-fakes.ts'
import { AdapterClosures } from '../support/authority-closures.ts'

const STORE = 'store-contract' as Key['store']

function keyOf(primary = '/primary'): Key {
  const created = createWorkspaceKey(STORE, primary)
  if (!created.ok) throw new Error(created.error.message)
  return created.value
}

function originOf(profile: Profile, key: Key): Origin {
  return {
    session: asId(randomUUID()),
    epoch: asId(randomUUID()),
    hostRun: profile.run,
    key,
    agent: asId(randomUUID()),
    cwd: key.primarySpelling,
    policy: fakeHash('policy'),
  }
}

function originRef(origin: Origin) {
  return { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun }
}

function baseProfile(): Profile {
  return {
    id: asId(randomUUID()),
    store: STORE,
    bindingEpoch: asU64('1'),
    anchor: fakeHash('anchor'),
    run: asId(randomUUID()),
  }
}

function runtimeOf(profile: Profile) {
  return {
    run: profile.run,
    processInstance: fakeHash('process:' + profile.run),
    install: fakeHash('install'),
    bindingEpoch: profile.bindingEpoch,
    composition: fakeHash('composition'),
    compositionEpoch: asU64('1'),
    capabilityEpoch: asU64('1'),
    mode: 'native' as const,
    capabilities: fakeHash('capabilities'),
  }
}

function registrationOf(profile: Profile) {
  return {
    runtime: runtimeOf(profile),
    binding: fakeHash('binding:' + profile.run),
    version: ZERO_U64,
    domains: [],
  }
}

function take<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

type Harness = {
  closures: AdapterClosures
  owner: AuthorityOwner
  store: FakeAuthorityStore
  physical: FakePhysical
  candidates: ReferenceTable<string>
  transport: FakeTransport
  profile: Profile
  key: Key
  origin: Origin
  budget: () => Budget
}

function createHarness(): Harness {
  const profile = baseProfile()
  const key = keyOf('/primary')
  const candidates = new ReferenceTable<string>()
  const edits = new ReferenceTable<RootEdit>()
  const selections = new ReferenceTable<BoundSelection>()
  const proofs = new ReferenceTable<PlanExecution>()
  const physical = new FakePhysical(candidates)
  const store = new FakeAuthorityStore({
    store: STORE,
    resolveProof: proof => proofs.resolve(proof),
  })
  store.identity.bind({ profile: profile.id, locator: profile.anchor, anchor: profile.anchor, store: profile.store,
    epoch: profile.bindingEpoch, phase: 'active', operation: null, sourceStore: null })
  const leaseProvider = new FakeLeaseProvider(STORE)
  const holder: { owner: AuthorityOwner | null } = { owner: null }
  const transport = new FakeTransport(() => holder.owner?.generation ?? ZERO_U64)
  const closures = new AdapterClosures()
  const owner = createAuthorityOwner({
    bindClosureLookup: closures.bind,
    profile,
    leaseProvider,
    openStore: async (resolveProof) => {
      store.setResolver(resolveProof)
      return ok(store)
    },
    proofs,
    transport,
    physical,
    candidates,
    edits,
    selections,
    now: () => Date.now(),
    newId: () => asId(randomUUID()),
    platform: 'darwin',
  })
  holder.owner = owner
  const origin = originOf(profile, key)
  return { closures, owner, store, physical, candidates, transport, profile, key, origin, budget: () => fakeBudget() }
}

async function startHarness(): Promise<Harness> {
  expect(MAX_STORE_REQUESTS).toBe(256)
  const h = createHarness()
  take(await h.owner.start(h.budget()))
  take(await h.owner.facade.bindOrigin(h.origin, h.budget()))
  take(await h.owner.facade.register(registrationOf(h.profile), h.budget()))
  return h
}

/** Seed one root so that list reaches observeAggregates -> physical.pin. */
async function protoAdd(h: Harness, path: string, access: Access) {
  h.physical.add(path)
  const api = h.owner.facade
  const plan = take(await api.propose(
    { kind: 'add', candidate: h.candidates.bind(path), access, origin: originRef(h.origin) }, h.budget()))
  const interaction = take(await api.bindInteraction(plan.id, h.budget()))
  const token = take(await api.approve(plan.id, interaction, h.budget()))
  take(await api.submit(plan.id, token, asId(randomUUID()), h.budget()))
}

/** Connect, register and origin-bind a follower for a second host run. */
async function connectPeer(h: Harness) {
  const profile = { ...h.profile, run: asId(randomUUID()) }
  const peer = createAuthorityFollower({ profile, transport: h.transport, health: fakeHash('health') })
  const source = originOf(profile, h.key)
  const b = h.budget()
  take(await peer.connect(b))
  take(await peer.facade.register(registrationOf(profile), b))
  take(await peer.facade.bindOrigin(source, b))
  return { peer, source }
}

/** Gate physical.pin: the next call parks until release(); afterwards pin is restored. */
function gatePin(physical: FakePhysical) {
  let enter!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const original = physical.pin.bind(physical)
  physical.pin = async (candidate: Parameters<typeof original>[0], b: Budget) => {
    enter()
    await gate
    return original(candidate, b)
  }
  let released = false
  return {
    entered,
    release: () => {
      if (released) return
      released = true
      physical.pin = original
      release()
    },
  }
}

describe('Owner Store-request budget (MAX_STORE_REQUESTS=256)', () => {
  it('refuses the 257th concurrent facade request without returning a plan or committing', async () => {
    const h = await startHarness()
    const api = h.owner.facade
    const b = h.budget()
    let gate: ReturnType<typeof gatePin> | undefined
    try {
      await protoAdd(h, '/root', 'read-write')
      const commitsBefore = h.store.commits.length
      const callsBefore = h.store.commitCalls
      gate = gatePin(h.physical)
      const parked = api.list(h.origin, b)
      await gate.entered
      const queued = Array.from({ length: MAX_STORE_REQUESTS - 1 }, () => api.list(h.origin, b))
      const refusedRead = api.list(h.origin, b)
      const refusedChange = api.propose(
        { kind: 'add', candidate: h.candidates.bind('/extra'), access: 'read-only', origin: originRef(h.origin) },
        b,
      )
      expect(await refusedRead).toMatchObject({ ok: false, error: { code: 'queue-overflow' } })
      expect(await refusedChange).toMatchObject({ ok: false, error: { code: 'queue-overflow' } })
      // The refused proposal returned an error and did not change the commit count.
      expect(h.store.commits).toHaveLength(commitsBefore)
      expect(h.store.commitCalls).toBe(callsBefore)
      // The saturated queue still drains once the parked task releases.
      gate.release()
      expect((await parked).ok).toBe(true)
      for (const result of await Promise.all(queued)) expect(result.ok).toBe(true)
      // The budget is transient, not sticky: a fresh request succeeds.
      expect((await api.list(h.origin, b)).ok).toBe(true)
    } finally {
      gate?.release()
      await h.owner.dispose()
    }
  })

  it('refuses a wire request at the shared budget but keeps the consumed sequence and the connection', async () => {
    const h = await startHarness()
    const api = h.owner.facade
    const b = h.budget()
    const { peer, source } = await connectPeer(h)
    let gate: ReturnType<typeof gatePin> | undefined
    try {
      await protoAdd(h, '/root', 'read-write')
      // A facade call parks the one active queue slot; 255 wire lists fill pending.
      gate = gatePin(h.physical)
      const parked = api.list(h.origin, b)
      await gate.entered
      const wireQueued = Array.from({ length: MAX_STORE_REQUESTS - 1 }, () => peer.facade.list(source, b))
      await tick()
      // inFlight = 255 < 256, so the next wire request is admitted through
      // handleWireRequest, consumes its sequence, then fails in runQueued.
      const refusedWire = peer.facade.list(source, b)
      expect(await refusedWire).toMatchObject({ ok: false, error: { code: 'queue-overflow' } })
      gate.release()
      expect((await parked).ok).toBe(true)
      for (const result of await Promise.all(wireQueued)) expect(result.ok).toBe(true)
      // The refused request consumed its sequence: no gap, the next request is
      // admitted and the channel is not disposed.
      expect((await peer.facade.list(source, b)).ok).toBe(true)
      expect(peer.connected).toBe(true)
    } finally {
      gate?.release()
      await peer.dispose()
      await h.owner.dispose()
    }
  })

  it('refuses the 257th in-flight wire request before parsing and fences the connection on the next request', async () => {
    const h = await startHarness()
    const b = h.budget()
    const { peer, source } = await connectPeer(h)
    let gate: ReturnType<typeof gatePin> | undefined
    try {
      await protoAdd(h, '/root', 'read-write')
      // A wire request parks the active slot: every queue occupant is in-flight.
      gate = gatePin(h.physical)
      const wireParked = peer.facade.list(source, b)
      await gate.entered
      const wireQueued = Array.from({ length: MAX_STORE_REQUESTS - 1 }, () => peer.facade.list(source, b))
      await tick()
      // inFlight = 256: this request is refused before parsing and its
      // sequence is never registered on the Owner connection.
      const refused = peer.facade.list(source, b)
      expect(await refused).toMatchObject({ ok: false, error: { code: 'queue-overflow' } })
      // A facade request shares the same Store budget and is refused too.
      expect(await h.owner.facade.list(h.origin, b)).toMatchObject({ ok: false, error: { code: 'queue-overflow' } })
      gate.release()
      expect((await wireParked).ok).toBe(true)
      for (const result of await Promise.all(wireQueued)) expect(result.ok).toBe(true)
      // The unregistered sequence leaves a gap: the next request is rejected
      // as a replay gap and the Owner disposes the channel.
      expect(await peer.facade.list(source, b)).toMatchObject({ ok: false, error: { code: 'replay-rejected' } })
      expect(await peer.facade.list(source, b)).toMatchObject({ ok: false, error: { code: 'authority-changed' } })
      // Recovery is a fresh channel: reconnect resets the sequence table.
      expect((await peer.connect(b)).ok).toBe(true)
      expect((await peer.facade.list(source, b)).ok).toBe(true)
    } finally {
      gate?.release()
      await peer.dispose()
      await h.owner.dispose()
    }
  })
})
