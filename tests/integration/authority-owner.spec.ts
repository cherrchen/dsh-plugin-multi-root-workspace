import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { AdmissionDomain, Id, Receipt, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { authorityStorePaths } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { decodeAdmissionDomains } from '@dsh-plugin-multi-root-workspace/adapters/sqlite'
import { computeRoster } from '../../packages/authority/src/admission.ts'
import { asU64 } from '../support/application-memory.ts'
import { asId } from '../../packages/authority/src/plans.ts'
import { authorityFixtureDirectory, startAuthorityTestHost, type AuthorityTestHost } from '../support/authority-host.ts'

/**
 * S6-2 integration: Authority Owner and Follower over the real SQLite store,
 * native platform lease and physical identity, and the authenticated local
 * IPC transport.
 *
 * The harness process is Seatbelt-restricted, so these functional tests use
 * the explicit allowRestricted test mode; strict peer positive attestation is
 * covered by the IPC suite and reported as NOT_RUN on restricted hosts.
 */

let base: string
const hosts: AuthorityTestHost[] = []
const cleanups: Array<() => void> = []

beforeEach(() => {
  base = authorityFixtureDirectory('owner')
  cleanups.push(() => rmSync(base, { recursive: true, force: true }))
})

afterEach(async () => {
  for (const host of hosts.splice(0).reverse()) await host.dispose().catch(() => undefined)
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function layout() {
  const root = join(base, 'authority')
  const endpointDirectory = join(base, 'endpoints')
  mkdirSync(endpointDirectory, { recursive: true, mode: 0o700 })
  return { root, endpointDirectory }
}

function directory(name: string): string {
  const path = join(base, name)
  mkdirSync(path, { mode: 0o700, recursive: true })
  return path
}

function expectOk<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

async function ownerHost(primary: string, overrides: Partial<Parameters<typeof startAuthorityTestHost>[0]> = {}): Promise<AuthorityTestHost> {
  const paths = layout()
  const host = await startAuthorityTestHost({
    ...paths,
    primaryRoot: primary,
    allowRestricted: true,
    ...overrides,
  })
  hosts.push(host)
  return host
}

async function followerHost(owner: AuthorityTestHost, primary: string, overrides: Partial<Parameters<typeof startAuthorityTestHost>[0]> = {}): Promise<AuthorityTestHost> {
  const paths = layout()
  const host = await startAuthorityTestHost({
    ...paths,
    primaryRoot: primary,
    allowRestricted: true,
    store: owner.profile.store,
    profileId: owner.profile.id,
    anchor: owner.profile.anchor,
    bindingEpoch: owner.profile.bindingEpoch,
    ...overrides,
  })
  hosts.push(host)
  return host
}

function originRef(host: AuthorityTestHost) {
  return { session: host.origin.session, epoch: host.origin.epoch, hostRun: host.origin.hostRun }
}

function rowRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function readRegistration(database: string, run: Id) {
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    const row = db.prepare('SELECT phase, version, last_gen, domains FROM host_run WHERE run = ?').get(run)
    if (!row) throw new Error('missing host_run')
    const domains = expectOk(decodeAdmissionDomains(row.domains))
    return {
      phase: row.phase, version: String(row.version), generation: String(row.last_gen),
      versions: Object.fromEntries(domains.map(domain => [domain.scope, domain.version])),
    }
  } finally { db.close() }
}

function readRows(database: string) {
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    const grants: Array<{ m: string; access: string; incarnation: string }> = []
    for (const entry of db.prepare('SELECT m, access, incarnation FROM access_grant ORDER BY m').all()) {
      const row = rowRecord(entry)
      if (row === undefined || typeof row.m !== 'string' || typeof row.access !== 'string' || typeof row.incarnation !== 'string') {
        throw new Error('unexpected access_grant row')
      }
      grants.push({ m: row.m, access: row.access, incarnation: row.incarnation })
    }
    const members: Array<{ m: string; position: number; alias: string | null; alias_id: string | null }> = []
    for (const entry of db.prepare('SELECT m, position, alias, alias_id FROM member ORDER BY position').all()) {
      const row = rowRecord(entry)
      if (row === undefined || typeof row.m !== 'string' || typeof row.position !== 'number') {
        throw new Error('unexpected member row')
      }
      members.push({
        m: row.m,
        position: row.position,
        alias: typeof row.alias === 'string' ? row.alias : null,
        alias_id: typeof row.alias_id === 'string' ? row.alias_id : null,
      })
    }
    const metaRow = rowRecord(db.prepare('SELECT gen, rev FROM meta WHERE singleton = 1').get())
    if (metaRow === undefined || typeof metaRow.gen !== 'number' || typeof metaRow.rev !== 'number') {
      throw new Error('unexpected meta row')
    }
    const commitRow = rowRecord(db.prepare('SELECT COUNT(*) AS count FROM commits').get())
    if (commitRow === undefined || typeof commitRow.count !== 'number') throw new Error('unexpected commit count row')
    return { grants, members, meta: { gen: metaRow.gen, rev: metaRow.rev }, commits: commitRow.count }
  } finally {
    db.close()
  }
}

describe.runIf(process.platform === 'win32' || process.platform === 'darwin' || (process.platform === 'linux' && process.env.DSH_EXT4_ACCEPTANCE === '1'))('S6-2 Authority Owner over real adapters', () => {
  it('applies add, access, alias, order, skills, alias-id and removal mutations in order', async () => {
    const primary = directory('primary')
    const rootA = directory('root-a')
    const rootB = directory('root-b')
    const owner = await ownerHost(primary)
    expectOk(await owner.register())
    expectOk(await owner.bindOrigin())

    expectOk(await owner.addRoot(rootA, 'read-write'))
    expectOk(await owner.addRoot(rootB, 'read-only'))
    let view = expectOk(await owner.list())
    expect(view.rows.map(row => row.state)).toEqual(['available', 'available'])
    expect(view.rows.map(row => row.access)).toEqual(['read-write', 'read-only'])
    const memberA = view.rows[0]!.id
    const memberB = view.rows[1]!.id

    const aliased = expectOk(await owner.setAlias(memberA, '  Alpha  '))
    expect(aliased.rev).toBe('3')
    view = expectOk(await owner.list())
    expect(view.rows[0]!.alias).toBe('Alpha')

    expectOk(await owner.setAliasId(memberA, 'alpha-root'))
    const duplicateAliasId = await owner.setAliasId(memberB, 'alpha-root')
    expect(duplicateAliasId.ok ? '' : duplicateAliasId.error.code).toBe('invalid-alias-id')

    expectOk(await owner.setSkills(memberA, false))
    expectOk(await owner.reorder(memberB, memberA))
    view = expectOk(await owner.list())
    expect(view.rows.map(row => row.id)).toEqual([memberB, memberA])
    expect(view.rows.map(row => row.access)).toEqual(['read-only', 'read-write'])

    expectOk(await owner.setAccess(memberB, 'inherit'))
    view = expectOk(await owner.list())
    expect(view.rows.map(row => row.id)).toEqual([memberB, memberA])
    expect(view.rows[0]!.access).toBe('inherit')
    expect(view.rows[0]!.state).toBe('available')

    expectOk(await owner.revokeRoot(memberA))
    view = expectOk(await owner.list())
    expect(view.rows.map(row => row.id)).toEqual([memberB])
    expectOk(await owner.removeRoot(memberB))
    view = expectOk(await owner.list())
    expect(view.rows).toEqual([])
  })

  it.each(['removeRoot', 'revokeRoot'] as const)('appends after %s without changing surviving grants or order', async operation => {
    const owner = await ownerHost(directory('primary'))
    expectOk(await owner.register())
    expectOk(await owner.bindOrigin())
    const database = authorityStorePaths(hostRoot(owner), owner.profile.store).database
    for (const name of ['a', 'b', 'c']) expectOk(await owner.addRoot(directory(name), 'read-write'))
    const before = readRows(database)
    const removed = before.members[operation === 'removeRoot' ? 0 : 1]!.m
    expectOk(await owner[operation](removed))
    expectOk(await owner.addRoot(directory('d'), 'read-only'))

    const after = readRows(database)
    const survivors = before.members.filter(row => row.m !== removed)
    expect(after.members.slice(0, 2).map(row => row.m)).toEqual(survivors.map(row => row.m))
    expect(after.members.map(row => row.position)).toEqual([0, 1, 2])
    expect(after.grants.filter(row => row.m !== after.members[2]!.m)).toEqual(before.grants.filter(row => row.m !== removed))
    expect(after.meta.rev).toBe(before.meta.rev + 2)
    expect(after.commits).toBe(before.commits + 2)
  })

  it('keeps independent grants for the same physical root across two WorkspaceKeys (VOR-04)', async () => {
    const primaryA = directory('primary-a')
    const primaryB = directory('primary-b')
    const shared = directory('shared-root')
    const owner = await ownerHost(primaryA)
    const second = await followerHost(owner, primaryB)
    for (const host of [owner, second]) {
      expectOk(await host.register())
      expectOk(await host.bindOrigin())
    }
    expectOk(await owner.addRoot(shared, 'read-write'))
    expectOk(await second.addRoot(shared, 'read-write'))

    const dbPath = authorityStorePaths(hostRoot(owner), owner.profile.store).database
    const viewA = expectOk(await owner.list())
    const viewB = expectOk(await second.list())
    const memberA = viewA.rows[0]!.id
    const memberB = viewB.rows[0]!.id
    const before = readRows(dbPath)
    expect(before.grants).toHaveLength(2)
    const grantA = before.grants.find(row => row.m === memberA)!
    const grantB = before.grants.find(row => row.m === memberB)!
    expect(grantA.access).toBe('read-write')
    expect(grantB.access).toBe('read-write')
    expect(grantA.incarnation).not.toBe(grantB.incarnation)
    expect(memberA).not.toBe(memberB)
    expect(viewA.rows[0]!.state).toBe('available')
    expect(viewB.rows[0]!.state).toBe('available')

    expectOk(await owner.setAccess(memberA, 'read-only'))
    const after = readRows(dbPath)
    const lowered = after.grants.find(row => row.m === memberA)!
    const untouched = after.grants.find(row => row.m === memberB)!
    expect(lowered.access).toBe('read-only')
    expect(lowered.incarnation).not.toBe(grantA.incarnation)
    expect(untouched.access).toBe('read-write')
    expect(untouched.incarnation).toBe(grantB.incarnation)

    const afterA = expectOk(await owner.list())
    const afterB = expectOk(await second.list())
    expect(afterA.rows[0]!.access).toBe('read-only')
    expect(afterB.rows[0]!.access).toBe('read-write')
    expect(afterB.rows[0]!.state).toBe('available')
    // The other Workspace's incarnation and member row are untouched.
    expect(afterB.version.incarnations).toEqual([grantB.incarnation as Id])
    expect(afterA.version.incarnations).toEqual([lowered.incarnation as Id])
    expect(afterB.version.incarnations).not.toEqual(afterA.version.incarnations)
  })

  it('refreshes classification without writing the database or advancing the revision', async () => {
    const primary = directory('primary')
    const additional = directory('root-a')
    const owner = await ownerHost(primary)
    expectOk(await owner.register())
    expectOk(await owner.bindOrigin())
    expectOk(await owner.addRoot(additional, 'read-write'))
    const database = authorityStorePaths(hostRoot(owner), owner.profile.store).database
    const before = expectOk(await owner.refresh())
    const rowsBefore = readRows(database)
    const dbBytesBefore = readFileSync(database)
    const view = expectOk(await owner.refresh())
    const rowsAfter = readRows(database)
    expect(view.version.rev).toBe(before.version.rev)
    expect(Number(view.version.rev)).toBe(rowsBefore.meta.rev)
    expect(rowsAfter.meta.rev).toBe(rowsBefore.meta.rev)
    expect(rowsAfter.commits).toBe(rowsBefore.commits)
    expect(readFileSync(database).equals(dbBytesBefore)).toBe(true)
    expect(view.rows[0]?.state).toBe('available')

    rmSync(additional, { recursive: true, force: true })
    const afterDelete = expectOk(await owner.list())
    expect(afterDelete.rows[0]?.state).toBe('missing')
    expect(afterDelete.version.rev).toBe(before.version.rev)
    expect(Number(afterDelete.version.rev)).toBe(rowsBefore.meta.rev)
    expect(readRows(database).meta.rev).toBe(rowsBefore.meta.rev)
  })

  it('binds confirmation to plan drift, replay and receipt queries across Owner and Follower', async () => {
    const primary = directory('primary')
    const rootA = directory('root-a')
    const rootB = directory('root-b')
    const owner = await ownerHost(primary, { ownerOptions: { planTtlMs: 60_000 } })
    const follower = await followerHost(owner, primary)
    for (const host of [owner, follower]) {
      expectOk(await host.register())
      expectOk(await host.bindOrigin())
    }

    // Drift: approve a plan, then let another commit advance the revision.
    const candidateA = owner.references.candidates.bind(rootA)
    const planA = expectOk(await owner.facade.propose({ kind: 'add', candidate: candidateA, access: 'read-only', origin: originRef(owner) }, owner.budget))
    const interactionA = expectOk(await owner.facade.bindInteraction(planA.id, owner.budget))
    const tokenA = expectOk(await owner.facade.approve(planA.id, interactionA, owner.budget))

    const candidateB = owner.references.candidates.bind(rootB)
    const planB = expectOk(await owner.facade.propose({ kind: 'add', candidate: candidateB, access: 'read-only', origin: originRef(owner) }, owner.budget))
    const interactionB = expectOk(await owner.facade.bindInteraction(planB.id, owner.budget))
    const tokenB = expectOk(await owner.facade.approve(planB.id, interactionB, owner.budget))
    const requestB = asId(randomUUID())
    const receiptB = expectOk(await owner.facade.submit(planB.id, tokenB, requestB, owner.budget))
    const drifted = await owner.facade.submit(planA.id, tokenA, asId(randomUUID()), owner.budget)
    expect(drifted.ok ? '' : drifted.error.code).toBe('plan-mismatch')
    expect(expectOk(await owner.list()).rows).toHaveLength(1)

    // Replay of a consumed token is refused; receipt lookup returns the original receipt.
    const replay = await owner.facade.submit(planB.id, tokenB, requestB, owner.budget)
    expect(replay.ok ? '' : replay.error.code).toBe('capability-used')
    const ownerReceipt = expectOk(await owner.receipt(requestB))
    expect(ownerReceipt).toEqual(receiptB)
    expect(expectOk(await follower.receipt(requestB))).toEqual(receiptB)
    const followerView = expectOk(await follower.list())
    expect(followerView.version.rev).toBe(expectOk(await owner.list()).version.rev)

    // A mutation proposed and confirmed through the Follower commits through the same Authority.
    expectOk(await follower.addRoot(directory('root-c'), 'read-write'))
    expect(expectOk(await owner.list()).rows).toHaveLength(2)
  })

  it('restores selected prior-term grants after takeover and refuses unconfirmed writes', async () => {
    const primary = directory('primary')
    const rootA = directory('root-a')
    const rootB = directory('root-b')
    const first = await ownerHost(primary)
    expectOk(await first.register())
    expectOk(await first.bindOrigin())
    expectOk(await first.addRoot(rootA, 'read-write'))
    expectOk(await first.addRoot(rootB, 'read-write'))
    const members = expectOk(await first.list()).rows.map(row => row.id)
    const memberA = members[0]!
    const memberB = members[1]!
    const firstGeneration = first.authorityHost.generation

    // Stop the first Owner; a second Host takes over the same Store with gen + 1.
    const root = hostRoot(first)
    const endpointDirectory = hostDirectory(first)
    await first.dispose()
    hosts.splice(hosts.indexOf(first), 1)
    const second = await startAuthorityTestHost({
      root,
      endpointDirectory,
      primaryRoot: primary,
      allowRestricted: true,
      store: first.profile.store,
      profileId: first.profile.id,
      anchor: first.profile.anchor,
      bindingEpoch: first.profile.bindingEpoch,
      run: asId(randomUUID()),
    })
    hosts.push(second)
    expect(second.authorityHost.role).toBe('owner')
    expect(BigInt(second.authorityHost.generation)).toBe(BigInt(firstGeneration) + 1n)
    expectOk(await second.register())
    expectOk(await second.bindOrigin())

    const view = expectOk(await second.list())
    expect(view.rows.map(row => row.state)).toEqual(['available', 'available'])
    const writeInvocation = (targets: { member: Id; components: string[] }[]) => ({
      ...second.invocation(targets),
      kind: 'write',
    })
    const lockedA = await second.facade.admit(writeInvocation([{ member: memberA, components: [] }]), second.budget)
    expect(lockedA.ok ? '' : lockedA.error.code).toBe('restore-required')
    const readA = await second.facade.admit({ ...second.invocation([{ member: memberA, components: [] }]), kind: 'read' }, second.budget)
    expect(readA.ok).toBe(true)

    // A grant added in the current term is exempt from the restore roster.
    const added = expectOk(await second.addRoot(directory('root-c'), 'read-write'))
    expect(added.request).toBeTruthy()
    const addedMember = expectOk(await second.list()).rows.find(row => row.id !== memberA && row.id !== memberB)!.id
    const writeNew = await second.facade.admit(writeInvocation([{ member: addedMember, components: [] }]), second.budget)
    expect(writeNew.ok).toBe(true)
    // Revoking a member removes it from the restore roster; it cannot be resurrected.
    expectOk(await second.revokeRoot(addedMember))
    const revokedRestore = await second.restore({ kind: 'restore', members: [{ member: addedMember, access: 'read-write' }] })
    expect(revokedRestore.ok ? '' : revokedRestore.error.code).toBe('revive-target-changed')

    const wrongAccess = await second.restore({ kind: 'restore', members: [{ member: memberA, access: 'read-only' }] })
    expect(wrongAccess.ok ? '' : wrongAccess.error.code).toBe('revive-target-changed')
    const unknownTarget = await second.restore({ kind: 'restore', members: [{ member: asId(randomUUID()), access: 'read-write' }] })
    expect(unknownTarget.ok ? '' : unknownTarget.error.code).toBe('revive-target-changed')
    expect((await second.restore({ kind: 'restore', members: [{ member: memberA, access: 'read-write' }] })).ok).toBe(true)
    const afterRestoreA = await second.facade.admit(writeInvocation([{ member: memberA, components: [] }]), second.budget)
    expect(afterRestoreA.ok).toBe(true)
    if (afterRestoreA.ok) {
      expect(afterRestoreA.value.rights).toEqual([{ target: { member: memberA, components: [] }, access: 'write' }])
      expect(afterRestoreA.value.stamps.length).toBeGreaterThan(0)
    }
    // Unselected members stay locked.
    const stillLockedB = await second.facade.admit(writeInvocation([{ member: memberB, components: [] }]), second.budget)
    expect(stillLockedB.ok ? '' : stillLockedB.error.code).toBe('restore-required')
    expect((await second.restore({ kind: 'restore', members: [{ member: memberB, access: 'read-write' }] })).ok).toBe(true)
    expect((await second.facade.admit(writeInvocation([
      { member: memberA, components: [] },
      { member: memberB, components: [] },
    ]), second.budget)).ok).toBe(true)

    // A grant from the previous generation cannot be restored twice.
    const again = await second.restore({ kind: 'restore', members: [{ member: memberA, access: 'read-write' }] })
    expect(again.ok ? '' : again.error.code).toBe('revive-target-changed')
  })

  it('requires barrier and blocked closure seals for tightening, then blocks and resumes admission', async () => {
    const primary = directory('primary')
    const rootA = directory('root-a')
    const rootB = directory('root-b')
    const owner = await ownerHost(primary)
    const scope = sha256Hex('domain-scope')
    const routeLocal = asId('route-local')
    const domain: AdmissionDomain = {
      key: owner.key,
      scope,
      version: '0' as never,
      use: 'grant',
      routes: [{ id: routeLocal, class: 'local' }],
    }
    expectOk(await owner.bindOrigin())
    const registration = await owner.register([domain])
    expectOk(registration)
    expectOk(await owner.addRoot(rootA, 'read-write'))
    const memberA = expectOk(await owner.list()).rows[0]!.id
    expectOk(await owner.addRoot(rootB, 'read-write'))
    const memberB = expectOk(await owner.list()).rows[1]!.id
    const binding = sha256Hex('binding:' + owner.profile.run)
    const rosterFor = (version: typeof domain.version) => computeRoster([{
      run: owner.profile.run,
      bindingDigest: binding,
      domains: [{ ...domain, version }],
      phase: 'admitted',
    }], [owner.key])
    const barrierBase = (plan: { id: Id; digest: string; version: { rev: string } }, change: Id, epoch: string, base: string) => ({
      change,
      epoch: epoch as never,
      scope: plan.digest as never,
      base: base as never,
      roster: rosterFor(expectOk(registration)),
      binding,
      keys: [owner.key],
    })

    const plan = expectOk(await owner.facade.propose({ kind: 'remove', member: memberA, origin: originRef(owner) }, owner.budget))
    const interaction = expectOk(await owner.facade.bindInteraction(plan.id, owner.budget))
    const token = expectOk(await owner.facade.approve(plan.id, interaction, owner.budget))
    const request = asId(randomUUID())
    const unsealed = await owner.facade.submit(plan.id, token, request, owner.budget)
    expect(unsealed.ok ? '' : unsealed.error.code).toBe('closing-required')
    expect(expectOk(await owner.list()).rows).toHaveLength(2)

    const barrier = barrierBase(plan, plan.id, owner.authorityHost.generation, plan.version.rev)
    expectOk(await owner.facade.barrier(barrier, owner.budget))
    const admitWhileClosed = await owner.facade.admit({ ...owner.invocation([{ member: memberB, components: [] }]), kind: 'read' }, owner.budget)
    expect(admitWhileClosed.ok ? '' : admitWhileClosed.error.code).toBe('closing-required')
    const badSeal = await owner.facade.blocked({
      ...barrier,
      sealed: [{ scope, version: '1' as never, routes: [asId('other-route')], binding, entryClosed: sha256Hex('e'), copiesInvalidated: sha256Hex('c'), queueDisposition: sha256Hex('q') }],
    }, owner.budget)
    expect(badSeal.ok ? '' : badSeal.error.code).toBe('seal-invalid')
    const claimed = { scope, version: expectOk(registration), routes: [routeLocal], binding,
      entryClosed: sha256Hex('e'), copiesInvalidated: sha256Hex('c'), queueDisposition: sha256Hex('q') }
    expect(await owner.facade.blocked({ ...barrier, sealed: [claimed] }, owner.budget))
      .toMatchObject({ error: { code: 'seal-invalid' } })
    const seal = owner.closures.close(owner.profile.run, { ...domain, version: claimed.version }, { kind: 'blocked', barrier })
    for (const field of ['entryClosed', 'copiesInvalidated', 'queueDisposition'] as const) {
      const mismatch = { ...seal, [field]: claimed[field] }
      expect(await owner.facade.blocked({ ...barrier, sealed: [mismatch] }, owner.budget))
        .toMatchObject({ error: { code: 'seal-invalid' } })
    }
    expectOk(await owner.facade.blocked({ ...barrier, sealed: [seal] }, owner.budget))
    const database = authorityStorePaths(hostRoot(owner), owner.profile.store).database
    const before = readRows(database)
    // The same immutable record must still resolve both before and inside
    // BEGIN IMMEDIATE. Neither denial may consume the request or free the key.
    for (const unavailableAt of [1, 2]) {
      let reads = 0
      owner.closures.read = row => ++reads === unavailableAt ? undefined : row
      expect(await owner.facade.submit(plan.id, token, request, owner.budget))
        .toMatchObject({ error: { code: 'closing-required' } })
      expect(reads).toBe(unavailableAt)
      expect(readRows(database)).toEqual(before)
      expect(await owner.facade.admit({ ...owner.invocation([{ member: memberB, components: [] }]), kind: 'read' }, owner.budget))
        .toMatchObject({ error: { code: 'closing-required' } })
    }
    owner.closures.read = row => row
    const committed = expectOk(await owner.facade.submit(plan.id, token, request, owner.budget))
    expect((await owner.facade.admit({ ...owner.invocation([{ member: memberB, components: [] }]), kind: 'read' }, owner.budget)).ok).toBe(false)
    const resume = () => owner.facade.resume({ ...barrier, revision: committed.rev, decision: 'committed' }, owner.budget)
    const read = () => owner.facade.admit({ ...owner.invocation([{ member: memberB, components: [] }]), kind: 'read' }, owner.budget)
    owner.closures.read = () => undefined
    expect(await resume()).toMatchObject({ error: { code: 'closing-required' } })
    owner.closures.read = row => row
    const old = { ...domain, version: claimed.version }
    const [settled, delayed] = await Promise.all([resume(), owner.register([old])])
    expect(settled).toEqual({ ok: true, value: committed.rev })
    expect(delayed).toMatchObject({ error: { code: 'closing-required' } })
    expect(await resume()).toMatchObject({ error: { code: 'barrier-not-found' } })
    expect(await owner.facade.blocked({ ...barrier, sealed: [seal] }, owner.budget))
      .toMatchObject({ error: { code: 'barrier-mismatch' } })
    expect(await read()).toMatchObject({ error: { code: 'closing-required' } })
    expect(await owner.register([old])).toMatchObject({ error: { code: 'closing-required' } })
    expect(readRegistration(database, owner.profile.run).version).toBe(old.version)
    owner.closures.recheck(seal, { decision: 'committed', revision: committed.rev, currentRev: committed.rev,
      version: old.version, capabilities: sha256Hex('capabilities'), capabilityEpoch: asU64('1') })
    const next = expectOk(await owner.register([old]))
    expect(BigInt(next)).toBe(BigInt(old.version) + 1n)
    expect(expectOk(await read()).stamps[0]?.registration).toBe(next)
    expect(await owner.register([old])).toMatchObject({ error: { code: 'domain-version-mismatch' } })

    // An aborted barrier releases the keys without committing the plan.
    const plan2 = expectOk(await owner.facade.propose({ kind: 'remove', member: memberB, origin: originRef(owner) }, owner.budget))
    const interaction2 = expectOk(await owner.facade.bindInteraction(plan2.id, owner.budget))
    const token2 = expectOk(await owner.facade.approve(plan2.id, interaction2, owner.budget))
    const barrier2 = { ...barrierBase(plan2, plan2.id, owner.authorityHost.generation, plan2.version.rev), roster: rosterFor(next) }
    expectOk(await owner.facade.barrier(barrier2, owner.budget))
    const abort = () => owner.facade.resume({ ...barrier2, revision: plan2.version.rev, decision: 'aborted' }, owner.budget)
    expect(await abort()).toMatchObject({ error: { code: 'closing-required' } })
    expect(await read()).toMatchObject({ error: { code: 'closing-required' } })
    owner.closures.cancelBeforeClose(owner.profile.run, { ...domain, version: next }, barrier2)
    const aborted = expectOk(await abort())
    expect(aborted).toBe(plan2.version.rev)
    expect(expectOk(await read()).stamps[0]?.registration).toBe(next)
    const afterAbort = await owner.facade.submit(plan2.id, token2, asId(randomUUID()), owner.budget)
    expect(afterAbort.ok ? '' : afterAbort.error.code).toBe('closing-required')
    expectOk(await owner.facade.cancel(plan2.id, owner.budget))
  })

  it('requires all affected peers to renew closed versions after abort and preserves unrelated domains', async () => {
    const primary = directory('primary')
    const owner = await ownerHost(primary)
    const follower = await followerHost(owner, primary)
    const peers = [owner, follower]
    const key = owner.key
    const local: AdmissionDomain = { key, version: asU64('0'), scope: sha256Hex('local'),
      use: 'grant', routes: [{ id: asId('local'), class: 'local' }] }
    const other = { ...local, key: { ...key, primarySpelling: directory('other') }, scope: sha256Hex('other') }
    const roster = []
    for (const host of peers) {
      expectOk(await host.bindOrigin())
      const version = expectOk(await host.register([local, other]))
      roster.push({ run: host.profile.run, bindingDigest: sha256Hex('binding:' + host.profile.run),
        domains: [local, other].map(input => ({ ...input, version })), phase: 'held' as const })
    }
    expectOk(await owner.addRoot(directory('extra'), 'read-write'))
    const member = expectOk(await owner.list()).rows[0]!.id
    const plan = expectOk(await owner.facade.propose({ kind: 'remove', member, origin: originRef(owner) }, owner.budget))
    const database = authorityStorePaths(hostRoot(owner), owner.profile.store).database
    const before = readRows(database)
    const controllers = []
    for (const [index, host] of peers.entries()) {
      const { run, domains, bindingDigest: binding } = roster[index]!
      const barrier = { change: plan.id, epoch: owner.authorityHost.generation, base: plan.version.rev,
        scope: plan.digest, binding, roster: computeRoster(roster, [key]) }
      expectOk(await host.facade.barrier({ ...barrier, keys: [key] }, host.budget))
      const seal = owner.closures.close(run, domains[0]!, { kind: 'blocked', barrier })
      controllers.push({
        run,
        blocked: () => host.facade.blocked({ ...barrier, sealed: [seal] }, host.budget),
        abort: () => host.facade.resume({ ...barrier, revision: plan.version.rev, decision: 'aborted' }, host.budget),
        renew: () => host.register(domains),
        check: () => owner.closures.recheck(seal, { decision: 'aborted', revision: plan.version.rev, currentRev: plan.version.rev,
          version: domains[0]!.version, capabilities: sha256Hex('capabilities'), capabilityEpoch: asU64('1') }),
      })
    }
    const read = (host: AuthorityTestHost) =>
      host.facade.admit({ ...host.invocation([{ member, components: [] }]), kind: 'read' }, host.budget)
    const first = controllers[0]!
    const second = controllers[1]!
    // Closure happened, but the second blocked frame has not arrived.
    expect(await second.abort()).toMatchObject({ error: { code: 'closing-required' } })
    expectOk(await first.blocked())
    expectOk(await first.abort())
    first.check()
    expect(await first.renew()).toMatchObject({ error: { code: 'closing-required' } })
    expectOk(await second.blocked())
    expectOk(await second.abort())
    const next = expectOk(await first.renew())
    expect(await read(owner)).toMatchObject({ error: { code: 'closing-required' } })
    expect(await read(follower)).toMatchObject({ error: { code: 'closing-required' } })
    second.check()
    expect(expectOk(await second.renew())).toBe(next)
    expect(next).toBe('2')
    for (const host of peers) {
      const versions = readRegistration(database, host.profile.run).versions
      expect(versions).toEqual({ [local.scope]: next, [other.scope]: '1' })
      const admitted = expectOk(await read(host))
      expect(admitted.stamps.map(entry => entry.registration)).toEqual([next, next])
    }
    expect(readRows(database)).toEqual(before)
    expectOk(await owner.facade.cancel(plan.id, owner.budget))
  })

  it('keeps surviving domain versions and refuses retired keys until fresh registration', async () => {
    const owner = await ownerHost(directory('primary'))
    const first: AdmissionDomain = {
      key: owner.key, scope: sha256Hex('first'), version: asU64('0'), use: 'grant',
      routes: [{ id: asId('ordered'), class: 'ordered' }],
    }
    const second = { ...first, scope: sha256Hex('second'), key: { ...first.key, primarySpelling: directory('second') } }
    expectOk(await owner.bindOrigin())
    const version = expectOk(await owner.register([first, second]))
    const database = authorityStorePaths(hostRoot(owner), owner.profile.store).database
    const registration = () => readRegistration(database, owner.profile.run)
    expectOk(await owner.addRoot(directory('extra'), 'read-write'))
    const member = expectOk(await owner.list()).rows[0]!.id
    const read = () => owner.facade.admit({ ...owner.invocation([{ member, components: [] }]), kind: 'read' }, owner.budget)
    const before = expectOk(await read())
    expect(before.stamps[0]?.registration).toBe(version)
    const claim = {
      version, keys: [first.key], retirement: sha256Hex('closed'),
      sealed: [{ scope: first.scope, version, routes: [], binding: sha256Hex('binding:' + owner.profile.run),
        entryClosed: sha256Hex('entry'), copiesInvalidated: sha256Hex('copies'), queueDisposition: sha256Hex('queue') }],
    }
    const unproven = registration()
    expect(await owner.facade.retire(claim, owner.budget)).toMatchObject({ error: { code: 'retirement-incomplete' } })
    expect(registration()).toEqual(unproven)
    const seal = owner.closures.close(owner.profile.run, { ...first, version }, {
      kind: 'retire', version, retirement: claim.retirement, protection: 'ended', nativeClean: true,
    })
    const retirement = { ...claim, sealed: [seal] }
    const [retired, queued] = await Promise.all([owner.facade.retire(retirement, owner.budget), read()])
    const next = expectOk(retired)
    expect(registration()).toMatchObject({ version: next, versions: { [second.scope]: version } })
    expect(registration().versions).not.toHaveProperty(first.scope)
    expect(queued).toMatchObject({ ok: false, error: { code: 'registration-required' } })
    expect(await read()).toMatchObject({ ok: false, error: { code: 'registration-required' } })
    const latest = expectOk(await owner.register([first, { ...second, version }], next))
    expect(BigInt(latest)).toBe(BigInt(next) + 1n)
    const kept = { [first.scope]: latest, [second.scope]: version }
    expect(registration().versions).toEqual(kept)
    expect(await owner.facade.retire({ ...retirement, version: latest }, owner.budget)).toMatchObject({
      ok: false, error: { code: 'seal-invalid' },
    })
    const after = expectOk(await read())
    expect(after.stamps[0]?.registration).toBe(latest)
    expect(after.snapshot).not.toBe(before.snapshot)

    const { store, id, run, anchor } = owner.profile
    const committed = readRows(database)
    await owner.dispose()
    hosts.splice(hosts.indexOf(owner), 1)
    const restarted = await ownerHost(first.key.primarySpelling, { store, profileId: id, run, anchor })
    expectOk(await restarted.bindOrigin())
    const generation = restarted.authorityHost.generation
    expect(BigInt(generation)).toBe(BigInt(after.stamps[0]!.gen) + 1n)
    const uncertain = { phase: 'uncertain', generation, version: latest, versions: kept }
    expect(registration()).toEqual(uncertain)
    const target = [{ member, components: [] }]
    const admit = (kind: 'read' | 'write') =>
      restarted.facade.admit({ ...restarted.invocation(target), kind }, restarted.budget)
    expect(await admit('read')).toMatchObject({ error: { code: 'registration-required' } })
    expect(await restarted.register([first, second], version)).toMatchObject({ error: { code: 'stale-registration' } })
    expect(await restarted.register([{ ...first, version }, { ...second, version }], latest))
      .toMatchObject({ error: { code: 'domain-version-mismatch' } })
    expect(registration()).toEqual(uncertain)
    const renewed = expectOk(await restarted.register([{ ...first, version: latest }, { ...second, version }], latest))
    expect(BigInt(renewed)).toBe(BigInt(latest) + 1n)
    const held = { phase: 'held', generation, version: renewed, versions: { [first.scope]: renewed, [second.scope]: renewed } }
    expect(registration()).toEqual(held)
    expect(await restarted.facade.retire({
      ...retirement, version: renewed, sealed: retirement.sealed.map(seal => ({ ...seal, version: latest })),
    }, restarted.budget)).toMatchObject({ error: { code: 'seal-invalid' } })
    expect(await admit('write')).toMatchObject({ error: { code: 'restore-required' } })
    expect(registration()).toEqual(held)
    const fresh = expectOk(await admit('read'))
    expect(fresh.stamps).toMatchObject([{ registration: renewed, gen: generation, rev: after.stamps[0]!.rev }])
    expect(registration()).toEqual({ ...held, phase: 'admitted' })
    expect(readRows(database)).toEqual({ ...committed, meta: { ...committed.meta, gen: Number(generation) } })
    const restored = expectOk(await restarted.restore({ kind: 'restore', members: [{ member, access: 'read-write' }] }))
    expect(expectOk(await admit('write')).stamps).toMatchObject([{ registration: renewed, gen: generation, rev: restored.rev }])
  })

  it.each(['reconnect', 'committed', 'takeover', 'lost-resume', 'unresolved'] as const)('requires fresh local inventory after %s before admitting the affected key', async loss => {
    const primary = directory('primary')
    const owner = await ownerHost(primary)
    const peer = await followerHost(owner, primary)
    const { store, id: profileId, anchor } = owner.profile
    const { run, bindingEpoch } = peer.profile
    const database = authorityStorePaths(hostRoot(owner), store).database
    const row = () => readRegistration(database, run)
    const key = owner.key
    const ordered: AdmissionDomain = { key, scope: sha256Hex('ordered'), version: asU64('0'),
      use: 'grant', routes: [{ id: asId('ordered'), class: 'ordered' }] }
    const local: AdmissionDomain = { key, scope: sha256Hex('local'), version: asU64('0'),
      use: 'grant', routes: [{ id: asId('local'), class: 'local' }] }
    expectOk(await owner.bindOrigin())
    expectOk(await peer.bindOrigin())
    const ownerVersion = expectOk(await owner.register([ordered]))
    const original = { ...local, version: expectOk(await peer.register([local])) }
    expectOk(await owner.addRoot(directory('extra'), 'read-write'))
    const member = expectOk(await owner.list()).rows[0]!.id
    const binding = sha256Hex('binding:' + run)
    const plan = expectOk(await owner.facade.propose({ kind: 'access', access: 'read-only', member, origin: originRef(owner) }, owner.budget))
    const barrier = { change: plan.id, epoch: owner.authorityHost.generation, scope: plan.digest, base: plan.version.rev, binding,
      roster: computeRoster([
        { run, bindingDigest: binding, domains: [original], phase: 'held' },
        { run: owner.profile.run, bindingDigest: sha256Hex('binding:' + owner.profile.run),
          domains: [{ ...ordered, version: ownerVersion }], phase: 'held' },
      ], [key]) }
    expectOk(await peer.facade.barrier({ ...barrier, keys: [key] }, peer.budget))
    const seal = owner.closures.close(run, original, { kind: 'blocked', barrier })
    expectOk(await peer.facade.blocked({ ...barrier, sealed: [seal] }, peer.budget))
    const request = asId(randomUUID())
    let active = owner
    let revision = barrier.base
    const submitted = loss === 'committed' || loss === 'lost-resume'
    let receipt: Receipt | undefined
    if (submitted) {
      const interaction = expectOk(await owner.facade.bindInteraction(plan.id, owner.budget))
      const token = expectOk(await owner.facade.approve(plan.id, interaction, owner.budget))
      const committed = expectOk(await owner.facade.submit(plan.id, token, request, owner.budget))
      if (loss === 'lost-resume') receipt = committed
      else expect(expectOk(await owner.facade.receipt(owner.origin, request, owner.budget))).toEqual(committed)
      revision = committed.rev
    }
    const decision = submitted ? 'committed' as const : 'aborted' as const
    const resume = { ...barrier, revision, decision }
    if (loss !== 'takeover') {
      if (loss !== 'lost-resume' && loss !== 'unresolved') {
        expectOk(await peer.facade.resume(resume, peer.budget))
        if (!submitted) expectOk(await owner.facade.cancel(plan.id, owner.budget))
      }
      await peer.dispose()
      hosts.splice(hosts.indexOf(peer), 1)
      await expect.poll(() => row().phase).toBe('uncertain')
    } else {
      await owner.dispose()
      hosts.splice(hosts.indexOf(owner), 1)
      await peer.dispose()
      hosts.splice(hosts.indexOf(peer), 1)
      active = await ownerHost(primary, { store, profileId, anchor })
      expectOk(await active.bindOrigin())
      expectOk(await active.register([ordered]))
      expect(BigInt(active.authorityHost.generation)).toBe(BigInt(barrier.epoch) + 1n)
    }
    const lost = row()
    expect(lost).toMatchObject({ phase: 'uncertain', generation: active.authorityHost.generation,
      versions: { [local.scope]: original.version } })
    const admit = (host: AuthorityTestHost, kind: 'read' | 'write') =>
      host.facade.admit({ ...host.invocation([{ member, components: [] }]), kind }, host.budget)
    expect(await admit(active, 'read')).toMatchObject({ error: { code: 'closing-required' } })
    const unrelated = await followerHost(active, directory('unrelated'))
    expectOk(await unrelated.bindOrigin())
    expectOk(await unrelated.register())
    expectOk(await unrelated.addRoot(directory('separate'), 'read-only'))
    const separate = expectOk(await unrelated.list()).rows[0]!.id
    expectOk(await unrelated.facade.admit({ ...unrelated.invocation([{ member: separate, components: [] }]), kind: 'read' }, unrelated.budget))
    const next = await followerHost(active, primary, { run })
    expectOk(await next.bindOrigin())
    const runtime = {
      run, processInstance: sha256Hex('process:' + run), install: sha256Hex('install'), bindingEpoch,
      composition: sha256Hex('updated'), compositionEpoch: asU64('2'), capabilityEpoch: asU64('2'),
      mode: 'native' as const, capabilities: sha256Hex('updated-capabilities'),
    }
    const version = asU64(lost.version)
    const fresh = sha256Hex('new-binding')
    const attempt = (digest = fresh) => next.facade.register({ binding: digest, runtime, version, domains: [original] }, next.budget)
    expect(await attempt(binding)).toMatchObject({ error: { code: 'closing-required' } })
    expect(await attempt()).toMatchObject({ error: { code: 'closing-required' } })
    expect(row()).toEqual(lost)
    const before = readRows(database)
    const currentRev = asU64(String(before.meta.rev))
    active.closures.recover(fresh, {
      run, processInstance: runtime.processInstance, install: runtime.install, bindingEpoch, lastGen: active.authorityHost.generation,
      domains: [original], version, bindingDigest: binding, phase: 'uncertain', retirementProof: null,
    }, runtime, currentRev, loss === 'takeover' ? [] : [
      { scope: original.scope, barrier, decision, revision, ...(submitted && { request }), ...(receipt && { receipt }) },
    ])
    if (loss === 'unresolved') {
      // A replacement's claim of abort is not the old channel's decision.
      expect(await attempt()).toMatchObject({ error: { code: 'closing-required' } })
      expect((await next.facade.resume(resume, next.budget)).ok).toBe(false)
      expect(await admit(active, 'read')).toMatchObject({ error: { code: 'closing-required' } })
      expect(row()).toEqual(lost)
      expect(readRows(database)).toEqual(before)
      return
    }
    if (receipt) {
      active.closures.inspect = inventory => ({ ...inventory, settled: [] })
      expect(await attempt()).toMatchObject({ error: { code: 'closing-required' } })
      active.closures.inspect = inventory => ({ ...inventory, settled: [
        { scope: original.scope, barrier, decision, revision, request },
      ] })
      expect(await attempt()).toMatchObject({ error: { code: 'closing-required' } })
      active.closures.inspect = inventory => ({ ...inventory,
        settled: inventory.settled.map(item => ({ ...item, receipt: { ...item.receipt!, id: asId(randomUUID()) } })),
      })
      expect(await attempt()).toMatchObject({ error: { code: 'closing-required' } })
      expect(await admit(active, 'read')).toMatchObject({ error: { code: 'closing-required' } })
      expect(row()).toEqual(lost)
    }
    const prior = owner.closures.records[0]!.peer
    active.closures.inspect = inventory => ({ ...inventory, peer: prior })
    expect(await attempt()).toMatchObject({ error: { code: 'closing-required' } })
    expect(row()).toEqual(lost)
    active.closures.inspect = inventory => inventory
    const rebound = expectOk(await attempt())
    expect(BigInt(rebound)).toBe(BigInt(version) + 1n)
    expect(row()).toMatchObject({ phase: 'held', version: rebound, versions: { [local.scope]: rebound } })
    const read = expectOk(await admit(active, 'read'))
    expect(read.stamps.find(stamp => stamp.hostRun === run)).toMatchObject({ registration: rebound, gen: active.authorityHost.generation })
    expectOk(await admit(next, 'read'))
    if (submitted) {
      expect(await admit(next, 'write')).toMatchObject({ error: { code: 'admission-denied' } })
    }
    if (loss === 'takeover') {
      expect(await admit(next, 'write')).toMatchObject({ error: { code: 'restore-required' } })
      expect(await admit(active, 'write')).toMatchObject({ error: { code: 'restore-required' } })
    }
    // A stale generation fences the connection itself. Verify the new
    // admission first, then prove a late resume cannot open another route.
    const late = await next.facade.resume(resume, next.budget)
    expect(late).toMatchObject({ error: { code: loss === 'takeover' ? 'authority-changed' : 'barrier-not-found' } })
    expect((await next.facade.blocked({ ...barrier, sealed: [seal] }, next.budget)).ok).toBe(false)
    if (loss === 'takeover') {
      expect(await admit(next, 'read')).toMatchObject({ error: { code: 'authority-changed' } })
      await expect.poll(() => row().phase).toBe('uncertain')
      expect(await admit(active, 'read')).toMatchObject({ error: { code: 'closing-required' } })
    }
    expect(readRows(database)).toEqual(before)
  })

  it('rejects a queued runtime change and pre-disconnect seals without narrowing the SQLite risk record', async () => {
    const owner = await ownerHost(directory('primary'))
    const { profile, facade, budget } = owner
    const database = authorityStorePaths(hostRoot(owner), profile.store).database
    const domain: AdmissionDomain = {
      key: owner.key, scope: sha256Hex('risk'), version: asU64('0'), use: 'both',
      routes: [{ id: asId('local'), class: 'local' }],
    }
    const runtime = {
      run: profile.run, processInstance: sha256Hex('process'), install: sha256Hex('install'),
      bindingEpoch: profile.bindingEpoch, composition: sha256Hex('composition'), compositionEpoch: asU64('1'),
      capabilityEpoch: asU64('1'), mode: 'native' as const, capabilities: sha256Hex('capabilities'),
    }
    let binding = sha256Hex('channel')
    const other: AdmissionDomain = {
      key: { ...domain.key, primarySpelling: directory('survivor') }, scope: sha256Hex('other'),
      version: asU64('0'), use: 'grant', routes: [{ id: asId('ordered'), class: 'ordered' }],
    }
    const register = (version: typeof domain.version, domains: AdmissionDomain[]) =>
      facade.register({ runtime, binding, version, domains }, budget)
    const first = expectOk(await register(asU64('0'), [domain, other]))
    const previous = [domain, other].map(item => ({ ...item, version: first }))
    const [renew, drift] = await Promise.all([
      register(first, previous),
      facade.register({
        runtime: { ...runtime, capabilities: sha256Hex('different') }, binding, version: asU64('2'), domains: previous,
      }, budget),
    ])
    const renewed = expectOk(renew)
    expect(drift).toMatchObject({ error: { code: 'registration-changed' } })
    await facade.disconnect()
    const row = () => readRegistration(database, profile.run)
    await expect.poll(() => row().phase).toBe('uncertain')
    const lost = row()
    expect(BigInt(lost.version)).toBe(BigInt(renewed) + 1n)
    expect(lost.versions).toEqual({ [domain.scope]: first, [other.scope]: first })
    const seal = (version: typeof domain.version) => ({
      scope: domain.scope, version, routes: [asId('local')], binding,
      entryClosed: sha256Hex('entry'), copiesInvalidated: sha256Hex('copies'), queueDisposition: sha256Hex('queue'),
    })
    const narrow = (version: typeof domain.version, prior: typeof domain.version) => facade.register({
      binding, runtime, version, domains: [{ ...domain, use: 'grant', version: prior }, { ...other, version: prior }],
      sealed: [seal(prior)],
    }, budget)
    expect(await narrow(asU64(lost.version), first)).toMatchObject({ error: { code: 'retirement-required' } })
    expect(row()).toEqual(lost)
    const originalBinding = binding
    expect(await register(asU64(lost.version), previous)).toMatchObject({ error: { code: 'closing-required' } })
    binding = sha256Hex('replacement')
    expect(await register(asU64(lost.version), previous)).toMatchObject({ error: { code: 'closing-required' } })
    owner.closures.recover(binding, {
      run: profile.run, processInstance: runtime.processInstance, install: runtime.install, bindingEpoch: profile.bindingEpoch,
      lastGen: owner.authorityHost.generation, domains: previous, version: asU64(lost.version),
      bindingDigest: originalBinding, phase: 'uncertain', retirementProof: null,
    }, runtime, asU64('0'))
    const rebound = expectOk(await register(asU64(lost.version), previous))
    const held = row()
    expect(held.versions).toEqual({ [domain.scope]: rebound, [other.scope]: rebound })
    expect(await narrow(rebound, rebound)).toMatchObject({ error: { code: 'retirement-required' } })
    const retire = (version: typeof domain.version) => facade.retire({
      version: rebound, keys: [domain.key], sealed: [seal(version)], retirement: sha256Hex('retirement'),
    }, budget)
    expect(await retire(first)).toMatchObject({ error: { code: 'seal-invalid' } })
    expect(row()).toEqual(held)
    expect(await retire(rebound)).toMatchObject({ error: { code: 'retirement-incomplete' } })
    expect(row()).toEqual(held)
    const retirement = sha256Hex('retirement')
    const fresh = owner.closures.close(profile.run, { ...domain, version: rebound }, {
      kind: 'retire', version: rebound, retirement, protection: 'handed-off', nativeClean: true,
    })
    const commit = (digest = retirement) => facade.retire({
      version: rebound, keys: [domain.key], sealed: [fresh], retirement: digest,
    }, budget)
    expect(await commit(sha256Hex('unrelated'))).toMatchObject({ error: { code: 'retirement-incomplete' } })
    expect(row()).toEqual(held)
    const partial = expectOk(await commit())
    expect(row().versions).toEqual({ [other.scope]: rebound })
    const reduced = expectOk(await register(partial, [{ ...domain, use: 'grant' }, { ...other, version: rebound }]))
    expect(BigInt(reduced)).toBe(BigInt(partial) + 1n)
    expect(row().versions).toEqual({ [domain.scope]: reduced, [other.scope]: rebound })
    expect(readRows(database)).toMatchObject({ meta: { rev: 0 }, commits: 0, grants: [] })
  })

  it('evaluates admission rights and deny boundaries from current grants and restore state', async () => {
    const primary = directory('primary')
    const rootWritable = directory('root-writable')
    const rootReadOnly = directory('root-readonly')
    const rootGone = directory('root-gone')
    const owner = await ownerHost(primary)
    expectOk(await owner.register())
    expectOk(await owner.bindOrigin())
    expectOk(await owner.addRoot(rootWritable, 'read-write'))
    expectOk(await owner.addRoot(rootReadOnly, 'read-only'))
    expectOk(await owner.addRoot(rootGone, 'read-write'))
    const rows = expectOk(await owner.list()).rows
    const writable = rows[0]!.id
    const readOnly = rows[1]!.id
    const gone = rows[2]!.id
    const readable = await owner.facade.admit({ ...owner.invocation([{ member: writable, components: [] }]), kind: 'read' }, owner.budget)
    expect(readable.ok).toBe(true)
    if (readable.ok) {
      expect(readable.value.rights).toEqual([{ target: { member: writable, components: [] }, access: 'read' }])
      expect(readable.value.call).toBeTruthy()
    }
    const writeWritable = await owner.facade.admit({ ...owner.invocation([{ member: writable, components: [] }]), kind: 'write' }, owner.budget)
    expect(writeWritable.ok).toBe(true)
    if (writeWritable.ok) expect(writeWritable.value.rights[0]?.access).toBe('write')
    const writeReadOnly = await owner.facade.admit({ ...owner.invocation([{ member: readOnly, components: [] }]), kind: 'write' }, owner.budget)
    expect(writeReadOnly.ok ? '' : writeReadOnly.error.code).toBe('admission-denied')
    rmSync(rootGone, { recursive: true, force: true })
    const view = expectOk(await owner.list())
    expect(view.rows.map(row => row.state)).toEqual(['available', 'available', 'missing'])
    const writeGone = await owner.facade.admit({ ...owner.invocation([{ member: gone, components: [] }]), kind: 'write' }, owner.budget)
    expect(writeGone.ok ? '' : writeGone.error.code).toBe('admission-denied')
    const readWritable = await owner.facade.admit({ ...owner.invocation([{ member: writable, components: [] }]), kind: 'read' }, owner.budget)
    expect(readWritable.ok).toBe(true)
    if (readWritable.ok) {
      // The missing root contributes a deny boundary reference to every admission snapshot.
      expect(readWritable.value.deny).toHaveLength(1)
      expect(readWritable.value.deny[0]).toMatch(/^[0-9a-f]{64}$/u)
    }
  })

  it('fences stale plans of a previous generation and returns authority-changed for old requests', async () => {
    const primary = directory('primary')
    const rootA = directory('root-a')
    const first = await ownerHost(primary)
    expectOk(await first.register())
    expectOk(await first.bindOrigin())
    const candidate = first.references.candidates.bind(rootA)
    const plan = expectOk(await first.facade.propose({ kind: 'add', candidate, access: 'read-only', origin: originRef(first) }, first.budget))
    const interaction = expectOk(await first.facade.bindInteraction(plan.id, first.budget))
    const token = expectOk(await first.facade.approve(plan.id, interaction, first.budget))
    const request = asId(randomUUID())
    expectOk(await first.facade.submit(plan.id, token, request, first.budget))
    const firstGeneration = first.authorityHost.generation
    const root = hostRoot(first)
    const endpointDirectory = hostDirectory(first)
    await first.dispose()
    hosts.splice(hosts.indexOf(first), 1)
    const second = await startAuthorityTestHost({
      root,
      endpointDirectory,
      primaryRoot: primary,
      allowRestricted: true,
      store: first.profile.store,
      profileId: first.profile.id,
      anchor: first.profile.anchor,
      bindingEpoch: first.profile.bindingEpoch,
      run: asId(randomUUID()),
    })
    hosts.push(second)
    expectOk(await second.register())
    expectOk(await second.bindOrigin())
    expect(BigInt(second.authorityHost.generation)).toBe(BigInt(firstGeneration) + 1n)
    // Old generation request ids are refused as authority-changed, not replayed.
    const oldSubmit = await second.facade.submit(plan.id, token, request, second.budget)
    expect(oldSubmit.ok ? '' : oldSubmit.error.code).toBe('authority-changed')
    const oldPlan = await second.facade.submit(plan.id, token, asId(randomUUID()), second.budget)
    expect(oldPlan.ok ? '' : oldPlan.error.code).toBe('authority-changed')
    // The old receipt is still queryable by request id on the new connection.
    const receipt = await second.receipt(request)
    expect(receipt.ok).toBe(true)
    if (receipt.ok) expect(receipt.value?.request).toBe(request)
  })

  it('refuses to open or write a rolled-back Store whose identity high-water mark is ahead', async () => {
    const primary = directory('primary')
    const first = await ownerHost(primary)
    const { store, id: profileId, anchor, bindingEpoch } = first.profile
    const paths = layout()
    // Reuse the exact same protected root and endpoint directory across starts.
    const shared = { root: paths.root, endpointDirectory: paths.endpointDirectory }
    const dbPath = authorityStorePaths(shared.root, store).database
    await first.dispose()
    for (let index = 0; index < 16; index += 1) {
      if (existsSync(dbPath) && !existsSync(dbPath + '-wal')) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const rev0 = join(base, 'registry-rev0.sqlite')
    copyFileSync(dbPath, rev0)
    expect(existsSync(dbPath + '-wal')).toBe(false)

    const second = await startAuthorityTestHost({
      ...shared,
      primaryRoot: primary,
      allowRestricted: true,
      store,
      profileId,
      anchor,
      bindingEpoch,
    })
    hosts.push(second)
    expectOk(await second.register())
    expectOk(await second.bindOrigin())
    expectOk(await second.addRoot(directory('root-a'), 'read-write'))
    await second.dispose()

    // Roll the registry database back to the captured rev-0 bytes while the
    // identity index keeps the rev-1 high-water mark.
    for (const suffix of ['-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
    copyFileSync(rev0, dbPath)

    await expect(startAuthorityTestHost({
      ...shared,
      primaryRoot: primary,
      allowRestricted: true,
      store,
      profileId,
      anchor,
      bindingEpoch,
    })).rejects.toThrow(/high-water|quarantin|store-corrupt/)
    const raw = new DatabaseSync(dbPath, { readOnly: true })
    try {
      expect(raw.prepare('SELECT phase FROM meta WHERE singleton = 1').get()?.phase).toBe('quarantine')
    } finally {
      raw.close()
    }
  })
})

function hostRoot(host: AuthorityTestHost): string {
  void host
  return join(base, 'authority')
}

function hostDirectory(host: AuthorityTestHost): string {
  void host
  return join(base, 'endpoints')
}

it.runIf(process.platform === 'darwin')('rejects a Linux Authority on Darwin before creating the Store', async () => {
  await expect(ownerHost(directory('primary'), { platform: 'linux' })).rejects.toThrow(/^capability-missing:/)
  expect(existsSync(layout().root)).toBe(false)
})

it.runIf(process.platform !== 'darwin')('rejects a Darwin Authority on a foreign host before creating the Store', async () => {
  await expect(ownerHost(directory('primary'), { platform: 'darwin' })).rejects.toThrow(/^capability-missing:/)
  expect(existsSync(layout().root)).toBe(false)
})
