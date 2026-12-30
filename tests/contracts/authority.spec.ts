import * as refs from '../../packages/authority/src/references.ts'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type {
  Access,
  AdmissionDomain,
  Barrier,
  BarrierRequest,
  Budget,
  Change,
  Channel,
  HostRunRecord,
  Id,
  Invocation,
  Key,
  Opaque,
  Origin,
  PhysicalAnchor,
  Plan,
  PlanExecution,
  Profile,
  Receipt,
  RemoteGrantRecord,
  Reply,
  Result,
  RootEdit,
  Seal,
  Stamp,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { LocalReferenceTable as ReferenceTable, fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createWorkspaceKey } from '@dsh-plugin-multi-root-workspace/domain'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  acceptBarrier, markBarrierCommitted, recordBlocked, resumeBarrier,
  admittedHostRun, evaluateAdmission, admissionSnapshotDigest,
  computeRoster,
  createBarrierRegistry,
  planRegistration,
  planRetirement,
  verifyClosingForCommit,
  type BarrierRegistry,
  type ClosureRecord,
} from '../../packages/authority/src/admission.ts'
import { createAuthorityFollower } from '../../packages/authority/src/follower.ts'
import { createAuthorityOwner, type AuthorityOwner } from '../../packages/authority/src/owner.ts'
import { remoteGrantDigest } from '../../packages/authority/src/remote-grant.ts'
import {
  buildExecutionDocument,
  encodeExecutionDocument,
  normalizeSelection,
  parseExecutionDocument,
  scopeDigestOf,
  selectionBoundaryOf,
  targetOf,
  ZERO_HASH,
  ZERO_U64,
} from '../../packages/authority/src/plans.ts'
import {
  buildSshEvidence,
  verifySshEvidence,
  encodeWireReply,
  encodeWireRequest,
  parseWireReply,
  parseWireRequest,
  remainingMsForBudget,
  narrowBudget,
  validateReplyBinding,
  WIRE_VERSION,
  type WireReply,
} from '../../packages/authority/src/protocol.ts'
import { createStoreQueue, QueueClosedError, QueueReentrancyError } from '../../packages/authority/src/queue.ts'
import {
  bumpAvailability, pendingRestoreEntries, isCanonicalSelectionOrder, restoreBoundary,
  createAuthorityState,
  decorateAggregates,
  noteAvailability,
} from '../../packages/authority/src/restore.ts'
import {
  asId,
  asOpaque,
  asU64,
  FakeAuthorityStore,
  FakeLeaseProvider,
  FakePhysical,
  FakeTransport,
  fakeBudget,
  fakeHash,
  type FakeStoreSeed,
} from '../support/authority-owner-fakes.ts'

import { AdapterClosures } from '../support/authority-closures.ts'
import type { SshEvidence } from '../../packages/authority/src/snapshot.ts'
import type { RecoveryInventory } from '../../packages/authority/src/admission.ts'

const STORE = 'store-contract' as Key['store']

function keyOf(primary = '/primary'): Key {
  const created = createWorkspaceKey(STORE, primary)
  if (!created.ok) throw new Error(created.error.message)
  return created.value
}

function originOf(profile: Profile, key: Key, overrides: Partial<Origin> = {}): Origin {
  return {
    session: asId(randomUUID()),
    epoch: asId(randomUUID()),
    hostRun: profile.run,
    key,
    agent: asId(randomUUID()),
    cwd: key.primarySpelling,
    policy: fakeHash('policy'),
    ...overrides,
  }
}

function originRef(origin: Origin) {
  return { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun }
}

function baseProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: asId(randomUUID()),
    store: STORE,
    bindingEpoch: asU64('1'),
    anchor: fakeHash('anchor'),
    run: asId(randomUUID()),
    ...overrides,
  }
}

type Harness = {
  closures: AdapterClosures
  owner: AuthorityOwner
  store: FakeAuthorityStore
  physical: FakePhysical
  candidates: ReferenceTable<string>
  edits: ReferenceTable<RootEdit>
  selections: ReferenceTable<{ kind: 'restore'; members: readonly { member: Id; access: Access }[] }>
  transport: FakeTransport
  leaseProvider: FakeLeaseProvider
  proofs: ReferenceTable<PlanExecution>
  profile: Profile
  key: Key
  origin: Origin
  clock: { ms: number }
  budget: () => Budget
}

type SshTrust = { serving: boolean; active: boolean; peer: boolean; install: ReturnType<typeof fakeHash> }

function createHarness(options: {
  ssh?: SshTrust
  remoteEpochChanged?: (event: 'changed' | 'lost') => void
  closureSource?: 'missing' | 'unavailable'
  seed?: FakeStoreSeed
  profile?: Partial<Profile>
  primary?: string
  domains?: readonly AdmissionDomain[]
  planTtlMs?: number
  maxAdditionalRoots?: number
  prepare?: boolean
} = {}): Harness {
  const profile = baseProfile(options.profile)
  const key = keyOf(options.primary ?? '/primary')
  const candidates = new ReferenceTable<string>()
  const edits = new ReferenceTable<RootEdit>()
  const selections = new ReferenceTable<{ kind: 'restore'; members: readonly { member: Id; access: Access }[] }>()
  const proofs = new ReferenceTable<PlanExecution>()
  const physical = new FakePhysical(candidates)
  const store = new FakeAuthorityStore({
    store: STORE,
    resolveProof: proof => proofs.resolve(proof),
    ...(options.seed === undefined ? {} : { seed: options.seed }),
  })
  store.identity.bind({ profile: profile.id, locator: profile.anchor, anchor: profile.anchor, store: profile.store,
    epoch: profile.bindingEpoch, phase: 'active', operation: null, sourceStore: null })
  const leaseProvider = new FakeLeaseProvider(STORE)
  const clock = { ms: Date.parse('2026-12-16T00:00:00.000Z') }
  const holder: { owner: AuthorityOwner | null } = { owner: null }
  const transport = new FakeTransport(() => holder.owner?.generation ?? ZERO_U64)
  const closures = new AdapterClosures()
  const owner = createAuthorityOwner({
    ...(options.remoteEpochChanged ? { remoteEpochChanged: options.remoteEpochChanged } : {}),
    ...(options.ssh ? {
      orderedInstallation: () => options.ssh?.serving ? {
        profile, gen: holder.owner!.generation, install: options.ssh.install,
        binding: fakeHash('binding:' + profile.run), phase: 'serving' as const,
      } : undefined,
      managedPeer: (peer: NonNullable<Channel['peer']>) => options.ssh?.peer && transport.accepted.some(c => c.peer === peer)
        ? { pid: 101, binding: peer.binding, processInstance: peer.processInstance } : undefined,
    } : {}),
    ...(options.closureSource === 'missing' ? {} : {
      bindClosureLookup: options.closureSource === 'unavailable' ? () => { throw new Error('unavailable') } : closures.bind,
    }),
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
    now: () => clock.ms,
    newId: () => asId(randomUUID()),
    platform: 'darwin',
    ...(options.planTtlMs === undefined ? {} : { planTtlMs: options.planTtlMs }),
    ...(options.maxAdditionalRoots === undefined ? {} : { maxAdditionalRoots: options.maxAdditionalRoots }),
  })
  holder.owner = owner
  const origin = originOf(profile, key)
  const harness: Harness = {
    closures,
    owner,
    store,
    physical,
    candidates,
    edits,
    selections,
    transport,
    leaseProvider,
    proofs,
    profile,
    key,
    origin,
    clock,
    budget: () => fakeBudget(),
  }
  return harness
}

async function startHarness(options: Parameters<typeof createHarness>[0] = {}): Promise<Harness> {
  const harness = createHarness(options)
  const { owner, origin } = harness
  const started = await owner.start(fakeBudget())
  if (!started.ok) throw new Error(started.error.code + ': ' + started.error.message)
  if (options.prepare !== false) {
    const bound = await owner.facade.bindOrigin(origin, harness.budget())
    if (!bound.ok) throw new Error(bound.error.code + ': ' + bound.error.message)
    const version = await registerHost(harness, options.domains ?? [])
    if (!version.ok) throw new Error(version.error.code + ': ' + version.error.message)
  }
  return harness
}

function runtimeOf(profile: Profile, overrides: Partial<{ run: Id; bindingEpoch: U64; mode: 'native' | 'enhanced' }> = {}) {
  return {
    run: overrides.run ?? profile.run,
    processInstance: fakeHash('process:' + profile.run),
    install: fakeHash('install'),
    bindingEpoch: overrides.bindingEpoch ?? profile.bindingEpoch,
    composition: fakeHash('composition'),
    compositionEpoch: asU64('1'),
    capabilityEpoch: asU64('1'),
    mode: overrides.mode ?? 'native' as const,
    capabilities: fakeHash('capabilities'),
  }
}

function registrationOf(profile: Profile, domains: readonly AdmissionDomain[], version: U64 = ZERO_U64) {
  return {
    runtime: runtimeOf(profile),
    binding: fakeHash('binding:' + profile.run),
    version,
    domains,
  }
}

async function registerHost(harness: Harness, domains: readonly AdmissionDomain[], version: U64 = ZERO_U64): Promise<Result<U64>> {
  return harness.owner.facade.register(registrationOf(harness.profile, domains, version), harness.budget())
}

async function wireSend(
  channel: Channel,
  op: string,
  fields: Record<string, unknown>,
  options: { envelope?: Record<string, unknown>; raw?: unknown; budget?: Budget } = {},
): Promise<{ reply: Result<Reply>; parsed: Result<WireReply> }> {
  const rawBody = options.raw ?? {
    v: WIRE_VERSION,
    channel: 'wire-chan',
    seq: '1',
    requestId: asId(randomUUID()),
    op,
    profile: 'unknown-profile',
    store: STORE,
    bindingEpoch: '1',
    gen: '0',
    hostRun: asId('unknown-run'),
    remainingMs: 1000,
    ...(options.envelope ?? {}),
    ...fields,
  }
  const parsedBody = parseWireRequest(rawBody)
  const body: unknown = parsedBody.ok ? parsedBody.value : rawBody
  const id = parsedBody.ok ? parsedBody.value.requestId : asId(randomUUID())
  const kind = parsedBody.ok ? parsedBody.value.op : (typeof (rawBody as { op?: unknown }).op === 'string' ? (rawBody as { op: string }).op : 'refresh')
  const reply = await channel.request({ id, kind, body }, options.budget ?? fakeBudget())
  if (!reply.ok) return { reply, parsed: reply }
  return { reply, parsed: parseWireReply(reply.value.body) }
}

function stampOf(version: U64, rev: U64): Stamp {
  return {
    hostRun: asId('run'),
    composition: ZERO_HASH,
    compositionEpoch: ZERO_U64,
    capabilityEpoch: ZERO_U64,
    registration: ZERO_U64,
    gen: asU64('1'),
    rev,
    incarnations: [],
  }
}

/* -------------------------------------------------------------------------- */
/* Queue                                                                      */
/* -------------------------------------------------------------------------- */

describe('S6-2 Authority shared logic', () => {
  describe('Store queue', () => {
    it('serializes overlapping workspace keys in FIFO order while disjoint keys proceed', async () => {
      const queue = createStoreQueue()
      const order: string[] = []
      let releaseFirst: (() => void) | null = null
      const firstGate = new Promise<void>(resolve => {
        releaseFirst = resolve
      })
      const first = queue.run([keyOf('/a')], async () => {
        order.push('a1-start')
        await firstGate
        order.push('a1-end')
        return 'a1'
      })
      const second = queue.run([keyOf('/a')], async () => {
        order.push('a2')
        return 'a2'
      })
      const disjoint = queue.run([keyOf('/b')], async () => {
        order.push('b1')
        return 'b1'
      })
      expect(await disjoint).toBe('b1')
      expect(order).toEqual(['a1-start', 'b1'])
      releaseFirst!()
      expect(await Promise.all([first, second])).toEqual(['a1', 'a2'])
      expect(order).toEqual(['a1-start', 'b1', 'a1-end', 'a2'])
    })

    it('serializes a HostRun CAS across keys without blocking unrelated registrations', async () => {
      const queue = createStoreQueue()
      const gate = Promise.withResolvers<void>()
      const order: string[] = []
      const first = queue.run({ hostRun: 'one', keys: [keyOf('/a')] }, () => gate.promise)
      const second = queue.run({ hostRun: 'one', keys: [keyOf('/b')] }, async () => order.push('b'))
      const reader = queue.read([keyOf('/b')], async () => order.push('read'))
      await queue.run({ hostRun: 'two', keys: [keyOf('/c')] }, async () => order.push('c'))
      expect(order).toEqual(['c'])
      gate.resolve()
      await Promise.all([first, second, reader])
      expect(order).toEqual(['c', 'b', 'read'])
    })

    it('reserves all keys of a multi-key task before later overlapping tasks', async () => {
      const queue = createStoreQueue()
      const order: string[] = []
      let releaseA: (() => void) | null = null
      const gate = new Promise<void>(resolve => {
        releaseA = resolve
      })
      const a = queue.run([keyOf('/a')], async () => {
        order.push('a-start')
        await gate
        order.push('a-end')
        return 'a'
      })
      const ab = queue.run([keyOf('/a'), keyOf('/b')], async () => {
        order.push('ab')
        return 'ab'
      })
      const b = queue.run([keyOf('/b')], async () => {
        order.push('b')
        return 'b'
      })
      const c = queue.run([keyOf('/c')], async () => {
        order.push('c')
        return 'c'
      })
      expect(await c).toBe('c')
      expect(order).toEqual(['a-start', 'c'])
      releaseA!()
      expect(await Promise.all([a, ab, b])).toEqual(['a', 'ab', 'b'])
      expect(order).toEqual(['a-start', 'c', 'a-end', 'ab', 'b'])
    })

    it('refuses re-entrant enqueue from inside a running task', async () => {
      const queue = createStoreQueue()
      let inner: Promise<unknown> | null = null
      const outer = await queue.run([keyOf('/a')], async () => {
        inner = queue.run([keyOf('/b')], async () => 'inner')
        await expect(inner).rejects.toBeInstanceOf(QueueReentrancyError)
        return 'outer'
      })
      expect(outer).toBe('outer')
      expect(queue.pending()).toBe(0)
      expect(queue.active()).toBe(0)
    })

    it('orders consistent reads after earlier writes on the same key', async () => {
      const queue = createStoreQueue()
      const order: string[] = []
      let release: (() => void) | null = null
      const gate = new Promise<void>(resolve => {
        release = resolve
      })
      const write = queue.run([keyOf('/a')], async () => {
        order.push('write-start')
        await gate
        order.push('write-end')
        return 1
      })
      const read = queue.read([keyOf('/a')], async () => {
        order.push('read')
        return 2
      })
      const otherRead = queue.read([keyOf('/b')], async () => {
        order.push('other-read')
        return 3
      })
      expect(await otherRead).toBe(3)
      expect(order).toEqual(['write-start', 'other-read'])
      release!()
      expect(await Promise.all([write, read])).toEqual([1, 2])
      expect(order).toEqual(['write-start', 'other-read', 'write-end', 'read'])
    })

    it('drains queued work and rejects new tasks after close', async () => {
      const queue = createStoreQueue()
      const first = queue.run([keyOf('/a')], async () => 'first')
      queue.close()
      await expect(queue.run([keyOf('/b')], async () => 'late')).rejects.toBeInstanceOf(QueueClosedError)
      expect(queue.closed()).toBe(true)
      await queue.drain()
      expect(await first).toBe('first')
      expect(queue.pending()).toBe(0)
      expect(queue.active()).toBe(0)
    })
  })

  /* ------------------------------------------------------------------------ */
  /* Protocol                                                                 */
  /* ------------------------------------------------------------------------ */

  describe('Strict wire protocol', () => {
    const validRequest = {
      v: 2,
      channel: 'chan-1',
      seq: '1',
      requestId: 'req-1',
      op: 'refresh',
      profile: 'profile-1',
      store: 'store-1',
      bindingEpoch: '1',
      gen: '1',
      hostRun: 'run-1',
      remainingMs: 1000,
      origin: { session: 's1', epoch: 'e1', hostRun: 'run-1' },
    }

    it('accepts a canonical wire request and rejects unknown fields, ops, versions and non-canonical integers', () => {
      const parsed = parseWireRequest(validRequest)
      expect(parsed.ok).toBe(true)
      if (parsed.ok) expect(parsed.value.op).toBe('refresh')
      expect(parseWireRequest({ ...validRequest, extra: true }).ok).toBe(false)
      expect(parseWireRequest({ ...validRequest, op: 'unknown-op' }).ok).toBe(false)
      expect(parseWireRequest({ ...validRequest, v: 1 }).ok).toBe(false)
      expect(parseWireRequest({ ...validRequest, seq: '01' }).ok).toBe(false)
      expect(parseWireRequest({ ...validRequest, remainingMs: 0 }).ok).toBe(false)
      expect(parseWireRequest({ ...validRequest, remainingMs: 5_000 }).ok).toBe(false)
      expect(parseWireRequest({ ...validRequest, remainingMs: 1.5 }).ok).toBe(false)
      expect(parseWireRequest({ ...validRequest, bindingEpoch: '1.0' }).ok).toBe(false)
      const missingOrigin = { ...validRequest } as Record<string, unknown>
      delete missingOrigin.origin
      expect(parseWireRequest(missingOrigin).ok).toBe(false)
      const badCode = parseWireRequest({ ...validRequest, extra: 1 })
      expect(badCode.ok ? '' : badCode.error.code).toBe('peer-rejected')
    })

    it('strictly validates reply bodies against the closed operation table', () => {
      const base = {
        v: 2,
        channel: 'chan-1',
        seq: '1',
        requestId: 'req-1',
        op: 'barrier',
        profile: 'profile-1',
        store: 'store-1',
        bindingEpoch: '1',
        gen: '1',
        hostRun: 'run-1',
        remainingMs: 0,
        ok: true,
        revision: '3',
        value: 'barrier-accepted',
      }
      expect(parseWireReply(base).ok).toBe(true)
      expect(parseWireReply({ ...base, value: 'cancelled' }).ok).toBe(false)
      expect(parseWireReply({ ...base, extra: true }).ok).toBe(false)
      const { value: _ignored, ...withoutValue } = base
      expect(parseWireReply({ ...withoutValue, ok: false, error: { code: 'closing-required', message: 'pending' }, outcome: 'none' }).ok).toBe(true)
      expect(parseWireReply({ ...withoutValue, ok: false, error: { code: 'x', message: 'y' }, outcome: 'maybe' }).ok).toBe(false)
      expect(parseWireReply({ ...withoutValue, ok: false, error: { code: 'x', message: 'y', bogus: 1 }, outcome: 'none' }).ok).toBe(false)
      const planReply = {
        ...base,
        op: 'plan',
        value: { id: 'plan-1', digest: ZERO_HASH, version: stampOf(asU64('1'), asU64('1')), summary: ['add'] },
      }
      expect(parseWireReply(planReply).ok).toBe(true)
      expect(parseWireReply({ ...planReply, value: { id: 'plan-1', digest: 'short', version: stampOf(asU64('1'), asU64('1')), summary: ['add'] } }).ok).toBe(false)
    })

    it('binds replies to the pending request, operation, profile, store, epoch, generation and host run', () => {
      const request = parseWireRequest(validRequest)
      expect(request.ok).toBe(true)
      if (!request.ok) throw new Error('request parse failed')
      const reply: WireReply = {
        v: WIRE_VERSION,
        channel: request.value.channel,
        seq: '1',
        requestId: request.value.requestId,
        op: request.value.op,
        profile: request.value.profile,
        store: request.value.store,
        bindingEpoch: request.value.bindingEpoch,
        gen: request.value.gen,
        hostRun: request.value.hostRun,
        remainingMs: 0,
        ok: true,
        revision: '0',
        value: { key: { store: request.value.store, primarySpelling: '/primary' }, version: stampOf(asU64('1'), asU64('0')), rows: [] },
      }
      const expected = {
        requestId: request.value.requestId,
        op: request.value.op,
        gen: request.value.gen,
        profile: request.value.profile,
        store: request.value.store,
        bindingEpoch: request.value.bindingEpoch,
        hostRun: request.value.hostRun,
      }
      expect(validateReplyBinding(reply, expected).ok).toBe(true)
      const cases: Array<[Partial<typeof expected>, string]> = [
        [{ requestId: asId('other') }, 'peer-rejected'],
        [{ op: 'list' }, 'peer-rejected'],
        [{ profile: asId('other') }, 'profile-mismatch'],
        [{ store: asStore('other') }, 'store-mismatch'],
        [{ bindingEpoch: asU64('2') }, 'binding-stale'],
        [{ gen: asU64('2') }, 'authority-changed'],
        [{ hostRun: asId('other') }, 'session-stale'],
      ]
      for (const [override, code] of cases) {
        const result = validateReplyBinding(reply, { ...expected, ...override })
        expect(result.ok ? '' : result.error.code).toBe(code)
      }
      expect(encodeWireReply(reply).request).toBe(request.value.requestId)
      expect(encodeWireRequest(request.value).id).toBe(request.value.requestId)
    })

    it('derives a bounded remaining control budget and narrows handler budgets', () => {
      const controller = new AbortController()
      const now = 1_000
      expect(remainingMsForBudget({ signal: controller.signal, deadlineMonoMs: now + 10_000 }, now)).toEqual(ok(4_000))
      expect(remainingMsForBudget({ signal: controller.signal, deadlineMonoMs: now + 250 }, now)).toEqual(ok(250))
      expect(remainingMsForBudget({ signal: controller.signal, deadlineMonoMs: now - 1 }, now).ok).toBe(false)
      controller.abort()
      const aborted = remainingMsForBudget({ signal: controller.signal, deadlineMonoMs: now + 10_000 }, now)
      expect(aborted.ok ? '' : aborted.error.code).toBe('cancelled')
      const narrowed = narrowBudget({ signal: controller.signal, deadlineMonoMs: Infinity }, 300, now)
      expect(narrowed.deadlineMonoMs).toBe(now + 300)
    })
  })

  /* ------------------------------------------------------------------------ */
  /* Canonical plans and selections                                           */
  /* ------------------------------------------------------------------------ */

  describe('Plan and selection canonicalization', () => {
    it('canonicalizes restore selections by member id and rejects duplicates and invalid access', () => {
      const normalized = normalizeSelection({
        kind: 'restore',
        members: [
          { member: asId('m2'), access: 'read-write' },
          { member: asId('m1'), access: 'read-only' },
        ],
      })
      expect(normalized.ok).toBe(true)
      if (!normalized.ok || normalized.value.kind !== 'restore') throw new Error('restore normalization failed')
      expect(normalized.value.canonical.members.map(item => item.member)).toEqual(['m1', 'm2'])
      expect(normalized.value.boundary).toBe(selectionBoundaryOf(normalized.value.canonical))
      expect(normalizeSelection({ kind: 'restore', members: [{ member: asId('m1'), access: 'read-only' }, { member: asId('m1'), access: 'read-only' }] }).ok).toBe(false)
      expect(normalizeSelection({ kind: 'restore', members: [] }).ok).toBe(false)
      expect(normalizeSelection({ kind: 'restore', members: [{ member: asId('m1'), access: 'full' as Access }] }).ok).toBe(false)
      const migrate = normalizeSelection({ kind: 'migrate', op: asId('op-1'), sourceDigest: fakeHash('src') })
      expect(migrate.ok && migrate.value.kind === 'migrate').toBe(true)
    })

    it('round-trips the canonical execution document and rejects malformed stored plans', () => {
      const plan: Plan = {
        id: asId('plan-1'),
        digest: fakeHash('digest-1'),
        version: stampOf(asU64('1'), asU64('4')),
        summary: ['add', '/root-a'],
      }
      const payload = {
        domain: 'multi-root-workspace.plan.v1' as const,
        planId: plan.id,
        operation: 'restore' as const,
        target: asOpaque('sel-1'),
        profile: baseProfile(),
        actor: asId('actor'),
        origin: { session: asId('s'), epoch: asId('e'), hostRun: asId('run') },
        key: keyOf(),
        beforeAccess: null,
        afterAccess: null,
        anchor: fakeHash('boundary'),
        version: plan.version,
        selectionBoundary: fakeHash('boundary'),
        consequences: [],
        summary: plan.summary,
      }
      const selection = {
        kind: 'restore' as const,
        members: [
          { member: asId('m1'), access: 'read-only' as const },
          { member: asId('m2'), access: 'read-write' as const },
        ],
      }
      const profile = baseProfile()
      const connection = refs.createConnectionState({ id: asId('connection'), role: 'owner', profile, hostRun: profile.run })
      const origin = originOf(profile, keyOf())
      const ref = originRef(origin)
      expect(refs.bindConnectionOrigin(connection, origin).ok).toBe(true)
      expect(refs.resolveChangeOrigin(connection, ref)).toEqual(ok(origin))
      expect(refs.resolveLiveOrigin(connection, { ...ref, session: asId('') })).toMatchObject({ error: { code: 'invalid-ref' } })
      expect(refs.originRefKey(ref)).not.toBe(refs.originRefKey({ ...ref, epoch: asId('other') }))
      const table = new ReferenceTable<string>()
      const candidate = table.bind('/workspace', 'candidate')
      expect(refs.resolveConnectionReference(connection, 'candidate', table, candidate)).toEqual(ok('/workspace'))
      table.release(candidate)
      expect(refs.resolveConnectionReference(connection, 'candidate', table, candidate)).toMatchObject({ error: { code: 'invalid-ref' } })

      const token = asOpaque('confirmation')
      const resolve = () => refs.planForToken(connection, token, plan.id)
      expect(resolve()).toMatchObject({ error: { code: 'capability-invalid' } })
      connection.tokens.set(token, asId('other'))
      expect(resolve()).toMatchObject({ error: { code: 'capability-mismatch' } })
      connection.tokens.set(token, plan.id)
      expect(resolve()).toMatchObject({ error: { code: 'plan-not-found' } })
      const record: refs.PlanRecord = {
        plan, canonical: payload, origin, key: origin.key, actor: payload.actor, target: payload.target,
        change: { kind: 'restore', selection: payload.target },
        planned: { kind: 'restore', selection, boundary: payload.selectionBoundary },
        version: plan.version, expiresAtMs: 1000, binding: null, token: null, interaction: null,
        approvedAtMs: null, committed: false,
      }
      connection.plans.set(plan.id, record)
      expect(resolve()).toMatchObject({ error: { code: 'capability-invalid' } })
      record.token = token
      expect(resolve()).toEqual(ok(record))
      expect(refs.dropPlan(connection, plan.id)).toBe(record)
      expect(refs.dropPlan(connection, plan.id)).toBeUndefined()
      expect(resolve()).toMatchObject({ error: { code: 'capability-invalid' } })
      const doc = buildExecutionDocument({
        plan,
        payload,
        selection,
        effects: { grants: [{ key: keyOf(), member: asId('m1'), incarnation: asId('inc-1'), grantEpoch: asU64('4') }] },
      })
      const grant = doc.effects.grants[0]!
      const corrupt = [
        null, { ...doc, plan: null }, { ...doc, payload: null }, { ...doc, effects: null },
        { ...doc, effects: {} }, { ...doc, selection: null }, { ...doc, selection: { kind: 'restore', members: [null] } },
        ...[{ id: '' }, { digest: '' }, { version: {} }].map(fields => ({ ...doc, plan: { ...plan, ...fields } })),
        ...[{ key: null }, { operation: 'unknown' }, { target: '' }].map(fields => ({ ...doc, payload: { ...payload, ...fields } })),
        ...[null, {}, ...[{ member: '' }, { incarnation: '' }, { grantEpoch: '01' }, { availabilityEpoch: '-1' }]
          .map(fields => ({ ...grant, ...fields }))].map(item => ({ ...doc, effects: { grants: [item] } })),
      ]
      for (const invalid of corrupt) {
        expect(parseExecutionDocument(JSON.stringify(invalid))).toMatchObject({ ok: false, error: { code: 'store-corrupt' } })
      }
      expect(isCanonicalSelectionOrder(selection)).toBe(true)
      expect(isCanonicalSelectionOrder({ ...selection, members: [...selection.members].reverse() })).toBe(false)
      expect(restoreBoundary(selection)).toBe(selectionBoundaryOf(selection))
      const clone = refs.clonePlan(plan)
      expect(clone).toEqual(plan)
      expect(clone.version).not.toBe(plan.version)
      expect(clone.summary).not.toBe(plan.summary)
      expect(refs.cloneBoundSelection(selection)).toEqual(selection)
      expect(refs.cloneBoundSelection(selection)).not.toBe(selection)
      const migration = { kind: 'migrate' as const, op: plan.id, sourceDigest: plan.digest }
      expect(refs.cloneBoundSelection(migration)).toEqual(migration)
      const member = refs.idOf('m1')
      const edits: RootEdit[] = [
        { kind: 'alias', member, alias: 'new' }, { kind: 'alias-id', member, aliasId: 'new-id' },
        { kind: 'skills', member, skillsEnabled: false }, { kind: 'order', member, before: null },
      ]
      for (const edit of edits) {
        expect(refs.cloneRootEdit(edit)).toEqual(edit)
        expect(refs.cloneRootEdit(edit)).not.toBe(edit)
      }
      expect(targetOf({ kind: 'remove', member, origin: payload.origin })).toBe(refs.memberTarget(member))
      expect(targetOf({ kind: 'add', candidate: payload.target, access: 'read-only', origin: payload.origin })).toBe(payload.target)
      expect(targetOf({ kind: 'skills', edit: payload.target, origin: payload.origin })).toBe(payload.target)
      const encoded = encodeExecutionDocument(doc)
      const parsed = parseExecutionDocument(encoded)
      expect(parsed.ok).toBe(true)
      if (!parsed.ok) throw new Error('execution document failed to parse')
      expect(parsed.value.planId).toBe('plan-1')
      expect(parsed.value.selection?.members.map(item => item.member)).toEqual(['m1', 'm2'])
      expect(parsed.value.effects.grants[0]?.incarnation).toBe('inc-1')
      expect(parseExecutionDocument('not-json').ok).toBe(false)
      expect(parseExecutionDocument(JSON.stringify({ ...doc, v: 2 })).ok).toBe(false)
      expect(parseExecutionDocument(JSON.stringify({ ...doc, effects: { grants: [{ key: { store: STORE }, member: 'm', incarnation: 'i', grantEpoch: '1' }] } })).ok).toBe(false)
      expect(parseExecutionDocument(JSON.stringify({ ...doc, extra: true })).ok).toBe(false)
      expect(scopeDigestOf(payload)).toMatch(/^[0-9a-f]{64}$/u)
      expect(targetOf({ kind: 'restore', selection: asOpaque('sel-1') })).toBe('sel-1')
    })

    it('keeps plan digests sensitive to selection boundaries and authority targets', () => {
      const make = (selectionBoundary: string, target: string): Plan => ({
        id: asId('plan-1'),
        digest: fakeHash('digest:' + selectionBoundary + target),
        version: stampOf(asU64('1'), asU64('1')),
        summary: ['restore'],
      })
      const left = make('boundary-a', 'target-a')
      const right = make('boundary-b', 'target-a')
      expect(left.digest).not.toBe(right.digest)
      expect(selectionBoundaryOf({ kind: 'restore', members: [{ member: asId('m1'), access: 'read-only' }] }))
        .not.toBe(selectionBoundaryOf({ kind: 'restore', members: [{ member: asId('m1'), access: 'read-write' }] }))
    })
  })

  /* ------------------------------------------------------------------------ */
  /* Restore state reconstruction                                             */
  /* ------------------------------------------------------------------------ */

  describe('Restore state reconstruction', () => {
    const key = keyOf()
    const anchor: PhysicalAnchor = {
      platform: 'darwin',
      proofKind: 'fake.darwin.v1',
      format: 'fake-format',
      method: 'fake-method',
      version: '1',
      canonical: '/root-a',
      volume: fakeHash('vol'),
      object: fakeHash('obj'),
      reuse: fakeHash('reuse'),
    }
    const root = {
      ref: asId('root-1'),
      anchor: { kind: 'verified' as const, canonical: '/root-a', volume: anchor.volume, object: anchor.object, reuse: anchor.reuse },
    }
    const membership = {
      key,
      memberId: asId('m1'),
      rootRef: root.ref,
      spelling: '/root-a',
      addedAt: '2026-12-16T00:00:00.000Z',
      position: 0,
      skillsEnabled: true,
    }
    const grant = {
      key,
      memberId: asId('m1'),
      rootRef: root.ref,
      access: 'read-write' as const,
      canonical: '/root-a',
      anchor: root.anchor,
      grantEpoch: asU64('1'),
      availabilityEpoch: asU64('0'),
      incarnation: asId('inc-1'),
    }
    const aggregate = {
      aggregate: { root, membership, grant },
      proofKind: 'fake.darwin.v1',
      physical: anchor,
    }

    it('reconstructs grant epochs, current-term grants, restored members and pending restore roster from commits', () => {
      const oldPlan: Plan = { id: asId('old-plan'), digest: fakeHash('old'), version: stampOf(asU64('1'), asU64('1')), summary: ['add'] }
      const oldDoc = encodeExecutionDocument(buildExecutionDocument({
        plan: oldPlan,
        payload: {
          domain: 'multi-root-workspace.plan.v1',
          planId: oldPlan.id,
          operation: 'add',
          target: asOpaque('cand'),
          profile: baseProfile(),
          actor: asId('actor'),
          origin: { session: asId('s'), epoch: asId('e'), hostRun: asId('run') },
          key,
          beforeAccess: null,
          afterAccess: 'read-write',
          anchor: null,
          version: oldPlan.version,
          selectionBoundary: null,
          consequences: [],
          summary: oldPlan.summary,
        },
        effects: { grants: [{ key, member: asId('m1'), incarnation: asId('inc-1'), grantEpoch: asU64('1'), availabilityEpoch: asU64('0') }] },
      }))
      const takeover = createAuthorityState({
        commits: [{ rev: asU64('1'), gen: asU64('1'), request: asId('r1'), actor: asId('actor'), planCanonical: oldDoc, kind: 'add', scopeDigest: fakeHash('scope') }],
        gen: asU64('2'),
        aggregates: [aggregate],
        recoveredGen: asU64('2'),
      })
      expect(takeover.ok).toBe(true)
      if (!takeover.ok) throw new Error('state reconstruction failed')
      expect(takeover.value.currentTerm.size).toBe(0)
      expect(takeover.value.pending.get(key.store + '\u0000' + key.primarySpelling + '\u0000m1')?.incarnation).toBe('inc-1')
      expect(takeover.value.availability.get(key.store + '\u0000' + key.primarySpelling + '\u0000m1')).toBe('1')

      const restorePlan: Plan = { id: asId('restore-plan'), digest: fakeHash('restore'), version: stampOf(asU64('2'), asU64('2')), summary: ['restore'] }
      const restoreDoc = encodeExecutionDocument(buildExecutionDocument({
        plan: restorePlan,
        payload: {
          domain: 'multi-root-workspace.plan.v1',
          planId: restorePlan.id,
          operation: 'restore',
          target: asOpaque('sel'),
          profile: baseProfile(),
          actor: asId('actor'),
          origin: { session: asId('s'), epoch: asId('e'), hostRun: asId('run') },
          key,
          beforeAccess: null,
          afterAccess: null,
          anchor: fakeHash('boundary'),
          version: restorePlan.version,
          selectionBoundary: fakeHash('boundary'),
          consequences: [],
          summary: restorePlan.summary,
        },
        selection: { kind: 'restore', members: [{ member: asId('m1'), access: 'read-write' }] },
        effects: { grants: [{ key, member: asId('m1'), incarnation: asId('inc-2'), grantEpoch: asU64('2'), availabilityEpoch: asU64('2') }] },
      }))
      const restoredAggregate = {
        ...aggregate,
        aggregate: { ...aggregate.aggregate, grant: { ...grant, incarnation: asId('inc-2') } },
      }
      const restored = createAuthorityState({
        commits: [
          { rev: asU64('1'), gen: asU64('1'), request: asId('r1'), actor: asId('actor'), planCanonical: oldDoc, kind: 'add', scopeDigest: fakeHash('scope') },
          { rev: asU64('2'), gen: asU64('2'), request: asId('r2'), actor: asId('actor'), planCanonical: restoreDoc, kind: 'restore', scopeDigest: fakeHash('scope') },
        ],
        gen: asU64('2'),
        aggregates: [restoredAggregate],
        recoveredGen: asU64('3'),
      })
      expect(restored.ok).toBe(true)
      if (!restored.ok) throw new Error('restored state failed')
      const memberKey = key.store + '\u0000' + key.primarySpelling + '\u0000m1'
      expect(refs.memberCacheKey(key, asId('m1'))).toBe(memberKey)
      expect(pendingRestoreEntries(restored.value, key, { kind: 'restore', members: [{ member: asId('m1'), access: 'read-write' }] }))
        .toMatchObject({ ok: false, error: { code: 'revive-target-changed' } })
      expect(bumpAvailability(restored.value, key, asId('unseen'))).toBe('1')
      expect(bumpAvailability(restored.value, key, asId('unseen'))).toBe('2')
      expect(restored.value.pending.size).toBe(0)
      expect(restored.value.restored.get(memberKey)).toBe('inc-2')
      expect(restored.value.currentTerm.get(memberKey)?.grantEpoch).toBe('2')
      expect(restored.value.persisted.get(memberKey)?.incarnation).toBe('inc-2')
      const decorated = decorateAggregates([restoredAggregate], restored.value)
      expect(decorated[0]?.aggregate.grant.grantEpoch).toBe('2')
    })

    it('bumps availability epochs on takeover and availability transitions', () => {
      const state = createAuthorityState({
        commits: [],
        gen: asU64('1'),
        aggregates: [aggregate],
        recoveredGen: asU64('1'),
      })
      if (!state.ok) throw new Error('state failed')
      const memberKey = key.store + '\u0000' + key.primarySpelling + '\u0000m1'
      expect(state.value.availability.get(memberKey)).toBe('0')
      expect(noteAvailability(state.value, key, asId('m1'), true)).toBe('0')
      expect(noteAvailability(state.value, key, asId('m1'), false)).toBe('1')
      expect(noteAvailability(state.value, key, asId('m1'), false)).toBe('1')
      expect(noteAvailability(state.value, key, asId('m1'), true)).toBe('2')
    })
  })

  /* ------------------------------------------------------------------------ */
  /* Registration and retirement rules                                        */
  /* ------------------------------------------------------------------------ */

  describe('Risk domain registration and retirement rules', () => {
    const key = keyOf()
    const domain = (overrides: Partial<AdmissionDomain> = {}): AdmissionDomain => ({
      key,
      scope: fakeHash('scope-1'),
      version: ZERO_U64,
      use: 'grant',
      routes: [{ id: asId('route-local'), class: 'local' }],
      ...overrides,
    })
    const profile = baseProfile()
    const meta = {
      store: STORE,
      gen: asU64('1'),
      rev: asU64('3'),
      ownerInstance: asId('owner'),
      leaseNonce: fakeHash('nonce'),
      bindingEpoch: asU64('1'),
      semantics: asU64('1'),
      protocol: asU64('2'),
      activation: asU64('1'),
      phase: 'live' as const,
    }

    it('validates registration CAS, domain coverage and retirement-required shrink', () => {
      const first = planRegistration({ registration: registrationOf(profile, [domain()]), connectionHostRun: profile.run, profile, meta, existing: null })
      expect(first.ok).toBe(true)
      if (!first.ok) throw new Error('registration failed')
      expect(first.value.record.version).toBe('1')
      expect(first.value.domains[0]?.version).toBe('1')
      expect(first.value.record.phase).toBe('held')
      expect(first.value.record.bindingDigest).toBe(fakeHash('binding:' + profile.run))

      const stale = planRegistration({ registration: registrationOf(profile, [domain({ version: asU64('1') })]), connectionHostRun: profile.run, profile, meta, existing: first.value.record })
      expect(stale.ok ? '' : stale.error.code).toBe('stale-registration')

      const missingRetire = planRegistration({ registration: registrationOf(profile, [], asU64('1')), connectionHostRun: profile.run, profile, meta, existing: first.value.record })
      expect(missingRetire.ok ? '' : missingRetire.error.code).toBe('retirement-required')

      const shrink = planRegistration({
        registration: registrationOf(profile, [domain({ version: asU64('1'), routes: [] })], asU64('1')),
        connectionHostRun: profile.run,
        profile,
        meta,
        existing: first.value.record,
      })
      expect(shrink.ok ? '' : shrink.error.code).toBe('invalid-ref')

      const expanded = planRegistration({
        registration: registrationOf(profile, [domain({ version: asU64('1'), routes: [{ id: asId('route-local'), class: 'local' }, { id: asId('route-ordered'), class: 'ordered' }] })], asU64('1')),
        connectionHostRun: profile.run,
        profile,
        meta,
        existing: first.value.record,
      })
      expect(expanded.ok).toBe(true)
      if (expanded.ok) {
        expect(expanded.value.record.version).toBe('2')
        expect(expanded.value.domains[0]?.version).toBe('2')
      }

      const wrongEpoch = planRegistration({ registration: { ...registrationOf(profile, [domain()]), runtime: runtimeOf(profile, { bindingEpoch: asU64('2') }) }, connectionHostRun: profile.run, profile, meta, existing: null })
      expect(wrongEpoch.ok ? '' : wrongEpoch.error.code).toBe('binding-stale')
    })

    it('requires retirement seals to cover registered local routes, versions and bindings', () => {
      const first = planRegistration({ registration: registrationOf(profile, [domain()]), connectionHostRun: profile.run, profile, meta, existing: null })
      if (!first.ok) throw new Error('registration failed')
      const existing: HostRunRecord = { ...admittedHostRun(first.value.record) }
      const binding = existing.bindingDigest!
      const seal = {
        scope: fakeHash('scope-1'),
        version: asU64('1'),
        routes: [asId('route-local')],
        binding,
        entryClosed: fakeHash('entry'),
        copiesInvalidated: fakeHash('copies'),
        queueDisposition: fakeHash('queue'),
      }
      const other = domain({ key: keyOf('/other'), scope: fakeHash('other'), version: asU64('1') })
      const wide = domain({ version: asU64('1'), routes: [...domain().routes, { id: asId('ordered'), class: 'ordered' }] })
      const source = { ...existing, domains: [wide, other] }
      const shrink = registrationOf(profile, [domain({ version: asU64('1') }), other], source.version)
      const input = { profile, meta, existing: source, connectionHostRun: profile.run }
      expect(planRegistration({ ...input, registration: shrink }).ok).toBe(false)
      // An inline seal does not carry the retirement record required to drop a route.
      expect(planRegistration({ ...input, registration: { ...shrink, sealed: [seal] } }))
        .toMatchObject({ error: { code: 'retirement-required' } })
      const partial = { version: source.version, keys: [key], sealed: [seal], retirement: fakeHash('partial') }
      const close = (keys: readonly typeof key[], sealed = [seal]) => planRetirement({
        retirement: { ...partial, keys, sealed }, connectionHostRun: profile.run, existing: source,
      })
      for (const invalid of [close([]), close([key,key]), close([other.key]), close([key], [seal,seal]), close([keyOf('/missing')])]) {
        expect(invalid.ok).toBe(false)
      }
      const closed = close([key])
      if (!closed.ok) throw new Error(closed.error.code)
      expect(closed.value).toEqual({ ...existing, domains: [other], version: '2', retirementProof: null })
      const narrowed = planRegistration({ registration: registrationOf(profile, [domain(), other], closed.value.version),
        connectionHostRun: profile.run, profile, meta, existing: closed.value })
      if (!narrowed.ok) throw new Error(narrowed.error.code)
      expect(narrowed.value.domains.find(d => d.scope === seal.scope)?.version).toBe('3')
      expect(narrowed.value.domains).toContainEqual(other)
      expect(planRetirement({ retirement: { ...partial, version: asU64('3') }, connectionHostRun: profile.run,
        existing: narrowed.value.record }).ok).toBe(false)
      const missing = planRetirement({ retirement: { version: asU64('1'), sealed: [], retirement: fakeHash('retire') }, connectionHostRun: profile.run, existing })
      expect(missing.ok ? '' : missing.error.code).toBe('retirement-incomplete')
      if (!missing.ok) expect(missing.error.missing).toHaveLength(1)

      const wrongRoutes = planRetirement({
        retirement: { version: asU64('1'), sealed: [{ ...seal, routes: [asId('other-route')] }], retirement: fakeHash('retire') },
        connectionHostRun: profile.run,
        existing,
      })
      expect(wrongRoutes.ok ? '' : wrongRoutes.error.code).toBe('seal-invalid')

      const wrongBinding = planRetirement({
        retirement: { version: asU64('1'), sealed: [{ ...seal, binding: fakeHash('other-binding') }], retirement: fakeHash('retire') },
        connectionHostRun: profile.run,
        existing,
      })
      expect(wrongBinding.ok ? '' : wrongBinding.error.code).toBe('seal-invalid')

      const retired = planRetirement({
        retirement: { version: asU64('1'), sealed: [seal], retirement: fakeHash('retire') },
        connectionHostRun: profile.run,
        existing,
      })
      expect(retired.ok).toBe(true)
      if (retired.ok) {
        expect(retired.value.phase).toBe('retired')
        expect(retired.value.retirementProof).toBe(fakeHash('retire'))
        expect(retired.value.version).toBe('2')
        expect(retired.value.domains).toEqual([])
      }

      const orderedOnly = planRegistration({
        registration: registrationOf(profile, [domain({ use: 'protect', routes: [{ id: asId('route-ordered'), class: 'ordered' }] })]),
        connectionHostRun: profile.run,
        profile,
        meta,
        existing: null,
      })
      expect(orderedOnly.ok).toBe(true)
      if (orderedOnly.ok) {
        const orderedRetire = planRetirement({
          retirement: { version: asU64('1'), sealed: [], retirement: fakeHash('retire') },
          connectionHostRun: profile.run,
          existing: orderedOnly.value.record,
        })
        expect(orderedRetire.ok).toBe(false)
        expect(planRetirement({
          retirement: { version: asU64('1'), sealed: [{ ...seal, routes: [] }], retirement: fakeHash('retire') },
          connectionHostRun: profile.run, existing: orderedOnly.value.record,
        }).ok).toBe(true)
      }
    })

    it.each(['disconnect', 'takeover'] as const)('requires fresh seals before narrowing after %s', loss => {
      const input = { profile, meta, connectionHostRun: profile.run }
      const wide = domain({ use: 'both' })
      const first = planRegistration({ ...input, registration: registrationOf(profile, [wide]), existing: null })
      if (!first.ok) throw new Error(first.error.code)
      const original = first.value.record
      const previous = original.domains[0]!
      const existing: HostRunRecord = loss === 'disconnect'
        ? { ...original, phase: 'uncertain', version: asU64('2') }
        : { ...original, lastGen: ZERO_U64 }
      const seal = (version: U64) => ({
        scope: previous.scope, version, binding: original.bindingDigest!, routes: [asId('route-local')],
        entryClosed: fakeHash('entry'), copiesInvalidated: fakeHash('copies'), queueDisposition: fakeHash('queue'),
      })
      const narrow = (row: HostRunRecord) => planRegistration({
        ...input,
        existing: row,
        registration: {
          ...registrationOf(profile, [domain({ version: row.domains[0]!.version })], row.version),
          sealed: [seal(row.domains[0]!.version)],
        },
      })
      // A recovered run must cover the full roster before retirement.
      expect(narrow(existing)).toMatchObject({ error: { code: 'retirement-required' } })
      const rebound = planRegistration({ ...input, existing, registration: registrationOf(profile, [previous], existing.version) })
      if (!rebound.ok) throw new Error(rebound.error.code)
      const fresh = rebound.value.record
      const version = fresh.domains[0]!.version
      expect(BigInt(version)).toBeGreaterThan(BigInt(existing.version))
      expect(narrow(fresh)).toMatchObject({ error: { code: 'retirement-required' } })
      const retire = (proof: U64) => planRetirement({
        existing: fresh, connectionHostRun: profile.run,
        retirement: { version: fresh.version, sealed: [seal(proof)], retirement: fakeHash('retirement') },
      })
      expect(retire(previous.version)).toMatchObject({ error: { code: 'seal-invalid' } })
      expect(retire(version)).toMatchObject({ ok: true, value: { phase: 'retired', domains: [] } })
    })

    it('isolates registration scopes and fences stale versions at retirement', () => {
      const register = (domains: AdmissionDomain[], existing: HostRunRecord | null = null) =>
        planRegistration({ registration: registrationOf(profile, domains, existing?.version ?? ZERO_U64),
          connectionHostRun: profile.run, profile, meta, existing })
      const first = register([domain()])
      if (!first.ok) throw new Error(first.error.code)
      const row = first.value.record
      const old = row.domains[0]!
      for (const invalid of [
        [domain(), domain()], [domain(), domain({ key: keyOf('/other') })],
        [domain({ key: { ...key, store: 'foreign' as Key['store'] } })],
        [domain({ routes: [...old.routes, ...old.routes] })], [old],
      ]) expect(register(invalid).ok).toBe(false)
      expect(register([domain()], row).ok).toBe(false)
      expect(register([{ ...old, scope: fakeHash('other') }], row).ok).toBe(false)
      for (const field of ['install', 'processInstance']) {
        expect(register([old], { ...row, phase: 'uncertain', [field]: fakeHash('different') }))
          .toMatchObject({ error: { code: 'profile-mismatch' } })
      }
      expect(register([old], { ...row, phase: 'retired' }).ok).toBe(false)
      expect(register([old], { ...row, version: ZERO_U64 }).ok).toBe(false)
      const full = { ...row, version: asU64('9223372036854775807') }
      expect(register([old], full)).toMatchObject({ error: { code: 'counter-overflow' } })
      const retire = (existing: HostRunRecord | null, version = row.version) =>
        planRetirement({ existing, connectionHostRun: profile.run, retirement: { version, sealed: [], retirement: fakeHash('end') } })
      for (const result of [retire(null), retire({ ...row, run: asId('other') }), retire({ ...row, phase: 'retired' }),
        retire(row, ZERO_U64), retire({ ...row, bindingDigest: null }), retire(full, full.version)]) expect(result.ok).toBe(false)
    })

    it('recomputes barrier rosters from registered domains and rejects stale barriers', () => {
      const first = planRegistration({ registration: registrationOf(profile, [domain()]), connectionHostRun: profile.run, profile, meta, existing: null })
      if (!first.ok) throw new Error('registration failed')
      const hostRuns: HostRunRecord[] = [admittedHostRun(first.value.record)]
      const roster = computeRoster(hostRuns, [key])
      expect(roster).toMatch(/^[0-9a-f]{64}$/u)
      expect(computeRoster(hostRuns, [keyOf('/other')])).not.toBe(roster)
      expect(computeRoster(hostRuns, [key])).toBe(roster)
      const registry: BarrierRegistry = createBarrierRegistry()
      const barrier: Barrier = {
        change: asId('plan-1'),
        epoch: asU64('1'),
        scope: fakeHash('plan-digest'),
        base: asU64('3'),
        roster,
        binding: first.value.record.bindingDigest!,
      }
      const input = { gen: meta.gen, meta, hostRuns, connectionHostRun: profile.run, channelId: asId('channel') }
      const gates = createBarrierRegistry()
      const request = { ...barrier, keys: [key] }
      const accept = (patch: Partial<BarrierRequest>) => acceptBarrier(gates, { ...input, request: { ...request, ...patch } })
      for (const patch of [{ epoch: ZERO_U64 }, { base: ZERO_U64 }, { keys: [] }, { keys: [key, key] },
        { keys: [{ ...key, store: 'foreign' as Key['store'] }] }, { binding: ZERO_HASH }, { roster: ZERO_HASH }]) {
        expect(accept(patch).ok).toBe(false)
      }
      const seal = { scope: domain().scope, version: asU64('1'), routes: [asId('route-local')], binding: barrier.binding,
        entryClosed: fakeHash('closed'), copiesInvalidated: fakeHash('invalid'), queueDisposition: fakeHash('queue') }
      const verifyClosure = (_run: HostRunRecord, _domain: AdmissionDomain, actual: Seal) =>
        actual.entryClosed === seal.entryClosed
      const block = (patch: Partial<Barrier> = {}, sealed = [seal]) =>
        recordBlocked(gates, { ...input, verifyClosure, request: { ...barrier, sealed, ...patch } })
      const resume = (decision: 'aborted' | 'committed', revision = meta.rev, patch: Partial<Barrier> = {}) =>
        resumeBarrier(gates, { ...input, request: { ...barrier, revision, decision, ...patch },
          commitRecord: () => ok(null), beforeRelease: () => ok(true) })
      expect(block().ok).toBe(false)
      expect(resume('aborted').ok).toBe(false)
      expect(accept({}).ok).toBe(true)
      expect(accept({}).ok).toBe(true)
      expect(accept({ scope: ZERO_HASH }).ok).toBe(false)
      expect(accept({ change: asId('other') }).ok).toBe(false)
      for (const patch of [{ epoch: ZERO_U64 }, { scope: ZERO_HASH }]) {
        expect(block(patch).ok).toBe(false)
        expect(resume('aborted', meta.rev, patch).ok).toBe(false)
      }
      expect(block({}, []).ok).toBe(false)
      expect(block({}, [seal, seal]).ok).toBe(false)
      expect(block({}, [{ ...seal, routes: [] }]).ok).toBe(false)
      expect(block({}, [{ ...seal, version: ZERO_U64 }]).ok).toBe(false)
      expect(block().ok).toBe(true)
      expect(block({}, [{ ...seal, entryClosed: ZERO_HASH }]).ok).toBe(false)
      expect(resume('committed').ok).toBe(false)
      expect(resume('aborted', ZERO_U64).ok).toBe(false)
      const revision = asU64('4')
      expect(markBarrierCommitted(gates, barrier.change, asId('request'), revision)).toBe(1)
      expect(markBarrierCommitted(gates, barrier.change, asId('request'), revision)).toBe(0)
      expect(block().ok).toBe(false)
      expect(resume('aborted').ok).toBe(false)
      expect(resume('committed').ok).toBe(false)
      expect(resume('committed', revision)).toMatchObject({ error: { code: 'commit-missing' } })
      expect(gates.states).toHaveLength(1)
      const accepted = (() => {
        // The owner accepts through acceptBarrier; this pure check proves verifyClosingForCommit refuses unsealed local domains.
        return verifyClosingForCommit({ registry, verifyClosure, liveChannel: () => input.channelId, generation: asU64('1'), planId: barrier.change, planDigest: barrier.scope, baseRev: barrier.base, keys: [key], hostRuns })
      })()
      expect(accepted.ok ? '' : accepted.error.code).toBe('closing-required')
      const orderedOnlyRuns = hostRuns.map(run => ({
        ...run,
        domains: run.domains.map(entry => ({ ...entry, routes: [{ id: asId('route-ordered'), class: 'ordered' as const }] })),
      }))
      expect(verifyClosingForCommit({ registry, verifyClosure, liveChannel: () => undefined, generation: asU64('1'), planId: barrier.change, planDigest: barrier.scope, baseRev: barrier.base, keys: [key], hostRuns: orderedOnlyRuns }).ok).toBe(true)
    })
  })

  /* ------------------------------------------------------------------------ */
  /* Owner refusal ordering, tokens and wire fencing                          */
  /* ------------------------------------------------------------------------ */

  describe('Owner refusal ordering and confirmation tokens', () => {
    function requireValue<T>(result: Result<T>): T {
      if (!result.ok) throw new Error(result.error.code + ' ' + result.error.message)
      return result.value
    }

    it('rechecks the acknowledged binding when registrations queue for the same HostRun', async () => {
      const h = await startHarness({ prepare: false })
      try {
        const base = registrationOf(h.profile, [{ key: h.key, scope: fakeHash('scope'), version: ZERO_U64,
          use: 'grant', routes: [{ id: asId('ordered'), class: 'ordered' }] }])
        const api = h.owner.facade
        const first = requireValue(await api.register(base, h.budget()))
        const domains = base.domains.map(domain => ({ ...domain, version: first }))
        const [renew, drift] = await Promise.all([
          api.register({ ...base, version: first, domains }, h.budget()),
          api.register({ ...base, version: asU64('2'), domains, runtime: { ...base.runtime, mode: 'enhanced' } }, h.budget()),
        ])
        expect(renew).toEqual(ok(asU64('2')))
        expect(drift).toMatchObject({ error: { code: 'registration-changed' } })
        expect(h.store.hostRuns.get(h.profile.run)).toMatchObject({ version: '2', domains })
        expect(h.store.commits).toHaveLength(0)
      } finally { await h.owner.dispose() }
    })

    it.each(['missing', 'unavailable'] as const)('retains local risk when the Adapter read port is %s', async closureSource => {
      const h = await startHarness({ prepare: false, closureSource })
      try {
        const scope = fakeHash('local-scope')
        const route = asId('local')
        const registration = registrationOf(h.profile, [{ key: h.key, scope, version: ZERO_U64,
          use: 'protect', routes: [{ id: route, class: 'local' }] }])
        const version = requireValue(await h.owner.facade.register(registration, h.budget()))
        const sealed = [{ scope, version, binding: registration.binding, routes: [route],
          entryClosed: fakeHash('closed'), copiesInvalidated: fakeHash('copies'), queueDisposition: fakeHash('queue') }]
        const before = structuredClone(h.store.hostRuns.get(h.profile.run))
        expect(await h.owner.facade.retire({ version, retirement: fakeHash('retired'), sealed }, h.budget()))
          .toMatchObject({ error: { code: 'retirement-incomplete' } })
        expect(h.store.hostRuns.get(h.profile.run)).toEqual(before)
      } finally { await h.owner.dispose() }
    })

    it('requires a supervised witness even for a well-formed ordered-only retirement', async () => {
      const h = await startHarness({ prepare: false })
      try {
        const draft: AdmissionDomain = { key: h.key, scope: sha256Hex(canonicalJson(h.key)), version: ZERO_U64,
          use: 'grant', routes: [{ id: asId('authority.execution'), class: 'ordered' }] }
        const registration = registrationOf(h.profile, [draft])
        const version = requireValue(await h.owner.facade.register(registration, h.budget()))
        const domain = { ...draft, version }
        const { binding, runtime } = registration
        const observed = { run: h.profile.run, gen: h.owner.generation, version, binding,
          processInstance: runtime.processInstance, stopped: true, running: null, activation: 'inert', effective: null }
        const sealed = [{ scope: domain.scope, version, binding, routes: [],
          entryClosed: sha256Hex(canonicalJson({ observed, routes: domain.routes })),
          copiesInvalidated: sha256Hex(canonicalJson({ observed, scope: domain.scope, local: [] })),
          queueDisposition: sha256Hex(canonicalJson({ observed, domain, closed: true })) }]
        const retirement = sha256Hex(canonicalJson({ observed, sealed }))
        expect(await h.owner.facade.retire({ version, sealed, retirement }, h.budget()))
          .toMatchObject({ error: { code: 'retirement-incomplete' } })
        expect(h.store.hostRuns.get(h.profile.run)).toMatchObject({ phase: 'held', retirementProof: null, domains: [domain] })
      } finally { await h.owner.dispose() }
    })

    it('retrieves closure by live channel and domain, preserving the original row until all facts match', async () => {
      const h = await startHarness({ prepare: false })
      try {
        const domain: AdmissionDomain = { key: h.key, scope: fakeHash('scope'), version: ZERO_U64, use: 'both',
          routes: [{ id: asId('local'), class: 'local' }, { id: asId('ordered'), class: 'ordered' }] }
        const version = requireValue(await registerHost(h, [domain]))
        const retirement = fakeHash('retirement')
        const proof = { kind: 'retire', version, retirement, nativeClean: true, protection: 'ended' } as const
        const seal = h.closures.close(h.profile.run, { ...domain, version }, proof)
        const original = h.closures.records[0]!
        const before = structuredClone(h.store.hostRuns.get(h.profile.run))
        const submit = () => h.owner.facade.retire({ version, retirement, sealed: [seal] }, h.budget())
        const partials = [
          ...Object.keys(original.peer).map(field => ({ peer: { ...original.peer, [field]: 'stale' } })),
          ...['entryClosed', 'copiesInvalidated', 'pendingWithdrawn', 'issuanceStopped'].map(field => ({ [field]: false })),
          ...['nativeClean', 'protection', 'version', 'retirement', 'kind'].map(field => ({ proof: { ...proof, [field]: null } })),
          ...['scope', 'key', 'use', 'version', 'routes'].map(field => ({ domain: { ...original.domain, [field]: null } })),
          { domain: { ...original.domain, routes: domain.routes.slice(0, 1) } },
          { seal: { ...seal, routes: [] } }, { seal: null },
        ]
        for (const patch of partials) {
          h.closures.read = row => ({ ...row, ...patch }) as ClosureRecord
          expect(await submit()).toMatchObject({ error: { code: 'retirement-incomplete' } })
          expect(h.store.hostRuns.get(h.profile.run)).toEqual(before)
        }
        h.closures.read = () => { throw new Error('reader unavailable') }
        expect(await submit()).toMatchObject({ error: { code: 'retirement-incomplete' } })
        h.closures.read = row => row
        expect(await submit()).toEqual(ok(asU64('2')))
        expect(h.store.hostRuns.get(h.profile.run)).toMatchObject({ phase: 'retired', retirementProof: retirement, domains: [] })
      } finally { await h.owner.dispose() }
    })

    it.each(['before', 'during'])('invalidates a local seal when its peer disappears %s submit validation', async moment => {
      const h = await startHarness()
      const profile = { ...h.profile, run: asId(randomUUID()) }
      const peer = createAuthorityFollower({ profile, transport: h.transport, health: fakeHash('health') })
      const b = h.budget()
      try {
        const api = h.owner.facade
        h.physical.add('/folder')
        requireValue(await applyAdd(h, h.candidates.bind('/folder'), 'read-write'))
        requireValue(await peer.connect(b))
        const scope = fakeHash('local-scope')
        const route = asId('local')
        const registration = registrationOf(profile, [{ key: h.key, scope, version: ZERO_U64, use: 'both',
          routes: [{ id: route, class: 'local' }] }])
        const version = requireValue(await peer.facade.register(registration, b))
        const member = requireValue(await api.list(h.origin, b)).rows[0]!.id
        const plan = requireValue(await api.propose({ kind: 'remove', member, origin: originRef(h.origin) }, b))
        const interaction = requireValue(await api.bindInteraction(plan.id, b))
        const token = requireValue(await api.approve(plan.id, interaction, b))
        const { binding } = registration
        const barrier = { change: plan.id, epoch: h.owner.generation, scope: plan.digest, base: plan.version.rev,
          roster: computeRoster([...h.store.hostRuns.values()], [h.key]), binding }
        requireValue(await peer.facade.barrier({ ...barrier, keys: [h.key] }, b))
        const seal = h.closures.close(profile.run, { ...registration.domains[0]!, version }, { kind: 'blocked', barrier })
        requireValue(await peer.facade.blocked({ ...barrier, sealed: [seal] }, b))
        const server = h.transport.accepted[0]!
        const peerIdentity = h.closures.peers.get(profile.run)!
        expect(peerIdentity.transport).toEqual({ binding: server.peer!.binding, processInstance: server.peer!.processInstance })
        expect(Object.isFrozen(peerIdentity) && Object.isFrozen(peerIdentity.transport)).toBe(true)
        if (moment === 'before') {
          server.close('lost')
          await server.closed
        } else {
          const pin = h.physical.pin.bind(h.physical)
          h.physical.pin = async (...args) => {
            server.close('lost')
            await server.closed
            return pin(...args)
          }
        }
        const request = asId(randomUUID())
        expect(await api.submit(plan.id, token, request, b)).toMatchObject({ error: { code: 'closing-required' } })
        expect(h.store.receipts.has(request)).toBe(false)
        expect(h.store.commits).toHaveLength(1)
        expect(requireValue(await api.list(h.origin, b)).version.rev).toBe(barrier.base)
      } finally { await peer.dispose(); await h.owner.dispose() }
    })

    it('rejects invalid owner configuration and expired starts before acquiring the lease', async () => {
      for (const options of [{ planTtlMs: 0 }, { maxAdditionalRoots: -1 }]) {
        const h = createHarness(options)
        expect(await h.owner.start(h.budget())).toMatchObject({ error: { code: 'config-invalid' } })
        expect(h.leaseProvider.acquireCount).toBe(0)
        await h.owner.dispose()
      }
      const h = createHarness()
      expect((await h.owner.start(fakeBudget(-1))).ok).toBe(false)
      expect(h.leaseProvider.acquireCount).toBe(0)
      await h.owner.dispose()
    })

    it('does not publish a partial owner when recovery or listener setup fails', async () => {
      for (const fault of ['recover', 'info', 'snapshot', 'commits', 'mark', 'listen', 'throw', 'water']) {
        const h = createHarness()
        const unavailable = () => fail('store-unavailable', 'interrupted startup')
        switch (fault) {
          case 'recover': h.store.recover = async () => unavailable(); break
          case 'info': h.store.info = unavailable; break
          case 'snapshot': h.store.snapshot = unavailable; break
          case 'commits': h.store.commitsForGen = unavailable; break
          case 'mark': h.store.mutate = async () => unavailable(); break
          case 'listen': h.transport.listen = async () => unavailable(); break
          case 'throw': h.transport.listen = async () => { throw new Error('listener failed') }; break
          case 'water': h.store.identity.advanceHighWater = unavailable; break
        }
        const code = fault === 'throw' ? 'authority-unavailable' : fault === 'water' ? 'outcome-unknown' : 'store-unavailable'
        expect(await h.owner.start(h.budget()), fault).toMatchObject({ error: { code } })
        expect(h.store.disposed).toBe(true)
        expect(h.leaseProvider.lease?.disposed).toBe(true)
        expect(h.owner.generation).toBe(ZERO_U64)
        await h.owner.dispose()
      }
    })

    it('withdraws the original Owner connection synchronously on disconnect', async () => {
      const events: string[] = []
      const h = await startHarness({ remoteEpochChanged: event => events.push(event) })
      try {
        const disconnected = h.owner.facade.disconnect()
        expect(events).toEqual(['lost'])
        await disconnected
      } finally { await h.owner.dispose() }
    })

    it('withdraws the Owner signal before asynchronous retirement starts', async () => {
      const events: string[] = []
      const h = await startHarness({ remoteEpochChanged: event => events.push(event) })
      const closing = h.owner.dispose()
      expect(events).toEqual(['lost'])
      await closing
    })

    it('keeps the original receipt after a high-water update fails following commit', async () => {
      const events: string[] = []
      const h = await startHarness({ remoteEpochChanged: event => events.push(event) })
      try {
        expect(await h.owner.start(h.budget())).toEqual(ok({ gen: h.owner.generation }))
        expect(h.leaseProvider.acquireCount).toBe(1)
        h.store.identity.advanceHighWater = () => fail('store-unavailable', 'index unavailable')
        const result = await protoAdd(h, '/committed', 'read-only')
        expect(result).toMatchObject({ error: { code: 'outcome-unknown' } })
        expect(events).toEqual(['lost'])
        const committed = h.store.commits[0]!
        expect(await h.owner.facade.receipt(h.origin, committed.request, h.budget())).toMatchObject({
          ok: true, value: { rev: committed.rev },
        })
        expect(h.store.commits).toHaveLength(1)
      } finally { await h.owner.dispose() }
    })

    it.each(['management', 'admission'])('withholds in-flight %s when another key loses its high-water update', async kind => {
      const h = await startHarness({ domains: [{
        key: keyOf(), scope: fakeHash('grant'), version: ZERO_U64, use: 'grant',
        routes: [{ id: asId('ordered'), class: 'ordered' }],
      }] })
      const api = h.owner.facade
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      try {
        requireValue(await protoAdd(h, '/project', 'read-write'))
        const member = requireValue(await api.list(h.origin, h.budget())).rows[0]!.id
        const key = keyOf('/second')
        const origin = originOf(h.profile, key)
        requireValue(await api.bindOrigin(origin, h.budget()))
        const pin = h.physical.pin.bind(h.physical)
        h.physical.pin = async (...args) => {
          h.physical.pin = pin
          entered.resolve()
          await resume.promise
          return pin(...args)
        }
        const pending = kind === 'management' ? api.management(h.origin, h.budget()) : api.admit({
          call: asId(randomUUID()), origin: originRef(h.origin), env: { kind: 'local', namespace: fakeHash('namespace') },
          tool: 'tool', kind: 'read', args: fakeHash('args'), policy: h.origin.policy, limits: fakeHash('limits'),
          targets: [{ member, components: [] }],
        }, h.budget())
        await entered.promise
        h.store.identity.advanceHighWater = () => fail('store-unavailable', 'index unavailable')
        const attempted = await protoAdd({ ...h, key, origin }, '/second-extra', 'read-only')
        expect(attempted).toMatchObject({ error: { code: 'outcome-unknown' } })
        resume.resolve()
        const result = await pending
        expect(result).toMatchObject({ error: { code: 'outcome-unknown' } })
        expect(result).not.toHaveProperty('error.correlation')
        expect(h.store.commits).toHaveLength(2)
      } finally { resume.resolve(); await h.owner.dispose() }
    })

    it('releases the lease on each recovered header mismatch before publishing the owner', async () => {
      for (const [field, code] of [
        ['store', 'store-mismatch'], ['bindingEpoch', 'binding-stale'], ['gen', 'authority-changed'],
        ['phase', 'store-unavailable'], ['ownerInstance', 'lease-lost'], ['leaseNonce', 'lease-lost'],
      ] as const) {
        const h = createHarness()
        h.store.info = () => ok({ ...h.store.meta, [field]: 'foreign' })
        expect(await h.owner.start(h.budget())).toMatchObject({ error: { code } })
        expect(h.leaseProvider.lease?.disposed).toBe(true)
        expect(h.store.disposed).toBe(true)
        expect(h.owner.generation).toBe(ZERO_U64)
        await h.owner.dispose()
      }
    })

    it('shares concurrent recovery and waits for an interrupted start during disposal', async () => {
      const h = createHarness()
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const recover = h.store.recover.bind(h.store)
      h.store.recover = async (...args) => {
        entered.resolve()
        await resume.promise
        return recover(...args)
      }
      const a = h.owner.start(h.budget())
      const b = h.owner.start(h.budget())
      await entered.promise
      const closed = h.owner.dispose()
      let drained = false
      void closed.then(() => { drained = true })
      await Promise.resolve()
      expect(drained).toBe(false)
      expect(h.store.disposed).toBe(false)
      expect(h.leaseProvider.lease?.disposed).toBe(false)
      resume.resolve()
      for (const result of await Promise.all([a, b])) {
        expect(result).toMatchObject({ error: { code: 'authority-unavailable' } })
      }
      await closed
      expect(h.leaseProvider.acquireCount).toBe(1)
      expect(h.leaseProvider.lease?.disposed).toBe(true)
      expect(h.store.disposed).toBe(true)
      expect(await h.owner.start(h.budget())).toMatchObject({ error: { code: 'authority-unavailable' } })
    })

    it('rejects stale runtime and incomplete invocation coordinates before evaluating rights', async () => {
      const h = await startHarness({ domains: [{
        key: keyOf(), scope: fakeHash('scope'), version: ZERO_U64, use: 'grant',
        routes: [{ id: asId('second'), class: 'local' }, { id: asId('first'), class: 'ordered' }],
      }] })
      try {
        const gen = h.owner.generation
        const runtime = runtimeOf(h.profile)
        const hostRun = h.store.hostRuns.get(h.profile.run)!
        const invocation: Invocation = {
          call: asId(randomUUID()), origin: originRef(h.origin), env: { kind: 'local', namespace: fakeHash('ns') },
          tool: 'read', kind: 'read', args: fakeHash('args'), policy: h.origin.policy, limits: fakeHash('limits'), targets: [],
        }
        const input = {
          invocation, runtime, hostRun, gen, meta: h.store.meta, key: h.key, origin: h.origin,
          hostRuns: [hostRun], declaredRuntimes: new Map([[h.profile.run, runtime]]),
          aggregates: [], classified: [], barriers: [],
          state: requireValue(createAuthorityState({ commits: [], gen, aggregates: [], recoveredGen: gen })),
        }
        const retired = { ...hostRun, run: asId('old'), phase: 'retired' as const }
        const peer = { ...hostRun, run: asId('peer') }
        const admitted = requireValue(evaluateAdmission({ ...input, hostRuns: [hostRun, peer, retired] }))
        expect(admitted.stamps.map(stamp => stamp.hostRun).sort()).toEqual([hostRun.run, peer.run].sort())
        for (const patch of [{ tool: '' }, { kind: '' }, { targets: [{ member: asId('a'), components: ['..'] }] }]) {
          expect(evaluateAdmission({ ...input, invocation: { ...invocation, ...patch } })).toMatchObject({ error: { code: 'invalid-ref' } })
        }
        expect(evaluateAdmission({ ...input, runtime: { ...runtime, run: asId('foreign') } })).toMatchObject({ error: { code: 'session-stale' } })
        expect(evaluateAdmission({ ...input, origin: { ...h.origin, session: asId('foreign') } })).toMatchObject({ error: { code: 'session-stale' } })
        for (const [patch, code] of [
          [{ phase: 'retired' }, 'host-run-retired'], [{ phase: 'draining' }, 'closing-required'],
          [{ bindingDigest: null }, 'registration-required'], [{ lastGen: ZERO_U64 }, 'registration-required'],
        ] as const) {
          expect(evaluateAdmission({ ...input, hostRun: { ...hostRun, ...patch } })).toMatchObject({ error: { code } })
        }
      } finally { await h.owner.dispose() }
    })

    it.each(['retired', 'rebinding'] as const)('rejects remote reads under a changed Index binding (%s)', async phase => {
      const h = await startHarness()
      const api = h.owner.facade
      const ref = originRef(h.origin)
      try {
        const active = requireValue(h.store.identity.binding(h.profile.id))!
        expect(requireValue(await api.readRemoteGrants(ref, h.budget()))).toEqual([])
        const snapshot = h.store.snapshot.bind(h.store)
        h.store.snapshot = lease => {
          const result = snapshot(lease)
          requireValue(h.store.identity.update({ ...active, phase }))
          return result
        }
        const pending = api.readRemoteGrants(ref, h.budget())
        const expected = { ok: false, error: { code: 'binding-stale' } }
        expect(await pending).toMatchObject(expected)
        expect(await api.readRemoteGrants(ref, h.budget())).toMatchObject(expected)
      } finally { await h.owner.dispose() }
    })

    it('propagates snapshot loss to reads, planning and confirmation without committing', async () => {
      const h = await startHarness()
      const api = h.owner.facade
      const b = h.budget()
      try {
        h.physical.add('/extra')
        const candidate = requireValue(await api.bindCandidate('/extra', b))
        const add = { kind: 'add', origin: originRef(h.origin), candidate, access: 'read-only' } as const
        const first = requireValue(await api.propose(add, b))
        const token = requireValue(await api.approve(first.id, requireValue(await api.bindInteraction(first.id, b)), b))
        const second = requireValue(await api.propose(add, b))
        const interaction = requireValue(await api.bindInteraction(second.id, b))
        h.store.snapshot = () => fail('store-quarantined', 'lost snapshot')
        const denial = { error: { code: 'store-quarantined' } }
        expect(await api.refresh(h.origin, b)).toMatchObject(denial)
        expect(await api.readRemoteGrants(originRef(h.origin), b)).toMatchObject(denial)
        expect(await api.propose(add, b)).toMatchObject(denial)
        expect(await api.approve(second.id, interaction, b)).toMatchObject(denial)
        expect(await api.submit(first.id, token, asId(randomUUID()), b)).toMatchObject(denial)
        expect(h.store.commits).toHaveLength(0)
      } finally { await h.owner.dispose() }
    })

    it('keeps an overlapping read live for identical binds but fences a policy change', async () => {
      const h = await startHarness()
      const api = h.owner.facade
      const b = h.budget()
      try {
        requireValue(await protoAdd(h, '/project', 'read-write'))
        const pin = h.physical.pin.bind(h.physical)
        const first = requireValue(await api.bindOrigin(h.origin, b))
        const changed = { ...h.origin, policy: fakeHash('updated-policy') }
        let next = h.origin
        let version: U64 | undefined
        h.physical.pin = async (...args) => {
          version = requireValue(await api.bindOrigin({ ...next, key: { ...next.key } }, b))
          return pin(...args)
        }
        expect(await api.list(h.origin, b)).toMatchObject({ ok: true })
        expect(version).toBe(first)
        next = changed
        expect(await api.management(h.origin, b)).toMatchObject({ error: { code: 'session-stale' } })
        expect(version).not.toBe(first)
        expect(await api.refresh(changed, b)).toMatchObject({ ok: true })
      } finally { await h.owner.dispose() }
    })

    it('distinguishes pin failures from observation drift and never renews a grant during refresh', async () => {
      const h = await startHarness()
      const api = h.owner.facade
      const b = h.budget()
      try {
        const pin = h.physical.pin.bind(h.physical)
        const candidate = requireValue(await api.bindCandidate('/untrusted', b))
        for (const code of ['not-a-directory', 'identity-unverified', 'capability-missing', 'lease-lost']) {
          h.physical.pin = async () => fail(code, 'cannot pin')
          expect(await applyAdd(h, candidate, 'read-only')).toMatchObject({
            error: { code: code === 'capability-missing' ? 'capability-unsupported' : code },
          })
        }
        h.physical.pin = pin
        requireValue(await protoAdd(h, '/project', 'read-write'))
        for (const code of ['not-a-directory', 'identity-unverified', 'lease-lost']) {
          h.physical.pin = async () => fail(code, 'cannot observe')
          const result = await api.refresh(h.origin, b)
          if (code === 'lease-lost') expect(result).toMatchObject({ error: { code } })
          else expect(requireValue(result).rows[0]?.state).not.toBe('available')
        }
        h.physical.pin = pin
        for (const status of ['missing', 'unprovable', 'failure'] as const) {
          h.physical.compareAnchor = () => status === 'failure' ? fail('identity-unverified', status) : ok(status)
          expect(requireValue(await api.list(h.origin, b)).rows[0]?.state).not.toBe('available')
        }
        expect(h.store.commits).toHaveLength(1)
      } finally { await h.owner.dispose() }
    })

    it('refuses snapshot drift at both approval and submit and leaves the store untouched', async () => {
      for (const [field, code] of [
        ['store', 'store-mismatch'], ['gen', 'authority-changed'], ['phase', 'authority-changed'],
        ['bindingEpoch', 'binding-stale'], ['rev', 'plan-mismatch'],
      ] as const) {
        const h = await startHarness()
        const api = h.owner.facade
        const b = h.budget()
        try {
          h.physical.add('/extra')
          const candidate = requireValue(await api.bindCandidate('/extra', b))
          const propose = async () => requireValue(await api.propose({
            kind: 'add', origin: originRef(h.origin), candidate, access: 'read-only',
          }, b))
          const first = await propose()
          const token = requireValue(await api.approve(first.id, requireValue(await api.bindInteraction(first.id, b)), b))
          const second = await propose()
          const interaction = requireValue(await api.bindInteraction(second.id, b))
          h.store.meta = { ...h.store.meta, [field]: '99' }
          expect(await api.approve(second.id, interaction, b)).toMatchObject({ error: { code } })
          expect(await api.submit(first.id, token, asId(randomUUID()), b)).toMatchObject({ error: { code } })
          expect(h.store.commits).toHaveLength(0)
        } finally { await h.owner.dispose() }
      }
    })

    it('requires confirmation before replacing a changed directory and preserves the member identity', async () => {
      const h = await startHarness({ maxAdditionalRoots: 1 })
      const api = h.owner.facade
      const b = h.budget()
      try {
        requireValue(await protoAdd(h, '/project', 'read-only'))
        const original = requireValue(await api.list(h.origin, b)).rows[0]!
        h.physical.add('/project', { object: fakeHash('replacement') })
        expect(requireValue(await api.refresh(h.origin, b)).rows[0]?.state).not.toBe('available')
        expect((await protoAdd(h, '/unrelated', 'read-write')).ok).toBe(false)
        expect(h.store.commits).toHaveLength(1)
        const candidate = requireValue(await api.bindCandidate('/project', b))
        requireValue(await applyAdd(h, candidate, 'read-only'))
        expect(requireValue(await api.list(h.origin, b)).rows).toMatchObject([
          { id: original.id, access: 'read-only', state: 'available' },
        ])
        expect(h.store.commits).toHaveLength(2)
      } finally { await h.owner.dispose() }
    })

    it('refuses missing, overlapping and malformed candidates before granting a plan', async () => {
      const h = await startHarness()
      const api = h.owner.facade
      const b = h.budget()
      const origin = originRef(h.origin)
      try {
        for (const path of ['/bad\ud800', '/bad\udfff']) expect((await api.bindCandidate(path, b)).ok).toBe(false)
        const candidate = requireValue(await api.bindCandidate('/missing-🌳', b))
        expect(await applyAdd(h, candidate, 'read-only')).toMatchObject({ error: { code: 'missing' } })
        expect((await applyAdd(h, candidate, 'bad' as Access)).ok).toBe(false)
        expect((await protoAdd(h, '/primary', 'read-write')).ok).toBe(false)
        const member = asId('absent')
        for (const kind of ['remove', 'revoke', 'access'] as const) {
          expect(await api.propose({ kind, origin, member, access: 'read-only' } as Change, b))
            .toMatchObject({ error: { code: 'unknown-member' } })
        }
        for (const kind of ['restore', 'fork', 'rebind', 'migrate'] as const) {
          expect((await api.propose({ kind, selection: asOpaque('missing') }, b)).ok).toBe(false)
        }
        expect(h.store.commits).toHaveLength(0)
      } finally { await h.owner.dispose() }
    })

    it('rejects stale interactions and conflicting request IDs across overlapping proposals', async () => {
      const h = await startHarness({ planTtlMs: 1000 })
      const api = h.owner.facade
      const b = h.budget()
      const propose = async (path: string) => {
        h.physical.add(path)
        const candidate = requireValue(await api.bindCandidate(path, b))
        return requireValue(await api.propose({ kind: 'add', candidate, origin: originRef(h.origin), access: 'read-only' }, b))
      }
      try {
        const expired = await propose('/expired')
        h.clock.ms += 2000
        expect(await api.bindInteraction(expired.id, b)).toMatchObject({ error: { code: 'plan-expired' } })
        const first = await propose('/one')
        const next = await propose('/two')
        const stale = requireValue(await api.bindInteraction(next.id, b))
        const request = asId(randomUUID())
        const unknown = asOpaque('unbound')
        expect(await api.submit(first.id, unknown, request, b)).toMatchObject({ error: { code: 'capability-invalid' } })
        const token = requireValue(await api.approve(first.id, requireValue(await api.bindInteraction(first.id, b)), b))
        expect(await api.submit(asId('absent-plan'), token, request, b)).toMatchObject({ error: { code: 'capability-mismatch' } })
        requireValue(await api.submit(first.id, token, request, b))
        for (const id of [first.id, request]) {
          expect(await api.cancel(id, b)).toMatchObject({ error: { code: 'already-committed' } })
        }
        expect(await api.bindInteraction(first.id, b)).toMatchObject({ error: { code: 'already-committed' } })
        expect(await api.approve(next.id, stale, b)).toMatchObject({ error: { code: 'plan-mismatch' } })
        expect(await api.submit(next.id, unknown, request, b)).toMatchObject({ error: { code: 'request-conflict' } })
        expect(await api.submit(next.id, unknown, asId(randomUUID()), b)).toMatchObject({ error: { code: 'capability-invalid' } })
        expect(h.store.commits).toHaveLength(1)
      } finally { await h.owner.dispose() }
    })

    it('invalidates interaction, cached plan and local references across origin loss and disconnect', async () => {
      const h = await startHarness()
      const api = h.owner.facade
      const b = h.budget()
      const origin = originRef(h.origin)
      expect(api.generation).toBe(h.owner.generation)
      h.physical.add('/root-a')
      const candidate = requireValue(await api.bindCandidate('/root-a', b))
      const change: Change = { kind: 'add', origin, candidate, access: 'read-only' }
      const plan = requireValue(await api.propose(change, b))
      expect(api.matchesPlan(plan)).toEqual(ok(true))
      for (const patch of [{ digest: ZERO_HASH }, { version: { ...plan.version, rev: asU64('33') } },
        { summary: [] }, { summary: plan.summary.map(() => 'wrong') }]) {
        expect(api.matchesPlan({ ...plan, ...patch })).toMatchObject({ error: { code: 'plan-mismatch' } })
      }
      expect(api.matchesPlan({ ...plan, id: asId('') }).ok).toBe(false)
      const interaction = requireValue(await api.bindInteraction(plan.id, b))
      expect((await api.unbindOrigin(origin, b)).ok).toBe(true)
      expect(api.matchesPlan(plan).ok).toBe(false)
      expect((await api.approve(plan.id, interaction, b)).ok).toBe(false)
      expect((await api.bindOrigin(h.origin, b)).ok).toBe(false)
      expect((await api.list(h.origin, b)).ok).toBe(false)
      const fresh = { ...h.origin, epoch: asId('fresh') }
      requireValue(await api.bindOrigin(fresh, b))
      const next = requireValue(await api.propose({ ...change, origin: originRef(fresh) }, b))
      const bound = requireValue(await api.bindInteraction(next.id, b))
      const token = requireValue(await api.approve(next.id, bound, b))
      expect((await api.bindInteraction(next.id, b)).ok).toBe(false)
      expect((await api.approve(next.id, bound, b)).ok).toBe(false)
      await api.disconnect()
      expect(api.matchesPlan(next).ok).toBe(false)
      expect((await api.submit(next.id, token, asId('request'), b)).ok).toBe(false)
      expect((await api.refresh(fresh, b)).ok).toBe(false)
      expect(h.store.commits).toHaveLength(0)
      await h.owner.dispose()
    })

    it('refuses malformed, ambiguous or foreign origin and selection bindings', async () => {
      const h = await startHarness()
      const api = h.owner.facade
      const b = h.budget()
      const empty = asId('')
      const member = asId('m')
      const origin = originRef(h.origin)
      for (const invalid of [null, { ...h.origin, policy: 'bad' }, { ...h.origin, cwd: '' },
        { ...h.origin, key: { ...h.key, store: 'other' } }, { ...h.origin, key: { ...h.key, primarySpelling: '' } },
        { ...h.origin, hostRun: member }]) {
        expect((await api.bindOrigin(invalid as Origin, b)).ok).toBe(false)
      }
      expect((await api.unbindOrigin({ ...origin, epoch: empty }, b)).ok).toBe(false)
      expect((await api.list({ ...h.origin, agent: member }, b)).ok).toBe(false)
      expect((await api.bindCandidate('', b)).ok).toBe(false)
      expect((await api.bindEdit({ kind: 'alias', member: empty, alias: 'bad' }, b)).ok).toBe(false)
      expect((await api.bindEdit({ kind: 'alias', member, alias: 'valid' }, b)).ok).toBe(true)
      expect((await api.bindSelection({ kind: 'migrate', op: empty, sourceDigest: ZERO_HASH }, b)).ok).toBe(false)
      expect((await api.bindSelection({ kind: 'migrate', op: member, sourceDigest: 'bad' as never }, b)).ok).toBe(false)
      expect((await api.bindSelection({ kind: 'restore', members: [] }, b)).ok).toBe(false)
      const selection = requireValue(await api.bindSelection({ kind: 'migrate', op: member, sourceDigest: ZERO_HASH }, b))
      for (const kind of ['fork', 'restore', 'migrate', 'rebind'] as const) {
        expect((await api.propose({ kind, selection }, b)).ok).toBe(false)
      }
      const other = { ...h.origin, session: member }
      requireValue(await api.bindOrigin(other, b))
      expect(await api.propose({ kind: 'migrate', selection }, b)).toMatchObject({ error: { code: 'session-stale' } })
      await api.disconnect()
      expect(await api.propose({ kind: 'migrate', selection }, b)).toMatchObject({ error: { code: 'session-stale' } })
      expect(h.store.commits).toHaveLength(0)
      await h.owner.dispose()
    })

    it('checks the operation budget and lifecycle at each Owner entry', async () => {
      const h = await startHarness()
      const api = h.owner.facade
      const id = asId('missing')
      const empty = asId('')
      const token = asOpaque('unknown')
      const origin = originRef(h.origin)
      const barrier = { change: id, epoch: h.owner.generation, scope: ZERO_HASH, base: ZERO_U64, roster: ZERO_HASH, binding: ZERO_HASH }
      const blocked = { ...barrier, sealed: [] }
      const retirement = { version: asU64('1'), sealed: [], retirement: ZERO_HASH }
      const attempts = (b: Budget) => [
        api.bindOrigin(h.origin, b), api.unbindOrigin(origin, b), api.bindCandidate('/new', b),
        api.bindEdit({ kind: 'alias', member: id, alias: 'valid' }, b),
        api.bindSelection({ kind: 'migrate', op: id, sourceDigest: ZERO_HASH }, b),
        api.bindInteraction(id, b), api.list(h.origin, b), api.receipt(h.origin, id, b),
        api.register(registrationOf(h.profile, []), b), api.retire(retirement, b),
        api.barrier({ ...barrier, keys: [h.key] }, b), api.blocked(blocked, b),
        api.resume({ ...barrier, decision: 'committed', revision: ZERO_U64 }, b),
        api.approve(id, token, b), api.cancel(id, b), api.submit(id, token, id, b),
        api.propose({ kind: 'remove', origin, member: id }, b),
      ]
      const b = h.budget()
      for (const result of await Promise.all(attempts(fakeBudget(-10)))) expect(result.ok).toBe(false)
      for (const result of await Promise.all([
        api.bindInteraction(empty, b), api.bindInteraction(id, b), api.cancel(empty, b),
        api.submit(empty, token, id, b), api.approve(empty, token, b), api.receipt(h.origin, empty, b),
        api.barrier({ ...barrier, keys: [] }, b), api.blocked(blocked, b),
        api.resume({ ...barrier, decision: 'aborted', revision: ZERO_U64 }, b),
        api.register(registrationOf({ ...h.profile, run: id }, []), b),
        api.register(registrationOf({ ...h.profile, bindingEpoch: asU64('9') }, []), b),
      ])) expect(result.ok).toBe(false)
      expect(h.store.commits).toHaveLength(0)
      await h.owner.dispose()
      for (const result of await Promise.all(attempts(b))) expect(result.ok).toBe(false)
      await h.owner.dispose()
    })

    it('requires a bound origin and a registered host run before proposing', async () => {
      const harness = await startHarness({ prepare: false })
      const candidate = harness.candidates.bind('/root-a')
      harness.physical.add('/root-a')
      const change: Change = { kind: 'add', candidate, access: 'read-write', origin: originRef(harness.origin) }
      const unbound = await harness.owner.facade.propose(change, harness.budget())
      expect(unbound.ok ? '' : unbound.error.code).toBe('session-stale')
      const bound = await harness.owner.facade.bindOrigin(harness.origin, harness.budget())
      expect(bound.ok).toBe(true)
      const unregistered = await harness.owner.facade.propose(change, harness.budget())
      expect(unregistered.ok ? '' : unregistered.error.code).toBe('registration-required')
      expect((await registerHost(harness, [])).ok).toBe(true)
      const proposed = await harness.owner.facade.propose(change, harness.budget())
      expect(proposed.ok).toBe(true)
    })

    it('rejects cross-channel and unknown references with cross-channel-reference and invalid-ref', async () => {
      const harness = await startHarness({ prepare: false })
      harness.physical.add('/root-a')
      const peerProfile: Profile = { ...harness.profile, run: asId(randomUUID()) }
      const wire = await harness.transport.attach(peerProfile, fakeHash('health'), harness.budget())
      if (!wire.ok) throw new Error('attach failed')
      const peerOrigin = originOf(peerProfile, harness.key)
      const bindWire = await wireSend(wire.value, 'bind-origin', { origin: peerOrigin }, {
        envelope: {
          profile: harness.profile.id,
          store: STORE,
          bindingEpoch: harness.profile.bindingEpoch,
          gen: harness.owner.generation,
          hostRun: peerProfile.run,
        },
      })
      expect(bindWire.parsed.ok && bindWire.parsed.value.ok).toBe(true)
      const wireRegister = await wireSend(wire.value, 'register', { registration: registrationOf(peerProfile, []) }, {
        envelope: {
          channel: 'wire-chan',
          seq: '2',
          profile: harness.profile.id,
          store: STORE,
          bindingEpoch: harness.profile.bindingEpoch,
          gen: harness.owner.generation,
          hostRun: peerProfile.run,
        },
      })
      expect(wireRegister.parsed.ok && wireRegister.parsed.value.ok).toBe(true)
      const selfRef = harness.candidates.bind('/root-a')
      const selfBound = await harness.owner.facade.bindCandidate('/root-a', harness.budget())
      expect(selfBound.ok).toBe(true)
      const cross = await wireSend(wire.value, 'plan', {
        origin: originRef(peerOrigin),
        change: { kind: 'add', candidate: selfRef, access: 'read-write', origin: originRef(peerOrigin) },
      }, {
        envelope: {
          channel: 'wire-chan',
          seq: '3',
          profile: harness.profile.id,
          store: STORE,
          bindingEpoch: harness.profile.bindingEpoch,
          gen: harness.owner.generation,
          hostRun: peerProfile.run,
        },
      })
      expect(cross.parsed.ok).toBe(true)
      if (cross.parsed.ok && !cross.parsed.value.ok) expect(cross.parsed.value.error.code).toBe('cross-channel-reference')
      const unknown = await wireSend(wire.value, 'plan', {
        origin: originRef(peerOrigin),
        change: { kind: 'add', candidate: asOpaque('never-bound'), access: 'read-write', origin: originRef(peerOrigin) },
      }, {
        envelope: {
          channel: 'wire-chan',
          seq: '4',
          profile: harness.profile.id,
          store: STORE,
          bindingEpoch: harness.profile.bindingEpoch,
          gen: harness.owner.generation,
          hostRun: peerProfile.run,
        },
      })
      if (unknown.parsed.ok && !unknown.parsed.value.ok) expect(unknown.parsed.value.error.code).toBe('invalid-ref')
    })

    it('binds approval to a connection-issued interaction and rejects unbound, wrong-plan and expired approvals', async () => {
      const harness = await startHarness({ planTtlMs: 1_000 })
      harness.physical.add('/root-a')
      const candidate = harness.candidates.bind('/root-a')
      const change: Change = { kind: 'add', candidate, access: 'read-write', origin: originRef(harness.origin) }
      const plan = await harness.owner.facade.propose(change, harness.budget())
      if (!plan.ok) throw new Error(plan.error.message)
      const otherPlan = await harness.owner.facade.propose({ ...change }, harness.budget())
      if (!otherPlan.ok) throw new Error(otherPlan.error.message)

      const unbound = await harness.owner.facade.approve(plan.value.id, asOpaque('forged-interaction'), harness.budget())
      expect(unbound.ok ? '' : unbound.error.code).toBe('confirmation-required')

      const otherInteraction = await harness.owner.facade.bindInteraction(otherPlan.value.id, harness.budget())
      if (!otherInteraction.ok) throw new Error(otherInteraction.error.message)
      const wrongPlan = await harness.owner.facade.approve(plan.value.id, otherInteraction.value, harness.budget())
      expect(wrongPlan.ok ? '' : wrongPlan.error.code).toBe('capability-mismatch')

      const interaction = await harness.owner.facade.bindInteraction(plan.value.id, harness.budget())
      if (!interaction.ok) throw new Error(interaction.error.message)
      harness.clock.ms += 2_000
      const expired = await harness.owner.facade.approve(plan.value.id, interaction.value, harness.budget())
      expect(expired.ok ? '' : expired.error.code).toBe('confirmation-required')
    })

    it('refuses a consumed confirmation token with capability-used while receipt lookup returns the original receipt', async () => {
      const harness = await startHarness()
      harness.physical.add('/root-a')
      const candidate = harness.candidates.bind('/root-a')
      const change: Change = { kind: 'add', candidate, access: 'read-write', origin: originRef(harness.origin) }
      const plan = await harness.owner.facade.propose(change, harness.budget())
      if (!plan.ok) throw new Error(plan.error.message)
      const interaction = await harness.owner.facade.bindInteraction(plan.value.id, harness.budget())
      if (!interaction.ok) throw new Error(interaction.error.message)
      const token = await harness.owner.facade.approve(plan.value.id, interaction.value, harness.budget())
      if (!token.ok) throw new Error(token.error.message)
      const request = asId(randomUUID())
      const first = await harness.owner.facade.submit(plan.value.id, token.value, request, harness.budget())
      expect(first.ok).toBe(true)
      if (!first.ok) throw new Error(first.error.message)
      expect(harness.store.commits).toHaveLength(1)
      const retry = await harness.owner.facade.submit(plan.value.id, token.value, request, harness.budget())
      expect(retry.ok ? '' : retry.error.code).toBe('capability-used')
      expect(harness.store.commits).toHaveLength(1)
      const second = await harness.owner.facade.submit(plan.value.id, token.value, asId(randomUUID()), harness.budget())
      expect(second.ok ? '' : second.error.code).toBe('capability-used')
      expect(harness.store.commits).toHaveLength(1)
      const receipt = await harness.owner.facade.receipt(harness.origin, request, harness.budget())
      expect(receipt.ok).toBe(true)
      if (receipt.ok) expect(receipt.value).toEqual(first.value)
    })

    it('rejects expired, drifted and mismatched confirmation submissions without writing', async () => {
      const harness = await startHarness({ planTtlMs: 1_000 })
      harness.physical.add('/root-a')
      harness.physical.add('/root-b')
      const first = await protoAdd(harness, '/root-a', 'read-write')
      if (!first.ok) throw new Error(first.error.message)
      const candidateB = harness.candidates.bind('/root-b')
      const planB = await harness.owner.facade.propose({ kind: 'add', candidate: candidateB, access: 'read-only', origin: originRef(harness.origin) }, harness.budget())
      if (!planB.ok) throw new Error(planB.error.message)
      const interactionB = await harness.owner.facade.bindInteraction(planB.value.id, harness.budget())
      if (!interactionB.ok) throw new Error(interactionB.error.message)
      const tokenB = await harness.owner.facade.approve(planB.value.id, interactionB.value, harness.budget())
      if (!tokenB.ok) throw new Error(tokenB.error.message)
      // Another commit advances the revision after the approval: the plan drifts.
      harness.physical.add('/root-c')
      const candidateC = harness.candidates.bind('/root-c')
      const appliedC = await applyAdd(harness, candidateC, 'read-only')
      expect(appliedC.ok).toBe(true)
      const commitsBefore = harness.store.commits.length
      const drifted = await harness.owner.facade.submit(planB.value.id, tokenB.value, asId(randomUUID()), harness.budget())
      expect(drifted.ok ? '' : drifted.error.code).toBe('plan-mismatch')
      expect(harness.store.commits).toHaveLength(commitsBefore)

      // Wrong token for a plan is refused before any write.
      harness.physical.add('/root-d')
      harness.physical.add('/root-e')
      const candidateD = harness.candidates.bind('/root-d')
      const planD = await harness.owner.facade.propose({ kind: 'add', candidate: candidateD, access: 'read-only', origin: originRef(harness.origin) }, harness.budget())
      if (!planD.ok) throw new Error(planD.error.message)
      const candidateE = harness.candidates.bind('/root-e')
      const planE = await harness.owner.facade.propose({ kind: 'add', candidate: candidateE, access: 'read-only', origin: originRef(harness.origin) }, harness.budget())
      if (!planE.ok) throw new Error(planE.error.message)
      const interactionE = await harness.owner.facade.bindInteraction(planE.value.id, harness.budget())
      if (!interactionE.ok) throw new Error(interactionE.error.message)
      const tokenE = await harness.owner.facade.approve(planE.value.id, interactionE.value, harness.budget())
      if (!tokenE.ok) throw new Error(tokenE.error.message)
      const wrongToken = await harness.owner.facade.submit(planD.value.id, tokenE.value, asId(randomUUID()), harness.budget())
      expect(wrongToken.ok ? '' : wrongToken.error.code).toBe('capability-mismatch')

      // Expiry is checked from the confirmation binding.
      const interactionD = await harness.owner.facade.bindInteraction(planD.value.id, harness.budget())
      if (!interactionD.ok) throw new Error(interactionD.error.message)
      const tokenD = await harness.owner.facade.approve(planD.value.id, interactionD.value, harness.budget())
      if (!tokenD.ok) throw new Error(tokenD.error.message)
      harness.clock.ms += 2_000
      const expired = await harness.owner.facade.submit(planD.value.id, tokenD.value, asId(randomUUID()), harness.budget())
      expect(expired.ok ? '' : expired.error.code).toBe('plan-expired')
      expect(harness.store.commits).toHaveLength(commitsBefore)
    })

    it('denies widening an unavailable root while allowing lowering it', async () => {
      const harness = await startHarness()
      harness.physical.add('/root-a')
      const candidate = harness.candidates.bind('/root-a')
      const applied = await applyAdd(harness, candidate, 'read-write')
      if (!applied.ok) throw new Error(applied.error.message)
      const view = await harness.owner.facade.list(harness.origin, harness.budget())
      if (!view.ok) throw new Error(view.error.message)
      const member = view.value.rows[0]!.id
      harness.physical.remove('/root-a')
      const widening = await harness.owner.facade.propose({ kind: 'access', member, access: 'inherit', origin: originRef(harness.origin) }, harness.budget())
      expect(widening.ok ? '' : widening.error.code).toBe('root-unavailable')
      const lowering = await protoAccess(harness, member, 'read-only')
      expect(lowering.ok).toBe(true)
      const same = await harness.owner.facade.propose({ kind: 'access', member, access: 'read-only', origin: originRef(harness.origin) }, harness.budget())
      expect(same.ok ? '' : same.error.code).toBe('no-change')
      const reRaise = await harness.owner.facade.propose({ kind: 'access', member, access: 'read-write', origin: originRef(harness.origin) }, harness.budget())
      expect(reRaise.ok ? '' : reRaise.error.code).toBe('root-unavailable')
    })

    it('fences old-generation wire requests, duplicate sequences and unknown fields', async () => {
      const harness = await startHarness({ prepare: false })
      const peerProfile: Profile = { ...harness.profile, run: asId(randomUUID()) }
      const wire = await harness.transport.attach(peerProfile, fakeHash('health'), harness.budget())
      if (!wire.ok) throw new Error('attach failed')
      const envelopeBase = {
        profile: harness.profile.id,
        store: STORE,
        bindingEpoch: harness.profile.bindingEpoch,
        gen: harness.owner.generation,
        hostRun: peerProfile.run,
      }
      const peerOrigin = originOf(peerProfile, harness.key)
      for (const [field, code] of [['bindingEpoch', 'binding-stale'], ['hostRun', 'session-stale']] as const) {
        const result = await wireSend(wire.value, 'bind-origin', { origin: peerOrigin }, {
          envelope: { ...envelopeBase, [field]: '99' },
        })
        expect(result.parsed).toMatchObject({ ok: true, value: { ok: false, error: { code } } })
      }
      const oldGen = await wireSend(wire.value, 'bind-origin', { origin: peerOrigin }, { envelope: { ...envelopeBase, gen: '0' } })
      expect(oldGen.parsed.ok).toBe(true)
      if (oldGen.parsed.ok && !oldGen.parsed.value.ok) expect(oldGen.parsed.value.error.code).toBe('authority-changed')
      const wrongProfile = await wireSend(wire.value, 'bind-origin', { origin: peerOrigin }, { envelope: { ...envelopeBase, profile: 'other-profile' } })
      if (wrongProfile.parsed.ok && !wrongProfile.parsed.value.ok) expect(wrongProfile.parsed.value.error.code).toBe('profile-mismatch')
      const wrongStore = await wireSend(wire.value, 'bind-origin', { origin: peerOrigin }, { envelope: { ...envelopeBase, store: 'other-store' } })
      if (wrongStore.parsed.ok && !wrongStore.parsed.value.ok) expect(wrongStore.parsed.value.error.code).toBe('store-mismatch')
      const unknownField = await wireSend(wire.value, 'bind-origin', { origin: peerOrigin, bogus: true }, { envelope: envelopeBase })
      expect(unknownField.parsed.ok && !unknownField.parsed.value.ok && unknownField.parsed.value.error.code).toBe('peer-rejected')

      const bind = await wireSend(wire.value, 'bind-origin', { origin: peerOrigin }, { envelope: { ...envelopeBase, seq: '1', requestId: asId('wire-req-1') } })
      expect(bind.parsed.ok && bind.parsed.value.ok).toBe(true)
      for (const [field, code] of [['channel', 'peer-rejected'], ['hostRun', 'session-stale']] as const) {
        const result = await wireSend(wire.value, 'bind-origin', { origin: peerOrigin }, {
          envelope: { ...envelopeBase, seq: '2', [field]: 'another' },
        })
        expect(result.parsed).toMatchObject({ ok: true, value: { ok: false, error: { code } } })
      }
      const duplicateSeq = await wireSend(wire.value, 'bind-origin', { origin: peerOrigin }, { envelope: { ...envelopeBase, seq: '1', requestId: asId('wire-req-2') } })
      if (duplicateSeq.parsed.ok && !duplicateSeq.parsed.value.ok) expect(duplicateSeq.parsed.value.error.code).toBe('replay-rejected')
      const duplicateId = await wireSend(wire.value, 'bind-origin', { origin: peerOrigin }, { envelope: { ...envelopeBase, seq: '2', requestId: asId('wire-req-1') } })
      if (duplicateId.parsed.ok && !duplicateId.parsed.value.ok) expect(duplicateId.parsed.value.error.code).toBe('replay-rejected')
      const gap = await wireSend(wire.value, 'bind-origin', { origin: peerOrigin }, { envelope: { ...envelopeBase, seq: '9', requestId: asId('wire-req-3') } })
      if (gap.parsed.ok && !gap.parsed.value.ok) expect(gap.parsed.value.error.code).toBe('replay-rejected')
    })

    it('denies stale sessions before reading or returning receipts on a live connection', async () => {
      const harness = await startHarness({ prepare: false })
      const peerProfile: Profile = { ...harness.profile, run: asId(randomUUID()) }
      const wire = await harness.transport.attach(peerProfile, fakeHash('health'), harness.budget())
      if (!wire.ok) throw new Error('attach failed')
      const envelopeBase = {
        profile: harness.profile.id,
        store: STORE,
        bindingEpoch: harness.profile.bindingEpoch,
        gen: harness.owner.generation,
        hostRun: peerProfile.run,
      }
      const peerOrigin = originOf(peerProfile, harness.key)
      const stale = { ...originRef(peerOrigin), session: asId('unbound-session') }
      for (const [index, op] of ['refresh', 'list', 'receipt', 'remote-grants'].entries()) {
        const fields = op === 'receipt' ? { origin: stale, request: asId('missing') } : { origin: stale }
        const denied = await wireSend(wire.value, op, fields, { envelope: { ...envelopeBase, seq: String(index + 1), requestId: asId(randomUUID()) } })
        expect(denied.parsed, op).toMatchObject({ ok: true, value: { ok: false, error: { code: 'session-stale' } } })
      }
    })

    it('restores selected prior-term grants, leaves unselected ones locked and refuses revoked targets', async () => {
      const harness = await startHarness({ seed: priorTermSeed(), primary: '/primary', domains: [{
        key: keyOf('/primary'), scope: fakeHash('grant'), version: ZERO_U64, use: 'grant',
        routes: [{ id: asId('ordered'), class: 'ordered' }],
      }] })
      const firstMember = asId('m1')
      harness.physical.add('/root-a')
      harness.physical.add('/root-b')
      const invocation = (kind: string, targets: Invocation['targets']): Invocation => ({
        call: asId(randomUUID()),
        origin: originRef(harness.origin),
        env: { kind: 'local', namespace: fakeHash('namespace') },
        tool: 'tool',
        kind,
        args: fakeHash('args'),
        policy: harness.origin.policy,
        limits: fakeHash('limits'),
        targets,
      })
      const management = () => harness.owner.facade.management(harness.origin, harness.budget())
      expect(await management()).toMatchObject({ ok: true, value: { rows: [{ restoreRequired: true }, { restoreRequired: true }] } })
      const writeLocked = await harness.owner.facade.admit(invocation('write', [{ member: firstMember, components: [] }]), harness.budget())
      expect(writeLocked.ok ? '' : writeLocked.error.code).toBe('restore-required')
      const readAllowed = await harness.owner.facade.admit(invocation('read', [{ member: firstMember, components: [] }]), harness.budget())
      expect(readAllowed.ok).toBe(true)
      if (readAllowed.ok) {
        expect(readAllowed.value.rights).toEqual([{ target: { member: firstMember, components: [] }, access: 'read' }])
        expect(readAllowed.value.stamps.length).toBeGreaterThan(0)
        expect(readAllowed.value.snapshot).toMatch(/^[0-9a-f]{64}$/u)
      }

      const badAccess = await harness.owner.facade.bindSelection({ kind: 'restore', members: [{ member: firstMember, access: 'read-only' }] }, harness.budget())
      if (!badAccess.ok) throw new Error(badAccess.error.message)
      const mismatch = await harness.owner.facade.propose({
        kind: 'restore',
        selection: badAccess.value,
        origin: originRef(harness.origin),
      } as Change, harness.budget())
      expect(mismatch.ok ? '' : mismatch.error.code).toBe('revive-target-changed')

      const unknown = await harness.owner.facade.bindSelection({ kind: 'restore', members: [{ member: asId('ghost'), access: 'read-write' }] }, harness.budget())
      if (!unknown.ok) throw new Error(unknown.error.message)
      const unknownPlan = await harness.owner.facade.propose({ kind: 'restore', selection: unknown.value, origin: originRef(harness.origin) } as Change, harness.budget())
      expect(unknownPlan.ok ? '' : unknownPlan.error.code).toBe('revive-target-changed')

      const selection = await harness.owner.facade.bindSelection({
        kind: 'restore',
        members: [
          { member: asId('m2'), access: 'read-write' },
          { member: firstMember, access: 'read-write' },
        ],
      }, harness.budget())
      if (!selection.ok) throw new Error(selection.error.message)
      const plan = await harness.owner.facade.propose({ kind: 'restore', selection: selection.value, origin: originRef(harness.origin) } as Change, harness.budget())
      expect(plan.ok).toBe(true)
      if (!plan.ok) throw new Error(plan.error.message)
      const interaction = await harness.owner.facade.bindInteraction(plan.value.id, harness.budget())
      if (!interaction.ok) throw new Error(interaction.error.message)
      const token = await harness.owner.facade.approve(plan.value.id, interaction.value, harness.budget())
      if (!token.ok) throw new Error(token.error.message)
      const submitted = await harness.owner.facade.submit(plan.value.id, token.value, asId(randomUUID()), harness.budget())
      expect(submitted.ok).toBe(true)
      if (submitted.ok) {
        const parsedDoc = parseExecutionDocument(harness.store.commits[harness.store.commits.length - 1]!.planCanonical)
        expect(parsedDoc.ok).toBe(true)
        if (parsedDoc.ok) expect(parsedDoc.value.selection?.members.map(item => item.member)).toEqual(['m1', 'm2'])
      }
      expect(await management()).toMatchObject({ ok: true, value: { rows: [{ restoreRequired: false }, { restoreRequired: false }] } })
      const writeAllowed = await harness.owner.facade.admit(invocation('write', [{ member: firstMember, components: [] }, { member: asId('m2'), components: [] }]), harness.budget())
      expect(writeAllowed.ok).toBe(true)
      if (writeAllowed.ok) expect(writeAllowed.value.rights.map(right => right.access)).toEqual(['write', 'write'])

      const again = await harness.owner.facade.bindSelection({ kind: 'restore', members: [{ member: firstMember, access: 'read-write' }] }, harness.budget())
      if (!again.ok) throw new Error(again.error.message)
      const already = await harness.owner.facade.propose({ kind: 'restore', selection: again.value, origin: originRef(harness.origin) } as Change, harness.budget())
      expect(already.ok ? '' : already.error.code).toBe('revive-target-changed')
    })

    it('requires matching barrier and blocked seals before a tightening commit and blocks admissions until resume', async () => {
      const harness = await startHarness({ prepare: false })
      harness.physical.add('/root-a')
      const scope = fakeHash('domain-scope')
      const domain: AdmissionDomain = {
        key: harness.key,
        scope,
        version: ZERO_U64,
        use: 'grant',
        routes: [{ id: asId('route-local'), class: 'local' }, { id: asId('route-ordered'), class: 'ordered' }],
      }
      expect((await harness.owner.facade.bindOrigin(harness.origin, harness.budget())).ok).toBe(true)
      const registered = await registerHost(harness, [domain])
      if (!registered.ok) throw new Error(registered.error.message)
      const binding = fakeHash('binding:' + harness.profile.run)
      const candidate = harness.candidates.bind('/root-a')
      const added = await applyAdd(harness, candidate, 'read-write')
      if (!added.ok) throw new Error(added.error.message)
      const view = await harness.owner.facade.list(harness.origin, harness.budget())
      if (!view.ok) throw new Error(view.error.message)
      const member = view.value.rows[0]!.id
      const plan = await harness.owner.facade.propose({ kind: 'remove', member, origin: originRef(harness.origin) }, harness.budget())
      if (!plan.ok) throw new Error(plan.error.message)
      const interaction = await harness.owner.facade.bindInteraction(plan.value.id, harness.budget())
      if (!interaction.ok) throw new Error(interaction.error.message)
      const token = await harness.owner.facade.approve(plan.value.id, interaction.value, harness.budget())
      if (!token.ok) throw new Error(token.error.message)
      const request = asId(randomUUID())
      const unsealed = await harness.owner.facade.submit(plan.value.id, token.value, request, harness.budget())
      expect(unsealed.ok ? '' : unsealed.error.code).toBe('closing-required')
      expect(harness.store.commitCalls).toBe(1)

      const normalizedDomains = [{ ...domain, version: asU64('1') }]
      for (const drift of [{ mode: 'enhanced' as const }, { capabilities: fakeHash('drift') }]) {
        const renew = registrationOf(harness.profile, normalizedDomains, asU64('1'))
        expect(await harness.owner.facade.register({ ...renew, runtime: { ...renew.runtime, ...drift } }, harness.budget()))
          .toMatchObject({ error: { code: 'registration-changed' } })
      }
      const roster = computeRoster([{
        run: harness.profile.run,
        bindingDigest: binding,
        domains: normalizedDomains,
        phase: 'admitted',
      }], [harness.key])
      const barrier: Barrier = {
        change: plan.value.id,
        epoch: harness.owner.generation,
        scope: plan.value.digest,
        base: plan.value.version.rev,
        roster,
        binding,
      }
      const staleRoster: BarrierRequest = { ...barrier, roster: fakeHash('wrong-roster'), keys: [harness.key] }
      const stale = await harness.owner.facade.barrier(staleRoster, harness.budget())
      expect(stale.ok ? '' : stale.error.code).toBe('roster-mismatch')
      const accepted = await harness.owner.facade.barrier({ ...barrier, keys: [harness.key] }, harness.budget())
      expect(accepted.ok).toBe(true)
      expect(await registerHost(harness, normalizedDomains, asU64('1'))).toMatchObject({ error: { code: 'closing-required' } })
      expect(await harness.owner.facade.retire({
        version: asU64('1'), keys: [harness.key], sealed: [], retirement: fakeHash('retire'),
      }, harness.budget())).toMatchObject({ error: { code: 'closing-required' } })
      const admitBlocked = await harness.owner.facade.admit({
        call: asId(randomUUID()),
        origin: originRef(harness.origin),
        env: { kind: 'local', namespace: fakeHash('namespace') },
        tool: 'tool',
        kind: 'read',
        args: fakeHash('args'),
        policy: harness.origin.policy,
        limits: fakeHash('limits'),
        targets: [{ member, components: [] }],
      }, harness.budget())
      expect(admitBlocked.ok ? '' : admitBlocked.error.code).toBe('closing-required')
      const badSeal = await harness.owner.facade.blocked({
        ...barrier,
        sealed: [{ scope, version: asU64('1'), routes: [asId('wrong-route')], binding, entryClosed: fakeHash('e'), copiesInvalidated: fakeHash('c'), queueDisposition: fakeHash('q') }],
      }, harness.budget())
      expect(badSeal.ok ? '' : badSeal.error.code).toBe('seal-invalid')
      const seal = harness.closures.close(harness.profile.run, normalizedDomains[0]!, { kind: 'blocked', barrier })
      const report = () => harness.owner.facade.blocked({ ...barrier, sealed: [seal] }, harness.budget())
      for (const field of Object.keys(barrier)) {
        harness.closures.read = row => ({ ...row, proof: { kind: 'blocked', barrier: { ...barrier, [field]: 'stale' } } })
        expect(await report()).toMatchObject({ error: { code: 'seal-invalid' } })
      }
      harness.closures.read = row => row
      const blocked = await report()
      expect(blocked.ok).toBe(true)
      // Mutating the sender's frame cannot mutate the Owner's recorded proof.
      seal.entryClosed = ZERO_HASH
      const other = { ...domain, key: { ...domain.key, primarySpelling: '/unrelated' }, scope: fakeHash('other') }
      const expanded = [{ ...normalizedDomains[0]!, routes: [...domain.routes].reverse() }, other]
      const changed = { ...registrationOf(harness.profile, expanded, asU64('1')), binding: fakeHash('changed') }
      expect(await harness.owner.facade.register(changed, harness.budget())).toMatchObject({ error: { code: 'closing-required' } })
      expect(await registerHost(harness, expanded, asU64('1'))).toEqual(ok(asU64('2')))
      expect(requireValue(await harness.owner.facade.management(harness.origin, harness.budget())).version.registration).toBe('1')
      const otherSeal = harness.closures.close(harness.profile.run, { ...other, version: asU64('2') }, {
        kind: 'retire', version: asU64('2'), retirement: fakeHash('other-retired'), nativeClean: true, protection: 'ended',
      })
      expect(await harness.owner.facade.retire({
        version: asU64('2'), keys: [other.key], retirement: fakeHash('other-retired'), sealed: [otherSeal],
      }, harness.budget())).toEqual(ok(asU64('3')))
      expect(requireValue(await harness.owner.facade.list(harness.origin, harness.budget())).version.registration).toBe('1')
      const committed = await harness.owner.facade.submit(plan.value.id, token.value, request, harness.budget())
      expect(committed.ok).toBe(true)
      if (!committed.ok) throw new Error(committed.error.message)
      const stillBlocked = await harness.owner.facade.admit({
        call: asId(randomUUID()),
        origin: originRef(harness.origin),
        env: { kind: 'local', namespace: fakeHash('namespace') },
        tool: 'tool',
        kind: 'read',
        args: fakeHash('args'),
        policy: harness.origin.policy,
        limits: fakeHash('limits'),
        targets: [],
      }, harness.budget())
      expect(stillBlocked.ok ? '' : stillBlocked.error.code).toBe('closing-required')
      const resumed = await harness.owner.facade.resume({ ...barrier, revision: committed.value.rev, decision: 'committed' }, harness.budget())
      expect(resumed).toEqual(ok(committed.value.rev))
      expect(await registerHost(harness, normalizedDomains, asU64('3'))).toMatchObject({ error: { code: 'closing-required' } })
      const recheck = { decision: 'committed' as const, revision: committed.value.rev, currentRev: committed.value.rev,
        version: asU64('3'), capabilities: fakeHash('capabilities'), capabilityEpoch: asU64('1') }
      const original = harness.closures.records[0]!.seal
      for (const field of Object.keys(recheck)) {
        harness.closures.recheck(original, { ...recheck, [field]: 'stale' })
        expect(await registerHost(harness, normalizedDomains, asU64('3'))).toMatchObject({ error: { code: 'closing-required' } })
        expect(harness.store.hostRuns.get(harness.profile.run)).toMatchObject({ version: '3', domains: [{ version: '1' }] })
      }
      harness.closures.recheck(original, recheck)
      expect(await registerHost(harness, normalizedDomains, asU64('3'))).toEqual(ok(asU64('4')))
      const afterResume = await harness.owner.facade.admit({
        call: asId(randomUUID()),
        origin: originRef(harness.origin),
        env: { kind: 'local', namespace: fakeHash('namespace') },
        tool: 'tool',
        kind: 'read',
        args: fakeHash('args'),
        policy: harness.origin.policy,
        limits: fakeHash('limits'),
        targets: [],
      }, harness.budget())
      expect(afterResume.ok).toBe(true)
      expect(requireValue(afterResume).stamps[0]?.registration).toBe('4')
    })

    it.each(['before', 'after'])('keeps a local domain closed when its connection is lost %s aborted resume', async moment => {
      const h = await startHarness({ prepare: false })
      try {
        const api = h.owner.facade
        const domain: AdmissionDomain = { key: h.key, scope: fakeHash('local'), version: ZERO_U64,
          use: 'grant', routes: [{ id: asId('local'), class: 'local' }] }
        requireValue(await api.bindOrigin(h.origin, h.budget()))
        const version = requireValue(await registerHost(h, [domain]))
        const registered = { ...domain, version }
        const current = requireValue(await api.list(h.origin, h.budget()))
        const barrier = { change: asId(randomUUID()), epoch: h.owner.generation, scope: fakeHash('scope'),
          base: current.version.rev, roster: computeRoster([...h.store.hostRuns.values()], [h.key]),
          binding: registrationOf(h.profile, [domain]).binding }
        requireValue(await api.barrier({ ...barrier, keys: [h.key] }, h.budget()))
        const seal = h.closures.close(h.profile.run, registered, { kind: 'blocked', barrier })
        const report = () => api.blocked({ ...barrier, sealed: [seal] }, h.budget())
        const resume = () => api.resume({ ...barrier, revision: barrier.base, decision: 'aborted' }, h.budget())
        requireValue(await report())
        if (moment === 'after') requireValue(await resume())
        await api.disconnect()
        await expect.poll(() => h.store.hostRuns.get(h.profile.run)?.phase).toBe('uncertain')
        const lost = structuredClone(h.store.hostRuns.get(h.profile.run)!)
        expect(await registerHost(h, [registered], lost.version)).toMatchObject({ error: { code: 'closing-required' } })
        expect(await resume()).toMatchObject({ error: { code: 'registration-changed' } })
        expect(await report()).toMatchObject({ error: { code: 'registration-changed' } })
        expect(h.store.hostRuns.get(h.profile.run)).toEqual(lost)
        const fresh = { ...registrationOf(h.profile, [registered], lost.version), binding: fakeHash('replacement') }
        const extend = () => api.register(fresh, h.budget())
        expect(await extend()).toMatchObject({ error: { code: 'closing-required' } })
        h.closures.recover(fresh.binding, lost, fresh.runtime, barrier.base, [
          { scope: registered.scope, barrier, decision: 'aborted', revision: barrier.base },
        ])
        if (moment === 'before') {
          // No resume decision was verified. Inventory alone cannot release a live barrier.
          expect(await extend()).toMatchObject({ error: { code: 'closing-required' } })
          expect(h.store.hostRuns.get(h.profile.run)).toEqual(lost)
          return
        }
        for (const inspect of [
          () => undefined, () => { throw new Error('unavailable') },
          (row: RecoveryInventory) => ({ ...row, peer: { ...row.peer, channel: asId('former') } }),
          (row: RecoveryInventory) => ({ ...row, previous: { ...row.previous, domains: [] } }),
          (row: RecoveryInventory) => ({ ...row, currentRev: asU64('888') }),
          (row: RecoveryInventory) => ({ ...row, runtime: { ...row.runtime, capabilities: fakeHash('stale') } }),
          (row: RecoveryInventory) => ({ ...row, settled: [] }),
          (row: RecoveryInventory) => ({ ...row, settled: row.settled.map(item => ({ ...item, decision: 'committed' as const })) }),
          ...['previousEntriesClosed', 'copiesInvalidated', 'pendingWithdrawn', 'issuanceStopped',
            'outcomesChecked', 'noOutstandingChanges'].map(key => (row: RecoveryInventory) => ({ ...row, [key]: false })),
        ]) {
          h.closures.inspect = inspect
          expect(await extend()).toMatchObject({ error: { code: 'closing-required' } })
          expect(h.store.hostRuns.get(h.profile.run)).toEqual(lost)
        }
        h.closures.inspect = row => row
        expect(await extend()).toEqual(ok(asU64('3')))
        expect(h.store.hostRuns.get(h.profile.run)).toMatchObject({ phase: 'held', version: '3',
          bindingDigest: fresh.binding, domains: [{ version: '3' }] })
        expect(await resume()).toMatchObject({ error: { code: 'barrier-not-found' } })
        expect(await report()).toMatchObject({ error: { code: 'barrier-mismatch' } })
      } finally { await h.owner.dispose() }
    })
  })
})

function asStore(value: string): Key['store'] {
  return value as Key['store']
}

function priorTermSeed(): FakeStoreSeed {
  const key = keyOf('/primary')
  const roots: NonNullable<FakeStoreSeed['roots']> = []
  const members: NonNullable<FakeStoreSeed['members']> = []
  const grants: NonNullable<FakeStoreSeed['grants']> = []
  const paths = ['/root-a', '/root-b']
  for (let index = 0; index < paths.length; index += 1) {
    const path = paths[index]!
    const memberId = asId('m' + String(index + 1))
    const rootRef = asId('root-' + String(index + 1))
    const anchor: PhysicalAnchor = {
      platform: 'darwin',
      proofKind: 'fake.darwin.v1',
      format: 'fake-format',
      method: 'fake-method',
      version: '1',
      canonical: path,
      volume: fakeHash('volume:' + path),
      object: fakeHash('object:' + path),
      reuse: fakeHash('reuse:' + path),
    }
    const verified = { kind: 'verified' as const, canonical: path, volume: anchor.volume, object: anchor.object, reuse: anchor.reuse }
    roots.push({ root: { ref: rootRef, anchor: verified }, proofKind: 'fake.darwin.v1', physical: anchor })
    members.push({
      key,
      memberId,
      rootRef,
      spelling: path,
      addedAt: '2026-12-15T00:00:00.000Z',
      position: index,
      skillsEnabled: true,
    })
    grants.push({
      key,
      memberId,
      rootRef,
      access: 'read-write',
      canonical: path,
      anchor: verified,
      grantEpoch: asU64('1'),
      availabilityEpoch: asU64('0'),
      incarnation: asId('inc-' + String(index + 1)),
    })
  }
  return {
    // The hand-seeded prior-generation state has no commit chain of its own;
    // a real Store at rev > 0 without a high-water record is quarantined on
    // takeover, so this shared-logic seed starts at rev 0.
    meta: { gen: asU64('1'), rev: asU64('0'), bindingEpoch: asU64('1') },
    roots,
    members,
    grants,
  }
}

async function protoAdd(harness: Harness, path: string, access: Access): Promise<Result<Receipt>> {
  harness.physical.add(path)
  const candidate = harness.candidates.bind(path)
  return applyAdd(harness, candidate, access)
}

async function applyAdd(harness: Harness, candidate: Opaque, access: Access): Promise<Result<Receipt>> {
  const plan = await harness.owner.facade.propose({ kind: 'add', candidate, access, origin: originRef(harness.origin) }, harness.budget())
  if (!plan.ok) return plan
  const interaction = await harness.owner.facade.bindInteraction(plan.value.id, harness.budget())
  if (!interaction.ok) return interaction
  const token = await harness.owner.facade.approve(plan.value.id, interaction.value, harness.budget())
  if (!token.ok) return token
  return harness.owner.facade.submit(plan.value.id, token.value, asId(randomUUID()), harness.budget())
}

async function protoAccess(harness: Harness, member: Id, access: Access): Promise<Result<Receipt>> {
  const plan = await harness.owner.facade.propose({ kind: 'access', member, access, origin: originRef(harness.origin) }, harness.budget())
  if (!plan.ok) return plan
  const interaction = await harness.owner.facade.bindInteraction(plan.value.id, harness.budget())
  if (!interaction.ok) return interaction
  const token = await harness.owner.facade.approve(plan.value.id, interaction.value, harness.budget())
  if (!token.ok) return token
  return harness.owner.facade.submit(plan.value.id, token.value, asId(randomUUID()), harness.budget())
}

describe('Follower over the Owner request dispatcher', () => {
  it('keeps the original risk record but requires fresh registration on a replacement channel', async () => {
    const { h, follower, api, b, profile, origin } = await pair()
    const domain: AdmissionDomain = { key: h.key, scope: fakeHash('scope'), version: ZERO_U64,
      use: 'grant', routes: [{ id: asId('ordered'), class: 'ordered' }] }
    try {
      expect((await follower.connect(b)).ok).toBe(true)
      expect(await api.register(registrationOf(profile, [domain]), b)).toEqual(ok(asU64('1')))
      const server = h.transport.accepted[0]!
      await api.disconnect()
      expect((await follower.connect(b)).ok).toBe(true)
      expect((await api.bindOrigin(origin, b)).ok).toBe(true)
      h.physical.add('/folder')
      const candidate = await api.bindCandidate('/folder', b)
      if (!candidate.ok) throw new Error(candidate.error.code)
      const change: Change = { kind: 'add', origin: originRef(origin), access: 'read-only', candidate: candidate.value }
      expect(await api.propose(change, b)).toMatchObject({ error: { code: 'registration-required' } })
      const fresh = registrationOf(profile, [{ ...domain, version: asU64('1') }], asU64('1'))
      expect(await api.register(fresh, b)).toMatchObject({ error: { code: 'registration-changed' } })
      server.close('lost')
      await expect.poll(() => h.store.hostRuns.get(profile.run)?.phase).toBe('uncertain')
      expect(h.store.hostRuns.get(profile.run)?.domains).toEqual(fresh.domains)
      expect(await api.register(fresh, b)).toMatchObject({ error: { code: 'stale-registration' } })
      expect(await api.register({ ...fresh, version: asU64('2') }, b)).toEqual(ok(asU64('3')))
      expect(h.store.hostRuns.get(profile.run)?.domains[0]?.version).toBe('3')
      expect((await api.propose(change, b)).ok).toBe(true)
      expect(h.store.commits).toHaveLength(0)
    } finally { await follower.dispose(); await h.owner.dispose() }
  })

  it.each(['before', 'after'])('does not publish a registration lost %s its Store mutation', async moment => {
    const { h, follower, api, b, profile } = await pair()
    const mutate = h.store.mutate.bind(h.store)
    try {
      expect((await follower.connect(b)).ok).toBe(true)
      const server = h.transport.accepted[0]!
      h.store.mutate = async (lease, gen, body, budget) => {
        h.store.mutate = mutate
        const lose = async () => { server.close('lost'); await server.closed }
        if (moment === 'before') await lose()
        const result = await mutate(lease, gen, body, budget)
        if (moment === 'after') await lose()
        return result
      }
      expect((await api.register(registrationOf(profile, []), b)).ok).toBe(false)
      const record = h.store.hostRuns.get(profile.run)
      if (moment === 'before') expect(record).toBeUndefined()
      else expect(record).toMatchObject({ phase: 'uncertain', version: '2', retirementProof: null })
      expect(h.store.commits).toHaveLength(0)
    } finally { await follower.dispose(); await h.owner.dispose() }
  })

  it('withdraws business readiness if a lost registration cannot be recorded', async () => {
    const { h, follower, api, b, profile } = await pair()
    try {
      expect((await follower.connect(b)).ok).toBe(true)
      expect(await api.register(registrationOf(profile, []), b)).toEqual(ok(asU64('1')))
      h.store.mutate = async () => fail('store-unavailable', 'unavailable roster')
      h.transport.accepted[0]!.close('lost')
      await expect.poll(() => h.owner.businessReady).toBe(false)
      expect(h.owner.connected).toBe(true)
      expect(await registerHost(h, [])).toMatchObject({ error: { code: 'authority-unavailable' } })
      expect(h.store.hostRuns.get(profile.run)).toMatchObject({ phase: 'held', retirementProof: null })
      expect(h.store.commits).toHaveLength(0)
    } finally { await follower.dispose(); await h.owner.dispose() }
  })

  async function pair(ssh?: SshTrust, remoteEpochChanged?: (event: 'changed' | 'lost') => void) {
    const h = await startHarness({ prepare: false, ...(remoteEpochChanged ? { remoteEpochChanged } : {}), ...(ssh ? { ssh } : {}) })
    const profile = { ...h.profile, run: asId(randomUUID()) }
    const origin = originOf(profile, h.key)
    const follower = createAuthorityFollower({ profile, transport: h.transport, health: fakeHash('health'),
      ...(ssh && { sshRegistrationCurrent: (r: ReturnType<typeof registrationOf>) => ssh.active &&
        r.binding === fakeHash('binding:' + profile.run) && r.runtime.run === profile.run }),
    })
    const b = h.budget()
    const api = follower.facade
    return { h, profile, origin, follower, b, api }
  }

  it('retains channel and store closure failures and still releases the lease', async () => {
    const { h, follower, b } = await pair()
    expect((await follower.connect(b)).ok).toBe(true)
    const failClose = async () => { throw new Error('fixture close failed') }
    h.transport.channels[0]!.dispose = failClose
    h.transport.accepted[0]!.dispose = failClose
    h.store.dispose = failClose
    const remote = follower.dispose()
    expect(follower.dispose()).toBe(remote)
    await expect(remote).rejects.toThrow('Authority cleanup incomplete')
    const local = h.owner.dispose()
    expect(h.owner.dispose()).toBe(local)
    await expect(local).rejects.toMatchObject({ errors: [expect.any(Error), expect.any(Error)] })
    expect(h.leaseProvider.lease?.disposed).toBe(true)
    expect(h.owner.connected).toBe(false)
  })

  it('commits remote grants through the Owner and rejects stale replacements and foreign keys', async () => {
    const events: string[] = []
    const { h, follower, api, b, origin, profile } = await pair(undefined, event => {
      events.push(event)
      throw new Error('observer failure')
    })
    function value<T>(result: Result<T>): T {
      if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
      return result.value
    }
    try {
      value(await follower.connect(b))
      value(await api.register(registrationOf(profile, []), b))
      value(await api.register(registrationOf(profile, [{
        key: h.key,
        scope: fakeHash('remote-admission-scope'),
        version: ZERO_U64,
        use: 'grant',
        routes: [{ id: asId('route-local'), class: 'local' }],
      }], asU64('1')), b))
      value(await api.bindOrigin(origin, b))
      const ref = originRef(origin)
      const bindingTarget = 'binding-v1:' + JSON.stringify({
        deployment: 'dep-1',
        bindingId: 'binding-1',
        bindingDigest: fakeHash('binding-digest'),
        path: '/srv',
        verifiedTarget: { kind: 'path', value: '/srv' },
        optIns: {},
        reason: null,
        connection: fakeHash('connection'),
      })
      const base = { key: h.key, environmentId: asId('env'), rootId: asId('root'),
        incarnation: asId(randomUUID()), target: bindingTarget, actions: ['read'] as const, state: 'registered' as const }
      const record = { ...base, digest: remoteGrantDigest(base) }
      expect((await api.bindSelection({
        kind: 'remote-bind', origin: ref, record: { ...record, digest: fakeHash('wrong-digest') }, expected: null,
      }, b)).ok).toBe(false)
      expect((await api.bindSelection({
        kind: 'remote-bind', origin: ref, record: { ...record, target: '/legacy-target' }, expected: null,
      }, b)).ok).toBe(false)
      expect((await api.bindSelection({
        kind: 'remote-bind', origin: ref, record: { ...record, target: bindingTarget.replace('/srv', '/elsewhere') }, expected: null,
      }, b)).ok).toBe(false)
      const invalidTarget = 'binding-v1:' + JSON.stringify({
        deployment: 'dep-1', bindingId: 'binding-1', bindingDigest: fakeHash('binding-digest'), path: '/srv',
        verifiedTarget: { kind: 'path', value: '/srv' }, optIns: {}, reason: null, connection: fakeHash('connection'),
        extra: true,
      })
      expect((await api.bindSelection({
        kind: 'remote-bind', origin: ref,
        record: { ...record, target: invalidTarget, digest: remoteGrantDigest({ ...base, target: invalidTarget }) },
        expected: null,
      }, b)).ok).toBe(false)
      const selection = value(await api.bindSelection({ kind: 'remote-bind', origin: ref, record, expected: null }, b))
      const submit = async () => {
        const plan = value(await api.propose({ kind: 'remote-bind', selection }, b))
        const interaction = value(await api.bindInteraction(plan.id, b))
        const token = value(await api.approve(plan.id, interaction, b))
        return api.submit(plan.id, token, asId(randomUUID()), b)
      }
      expect(events).toEqual([])
      const receipt = value(await submit())
      expect(events).toEqual(['changed'])
      expect(value(await api.receipt(origin, receipt.request, b))).toEqual(receipt)
      expect(value(await api.readRemoteGrants!(ref, b))).toEqual([record])
      const sshInvocation = (overrides: Partial<Invocation> = {}): Invocation => ({
        call: asId(randomUUID()),
        origin: originRef(origin),
        env: { kind: 'ssh', environment: asId('env'), binding: record.digest, deployment: asId('dep-1') },
        tool: 'remote_copy',
        kind: 'read',
        args: fakeHash('args'),
        policy: origin.policy,
        limits: fakeHash('limits'),
        targets: [],
        ...overrides,
      })
      const admitted = value(await api.admit(sshInvocation(), b))
      expect(admitted.rights).toEqual([])
      expect(admitted.deny).toEqual([])
      expect(await api.admit(sshInvocation({
        env: { kind: 'ssh', environment: asId('env'), binding: record.digest, deployment: asId('dep-2') },
      }), b)).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
      expect(await api.admit(sshInvocation({
        env: { kind: 'ssh', environment: asId('env'), binding: fakeHash('wrong-binding'), deployment: asId('dep-1') },
      }), b)).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
      expect(await api.admit(sshInvocation({ tool: 'remote_bash', kind: 'execute' }), b)).toMatchObject({
        ok: false, error: { code: 'admission-denied' },
      })
      expect(await submit()).toMatchObject({ ok: false, error: { code: 'plan-mismatch' } })
      expect(events).toEqual(['changed'])
      const foreignBase = { ...base, key: keyOf('/foreign') }
      const foreign = value(await api.bindSelection({
        kind: 'remote-bind', origin: ref, record: { ...foreignBase, digest: remoteGrantDigest(foreignBase) }, expected: null,
      }, b))
      expect((await api.propose({ kind: 'remote-bind', selection: foreign }, b)).ok).toBe(false)
      value(await api.unbindOrigin(ref, b))
      expect((await api.readRemoteGrants!(ref, b)).ok).toBe(false)
    } finally {
      await follower.dispose()
      await h.owner.dispose()
    }
  })

  describe('ordered SSH Files admission', () => {
    const operations = [
      ['remote_list', 'list', 'directoryListing'],
      ['remote_search', 'search', 'fileSearch'],
      ['remote_preview', 'preview', 'filePreview'],
      ['remote_download', 'read', 'fileDownload'],
    ] as const

    function take<T>(result: Result<T>): T {
      if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
      return result.value
    }

    function grant(key: Key, flags: readonly string[], changes: Partial<RemoteGrantRecord> = {}, target: Record<string, unknown> = {}): RemoteGrantRecord {
      const base = {
        key, environmentId: asId('env'), rootId: asId('root'), incarnation: asId(randomUUID()),
        actions: ['read'] as const, state: 'registered' as const,
        target: 'binding-v1:' + JSON.stringify({
          deployment: 'dep-1', bindingId: 'binding-1', bindingDigest: fakeHash('binding'),
          path: '/srv', verifiedTarget: { kind: 'path', value: '/srv' },
          optIns: Object.fromEntries(flags.map(flag => [flag, 'stable-path'])),
          connection: fakeHash('connection'), ...target,
        }),
        ...changes,
      }
      return { ...base, digest: remoteGrantDigest(base) }
    }

    function request(origin: Origin, row: RemoteGrantRecord, tool: string, kind: string): Invocation {
      return {
        call: asId(randomUUID()), origin: originRef(origin), tool, kind, targets: [],
        env: { kind: 'ssh', environment: row.environmentId, binding: row.digest, deployment: asId('dep-1') },
        args: fakeHash('files:' + tool), policy: origin.policy, limits: fakeHash('limits'),
      }
    }

    async function connected(run: (p: Awaited<ReturnType<typeof pair>>) => Promise<void>, ssh?: SshTrust) {
      const p = await pair(ssh)
      const { h, api, b, follower, origin, profile } = p
      const domain: AdmissionDomain = { key: h.key, scope: ssh ? sha256Hex(canonicalJson(h.key)) : fakeHash('scope'), version: ZERO_U64,
        use: 'grant', routes: [{ id: asId(ssh ? 'authority.execution' : 'ordered'), class: 'ordered' }] }
      try {
        take(await h.owner.facade.bindOrigin(h.origin, b))
        take(await registerHost(h, [domain]))
        take(await follower.connect(b))
        take(await api.register(registrationOf(profile, [domain]), b))
        take(await api.bindOrigin(origin, b))
        await run(p)
      } finally {
        await follower.dispose()
        await h.owner.dispose()
      }
    }

    describe('private ordered SSH verification', () => {
      function trust() {
        return { serving: true, peer: true, active: true, install: fakeHash('install') }
      }

      const allowed = [
        ...operations.map(([tool, kind]) => [tool, kind] as const),
        ['remote_copy', 'read'], ['remote_copy', 'transfer'], ['remote_bash', 'execute'],
      ] as const
      const complete = (key: Key) => grant(key, operations.map(op => op[2]), { actions: ['read', 'write', 'exec'] })

      it.each(allowed)('verifies %s/%s once on the original Owner and Follower without exposing local facts', async (tool, kind) => {
        await connected(async ({ h, origin, api, b }) => {
          take(await protoAdd(h, '/local-one', 'read-write'))
          take(await protoAdd(h, '/local-two', 'read-only'))
          h.physical.remove('/local-one')
          h.physical.remove('/local-two')
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          for (const [host, live] of [[h.owner.facade, h.origin], [api, origin]] as const) {
            const inv = { ...request(live, row, tool, kind), parent: asId(randomUUID()), approval: asId(randomUUID()) }
            expect(host.admitSsh).toBeTypeOf('function')
            expect({ ...host }).not.toHaveProperty('admitSsh')
            expect((await host.admitSsh!.call({ ...host }, inv, b)).ok).toBe(false)
            const result = take(await host.admitSsh!(inv, b))
            expect(Object.keys(result).sort()).toEqual(['admission', 'capabilities', 'mode'])
            expect(result.mode).toBe('native')
            expect(result.capabilities).toBe(fakeHash('capabilities'))
            expect(result.admission.call).toBe(inv.call)
            expect(result.admission.rights).toEqual([])
            expect(result.admission.deny).toHaveLength(2)
            expect(new Set(result.admission.deny).size).toBe(2)
            expect(result.admission.stamps.map(s => s.hostRun)).toEqual([h.profile.run, origin.hostRun].sort())
            expect(JSON.stringify(result)).not.toContain('/local-')
            expect((await host.admitSsh!(structuredClone(inv), b)).ok).toBe(false)
            expect((await host.admitExecution!(inv, b)).ok).toBe(false)
          }
          expect(h.transport.accepted[0]!.sent.filter(message => message.kind === 'ssh')).toHaveLength(1)
        }, trust())
      })

      it('rejects missing installation, missing peer and expired original dispatch without a fallback', async () => {
        const state = trust()
        await connected(async ({ h, origin, api, b }) => {
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          const next = (live: Origin) => request(live, row, 'remote_preview', 'preview')
          state.serving = false
          expect((await h.owner.facade.admitSsh!(next(h.origin), b)).ok).toBe(false)
          expect((await api.admitSsh!(next(origin), b)).ok).toBe(false)
          state.serving = true
          state.install = fakeHash('replacement')
          expect((await h.owner.facade.admitSsh!(next(h.origin), b)).ok).toBe(false)
          state.install = fakeHash('install')
          state.peer = false
          expect((await api.admitSsh!(next(origin), b)).ok).toBe(false)
          state.peer = true
          state.active = false
          const before = h.transport.accepted[0]!.sent.length
          expect((await api.admitSsh!(next(origin), b)).ok).toBe(false)
          expect(h.transport.accepted[0]!.sent).toHaveLength(before)
          expect([...h.store.hostRuns.values()].every(r => r.phase === 'held')).toBe(true)
          expect(h.transport.accepted[0]!.sent.some(message => message.kind === 'admit')).toBe(false)
        }, state)
      })

      it('does not allow an ordinary registered peer or an unobserved Owner to use the private operation', async () => {
        await connected(async ({ h, origin, api, b }) => {
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          for (const [host, live] of [[h.owner.facade, h.origin], [api, origin]] as const) {
            expect((await host.admitSsh!(request(live, row, 'remote_list', 'list'), b)).ok).toBe(false)
            expect(take(await host.admit(request(live, row, 'remote_list', 'list'), b)).rights).toEqual([])
          }
          expect(h.transport.accepted[0]!.sent.some(message => message.kind === 'ssh')).toBe(false)
        })
      })

      it('preserves grant, intent, environment and zero-target constraints on both transports', async () => {
        await connected(async ({ h, origin, api, b }) => {
          const row = grant(h.key, ['directoryListing'])
          h.store.remoteGrants.set('row', row)
          for (const [host, live] of [[h.owner.facade, h.origin], [api, origin]] as const) {
            const next = () => request(live, row, 'remote_list', 'list')
            for (const [tool, kind] of allowed.slice(1).filter(([tool]) => tool !== 'remote_copy')) {
              expect((await host.admitSsh!(request(live, row, tool, kind), b)).ok).toBe(false)
            }
            for (const change of [
              { env: { kind: 'local' as const, namespace: fakeHash('local') } },
              { targets: [{ member: asId('local'), components: [] }] }, { kind: 'read' },
              { tool: 'files.local' }, { tool: 'remote_copy', kind: 'transfer' }, { extra: true },
            ]) expect((await host.admitSsh!({ ...next(), ...change }, b)).ok).toBe(false)
            take(await host.admitSsh!(next(), b))
          }
          h.store.remoteGrants.set('row', grant(h.key, ['directoryListing'], { state: 'revoked' }))
          expect((await api.admitSsh!(request(origin, row, 'remote_list', 'list'), b)).ok).toBe(false)
          const revoked = grant(h.key, ['directoryListing'], { ...row, state: 'revoked' })
          h.store.remoteGrants.set('row', revoked)
          expect(revoked).toEqual({ ...row, state: 'revoked', digest: remoteGrantDigest(revoked) })
          expect(await api.admitSsh!(request(origin, revoked, 'remote_list', 'list'), b))
            .toMatchObject({ ok: false, error: { code: 'admission-denied' } })
        }, trust())
      })

      it('requires the exact recorded boundary for every denial and never invents a structural one', () => {
        const profile = baseProfile()
        const key = keyOf()
        const origin = originOf(profile, key)
        const runtime = runtimeOf(profile)
        const invocation = request(origin, complete(key), 'remote_list', 'list')
        const domain: AdmissionDomain = { key, scope: sha256Hex(canonicalJson(key)), use: 'grant',
          routes: [{ id: asId('authority.execution'), class: 'ordered' }], version: asU64('1') }
        const context = { profile, runtime, domain, invocation, origin, gen: asU64('1'), originVersion: asU64('1'),
          requestId: asId(randomUUID()), channel: asId(randomUUID()), binding: fakeHash('registration') }
        const rows = [
          ['invalid', 'protected-path', true],
          ['invalid', 'primary-overlap', true],
          ['invalid', 'invalid-binding', false],
          ['redirected', 'redirected', true],
          ['withheld', 'identity-unverified', true],
          ['missing', 'missing', true],
        ] as const
        for (const [state, reason, reserved] of rows) {
          const row = { state, reason, canonical: '/recorded', incarnation: asId('incarnation'), grantEpoch: asU64('1'),
            member: asId('member'), availabilityEpoch: asU64('2'), access: 'read-only' as const }
          const { composition, compositionEpoch, capabilityEpoch, mode, capabilities } = runtime
          const stamps = [{ hostRun: origin.hostRun, registration: domain.version, gen: context.gen,
            rev: asU64('3'), incarnations: [row.incarnation], composition, compositionEpoch, capabilityEpoch }]
          const deny = reserved ? [sha256Hex(canonicalJson({
            key, member: row.member, boundary: '/recorded', state, reason,
          }))] : []
          const snapshot = admissionSnapshotDigest({ invocation, origin, key, mode, capabilities, stamps,
            rows: [row], rights: [], deny, gen: context.gen, rev: asU64('3') })
          const admission = { call: invocation.call, stamps, snapshot, rights: [], deny }
          const proof = take(buildSshEvidence(context, admission, [{ ...row, ...(reserved && { boundary: '/recorded' }) }]))
          expect(proof.rows).toEqual([row])
          expect(verifySshEvidence(proof, context)).toEqual(ok({ admission, mode, capabilities }))
          const wrong = reserved ? row : { ...row, boundary: row.canonical }
          expect(buildSshEvidence(context, admission, [wrong]).ok).toBe(false)
          expect(buildSshEvidence(context, admission, [{ ...row, boundary: '/redirected' }]).ok).toBe(false)
          expect(verifySshEvidence(proof, { ...context, origin: { ...origin, cwd: '/moved' } }).ok).toBe(false)
          expect(verifySshEvidence(proof, { ...context, originVersion: asU64('2') }).ok).toBe(false)
          expect(verifySshEvidence(proof, { ...context, requestId: asId('late') }).ok).toBe(false)
        }
      })

      it('rejects a changed snapshot, deny set, or omitted ordered stamp even with a matching envelope', async () => {
        await connected(async ({ h, origin, api, b }) => {
          take(await protoAdd(h, '/local-one', 'read-write'))
          take(await protoAdd(h, '/local-two', 'read-only'))
          h.physical.remove('/local-one')
          h.physical.remove('/local-two')
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          const transport = h.transport.channels[0]!
          const send = transport.request.bind(transport)
          for (const what of ['snapshot', 'deny', 'stamp', 'rows', 'binding', 'envelope']) {
            let shape: string[] = []
            let original: unknown
            transport.request = async (msg, budget) => {
              const response = take(await send(msg, budget))
              original = response.body
              const body = structuredClone(response.body) as { channel: Id; value: SshEvidence }
              const { value } = body
              shape = [value.kind, ...Object.keys(value).sort()]
              if (what === 'snapshot') value.admission.snapshot = fakeHash('wrong')
              if (what === 'deny') value.admission.deny = [...value.admission.deny].reverse()
              if (what === 'stamp') value.admission.stamps = value.admission.stamps.filter(s => s.hostRun === origin.hostRun)
              if (what === 'rows') value.rows[0]!.availabilityEpoch = asU64('99')
              if (what === 'binding') value.binding = fakeHash('changed')
              if (what === 'envelope') body.channel = asId('another')
              return ok({ ...response, body })
            }
            expect((await api.admitSsh!(request(origin, row, 'remote_preview', 'preview'), b)).ok).toBe(false)
            expect(original).toMatchObject({ op: 'ssh', ok: true })
            expect(shape).toEqual(['ssh', 'admission', 'binding', 'kind', 'rows'])
          }
          transport.request = send
          take(await api.admitSsh!(request(origin, row, 'remote_preview', 'preview'), b))
        }, trust())
      })

      it('refuses an old endpoint that does not implement SSH verification without retrying public admission', async () => {
        await connected(async ({ h, origin, api, b }) => {
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          const op: string[] = []
          h.transport.channels[0]!.request = async msg => {
            op.push(msg.kind)
            return fail('peer-rejected', 'unrecognized operation')
          }
          const inv = request(origin, row, 'remote_copy', 'read')
          expect(await api.admitSsh!(inv, b)).toMatchObject({ error: { code: 'peer-rejected' } })
          expect((await api.admitSsh!(inv, b)).ok).toBe(false)
          expect(op).toEqual(['ssh'])
          expect(h.store.hostRuns.get(origin.hostRun)?.phase).toBe('held')
        }, trust())
      })

      it('keeps a redirected directory at its recorded boundary and rechecks the original installation after observation', async () => {
        const state = trust()
        await connected(async ({ h, origin, api, b }) => {
          take(await protoAdd(h, '/source', 'read-write'))
          h.physical.add('/source', { canonical: '/redirected' })
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          const next = () => request(origin, row, 'remote_download', 'read')
          const oldPin = h.physical.pin.bind(h.physical)
          h.physical.pin = async (...args) => {
            const result = await oldPin(...args)
            state.serving = false
            return result
          }
          const original = next()
          expect((await api.admitSsh!(original, b)).ok).toBe(false)
          expect(h.store.hostRuns.get(origin.hostRun)?.phase).toBe('held')
          h.physical.pin = oldPin
          state.serving = true
          expect((await api.admitSsh!(original, b)).ok).toBe(false)
          const { admission } = take(await api.admitSsh!(next(), b))
          const member = [...h.store.grants.values()][0]!.memberId
          expect(admission.deny).toEqual([sha256Hex(canonicalJson({
            member, key: h.key, boundary: '/source', state: 'redirected', reason: 'redirected',
          }))])
          expect(h.store.hostRuns.get(origin.hostRun)?.phase).toBe('admitted')
        }, state)
      })

      it.each(['Owner', 'Follower'] as const)('reserves either UUID case only once on the %s and preserves the exact spelling', async side => {
        await connected(async ({ h, origin, api, b }) => {
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          const [host, live] = side === 'Owner' ? [h.owner.facade, h.origin] : [api, origin]
          const call = asId('ABCDEF10-1234-4135-8432-FEDCBA987654')
          const original = { ...request(live, row, 'remote_list', 'list'), call }
          expect(take(await host.admitSsh!(original, b)).admission.call).toBe(call)
          const duplicate = { ...original, call: asId(call.toLowerCase()) }
          expect(await host.admitSsh!(duplicate, b)).toMatchObject({ error: { code: 'replay-rejected' } })
          expect(h.transport.accepted[0]!.sent.filter(m => m.kind === 'ssh')).toHaveLength(side === 'Owner' ? 0 : 1)
          if (side === 'Follower') {
            expect(await h.owner.facade.admitSsh!({ ...duplicate, origin: originRef(h.origin) }, b))
              .toMatchObject({ error: { code: 'replay-rejected' } })
          }
        }, trust())
      })

      it('withholds the original SSH registration during and after an unacknowledged update', async () => {
        await connected(async ({ h, origin, api, profile, b }) => {
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          const transport = h.transport.channels[0]!
          const send = transport.request.bind(transport)
          const next = () => api.admitSsh!(request(origin, row, 'remote_list', 'list'), b)
          const domains = h.store.hostRuns.get(profile.run)!.domains
          let during: unknown
          transport.request = async () => {
            transport.request = send
            during = await next()
            return fail('timeout', 'no registration response')
          }
          expect((await api.register(registrationOf(profile, domains, asU64('1')), b)).ok).toBe(false)
          expect(during).toMatchObject({ ok: false })
          expect((await next()).ok).toBe(false)
          expect(h.transport.accepted[0]!.sent.some(m => m.kind === 'ssh')).toBe(false)
        }, trust())
      })

      it('keeps local observation details out of SSH refusals on both transports', async () => {
        await connected(async ({ h, origin, b, api }) => {
          take(await protoAdd(h, '/example', 'read-only'))
          h.physical.pin = async () => fail('store-unavailable', 'local observation at /example')
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          for (const [host, live] of [[h.owner.facade, h.origin], [api, origin]] as const) {
            const refused = await host.admitSsh!(request(live, row, 'remote_list', 'list'), b)
            expect(refused).toMatchObject({ error: { code: 'store-unavailable' } })
            expect(JSON.stringify(refused)).not.toContain('/example')
          }
        }, trust())
      })

      it('requires an acknowledged SSH domain and preserves its version on unrelated additions', async () => {
        await connected(async ({ h, profile, b, api, origin }) => {
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          const next = () => request(origin, row, 'remote_list', 'list')
          const extend = (version: U64, suffix: string) => {
            const key = keyOf('/next-' + suffix)
            const domains: AdmissionDomain[] = [...h.store.hostRuns.get(profile.run)!.domains,
              { key, scope: sha256Hex(canonicalJson(key)), version: ZERO_U64, use: 'grant',
                routes: [{ id: asId('authority.execution'), class: 'ordered' }] }]
            return api.register(registrationOf(profile, domains, version), b)
          }
          expect(take(await extend(asU64('1'), 'one'))).toBe('2')
          const result = take(await api.admitSsh!(next(), b))
          expect(result.admission.stamps.find(s => s.hostRun === profile.run)?.registration).toBe('1')
          const transport = h.transport.channels[0]!
          const send = transport.request.bind(transport)
          transport.request = async (msg, budget) => {
            transport.request = send
            const response = take(await send(msg, budget))
            return ok({ ...response, body: { ...response.body as object, value: asU64('99') } })
          }
          expect(take(await extend(asU64('2'), 'two'))).toBe('99')
          const before = h.transport.accepted[0]!.sent.length
          expect((await api.admitSsh!(next(), b)).ok).toBe(false)
          expect(h.transport.accepted[0]!.sent).toHaveLength(before)
        }, trust())
      })

      it.each(['cancel', 'disconnect', 'rebind', 'change-request'] as const)('drops a late SSH response after %s', async event => {
        await connected(async ({ h, origin, api, b }) => {
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          const controller = new AbortController()
          const transport = h.transport.channels[0]!
          const send = transport.request.bind(transport)
          const invocation = request(origin, row, 'remote_search', 'search')
          let observed: unknown
          let completed = false
          transport.request = async (msg, budget) => {
            transport.request = send
            const reply = await send(msg, budget)
            observed = take(reply).body
            if (event === 'cancel') controller.abort()
            if (event === 'disconnect') await api.disconnect()
            if (event === 'rebind') take(await api.bindOrigin({ ...origin, cwd: '/changed' }, b))
            if (event === 'change-request') invocation.args = fakeHash('different args')
            completed = true
            return reply
          }
          expect((await api.admitSsh!(invocation, { ...b, signal: controller.signal })).ok).toBe(false)
          expect(observed).toMatchObject({ ok: true, op: 'ssh' })
          expect(completed).toBe(true)
          expect(h.transport.accepted[0]!.sent.filter(s => s.kind === 'ssh')).toHaveLength(1)
        }, trust())
      })

      it.each(['register', 'bind-origin'] as const)('requires an original-channel %s acknowledgement for private SSH', async op => {
        await connected(async ({ h, origin, api, profile, b }) => {
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          const next = () => api.admitSsh!(request(origin, row, 'remote_list', 'list'), b)
          take(await next())
          const transport = h.transport.channels[0]!
          const send = transport.request.bind(transport)
          const wrong = asId(randomUUID())
          const observed: { request: unknown; reply: unknown }[] = []
          transport.request = async (msg, budget) => {
            transport.request = send
            const reply = await send(msg, budget)
            observed.push({ request: msg, reply })
            if (!reply.ok) return reply
            return ok({ ...reply.value, body: { ...reply.value.body as object, channel: wrong } })
          }
          const key = keyOf('/unrelated')
          const domains: AdmissionDomain[] = [...h.store.hostRuns.get(profile.run)!.domains,
            { key, scope: sha256Hex(canonicalJson(key)), version: ZERO_U64, use: 'grant',
              routes: [{ id: asId('authority.execution'), class: 'ordered' }] }]
          const ack = op === 'register'
            ? await api.register(registrationOf(profile, domains, asU64('1')), b)
            : await api.bindOrigin({ ...origin, cwd: '/changed' }, b)
          expect(observed).toHaveLength(1)
          const { id, body } = observed[0]!.request as { id: Id; body: { channel: Id } }
          expect(body.channel).not.toBe(wrong)
          expect(observed[0]!.reply).toMatchObject({ ok: true, value: { request: id,
            body: { ok: true, op, requestId: id, channel: body.channel, value: '2' } } })
          expect(ack).toEqual(ok(asU64('2')))
          const result = await next()
          const sent = h.transport.accepted[0]!.sent.filter(m => m.kind === 'ssh').length
          expect({ result: result.ok, sent }).toEqual({ result: false, sent: 1 })
        }, trust())
      })

      it('rechecks the pending invocation and the exact source at reply delivery', async () => {
        const state = trust()
        await connected(async ({ h, origin, api, b }) => {
          const row = complete(h.key)
          h.store.remoteGrants.set('row', row)
          const transport = h.transport.channels[0]!
          const send = transport.request.bind(transport)
          const next = () => ({ ...request(origin, row, 'remote_list', 'list'),
            parent: asId(randomUUID()), approval: asId(randomUUID()) })
          for (const delta of [{ args: fakeHash('changed') }, { parent: asId(randomUUID()) },
            { limits: fakeHash('changed') }, { policy: fakeHash('changed') }, { approval: asId(randomUUID()) },
            { kind: 'preview', tool: 'remote_preview' }, null]) {
            const original = next()
            const exchanges: { id: Id; channel: Id; invocation: Invocation; reply: Result<Reply> }[] = []
            transport.request = async (msg, budget) => {
              const body = structuredClone(msg.body) as { channel: Id; invocation: Invocation }
              const invocation = { ...body.invocation, ...delta }
              const reply = await send({ ...msg, body: { ...body, invocation } }, budget)
              exchanges.push({ id: msg.id, channel: body.channel, invocation, reply })
              if (!delta) state.active = false
              return reply
            }
            const result = await api.admitSsh!(original, b)
            // The verifier catches indeterminate transport errors. Check the
            // actual successful Owner frame here, outside that catch boundary.
            expect(exchanges).toHaveLength(1)
            const { id, channel, invocation, reply } = exchanges[0]!
            expect(invocation).toEqual({ ...original, ...delta })
            if (delta) expect(invocation).not.toEqual(original)
            expect(reply).toMatchObject({ ok: true, value: { request: id, body: {
              requestId: id, channel, ok: true, op: 'ssh', value: { kind: 'ssh', admission: { call: original.call } },
            } } })
            expect(state.active).toBe(delta !== null)
            expect(result).toMatchObject({ ok: false, error: { code: delta ? 'peer-rejected' : 'authority-changed' } })
          }
          transport.request = send
          state.active = true
          take(await api.admitSsh!(next(), b))
        }, state)
      })
    })

    it.each(operations)('requires the exact %s intent on the Owner and Follower', async (tool, kind, flag) => {
      await connected(async ({ h, api, b, origin }) => {
        take(await protoAdd(h, '/local', 'read-write'))
        h.physical.remove('/local')
        const flags = ['directoryListing', flag]
        const row = grant(h.key, flags)
        h.store.remoteGrants.set('row', row)
        h.store.remoteGrants.set('other', grant(h.key, flags, { rootId: asId('other') }))
        for (const [host, live] of [[h.owner.facade, h.origin], [api, origin]] as const) {
          const inv = request(live, row, tool, kind)
          const result = take(await host.admit(inv, b))
          expect(result.call).toBe(inv.call)
          expect(result.rights).toEqual([])
          expect(result.deny).toHaveLength(1)
          expect(result.stamps.map(s => s.hostRun).sort()).toEqual([h.profile.run, origin.hostRun].sort())
          expect((await host.admitExecution!(request(live, row, tool, kind), b)).ok).toBe(false)
          for (const wrong of ['list', 'search', 'preview', 'read', 'transfer', 'execute'].filter(value => value !== kind)) {
            expect(await host.admit(request(live, row, tool, wrong), b)).toMatchObject({ error: { code: 'capability-unsupported' } })
          }
          const local = request(live, row, tool, kind)
          local.env = { kind: 'local', namespace: fakeHash('local') }
          expect((await host.admit(local, b)).ok).toBe(false)
          expect((await host.admitExecution!(local, b)).ok).toBe(false)
          const mixed = request(live, row, tool, kind)
          mixed.targets = [{ member: asId('local'), components: ['leaf'] }]
          expect(await host.admit(mixed, b)).toMatchObject({ error: { code: 'capability-unsupported' } })
        }
      })
    })

    it.each(operations)('does not derive %s from other file assertions or other actions', async (tool, kind, flag) => {
      await connected(async ({ h, api, b, origin }) => {
        for (let mask = 0; mask < 16; mask++) {
          const flags = operations.filter((_, i) => mask & (1 << i)).map(item => item[2])
          const row = grant(h.key, flags)
          h.store.remoteGrants.set('row', row)
          const result = await api.admit(request(origin, row, tool, kind), b)
          expect(result.ok, JSON.stringify(flags)).toBe(flags.includes('directoryListing') && flags.includes(flag))
        }
        for (const actions of [['write'], ['exec'], ['write', 'exec']] as const) {
          const row = grant(h.key, ['directoryListing', flag], { actions })
          h.store.remoteGrants.set('row', row)
          expect(await api.admit(request(origin, row, tool, kind), b)).toMatchObject({ error: { code: 'admission-denied' } })
        }
      })
    })

    it('rejects incomplete target evidence and ambiguous or stale binding identity', async () => {
      await connected(async ({ h, api, b, origin }) => {
        const flags = ['directoryListing', 'filePreview']
        const check = async (row: RemoteGrantRecord) => {
          h.store.remoteGrants.set('row', row)
          return await api.admit(request(origin, row, 'remote_preview', 'preview'), b)
        }
        const valid = grant(h.key, flags, {}, { verifiedTarget: { kind: 'object', value: '1:2' } })
        take(await check(valid))
        for (const target of [
          { verifiedTarget: null }, { verifiedTarget: { kind: 'path', value: '/other' } },
          { verifiedTarget: { kind: 'object', value: ' ' } }, { verifiedTarget: { kind: 'unknown', value: '1:2' } },
          { path: '/srv/..', verifiedTarget: { kind: 'path', value: '/srv/..' } },
          { bindingId: ' ' }, { deployment: 'dep-2' }, { connection: '' },
          { path: '/bad\\name' }, { path: '/a\nb' }, { path: 'relative' },
        ]) {
          expect(await check(grant(h.key, flags, {}, target))).toMatchObject({ error: { code: 'admission-denied' } })
        }
        for (const row of [
          grant(keyOf('/foreign'), flags), grant(h.key, flags, { state: 'withheld' }),
          grant(h.key, flags, { state: 'revoked' }), { ...valid, digest: fakeHash('stale') },
          grant(h.key, flags, { actions: ['read', 'read'] }), grant(h.key, flags, { rootId: asId(' ') }),
        ]) expect(await check(row)).toMatchObject({ error: { code: 'admission-denied' } })
        h.store.remoteGrants.set('duplicate', valid)
        expect(await check(valid)).toMatchObject({ error: { code: 'admission-denied' } })
        h.store.remoteGrants.set('duplicate', grant(h.key, flags))
        expect(await check(valid)).toMatchObject({ error: { code: 'admission-denied' } })
      })
    })

    it('rechecks the ordered grant between read and delivery after replacement and revocation', async () => {
      await connected(async ({ h, api, b, origin }) => {
        const flags = ['directoryListing', 'fileSearch']
        const commit = async (record: RemoteGrantRecord, previous?: RemoteGrantRecord) => {
          const selection = take(await api.bindSelection({
            kind: 'remote-bind', origin: originRef(origin), record, expected: previous?.digest ?? null,
          }, b))
          const plan = take(await api.propose({ kind: 'remote-bind', selection }, b))
          const interaction = take(await api.bindInteraction(plan.id, b))
          const token = take(await api.approve(plan.id, interaction, b))
          return take(await api.submit(plan.id, token, asId(randomUUID()), b))
        }
        const first = grant(h.key, flags)
        const second = grant(h.key, flags)
        const search = (row: RemoteGrantRecord) => request(origin, row, 'remote_search', 'search')
        const before = await commit(first)
        const original = take(await api.admit(search(first), b))
        const after = await commit(second, first)
        expect(original.stamps.every(s => s.rev === before.rev)).toBe(true)
        expect(await api.admit(search(first), b)).toMatchObject({ error: { code: 'admission-denied' } })
        const fresh = take(await api.admit(search(second), b))
        expect(fresh.stamps.every(s => s.rev === after.rev)).toBe(true)
        expect(fresh.snapshot).not.toBe(original.snapshot)
        const revoked = grant(h.key, flags, { state: 'revoked' })
        await commit(revoked, second)
        for (const row of [second, revoked]) {
          expect(await api.admit(search(row), b)).toMatchObject({ error: { code: 'admission-denied' } })
        }
        expect(take(await api.readRemoteGrants!(originRef(origin), b))).toEqual([revoked])
      })
    })
  })

  it('rejects lifecycle messages from an unregistered follower and remains usable', async () => {
    const { h, follower, api, b, origin } = await pair()
    try {
      expect((await follower.connect(b)).ok).toBe(true)
      const barrier = { change: asId('unknown'), epoch: h.owner.generation, scope: ZERO_HASH, base: ZERO_U64,
        roster: ZERO_HASH, binding: ZERO_HASH }
      const results = [
        await api.retire({ version: asU64('1'), keys: [h.key], sealed: [], retirement: ZERO_HASH }, b),
        await api.barrier({ ...barrier, keys: [h.key] }, b),
        await api.blocked({ ...barrier, sealed: [] }, b),
        await api.resume({ ...barrier, decision: 'aborted', revision: ZERO_U64 }, b),
      ]
      for (const result of results) expect(result.ok).toBe(false)
      expect((await api.bindOrigin(origin, b)).ok).toBe(true)
      expect((await api.list(origin, b)).ok).toBe(true)
      expect(h.store.commits).toHaveLength(0)
    } finally { await follower.dispose(); await h.owner.dispose() }
  })

  it('keeps the next wire sequence after a locally rejected request', async () => {
    const { h, follower, api, b, origin } = await pair()
    try {
      expect((await follower.connect(b)).ok).toBe(true)
      expect((await api.bindOrigin(origin, b)).ok).toBe(true)
      expect((await api.cancel(asId(''), b)).ok).toBe(false)
      expect(await api.bindOrigin({ ...origin, cwd: '/next' }, b)).toEqual(ok(asU64('2')))
    } finally {
      await follower.dispose()
      await h.owner.dispose()
    }
  })

  it('requires a fresh epoch to switch WorkspaceKey and permanently retires the previous epoch', async () => {
    const { h, follower, api, b, origin, profile } = await pair()
    try {
      expect((await follower.connect(b)).ok).toBe(true)
      expect((await api.register(registrationOf(profile, []), b)).ok).toBe(true)
      expect((await api.list(origin, b)).ok).toBe(true)
      const changed = { ...origin, key: keyOf('/other'), cwd: '/other' }
      for (const result of [await api.list(changed, b), await api.refresh(changed, b), await api.receipt(changed, asId('req'), b)]) {
        expect(result).toMatchObject({ ok: false, error: { code: 'session-stale' } })
      }
      const stale = { ok: false, error: { code: 'session-stale' } }
      expect(await api.bindOrigin(changed, b)).toMatchObject(stale)
      expect((await api.refresh(origin, b)).ok).toBe(true)
      const replacement = { ...changed, epoch: asId(randomUUID()) }
      expect(await api.bindOrigin(replacement, b)).toEqual(ok(asU64('2')))
      expect(await api.bindOrigin(origin, b)).toMatchObject(stale)
      expect(await api.list(origin, b)).toMatchObject(stale)
      expect((await api.refresh(replacement, b)).ok).toBe(true)
      expect((await api.unbindOrigin(originRef(replacement), b)).ok).toBe(true)
      expect(await api.list(replacement, b)).toMatchObject(stale)
    } finally {
      await follower.dispose()
      await h.owner.dispose()
    }
  })
  it('keeps receipt transport while fencing a generation after an unanchored commit', async () => {
    const { h, follower, api, b, origin, profile } = await pair()
    function value<T>(result: Result<T>): T {
      if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
      return result.value
    }
    const observer = () => {
      const other = { ...h.profile, run: asId(randomUUID()) }
      const peer = createAuthorityFollower({ profile: other, transport: h.transport, health: fakeHash('health') })
      return { peer, other, source: originOf(other, h.key) }
    }
    const existing = observer()
    const late = observer()
    try {
      value(await existing.peer.connect(b))
      value(await existing.peer.facade.register(registrationOf(existing.other, []), b))
      value(await existing.peer.facade.bindOrigin(existing.source, b))
      h.physical.add('/root')
      const ref = originRef(origin)
      const candidate = value(await api.bindCandidate('/root', b))
      const change: Change = { kind: 'add', candidate, access: 'read-only', origin: ref }
      value(await follower.connect(b))
      value(await api.register(registrationOf(profile, []), b))
      value(await api.bindOrigin(origin, b))
      const plan = value(await api.propose(change, b))
      const interaction = value(await api.bindInteraction(plan.id, b))
      const token = value(await api.approve(plan.id, interaction, b))
      const request = asId(randomUUID())
      expect(follower.businessReady).toBe(true)
      expect(h.owner.businessReady).toBe(true)
      h.store.identity.advanceHighWater = () => fail('store-unavailable', 'index unavailable')
      expect(await api.submit(plan.id, token, request, b)).toMatchObject({ error: { code: 'outcome-unknown' } })
      expect(h.owner.businessReady).toBe(false)
      expect(h.owner.connected).toBe(true)
      expect(follower.businessReady).toBe(false)
      expect(follower.connected).toBe(true)
      expect(value(await api.receipt(origin, request, b))?.request).toBe(request)
      expect(follower.businessReady).toBe(false)
      expect(await existing.peer.facade.list(existing.source, b)).toMatchObject({ error: { code: 'outcome-unknown' } })
      expect(existing.peer.businessReady).toBe(false)
      expect(await existing.peer.facade.register(registrationOf(existing.other, [], asU64('1')), b)).toMatchObject({ error: { code: 'outcome-unknown' } })
      value(await late.peer.connect(b))
      expect(await late.peer.facade.register(registrationOf(late.other, []), b)).toMatchObject({ error: { code: 'outcome-unknown' } })
      expect(late.peer.businessReady).toBe(false)
      expect(h.store.commits).toHaveLength(1)
    } finally {
      await existing.peer.dispose()
      await late.peer.dispose()
      await follower.dispose()
      await h.owner.dispose()
    }
  })

  it('translates local references, verifies plan copies and forgets consumed and cancelled plans', async () => {
    const { h, follower, api, b, origin, profile } = await pair()
    function value<T>(result: Result<T>): T {
      if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
      return result.value
    }
    try {
      h.physical.add('/root')
      const ref = originRef(origin)
      const candidate = value(await api.bindCandidate('/root', b))
      const change: Change = { kind: 'add', candidate, access: 'read-only', origin: ref }
      expect(await api.propose(change, b)).toMatchObject({ error: { code: 'authority-unavailable' } })
      value(await follower.connect(b))
      value(await api.register(registrationOf(profile, []), b))
      value(await api.bindOrigin(origin, b))
      const plan = value(await api.propose(change, b))
      expect(api.matchesPlan(plan)).toEqual(ok(true))
      expect(api.matchesPlan({ ...plan, summary: ['changed'] })).toMatchObject({ error: { code: 'plan-mismatch' } })
      const interaction = value(await api.bindInteraction(plan.id, b))
      const token = value(await api.approve(plan.id, interaction, b))
      const receipt = value(await api.submit(plan.id, token, asId(randomUUID()), b))
      expect(api.matchesPlan(plan)).toMatchObject({ error: { code: 'plan-not-found' } })
      expect(value(await api.receipt(origin, receipt.request, b))).toEqual(receipt)
      const member = value(await api.list(origin, b)).rows[0]!.id
      const edit = value(await api.bindEdit({ kind: 'alias', alias: 'extra', member }, b))
      // Reuse the same local edit after cancelling its first plan.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const pending = value(await api.propose({ kind: 'alias', origin: ref, edit }, b))
        expect(value(await api.cancel(pending.id, b))).toBe('cancelled')
        expect(api.matchesPlan(pending)).toMatchObject({ error: { code: 'plan-not-found' } })
      }
      const selection = value(await api.bindSelection({ kind: 'restore', members: [{ member, access: 'read-only' }] }, b))
      expect((await api.propose({ kind: 'restore', selection }, b)).ok).toBe(false)
      await api.disconnect()
      expect(await api.list(origin, b)).toMatchObject({ error: { code: 'authority-changed' } })
    } finally {
      await follower.dispose()
      await h.owner.dispose()
    }
  })
})
