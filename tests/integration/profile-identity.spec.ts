/**
 * Real-SQLite + real identity.sqlite integration of Profile copy, rename and
 * rebind. Each test creates a fresh Store registry group and Identity Index in
 * temp directories; no database, lease or identity check is mocked.
 */
import { prepareWindowsDatabases } from '../support/sqlite-fixture.ts'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Budget, Lease, RegistryAggregate, RegistryTransaction } from '@dsh-plugin-multi-root-workspace/application/ports'
import { DatabaseSync } from 'node:sqlite'
import { makePlan, makePlanExecution } from '../support/sqlite-fixture.ts'
import { createConfirmationBinding, type ConfirmationBinding } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { prepareProfileReconfirmation, prepareProfileOperation, recoverProfilePublication } from '../../packages/authority/src/profile-plan.ts'
import { verifyHighWater } from '../../packages/authority/src/migration.ts'
import { provisionAuthorityStore } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { startAuthorityTestHost } from '../support/authority-host.ts'
import { prepareProtectedStore } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { LocalReferenceTable, type PlanExecution, type Result, type Opaque, fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Access, Hash, Id, Platform, StoreId, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import { openSqliteStore, type SqliteRegistryStore } from '@dsh-plugin-multi-root-workspace/adapters/sqlite'
import {
  copyProfile, recoverProfileCopy, type ProfileCommit,
  planProfileCopy,
  rebindProfile,
  renameProfile,
  verifyProfileBinding,
  type ProfileContinuityPlan,
  type ProfileCopyAvailability,
  type ProfileCopyConfirmation,
} from '../../packages/authority/src/profile.ts'

const PLATFORM: Platform = process.platform as Platform

function sha256(value: string): Hash {
  return createHash('sha256').update(value).digest('hex') as Hash
}

function budget(): Budget {
  return { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 20_000 }
}

class TestLease implements Lease {
  readonly store: StoreId
  private held = true

  constructor(store: StoreId) {
    this.store = store
  }

  assertHeld() {
    return this.held ? ok(true as const) : fail('lease-lost', 'the test lease is no longer held')
  }

  async dispose(): Promise<void> {
    this.held = false
  }
}

interface StoreHandle {
  store: SqliteRegistryStore
  lease: TestLease
  gen: U64
}

let base: string
let handles: StoreHandle[]

beforeEach(() => {
  base = mkdtempSync(join(realpathSync.native(tmpdir()), 'mrw-profile-'))
  handles = []
})

afterEach(async () => {
  await Promise.allSettled(handles.map(handle => handle.store.dispose()))
  rmSync(base, { recursive: true, force: true })
})

async function openStore(storeId: string, directory: string, identityDirectory: string, proofs?: LocalReferenceTable<PlanExecution>): Promise<StoreHandle> {
  prepareWindowsDatabases(directory, identityDirectory)
  const opened = await openSqliteStore({
    store: storeId as StoreId,
    directory,
    identityDirectory,
    resolveProof: ref => proofs?.resolve(ref),
  })
  if (!opened.ok) throw new Error(`openSqliteStore failed: ${opened.error.code}: ${opened.error.message}`)
  const lease = new TestLease(storeId as StoreId)
  const recovered = await opened.value.recover(lease, budget())
  if (!recovered.ok) throw new Error(`recover failed: ${recovered.error.code}: ${recovered.error.message}`)
  const handle: StoreHandle = { store: opened.value, lease, gen: recovered.value.gen }
  handles.push(handle)
  return handle
}

function physicalAnchor(canonical: string) {
  return {
    platform: PLATFORM,
    proofKind: 'apfs-fileid',
    format: 'apfs-fileid-v1',
    method: 'fstatat',
    version: '1',
    canonical,
    volume: 'a'.repeat(64) as Hash,
    object: 'b'.repeat(64) as Hash,
    reuse: 'c'.repeat(64) as Hash,
  }
}

const PRIMARY = '/work/primary'
const SOURCE_STORE = 'store-source' as StoreId
const PROFILE_A = 'profile-a' as Id
const LOCATOR_A = sha256('/profiles/source')
const ANCHOR_A = sha256('/anchors/source')
const CONFIRMED_LOCATOR = sha256('/profiles/confirmed')
const CONFIRMED_ANCHOR = sha256('/anchors/confirmed')

// The source must be installed before another Store joins the same Index.
// The target cannot supply the proof of the source's first initialization.
async function installSource(root: string) {
  const binding = must(await provisionAuthorityStore({
    root, locator: ANCHOR_A, operation: 'install-source' as Id, budget: budget(),
    profile: { id: PROFILE_A, store: SOURCE_STORE, anchor: ANCHOR_A, run: 'installer' as Id, bindingEpoch: '1' as U64 },
  }))
  expect(binding).toMatchObject({ phase: 'active', profile: PROFILE_A, store: SOURCE_STORE })
}

async function seedMember(
  handle: StoreHandle,
  options: Readonly<{
    memberId: string
    spelling: string
    access: Access
    position: number
    legacy?: boolean
    alias?: string
    aliasId?: string
    skillsEnabled?: boolean
  }>,
): Promise<void> {
  const key = { store: handle.store.store, primarySpelling: PRIMARY }
  const canonical = options.spelling
  const physical = physicalAnchor(canonical)
  const verified = options.legacy !== true
  const anchor = verified
    ? { kind: 'verified' as const, canonical, volume: physical.volume, object: physical.object, reuse: physical.reuse }
    : { kind: 'pending-record' as const, canonical }
  const rootRef = `root-${options.memberId}` as Id
  const result = await handle.store.mutate(handle.lease, handle.gen, (tx: RegistryTransaction) => {
    tx.ensureWorkspace(key)
    tx.setLegacyChecked(key, true)
    tx.putRoot({ root: { ref: rootRef, anchor }, proofKind: verified ? 'apfs-fileid' : 'legacy', physical: verified ? physical : null })
    tx.putMembership({
      key,
      memberId: options.memberId as Id,
      rootRef,
      spelling: options.spelling,
      ...(options.alias === undefined ? {} : { alias: options.alias }),
      ...(options.aliasId === undefined ? {} : { aliasId: options.aliasId }),
      addedAt: '2026-01-01T00:00:00.000Z',
      position: options.position,
      skillsEnabled: options.skillsEnabled ?? false,
    })
    tx.putGrant({
      key,
      memberId: options.memberId as Id,
      rootRef,
      access: options.access,
      canonical,
      anchor,
      grantEpoch: '1' as U64,
      availabilityEpoch: '1' as U64,
      incarnation: `inc-${options.memberId}` as Id,
    })
    return ok(null)
  }, budget())
  if (!result.ok) throw new Error(`seed failed: ${result.error.code}: ${result.error.message}`)
}

async function seedRemoteGrant(handle: StoreHandle): Promise<void> {
  const key = { store: handle.store.store, primarySpelling: PRIMARY }
  const result = await handle.store.mutate(handle.lease, handle.gen, (tx: RegistryTransaction) => {
    tx.putRemoteGrant({
      key,
      environmentId: 'build-01' as Id,
      rootId: 'app' as Id,
      digest: 'd'.repeat(64) as Hash,
      incarnation: 'remote-inc-1' as Id,
      target: '{"kind":"path","v":1,"value":"/work/app"}',
      actions: ['read'],
      state: 'registered',
    })
    return ok(null)
  }, budget())
  if (!result.ok) throw new Error(`remote seed failed: ${result.error.code}: ${result.error.message}`)
}

function availabilityFor(aggregate: RegistryAggregate): ProfileCopyAvailability {
  const spelling = aggregate.aggregate.membership.spelling
  if (spelling === '/data/missing') return 'missing'
  if (spelling === '/data/redirected') return 'redirected'
  return 'available'
}

async function setupSource(): Promise<Readonly<{
  identityDirectory: string
  source: StoreHandle
  availability: (aggregate: RegistryAggregate) => ProfileCopyAvailability
}>> {
  const identityDirectory = join(base, 'identity')
  const source = await openStore(SOURCE_STORE, join(base, 'source'), identityDirectory)
  const epoch = await source.store.mutate(source.lease, source.gen, (tx: RegistryTransaction) => {
    tx.setBindingEpoch('1' as U64)
    return ok(null)
  }, budget())
  expect(epoch.ok).toBe(true)
  const bound = source.store.identity.bind({
    profile: PROFILE_A,
    locator: LOCATOR_A,
    anchor: ANCHOR_A,
    store: SOURCE_STORE,
    epoch: '1' as U64,
    phase: 'active',
    sourceStore: null,
    operation: null,
  })
  expect(bound.ok).toBe(true)
  await seedMember(source, { memberId: 'm-keep', spelling: '/data/keep', access: 'read-only', position: 0, alias: 'Keep', aliasId: 'keep-root', skillsEnabled: true })
  await seedMember(source, { memberId: 'm-write', spelling: '/data/write', access: 'read-write', position: 1 })
  await seedMember(source, { memberId: 'm-inherit', spelling: '/data/inherit', access: 'inherit', position: 2 })
  await seedMember(source, { memberId: 'm-missing', spelling: '/data/missing', access: 'read-write', position: 3 })
  await seedMember(source, { memberId: 'm-redirected', spelling: '/data/redirected', access: 'inherit', position: 4 })
  await seedMember(source, { memberId: 'm-legacy', spelling: '/data/legacy', access: 'inherit', position: 5, legacy: true })
  await seedRemoteGrant(source)
  return { identityDirectory, source, availability: availabilityFor }
}

function renamePlan(over: Partial<ProfileContinuityPlan> & Pick<ProfileContinuityPlan, 'fromEpoch' | 'oldLocator' | 'newLocator' | 'oldAnchor' | 'newAnchor'>): ProfileContinuityPlan {
  return {
    plan: 'plan-rebind-1' as Id,
    token: 'rebind-confirmation-secret',
    oldLocatorExited: true,
    exitProof: sha256('old-locator-exit-evidence'),
    continuityProof: sha256('identity-continuity-evidence'),
    ...over,
  }
}

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ' ' + result.error.message)
  return result.value
}

describe('Profile copy on real identity.sqlite and Store', () => {
  async function interruptedFork(empty: boolean, indexFault = false) {
    const { source, identityDirectory, availability } = await setupSource()
    const proofs = new LocalReferenceTable<PlanExecution>()
    const directory = join(base, 'fork')
    const target = await openStore('fork', directory, identityDirectory, proofs)
    if (indexFault) must(await verifyHighWater({ store: target.store, lease: target.lease }))
    const profile = { id: PROFILE_A, store: SOURCE_STORE, run: 'source-run' as Id, anchor: ANCHOR_A, bindingEpoch: '1' as U64 }
    const operation = {
      kind: 'fork' as const, op: 'op-fork' as Id, targetStore: target.store, targetLease: target.lease, targetProofs: proofs,
      targetProfile: 'new-profile' as Id, targetLocator: CONFIRMED_LOCATOR, targetAnchor: CONFIRMED_ANCHOR,
      targetRun: 'new-run' as Id, targetEpoch: '1' as U64, availability: empty ? () => 'missing' as const : availability,
    }
    const prepare = () => prepareProfileOperation(operation, profile, source.store, source.lease, proofs, budget())
    const prepared = must(prepare())
    const selection = prepared.summary[4] as Hash
    expect(prepared.summary[5]).toBe(empty ? '0' : '3')
    const actor = 'manager' as Id
    const request = 'fork-request' as Id
    const execution = makePlanExecution(makePlan({ summary: prepared.summary }), {
      actor, kind: 'fork', consumption: { nonce: 'fork-nonce' as Id, capabilityDigest: prepared.boundary },
    })
    const index = new DatabaseSync(join(identityDirectory, 'identity.sqlite'))
    try {
      index.exec(indexFault
        ? "CREATE TRIGGER pause BEFORE UPDATE ON high_water WHEN NEW.rev=1 BEGIN SELECT RAISE(ABORT,'pause'); END"
        : "CREATE TRIGGER pause BEFORE UPDATE ON binding WHEN NEW.phase='active' BEGIN SELECT RAISE(ABORT,'pause'); END")
      expect(await prepared.commit(execution, 'confirmed' as Opaque, request)).toMatchObject({ error: { code: 'outcome-unknown' } })
      expect(must(target.store.identity.binding(operation.targetProfile))?.phase).toBe(indexFault ? 'active' : 'reserved')
      if (indexFault) expect(must(target.store.identity.highWater(target.store.store))?.rev).toBe('0')
      expect(prepare()).toMatchObject({ error: { code: 'profile-copy-conflict' } })
    } finally { index.exec('DROP TRIGGER IF EXISTS pause'); index.close() }
    await target.store.dispose()
    const { store, lease } = await openStore('fork', directory, identityDirectory, proofs)
    const recover = (digest = selection) => recoverProfileCopy(store, lease, operation.targetProfile, operation.op, actor, request, digest, '0' as U64)
    expect((await recover(sha256('other'))).ok).toBe(false)
    const receipt = must(store.receipt(lease, actor, request))
    expect(must(await recover())).toEqual(receipt)
    expect(must(await recover())).toEqual(receipt)
    expect(must(store.commitsForGen(lease))).toHaveLength(1)
    expect(must(store.identity.highWater(store.store))?.rev).toBe('1')
    expect(must(store.identity.binding(operation.targetProfile))?.phase).toBe('active')
  }
  it('recovers the receiving Store after a fork high-water failure without replay', () => interruptedFork(false, true))
  it('recovers an empty fork after publication failure without replay', () => interruptedFork(true))
  it('recovers a populated fork after publication failure without replay', () => interruptedFork(false))

  it('reconfirms an interrupted reservation without reactivating the exited locator', async () => {
    const { source, identityDirectory } = await setupSource()
    await source.store.dispose()
    const proofs = new LocalReferenceTable<PlanExecution>()
    const { store, lease } = await openStore(SOURCE_STORE, join(base, 'source'), identityDirectory, proofs)
    const profile = { id: PROFILE_A, store: SOURCE_STORE, run: 'manager-run' as Id, anchor: ANCHOR_A, bindingEpoch: '1' as U64 }
    const operation = { kind: 'rename' as const, op: 'rename' as Id, continuity: {
      fromEpoch: profile.bindingEpoch, oldLocator: LOCATOR_A, oldAnchor: ANCHOR_A, newLocator: CONFIRMED_LOCATOR,
      newAnchor: ANCHOR_A, oldLocatorExited: true as const, exitProof: sha256('exit'), continuityProof: sha256('proof'),
    } }
    const actor = 'manager' as Id
    const prepare = (previous?: ProfileCommit) => must(prepareProfileOperation(operation, profile, store, lease, proofs, budget(), previous))
    const original = prepare()
    const initial = makePlanExecution(makePlan({ summary: original.summary }), {
      kind: 'rebind', actor, consumption: { nonce: 'first' as Id, capabilityDigest: original.boundary },
    })
    const previous = { request: 'abandoned' as Id, actor, digest: initial.plan.digest }
    const db = new DatabaseSync(join(base, 'source', 'registry.sqlite'))
    try {
      db.exec("CREATE TRIGGER pause BEFORE INSERT ON commits BEGIN SELECT RAISE(ABORT,'pause'); END")
      expect((await original.commit(initial, 'first' as Opaque, previous.request)).ok).toBe(false)
    } finally { db.exec('DROP TRIGGER IF EXISTS pause'); db.close() }
    expect(must(store.identity.binding(PROFILE_A))?.phase).toBe('rebinding')
    expect(must(store.commitRecord(lease, previous.request))).toBeNull()
    expect(must(store.receipt(lease, actor, previous.request))).toBeNull()
    const again = prepare(previous)
    expect((await again.commit(initial, 'first' as Opaque, previous.request)).ok).toBe(false)
    const approvals = new LocalReferenceTable<ConfirmationBinding>()
    const meta = must(store.info(lease))
    const context = { actor, profile, target: 'management' as Opaque, planId: 'replacement' as Id,
      key: { store: store.store, primarySpelling: PRIMARY },
      origin: { hostRun: profile.run, session: 'manager' as Id, epoch: 'manager-epoch' as Id },
      version: { hostRun: profile.run, gen: meta.gen, rev: meta.rev, registration: '0' as U64, incarnations: [],
        composition: sha256('offline'), compositionEpoch: '1' as U64, capabilityEpoch: '1' as U64 } }
    const retry = (request: Id) => prepareProfileReconfirmation(operation, previous, context, store, lease, proofs, approvals, budget(), request)
    expect(retry(previous.request).ok).toBe(false)
    const draft = must(retry('new-request' as Id))
    const receipt = 'new-receipt' as Id
    expect((await draft.commit('unknown' as Opaque, receipt)).ok).toBe(false)
    const token = approvals.bind(must(createConfirmationBinding({ ...draft, profile, generation: meta.gen, operation: 'rebind',
      nonce: 'new-nonce' as Id, target: context.target, expiresAt: new Date(Date.now() + 60_000).toISOString() })))
    expect((await must(retry('other' as Id)).commit(token, receipt)).ok).toBe(false)
    expect(must(store.identity.binding(PROFILE_A))?.phase).toBe('rebinding')
    must(await draft.commit(token, receipt))
    expect((await draft.commit(token, receipt)).ok).toBe(false)
    expect(retry('another' as Id).ok).toBe(false)
    expect(must(store.identity.binding(PROFILE_A))).toMatchObject({ phase: 'active', epoch: '2', locator: CONFIRMED_LOCATOR })
    expect(must(store.commitsForGen(lease))).toHaveLength(1)
  })

  it('consumes confirmed fork and rebind plans in the receiving Store transaction', async () => {
    const root = join(base, 'owner')
    await installSource(root)
    const agent = 'agent-management' as Id
    const proofs = new LocalReferenceTable<PlanExecution>()
    const paths = take(await prepareProtectedStore({ root, store: 'store-new' as StoreId }))
    let abandoned: ProfileCommit | undefined
    let target = await openStore('store-new', paths.directory, paths.identityDirectory, proofs)
    let destination = CONFIRMED_LOCATOR
    const host = await startAuthorityTestHost({
      root, store: SOURCE_STORE, profileId: PROFILE_A, agent, anchor: ANCHOR_A,
      primaryRoot: join(base, 'primary'), endpointDirectory: join(base, 'ipc'),
      profileOperation: selection => selection === 'copy' ? {
        kind: 'fork', op: 'op-copy' as Id, ...(abandoned && { abandoned }), targetStore: target.store, targetLease: target.lease, targetProofs: proofs,
        targetProfile: 'new-profile' as Id, targetLocator: destination, targetAnchor: CONFIRMED_ANCHOR,
        targetRun: 'new-run' as Id, targetEpoch: '1' as U64,
      } : selection === 'move' ? {
        kind: 'rebind', op: 'op-move' as Id,
        continuity: {
          fromEpoch: '1' as U64, oldLocator: ANCHOR_A, oldAnchor: ANCHOR_A, newLocator: LOCATOR_A,
          newAnchor: sha256('new-anchor'), oldLocatorExited: true, exitProof: sha256('exit'), continuityProof: sha256('proof'),
        },
      } : undefined,
    })
    function take<T>(result: Result<T>): T {
      if (!result.ok) throw new Error(result.error.code + ' ' + result.error.message)
      return result.value
    }
    try {
      take(await host.register())
      take(await host.bindOrigin())
      const { facade, budget: b } = host
      const change = { kind: 'fork' as const, selection: 'copy' as Opaque }
      const stale = take(await facade.propose(change, b))
      const interaction = take(await facade.bindInteraction(stale.id, b))
      destination = sha256('changed')
      expect((await facade.approve(stale.id, interaction, b)).ok).toBe(false)
      const first = take(await facade.propose(change, b))
      const firstToken = take(await facade.approve(first.id, take(await facade.bindInteraction(first.id, b)), b))
      const failedRequest = 'fork-interrupted' as Id
      const db = new DatabaseSync(paths.database)
      try {
        db.exec("CREATE TRIGGER pause BEFORE INSERT ON commits BEGIN SELECT RAISE(ABORT,'pause'); END")
        expect((await facade.submit(first.id, firstToken, failedRequest, b)).ok).toBe(false)
      } finally { db.exec('DROP TRIGGER IF EXISTS pause'); db.close() }
      const reserved = take(target.store.identity.binding('new-profile' as Id))
      expect(reserved?.phase).toBe('reserved')
      await target.store.dispose()
      target = await openStore('store-new', paths.directory, paths.identityDirectory, proofs)
      expect(take(target.store.receipt(target.lease, agent, failedRequest))).toBeNull()
      expect(take(target.store.commitRecord(target.lease, failedRequest))).toBeNull()
      expect((await facade.submit(first.id, firstToken, failedRequest, b)).ok).toBe(false)
      abandoned = { actor: agent, request: failedRequest, digest: sha256('unrelated') }
      const wrong = take(await facade.propose(change, b))
      const wrongToken = take(await facade.approve(wrong.id, take(await facade.bindInteraction(wrong.id, b)), b))
      expect(await facade.submit(wrong.id, wrongToken, 'wrong' as Id, b)).toMatchObject({ error: { code: 'profile-copy-conflict' } })
      expect(take(target.store.identity.binding('new-profile' as Id))).toEqual(reserved)
      abandoned = { ...abandoned, digest: first.digest }
      for (const item of [change, { kind: 'rebind' as const, selection: 'move' as Opaque }]) {
        const plan = take(await facade.propose(item, b))
        const token = take(await facade.approve(plan.id, take(await facade.bindInteraction(plan.id, b)), b))
        const request = ('request-' + item.kind) as Id
        const receipt = take(await facade.submit(plan.id, token, request, b))
        if (item.kind === 'fork') {
          expect(take(target.store.receipt(target.lease, agent, request))).toEqual(receipt)
          expect(take(target.store.identity.binding('new-profile' as Id))).toMatchObject({ phase: 'active', locator: destination })
          expect(proofs.size).toBe(0)
        } else {
          expect(take(target.store.identity.binding(PROFILE_A))).toMatchObject({ phase: 'active', epoch: '2', locator: LOCATOR_A })
        }
        expect((await facade.submit(plan.id, token, 'replay' as Id, b)).ok).toBe(false)
      }
    } finally { await host.dispose() }
  })

  it('copies only eligible local grants with least privilege and carries no remote or runtime authority', async () => {
    const { identityDirectory, source, availability } = await setupSource()
    const target = await openStore('store-copy', join(base, 'copy'), identityDirectory)
    // A fresh Store starts at binding epoch 1, matching the first Profile binding epoch.
    expect(target.store.info(target.lease)).toMatchObject({ ok: true, value: { bindingEpoch: '1' } })
    const targetLocator = sha256('/profiles/copy')
    const targetAnchor = sha256('/anchors/copy')
    const result = await copyProfile({
      op: 'op-copy-1' as Id,
      profile: PROFILE_A,
      sourceStore: source.store,
      sourceLease: source.lease,
      sourceBudget: budget(),
      targetStore: target.store,
      targetLease: target.lease,
      targetBudget: budget(),
      targetProfile: 'profile-b' as Id,
      targetLocator,
      targetAnchor,
      targetRun: 'run-copy' as Id,
      targetEpoch: '1' as U64,
      availability,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const outcome = result.value
    expect(outcome).toMatchObject({
      confirmed: false,
      accessDowngraded: true,
      sourceStore: SOURCE_STORE,
      skippedRemoteGrants: 1,
      profile: { id: 'profile-b', store: 'store-copy', bindingEpoch: '1', anchor: targetAnchor, run: 'run-copy' },
      binding: {
        profile: 'profile-b',
        locator: targetLocator,
        anchor: targetAnchor,
        store: 'store-copy',
        epoch: '1',
        phase: 'active',
        sourceStore: SOURCE_STORE,
        operation: 'op-copy-1',
      },
    })
    expect(outcome.copied.map(member => [member.memberId, member.sourceAccess, member.access])).toEqual([
      ['m-keep', 'read-only', 'read-only'],
      ['m-write', 'read-write', 'read-only'],
      ['m-inherit', 'inherit', 'read-only'],
    ])
    expect(outcome.skipped.map(member => [member.memberId, member.reason])).toEqual([
      ['m-missing', 'missing'],
      ['m-redirected', 'redirected'],
      ['m-legacy', 'legacy-unconfirmed'],
    ])

    const targetSnapshot = target.store.snapshot(target.lease)
    expect(targetSnapshot.ok).toBe(true)
    if (!targetSnapshot.ok) return
    expect(targetSnapshot.value.remoteGrants).toEqual([])
    expect(targetSnapshot.value.hostRuns).toEqual([])
    expect(targetSnapshot.value.workspaces.map(row => [row.key.primarySpelling, row.legacyChecked])).toEqual([[PRIMARY, true]])
    expect(targetSnapshot.value.aggregates).toHaveLength(3)
    for (const aggregate of targetSnapshot.value.aggregates) {
      expect(aggregate.aggregate.grant.access).toBe('read-only')
      expect(aggregate.aggregate.root.anchor.kind).toBe('verified')
      expect(aggregate.proofKind).toBe('apfs-fileid')
      expect(aggregate.physical).not.toBeNull()
      expect(aggregate.aggregate.grant.incarnation).toMatch(/^copy-grant-[0-9a-f]{32}$/)
      expect(aggregate.aggregate.root.ref).toMatch(/^copy-root-[0-9a-f]{32}$/)
    }
    const kept = targetSnapshot.value.aggregates.find(aggregate => aggregate.aggregate.membership.memberId === ('m-keep' as Id))!
    expect(kept.aggregate.membership).toMatchObject({ spelling: '/data/keep', alias: 'Keep', aliasId: 'keep-root', skillsEnabled: true, addedAt: '2026-01-01T00:00:00.000Z' })
    const targetMeta = target.store.info(target.lease)
    expect(targetMeta.ok).toBe(true)
    if (targetMeta.ok) expect(targetMeta.value.bindingEpoch).toBe('1')

    // The source Profile, its grants and its active binding are untouched.
    const sourceBinding = source.store.identity.binding(PROFILE_A)
    expect(sourceBinding.ok).toBe(true)
    if (sourceBinding.ok) expect(sourceBinding.value).toMatchObject({ phase: 'active', epoch: '1', locator: LOCATOR_A, store: SOURCE_STORE })
    const sourceSnapshot = source.store.snapshot(source.lease)
    expect(sourceSnapshot.ok).toBe(true)
    if (sourceSnapshot.ok) {
      expect(sourceSnapshot.value.aggregates).toHaveLength(6)
      expect(sourceSnapshot.value.remoteGrants).toHaveLength(1)
    }
  })

  it('refuses a duplicate Profile, Store, locator or anchor reservation and copies never share a Store', async () => {
    const { identityDirectory, source, availability } = await setupSource()
    const target = await openStore('store-copy', join(base, 'copy'), identityDirectory)
    const copyOnce = (over: Partial<Parameters<typeof copyProfile>[0]> = {}) => copyProfile({
      op: 'op-copy-1' as Id,
      profile: PROFILE_A,
      sourceStore: source.store,
      sourceLease: source.lease,
      sourceBudget: budget(),
      targetStore: target.store,
      targetLease: target.lease,
      targetBudget: budget(),
      targetProfile: 'profile-b' as Id,
      targetLocator: sha256('/profiles/copy'),
      targetAnchor: sha256('/anchors/copy'),
      targetRun: 'run-copy' as Id,
      targetEpoch: '1' as U64,
      availability,
      ...over,
    })
    for (const invalid of [
      { op: '' as Id }, { profile: '' as Id }, { targetProfile: '' as Id }, { targetRun: '' as Id },
      { targetLocator: 'short' as Hash }, { targetAnchor: 'short' as Hash }, { targetEpoch: '0' as U64 },
    ]) expect(await copyOnce(invalid)).toMatchObject({ error: { code: 'invalid-profile-operation' } })
    expect(await copyOnce({ targetProfile: PROFILE_A })).toMatchObject({ error: { code: 'profile-copy-conflict' } })
    expect(must(target.store.identity.bindingsForStore(target.store.store))).toEqual([])
    expect(must(target.store.info(target.lease)).rev).toBe('0')
    expect((await copyOnce()).ok).toBe(true)

    // Same target Profile already active: refused without touching the rows.
    const duplicateProfile = await copyOnce({ op: 'op-copy-2' as Id, targetLocator: sha256('/profiles/copy-2'), targetAnchor: sha256('/anchors/copy-2') })
    expect(duplicateProfile.ok).toBe(false)
    if (!duplicateProfile.ok) expect(duplicateProfile.error.code).toBe('profile-copy-conflict')

    // Target Store already bound to another Profile: refused.
    const occupiedStore = await copyOnce({
      op: 'op-copy-3' as Id,
      targetProfile: 'profile-c' as Id,
      targetLocator: sha256('/profiles/copy-3'),
      targetAnchor: sha256('/anchors/copy-3'),
    })
    expect(occupiedStore.ok).toBe(false)
    if (!occupiedStore.ok) expect(occupiedStore.error.code).toBe('profile-copy-conflict')

    // A locator already bound to another Profile is refused by the identity index.
    const freshTarget = await openStore('store-copy-locator', join(base, 'copy-locator'), identityDirectory)
    const duplicateLocator = await copyOnce({
      op: 'op-copy-4' as Id,
      targetStore: freshTarget.store,
      targetLease: freshTarget.lease,
      targetProfile: 'profile-d' as Id,
      targetLocator: sha256('/profiles/copy'),
      targetAnchor: sha256('/anchors/copy-d'),
    })
    expect(duplicateLocator.ok).toBe(false)
    if (!duplicateLocator.ok) expect(duplicateLocator.error.code).toBe('profile-copy-conflict')
    const freshSnapshot = freshTarget.store.snapshot(freshTarget.lease)
    expect(freshSnapshot.ok).toBe(true)
    if (freshSnapshot.ok) {
      expect(freshSnapshot.value.workspaces).toEqual([])
      expect(freshSnapshot.value.aggregates).toEqual([])
    }
    expect(freshTarget.store.identity.binding('profile-d' as Id)).toMatchObject({ ok: true, value: null })

    // A copy may never reuse the source Store as a duplicate authority core.
    const sameStore = await copyProfile({
      op: 'op-copy-5' as Id,
      profile: PROFILE_A,
      sourceStore: source.store,
      sourceLease: source.lease,
      sourceBudget: budget(),
      targetStore: source.store,
      targetLease: source.lease,
      targetBudget: budget(),
      targetProfile: 'profile-e' as Id,
      targetLocator: sha256('/profiles/copy-e'),
      targetAnchor: sha256('/anchors/copy-e'),
      targetRun: 'run-copy-e' as Id,
      targetEpoch: '1' as U64,
      availability,
    })
    expect(sameStore.ok).toBe(false)
    if (!sameStore.ok) expect(sameStore.error.code).toBe('profile-copy-conflict')

    // Unknown source Profile and an unsealed source migration are refused.
    const missing = await copyOnce({ op: 'op-copy-6' as Id, profile: 'profile-missing' as Id })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('profile-not-found')
    const pendingMigration = await copyOnce({
      op: 'op-copy-7' as Id,
      targetProfile: 'profile-f' as Id,
      targetLocator: sha256('/profiles/copy-f'),
      targetAnchor: sha256('/anchors/copy-f'),
      sourceMigration: { op: 'op-mig' as Id, sourceDigest: sha256('legacy'), sourceRev: null, stage: 'pending', cursor: null, evidenceDigest: null },
    })
    expect(pendingMigration.ok).toBe(false)
    if (!pendingMigration.ok) expect(pendingMigration.error.code).toBe('migration-pending')
  })

  it('denies invalid or reused copy identities without reserving a target', async () => {
    const { source, availability } = await setupSource()
    const input = {
      profile: PROFILE_A, sourceStore: source.store, sourceLease: source.lease, availability,
      targetProfile: 'profile-c' as Id, targetStore: 'store-confirmed' as StoreId,
      targetLocator: CONFIRMED_LOCATOR, targetAnchor: CONFIRMED_ANCHOR,
    }
    for (const key of ['profile', 'targetProfile', 'targetStore', 'targetLocator', 'targetAnchor']) {
      expect(planProfileCopy({ ...input, [key]: '' })).toMatchObject({ ok: false, error: { code: 'invalid-profile-operation' } })
    }
    for (const reused of [{ targetProfile: PROFILE_A }, { targetStore: SOURCE_STORE }]) {
      expect(planProfileCopy({ ...input, ...reused })).toMatchObject({ ok: false, error: { code: 'profile-copy-conflict' } })
    }
    expect(planProfileCopy({ ...input, profile: 'missing' as Id })).toMatchObject({ ok: false, error: { code: 'profile-not-found' } })
    expect(source.store.identity.binding(input.targetProfile)).toEqual({ ok: true, value: null })
    await source.lease.dispose()
    expect(planProfileCopy(input)).toMatchObject({ ok: false, error: { code: 'lease-lost' } })
  })

  it('refuses malformed fork requests without mutating the target database or index', async () => {
    const { source, identityDirectory, availability } = await setupSource()
    const target = await openStore('fork', join(base, 'fork'), identityDirectory)
    const input = {
      op: 'fork-op' as Id, profile: PROFILE_A,
      sourceStore: source.store, sourceLease: source.lease, sourceBudget: budget(),
      targetStore: target.store, targetLease: target.lease, targetBudget: budget(),
      targetProfile: 'fork-profile' as Id, targetRun: 'fork-run' as Id, targetEpoch: '1' as U64,
      targetLocator: CONFIRMED_LOCATOR, targetAnchor: CONFIRMED_ANCHOR, availability,
    }
    for (const key of ['op', 'profile', 'targetProfile', 'targetLocator', 'targetAnchor', 'targetRun', 'targetEpoch']) {
      expect(await copyProfile({ ...input, [key]: '' })).toMatchObject({ error: { code: 'invalid-profile-operation' } })
    }
    for (const conflict of [{ targetProfile: PROFILE_A }, { targetStore: source.store }]) {
      expect(await copyProfile({ ...input, ...conflict })).toMatchObject({ error: { code: 'profile-copy-conflict' } })
    }
    expect(await copyProfile({ ...input, profile: 'unknown' as Id })).toMatchObject({ error: { code: 'profile-not-found' } })
    const confirmation = { plan: 'fork-plan' as Id, token: 'test-confirmation', sourceRev: '0' as U64, selectionDigest: sha256('test') }
    for (const patch of [{ plan: '' as Id }, { token: '' }, { selectionDigest: '' as Hash }]) {
      expect(await copyProfile({ ...input, confirmation: { ...confirmation, ...patch } })).toMatchObject({
        error: { code: 'selectionDigest' in patch ? 'confirmation-invalid' : 'confirmation-required' },
      })
    }
    const binding = source.store.identity.binding(PROFILE_A)
    if (!binding.ok || !binding.value) throw new Error('missing source binding')
    const live = { binding: binding.value, profile: PROFILE_A, store: SOURCE_STORE, epoch: binding.value.epoch }
    for (const patch of [{ profile: input.targetProfile }, { store: target.store.store }]) {
      expect(verifyProfileBinding({ ...live, ...patch })).toMatchObject({ error: { code: 'profile-mismatch' } })
    }
    for (const phase of ['reserved', 'retired'] as const) {
      expect(verifyProfileBinding({ ...live, binding: { ...binding.value, phase } }))
        .toMatchObject({ error: { code: phase === 'reserved' ? 'binding-stale' : 'binding-retired' } })
    }
    await source.lease.dispose()
    expect(await copyProfile(input)).toMatchObject({ error: { code: 'lease-lost' } })
    expect(target.store.identity.binding(input.targetProfile)).toEqual({ ok: true, value: null })
    expect(target.store.snapshot(target.lease)).toMatchObject({ ok: true, value: { aggregates: [], remoteGrants: [] } })
  })

  it.each(['foreign', 'unchecked', 'epoch', 'partial', 'extra', 'remote', 'digest'])(
    'refuses to resume a fork into a mismatched target (%s)', async fault => {
      const { source, identityDirectory, availability } = await setupSource()
      const target = await openStore('interrupted', join(base, 'interrupted'), identityDirectory)
      const key = { store: target.store.store, primarySpelling: fault === 'foreign' ? '/foreign' : PRIMARY }
      must(await target.store.mutate(target.lease, target.gen, tx => {
        tx.ensureWorkspace(key)
        if (fault !== 'unchecked') tx.setLegacyChecked(key, true)
        if (fault === 'extra') tx.ensureWorkspace({ ...key, primarySpelling: '/extra' })
        return ok(null)
      }, budget()))
      if (fault === 'remote') await seedRemoteGrant(target)
      if (fault === 'digest') {
        for (const position of [0, 1, 2]) await seedMember(target, {
          memberId: 'foreign-' + position, spelling: '/other/' + position, access: 'read-only', position,
        })
      }
      const before = must(target.store.snapshot(target.lease))
      const input = {
        op: 'resume' as Id, profile: PROFILE_A, sourceStore: source.store, sourceLease: source.lease,
        sourceBudget: budget(), targetStore: target.store, targetLease: target.lease, targetBudget: budget(),
        targetProfile: 'copy' as Id, targetRun: 'run' as Id, targetEpoch: (fault === 'epoch' ? '2' : '1') as U64,
        targetLocator: CONFIRMED_LOCATOR, targetAnchor: CONFIRMED_ANCHOR, availability,
      }
      const result = await copyProfile(input)
      expect(result).toMatchObject({ error: { code: fault === 'epoch' ? 'binding-stale' : 'profile-copy-conflict' } })
      expect(must(target.store.snapshot(target.lease))).toEqual(before)
      expect(must(target.store.identity.binding(input.targetProfile))?.phase).not.toBe('active')
    },
  )

  it('requires a confirmation bound to the source revision and selection to preserve write access', async () => {
    const { identityDirectory, source, availability } = await setupSource()
    const plan = planProfileCopy({
      profile: PROFILE_A,
      sourceStore: source.store,
      sourceLease: source.lease,
      targetProfile: 'profile-c' as Id,
      targetStore: 'store-confirmed' as StoreId,
      targetLocator: CONFIRMED_LOCATOR,
      targetAnchor: CONFIRMED_ANCHOR,
      availability,
    })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.value.sourceRevision).toBe('0')
    expect(plan.value.selected.map(member => [member.memberId, member.access])).toEqual([
      ['m-inherit', 'inherit'],
      ['m-keep', 'read-only'],
      ['m-write', 'read-write'],
    ])
    expect(plan.value.skipped).toHaveLength(3)
    expect(plan.value.skippedRemoteGrants).toBe(1)
    expect(plan.value.selectionDigest).toMatch(/^[0-9a-f]{64}$/)

    const target = await openStore('store-confirmed', join(base, 'confirmed'), identityDirectory)
    const copy = (confirmation: ProfileCopyConfirmation) => copyProfile({
      op: 'op-copy-confirmed' as Id,
      profile: PROFILE_A,
      sourceStore: source.store,
      sourceLease: source.lease,
      sourceBudget: budget(),
      targetStore: target.store,
      targetLease: target.lease,
      targetBudget: budget(),
      targetProfile: 'profile-c' as Id,
      targetLocator: CONFIRMED_LOCATOR,
      targetAnchor: CONFIRMED_ANCHOR,
      targetRun: 'run-confirmed' as Id,
      targetEpoch: '1' as U64,
      availability,
      confirmation,
    })
    const baseConfirmation: ProfileCopyConfirmation = {
      plan: 'plan-copy-confirmed' as Id,
      token: 'copy-confirmation-secret',
      sourceRev: plan.value.sourceRevision,
      selectionDigest: plan.value.selectionDigest,
    }
    const wrongSelection = await copy({ ...baseConfirmation, selectionDigest: '0'.repeat(64) as Hash })
    expect(wrongSelection.ok).toBe(false)
    if (!wrongSelection.ok) expect(wrongSelection.error.code).toBe('confirmation-invalid')
    const stale = await copy({ ...baseConfirmation, sourceRev: '9' as U64 })
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.error.code).toBe('profile-copy-stale')
    expect((await target.store.snapshot(target.lease)).ok).toBe(true)

    const confirmed = await copy(baseConfirmation)
    expect(confirmed.ok).toBe(true)
    if (!confirmed.ok) return
    expect(confirmed.value).toMatchObject({ confirmed: true, accessDowngraded: false, selectionDigest: plan.value.selectionDigest })
    expect(confirmed.value.copied.map(member => [member.memberId, member.sourceAccess, member.access])).toEqual([
      ['m-keep', 'read-only', 'read-only'],
      ['m-write', 'read-write', 'read-write'],
      ['m-inherit', 'inherit', 'inherit'],
    ])
    const targetSnapshot = target.store.snapshot(target.lease)
    expect(targetSnapshot.ok).toBe(true)
    if (targetSnapshot.ok) {
      const access = new Map(targetSnapshot.value.aggregates.map(aggregate => [aggregate.aggregate.membership.memberId, aggregate.aggregate.grant.access] as const))
      expect(access.get('m-write' as Id)).toBe('read-write')
      expect(access.get('m-inherit' as Id)).toBe('inherit')
      expect(access.get('m-keep' as Id)).toBe('read-only')
    }
  })
})

describe('Profile rename and rebind on real identity.sqlite and Store', () => {
  it('recovers a confirmed rename after Index publication fails without replaying the Store commit', async () => {
    function take<T>(result: Result<T>): T {
      if (!result.ok) throw new Error(result.error.code + ' ' + result.error.message)
      return result.value
    }
    const root = join(base, 'owner')
    await installSource(root)
    const agent = 'agent-management' as Id
    const request = 'rename-request' as Id
    const other = 'other-profile' as Id
    const paths = take(await prepareProtectedStore({ root, store: SOURCE_STORE }))
    const extra = take(await prepareProtectedStore({ root, store: 'other-store' as StoreId }))
    const target = await openStore('other-store', extra.directory, extra.identityDirectory)
    const occupied = take(target.store.identity.bind({
      profile: other, store: target.store.store, epoch: '1' as U64, operation: null, phase: 'active',
      sourceStore: null, locator: LOCATOR_A, anchor: CONFIRMED_ANCHOR,
    }))
    const continuity = {
      fromEpoch: '1' as U64, oldLocator: ANCHOR_A, oldAnchor: ANCHOR_A, newLocator: LOCATOR_A, newAnchor: ANCHOR_A,
      oldLocatorExited: true as const, exitProof: sha256('exit'), continuityProof: sha256('continuous'),
    }
    const operation = { kind: 'rename' as const, op: 'rename-operation' as Id, continuity }
    const host = await startAuthorityTestHost({
      root, store: SOURCE_STORE, profileId: PROFILE_A, agent, anchor: ANCHOR_A, primaryRoot: join(base, 'primary'),
      endpointDirectory: join(base, 'ipc'), profileOperation: () => operation,
    })
    try {
      take(await host.register())
      take(await host.bindOrigin())
      const { facade, budget: b } = host
      const plan = take(await facade.propose({ kind: 'rebind', selection: 'rename' as Opaque }, b))
      const token = take(await facade.approve(plan.id, take(await facade.bindInteraction(plan.id, b)), b))
      expect(await facade.submit(plan.id, token, request, b)).toMatchObject({ ok: false, error: { code: 'outcome-unknown' } })
      expect(await facade.management(host.origin, b)).toMatchObject({ error: { code: 'binding-stale' } })
      expect(take(target.store.identity.binding(PROFILE_A))).toMatchObject({ phase: 'rebinding', epoch: '1' })
    } finally { await host.dispose() }
    take(target.store.identity.update({ ...occupied, locator: sha256('released') }))
    await target.store.dispose()
    const { store, lease } = await openStore(SOURCE_STORE, paths.directory, paths.identityDirectory)
    const original = take(store.receipt(lease, agent, request))
    expect(original).not.toBeNull()
    const resume = (op = operation, id = request) => recoverProfilePublication(op, PROFILE_A, store, lease, agent, id)
    expect((await resume(operation, 'unknown-request' as Id)).ok).toBe(false)
    for (const altered of [{ newLocator: CONFIRMED_LOCATOR }, { exitProof: sha256('other') }, { continuityProof: sha256('other') }]) {
      expect((await resume({ ...operation, continuity: { ...continuity, ...altered } })).ok).toBe(false)
      expect(take(store.identity.binding(PROFILE_A))).toMatchObject({ phase: 'rebinding', epoch: '1' })
    }
    const reserved = take(store.identity.binding(PROFILE_A))
    if (!reserved) throw new Error('missing reservation')
    expect(take(await resume())).toEqual(original)
    expect(take(store.identity.binding(PROFILE_A))).toMatchObject({ phase: 'active', epoch: '2', locator: LOCATOR_A, operation: operation.op })
    expect(take(await resume())).toEqual(original)
    expect((await resume({ ...operation, continuity: { ...continuity, exitProof: sha256('other') } })).ok).toBe(false)
    expect(store.identity.update({ ...reserved, phase: 'active', epoch: '2' as U64 }, reserved))
      .toMatchObject({ ok: false, error: { code: 'identity-conflict' } })
    expect(take(store.commitsForGen(lease))).toHaveLength(1)
  })

  it('renames the locator by advancing the binding epoch and rejects the retired epoch', async () => {
    const { source } = await setupSource()
    const newLocator = sha256('/profiles/source-renamed')
    const plan = renamePlan({
      plan: 'plan-rename-1' as Id,
      fromEpoch: '1' as U64,
      oldLocator: LOCATOR_A,
      newLocator,
      oldAnchor: ANCHOR_A,
      newAnchor: ANCHOR_A,
    })
    const renamed = await renameProfile({
      profile: PROFILE_A,
      op: 'op-rename-1' as Id,
      store: source.store,
      lease: source.lease,
      budget: budget(),
      newLocator,
      plan,
    })
    expect(renamed.ok).toBe(true)
    if (!renamed.ok) return
    expect(renamed.value).toMatchObject({
      kind: 'rename',
      idempotent: false,
      retiredEpoch: '1',
      newEpoch: '2',
      previous: { locator: LOCATOR_A, anchor: ANCHOR_A, epoch: '1' },
      binding: {
        profile: PROFILE_A,
        locator: newLocator,
        anchor: ANCHOR_A,
        store: SOURCE_STORE,
        epoch: '2',
        phase: 'active',
        operation: 'op-rename-1',
      },
      evidence: { plan: 'plan-rename-1', oldLocator: LOCATOR_A, newLocator, oldAnchor: ANCHOR_A, newAnchor: ANCHOR_A },
    })
    expect(renamed.value.evidence.tokenDigest).toBe(sha256('rebind-confirmation-secret'))
    const meta = source.store.info(source.lease)
    expect(meta.ok).toBe(true)
    if (meta.ok) expect(meta.value.bindingEpoch).toBe('2')

    // Old-epoch requests fail binding-stale; the new epoch is accepted.
    const oldEpoch = verifyProfileBinding({ binding: renamed.value.binding, profile: PROFILE_A, store: SOURCE_STORE, epoch: '1' as U64 })
    expect(oldEpoch.ok).toBe(false)
    if (!oldEpoch.ok) expect(oldEpoch.error.code).toBe('binding-stale')
    const newEpoch = verifyProfileBinding({ binding: renamed.value.binding, profile: PROFILE_A, store: SOURCE_STORE, epoch: '2' as U64 })
    expect(newEpoch.ok).toBe(true)

    // Repeating the same operation is idempotent; a different operation with the stale plan is refused.
    const replay = await renameProfile({
      profile: PROFILE_A,
      op: 'op-rename-1' as Id,
      store: source.store,
      lease: source.lease,
      budget: budget(),
      newLocator,
      plan,
    })
    expect(replay.ok).toBe(true)
    if (replay.ok) expect(replay.value).toMatchObject({ idempotent: true, newEpoch: '2' })
    const stalePlan = await renameProfile({
      profile: PROFILE_A,
      op: 'op-rename-2' as Id,
      store: source.store,
      lease: source.lease,
      budget: budget(),
      newLocator,
      plan,
    })
    expect(stalePlan.ok).toBe(false)
    if (!stalePlan.ok) expect(stalePlan.error.code).toBe('profile-rebind-plan-invalid')
    expect(source.store.info(source.lease)).toMatchObject({ ok: true, value: { bindingEpoch: '2' } })
    // Rename never changes the Store grants.
    const snapshot = source.store.snapshot(source.lease)
    expect(snapshot.ok).toBe(true)
    if (snapshot.ok) expect(snapshot.value.aggregates).toHaveLength(6)
  })

  it('requires an explicit exit and continuity plan before renaming', async () => {
    const { source } = await setupSource()
    const newLocator = sha256('/profiles/source-renamed')
    const basePlan = renamePlan({
      plan: 'plan-rename-exit' as Id,
      fromEpoch: '1' as U64,
      oldLocator: LOCATOR_A,
      newLocator,
      oldAnchor: ANCHOR_A,
      newAnchor: ANCHOR_A,
    })
    const attempt = { profile: PROFILE_A, op: 'rename-invalid' as Id, store: source.store,
      lease: source.lease, budget: budget(), newLocator, plan: basePlan }
    for (const invalid of [{ profile: '' as Id }, { op: '' as Id }, { newLocator: 'short' as Hash }]) {
      expect(await renameProfile({ ...attempt, ...invalid })).toMatchObject({ error: { code: 'invalid-profile-operation' } })
    }
    expect(await renameProfile({ ...attempt, profile: 'missing' as Id })).toMatchObject({ error: { code: 'profile-not-found' } })
    for (const patch of [{ token: '' }, { plan: '' as Id }, { fromEpoch: '01' as U64 },
      { oldAnchor: '' as Hash }, { continuityProof: '' as Hash }]) {
      expect(await renameProfile({ ...attempt, plan: { ...basePlan, ...patch } })).toMatchObject({
        error: { code: 'token' in patch || 'plan' in patch ? 'profile-rebind-plan-required' : 'profile-rebind-plan-invalid' },
      })
    }
    const unchanged = { ...attempt, newLocator: LOCATOR_A, plan: { ...basePlan, newLocator: LOCATOR_A } }
    for (const invalid of [unchanged, { ...attempt, newLocator: LOCATOR_A }]) {
      expect(await renameProfile(invalid)).toMatchObject({ error: { code: 'profile-rebind-plan-invalid' } })
    }
    expect(await rebindProfile({ ...attempt, newAnchor: '' as Hash })).toMatchObject({ error: { code: 'invalid-profile-operation' } })
    for (const invalid of [{ ...attempt, newAnchor: CONFIRMED_ANCHOR }, { ...unchanged, newAnchor: ANCHOR_A }]) {
      expect(await rebindProfile(invalid)).toMatchObject({ error: { code: 'profile-rebind-plan-invalid' } })
    }
    expect(must(source.store.identity.binding(PROFILE_A))).toMatchObject({ phase: 'active', epoch: '1', locator: LOCATOR_A })
    const exitless = { ...basePlan }
    const mutableExit = exitless as { oldLocatorExited: boolean }
    mutableExit.oldLocatorExited = false
    const noExit = await renameProfile({
      profile: PROFILE_A,
      op: 'op-rename-exit' as Id,
      store: source.store,
      lease: source.lease,
      budget: budget(),
      newLocator,
      plan: exitless,
    })
    expect(noExit.ok).toBe(false)
    if (!noExit.ok) expect(noExit.error.code).toBe('profile-rebind-plan-invalid')
    const wrongBinding = await renameProfile({
      profile: PROFILE_A,
      op: 'op-rename-exit' as Id,
      store: source.store,
      lease: source.lease,
      budget: budget(),
      newLocator,
      plan: { ...basePlan, oldLocator: sha256('/profiles/other') },
    })
    expect(wrongBinding.ok).toBe(false)
    if (!wrongBinding.ok) expect(wrongBinding.error.code).toBe('profile-rebind-plan-invalid')
    const changedAnchorInRename = await renameProfile({
      profile: PROFILE_A,
      op: 'op-rename-exit' as Id,
      store: source.store,
      lease: source.lease,
      budget: budget(),
      newLocator,
      plan: { ...basePlan, newAnchor: sha256('/anchors/changed') },
    })
    expect(changedAnchorInRename.ok).toBe(false)
    if (!changedAnchorInRename.ok) expect(changedAnchorInRename.error.code).toBe('profile-rebind-plan-invalid')
    // Nothing moved: the old epoch is still active and the Store epoch unchanged.
    expect(source.store.info(source.lease)).toMatchObject({ ok: true, value: { bindingEpoch: '1' } })
    const binding = source.store.identity.binding(PROFILE_A)
    expect(binding).toMatchObject({ ok: true, value: { phase: 'active', epoch: '1', locator: LOCATOR_A } })
    expect(verifyProfileBinding({ binding: binding.ok ? binding.value : null, profile: PROFILE_A, store: SOURCE_STORE, epoch: '1' as U64 }).ok).toBe(true)
  })

  it('rebinds the anchor, retires the old epoch and converges an interrupted rebinding', async () => {
    const { source } = await setupSource()
    const movedLocator = sha256('/profiles/moved')
    const movedAnchor = sha256('/anchors/moved')
    const firstPlan = renamePlan({
      plan: 'plan-rebind-1' as Id,
      fromEpoch: '1' as U64,
      oldLocator: LOCATOR_A,
      newLocator: movedLocator,
      oldAnchor: ANCHOR_A,
      newAnchor: movedAnchor,
    })
    const rebound = await rebindProfile({
      profile: PROFILE_A,
      op: 'op-rebind-1' as Id,
      store: source.store,
      lease: source.lease,
      budget: budget(),
      newLocator: movedLocator,
      newAnchor: movedAnchor,
      plan: firstPlan,
    })
    expect(rebound.ok).toBe(true)
    if (!rebound.ok) return
    expect(rebound.value).toMatchObject({
      kind: 'rebind',
      idempotent: false,
      retiredEpoch: '1',
      newEpoch: '2',
      binding: { locator: movedLocator, anchor: movedAnchor, epoch: '2', phase: 'active', operation: 'op-rebind-1' },
    })
    const oldEpoch = verifyProfileBinding({ binding: rebound.value.binding, profile: PROFILE_A, store: SOURCE_STORE, epoch: '1' as U64 })
    expect(oldEpoch.ok).toBe(false)
    if (!oldEpoch.ok) expect(oldEpoch.error.code).toBe('binding-stale')

    // Simulate a crash after the Index moved to rebinding and before the Store epoch advanced.
    const secondLocator = sha256('/profiles/moved-2')
    const secondAnchor = sha256('/anchors/moved-2')
    const op2 = 'op-rebind-resume' as Id
    const secondPlan = renamePlan({
      plan: 'plan-rebind-2' as Id,
      fromEpoch: '2' as U64,
      oldLocator: movedLocator,
      newLocator: secondLocator,
      oldAnchor: movedAnchor,
      newAnchor: secondAnchor,
    })
    const attempt = {
      profile: PROFILE_A, op: op2, store: source.store, lease: source.lease,
      newLocator: secondLocator, newAnchor: secondAnchor, plan: secondPlan,
    }
    const stopped = await rebindProfile({ ...attempt, budget: { ...budget(), deadlineMonoMs: 0 } })
    expect(stopped.ok).toBe(false)
    const reserved = source.store.identity.binding(PROFILE_A)
    expect(reserved).toMatchObject({ ok: true, value: { phase: 'rebinding' } })
    if (!reserved.ok || !reserved.value) throw new Error('missing reservation')
    const interrupted = verifyProfileBinding({ binding: reserved.value, profile: PROFILE_A, store: SOURCE_STORE, epoch: '2' as U64 })
    expect(interrupted.ok).toBe(false)
    if (!interrupted.ok) expect(interrupted.error.code).toBe('binding-stale')
    expect(await rebindProfile({ ...attempt, budget: budget(), plan: { ...secondPlan, exitProof: sha256('other') } }))
      .toMatchObject({ ok: false, error: { code: 'profile-rebind-in-progress' } })

    const otherOperation = await rebindProfile({
      profile: PROFILE_A,
      op: 'op-rebind-other' as Id,
      store: source.store,
      lease: source.lease,
      budget: budget(),
      newLocator: secondLocator,
      newAnchor: secondAnchor,
      plan: secondPlan,
    })
    expect(otherOperation.ok).toBe(false)
    if (!otherOperation.ok) expect(otherOperation.error.code).toBe('profile-rebind-in-progress')
    const resumed = await rebindProfile({
      profile: PROFILE_A,
      op: op2,
      store: source.store,
      lease: source.lease,
      budget: budget(),
      newLocator: secondLocator,
      newAnchor: secondAnchor,
      plan: secondPlan,
    })
    expect(resumed.ok).toBe(true)
    if (!resumed.ok) return
    expect(resumed.value).toMatchObject({
      idempotent: false,
      newEpoch: '3',
      binding: { locator: secondLocator, anchor: secondAnchor, epoch: '3', phase: 'active', operation: 'op-rebind-resume' },
    })
    expect(source.store.info(source.lease)).toMatchObject({ ok: true, value: { bindingEpoch: '3' } })
    // The retired epoch 2 is rejected; epoch 3 is accepted.
    const retired = verifyProfileBinding({ binding: resumed.value.binding, profile: PROFILE_A, store: SOURCE_STORE, epoch: '2' as U64 })
    expect(retired.ok).toBe(false)
    if (!retired.ok) expect(retired.error.code).toBe('binding-stale')
    expect(verifyProfileBinding({ binding: resumed.value.binding, profile: PROFILE_A, store: SOURCE_STORE, epoch: '3' as U64 }).ok).toBe(true)
  })

  it('refuses a rebind to a locator already bound to another Profile and stays fail-closed', async () => {
    const { identityDirectory, source, availability } = await setupSource()
    const target = await openStore('store-other', join(base, 'other'), identityDirectory)
    const otherLocator = sha256('/profiles/other')
    const otherAnchor = sha256('/anchors/other')
    const copied = await copyProfile({
      op: 'op-copy-other' as Id,
      profile: PROFILE_A,
      sourceStore: source.store,
      sourceLease: source.lease,
      sourceBudget: budget(),
      targetStore: target.store,
      targetLease: target.lease,
      targetBudget: budget(),
      targetProfile: 'profile-other' as Id,
      targetLocator: otherLocator,
      targetAnchor: otherAnchor,
      targetRun: 'run-other' as Id,
      targetEpoch: '1' as U64,
      availability,
    })
    expect(copied.ok).toBe(true)

    const plan = renamePlan({
      plan: 'plan-rebind-conflict' as Id,
      fromEpoch: '1' as U64,
      oldLocator: LOCATOR_A,
      newLocator: otherLocator,
      oldAnchor: ANCHOR_A,
      newAnchor: sha256('/anchors/other-copy'),
    })
    const conflict = await rebindProfile({
      profile: PROFILE_A,
      op: 'op-rebind-conflict' as Id,
      store: source.store,
      lease: source.lease,
      budget: budget(),
      newLocator: otherLocator,
      newAnchor: sha256('/anchors/other-copy'),
      plan,
    })
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) expect(conflict.error.code).toBe('profile-rebind-conflict')
    // The binding remains rebinding (old connections retired) and the new epoch is not published.
    const binding = source.store.identity.binding(PROFILE_A)
    expect(binding).toMatchObject({ ok: true, value: { phase: 'rebinding', operation: expect.stringMatching(/^[a-f0-9]{64}$/u), locator: LOCATOR_A, epoch: '1' } })
    if (binding.ok && binding.value !== null) {
      const old = verifyProfileBinding({ binding: binding.value, profile: PROFILE_A, store: SOURCE_STORE, epoch: '1' as U64 })
      expect(old.ok).toBe(false)
      if (!old.ok) expect(old.error.code).toBe('binding-stale')
    }
    expect(source.store.info(source.lease)).toMatchObject({ ok: true, value: { bindingEpoch: '2' } })
  })
})
