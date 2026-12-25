import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { nativeTransportAvailability } from '@dsh-plugin-multi-root-workspace/adapters/ipc'
import { createPhysicalIdentity } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { setRootAccessCommand } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { authorityStorePaths } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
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

it.each(['list', 'propose', 'approve', 'submit', 'admit'] as const)('rejects %s if the session ends during physical revalidation', async phase => {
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
    propose: () => host.propose(command),
    approve: () => host.approve(plan), submit: () => host.submit(plan, token),
  })[phase]()
  expect(ended).toBe(true)
  expect(snapshot()).toEqual(before)
  expect(result).toMatchObject({ ok: false, error: { code: 'session-stale' } })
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
  must(await owner.addRoot(alias, 'read-write'))
  must(await follower.addRoot(shared, 'read-write'))
  const a = must(await owner.list()).rows[0]!.id
  const b = must(await follower.list()).rows[0]!.id
  expect(a).not.toBe(b)
  const store = inspect(owner)
  const grants = () => store.prepare('SELECT * FROM access_grant ORDER BY m').all()
  const grant = (id: string) => grants().find(row => row.m === id)!
  const originalA = grant(a)
  const originalB = grant(b)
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
  expect(must(await owner.refresh()).rows[0]?.state).toBe('redirected')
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
})
