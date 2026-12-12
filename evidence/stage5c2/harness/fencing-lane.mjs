// @ts-nocheck
/**
 * Stage 5C.2 authority lane: one-shot capability consumption, lost-handle
 * refusal, and creation-time file protection on the embedded Core.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const packageRoot = process.argv[2]
if (!packageRoot) throw new Error('usage: fencing-lane.mjs <installed-package>')
const { core } = await import(pathToFileURL(join(packageRoot, 'lib', 'stage5c2', 'core-api.js')).href)
const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-fence-')))
process.env.DSH_HOME = home
for (const dir of ['profiles', 'identity', 'host']) mkdirSync(join(home, dir), { recursive: true, mode: 0o700 })
core.index.ensureIdentityIndex(home).close()
const profileDir = join(home, 'profiles', 'p')
mkdirSync(profileDir, { recursive: true, mode: 0o700 })
const ctx = core.context.createHostContext({ home, profileName: 'p' })
core.identity.initializeProfile(ctx)
await core.authority.provisionAuthority(ctx)
const view = core.identity.openProfile(ctx)
const root = join(home, 'root')
mkdirSync(root, { recursive: true, mode: 0o700 })
const results = []
const check = (name, ok, detail = null) => { results.push({ name, ok: ok === true, detail }); process.stderr.write((ok ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n') }

const authorityDir = view.paths.authorityDir
const db = view.paths.authorityDb
const modes = {}
for (const path of [db, db + '-wal', db + '-shm', view.paths.lease]) {
  try { modes[path.split('/').pop()] = (statSync(path).mode & 0o777).toString(8) } catch { modes[path.split('/').pop()] = 'missing' }
}
modes.identityDb = (statSync(join(home, 'identity', 'identity-index.db')).mode & 0o777).toString(8)
modes.authorityDir = (statSync(authorityDir).mode & 0o777).toString(8)
check('creation_time_0600_files_0700_dirs', Object.entries(modes).every(([key, value]) => key.endsWith('Dir') ? value === '700' : value === '600'), modes)

const owner = await core.authority.openOwner(ctx, { ownerId: 'fence-owner' })
const planDigest = core.digestOf({ op: 'grant-root', args: { key: 'k', path: realpathSync.native(root), access: 'read-write' } })
const capability = core.capability.issueCapability(home, {
  kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['grant-root'],
  planDigest, oneShot: true, ttlMs: 60_000, issuedBy: 'fence-lane',
})
const settled = await Promise.allSettled([
  owner.grantRoot({ key: 'k', path: realpathSync.native(root), access: 'read-write', capability, requestId: 'fence-a' }),
  owner.grantRoot({ key: 'k', path: realpathSync.native(root), access: 'read-write', capability, requestId: 'fence-b' }),
])
const fulfilled = settled.filter(entry => entry.status === 'fulfilled')
const rejected = settled.filter(entry => entry.status === 'rejected')
const statusAfter = await owner.status()
check('one_shot_consumed_exactly_once', fulfilled.length === 1 && rejected.length === 1 && rejected[0].reason?.code === 'capability-used' && statusAfter.revision === 1, {
  fulfilled: fulfilled.length,
  rejected: rejected.map(entry => entry.reason?.code ?? String(entry.reason)),
  revision: statusAfter.revision,
})
await owner.dispose({ reason: 'fencing-lane-dispose' })
let lost
try {
  await owner.grantRoot({ key: 'k2', path: realpathSync.native(root), access: 'read-only', capability, requestId: 'fence-lost' })
} catch (error) { lost = error?.code ?? String(error?.message ?? error) }
check('disposed_handle_refused', lost === 'handle-disposed' || lost === 'authority-stopping', { code: lost })
rmSync(home, { recursive: true, force: true })
process.stdout.write(JSON.stringify({ ok: results.every(result => result.ok), results }, null, 2) + '\n')
if (!results.every(result => result.ok)) process.exit(1)
