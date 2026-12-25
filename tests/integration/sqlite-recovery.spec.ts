/**
 * Real-SQLite crash, recovery, quarantine, lease-fencing and high-water tests.
 *
 * Crash points run in real child processes; the parent reopens the same
 * registry.sqlite/WAL through the adapter. No SQLite, filesystem, lock or
 * receipt behaviour is mocked. Direct COMMIT I/O fault injection is not
 * available portably on this host and is reported as NOT_RUN.
 */

import { existsSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { Denial, PlanExecution, Result, U64 } from '@dsh-plugin-multi-root-workspace/application/ports'
import { ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  SQLITE_EMPTY_RECEIPT_DIGEST,
  type SqliteRegistryStore,
} from '@dsh-plugin-multi-root-workspace/adapters/sqlite'
import {
  TestLease,
  asHash,
  asId,
  asOpaque,
  asStoreId,
  asU64,
  createSqliteFixture,
  defaultStamp,
  makeKey,
  makePlan,
  makePlanExecution,
  nextUuid,
  runSqliteChild,
  runSqliteChildFile,
  seedAggregate,
  sqliteChildPrelude,
  type SqliteChildResult,
  type SqliteFixture,
} from '../support/sqlite-fixture.ts'

let previousUmask = 0
const fixtures: SqliteFixture[] = []

beforeAll(() => {
  previousUmask = process.umask(0o077)
})

afterAll(() => {
  process.umask(previousUmask)
})

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.cleanup()
})

function makeFixture(options: Parameters<typeof createSqliteFixture>[0] = {}): SqliteFixture {
  const fixture = createSqliteFixture(options)
  fixtures.push(fixture)
  return fixture
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`unexpected failure ${result.error.code}: ${result.error.message}`)
  return result.value
}

function expectFailure<T>(result: Result<T>, code: string): Denial {
  if (result.ok) throw new Error(`expected failure ${code}, but the call succeeded`)
  expect(result.error.code).toBe(code)
  return result.error
}

function childScript(body: string): string {
  return `${sqliteChildPrelude()}
process.umask(0o077)
${body}`
}

async function openRecovered(fixture: SqliteFixture): Promise<{
  store: SqliteRegistryStore
  lease: ReturnType<SqliteFixture['createLease']>
  gen: U64
}> {
  const store = unwrap(await fixture.open())
  const lease = fixture.createLease()
  const recovered = unwrap(await store.recover(lease, fixture.budget()))
  return { store, lease, gen: recovered.gen }
}

function openOptions(fixture: SqliteFixture): string {
  return JSON.stringify({
    store: fixture.storeId,
    directory: fixture.directory,
    identityDirectory: fixture.identityDirectory,
  })
}

function leaseLiteral(options: { owner?: string; nonce?: string } = {}): string {
  const owner = options.owner ?? '00000000-0000-4000-8000-00000000aa01'
  const nonce = options.nonce ?? 'a'.repeat(64)
  return `new fixture.TestLease({ store: "store-fixture-1", ownerInstance: ${JSON.stringify(owner)}, leaseNonce: ${JSON.stringify(nonce)} })`
}

function childOutputLine(result: SqliteChildResult, prefix: string): string {
  const line = result.stdout.split('\n').find(entry => entry.startsWith(prefix + ' '))
  if (line === undefined) {
    throw new Error(`child did not print ${prefix}; stdout=${result.stdout} stderr=${result.stderr}`)
  }
  return line.slice(prefix.length + 1)
}

describe.skipIf(process.platform === 'win32')('SQLite crash points and quarantine', () => {
  it.each(['registry', 'identity'] as const)('rejects an empty replacement %s before schema initialization', async kind => {
    const fixture = makeFixture()
    const store = unwrap(await fixture.open())
    const lease = fixture.createLease()
    const { gen } = unwrap(await store.recover(lease, fixture.budget()))
    unwrap(store.identity.advanceHighWater({
      store: fixture.storeId, gen, rev: asU64('0'), receiptDigest: SQLITE_EMPTY_RECEIPT_DIGEST,
    }))
    await store.dispose()
    const file = kind === 'registry' ? fixture.registryPath : fixture.identityPath
    writeFileSync(file, '')
    expectFailure(await fixture.open(), kind === 'registry' ? 'store-missing' : 'identity-missing')
    expect(statSync(file).size).toBe(0)
  })

  it('rolls back a child crash before commit without committing or consuming', async () => {
    const fixture = makeFixture()
    const initial = unwrap(await fixture.open())
    await initial.dispose()
    const script = childScript(`
const opened = await openSqliteStore({ ...${openOptions(fixture)}, resolveProof: () => undefined, platform: process.platform, id: () => fixture.nextUuid(), now: () => performance.now() })
if (!opened.ok) { console.error('OPEN_FAIL ' + opened.error.code); process.exit(2) }
const store = opened.value
const lease = ${leaseLiteral({ owner: '00000000-0000-4000-8000-00000000aa01', nonce: 'a'.repeat(64) })}
const recovered = await store.recover(lease, { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 60000 })
if (!recovered.ok) { console.error('RECOVER_FAIL ' + recovered.error.code); process.exit(3) }
console.log('CHILD_READY ' + JSON.stringify(recovered.value))
process.kill(process.pid, 'SIGKILL')
`)
    const child = await runSqliteChild(script)
    expect(child.stderr).toBe('')
    expect(child.signal).toBe('SIGKILL')
    expect(JSON.parse(childOutputLine(child, 'CHILD_READY'))).toEqual({ gen: '1', rev: '0' })
    expect(existsSync(fixture.registryPath + '-wal')).toBe(true)

    const reopened = unwrap(await fixture.open())
    const lease = fixture.createLease()
    const recovered = unwrap(await reopened.recover(lease, fixture.budget()))
    expect(recovered).toEqual({ gen: asU64('2'), rev: asU64('0') })
    expect(unwrap(reopened.commitsForGen(lease))).toEqual([])
    expect(unwrap(reopened.snapshot(lease)).aggregates).toEqual([])
    expect(unwrap(reopened.receiptRecord(lease, asId('any-actor'), asId('any-request')))).toBeNull()
    await reopened.dispose()

    const raw = new DatabaseSync(fixture.registryPath, { readOnly: true })
    try {
      expect(raw.prepare('SELECT COUNT(*) AS n FROM commits').get()?.['n']).toBe(0)
      expect(raw.prepare('SELECT COUNT(*) AS n FROM consumption').get()?.['n']).toBe(0)
      expect(raw.prepare('SELECT COUNT(*) AS n FROM receipt').get()?.['n']).toBe(0)
      expect(raw.prepare('SELECT rev FROM meta WHERE singleton = 1').get()?.['rev']).toBe(0)
    } finally {
      raw.close()
    }
  })

  it('rolls back consumed-but-uncommitted rows written by a child that dies before COMMIT', async () => {
    const fixture = makeFixture()
    const { store } = await openRecovered(fixture)
    await store.dispose()
    const script = `
import { DatabaseSync } from 'node:sqlite'
process.umask(0o077)
const db = new DatabaseSync(${JSON.stringify(fixture.registryPath)})
db.exec('BEGIN IMMEDIATE')
db.prepare('INSERT INTO commits(rev, gen, request, actor, plan, kind, scope_digest) VALUES (?, ?, ?, ?, ?, ?, ?)')
  .run(1, 1, 'request-uncommitted', 'actor-uncommitted', Buffer.from('{"v":1,"plan":{"id":"p"}}'), 'add', Buffer.alloc(32))
db.prepare('INSERT INTO consumption(nonce, request, capability_digest) VALUES (?, ?, ?)')
  .run(Buffer.from('nonce-uncommitted'), 'request-uncommitted', Buffer.alloc(32))
db.prepare('INSERT INTO receipt(id, request, rev, result_digest, summary) VALUES (?, ?, ?, ?, ?)')
  .run('receipt-uncommitted', 'request-uncommitted', 1, Buffer.alloc(32), Buffer.from('["uncommitted"]'))
console.log('CHILD_WRITING')
process.kill(process.pid, 'SIGKILL')
`
    const child = await runSqliteChild(script)
    expect(child.stderr).toBe('')
    expect(child.signal).toBe('SIGKILL')
    expect(child.stdout).toContain('CHILD_WRITING')
    expect(existsSync(fixture.registryPath + '-wal')).toBe(true)

    const reopened = unwrap(await fixture.open())
    const lease = fixture.createLease()
    const recovered = unwrap(await reopened.recover(lease, fixture.budget()))
    expect(recovered).toEqual({ gen: asU64('2'), rev: asU64('0') })
    expect(unwrap(reopened.commitsForGen(lease))).toEqual([])
    expect(unwrap(reopened.receipt(lease, asId('actor-uncommitted'), asId('request-uncommitted')))).toBeNull()
    expect(unwrap(reopened.snapshot(lease)).aggregates).toEqual([])
    await reopened.dispose()

    const raw = new DatabaseSync(fixture.registryPath, { readOnly: true })
    try {
      expect(raw.prepare('SELECT COUNT(*) AS n FROM commits').get()?.['n']).toBe(0)
      expect(raw.prepare('SELECT COUNT(*) AS n FROM consumption').get()?.['n']).toBe(0)
      expect(raw.prepare('SELECT COUNT(*) AS n FROM receipt').get()?.['n']).toBe(0)
      expect(raw.prepare('SELECT rev FROM meta WHERE singleton = 1').get()?.['rev']).toBe(0)
    } finally {
      raw.close()
    }
  })

  it('rolls back in-flight business rows when a child dies inside the commit callback', async () => {
    const fixture = makeFixture()
    const initial = unwrap(await fixture.open())
    await initial.dispose()
    const key = makeKey(fixture.storeId)
    const plan = makePlan({ version: defaultStamp({ gen: '1' }) })
    const planCanonical = canonicalJson({ v: 1, plan, payload: { request: 'request-inflight' } })
    const execution = makePlanExecution(plan, {
      actor: asId('actor-inflight'),
      kind: 'add',
      planCanonical,
      receiptId: asId('receipt-inflight'),
      summary: ['in-flight effect'],
      apply: tx => {
        seedAggregate(tx, key, { canonical: '/workspace/extra' })
        process.kill(process.pid, 'SIGKILL')
      },
    })
    const script = childScript(`
const key = ${JSON.stringify(key)}
const plan = ${JSON.stringify(plan)}
const execution = {
  actor: ${JSON.stringify(execution.actor)},
  kind: 'add',
  plan,
  planCanonical: ${JSON.stringify(planCanonical)},
  scopeDigest: ${JSON.stringify(execution.scopeDigest)},
  receiptId: ${JSON.stringify(execution.receiptId)},
  consumption: null,
  execute(tx) { fixture.seedAggregate(tx, key, { canonical: '/workspace/extra' }); process.kill(process.pid, 'SIGKILL'); return { ok: true, value: { summary: ['never'] } } },
}
const opened = await openSqliteStore({ ...${openOptions(fixture)}, resolveProof: () => execution, platform: process.platform, id: () => fixture.nextUuid(), now: () => performance.now() })
if (!opened.ok) { console.error('OPEN_FAIL ' + opened.error.code); process.exit(2) }
const store = opened.value
const lease = ${leaseLiteral()}
const recovered = await store.recover(lease, { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 60000 })
if (!recovered.ok) { console.error('RECOVER_FAIL ' + recovered.error.code); process.exit(3) }
console.log('CHILD_WRITING')
store.commit(lease, '1', ${JSON.stringify(asId('request-inflight'))}, plan, ${JSON.stringify(asOpaque('inflight-proof'))})
console.log('UNREACHABLE')
`)
    const child = await runSqliteChild(script)
    expect(child.stderr).toBe('')
    expect(child.signal).toBe('SIGKILL')
    expect(child.stdout).not.toContain('UNREACHABLE')
    expect(existsSync(fixture.registryPath + '-wal')).toBe(true)

    const reopened = unwrap(await fixture.open())
    const lease = fixture.createLease()
    const recovered = unwrap(await reopened.recover(lease, fixture.budget()))
    expect(recovered).toEqual({ gen: asU64('2'), rev: asU64('0') })
    const snapshot = unwrap(reopened.snapshot(lease))
    expect(snapshot.aggregates).toEqual([])
    expect(snapshot.workspaces).toEqual([])
    expect(unwrap(reopened.commitsForGen(lease))).toEqual([])
    expect(unwrap(reopened.receipt(lease, asId('actor-inflight'), asId('request-inflight')))).toBeNull()
    await reopened.dispose()
  })

  it('reopens after a WAL-committed lost notification and returns the original receipt without re-executing', async () => {
    const fixture = makeFixture()
    const initial = unwrap(await fixture.open())
    await initial.dispose()
    const key = makeKey(fixture.storeId)
    const plan = makePlan({ version: defaultStamp({ gen: '1' }), summary: ['durable plan'] })
    const actor = asId('00000000-0000-4000-8000-0000000000c1')
    const request = asId('00000000-0000-4000-8000-0000000000c2')
    const nonce = asId('00000000-0000-4000-8000-0000000000c3')
    const capabilityDigest = asHash(sha256Hex('durable-capability'))
    const planCanonical = canonicalJson({ v: 1, plan, payload: { request }, effects: { grants: ['extra'] } })
    const receiptId = asId('00000000-0000-4000-8000-0000000000c4')
    const scopeDigest = asHash(sha256Hex(planCanonical))
    const proof = asOpaque('lost-notification-proof')
    const script = childScript(`
const key = ${JSON.stringify(key)}
const plan = ${JSON.stringify(plan)}
const execution = {
  actor: ${JSON.stringify(actor)},
  kind: 'add',
  plan,
  planCanonical: ${JSON.stringify(planCanonical)},
  scopeDigest: ${JSON.stringify(scopeDigest)},
  receiptId: ${JSON.stringify(receiptId)},
  consumption: { nonce: ${JSON.stringify(nonce)}, capabilityDigest: ${JSON.stringify(capabilityDigest)} },
  execute(tx) { fixture.seedAggregate(tx, key, { canonical: '/workspace/extra' }); return { ok: true, value: { summary: ['durable effect'] } } },
}
const opened = await openSqliteStore({ ...${openOptions(fixture)}, resolveProof: (value) => value === ${JSON.stringify(proof)} ? execution : undefined, platform: process.platform, id: () => fixture.nextUuid(), now: () => performance.now() })
if (!opened.ok) { console.error('OPEN_FAIL ' + opened.error.code); process.exit(2) }
const store = opened.value
const lease = ${leaseLiteral()}
const recovered = await store.recover(lease, { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 60000 })
if (!recovered.ok) { console.error('RECOVER_FAIL ' + recovered.error.code); process.exit(3) }
const receipt = store.commit(lease, '1', ${JSON.stringify(request)}, plan, ${JSON.stringify(proof)})
console.log('COMMITTED ' + JSON.stringify(receipt))
process.kill(process.pid, 'SIGKILL')
`)
    const child = await runSqliteChild(script)
    expect(child.stderr).toBe('')
    expect(child.signal).toBe('SIGKILL')
    const childResult = JSON.parse(childOutputLine(child, 'COMMITTED')) as { ok: boolean; value?: unknown }
    expect(childResult.ok).toBe(true)
    const childReceipt = childResult.value as { request: string; id: string; rev: string; digest: string }
    expect(childReceipt).toEqual({ request, id: receiptId, rev: '1', digest: plan.digest })
    expect(existsSync(fixture.registryPath + '-wal')).toBe(true)
    expect(statSync(fixture.registryPath + '-wal').size).toBeGreaterThan(0)

    let executeCount = 0
    const replayExecution: PlanExecution = {
      actor,
      kind: 'add',
      plan,
      planCanonical,
      scopeDigest,
      receiptId,
      consumption: { nonce, capabilityDigest },
      execute() {
        executeCount += 1
        return ok({ summary: ['must not execute again'] })
      },
    }
    const reopened = unwrap(await fixture.open({
      resolveProof: proofToken => proofToken === proof ? replayExecution : undefined,
    }))
    const lease = fixture.createLease()
    const recovered = unwrap(await reopened.recover(lease, fixture.budget()))
    expect(recovered).toEqual({ gen: asU64('2'), rev: asU64('1') })
    expect(existsSync(fixture.registryPath + '-wal')).toBe(true)
    expect(unwrap(reopened.receipt(lease, actor, request))).toEqual(childReceipt)
    const replayed = unwrap(reopened.commit(lease, asU64('2'), request, plan, proof))
    expect(replayed).toEqual(childReceipt)
    expect(executeCount).toBe(0)
    expect(unwrap(reopened.commitsForGen(lease))).toHaveLength(1)
    expect(unwrap(reopened.info(lease)).rev).toBe('1')
    const snapshot = unwrap(reopened.snapshot(lease))
    expect(snapshot.aggregates).toHaveLength(1)
    expect(snapshot.workspaces).toHaveLength(1)
    await reopened.dispose()

    const raw = new DatabaseSync(fixture.registryPath, { readOnly: true })
    try {
      expect(raw.prepare('SELECT COUNT(*) AS n FROM commits').get()?.['n']).toBe(1)
      expect(raw.prepare('SELECT COUNT(*) AS n FROM consumption').get()?.['n']).toBe(1)
      expect(raw.prepare('SELECT COUNT(*) AS n FROM receipt').get()?.['n']).toBe(1)
    } finally {
      raw.close()
    }
  })

  it('quarantines a receipt mismatch during recovery and preserves the DB/WAL/SHM group without deleting the WAL', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const plan = makePlan({ version: defaultStamp({ gen }) })
    const request = asId('00000000-0000-4000-8000-0000000000d1')
    unwrap(store.commit(lease, gen, request, plan, fixture.registerProof(makePlanExecution(plan))))
    await store.dispose()

    const mutateScript = `
import { DatabaseSync } from 'node:sqlite'
process.umask(0o077)
const db = new DatabaseSync(${JSON.stringify(fixture.registryPath)})
db.exec('BEGIN IMMEDIATE')
db.prepare('DELETE FROM receipt WHERE request = ?').run(${JSON.stringify(request)})
db.exec('COMMIT')
console.log('CHILD_MUTATED')
process.kill(process.pid, 'SIGKILL')
`
    const child = await runSqliteChild(mutateScript)
    expect(child.stderr).toBe('')
    expect(child.signal).toBe('SIGKILL')
    expect(child.stdout).toContain('CHILD_MUTATED')
    expect(existsSync(fixture.registryPath + '-wal')).toBe(true)
    expect(existsSync(fixture.registryPath + '-shm')).toBe(true)

    const reopened = unwrap(await fixture.open())
    const nextLease = fixture.createLease()
    const failure = expectFailure(await reopened.recover(nextLease, fixture.budget()), 'store-corrupt')
    expect(failure.message).toContain('receipt')
    expect(reopened.quarantined).toBe(true)
    expect(existsSync(fixture.registryPath)).toBe(true)
    expect(existsSync(fixture.registryPath + '-wal')).toBe(true)
    expect(existsSync(fixture.registryPath + '-shm')).toBe(true)
    expect(statSync(fixture.registryPath + '-wal').size).toBeGreaterThan(0)
    expectFailure(reopened.snapshot(nextLease), 'store-quarantined')
    expectFailure(reopened.commit(nextLease, asU64('1'), asId('request-after-quarantine'), plan, fixture.registerProof(makePlanExecution(plan))), 'store-quarantined')
    expectFailure(reopened.read(makeKey(fixture.storeId), nextLease), 'store-quarantined')
    await reopened.dispose()
    expect(existsSync(fixture.registryPath + '-wal')).toBe(true)
    expect(existsSync(fixture.registryPath + '-shm')).toBe(true)

    const raw = new DatabaseSync(fixture.registryPath, { readOnly: true })
    try {
      expect(raw.prepare('SELECT COUNT(*) AS n FROM commits').get()?.['n']).toBe(1)
      expect(raw.prepare('SELECT COUNT(*) AS n FROM receipt').get()?.['n']).toBe(0)
      expect(raw.prepare('SELECT request FROM commits').get()?.['request']).toBe(request)
    } finally {
      raw.close()
    }

    const again = unwrap(await fixture.open())
    const againLease = fixture.createLease()
    expectFailure(await again.recover(againLease, fixture.budget()), 'store-corrupt')
    expect(existsSync(fixture.registryPath + '-wal')).toBe(true)
    await again.dispose()
  })

})

describe('SQLite quarantine on real media', () => {
  it('quarantines malformed stored rows during recovery, preserves evidence and refuses grants or commits', async () => {
    const fixture = makeFixture()
    const { store, lease, gen } = await openRecovered(fixture)
    const key = makeKey(fixture.storeId)
    unwrap(await store.mutate(lease, gen, tx => {
      seedAggregate(tx, key, { canonical: '/workspace/extra' })
      return ok(undefined)
    }, fixture.budget()))
    await store.dispose()

    const tamper = new DatabaseSync(fixture.registryPath)
    tamper.exec("UPDATE root SET physical = X'7b7d'")
    tamper.close()
    const registrySize = statSync(fixture.registryPath).size

    const reopened = unwrap(await fixture.open())
    const nextLease = fixture.createLease()
    const failure = expectFailure(await reopened.recover(nextLease, fixture.budget()), 'store-corrupt')
    expect(failure.message).toContain('physical anchor')
    expect(reopened.quarantined).toBe(true)
    expect(existsSync(fixture.registryPath)).toBe(true)
    expect(statSync(fixture.registryPath).size).toBe(registrySize)
    expectFailure(reopened.read(key, nextLease), 'store-quarantined')
    expectFailure(reopened.snapshot(nextLease), 'store-quarantined')
    const probePlan = makePlan()
    expectFailure(reopened.commit(nextLease, gen, asId('request-after-corrupt'), probePlan, fixture.registerProof(makePlanExecution(probePlan))), 'store-quarantined')
    await reopened.dispose()

    const raw = new DatabaseSync(fixture.registryPath, { readOnly: true })
    try {
      expect(raw.prepare('SELECT COUNT(*) AS n FROM commits').get()?.['n']).toBe(0)
      expect(raw.prepare('SELECT COUNT(*) AS n FROM member').get()?.['n']).toBe(1)
      expect(raw.prepare('SELECT hex(physical) AS p FROM root').get()?.['p']).toBe('7B7D')
    } finally {
      raw.close()
    }
  })

  it('fails closed on a corrupted registry file without deleting files or accepting writes', async () => {
    const fixture = makeFixture()
    const initial = unwrap(await fixture.open())
    await initial.dispose()
    writeFileSync(fixture.registryPath, Buffer.from('this is not a sqlite database'))
    const failure = expectFailure(await fixture.open(), 'store-corrupt')
    expect(failure.message.length).toBeGreaterThan(0)
    expect(existsSync(fixture.registryPath)).toBe(true)
    expect(statSync(fixture.registryPath).size).toBe(Buffer.from('this is not a sqlite database').length)
    expect(existsSync(fixture.identityPath)).toBe(true)
  })
  it.skipIf(process.platform === 'win32')('reports outcome-unknown when COMMIT fails on a real disk I/O error and recovers by querying the receipt', async () => {
    const fixture = makeFixture()
    const initial = unwrap(await fixture.open())
    const firstLease = fixture.createLease()
    unwrap(await initial.recover(firstLease, fixture.budget()))
    await initial.dispose()

    const plan = makePlan({ version: defaultStamp({ gen: '2' }), summary: ['fault plan'] })
    const planCanonical = JSON.stringify({ v: 1, plan, pad: 'x'.repeat(700_000) })
    const actor = asId('00000000-0000-4000-8000-0000000000f1')
    const request = asId('00000000-0000-4000-8000-0000000000f2')
    const receiptId = asId('00000000-0000-4000-8000-0000000000f3')
    const scopeDigest = asHash(sha256Hex(planCanonical))
    const proof = asOpaque('fault-proof')
    const childScriptText = `process.on('SIGXFSZ', () => {})
${sqliteChildPrelude()}
process.umask(0o077)
const plan = ${JSON.stringify(plan)}
const execution = {
  actor: ${JSON.stringify(actor)},
  kind: 'add',
  plan,
  planCanonical: ${JSON.stringify(planCanonical)},
  scopeDigest: ${JSON.stringify(scopeDigest)},
  receiptId: ${JSON.stringify(receiptId)},
  consumption: null,
  execute() { return { ok: true, value: { summary: ['fault effect'] } } },
}
const opened = await openSqliteStore({
  store: process.env.MRW_STORE,
  directory: process.env.MRW_DIR,
  identityDirectory: process.env.MRW_IDENTITY,
  resolveProof: value => value === ${JSON.stringify(proof)} ? execution : undefined,
  platform: process.platform,
  id: () => fixture.nextUuid(),
  now: () => performance.now(),
})
if (!opened.ok) { console.error('CHILD_OPEN_FAIL ' + opened.error.code); process.exit(2) }
const store = opened.value
const lease = new fixture.TestLease({ store: process.env.MRW_STORE, ownerInstance: '00000000-0000-4000-8000-00000000aa09', leaseNonce: 'b'.repeat(64) })
const recovered = await store.recover(lease, { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 60000 })
if (!recovered.ok) { console.error('CHILD_RECOVER_FAIL ' + recovered.error.code); process.exit(3) }
const result = store.commit(lease, recovered.value.gen, ${JSON.stringify(request)}, plan, ${JSON.stringify(proof)})
console.log('COMMIT_RESULT ' + JSON.stringify({ ok: result.ok, code: result.ok ? null : result.error.code, quarantined: store.quarantined }))
process.exit(0)`
    const child = await runSqliteChildFile(childScriptText, {
      ulimitBlocks: 512,
      env: {
        MRW_STORE: fixture.storeId,
        MRW_DIR: fixture.directory,
        MRW_IDENTITY: fixture.identityDirectory,
      },
    })
    expect(child.stderr).toBe('')
    expect(child.status).toBe(0)
    const childResult = JSON.parse(childOutputLine(child, 'COMMIT_RESULT')) as {
      ok: boolean
      code: string | null
      quarantined: boolean
    }
    expect(childResult).toEqual({ ok: false, code: 'outcome-unknown', quarantined: true })

    const reopened = unwrap(await fixture.open())
    const lease = fixture.createLease()
    const recovered = unwrap(await reopened.recover(lease, fixture.budget()))
    expect(recovered).toEqual({ gen: asU64('3'), rev: asU64('0') })
    expect(unwrap(reopened.receipt(lease, actor, request))).toBeNull()
    expect(unwrap(reopened.commitRecord(lease, request))).toBeNull()
    expect(unwrap(reopened.commitsForGen(lease))).toEqual([])
    const retryPlan = makePlan({ version: defaultStamp({ gen: '3' }) })
    const retried = unwrap(reopened.commit(lease, asU64('3'), asId('00000000-0000-4000-8000-0000000000f4'), retryPlan, fixture.registerProof(makePlanExecution(retryPlan))))
    expect(retried.rev).toBe('1')
    expect(unwrap(reopened.receipt(lease, actor, request))).toBeNull()
    expect(unwrap(reopened.commitsForGen(lease))).toHaveLength(1)
    await reopened.dispose()

    const raw = new DatabaseSync(fixture.registryPath, { readOnly: true })
    try {
      expect(raw.prepare('SELECT COUNT(*) AS n FROM commits').get()?.['n']).toBe(1)
      expect(raw.prepare('SELECT COUNT(*) AS n FROM receipt').get()?.['n']).toBe(1)
      expect(raw.prepare('SELECT COUNT(*) AS n FROM consumption').get()?.['n']).toBe(0)
    } finally {
      raw.close()
    }
  })
})

describe('SQLite lease fencing, high-water and budgets', () => {
  it('rejects stale owner terms and leases that no longer hold the kernel lock', async () => {
    const fixture = makeFixture()
    const store = unwrap(await fixture.open())
    const leaseA = fixture.createLease()
    expect(unwrap(await store.recover(leaseA, fixture.budget()))).toEqual({ gen: asU64('1'), rev: asU64('0') })
    const plan = makePlan({ version: defaultStamp() })
    const request = asId('00000000-0000-4000-8000-0000000000e1')
    const proof = fixture.registerProof(makePlanExecution(plan))

    const occupied = new TestLease({
      store: fixture.storeId,
      ownerInstance: asId(nextUuid()),
      leaseNonce: asHash(sha256Hex('occupied-nonce')),
    })
    occupied.lose('occupied: the kernel lease is held by another owner')
    expectFailure(await store.recover(occupied, fixture.budget()), 'lease-lost')

    const leaseB = fixture.createLease()
    expect(unwrap(await store.recover(leaseB, fixture.budget()))).toEqual({ gen: asU64('2'), rev: asU64('0') })
    expectFailure(store.commit(leaseA, asU64('1'), request, plan, proof), 'authority-changed')
    expectFailure(store.commit(leaseA, asU64('2'), request, plan, proof), 'authority-changed')
    expectFailure(store.read(makeKey(fixture.storeId), leaseA), 'authority-changed')
    expectFailure(await store.mutate(leaseA, asU64('2'), tx => ok(tx.meta.phase), fixture.budget()), 'authority-changed')
    const currentMeta = unwrap(store.info(leaseA))
    expect(currentMeta.gen).toBe('2')
    expect(currentMeta.ownerInstance).toBe(leaseB.ownerInstance)
    expect(unwrap(store.commit(leaseB, asU64('2'), request, plan, proof)).rev).toBe('1')

    const wrongStore = fixture.createLease({ store: asStoreId('store-other') })
    expectFailure(await store.recover(wrongStore, fixture.budget()), 'store-mismatch')
    await store.dispose()
  })

  it('advances high-water marks monotonically and rejects regression or same-revision digest conflicts', async () => {
    const fixture = makeFixture()
    const store = unwrap(await fixture.open())
    const identity = store.identity
    const storeId = fixture.storeId
    const digestA = asHash(sha256Hex('receipt-a'))
    const digestB = asHash(sha256Hex('receipt-b'))
    const digestC = asHash(sha256Hex('receipt-c'))
    expect(unwrap(identity.highWater(storeId))).toBeNull()

    expect(unwrap(identity.advanceHighWater({
      store: storeId,
      gen: asU64('1'),
      rev: asU64('1'),
      receiptDigest: digestA,
    }))).toEqual({ store: storeId, gen: asU64('1'), rev: asU64('1'), receiptDigest: digestA })
    expect(unwrap(identity.highWater(storeId))).toEqual({
      store: storeId,
      gen: asU64('1'),
      rev: asU64('1'),
      receiptDigest: digestA,
    })
    expect(unwrap(identity.advanceHighWater({ store: storeId, gen: asU64('1'), rev: asU64('1'), receiptDigest: digestA }))).toEqual({
      store: storeId,
      gen: asU64('1'),
      rev: asU64('1'),
      receiptDigest: digestA,
    })
    expect(unwrap(identity.advanceHighWater({ store: storeId, gen: asU64('1'), rev: asU64('2'), receiptDigest: digestB }))).toEqual({
      store: storeId,
      gen: asU64('1'),
      rev: asU64('2'),
      receiptDigest: digestB,
    })
    expectFailure(identity.advanceHighWater({ store: storeId, gen: asU64('1'), rev: asU64('2'), receiptDigest: digestC }), 'high-water-conflict')
    expectFailure(identity.advanceHighWater({ store: storeId, gen: asU64('1'), rev: asU64('1'), receiptDigest: digestA }), 'high-water-regression')
    expectFailure(identity.advanceHighWater({ store: storeId, gen: asU64('0'), rev: asU64('3'), receiptDigest: digestC }), 'high-water-regression')
    expect(unwrap(identity.advanceHighWater({ store: storeId, gen: asU64('2'), rev: asU64('2'), receiptDigest: digestB }))).toEqual({
      store: storeId,
      gen: asU64('2'),
      rev: asU64('2'),
      receiptDigest: digestB,
    })
    expect(unwrap(identity.advanceHighWater({ store: storeId, gen: asU64('2'), rev: asU64('3'), receiptDigest: digestC }))).toEqual({
      store: storeId,
      gen: asU64('2'),
      rev: asU64('3'),
      receiptDigest: digestC,
    })
    await store.dispose()

    const reopened = unwrap(await fixture.open())
    expect(unwrap(reopened.identity.highWater(storeId))).toEqual({
      store: storeId,
      gen: asU64('2'),
      rev: asU64('3'),
      receiptDigest: digestC,
    })
    await reopened.dispose()

    const initialEmpty = makeFixture()
    const emptyStore = unwrap(await initialEmpty.open())
    expect(unwrap(emptyStore.identity.highWater(initialEmpty.storeId))).toBeNull()
    expect(unwrap(emptyStore.identity.advanceHighWater({
      store: initialEmpty.storeId,
      gen: asU64('0'),
      rev: asU64('0'),
      receiptDigest: SQLITE_EMPTY_RECEIPT_DIGEST,
    }))).toEqual({
      store: initialEmpty.storeId,
      gen: asU64('0'),
      rev: asU64('0'),
      receiptDigest: SQLITE_EMPTY_RECEIPT_DIGEST,
    })
    expectFailure(emptyStore.identity.advanceHighWater({
      store: initialEmpty.storeId,
      gen: asU64('0'),
      rev: asU64('0'),
      receiptDigest: digestA,
    }), 'high-water-conflict')
    expectFailure(emptyStore.identity.advanceHighWater({
      store: initialEmpty.storeId,
      gen: asU64('1'),
      rev: asU64('0'),
      receiptDigest: digestA,
    }), 'high-water-conflict')
    await emptyStore.dispose()
  })

  it('fails closed on corrupt or missing identity records while the index is in use', async () => {
    const fixture = makeFixture()
    const { store } = await openRecovered(fixture)
    const digest = asHash(sha256Hex('receipt'))
    unwrap(store.identity.advanceHighWater({ store: fixture.storeId, gen: asU64('1'), rev: asU64('1'), receiptDigest: digest }))
    await store.dispose()
    const raw = new DatabaseSync(fixture.identityPath)
    raw.exec("UPDATE high_water SET receipt_digest = X'00'")
    raw.close()
    const reopened = unwrap(await fixture.open())
    const failure = expectFailure(reopened.identity.highWater(fixture.storeId), 'store-corrupt')
    expect(failure.message).toContain('digest')
    expect(reopened.identity.available).toBe(false)
    expectFailure(reopened.identity.binding(asId(nextUuid())), 'store-corrupt')
    expectFailure(reopened.identity.advanceHighWater({
      store: fixture.storeId,
      gen: asU64('2'),
      rev: asU64('2'),
      receiptDigest: digest,
    }), 'store-corrupt')
    await reopened.dispose()

    const missing = makeFixture()
    const missingStore = unwrap(await missing.open())
    const missingLease = missing.createLease()
    unwrap(await missingStore.recover(missingLease, missing.budget()))
    if (process.platform === 'win32') {
      // An open SQLite file denies deletion on NTFS. Deleting after close
      // must prevent the Store from reopening with a fresh identity.
      expect(() => unlinkSync(missing.identityPath)).toThrow()
      await missingStore.dispose()
      unlinkSync(missing.identityPath)
      expectFailure(await missing.open(), 'identity-missing')
      return
    }
    unlinkSync(missing.identityPath)
    expectFailure(missingStore.identity.highWater(missing.storeId), 'identity-missing')
    expectFailure(missingStore.identity.advanceHighWater({
      store: missing.storeId,
      gen: asU64('1'),
      rev: asU64('1'),
      receiptDigest: digest,
    }), 'identity-missing')
    await missingStore.dispose()
  })

  it('rejects high-water marks that are not canonical or exceed the SQLite range', async () => {
    const fixture = makeFixture()
    const { store } = await openRecovered(fixture)
    expectFailure(store.identity.advanceHighWater({
      store: fixture.storeId,
      gen: '9223372036854775808' as string as U64,
      rev: asU64('1'),
      receiptDigest: asHash(sha256Hex('receipt')),
    }), 'identity-invalid')
    expectFailure(store.identity.advanceHighWater({
      store: fixture.storeId,
      gen: asU64('1'),
      rev: asU64('1'),
      receiptDigest: 'not-a-digest' as string as ReturnType<typeof asHash>,
    }), 'identity-invalid')
    expect(unwrap(store.identity.highWater(fixture.storeId))).toBeNull()
    await store.dispose()
  })

  it('cancels or times out budgeted recovery and mutation without writing', async () => {
    let clock = 1_000
    const fixture = makeFixture({ now: () => clock })
    const store = unwrap(await fixture.open())
    const lease = fixture.createLease()
    const controller = new AbortController()
    const aborted = { signal: controller.signal, deadlineMonoMs: clock + 1_000 }
    controller.abort()
    expectFailure(await store.recover(lease, aborted), 'cancelled')
    const expired = { signal: new AbortController().signal, deadlineMonoMs: clock }
    expectFailure(await store.recover(lease, expired), 'timeout')
    const recovered = unwrap(await store.recover(lease, fixture.budget(500)))
    expect(recovered.gen).toBe('1')
    expectFailure(await store.mutate(lease, recovered.gen, tx => ok(tx.meta.phase), aborted), 'cancelled')
    expectFailure(await store.mutate(lease, recovered.gen, tx => ok(tx.meta.phase), expired), 'timeout')
    clock = 2_000
    expect(unwrap(await store.mutate(lease, recovered.gen, tx => ok(tx.meta.phase), fixture.budget(500)))).toBe('live')
    expect(unwrap(store.info(lease)).gen).toBe('1')
    await store.dispose()
  })
})
