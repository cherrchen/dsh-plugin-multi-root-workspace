// @ts-nocheck
/**
 * Stage 5C.2 IP-02 evidence lane: real identity, rebind, fork, default
 * inheritance, FR-03 latest-source revalidation, and source/target isolation.
 * Uses only the installed package's embedded Core; no Lab import.
 */
import { mkdirSync, renameSync, realpathSync, rmSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const packageRoot = process.argv[2]
if (!packageRoot) throw new Error('usage: fork-lane.mjs <installed-package>')
const { core } = await import(pathToFileURL(join(packageRoot, 'lib', 'stage5c2', 'core-api.js')).href)
const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-fork-')))
process.env.DSH_HOME = home
const results = []
const check = (name, ok, detail = null) => { results.push({ name, ok: ok === true, detail }); process.stderr.write((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' ' + JSON.stringify(detail) : '') + '\n') }
const paths = (...parts) => join(home, ...parts)
for (const dir of ['profiles', 'identity', 'host', 'forks']) mkdirSync(paths(dir), { recursive: true, mode: 0o700 })
core.index.ensureIdentityIndex(home).close()

const makeProfile = (name, { provision = true } = {}) => {
  const dir = paths('profiles', name)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const ctx = core.context.createHostContext({ home, profileName: name })
  if (provision) {
    core.identity.initializeProfile(ctx)
    // provisionAuthority is async; the caller awaits through the returned lazy
  }
  return { ctx, dir }
}
const provision = async ctx => { core.identity.initializeProfile(ctx); await core.authority.provisionAuthority(ctx) }

const source = makeProfile('source', { provision: false })
await provision(source.ctx)
const sourceView = core.identity.openProfile(source.ctx)
const grantPath = paths('roots', 'granted')
mkdirSync(grantPath, { recursive: true, mode: 0o700 })
const owner = await core.authority.openOwner(source.ctx, { ownerId: 'ip02-source' })
const grantArgs = { key: 'ip02-grant', path: grantPath, access: 'read-write' }
const grantCap = core.capability.issueCapability(home, {
  kind: 'ui', storeId: sourceView.storeId, profileName: 'source', ops: ['grant-root'],
  planDigest: core.digestOf({ op: 'grant-root', args: { ...grantArgs, path: realpathSync.native(grantPath) } }),
  oneShot: true, ttlMs: 60000, issuedBy: 'ip02-lane',
})
const granted = await owner.grantRoot({ ...grantArgs, path: realpathSync.native(grantPath), capability: grantCap, requestId: 'ip02-grant-1' })
check('source_grant_committed', granted.ok === true && granted.revision === 1, granted)

const target = makeProfile('target', { provision: false })
const plan = await core.fork.planFork({ sourceCtx: source.ctx, targetCtx: target.ctx, inherit: 'selected' })
check('fork_plan_preselected_valid_grant', plan.items.some(item => item.key === 'ip02-grant') && plan.preselected.includes('ip02-grant'), { planId: plan.planId, items: plan.items })
const forkCap = core.capability.issueCapability(home, {
  kind: 'fork-confirm', storeId: sourceView.storeId, profileName: 'target', ops: ['commit-fork'],
  planDigest: plan.planDigest, oneShot: true, ttlMs: 60000, issuedBy: 'ip02-lane',
})
await core.fork.commitFork({ targetCtx: target.ctx, planId: plan.planId, confirmToken: forkCap, sourceCtx: source.ctx })
const targetView = core.identity.openProfile(target.ctx)
check('fork_new_store_id', targetView.storeId !== sourceView.storeId, { source: sourceView.storeId, target: targetView.storeId })
const targetOwner = await core.authority.openOwner(target.ctx, { ownerId: 'ip02-target' })
const targetStatus = await targetOwner.status()
check('fork_inherited_selected_grant', targetStatus.grants['ip02-grant']?.access === 'read-write', targetStatus.grants)
check('fork_source_unchanged', (await owner.status()).grants['ip02-grant']?.access === 'read-write')

// FR-03: plan while the source grant is valid, revoke, then commit. The
// commit must re-read the latest source authority and exclude the grant.
const target2 = makeProfile('target2', { provision: false })
const plan2 = await core.fork.planFork({ sourceCtx: source.ctx, targetCtx: target2.ctx, inherit: 'selected' })
const revokeCap = core.capability.issueCapability(home, {
  kind: 'ui', storeId: sourceView.storeId, profileName: 'source', ops: ['revoke-root'],
  planDigest: core.digestOf({ op: 'revoke-root', args: { key: 'ip02-grant' } }), oneShot: true, ttlMs: 60000, issuedBy: 'ip02-lane',
})
await owner.revokeRoot({ key: 'ip02-grant', capability: revokeCap, requestId: 'ip02-revoke-1' })
const fork2Cap = core.capability.issueCapability(home, {
  kind: 'fork-confirm', storeId: sourceView.storeId, profileName: 'target2', ops: ['commit-fork'],
  planDigest: plan2.planDigest, oneShot: true, ttlMs: 60000, issuedBy: 'ip02-lane',
})
await core.fork.commitFork({ targetCtx: target2.ctx, planId: plan2.planId, confirmToken: fork2Cap, sourceCtx: source.ctx })
const target2View = core.identity.openProfile(target2.ctx)
const target2Owner = await core.authority.openOwner(target2.ctx, { ownerId: 'ip02-target2' })
const target2Status = await target2Owner.status()
check('fr03_revoked_grant_not_inherited', Object.keys(target2Status.grants).length === 0, { storeId: target2View.storeId, grants: target2Status.grants })

// Rename/rebind: same inode, new profile name; store ID and authority survive.
const oldState = core.identity.readIdentityState(source.dir)
await owner.dispose({ reason: 'rename-prep' })
await targetOwner.dispose({ reason: 'lane-done' })
await target2Owner.dispose({ reason: 'lane-done' })
const renamedDir = paths('profiles', 'source-renamed')
renameSync(source.dir, renamedDir)
const renamedCtx = core.context.createHostContext({ home, profileName: 'source-renamed' })
const current = renamedCtx.assertCurrent()
const to = { profileName: 'source-renamed', binding: { realpath: current.profileDir, dev: current.binding.dev, ino: current.binding.ino } }
const from = { profileName: oldState.profileName, binding: oldState.binding }
const rebindDigest = core.identity.rebindPlanDigest({ storeId: oldState.storeId, from, to })
const rebindCap = core.capability.issueCapability(home, {
  kind: 'rebind-confirm', storeId: oldState.storeId, profileName: 'source-renamed', ops: ['rebind'],
  planDigest: rebindDigest, oneShot: true, ttlMs: 60000, issuedBy: 'ip02-lane',
})
const rebound = core.identity.rebindProfile(renamedCtx, { confirmToken: rebindCap, reason: 'ip02-lane' })
const reboundView = core.identity.openProfile(renamedCtx)
check('rename_rebind_preserves_store_id', rebound.ok === true && reboundView.storeId === oldState.storeId, { storeId: reboundView.storeId, info: rebound })
const reboundOwner = await core.authority.openOwner(renamedCtx, { ownerId: 'ip02-renamed' })
const reboundStatus = await reboundOwner.status()
check('rename_preserves_authority', reboundStatus.storeId === oldState.storeId && reboundStatus.generation >= 1, { generation: reboundStatus.generation, revision: reboundStatus.revision })
await reboundOwner.dispose({ reason: 'lane-end' })
rmSync(home, { recursive: true, force: true })
process.stdout.write(JSON.stringify({ ok: results.every(result => result.ok), home, results }, null, 2) + '\n')
if (!results.every(result => result.ok)) process.exit(1)
