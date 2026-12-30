/**
 * In-memory test adapters for the Authority Owner/Follower shared-logic tests.
 *
 * Test-only: these adapters model the ports contract without SQLite, flock or
 * sockets so contract tests can exercise refusal ordering, token immutability,
 * restore selection canonicalization and wire validation deterministically.
 * Never used as Authority, IPC or platform evidence.
 */

import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type {
  AuthorityLease,
  AuthorityStore,
  AuthorityTransport,
  Budget,
  Channel,
  CommitRecord,
  ConsumptionRecord,
  Denial,
  Grant,
  Hash,
  HostRunRecord,
  Id,
  IdentityBinding,
  IdentityIndex,
  IncomingRequestHandler,
  Lease,
  Membership,
  Opaque,
  PhysicalAnchor,
  PhysicalIdentity,
  Plan,
  PlanExecution,
  Profile,
  Receipt,
  ReceiptRecord,
  RegistryAggregate,
  RegistryRootRecord,
  RegistrySnapshot,
  RegistryTransaction,
  RemoteGrantRecord,
  Reply,
  Request,
  Result,
  StoreId,
  StoreMeta,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, LocalReferenceTable, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, physicalAnchorDigest } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  asHash,
  asId,
  asOpaque,
  asU64,
  buildExecutionDocument,
  encodeExecutionDocument,
  parseExecutionDocument,
  scopeDigestOf,
  targetOf,
  ZERO_HASH,
  ZERO_U64,
} from '../../packages/authority/src/plans.ts'
import { createConnectionState } from '../../packages/authority/src/references.ts'

/** Deterministic hash helper for fake identities. */
export function fakeHash(label: string): Hash {
  if (/^[0-9a-f]{64}$/u.test(label)) return asHash(label)
  // Small deterministic non-cryptographic digest is enough for in-memory fixtures.
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let index = 0; index < label.length; index += 1) {
    const code = label.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (code + index), 0x85ebca6b) >>> 0
  }
  const word = (value: number): string => (value >>> 0).toString(16).padStart(8, '0')
  return asHash((word(h1) + word(h2) + word(h1 ^ h2) + word((h1 + h2) >>> 0)
    + word(h1 ^ 0x55aa55aa) + word(h2 ^ 0xaa55aa55) + word(h1 + 0x1234567) + word(h2 + 0x7654321)).slice(0, 64))
}

export function fakeBudget(ms = 5_000): Budget {
  return { signal: new AbortController().signal, deadlineMonoMs: performance.now() + ms }
}

/** One fake physical directory anchor. */
export type FakeDirectory = {
  canonical: string
  volume?: Hash
  object?: Hash
  reuse?: Hash
  proofKind?: string
  format?: string
  method?: string
  version?: string
}

/** Fake physical identity backed by an in-memory path table. */
export class FakePhysical implements PhysicalIdentity {
  readonly files = new Map<string, FakeDirectory>()
  constructor(private readonly candidates: LocalReferenceTable<string>) {}

  add(path: string, directory: Partial<FakeDirectory> = {}): void {
    this.files.set(path, { canonical: path, ...directory })
  }

  remove(path: string): void {
    this.files.delete(path)
  }

  async pin(candidate: Opaque, _b: Budget): Promise<Result<{ canonical: string; volume: Hash; object: Hash; reuse: Hash; anchor: PhysicalAnchor; dispose(): Promise<void> }>> {
    const path = this.candidates.resolve(candidate)
    if (path === undefined) return fail('invalid-ref', 'the fake physical identity could not resolve the candidate')
    const entry = this.files.get(path)
    if (entry === undefined) return fail('root-missing', 'the fake directory does not exist')
    const volume = entry.volume ?? fakeHash('volume:' + path)
    const object = entry.object ?? fakeHash('object:' + path)
    const reuse = entry.reuse ?? fakeHash('reuse:' + path)
    const anchor: PhysicalAnchor = {
      platform: 'darwin',
      proofKind: entry.proofKind ?? 'fake.darwin.v1',
      format: entry.format ?? 'fake-format',
      method: entry.method ?? 'fake-method',
      version: entry.version ?? '1',
      canonical: entry.canonical,
      volume,
      object,
      reuse,
    }
    return ok({
      canonical: entry.canonical,
      volume,
      object,
      reuse,
      anchor,
      dispose: async (): Promise<void> => {},
    })
  }

  compare(fd: { canonical: string; volume: Hash; object: Hash; reuse: Hash; anchor: PhysicalAnchor }, recorded: Hash): Result<'same' | 'missing' | 'changed' | 'unprovable'> {
    return ok(physicalAnchorDigest(fd.anchor) === recorded ? 'same' : 'changed')
  }

  compareAnchor(fd: { canonical: string; volume: Hash; object: Hash; reuse: Hash; anchor: PhysicalAnchor }, recorded: PhysicalAnchor): Result<'same' | 'missing' | 'changed' | 'unprovable'> {
    if (recorded.platform !== 'darwin' || recorded.proofKind !== fd.anchor.proofKind
      || recorded.format !== fd.anchor.format || recorded.method !== fd.anchor.method || recorded.version !== fd.anchor.version) {
      return ok('unprovable')
    }
    if (recorded.volume === fd.volume && recorded.object === fd.object && recorded.reuse === fd.reuse && recorded.canonical === fd.canonical) {
      return ok('same')
    }
    if (recorded.volume !== fd.volume || recorded.object !== fd.object || recorded.canonical !== fd.canonical) {
      return ok('changed')
    }
    return ok('unprovable')
  }

  beneath(): Result<Opaque> {
    return fail('capability-unsupported', 'the fake physical identity does not implement beneath')
  }
}

function memberKey(key: { store: StoreId; primarySpelling: string }, member: Id): string {
  return key.store + '\u0000' + key.primarySpelling + '\u0000' + member
}

function workspaceKeyId(key: { store: StoreId; primarySpelling: string }): string {
  return key.store + '\u0000' + key.primarySpelling
}

/** Fake lease used by the in-memory contract tests. */
export class FakeLease implements Lease {
  held = true
  constructor(
    readonly store: StoreId,
    readonly ownerInstance: Id,
    readonly leaseNonce: Hash,
  ) {}

  assertHeld(): Result<true> {
    if (!this.held || this.disposed) return fail('lease-lost', 'the fake lease is no longer held')
    return ok(true)
  }

  disposed = false
  async dispose(): Promise<void> {
    this.disposed = true
  }
}

/** Fake lease provider; can be configured to report contention once. */
export class FakeLeaseProvider implements AuthorityLease {
  lease: FakeLease | null = null
  busy = false
  acquireCount = 0

  constructor(readonly store: StoreId) {}

  async acquire(profile: Profile, _b: Budget): Promise<Result<Lease>> {
    this.acquireCount += 1
    if (this.busy) return fail('registry-contended', 'the fake lease is held by another process')
    if (this.lease !== null && !this.lease.disposed) return fail('registry-contended', 'the fake lease is still held')
    const lease = new FakeLease(profile.store, asId(randomUUID()), fakeHash('nonce:' + randomUUID()))
    this.lease = lease
    return ok(lease)
  }
}

type FakeIdentityState = {
  bindings: Map<Id, IdentityBinding>
  highWater: Map<StoreId, { store: StoreId; gen: U64; rev: U64; receiptDigest: Hash }>
}

export class FakeIdentity implements IdentityIndex {
  disposed = false
  readonly state: FakeIdentityState = { bindings: new Map(), highWater: new Map() }

  binding(profile: Id): Result<IdentityBinding | null> {
    return ok(this.state.bindings.get(profile) ?? null)
  }

  bindingsForStore(store: StoreId): Result<readonly IdentityBinding[]> {
    return ok([...this.state.bindings.values()].filter(binding => binding.store === store))
  }

  bind(binding: IdentityBinding): Result<IdentityBinding> {
    this.state.bindings.set(binding.profile, binding)
    return ok(binding)
  }

  update(binding: IdentityBinding): Result<IdentityBinding> {
    return this.bind(binding)
  }

  highWater(store: StoreId): Result<{ store: StoreId; gen: U64; rev: U64; receiptDigest: Hash } | null> {
    return ok(this.state.highWater.get(store) ?? null)
  }

  advanceHighWater(mark: { store: StoreId; gen: U64; rev: U64; receiptDigest: Hash }): Result<{ store: StoreId; gen: U64; rev: U64; receiptDigest: Hash }> {
    const current = this.state.highWater.get(mark.store)
    if (current !== undefined && (BigInt(mark.gen) < BigInt(current.gen) || (mark.gen === current.gen && BigInt(mark.rev) < BigInt(current.rev)))) {
      return fail('store-invariant', 'the rollback high-water mark cannot regress')
    }
    this.state.highWater.set(mark.store, { ...mark })
    return ok({ ...mark })
  }

  async dispose(): Promise<void> {
    this.disposed = true
  }
}

/** Options for seeding one fake Store before or after an owner term. */
export type FakeStoreSeed = {
  meta?: Partial<StoreMeta>
  roots?: RegistryRootRecord[]
  members?: Membership[]
  grants?: Grant[]
  hostRuns?: HostRunRecord[]
  commits?: CommitRecord[]
}

/**
 * In-memory AuthorityStore with the same commit/idempotency rules the real
 * SQLite adapter enforces, used only by shared-logic contract tests.
 */
export class FakeAuthorityStore implements AuthorityStore {
  readonly store: StoreId
  readonly identity = new FakeIdentity()
  meta: StoreMeta
  roots = new Map<string, RegistryRootRecord>()
  members = new Map<string, Membership>()
  grants = new Map<string, Grant>()
  remoteGrants = new Map<string, RemoteGrantRecord>()
  hostRuns = new Map<Id, HostRunRecord>()
  commits: CommitRecord[] = []
  consumptions = new Map<Id, ConsumptionRecord>()
  receipts = new Map<Id, ReceiptRecord>()
  readonly writes: string[] = []
  disposed = false
  quarantined: string | null = null
  commitCalls = 0
  private resolveProof: (proof: Opaque) => PlanExecution | undefined

  constructor(input: { store: StoreId; resolveProof: (proof: Opaque) => PlanExecution | undefined; seed?: FakeStoreSeed }) {
    this.store = input.store
    this.resolveProof = input.resolveProof
    this.meta = {
      store: input.store,
      gen: ZERO_U64,
      rev: ZERO_U64,
      ownerInstance: asId('unowned'),
      leaseNonce: ZERO_HASH,
      bindingEpoch: asU64('1'),
      semantics: asU64('1'),
      protocol: asU64('2'),
      activation: asU64('1'),
      phase: 'live',
      ...(input.seed?.meta ?? {}),
    }
    for (const root of input.seed?.roots ?? []) this.roots.set(root.root.ref, { ...root })
    for (const membership of input.seed?.members ?? []) this.members.set(memberKey(membership.key, membership.memberId), { ...membership })
    for (const grant of input.seed?.grants ?? []) this.grants.set(memberKey(grant.key, grant.memberId), { ...grant })
    for (const run of input.seed?.hostRuns ?? []) this.hostRuns.set(run.run, { ...run })
    for (const commit of input.seed?.commits ?? []) this.commits.push({ ...commit })
  }

  setResolver(resolveProof: (proof: Opaque) => PlanExecution | undefined): void {
    this.resolveProof = resolveProof
  }

  private termCheck(lease: Lease, gen?: U64): Result<true> {
    const held = lease.assertHeld()
    if (!held.ok) return held
    if (lease.store !== this.store) return fail('store-mismatch', 'the lease names a different Store')
    if (this.quarantined !== null) return fail('store-quarantined', 'the fake Store is quarantined')
    if (gen !== undefined && this.meta.gen !== gen) return fail('authority-changed', 'the fake Store generation changed')
    if (this.meta.phase !== 'live') return fail('authority-changed', 'the fake Store is not live')
    if (lease.ownerInstance !== undefined && this.meta.ownerInstance !== lease.ownerInstance) {
      return fail('authority-changed', 'the fake Store is owned by another instance')
    }
    if (lease.leaseNonce !== undefined && this.meta.leaseNonce !== lease.leaseNonce) {
      return fail('authority-changed', 'the fake Store carries another lease nonce')
    }
    return ok(true)
  }

  private makeTransaction(): { tx: RegistryTransaction; commit: () => void; state: () => { members: Map<string, Membership>; grants: Map<string, Grant>; roots: Map<string, RegistryRootRecord>; hostRuns: Map<Id, HostRunRecord>; meta: StoreMeta; phase: StoreMeta['phase']; bindingEpoch: U64 } } {
    let phase = this.meta.phase
    let bindingEpoch = this.meta.bindingEpoch
    const members = new Map(this.members)
    const grants = new Map(this.grants)
    const roots = new Map(this.roots)
    const remoteGrants = new Map(this.remoteGrants)
    const hostRuns = new Map(this.hostRuns)
    const meta: StoreMeta = { ...this.meta }
    const tx: RegistryTransaction & { readHostRuns(): readonly HostRunRecord[] } = {
      readHostRuns: () => [...hostRuns.values()],
      meta,
      readAggregates: (key) => {
        const aggregates: RegistryAggregate[] = []
        for (const membership of members.values()) {
          if (workspaceKeyId(membership.key) !== workspaceKeyId(key)) continue
          const grant = grants.get(memberKey(key, membership.memberId))
          const root = roots.get(membership.rootRef)
          if (grant === undefined || root === undefined) continue
          aggregates.push({
            aggregate: { root: root.root, membership, grant },
            proofKind: root.proofKind,
            physical: root.physical,
          })
        }
        return aggregates.sort((left, right) => left.aggregate.membership.position - right.aggregate.membership.position)
      },
      ensureWorkspace: () => {},
      // This fixture has no legacy workspace rows or migration backend.
      setLegacyChecked: () => { throw new Error('legacy migration requires a migration fixture') },
      putRoot: record => {
        roots.set(record.root.ref, { ...record })
      },
      putMembership: membership => {
        members.set(memberKey(membership.key, membership.memberId), { ...membership })
      },
      putGrant: grant => {
        grants.set(memberKey(grant.key, grant.memberId), { ...grant })
      },
      removeMember: (key, memberId) => {
        members.delete(memberKey(key, memberId))
        grants.delete(memberKey(key, memberId))
      },
      readHostRun: run => {
        const found = hostRuns.get(run)
        return found === undefined ? null : { ...found }
      },
      putHostRun: record => {
        hostRuns.set(record.run, { ...record })
      },
      readRemoteGrants: key => [...remoteGrants.values()].filter(row => row.key.store === key.store && row.key.primarySpelling === key.primarySpelling),
      putRemoteGrant: row => { remoteGrants.set(JSON.stringify([row.key.store, row.key.primarySpelling, row.environmentId, row.rootId]), row) },
      readMigration: () => null,
      putMigration: () => {},
      readExportDecision: () => null,
      putExportDecision: () => {},
      setPhase: next => {
        phase = next
      },
      setBindingEpoch: next => {
        bindingEpoch = next
      },
    }
    return {
      tx,
      state: () => ({ members, grants, roots, hostRuns, meta: { ...meta, phase, bindingEpoch }, phase, bindingEpoch }),
      commit: () => {
        this.members = members
        this.grants = grants
        this.roots = roots
        this.remoteGrants = remoteGrants
        this.hostRuns = hostRuns
        this.meta = { ...meta, phase, bindingEpoch }
      },
    }
  }

  async recover(lease: Lease, _b: Budget): Promise<Result<{ gen: U64; rev: U64 }>> {
    if (this.quarantined !== null) return fail('store-quarantined', 'the fake Store is quarantined')
    const held = lease.assertHeld()
    if (!held.ok) return held
    if (lease.store !== this.store) return fail('store-mismatch', 'the lease names a different Store')
    const gen = (BigInt(this.meta.gen) + 1n).toString() as U64
    this.meta = {
      ...this.meta,
      gen,
      phase: 'live',
      ownerInstance: lease.ownerInstance ?? asId(randomUUID()),
      leaseNonce: lease.leaseNonce ?? fakeHash('nonce:' + randomUUID()),
    }
    return ok({ gen, rev: this.meta.rev })
  }

  info(_lease: Lease): Result<StoreMeta> {
    return ok({ ...this.meta })
  }

  read(key: { store: StoreId; primarySpelling: string }, lease: Lease): Result<{ key: { store: StoreId; primarySpelling: string }; version: ReturnType<typeof emptyStamp>; rows: [] }> {
    const held = lease.assertHeld()
    if (!held.ok) return held
    return ok({ key, version: emptyStamp(), rows: [] })
  }

  snapshot(lease: Lease): Result<RegistrySnapshot> {
    const held = this.termCheck(lease)
    if (!held.ok) return held
    const aggregates: RegistryAggregate[] = []
    for (const membership of [...this.members.values()].sort((left, right) => left.position - right.position)) {
      const grant = this.grants.get(memberKey(membership.key, membership.memberId))
      const root = this.roots.get(membership.rootRef)
      if (grant === undefined || root === undefined) continue
      aggregates.push({ aggregate: { root: root.root, membership, grant }, proofKind: root.proofKind, physical: root.physical })
    }
    return ok({
      meta: { ...this.meta },
      aggregates,
      migrations: [],
      remoteGrants: [...this.remoteGrants.values()],
      workspaces: [],
      hostRuns: [...this.hostRuns.values()].map(run => ({ ...run })),
    })
  }

  commit(lease: Lease, gen: U64, request: Id, plan: Plan, proof: Opaque): Result<Receipt> {
    this.commitCalls += 1
    const held = this.termCheck(lease, gen)
    if (!held.ok) return held
    const execution = this.resolveProof(proof)
    if (execution === undefined) return fail('capability-invalid', 'the fake Store could not resolve the plan proof')
    if (execution.plan.id !== plan.id || execution.plan.digest !== plan.digest
      || canonicalJson(execution.plan.version) !== canonicalJson(plan.version)
      || canonicalJson(execution.plan.summary) !== canonicalJson(plan.summary)) {
      return fail('plan-mismatch', 'the resolved execution does not match the presented plan')
    }
    const parseDoc = parseExecutionDocument(execution.planCanonical)
    if (!parseDoc.ok) return parseDoc
    const previous = this.commits.find(commit => commit.request === request)
    if (previous !== undefined) {
      if (previous.actor === execution.actor && previous.kind === execution.kind && previous.planCanonical === execution.planCanonical) {
        const receipt = this.receipts.get(request)
        if (receipt === undefined) return fail('store-corrupt', 'the fake Store lost a receipt')
        return ok({ request: receipt.request, id: receipt.id, rev: receipt.rev, digest: receipt.digest })
      }
      return fail('request-conflict', 'the request was already used for another plan')
    }
    if (execution.consumption !== null && this.consumptions.has(execution.consumption.nonce)) {
      return fail('capability-used', 'the confirmation nonce was already consumed')
    }
    const transaction = this.makeTransaction()
    let effect: { summary: readonly string[] }
    try {
      const executed = execution.execute(transaction.tx)
      if (!executed.ok) return executed
      effect = executed.value
    } catch {
      return fail('store-invariant', 'the fake Store rolled back after an execution failure')
    }
    if (effect.summary.length === 0) return fail('store-invariant', 'the fake Store requires a non-empty receipt summary')
    transaction.commit()
    const rev = (BigInt(this.meta.rev) + 1n).toString() as U64
    this.meta = { ...this.meta, rev }
    const commit: CommitRecord = {
      rev,
      gen,
      request,
      actor: execution.actor,
      planCanonical: execution.planCanonical,
      kind: execution.kind,
      scopeDigest: execution.scopeDigest,
    }
    this.commits.push(commit)
    if (execution.consumption !== null) {
      this.consumptions.set(execution.consumption.nonce, {
        nonce: execution.consumption.nonce,
        request,
        capabilityDigest: execution.consumption.capabilityDigest,
      })
    }
    const receipt: ReceiptRecord = {
      request,
      id: execution.receiptId,
      rev,
      digest: plan.digest,
      resultDigest: plan.digest,
      summary: canonicalJson(effect.summary),
    }
    this.receipts.set(request, receipt)
    this.writes.push('commit:' + request)
    return ok({ request, id: receipt.id, rev, digest: receipt.digest })
  }

  async mutate<T>(lease: Lease, gen: U64, body: (tx: RegistryTransaction) => Result<T>, _b: Budget): Promise<Result<T>> {
    const held = this.termCheck(lease, gen)
    if (!held.ok) return held
    const transaction = this.makeTransaction()
    let value: T
    try {
      const result = body(transaction.tx)
      if (!result.ok) return result
      value = result.value
    } catch {
      return fail('store-invariant', 'the fake Store rolled back after a mutate failure')
    }
    transaction.commit()
    this.writes.push('mutate')
    return ok(value)
  }

  commitRecord(lease: Lease, request: Id): Result<CommitRecord | null> {
    const held = this.termCheck(lease)
    if (!held.ok) return held
    return ok(this.commits.find(commit => commit.request === request) ?? null)
  }

  commitsForGen(lease: Lease, gen?: U64): Result<readonly CommitRecord[]> {
    const held = this.termCheck(lease)
    if (!held.ok) return held
    return ok(this.commits.filter(commit => gen === undefined || commit.gen === gen).map(commit => ({ ...commit })))
  }

  receipt(lease: Lease, actor: Id, request: Id): Result<Receipt | null> {
    const held = this.termCheck(lease)
    if (!held.ok) return held
    const receipt = this.receipts.get(request)
    if (receipt === undefined) return ok(null)
    const commit = this.commits.find(candidate => candidate.request === request)
    if (commit === undefined || commit.actor !== actor) return fail('request-conflict', 'the receipt belongs to another actor')
    return ok({ request: receipt.request, id: receipt.id, rev: receipt.rev, digest: receipt.digest })
  }

  receiptRecord(lease: Lease, actor: Id, request: Id): Result<ReceiptRecord | null> {
    const held = this.termCheck(lease)
    if (!held.ok) return held
    const receipt = this.receipts.get(request)
    if (receipt === undefined) return ok(null)
    const commit = this.commits.find(candidate => candidate.request === request)
    if (commit === undefined || commit.actor !== actor) return fail('request-conflict', 'the receipt belongs to another actor')
    return ok(receipt)
  }

  async quarantine(reason: string): Promise<void> {
    this.quarantined = reason
    this.meta = { ...this.meta, phase: 'quarantine' }
  }

  async recordMigration(): Promise<Result<never>> {
    return fail('capability-unsupported', 'the fake Store does not implement migration rows')
  }

  async dispose(): Promise<void> {
    this.disposed = true
  }
}

function emptyStamp(): { hostRun: Id; composition: Hash; compositionEpoch: U64; capabilityEpoch: U64; registration: U64; gen: U64; rev: U64; incarnations: readonly Id[] } {
  return {
    hostRun: asId('fake-host-run'),
    composition: ZERO_HASH,
    compositionEpoch: ZERO_U64,
    capabilityEpoch: ZERO_U64,
    registration: ZERO_U64,
    gen: ZERO_U64,
    rev: ZERO_U64,
    incarnations: [],
  }
}

/** Fake server-side channel used by the in-memory transport. */
export class FakeChannel implements Channel {
  handler: IncomingRequestHandler | null = null
  generation: U64 | undefined
  peer: Channel['peer']
  disposed = false
  closed: Promise<'lost' | 'drained' | 'invalid'>
  private resolveClosed: (reason: 'lost' | 'drained' | 'invalid') => void = () => undefined
  readonly sent: Request[] = []

  constructor() {
    this.closed = new Promise(resolve => {
      this.resolveClosed = resolve
    })
  }

  serve(handler: IncomingRequestHandler): void {
    if (this.handler !== null) throw new Error('channel already served')
    this.handler = handler
  }

  async request(msg: Request, b: Budget): Promise<Result<Reply>> {
    this.sent.push(msg)
    if (this.disposed) return fail('authority-disconnected', 'the fake channel is disposed')
    if (this.handler === null) return fail('peer-rejected', 'the fake channel has no handler')
    return this.handler(msg, b)
  }

  close(reason: 'lost' | 'drained' | 'invalid'): void {
    this.resolveClosed(reason)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.resolveClosed('drained')
  }
}

/** In-memory AuthorityTransport wiring accept handlers to attach channels. */
export class FakeTransport implements AuthorityTransport {
  readonly accepted: FakeChannel[] = []
  readonly channels: FakeChannel[] = []
  private accept: ((peer: Channel) => void) | null = null
  readonly generation: () => U64
  attachFailure: Denial | null = null
  nextGeneration: U64 | null = null

  constructor(generation: () => U64) {
    this.generation = generation
  }

  async listen(_lease: Lease, accept: (peer: Channel) => void, _b: Budget): Promise<Result<{ dispose(): Promise<void> }>> {
    this.accept = accept
    this.accepted.length = 0
    return ok({
      dispose: async (): Promise<void> => {
        this.accept = null
      },
    })
  }

  async attach(profile: Profile, health: Hash, _b: Budget): Promise<Result<Channel>> {
    if (this.attachFailure !== null) return { ok: false, error: this.attachFailure }
    const handlerAccept = this.accept
    if (handlerAccept === null) return fail('authority-unavailable', 'the fake transport is not listening')
    const server = new FakeChannel()
    server.generation = this.nextGeneration ?? this.generation()
    server.peer = { profile, binding: fakeHash('binding:' + profile.run), health, processInstance: fakeHash('process:' + profile.run) }
    handlerAccept(server)
    this.accepted.push(server)
    const client = new FakeChannel()
    client.generation = server.generation
    client.request = async (msg: Request, b: Budget): Promise<Result<Reply>> => {
      if (client.disposed) return fail('authority-disconnected', 'the client channel is disposed')
      return server.request(msg, b)
    }
    this.channels.push(client)
    return ok(client)
  }
}

export { createConnectionState, asId, asOpaque, asU64, asHash, buildExecutionDocument, encodeExecutionDocument, scopeDigestOf, targetOf, ZERO_HASH, ZERO_U64 }
