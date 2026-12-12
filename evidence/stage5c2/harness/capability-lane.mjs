// @ts-nocheck
/** Stage 5C.2 capability negative lane: plan binding is mandatory and exact. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const packageRoot = process.argv[2]
if (!packageRoot) throw new Error('usage: capability-lane.mjs <installed-package>')
const { core } = await import(pathToFileURL(join(packageRoot, 'lib', 'stage5c2', 'core-api.js')).href)
const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-cap-')))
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
const owner = await core.authority.openOwner(ctx, { ownerId: 'cap-lane' })
const results = []
const check = (name, ok, detail = null) => { results.push({ name, ok: ok === true, detail }); process.stderr.write((ok ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n') }

let omitted
try {
  core.capability.issueCapability(home, {
    kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['grant-root'],
    planDigest: null, oneShot: true, ttlMs: 60000, issuedBy: 'cap-lane',
  })
} catch (error) { omitted = error?.code ?? String(error?.message ?? error) }
check('plan_digest_cannot_be_omitted', omitted === 'capability-invalid', { code: omitted })

const planDigest = core.digestOf({ op: 'grant-root', args: { key: 'k', path: realpathSync.native(root), access: 'read-only' } })
const wrongCap = core.capability.issueCapability(home, {
  kind: 'ui', storeId: view.storeId, profileName: 'p', ops: ['grant-root'],
  planDigest, oneShot: true, ttlMs: 60000, issuedBy: 'cap-lane',
})
let mismatch
try {
  await owner.grantRoot({ key: 'k', path: realpathSync.native(root), access: 'read-write', capability: wrongCap, requestId: 'cap-wrong' })
} catch (error) { mismatch = error?.code ?? String(error?.message ?? error) }
const status = await owner.status()
check('wrong_plan_digest_refused', mismatch === 'capability-scope-mismatch' && Object.keys(status.grants).length === 0, { code: mismatch, revision: status.revision })
check('one_shot_not_burned_before_commit', status.revision === 0, { revision: status.revision })
await owner.dispose({ reason: 'lane-end' })
rmSync(home, { recursive: true, force: true })
process.stdout.write(JSON.stringify({ ok: results.every(result => result.ok), results }, null, 2) + '\n')
if (!results.every(result => result.ok)) process.exit(1)
