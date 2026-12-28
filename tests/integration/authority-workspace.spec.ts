import { execFileSync } from 'node:child_process'
import { existsSync, statSync, truncateSync, mkdirSync, readFileSync, realpathSync, writeFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { parseExecutionProjection } from '../../packages/authority/src/protocol.ts'
import type { WorktreeAddition, WorktreeGuard } from '../../packages/authority/src/owner.ts'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { nativeTransportAvailability } from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import { createPlatformLeaseProvider, prepareProtectedStore, createPhysicalIdentity } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { fail, ok, type Result, type Profile, type Id, type U64, type Origin } from '@dsh-plugin-multi-root-workspace/application/ports'
import { sha256Hex, setRootAccessCommand, addRootCommand } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createNodeGitInventory } from '@dsh-plugin-multi-root-workspace/adapters/git'
import { encodeAdmissionDomains, openSqliteIdentityIndex } from '@dsh-plugin-multi-root-workspace/adapters/sqlite'
import { attachInstalledAuthority, authorityStorePaths, planProfileInstallation, provisionAuthorityStore, startAuthorityHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { createEnhancedFileSystem } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import { createEnforcement } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { authorityFixtureDirectory, startAuthorityTestHost, type AuthorityTestHost } from '../support/authority-host.ts'
import { targetsForPaths, testScope } from '../support/execution-fixtures.ts'

const { hostRestricted } = await nativeTransportAvailability()
const hosts: AuthorityTestHost[] = []
let base: string
let db: DatabaseSync | undefined

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  return result.value
}

function directory(name: string): string {
  const path = join(base, name)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return path
}

async function start(primaryRoot: string, owner?: AuthorityTestHost, onPin?: () => Promise<void>) {
  const host = await startAuthorityTestHost({
    primaryRoot, root: join(base, 'authority'), endpointDirectory: directory('endpoints'),
    allowRestricted: hostRestricted,
    ...(owner && {
      store: owner.profile.store, profileId: owner.profile.id,
      anchor: owner.profile.anchor, bindingEpoch: owner.profile.bindingEpoch,
    }),
    ...(onPin && {
      physicalFactory: refs => {
        const physical = createPhysicalIdentity({ resolveCandidate: refs.candidates })
        return {
          ...physical,
          async pin(candidate, budget) {
            await onPin()
            return physical.pin(candidate, budget)
          },
        }
      },
    }),
  })
  hosts.push(host)
  must(await host.register())
  must(await host.bindOrigin())
  return host
}

function inspect(host: AuthorityTestHost) {
  db = new DatabaseSync(authorityStorePaths(join(base, 'authority'), host.profile.store).database, { readOnly: true })
  return db
}

beforeEach(() => { base = authorityFixtureDirectory('owner') })
afterEach(async () => {
  db?.close()
  db = undefined
  for (const host of hosts.splice(0).reverse()) await host.dispose()
  rmSync(base, { recursive: true, force: true })
})

it.each(['list', 'propose', 'approve', 'submit', 'admit', 'execution'] as const)('rejects %s if the session ends during physical revalidation', async phase => {
  let invalidate: (() => Promise<void>) | undefined
  const host = await start(directory('primary'), undefined, async () => { await invalidate?.() })
  must(await host.addRoot(directory('extra'), 'read-only'))
  const member = must(await host.list()).rows[0]!.id
  const command = setRootAccessCommand(member, 'read-write')
  const plan = must(await host.propose(command))
  const token = phase === 'submit' ? must(await host.approve(plan)) : ''
  const store = inspect(host)
  const snapshot = () => ['access_grant', 'meta', 'consumption', 'commits', 'receipt', 'host_run'].map(table =>
    store.prepare('SELECT * FROM ' + table).all())
  const before = snapshot()
  let ended = false
  invalidate = async () => {
    invalidate = undefined
    must(await host.facade.unbindOrigin(host.origin, host.budget))
    ended = true
  }
  const result = await ({
    list: host.refresh, admit: () => host.facade.admit(host.invocation(), host.budget),
    execution: () => host.facade.admitExecution!(host.invocation(), host.budget),
    propose: () => host.propose(command),
    approve: () => host.approve(plan), submit: () => host.submit(plan, token),
  })[phase]()
  expect(ended).toBe(true)
  expect(snapshot()).toEqual(before)
  expect(result).toMatchObject({ ok: false, error: { code: 'session-stale' } })
})

it.each(['actor', 'local-route'])('rechecks the SQLite roster after the last asynchronous observation (%s)', async variant => {
  let inject: (() => void) | undefined
  const primary = directory('primary')
  const owner = await start(primary, undefined, async () => { inject?.() })
  const peer = await start(primary, owner)
  must(await owner.addRoot(directory('extra'), 'read-write'))
  const member = must(await owner.list()).rows[0]!.id
  const plan = must(await owner.propose(setRootAccessCommand(member, 'read-only')))
  const token = must(await owner.approve(plan))
  const store = inspect(owner)
  const effects = () => ['access_grant', 'meta', 'consumption', 'commits', 'receipt'].map(table =>
    store.prepare('SELECT * FROM ' + table).all())
  const before = effects()
  // Fault injection on a second connection. No normal writer bypasses the queue.
  inject = () => {
    inject = undefined
    const other = new DatabaseSync(authorityStorePaths(join(base, 'authority'), owner.profile.store).database)
    try {
      if (variant === 'actor') {
        expect(other.prepare('UPDATE host_run SET version=version+1 WHERE run=?').run(owner.profile.run).changes).toBe(1)
      } else {
        const domains = must(encodeAdmissionDomains([{
          key: peer.key, scope: sha256Hex(primary), use: 'grant', version: '2' as U64,
          routes: [{ id: 'local' as Id, class: 'local' }],
        }]))
        expect(other.prepare('UPDATE host_run SET domains=?,version=version+1 WHERE run=?').run(domains, peer.profile.run).changes).toBe(1)
      }
    } finally { other.close() }
  }
  const result = await owner.submit(plan, token)
  expect(inject).toBeUndefined()
  expect(result).toMatchObject({ error: { code: variant === 'actor' ? 'stale-registration' : 'closing-required' } })
  expect(effects()).toEqual(before)
})

it('preserves one Follower binding across concurrent implicit and explicit first use', async () => {
  const owner = await start(directory('owner'))
  const peer = await start(directory('peer'), owner)
  const origin = { ...peer.origin, session: 'fresh-session' as Id, epoch: 'fresh-epoch' as Id }
  const [first, second, explicit] = await Promise.all([
    peer.facade.management(origin, peer.budget), peer.facade.list(origin, peer.budget),
    peer.facade.bindOrigin(origin, peer.budget),
  ])
  expect(must(first).version).toEqual(must(second).version)
  expect(must(await peer.facade.bindOrigin(origin, peer.budget))).toBe(must(explicit))
  const invocation = { ...peer.invocation(), origin: { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun } }
  expect(must(await peer.facade.admitExecution!(invocation, peer.budget)).origin).toEqual(origin)
  must(await peer.facade.unbindOrigin(origin, peer.budget))
  expect(await peer.facade.admitExecution!(invocation, peer.budget)).toMatchObject({ error: { code: 'session-stale' } })
})

it('restores from an explicitly bound Follower session after an Owner change', async () => {
  const primary = directory('source')
  const first = await start(primary)
  must(await first.addRoot(directory('selected'), 'read-write'))
  const old = first.invocation().origin
  await first.dispose()
  hosts.splice(hosts.indexOf(first), 1)
  const owner = await start(primary, first)
  const peer = await start(primary, owner)
  expect(peer.authorityHost.role).toBe('follower')
  const { facade, origin, budget } = peer
  const other = { ...origin, session: 'other-session' as Id, epoch: 'other-epoch' as Id }
  must(await facade.bindOrigin(other, budget))
  const view = must(await facade.management(origin, budget))
  const row = view.rows[0]!
  expect(row.restoreRequired).toBe(true)
  expect(must(await peer.list()).rows[0]).not.toHaveProperty('restoreRequired')
  const selection = must(await facade.bindSelection({ kind: 'restore',
    members: [{ member: row.member.id, access: row.member.access }] }, budget))
  const propose = peer.authorityHost.proposeRestore!
  expect((await propose(selection, old, budget)).ok).toBe(false)
  const plan = must(await propose(selection, peer.invocation().origin, budget))
  expect(plan.version).toEqual(view.version)
  const interaction = must(await facade.bindInteraction(plan.id, budget))
  const proof = must(await facade.approve(plan.id, interaction, budget))
  must(await facade.submit(plan.id, proof, 'explicit-restore' as Id, budget))
  expect(must(await facade.management(other, budget)).rows[0]?.restoreRequired).toBe(false)
  expect(must(await owner.facade.management(owner.origin, owner.budget)).rows[0]?.restoreRequired).toBe(false)
})

it('binds private execution rows to one ordered Owner or Follower admission', async () => {
  const owner = await start(directory('owner'))
  const follower = await start(directory('follower'), owner)
  expect(follower.authorityHost.role).toBe('follower')
  const extra = directory('extra')
  for (const host of [owner, follower]) {
    must(await host.addRoot(extra, 'read-write'))
    const member = must(await host.list()).rows[0]!.id
    const invocation = host.invocation([{ member, components: ['file'] }])
    const projection = must(await host.facade.admitExecution!(invocation, host.budget))
    expect(projection.rows).toMatchObject([{ member, canonical: extra, access: 'read-write' }])
    expect(must(parseExecutionProjection(projection))).toEqual(projection)
    expect(must(await host.admit(invocation))).toEqual(projection.admission)
    const row = projection.rows[0]!
    for (const patch of [
      { origin: { ...projection.origin, cwd: extra } }, { binding: sha256Hex('wrong') },
      { path: extra }, { rows: [{ ...row, canonical: base }] }, { rows: [{ ...row, incarnation: 'other' as Id }] },
      { origin: { ...projection.origin, epoch: '992' } }, { invocation: { ...invocation, targets: [] } },
      { admission: { ...projection.admission, rights: [] } }, { capabilities: sha256Hex('wrong') },
      { admission: { ...projection.admission, deny: [sha256Hex('wrong')] } },
    ]) expect(parseExecutionProjection({ ...projection, ...patch }).ok).toBe(false)
    must(await host.setAccess(member, 'read-only'))
    expect((await host.facade.admitExecution!(invocation, host.budget)).ok).toBe(false)
  }
})

// This exercises package admission and file effects, using the fixture's Host
// context. A stale writable projection must never authorize a new mutation.
async function writer(host: AuthorityTestHost, path: string) {
  const view = must(await host.list())
  const row = view.rows[0]!
  const scope = testScope({
    key: view.key, primary: view.key.primarySpelling, roots: [{ id: row.id, path, access: row.access }],
  })
  const enforcement = createEnforcement({ authority: host.facade, resolveScope: () => ok(scope) })
  const provider = createEnhancedFileSystem({
    enforcement,
    resolveInvocation: request => ok({
      ...host.invocation(targetsForPaths(scope, request.paths.map(item => item.displayPath))),
      tool: request.tool, kind: 'write',
    }),
    platform: scope.platform,
    nowMonoMs: () => performance.now(),
  })
  return (name: string) => provider.writeText({ displayPath: join(path, name), content: name })
}

it(`isolates a shared physical directory across WorkspaceKeys on downgrade, redirection and revocation (VOR-04, ${hostRestricted ? 'restricted fixture' : 'strict peer'})`, async () => {
  const shared = directory('shared')
  const other = directory('other')
  const alias = join(base, 'link')
  const link = (path: string) => symlinkSync(path, alias, process.platform === 'win32' ? 'junction' : 'dir')
  link(shared)
  const owner = await start(directory('a'))
  const follower = await start(directory('b'), owner)
  expect(follower.authorityHost.role).toBe('follower')
  // NTFS does not admit reparse points. Check refusal before granting the
  // original directory, then replace the actual bound directory below.
  const ntfs = process.platform === 'win32'
  if (ntfs) {
    expect(await owner.addRoot(alias, 'read-write')).toMatchObject({ error: { code: 'identity-unverified' } })
    expect(must(await owner.list()).rows).toEqual([])
  }
  must(await owner.addRoot(ntfs ? shared : alias, 'read-write'))
  must(await follower.addRoot(shared, 'read-write'))
  const a = must(await owner.list()).rows[0]!.id
  const b = must(await follower.list()).rows[0]!.id
  expect(a).not.toBe(b)
  const store = inspect(owner)
  const grants = () => store.prepare('SELECT * FROM access_grant ORDER BY m').all()
  const grant = (id: string) => grants().find(row => row.m === id)!
  const originalA = grant(a)
  const originalB = grant(b)
  for (const [host, grant] of [[owner, originalA], [follower, originalB]] as const) {
    const display = must(await host.facade.management(host.origin, host.budget))
    const view = must(await host.list())
    expect(display.version).toEqual(view.version)
    expect(display.key).toEqual(host.origin.key)
    expect(display.rows).toMatchObject([{ path: shared, incarnation: grant.incarnation, member: view.rows[0] }])
    expect(view.rows[0]).not.toHaveProperty('path')
  }
  expect(originalA.canonical).toEqual(originalB.canonical)
  expect(originalA.incarnation).not.toBe(originalB.incarnation)
  const writeA = await writer(owner, shared)
  const writeB = await writer(follower, shared)
  must(await writeA('initial'))
  const receipt = must(await owner.setAccess(a, 'read-only'))
  expect(grant(a).access).toBe('read-only')
  expect(grant(a).incarnation).not.toBe(originalA.incarnation)
  expect(grant(b)).toEqual(originalB)
  const summary = store.prepare('SELECT summary FROM receipt WHERE request = ?').get(receipt.request)!.summary
  const text = Buffer.from(summary as Uint8Array).toString('utf8')
  expect(text).toContain(a)
  expect(text).not.toContain(b)
  expect(await writeA('denied')).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
  must(await writeB('after-downgrade'))
  const beforeSwap = grants()
  unlinkSync(alias)
  link(other)
  if (ntfs) {
    expect(await owner.addRoot(alias, 'read-write')).toMatchObject({ error: { code: 'identity-unverified' } })
    expect(must(await owner.refresh()).rows).toMatchObject([{ id: a, state: 'available', access: 'read-only' }])
  } else {
    expect(must(await owner.refresh()).rows[0]?.state).toBe('redirected')
  }
  expect(must(await follower.refresh()).rows[0]).toMatchObject({ state: 'available', access: 'read-write' })
  expect(grants()).toEqual(beforeSwap)
  must(await writeB('after-swap'))
  must(await owner.revokeRoot(a))
  expect(grants()).toEqual([originalB])
  expect(await writeA('revoked')).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
  must(await writeB('after-revocation'))
  const files = ['after-downgrade', 'after-revocation', 'after-swap', 'initial']
  expect(readdirSync(shared).sort()).toEqual(files)
  for (const name of files) expect(readFileSync(join(shared, name), 'utf8')).toBe(name)
  expect(readdirSync(other)).toEqual([])

  const displaced = join(base, 'displaced')
  renameSync(shared, displaced)
  mkdirSync(shared, { mode: 0o700 })
  expect(must(await follower.refresh()).rows).toMatchObject([{ id: b, state: 'redirected' }])
  expect(await writeB('replacement')).toMatchObject({ ok: false, error: { code: 'admission-denied' } })
  expect(grants()).toEqual([originalB])
  expect(readdirSync(shared)).toEqual([])
  expect(readdirSync(displaced).sort()).toEqual(files)
})


it('projects full origins onto the reference wire and refuses new references after disconnect', async () => {
  const primary = directory('primary')
  const owner = await start(primary)
  const follower = await start(primary, owner)
  const { facade, origin, budget } = follower
  expect(must(await facade.readRemoteGrants(origin, budget))).toEqual([])
  expect(must(await facade.unbindOrigin(origin, budget))).toBe('unbound')
  expect(await facade.management(origin, budget)).toMatchObject({ error: { code: 'session-stale' } })
  expect(await facade.list(origin, budget)).toMatchObject({ error: { code: 'session-stale' } })
  expect(follower.authorityHost.connected).toBe(true)
  const database = inspect(owner)
  const roster = database.prepare('SELECT phase, version, domains, last_gen, retirement_proof FROM host_run WHERE run=?')
  const before = roster.get(follower.profile.run)!
  expect(before.phase).toBe('held')
  await facade.disconnect()
  expect(follower.authorityHost.connected).toBe(false)
  expect(owner.authorityHost.connected).toBe(true)
  await expect.poll(() => roster.get(follower.profile.run), { timeout: 5000 }).toEqual({
    ...before, phase: 'uncertain', version: Number(before.version) + 1, retirement_proof: null,
  })
  expect(roster.get(owner.profile.run)?.phase).toBe('held')
  expect(database.prepare('SELECT rev FROM meta').get()?.rev).toBe(0)
  for (const result of [
    await facade.bindCandidate(primary, budget),
    await facade.bindEdit({ kind: 'skills', member: origin.session, skillsEnabled: false }, budget),
    await facade.bindSelection({ kind: 'restore', members: [] }, budget),
  ]) expect(result).toMatchObject({ error: { code: 'authority-changed' } })
})

function installation() {
  const profile: Profile = {
    id: 'new-profile' as Id, store: 'new-store' as Profile['store'], bindingEpoch: '1' as Profile['bindingEpoch'],
    anchor: sha256Hex('physical'), run: 'initial-run' as Id,
  }
  return {
    root: join(base, 'install'), profile, locator: sha256Hex('lexical'), operation: 'create' as Id,
    budget: { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 60_000 },
    endpointDirectory: directory('ipc'), allowRestricted: hostRestricted,
  }
}

it.each([3, 4])('retires an installation when isolation expires at check %i after publication', async check => {
  const { root, budget, endpointDirectory } = installation()
  const dir = directory('profile')
  const { profile, locator, operation } = must(await planProfileInstallation(dir, budget))
  const launch = { root, endpointDirectory, profile, locator, budget, activation: profile.bindingEpoch,
    artifact: sha256Hex('artifact'), install: sha256Hex('install'), health: sha256Hex('health') }
  let calls = 0
  const result = await attachInstalledAuthority(dir, launch, { operation, verify: () => ++calls < check })
  expect(result).toMatchObject({ error: { code: 'legacy-writer-not-isolated' } })
  expect(calls).toBe(check)
  const { identityDirectory } = authorityStorePaths(root, profile.store)
  const index = must(await openSqliteIdentityIndex({ identityDirectory, requireInitialized: true }))
  try {
    expect(must(index.binding(profile.id))).toMatchObject({ phase: 'retired' })
  } finally { await index.dispose() }
  expect((await attachInstalledAuthority(dir, launch)).ok).toBe(false)
})

it('never retires an earlier publication when a replay loses its proof', async () => {
  const { root, budget, endpointDirectory } = installation()
  const dir = directory('profile')
  const { profile, locator, operation } = must(await planProfileInstallation(dir, budget))
  const launch = { root, endpointDirectory, profile, locator, budget, activation: profile.bindingEpoch,
    artifact: sha256Hex('artifact'), install: sha256Hex('install'), health: sha256Hex('health') }
  const published = must(await provisionAuthorityStore({ root, budget, profile, locator, operation }))
  let calls = 0
  const result = await attachInstalledAuthority(dir, launch, { operation, verify: () => ++calls < 2 })
  expect(result).toMatchObject({ error: { code: 'legacy-writer-not-isolated' } })
  const { identityDirectory } = authorityStorePaths(root, profile.store)
  const index = must(await openSqliteIdentityIndex({ identityDirectory, requireInitialized: true }))
  try { expect(must(index.binding(profile.id))).toEqual(published) } finally { await index.dispose() }
})

it('keeps an expired installation reservation inert until the original proof returns', async () => {
  const input = installation()
  expect(await provisionAuthorityStore({ ...input, verifyInstallation: () => false }))
    .toMatchObject({ error: { code: 'legacy-writer-not-isolated' } })
  expect((await startAuthorityHost(input)).ok).toBe(false)
  const paths = authorityStorePaths(input.root, input.profile.store)
  const index = must(await openSqliteIdentityIndex({ identityDirectory: paths.identityDirectory, requireInitialized: true }))
  try {
    expect(must(index.binding(input.profile.id))).toMatchObject({ phase: 'reserved' })
  } finally { await index.dispose() }
  expect(must(await provisionAuthorityStore({ ...input, verifyInstallation: () => true })).phase).toBe('active')
})

it('retires the connection and refuses stale reads when unbinding exceeds the budget', async () => {
  const primary = directory('primary')
  const owner = await start(primary)
  const follower = await start(primary, owner)
  for (const { facade, origin, budget } of [follower, owner]) {
    const denied = await facade.unbindOrigin(origin, { ...budget, deadlineMonoMs: 0 })
    expect(denied.ok).toBe(false)
    expect((await facade.management(origin, budget)).ok).toBe(false)
    expect((await facade.list(origin, budget)).ok).toBe(false)
  }
})

it('refuses missing media and empty protected placeholders without initializing either database', async () => {
  const input = installation()
  expect((await startAuthorityHost(input)).ok).toBe(false)
  expect(existsSync(input.root)).toBe(false)
  const paths = must(await prepareProtectedStore({ root: input.root, store: input.profile.store }))
  expect(await startAuthorityHost(input)).toMatchObject({ error: { code: 'identity-missing' } })
  for (const path of [paths.database, paths.identityDatabase]) expect(statSync(path).size).toBe(0)
})

it.each(['identityDatabase', 'database', 'installKey'] as const)(
  'refuses a changed %s after proof verification but before first DDL', async entry => {
    const input = { ...installation(), medium: sha256Hex('medium') }
    const paths = authorityStorePaths(input.root, input.profile.store)
    const marker = join(input.root, '.installation-v1')
    let changed = false
    const result = await provisionAuthorityStore({ ...input, verifyInstallation: () => {
      if (!changed && existsSync(marker)) {
        changed = true
        if (entry === 'installKey') writeFileSync(paths.installKey, Buffer.alloc(32))
        else {
          writeFileSync(paths[entry], 'changed')
          truncateSync(paths[entry])
        }
      }
      return true
    } })
    expect(changed).toBe(true)
    expect(result).toMatchObject({ error: { code: 'identity-missing' } })
    expect(statSync(paths.identityDatabase).size).toBe(0)
    expect(statSync(paths.database).size).toBe(0)
    expect(statSync(marker).size).toBe(96)
  },
)

it.each(['original', 'replaced', 'empty schema', 'intact'])('requires the original proof after Index reservation (%s)', async fault => {
  const input = { ...installation(), medium: sha256Hex('medium') }
  const paths = authorityStorePaths(input.root, input.profile.store)
  let checks = 0
  expect(await provisionAuthorityStore({ ...input, verifyInstallation: () => ++checks < 4 }))
    .toMatchObject({ error: { code: 'legacy-writer-not-isolated' } })
  const index = must(await openSqliteIdentityIndex({ identityDirectory: paths.identityDirectory, requireInitialized: true }))
  try {
    expect(must(index.binding(input.profile.id))?.phase).toBe('reserved')
    expect(must(index.highWater(input.profile.store))).toBeNull()
  } finally { await index.dispose() }
  expect(statSync(paths.database).size).toBe(0)
  const retry = { ...input, recover: true, verifyInstallation: () => true }
  if (fault === 'intact') {
    expect(must(await provisionAuthorityStore(retry)).phase).toBe('active')
    return
  }
  unlinkSync(join(input.root, '.installation-v1'))
  if (fault === 'replaced') {
    renameSync(paths.database, join(base, 'displaced-store'))
    const donor = must(await prepareProtectedStore({ root: join(base, 'donor'), store: input.profile.store }))
    renameSync(donor.database, paths.database)
    expect(statSync(paths.database).size).toBe(0)
  } else if (fault === 'empty schema') {
    const empty = new DatabaseSync(paths.database)
    try { empty.exec('VACUUM') } finally { empty.close() }
    expect(statSync(paths.database).size).toBeGreaterThan(0)
  }
  const before = readFileSync(paths.database)
  expect(await provisionAuthorityStore(retry)).toMatchObject({ error: { code: 'identity-missing' } })
  expect(readFileSync(paths.database)).toEqual(before)
  expect(existsSync(join(input.root, '.installation-v1'))).toBe(false)
})

it.each([3, 4])('keeps the Store placeholder pinned through installation checkpoint %i', async at => {
  const input = { ...installation(), medium: sha256Hex('medium') }
  const paths = authorityStorePaths(input.root, input.profile.store)
  let checks = 0
  const result = await provisionAuthorityStore({ ...input, verifyInstallation: () => {
    if (++checks === at) {
      expect(statSync(paths.identityDatabase).size).toBeGreaterThan(0)
      writeFileSync(paths.database, 'changed')
      truncateSync(paths.database)
    }
    return true
  } })
  expect(result).toMatchObject({ error: { code: 'identity-missing' } })
  expect((await provisionAuthorityStore({ ...input, verifyInstallation: () => true })).ok).toBe(false)
  expect(statSync(paths.database).size).toBe(0)
  expect(statSync(join(input.root, '.installation-v1')).size).toBe(96)
})

it.each(['retry', 'missing', 'corrupt', 'replace', 'copy', 'truncated'])(
  'binds interrupted first Index initialization to the original operation and media (%s)', async fault => {
    const input = { ...installation(), medium: sha256Hex('medium') }
    let checks = 0
    const interrupted = await provisionAuthorityStore({ ...input, verifyInstallation: () => ++checks === 1 })
    expect(interrupted).toMatchObject({ error: { code: 'legacy-writer-not-isolated' } })
    const paths = authorityStorePaths(input.root, input.profile.store)
    const marker = join(input.root, '.installation-v1')
    const bytes = readFileSync(marker)
    expect(bytes.length).toBe(96)
    expect(statSync(paths.identityDatabase).size).toBe(0)
    expect(statSync(paths.database).size).toBe(0)
    const retry = { ...input, verifyInstallation: () => true }
    for (const change of [{ operation: 'other' as Id }, { locator: sha256Hex('other') }, { medium: sha256Hex('other') }]) {
      expect((await provisionAuthorityStore({ ...retry, ...change })).ok).toBe(false)
      expect(statSync(paths.identityDatabase).size).toBe(0)
    }
    if (fault === 'retry') {
      const profile = { ...input.profile, store: 'other-store' as Profile['store'] }
      expect((await provisionAuthorityStore({ ...retry, profile })).ok).toBe(false)
      expect(existsSync(authorityStorePaths(input.root, profile.store).directory)).toBe(false)
      expect(must(await provisionAuthorityStore(retry)).phase).toBe('active')
      expect(existsSync(marker)).toBe(false)
      expect(must(await provisionAuthorityStore(retry)).phase).toBe('active')
      return
    }
    if (fault === 'missing') unlinkSync(marker)
    if (fault === 'corrupt') writeFileSync(marker, Buffer.alloc(96))
    if (fault === 'replace' || fault === 'copy') {
      const path = fault === 'replace' ? paths.identityDatabase : marker
      renameSync(path, join(base, 'old'))
      writeFileSync(path, fault === 'replace' ? '' : bytes, { mode: 0o600 })
    }
    if (fault === 'truncated') {
      writeFileSync(paths.identityDatabase, 'lost')
      truncateSync(paths.identityDatabase)
    }
    expect((await provisionAuthorityStore(retry)).ok).toBe(false)
    expect(statSync(paths.database).size).toBe(0)
  },
)

it('resumes the exact reservation after contention and denies a different operation or locator', async () => {
  const medium = sha256Hex('medium')
  const input = { ...installation(), medium, verifyInstallation: () => true,
    mediumGuard: { digest: medium, current: () => true, acquire: async () => true } }
  const { profile, root, budget, locator } = input
  const { store } = profile
  const paths = authorityStorePaths(root, store)
  // Interrupt the installer after Index initialization, preserving its real
  // one-shot proof. An independently created empty layout is not a reservation.
  expect(await provisionAuthorityStore({ ...input, verifyInstallation: () =>
    !existsSync(paths.identityDatabase) || statSync(paths.identityDatabase).size === 0 }))
    .toMatchObject({ error: { code: 'legacy-writer-not-isolated' } })
  expect(statSync(join(root, '.installation-v1')).size).toBe(96)
  const lease = must(await createPlatformLeaseProvider({ store, directory: paths.directory }).acquire(profile, budget))
  try {
    expect(await provisionAuthorityStore(input)).toMatchObject({ error: { code: 'registry-contended' } })
    expect(statSync(paths.database).size).toBe(0)
  } finally {
    await lease.dispose()
  }
  expect((await provisionAuthorityStore({ ...input, operation: 'replay' as Id })).ok).toBe(false)
  expect((await startAuthorityHost(input)).ok).toBe(false)
  expect(statSync(paths.database).size).toBe(0)
  const binding = must(await provisionAuthorityStore(input))
  expect(binding).toMatchObject({ phase: 'active', locator, anchor: profile.anchor })
  expect(must(await provisionAuthorityStore(input))).toEqual(binding)
  expect((await provisionAuthorityStore({ ...input, operation: 'replay' as Id })).ok).toBe(false)
  const index = must(await openSqliteIdentityIndex({ identityDirectory: paths.identityDirectory, requireInitialized: true }))
  try {
    expect(must(index.bindingForLocator(locator))).toEqual(binding)
    expect(must(index.highWater(store))).toMatchObject({ gen: '0', rev: '0', receiptDigest: sha256Hex('') })
  } finally {
    await index.dispose()
  }
  const other = { ...input, locator: sha256Hex('other'), profile: { ...profile, run: 'other-run' as Id } }
  expect(await startAuthorityHost(other)).toMatchObject({ error: { code: 'profile-mismatch' } })
  const owner = must(await startAuthorityHost(input))
  try {
    expect(owner.role).toBe('owner')
    expect((await startAuthorityHost(other)).ok).toBe(false)
    const follower = must(await startAuthorityHost({ ...input, profile: other.profile, health: sha256Hex('different Host') }))
    try {
      expect(follower.role).toBe('follower')
      expect(follower.generation).toBe(owner.generation)
    } finally { await follower.dispose() }
  } finally { await owner.dispose() }
  unlinkSync(paths.database)
  expect((await startAuthorityHost(input)).ok).toBe(false)
  expect(existsSync(paths.database)).toBe(false)
})

it.each(['watermark', 'epoch', 'index'])('rejects lost or inconsistent %s before advancing the term', async fault => {
  const input = installation()
  must(await provisionAuthorityStore(input))
  const paths = authorityStorePaths(input.root, input.profile.store)
  if (fault === 'index') {
    truncateSync(paths.identityDatabase)
    const profile = { ...input.profile, id: 'second' as Id, store: 'second' as Profile['store'], anchor: sha256Hex('second') }
    expect(await provisionAuthorityStore({ ...input, locator: sha256Hex('second-dir'), profile }))
      .toMatchObject({ error: { code: 'identity-missing' } })
    expect(statSync(paths.identityDatabase).size).toBe(0)
  } else {
    const index = new DatabaseSync(paths.identityDatabase)
    try { index.exec(fault === 'watermark' ? 'DELETE FROM high_water' : 'UPDATE binding SET epoch=2') }
    finally { index.close() }
  }
  const profile = fault === 'epoch' ? { ...input.profile, bindingEpoch: '2' as Profile['bindingEpoch'] } : input.profile
  expect(await startAuthorityHost({ ...input, profile })).toMatchObject({
    error: { code: fault === 'epoch' ? 'binding-stale' : 'identity-missing' },
  })
  db = new DatabaseSync(paths.database, { readOnly: true })
  expect(db.prepare('SELECT gen, phase, owner_instance FROM meta').get())
    .toEqual({ gen: 0, phase: 'pending', owner_instance: '' })
})

it('requires both the original medium and installation proof before creating a bound Store', async () => {
  const { root, budget, endpointDirectory } = installation()
  const dir = directory('profile')
  const plan = must(await planProfileInstallation(dir, budget))
  const { profile, locator, operation } = plan
  const launch = { root, endpointDirectory, profile, locator, budget, activation: profile.bindingEpoch,
    artifact: sha256Hex('artifact'), install: sha256Hex('install'), health: sha256Hex('health') }
  const digest = sha256Hex('medium')
  expect(await provisionAuthorityStore({ ...plan, root, budget, medium: digest }))
    .toMatchObject({ error: { code: 'legacy-writer-not-isolated' } })
  for (const current of [() => false, () => { throw new Error('lost lock') }]) {
    const result = await attachInstalledAuthority(dir, launch, { operation, verify: () => true },
      { digest, current, acquire: async () => true })
    expect(result).toMatchObject({ error: { code: 'legacy-writer-not-isolated' } })
    expect(existsSync(root)).toBe(false)
  }
})

it('rechecks the medium after Index open and before reserving a Profile', async () => {
  const input = { ...installation(), medium: sha256Hex('medium') }
  const paths = authorityStorePaths(input.root, input.profile.store)
  const result = await provisionAuthorityStore({ ...input, verifyInstallation: () =>
    !existsSync(paths.identityDatabase) || statSync(paths.identityDatabase).size === 0 })
  expect(result).toMatchObject({ error: { code: 'legacy-writer-not-isolated' } })
  const index = must(await openSqliteIdentityIndex({ identityDirectory: paths.identityDirectory, requireInitialized: true }))
  try { expect(must(index.binding(input.profile.id))).toBeNull() } finally { await index.dispose() }
  expect(must(await provisionAuthorityStore({ ...input, verifyInstallation: () => true })).phase).toBe('active')
})

it('does not checkpoint or publish a reservation if the medium disappears while acquiring the lease', async () => {
  const input = { ...installation(), medium: sha256Hex('medium') }
  const { identityDirectory } = authorityStorePaths(input.root, input.profile.store)
  let checks = 0
  const result = await provisionAuthorityStore({ ...input, verifyInstallation: () => ++checks < 4 })
  expect(result).toMatchObject({ error: { code: 'legacy-writer-not-isolated' } })
  const index = must(await openSqliteIdentityIndex({ identityDirectory, requireInitialized: true }))
  try {
    expect(must(index.binding(input.profile.id))?.phase).toBe('reserved')
    expect(must(index.highWater(input.profile.store))).toBeNull()
  } finally { await index.dispose() }
  expect(must(await provisionAuthorityStore({ ...input, verifyInstallation: () => true })).phase).toBe('active')
})

function worktreeOrigin(host: AuthorityTestHost) {
  return { session: host.origin.session, epoch: host.origin.epoch, hostRun: host.origin.hostRun }
}

function worktreeAddGuard(path: string, live: () => boolean, recheck?: () => Promise<Result<true>>): WorktreeGuard {
  return { kind: 'add', path, current: live, recheck: recheck ?? (async () => ok(true)) }
}

it('commits a guarded Worktree add and matched cleanup through the ordered Owner port', async () => {
  const host = await start(directory('primary'))
  const follower = await start(directory('peer'), host)
  const propose = host.authorityHost.proposeWorktree
  expect(propose).toBeTypeOf('function')
  expect(follower.authorityHost.proposeWorktree).toBeUndefined()
  let rechecks = 0
  const live = () => true
  const counted = async () => { rechecks += 1; return ok(true) }
  const extra = directory('extra')
  const candidate = must(await host.facade.bindCandidate(extra, host.budget))
  const plan = must(await propose!(
    { kind: 'add', candidate, access: 'read-write', origin: worktreeOrigin(host) },
    worktreeAddGuard(extra, live, counted), host.budget))
  expect(rechecks).toBe(1)
  const token = must(await host.approve(plan))
  expect(rechecks).toBe(2)
  must(await host.submit(plan, token))
  expect(rechecks).toBe(3)
  const added = must(await host.facade.management(host.origin, host.budget)).rows[0]!
  expect(added.path).toBe(extra)
  const cleanup = must(await propose!(
    { kind: 'remove', member: added.member.id, origin: worktreeOrigin(host) },
    {
      kind: 'remove', member: added.member.id, path: added.path,
      addedAt: added.addedAt, incarnation: added.incarnation, current: live, recheck: counted,
    }, host.budget))
  const cleanupToken = must(await host.approve(cleanup))
  must(await host.submit(cleanup, cleanupToken))
  expect(must(await host.list()).rows).toEqual([])
})

it('rejects a guarded Worktree add that would revive a redirected member', async () => {
  const host = await start(directory('primary'))
  const propose = host.authorityHost.proposeWorktree!
  const extra = directory('extra')
  must(await host.addRoot(extra, 'read-write'))
  const member = must(await host.list()).rows[0]!.id
  const displaced = join(base, 'displaced')
  renameSync(extra, displaced)
  mkdirSync(extra, { mode: 0o700 })
  const store = inspect(host)
  const snapshot = () => ['access_grant', 'member', 'meta', 'consumption', 'commits', 'receipt'].map(table =>
    store.prepare('SELECT * FROM ' + table).all())
  const before = snapshot()
  const candidate = must(await host.facade.bindCandidate(extra, host.budget))
  const result = await propose(
    { kind: 'add', candidate, access: 'read-write', origin: worktreeOrigin(host) },
    worktreeAddGuard(extra, () => true), host.budget)
  expect(result).toMatchObject({ ok: false, error: { code: 'plan-mismatch' } })
  expect(snapshot()).toEqual(before)
  expect(must(await host.refresh()).rows[0]).toMatchObject({ id: member })
})

it('rejects changed Git proof and path reuse at the ordered Worktree submit', async () => {
  const primary = realpathSync.native(directory('primary'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: primary, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'initial')
  git('worktree', 'add', '-q', '-b', 'linked', join(base, 'extra'))
  const extra = realpathSync.native(join(base, 'extra'))
  const host = await start(primary)
  const propose = host.authorityHost.proposeWorktree!
  const inventory = createNodeGitInventory()
  const discovered = must(await inventory.discover(primary, host.budget))
  const candidate = discovered.find(item => item.kind === 'B' && item.canonical === extra)
  expect(candidate).toBeDefined()
  const recheck = async () => {
    const result = await inventory.recheck(primary, candidate, host.budget)
    return result.ok && result.value === 'same' ? ok(true as const) : fail<true>('plan-mismatch', 'stale Git identity')
  }
  const live = () => true
  const bound = must(await host.facade.bindCandidate(extra, host.budget))
  const plan = must(await propose(
    { kind: 'add', candidate: bound, access: 'read-write', origin: worktreeOrigin(host) },
    worktreeAddGuard(extra, live, recheck), host.budget))
  const token = must(await host.approve(plan))
  const config = join(primary, '.git', 'config')
  const original = readFileSync(config)
  writeFileSync(config, Buffer.concat([original, Buffer.from('\n# tampered\n')]))
  expect(await host.submit(plan, token)).toMatchObject({ error: { code: 'plan-mismatch' } })
  expect(must(await host.list()).rows).toEqual([])
  writeFileSync(config, original)
  const fresh = must(await propose(
    { kind: 'add', candidate: bound, access: 'read-write', origin: worktreeOrigin(host) },
    worktreeAddGuard(extra, live, recheck), host.budget))
  must(await host.submit(fresh, must(await host.approve(fresh))))
  const row = must(await host.facade.management(host.origin, host.budget)).rows[0]!
  expect(row).toMatchObject({ path: extra, member: { access: 'read-write' } })

  renameSync(extra, join(base, 'aside'))
  const confirmMissing = async () => {
    const result = await inventory.confirmMissing(row.path, { canonical: row.path, proof: candidate!.proof })
    return result.ok && result.value === true ? ok(true as const) : fail<true>('plan-mismatch', 'stale Git identity')
  }
  const removal = must(await propose(
    { kind: 'remove', member: row.member.id, origin: worktreeOrigin(host) },
    {
      kind: 'remove', member: row.member.id, path: row.path,
      addedAt: row.addedAt, incarnation: row.incarnation, current: live, recheck: confirmMissing,
    }, host.budget))
  const removalToken = must(await host.approve(removal))
  mkdirSync(extra, { mode: 0o700 })
  expect(await host.submit(removal, removalToken)).toMatchObject({ error: { code: 'plan-mismatch' } })
  const retained = must(await host.facade.management(host.origin, host.budget)).rows
  expect(retained).toMatchObject([{
    member: { id: row.member.id, state: 'redirected' },
    incarnation: row.incarnation, addedAt: row.addedAt, path: row.path,
  }])
})

it.each(['approve', 'submit'] as const)('invalidates a guarded Worktree plan when the guard lapses at %s', async phase => {
  const host = await start(directory('primary'))
  const propose = host.authorityHost.proposeWorktree!
  const store = inspect(host)
  const snapshot = () => ['access_grant', 'member', 'meta', 'consumption', 'commits', 'receipt'].map(table =>
    store.prepare('SELECT * FROM ' + table).all())
  const before = snapshot()
  let live = true
  const extra = directory('extra')
  const candidate = must(await host.facade.bindCandidate(extra, host.budget))
  const plan = must(await propose(
    { kind: 'add', candidate, access: 'read-write', origin: worktreeOrigin(host) },
    worktreeAddGuard(extra, () => live), host.budget))
  if (phase === 'approve') {
    live = false
    expect(await host.approve(plan)).toMatchObject({ error: { code: 'plan-mismatch' } })
    expect(await host.approve(plan)).toMatchObject({ error: { code: 'plan-not-found' } })
  } else {
    const token = must(await host.approve(plan))
    live = false
    expect(await host.submit(plan, token)).toMatchObject({ error: { code: 'plan-mismatch' } })
  }
  expect(snapshot()).toEqual(before)
  expect(must(await host.list()).rows).toEqual([])
})

it('rejects a guarded Worktree cleanup whose snapshot does not match the live aggregate', async () => {
  const host = await start(directory('primary'))
  const propose = host.authorityHost.proposeWorktree!
  const extra = directory('extra')
  must(await host.addRoot(extra, 'read-write'))
  const row = must(await host.facade.management(host.origin, host.budget)).rows[0]!
  const store = inspect(host)
  const snapshot = () => ['access_grant', 'member', 'meta', 'consumption', 'commits', 'receipt'].map(table =>
    store.prepare('SELECT * FROM ' + table).all())
  const before = snapshot()
  for (const patch of [
    { incarnation: 'stale-incarnation' as Id },
    { addedAt: '2000-01-01T00:00:00.000Z' },
    { member: 'other-member' as Id },
  ]) {
    const guard: WorktreeGuard = {
      kind: 'remove', member: row.member.id, path: row.path,
      addedAt: row.addedAt, incarnation: row.incarnation,
      current: () => true, recheck: async () => ok(true), ...patch,
    }
    const result = await propose(
      { kind: 'remove', member: row.member.id, origin: worktreeOrigin(host) },
      guard, host.budget)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(['plan-mismatch', 'unknown-member']).toContain(result.error.code)
  }
  expect(snapshot()).toEqual(before)
  expect(must(await host.list()).rows).toMatchObject([{ id: row.member.id }])
})

it.each(['propose', 'approve', 'submit'] as const)('rejects a guarded Worktree %s when the session unbinds during the awaited recheck', async phase => {
  const host = await start(directory('primary'))
  const propose = host.authorityHost.proposeWorktree!
  const store = inspect(host)
  const snapshot = () => ['access_grant', 'member', 'meta', 'consumption', 'commits', 'receipt'].map(table =>
    store.prepare('SELECT * FROM ' + table).all())
  const before = snapshot()
  const unbindAt = phase === 'propose' ? 1 : phase === 'approve' ? 2 : 3
  let calls = 0
  const extra = directory('extra')
  const candidate = must(await host.facade.bindCandidate(extra, host.budget))
  const guard = worktreeAddGuard(extra, () => true, async () => {
    calls += 1
    if (calls === unbindAt) must(await host.facade.unbindOrigin(host.origin, host.budget))
    return ok(true)
  })
  const plan = await propose(
    { kind: 'add', candidate, access: 'read-write', origin: worktreeOrigin(host) },
    guard, host.budget)
  if (phase === 'propose') {
    expect(plan).toMatchObject({ ok: false, error: { code: 'session-stale' } })
  } else {
    const token = await host.approve(must(plan))
    if (phase === 'approve') {
      expect(token).toMatchObject({ ok: false, error: { code: 'session-stale' } })
    } else {
      expect(await host.submit(must(plan), must(token)))
        .toMatchObject({ ok: false, error: { code: 'session-stale' } })
    }
  }
  expect(calls).toBe(unbindAt)
  expect(snapshot()).toEqual(before)
  expect((await host.list()).ok).toBe(false)
})

it('hands the committed guarded Worktree addition to the submitting session once', async () => {
  const primary = realpathSync.native(directory('primary'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: primary, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'initial')
  git('worktree', 'add', '-q', '-b', 'linked', join(base, 'extra'))
  const extra = realpathSync.native(join(base, 'extra'))
  const host = await start(primary)
  const follower = await start(directory('peer'), host)
  const take = host.authorityHost.takeWorktreeAddition
  expect(take).toBeTypeOf('function')
  expect(follower.authorityHost.takeWorktreeAddition).toBeUndefined()

  const propose = host.authorityHost.proposeWorktree!
  const inventory = createNodeGitInventory()
  const discovered = must(await inventory.discover(primary, host.budget))
  const item = discovered.find(d => d.kind === 'B' && d.canonical === extra)
  expect(item).toBeDefined()
  const recheck = async () => {
    const result = await inventory.recheck(primary, item, host.budget)
    return result.ok && result.value === 'same' ? ok(true as const) : fail<true>('plan-mismatch', 'stale Git identity')
  }
  const bound = must(await host.facade.bindCandidate(extra, host.budget))
  const plan = must(await propose(
    { kind: 'add', candidate: bound, access: 'read-write', origin: worktreeOrigin(host) },
    worktreeAddGuard(extra, () => true, recheck), host.budget))
  const receipt = must(await host.submit(plan, must(await host.approve(plan))))
  const row = must(await host.facade.management(host.origin, host.budget)).rows[0]!

  // Plan, receipt and live origin must all match the submitted commit exactly.
  expect(take!('other-plan' as Id, receipt, host.origin, host.budget))
    .toMatchObject({ error: { code: 'plan-mismatch' } })
  for (const patched of [
    { request: 'other-request' as Id },
    { id: 'other-receipt' as Id },
    { digest: sha256Hex('other-receipt') },
    { rev: '9' as U64 },
  ]) {
    expect(take!(plan.id, { ...receipt, ...patched }, host.origin, host.budget))
      .toMatchObject({ error: { code: 'plan-mismatch' } })
  }
  expect(take!(plan.id, receipt, { ...host.origin, session: 'other-session' as Id } as Origin, host.budget))
    .toMatchObject({ error: { code: 'session-stale' } })

  // The stored proof is a copy: tampering with the returned receipt object
  // cannot rewrite what the commit recorded.
  const realId = receipt.id
  ;(receipt as { id: Id }).id = 'tampered' as Id
  expect(take!(plan.id, receipt, host.origin, host.budget))
    .toMatchObject({ error: { code: 'plan-mismatch' } })
  ;(receipt as { id: Id }).id = realId

  // Exact match under re-entry: a receipt whose `id` read consumes the
  // addition first must make the outer take fail — no double-consume.
  let nested: Result<WorktreeAddition> | undefined
  const reentrant = {
    ...receipt,
    get id() {
      nested = take!(plan.id, receipt, host.origin, host.budget)
      return receipt.id
    },
  }
  const outer = take!(plan.id, reentrant, host.origin, host.budget)
  expect(outer).toMatchObject({ error: { code: 'plan-mismatch' } })
  const addition = must(nested!)
  expect(Object.isFrozen(addition)).toBe(true)
  expect(addition).toEqual({
    memberId: row.member.id,
    path: extra,
    addedAt: row.addedAt,
    incarnation: row.incarnation,
    access: 'read-write',
  })
  // Once only — no replay.
  expect(take!(plan.id, receipt, host.origin, host.budget))
    .toMatchObject({ error: { code: 'plan-mismatch' } })
})

it('refuses Worktree attribution for unguarded adds and after the origin is lost or rebound', async () => {
  const host = await start(directory('primary'))
  const take = host.authorityHost.takeWorktreeAddition!
  const propose = host.authorityHost.proposeWorktree!

  // An unguarded add commits, but there is no attributed Worktree addition.
  const plainPath = directory('plain')
  const plainPlan = must(await host.propose(addRootCommand(host.references.candidates.bind(plainPath), 'read-write')))
  const plainReceipt = must(await host.submit(plainPlan, must(await host.approve(plainPlan))))
  expect(take(plainPlan.id, plainReceipt, host.origin, host.budget))
    .toMatchObject({ error: { code: 'plan-mismatch' } })

  const extra = directory('extra')
  const bound = must(await host.facade.bindCandidate(extra, host.budget))
  const plan = must(await propose(
    { kind: 'add', candidate: bound, access: 'read-write', origin: worktreeOrigin(host) },
    worktreeAddGuard(extra, () => true), host.budget))
  const receipt = must(await host.submit(plan, must(await host.approve(plan))))

  // The attribution dies with the session; a rebound origin cannot recover it.
  must(await host.facade.unbindOrigin(host.origin, host.budget))
  expect(take(plan.id, receipt, host.origin, host.budget))
    .toMatchObject({ error: { code: 'session-stale' } })
  const rebound: Origin = { ...host.origin, epoch: 'rebound-epoch' as Id }
  must(await host.facade.bindOrigin(rebound, host.budget))
  expect(take(plan.id, receipt, host.origin, host.budget))
    .toMatchObject({ error: { code: 'session-stale' } })
  expect(take(plan.id, receipt, rebound, host.budget))
    .toMatchObject({ error: { code: 'session-stale' } })

  // Disconnect drops the whole self connection; rebinding afterwards cannot
  // hand the committed addition over either.
  await host.facade.disconnect()
  must(await host.bindOrigin())
  expect(take(plan.id, receipt, host.origin, host.budget))
    .toMatchObject({ error: { code: 'session-stale' } })
})
