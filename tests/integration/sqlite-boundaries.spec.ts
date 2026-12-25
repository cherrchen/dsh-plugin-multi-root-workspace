/** Real SQLite fault boundaries. All schema faults affect only disposable fixture databases. */
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, existsSync, linkSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fail, ok, type Result, type PlanEffect, type RegistryTransaction } from '../../packages/application/src/ports.ts'
import {
  configureConnectionPragmas, ensurePrivateDatabaseFile, ensurePrivateDirectory, openPrivateDatabase, openSqliteIdentityIndex,
  readConnectionState, verifyDatabaseGroup, verifyPrivateDirectory, verifyPrivateFile,
  type OpenPrivateDatabaseOptions,
} from '../../packages/adapters/src/sqlite/identity.ts'
import {
  SQLITE_IDENTITY_APPLICATION_ID, SQLITE_IDENTITY_DDL, SQLITE_IDENTITY_DDL_FINGERPRINT,
  SQLITE_IDENTITY_SCHEMA_ROWS, SQLITE_SCHEMA_VERSION,
} from '../../packages/adapters/src/sqlite/schema.ts'
import {
  asHash, asId, asStoreId, asU64, createSqliteFixture, makeIdentityBinding, makeKey, makePlan, makePlanExecution, makeRootRecord, makeMembership, makeGrant, nextUuid, seedAggregate,
  type SqliteFixture,
} from '../support/sqlite-fixture.ts'

function take<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ' ' + result.error.message)
  return result.value
}

function denied(result: Result<unknown>, code: string) {
  expect(result).toMatchObject({ ok: false, error: { code } })
}

function sql(path: string, statement: string) {
  const db = new DatabaseSync(path)
  try { db.exec(statement) } finally { db.close() }
}

const mark = { store: asStoreId('store-fixture-1'), gen: asU64('2'), rev: asU64('2'), receiptDigest: asHash('b'.repeat(64)) }
let fixture: SqliteFixture
let opened: { dispose(): Promise<void> }[]

beforeEach(() => {
  fixture = createSqliteFixture()
  opened = []
})
afterEach(async () => {
  try { for (const handle of opened) await handle.dispose() }
  finally { await fixture.cleanup() }
})

async function index() {
  const identity = take(await openSqliteIdentityIndex({ identityDirectory: fixture.identityDirectory }))
  opened.push(identity)
  return identity
}

async function live() {
  const store = take(await fixture.open())
  opened.push(store)
  const lease = fixture.createLease()
  const { gen } = take(await store.recover(lease, fixture.budget()))
  return { store, lease, gen }
}

describe('SQLite open and Index boundaries', () => {
  it.skipIf(process.platform === 'win32')('rejects wrong entry types and unverifiable paths without changing private originals', async () => {
    const { identityDirectory, identityPath, platform } = fixture
    denied(verifyPrivateDirectory(identityPath), 'store-dir-unsafe')
    denied(verifyPrivateFile(identityDirectory, false), 'store-file-unsafe')
    denied(verifyPrivateFile(identityPath, false), 'store-file-unsafe')
    denied(verifyDatabaseGroup(identityPath, false), 'store-missing')
    denied(await openSqliteIdentityIndex({ identityDirectory, createIfMissing: false }), 'identity-missing')
    expect(existsSync(identityPath)).toBe(false)
    take(ensurePrivateDatabaseFile(identityPath))
    take(ensurePrivateDatabaseFile(identityPath))
    denied(verifyPrivateDirectory(identityPath), 'store-dir-unsafe')
    const child = join(identityPath, 'child')
    denied(verifyPrivateDirectory(child), 'store-dir-unsafe')
    denied(verifyPrivateFile(child, true), 'store-file-unsafe')
    denied(await openSqliteIdentityIndex({ identityDirectory: identityPath, platform }), 'store-dir-unsafe')
    expect(statSync(identityPath).mode & 0o777).toBe(0o600)
    const other = join(identityDirectory, 'linked')
    linkSync(identityPath, other)
    denied(ensurePrivateDatabaseFile(identityPath), 'store-file-unsafe')
    unlinkSync(other)
    expect(statSync(identityPath).size).toBe(0)
  })

  it('does not recreate a missing index or adopt an orphaned sidecar', async () => {
    const { platform, identityPath, identityDirectory } = fixture
    denied(ensurePrivateDirectory(identityDirectory, platform === 'win32' ? 'linux' : 'win32'), 'capability-missing')
    if (platform === 'win32') {
      denied(ensurePrivateDirectory(join(identityDirectory, 'missing'), platform), 'capability-missing')
      denied(ensurePrivateDatabaseFile(identityPath), 'capability-missing')
      unlinkSync(identityPath)
      denied(await openSqliteIdentityIndex({ identityDirectory }), 'capability-missing')
    }
    denied(verifyDatabaseGroup(identityPath, false), 'store-missing')
    denied(await openSqliteIdentityIndex({ identityDirectory, createIfMissing: false }), 'identity-missing')
    expect(existsSync(identityPath)).toBe(false)
    if (platform === 'win32') renameSync(fixture.registryPath, identityPath + '-wal')
    else take(ensurePrivateDatabaseFile(identityPath + '-wal'))
    denied(verifyDatabaseGroup(identityPath, true), 'store-file-unsafe')
    denied(await openSqliteIdentityIndex({ identityDirectory }), 'store-file-unsafe')
    expect(existsSync(identityPath)).toBe(false)
    expect(existsSync(identityPath + '-wal')).toBe(true)
  })

  it.each(['constraint', 'interrupted', 'corrupt'])('rolls back a write callback fault (%s)', async fault => {
    const { store, lease, gen } = await live()
    const result = await store.mutate(lease, gen, tx => {
      tx.setPhase(tx.meta.phase)
      tx.ensureWorkspace(makeKey(fixture.storeId))
      if (fault === 'constraint') throw Object.assign(new Error('duplicate'), { errcode: 19 })
      throw new Error(fault === 'corrupt' ? 'SQLITE_CORRUPT' : 'interrupted')
    }, fixture.budget())
    denied(result, fault === 'corrupt' ? 'store-corrupt' : fault === 'constraint' ? 'store-invariant' : 'store-failed')
    expect(store.quarantined).toBe(fault === 'corrupt')
    if (!store.quarantined) expect(take(store.snapshot(lease)).workspaces).toEqual([])
  })

  it.each(['insert', 'update', 'remove'])('rejects an inconsistent binding readback after %s', async op => {
    const db = await index()
    const binding = makeIdentityBinding()
    if (op === 'update') take(db.bind(binding))
    const event = op === 'update' ? 'UPDATE' : 'INSERT'
    const effect = op === 'remove' ? 'DELETE FROM binding' : "UPDATE binding SET anchor=x'00'"
    sql(fixture.identityPath, `CREATE TRIGGER break_binding AFTER ${event} ON binding BEGIN ${effect}; END`)
    const result = op === 'update' ? db.update({ ...binding, phase: 'rebinding' }, binding) : db.bind(binding)
    denied(result, 'store-corrupt')
    expect(db.available).toBe(false)
  })

  it('rolls back partial DDL and initializer faults, then checks actual connection pragmas', async () => {
    const options: OpenPrivateDatabaseOptions = {
      path: fixture.identityPath, platform: fixture.platform, applicationId: SQLITE_IDENTITY_APPLICATION_ID,
      userVersion: SQLITE_SCHEMA_VERSION, ddl: SQLITE_IDENTITY_DDL, expectedRows: SQLITE_IDENTITY_SCHEMA_ROWS,
      expectedFingerprint: SQLITE_IDENTITY_DDL_FINGERPRINT, label: 'index', createIfMissing: true,
      missingCode: 'identity-missing', missingMessage: 'missing',
    }
    denied(await openPrivateDatabase({ ...options, platform: process.platform === 'win32' ? 'linux' : 'win32' }), 'capability-missing')
    denied(await openPrivateDatabase({ ...options, ddl: [...options.ddl, 'CREATE TABLE binding(x)'] }), 'store-failed')
    denied(await openPrivateDatabase({ ...options, initialize: () => fail('init-denied', 'blocked') }), 'init-denied')
    const { db } = take(await openPrivateDatabase(options))
    try {
      expect(readConnectionState(db)).toEqual({
        applicationId: options.applicationId, userVersion: options.userVersion,
        pragmas: { foreignKeys: true, trustedSchema: false, journalMode: 'wal', synchronous: 2, tempStore: 2 },
      })
    } finally { db.close() }
    denied(configureConnectionPragmas(db), 'store-incompatible')
    const memory = new DatabaseSync(':memory:')
    try { denied(configureConnectionPragmas(memory), 'store-incompatible') } finally { memory.close() }
  })

  it('compares every reserved binding coordinate inside the Index transaction', async () => {
    const first = await index()
    const second = await index()
    const binding = makeIdentityBinding({ operation: nextUuid(), epoch: asU64('2') })
    denied(first.update(binding), 'identity-not-found')
    for (const field of ['profile', 'locator', 'anchor', 'store', 'sourceStore', 'operation', 'epoch', 'phase']) {
      const invalid = { ...binding, [field]: '' }
      denied(first.bind(invalid), 'identity-invalid')
      denied(second.update(invalid), 'identity-invalid')
    }
    denied(first.bind({ ...binding, epoch: asU64('0') }), 'identity-invalid')
    denied(first.binding(asId('')), 'identity-invalid')
    denied(first.bindingsForStore(asStoreId('')), 'identity-invalid')
    denied(first.highWater(asStoreId('')), 'identity-invalid')
    denied(first.advanceHighWater({ ...mark, store: asStoreId('') }), 'identity-invalid')
    denied(first.advanceHighWater({ ...mark, rev: asU64('02') }), 'identity-invalid')
    denied(await openSqliteIdentityIndex({ identityDirectory: fixture.identityDirectory, platform: process.platform === 'win32' ? 'linux' : 'win32' }), 'capability-missing')
    take(first.bind(binding))
    const other = makeIdentityBinding({ store: asStoreId('other'), operation: nextUuid() })
    for (const field of ['profile', 'store', 'operation', 'locator', 'anchor'] as const) {
      denied(second.bind({ ...other, [field]: binding[field] }), 'identity-conflict')
    }
    const next = { ...binding, phase: 'rebinding' as const }
    for (const mismatch of [
      { profile: other.profile }, { locator: other.locator }, { store: other.store }, { anchor: other.anchor },
      { epoch: asU64('1') }, { phase: 'reserved' as const }, { operation: other.operation }, { sourceStore: other.store },
    ]) denied(second.update(next, { ...binding, ...mismatch }), 'identity-conflict')
    denied(first.update({ ...binding, epoch: asU64('1') }), 'identity-invalid')
    take(second.update(next, binding))
    denied(first.update(binding, binding), 'identity-conflict')
    expect(take(first.binding(binding.profile))).toEqual(next)
    await first.dispose()
    expect(first.available).toBe(false)
    for (const result of [first.bind(binding), first.update(binding), first.bindingsForStore(binding.store),
      first.highWater(binding.store), first.advanceHighWater(mark)]) denied(result, 'storage-unavailable')
  })

  it('rolls back a lost CAS and distinguishes SQL errors from uniqueness conflicts', async () => {
    const db = await index()
    const binding = take(db.bind(makeIdentityBinding()))
    take(db.advanceHighWater(mark))
    const higher = { ...mark, rev: asU64('3') }
    denied(db.advanceHighWater({ ...mark, gen: asU64('1') }), 'high-water-regression')
    denied(db.advanceHighWater({ ...higher, gen: asU64('1') }), 'high-water-regression')
    expect(take(db.advanceHighWater(mark))).toEqual(mark)
    for (const [action, bindingCode, waterCode] of [
      ['IGNORE', 'identity-not-found', 'high-water-conflict'],
      ["ABORT, 'constraint failed'", 'identity-conflict', 'high-water-conflict'],
      ["ABORT, 'write unavailable'", 'store-failed', 'store-failed'],
    ] as const) {
      sql(fixture.identityPath, `
        CREATE TRIGGER stop_binding BEFORE UPDATE ON binding BEGIN SELECT RAISE(${action}); END;
        CREATE TRIGGER stop_water BEFORE UPDATE ON high_water BEGIN SELECT RAISE(${action}); END;`)
      denied(db.update({ ...binding, operation: nextUuid() }), bindingCode)
      denied(db.advanceHighWater(higher), waterCode)
      expect(take(db.binding(binding.profile))).toEqual(binding)
      expect(take(db.highWater(mark.store))).toEqual(mark)
      sql(fixture.identityPath, 'DROP TRIGGER stop_binding; DROP TRIGGER stop_water')
    }
    expect(take(db.advanceHighWater(higher))).toEqual(higher)
  })

  it('reports missing live tables as storage failures and leaves no transaction active', async () => {
    const db = await index()
    const binding = makeIdentityBinding()
    sql(fixture.identityPath, 'ALTER TABLE binding RENAME TO saved_binding; ALTER TABLE high_water RENAME TO saved_water')
    for (const result of [db.binding(binding.profile), db.bindingsForStore(binding.store), db.highWater(mark.store),
      db.bind(binding), db.update(binding), db.advanceHighWater(mark)]) denied(result, 'store-failed')
    sql(fixture.identityPath, 'ALTER TABLE saved_binding RENAME TO binding; ALTER TABLE saved_water RENAME TO high_water')
    expect(take(db.bind(binding))).toEqual(binding)
  })

  it.each(["locator=x'00'", "anchor=x'00'", "source_store=''", "operation=''", 'epoch=0', "phase='unknown'"])(
    'closes on a malformed binding row (%s)', async assignment => {
      const db = await index()
      const binding = take(db.bind(makeIdentityBinding()))
      sql(fixture.identityPath, 'PRAGMA ignore_check_constraints=ON; UPDATE binding SET ' + assignment)
      denied(db.bindingsForStore(binding.store), 'store-corrupt')
      expect(db.failureReason).toContain('binding row')
      expect(db.available).toBe(false)
      denied(db.binding(binding.profile), 'store-corrupt')
    })

  it.each(['gen=-1', 'rev=-1', "receipt_digest=x'00'"])('rejects corrupt water before CAS (%s)', async assignment => {
    const db = await index()
    take(db.advanceHighWater(mark))
    sql(fixture.identityPath, 'PRAGMA ignore_check_constraints=ON; UPDATE high_water SET ' + assignment)
    denied(db.advanceHighWater(mark), 'store-corrupt')
    expect(db.available).toBe(false)
    expect(db.failureReason).toContain('high-water row')
  })
})

describe('Store transaction fault boundaries', () => {
  it('checks proof version, summary, effect shape and view inputs before exposing results', async () => {
    const { store, lease, gen } = await live()
    const key = makeKey(fixture.storeId)
    denied(store.read({ ...key, primarySpelling: '' }, lease), 'capability-invalid')
    denied(store.read(key, lease, { hostRun: asId('') }), 'capability-invalid')
    const plan = makePlan()
    const execution = makePlanExecution(plan)
    for (const field of ['planCanonical', 'execute', 'kind']) {
      const proof = fixture.registerProof({ ...execution, [field]: null })
      denied(store.commit(lease, gen, nextUuid(), plan, proof), 'capability-invalid')
    }
    denied(store.read(null as unknown as typeof key, lease), 'capability-invalid')
    denied(store.commitRecord(lease, asId('')), 'capability-invalid')
    denied(store.commitsForGen(lease, asU64('01')), 'capability-invalid')
    denied(store.receipt(lease, asId(''), nextUuid()), 'capability-invalid')
    denied(store.receipt(lease, nextUuid(), asId('')), 'capability-invalid')
    denied(await store.mutate(lease, asU64('01'), () => ok(null), fixture.budget()), 'authority-changed')
    for (const planArg of [{ ...plan, summary: ['changed'] }, { ...plan, version: { ...plan.version, rev: asU64('42') } }]) {
      denied(fixture.commit(store, lease, gen, { plan, planArg }), 'plan-mismatch')
    }
    denied(fixture.commit(store, lease, gen, { planArg: { ...plan, summary: [] } }), 'capability-invalid')
    for (const value of [null, { summary: 1 }]) {
      denied(fixture.commit(store, lease, gen, { apply: () => ok(value as unknown as PlanEffect) }), 'store-invariant')
    }
    denied(await store.mutate(lease, gen, tx => {
      tx.ensureWorkspace(key)
      denied(store.info(lease), 'store-failed')
      throw new Error('callback interrupted')
    }, fixture.budget()), 'store-failed')
    expect(take(store.info(lease)).rev).toBe('0')
    expect(take(store.snapshot(lease)).workspaces).toHaveLength(0)
  })

  it('keeps the old generation and revision when SQLite refuses a CAS', async () => {
    const { store, lease, gen } = await live()
    const path = fixture.registryPath
    sql(path, 'CREATE TRIGGER stopped BEFORE UPDATE ON meta BEGIN SELECT RAISE(IGNORE); END')
    denied(await store.recover(fixture.createLease(), fixture.budget()), 'authority-changed')
    denied(fixture.commit(store, lease, gen), 'authority-changed')
    expect(take(store.info(lease))).toMatchObject({ gen, rev: '0' })
    expect(take(store.commitsForGen(lease))).toHaveLength(0)
    sql(path, "DROP TRIGGER stopped; CREATE TRIGGER changed AFTER UPDATE ON meta BEGIN UPDATE meta SET owner_instance='other'; END")
    denied(await store.recover(fixture.createLease(), fixture.budget()), 'store-invariant')
    expect(take(store.info(lease))).toMatchObject({ gen, ownerInstance: lease.ownerInstance })
    sql(path, 'DROP TRIGGER changed; UPDATE meta SET gen=9223372036854775807')
    denied(await store.recover(fixture.createLease(), fixture.budget()), 'store-invariant')
    sql(path, 'UPDATE meta SET gen=1, rev=9223372036854775807')
    denied(fixture.commit(store, lease, gen), 'store-invariant')
  })

  it('does not consume a nonce or advance the revision after SQLite insert failure', async () => {
    const { store, lease, gen } = await live()
    const consumption = { nonce: nextUuid(), capabilityDigest: mark.receiptDigest }
    for (const [message, code] of [['constraint failed', 'capability-used'], ['write interrupted', 'store-failed']] as const) {
      sql(fixture.registryPath, `CREATE TRIGGER stop_nonce BEFORE INSERT ON consumption BEGIN SELECT RAISE(ABORT, '${message}'); END`)
      denied(fixture.commit(store, lease, gen, { consumption }), code)
      expect(take(store.commitsForGen(lease))).toHaveLength(0)
      sql(fixture.registryPath, 'DROP TRIGGER stop_nonce')
    }
    expect(take(fixture.commit(store, lease, gen, { consumption })).rev).toBe('1')
  })

  it.each(['recover', 'mutate', 'commit'])('quarantines a deferred COMMIT failure during %s', async operation => {
    const { store, lease, gen } = await live()
    // Only the real COMMIT sees the deferred FK violation.
    sql(fixture.registryPath, `
      CREATE TABLE missing_parent(id INTEGER PRIMARY KEY);
      CREATE TABLE deferred_child(id INTEGER REFERENCES missing_parent DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER fault AFTER UPDATE ON meta BEGIN INSERT INTO deferred_child VALUES(1); END;`)
    const result = operation === 'recover' ? await store.recover(fixture.createLease(), fixture.budget())
      : operation === 'mutate' ? await store.mutate(lease, gen, tx => {
        tx.setBindingEpoch(asU64('2'))
        return ok(null)
      }, fixture.budget()) : fixture.commit(store, lease, gen)
    denied(result, 'outcome-unknown')
    expect(store.quarantined).toBe(true)
    expect(store.storedQuarantineReason).toContain('outcome unknown')
    denied(store.info(lease), 'store-quarantined')
  })

  it.each(['DELETE FROM receipt', 'UPDATE receipt SET rev=9'])('quarantines a broken request replay (%s)', async statement => {
    const { store, lease, gen } = await live()
    const spec = { request: nextUuid(), plan: makePlan() }
    take(fixture.commit(store, lease, gen, spec))
    sql(fixture.registryPath, 'PRAGMA foreign_keys=OFF; ' + statement)
    denied(fixture.commit(store, lease, gen, spec), 'store-corrupt')
    expect(store.storedQuarantineReason).toContain('receipt')
  })

  it.each([
    "UPDATE commits SET plan=x'ff'", "UPDATE receipt SET summary=x'ff'", "UPDATE consumption SET nonce=x'ff'",
    "UPDATE commits SET kind='invalid'", "UPDATE meta SET s=''", "UPDATE meta SET phase='invalid'",
    'UPDATE commits SET gen=-1', 'UPDATE receipt SET rev=-1', 'UPDATE meta SET rev=9', 'UPDATE commits SET gen=42', 'UPDATE receipt SET rev=9',
    "UPDATE meta SET owner_instance=printf('%0300d',1)", 'UPDATE commits SET rev=2; UPDATE receipt SET rev=2',
    'PRAGMA ignore_check_constraints=ON; UPDATE meta SET singleton=2'])('rejects inconsistent recovery (%s)', async statement => {
    const { store, lease, gen } = await live()
    take(fixture.commit(store, lease, gen, { consumption: { nonce: nextUuid(), capabilityDigest: mark.receiptDigest } }))
    sql(fixture.registryPath, 'PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON; ' + statement)
    denied(await store.recover(fixture.createLease(), fixture.budget()), 'store-corrupt')
    expect(store.quarantined).toBe(true)
  })

  it('refuses malformed leases before election and forbids reads after disposal', async () => {
    denied(await fixture.open({ store: asStoreId('') }), 'store-incompatible')
    const store = take(await fixture.open({ id: () => asId('') }))
    opened.push(store)
    for (const fields of [{ ownerInstance: asId('') }, { leaseNonce: asHash('short') },
      { ownerInstance: null, leaseNonce: null }]) {
      denied(await store.recover(fixture.createLease(fields), fixture.budget()), 'lease-invalid')
    }
    const lease = fixture.createLease()
    expect(take(await store.recover(lease, fixture.budget())).gen).toBe('1')
    await store.dispose()
    denied(store.snapshot(lease), 'storage-unavailable')
  })

  it('rejects missing migration writes and conflicting incarnations without mutating grants', async () => {
    const { store, lease, gen } = await live()
    const record = { op: nextUuid(), sourceDigest: mark.receiptDigest, sourceRev: null,
      stage: 'pending' as const, cursor: null, evidenceDigest: null }
    denied(await store.recordMigration(lease, gen, { ...record, op: asId('') }, fixture.budget()), 'store-invariant')
    sql(fixture.registryPath, 'CREATE TRIGGER stop_migration BEFORE INSERT ON migration BEGIN SELECT RAISE(IGNORE); END')
    denied(await store.recordMigration(lease, gen, record, fixture.budget()), 'store-invariant')
    const key = makeKey(fixture.storeId)
    const incarnation = nextUuid()
    const remote = { key, environmentId: nextUuid(), rootId: nextUuid(), digest: mark.receiptDigest,
      incarnation: nextUuid(), target: '{"kind":"path","v":1}', actions: ['read'] as const, state: 'registered' as const }
    take(await store.mutate(lease, gen, tx => {
      const seeded = seedAggregate(tx, key, { incarnation })
      tx.putRoot(seeded.rootRecord)
      tx.putRemoteGrant(remote)
      tx.putRemoteGrant({ ...remote, incarnation: nextUuid(), state: 'withheld' })
      return ok(null)
    }, fixture.budget()))
    const snapshot = take(store.snapshot(lease))
    const current = snapshot.remoteGrants[0]!
    for (const used of [incarnation, current.incarnation]) {
      denied(fixture.commit(store, lease, gen, { apply: tx => {
        seedAggregate(tx, makeKey(fixture.storeId, '/other'), { incarnation: used })
      } }), 'store-invariant')
    }
    denied(fixture.commit(store, lease, gen, { apply: tx => {
      tx.putRemoteGrant({ ...current, rootId: nextUuid() })
    } }), 'store-invariant')
    denied(fixture.commit(store, lease, gen, { apply: tx => {
      seedAggregate(tx, makeKey(fixture.storeId, '/other'), { position: -1 })
    } }), 'store-invariant')
    expect(take(store.snapshot(lease))).toEqual(snapshot)
  })

  it('fails closed if the commit log is unavailable during a read or recovery', async () => {
    const { store, lease } = await live()
    sql(fixture.registryPath, 'ALTER TABLE commits RENAME TO saved_commits')
    denied(store.commitRecord(lease, nextUuid()), 'store-failed')
    sql(fixture.registryPath, 'ALTER TABLE saved_commits RENAME TO commits; ALTER TABLE meta RENAME TO saved_meta')
    denied(store.snapshot(lease), 'store-failed')
    denied(await store.recover(fixture.createLease(), fixture.budget()), 'store-failed')
    await store.quarantine('metadata unavailable')
    expect(store.quarantined).toBe(true)
  })

  it.each(['DELETE FROM commits', 'UPDATE receipt SET rev=9', 'DELETE FROM receipt'])(
    'closes when receipt lookup discovers an invalid ledger (%s)', async statement => {
      const { store, lease, gen } = await live()
      const request = nextUuid()
      const actor = nextUuid()
      take(fixture.commit(store, lease, gen, { request, actor }))
      sql(fixture.registryPath, 'PRAGMA foreign_keys=OFF; ' + statement)
      denied(store.receipt(lease, actor, request), 'store-corrupt')
      expect(store.quarantined).toBe(true)
    })

  it.each(['changed', 'unavailable'])('rolls back an in-flight mutation when the old medium is %s', async reason => {
    let current = true
    const store = take(await fixture.open({ mediumCurrent: () => {
      if (!current && reason === 'unavailable') throw new Error('medium detached')
      return current
    } }))
    opened.push(store)
    const lease = fixture.createLease()
    const { gen } = take(await store.recover(lease, fixture.budget()))
    const before = take(store.info(lease))
    const result = await store.mutate(lease, gen, tx => {
      tx.setBindingEpoch(asU64('2'))
      current = false
      return ok(true)
    }, fixture.budget())
    denied(result, 'legacy-writer-not-isolated')
    denied(store.info(lease), 'legacy-writer-not-isolated')
    current = true
    expect(take(store.info(lease))).toEqual(before)
    expect(take(store.commitsForGen(lease))).toEqual([])
  })

  it('rolls back a real SQLite mutation if its lease is lost inside the write callback', async () => {
    const { store, lease, gen } = await live()
    const before = take(store.info(lease))
    const result = await store.mutate(lease, gen, tx => {
      tx.setBindingEpoch('2' as typeof before.bindingEpoch)
      lease.release()
      return ok(true)
    }, fixture.budget())
    denied(result, 'lease-lost')
    const next = fixture.createLease()
    take(await store.recover(next, fixture.budget()))
    expect(take(store.info(next)).bindingEpoch).toBe(before.bindingEpoch)
  })

  it('refuses lost and superseded terms on every receipt and ledger lookup', async () => {
    const { store, lease, gen } = await live()
    const request = nextUuid()
    const actor = nextUuid()
    take(fixture.commit(store, lease, gen, { request, actor }))
    const next = fixture.createLease({ ownerInstance: null, leaseNonce: null })
    take(await store.recover(next, fixture.budget()))
    take(await store.recover(next, fixture.budget()))
    for (const denial of ['authority-changed', 'lease-lost']) {
      if (denial === 'lease-lost') lease.release()
      denied(store.receipt(lease, actor, request), denial)
      denied(store.commitRecord(lease, request), denial)
      denied(store.commitsForGen(lease), denial)
      denied(store.snapshot(lease), denial)
      if (denial === 'lease-lost') denied(store.info(lease), denial)
      else expect(take(store.info(lease)).gen).toBe('3')
      denied(await store.mutate(lease, gen, () => ok(null), fixture.budget()), denial)
    }
    expect(take(store.receipt(next, actor, request))?.rev).toBe('1')
    await store.dispose()
    denied(await store.mutate(next, gen, () => ok(null), fixture.budget()), 'storage-unavailable')
    denied(await store.recover(next, fixture.budget()), 'storage-unavailable')
  })

  it('rejects invalid root, membership, grant and lifecycle transitions within a real write', async () => {
    const { store, lease, gen } = await live()
    const key = makeKey(fixture.storeId)
    const root = makeRootRecord()
    const legacy = makeRootRecord({ legacy: true })
    const memberId = nextUuid()
    const rootRef = root.root.ref
    const member = makeMembership(key, memberId, rootRef)
    const grant = makeGrant(key, { memberId, rootRef, root })
    for (const invalid of [
      { ...root, physical: null }, { ...root, proofKind: 'legacy' },
      { ...root, root: legacy.root }, { ...legacy, root: root.root },
      { ...root, physical: { ...root.physical!, canonical: '/different' } },
    ]) denied(fixture.commit(store, lease, gen, { apply: tx => tx.putRoot(invalid) }), 'store-invariant')
    for (const apply of [
      tx => tx.setLegacyChecked(key, false),
      tx => tx.putMembership(member),
      tx => { tx.ensureWorkspace(key); tx.putMembership(member) },
      tx => tx.putGrant(grant),
      tx => tx.ensureWorkspace({ ...key, store: asStoreId('wrong') }),
      tx => tx.setPhase('pending'),
      tx => { tx.setPhase('retired'); tx.setPhase('live') },
      tx => tx.setBindingEpoch(asU64('01')),
      tx => tx.putMembership({ ...member, skillsEnabled: null as never }),
      tx => tx.putGrant({ ...grant, access: 'unknown' as never }),
      tx => tx.putGrant({ ...grant, canonical: '/different' }),
      tx => tx.putGrant({ ...grant, anchor: { ...grant.anchor, kind: 'other' as never } }),
      tx => tx.setLegacyChecked(key, null as never),
      tx => tx.setPhase('other' as never),
      tx => tx.putRoot(null as never),
    ] satisfies Array<(tx: RegistryTransaction) => void>) {
      denied(fixture.commit(store, lease, gen, { apply }), 'store-invariant')
    }
    expect(take(store.info(lease)).rev).toBe('0')
    expect(take(store.snapshot(lease)).workspaces).toHaveLength(0)
  })

  it.each(['binding', 'high_water', 'meta'])('rejects corrupt %s during reopen', async table => {
    const { store } = await live()
    take(store.identity.bind(makeIdentityBinding()))
    take(store.identity.advanceHighWater(mark))
    await store.dispose()
    // The missing-registry path must verify Index rows before permitting initialization.
    if (table !== 'meta') unlinkSync(fixture.registryPath)
    if (table === 'binding') sql(fixture.identityPath, "UPDATE binding SET profile=''")
    if (table === 'high_water') sql(fixture.identityPath, "UPDATE high_water SET receipt_digest=x'01'")
    if (table === 'meta') sql(fixture.registryPath, "UPDATE meta SET lease_nonce=x'01'")
    denied(await fixture.open(), 'store-corrupt')
  })

  it.each(['constraint failed', 'write unavailable'])('rolls back an Index insert fault (%s)', async reason => {
    const db = await index()
    const binding = makeIdentityBinding()
    sql(fixture.identityPath, `CREATE TRIGGER stop_binding BEFORE INSERT ON binding BEGIN SELECT RAISE(ABORT, '${reason}'); END`)
    denied(db.bind(binding), reason === 'constraint failed' ? 'identity-conflict' : 'store-failed')
    expect(take(db.binding(binding.profile))).toBeNull()
  })

  it('rejects unsafe media on both live connections before a write', async () => {
    const { store, lease, gen } = await live()
    const sidecar = fixture.identityPath + '-journal'
    writeFileSync(sidecar, 'evidence', { mode: 0o600 })
    const windows = process.platform === 'win32'
    const unsafe = windows ? 'store-path-unsafe' : 'store-file-unsafe'
    if (windows) linkSync(sidecar, join(fixture.root, 'identity-alias'))
    else chmodSync(sidecar, 0o644)
    denied(store.identity.advanceHighWater(mark), unsafe)
    unlinkSync(sidecar)
    expect(take(store.identity.highWater(mark.store))).toBeNull()
    const alias = join(fixture.root, 'alias')
    linkSync(fixture.registryPath + '-wal', alias)
    denied(fixture.commit(store, lease, gen), unsafe)
    expect(store.quarantined).toBe(true)
    expect(store.storedQuarantineReason).toContain(windows ? 'unsafe Windows object' : 'link count')
  })
})
