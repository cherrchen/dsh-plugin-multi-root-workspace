import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
// HMR treats the linked checkout as reloadable. Keep its app-boot copy in
// the launcher's static graph so the root Include survives profile reloads.
import '@deepseek-ai/dsh-app-boot'
import { ensureTarball } from './lib/artifact-store.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'
import { openTarGz } from './lib/tar.mjs'
import { autoReviewBattery } from './lib/auto-review-battery.mjs'
import { AUTO_REVIEW_CONTRACT_DATA } from './lib/auto-review-development.mjs'
import { bootProfile, composeProfile } from './lib/profile-boot.mjs'
import { legacyCompositionFixture } from './lib/legacy-composition-fixture.mjs'
import { disposeHistoricalFixture, ensureHistoricalFixture, installHistoricalFixturePackage } from './lib/historical-fixture.mjs'
import { profileContextOverlays } from './lib/profile-context.mjs'
import { removeBehaviorHome } from './lib/smoke-cleanup.mjs'
import { loadAppBoot, loadRuntimeModule, resolveScratchHome, installPluginProfile, ensureProfileCopyImport, runtimeRequire } from './lib/dsh-runtime.mjs'
const installedRelease = JSON.parse(readFileSync(runtimeRequire().resolve('@deepseek-ai/dsh/package.json'),'utf8')).version
const installedBaseline = AUTO_REVIEW_CONTRACT_DATA.baselineOf(installedRelease)
if (installedBaseline === undefined) {
  console.log(`[auto-review] skipped: DSH ${installedRelease} is not a joint Auto Review release; ordinary gates remain active`)
  process.exit(0)
}
console.log(`[auto-review] joint baseline ${installedBaseline} on DSH ${installedRelease}`)
const app = await loadAppBoot()
const home = resolveScratchHome(`auto-review-${process.pid}`)
// Exclusive create: a stale or symlinked scratch home is refused by EEXIST,
// never adopted or removed — cleanup only ever deletes this process's tree.
mkdirSync(dirname(home), { recursive: true })
mkdirSync(home)
const packed = process.env.DSH_AUTO_REVIEW_PACKED === '1'
const pack = packed ? await ensureTarball({ policy: resolveResourcePolicy() }) : undefined
if (pack) {
  const members = await openTarGz(pack.tarball)
  for (const file of ['package/lib/auto-review.js','package/lib/auto-review-legacy.js','package/lib/auto-review-current.js','package/lib/types/auto-review/entry.d.ts','package/src/auto-review/LICENSE','package/src/auto-review/FORK.md']) assert.ok(members.has(file), `missing ${file}`)
  assert.ok(!members.has('package/configure.mjs'))
}
const official = '@deepseek-ai/dsh-experimental-auto-review'
const entryId = 'include:multi-root-auto-review'
// The shipped patch pins `multi-root-auto-review` to the artifact's
// `/auto-review` entry and the patch grammar cannot repoint a row name (an
// id-targeted `name` mismatch is skipped), so the HISTORICAL leg keeps that
// row disabled and mounts the fixture's own auto-review entry under a
// separate row id — the shipped `getProductionRuntime` instanceof pair check
// only recognizes ITS provider classes.
const fixtureRowId = 'multi-root-auto-review-historical'
const fixtureEntryId = `include:${fixtureRowId}`
// The HISTORICAL legs route their fixture rows to this process's own
// scratch fixture package (retired JSON registry), never to the installed
// artifact; the per-process build dir is removed in the finally below.
const fixtureBuildDir = await ensureHistoricalFixture('auto-review')
try {
  for (const template of ['web', 'headless']) for (const first of [true, false]) {
    const name = `${template}-${first}`
    const dir = join(home, 'profiles', name)
    app.initProfile(dir, ['@deepseek-ai/dsh-base', `@deepseek-ai/dsh-${template === 'web' ? 'web-app' : 'headless'}`])
    ensureProfileCopyImport(home, name)
    assert.equal(await installPluginProfile(name, home, pack?.tarball), 0)
    const baselinePatch = template === 'web' ? '' : '- id: headless-runner\n  disabled: true\n'
    const patch = join(dir, 'cordis.patch.yml')
    writeFileSync(patch, baselinePatch || '[]\n')
    const prepare = async (host, {installAnchor}) => {
      host.provide('profileContext', {
        name, dir, home, patchPath:patch, installAnchor, cwd:process.cwd(),
        startedBundles:app.readProfileManifest('probe',dir).dsh.profile.bundles,
        ...profileContextOverlays(), telemetryDisabledEnv:undefined,
      })
      const {provideCmdline} = await loadRuntimeModule('@deepseek-ai/dsh-cmdline')
      provideCmdline(host,{args:template === 'web' ? ['--no-open','--port','0'] : [],exit:()=>{}})
    }
    let {ctx} = await bootProfile(name,home,prepare)
    try {
      assert.equal(ctx.permissionPresets.names.includes('auto'),false)
      assert.equal(ctx.get('multiRootReviewContext'),undefined)
      // The cold Native default mounts no Registry: the first boot is native.
      assert.equal(ctx.get('multiRootRegistry'),undefined)
      const row = [...ctx.loader.entries()].find(row => row.id === entryId)
      assert.ok(row); assert.equal(row.disabled,true); assert.equal(row.fiber,undefined)
      console.log(`[auto-review] ${name}: cold Native default boot — entry visible and disabled; no owner, context or registry`)
    } finally { await ctx.fiber.dispose() }
    // HISTORICAL: the rest of this battery exercises the legacy Auto Review
    // composition, so the non-shipped fixture is applied as a TEST profile
    // patch inside this scratch home only, before the legacy row is enabled.
    // Its rows resolve into the scratch-only historical fixture package —
    // the installed artifact is never patched.
    const fixturePackage = installHistoricalFixturePackage(home, name, fixtureBuildDir)
    const fixtureAutoReviewRow = `- insert:\n    - id: ${fixtureRowId}\n      name: '${fixturePackage}/auto-review'\n      disabled: true\n      required: true\n`
    const legacyPatch = legacyCompositionFixture(home, fixturePackage) + fixtureAutoReviewRow + baselinePatch
    writeFileSync(patch,legacyPatch)
    const manifest = app.readProfileManifest('probe',dir)
    const bundles = manifest.dsh.profile.bundles
    app.writeProfileBundles(dir,manifest,first ? [...bundles.slice(0,2),official,...bundles.slice(2)] : [...bundles,official])
    const activated = await bootProfile(name,home,prepare)
    ctx = activated.ctx
    const bootApp = activated.appBoot
    const recompose = async () => {
      const next = await composeProfile(name,home)
      await bootApp.reconcileProfilePatches(ctx,next.patches,'auto-review-smoke')
    }
    const setEnabled = async enabled => {
      console.log(`[auto-review] ${name}: row -> ${enabled}`)
      const manager = ctx.get('pluginManager')
      if (manager !== undefined) {
        const row = (await manager.listPlugins()).find(row => row.entryId === fixtureEntryId)
        assert.ok(row); assert.equal(row.readOnlyReason,undefined)
        const result = await manager.setPluginEnabled(fixtureEntryId,enabled)
        assert.notEqual(result.application,'failed',JSON.stringify(result))
        if (result.application === 'restart-required') await recompose()
      } else {
        writeFileSync(patch,`${legacyPatch}- id: ${fixtureRowId}\n  disabled: ${!enabled}\n`)
        await recompose()
      }
    }
    try {
      assert.equal(ctx.permissionPresets.names.filter(x=>x==='auto').length,1)
      assert.equal(ctx.get('multiRootReviewContext'),undefined)
      await setEnabled(true)
      assert.ok(ctx.get('multiRootReviewContext'))
      assert.equal(ctx.permissionPresets.names.filter(x=>x==='auto').length,1)
      assert.ok(![...ctx.loader.entries()].some(row=>row.options.name===official))
      const filesBefore = [readFileSync(join(dir,'package.json'),'utf8'),readFileSync(patch,'utf8')]
      for (let i=0;i<2;i++) await recompose()
      assert.deepEqual([readFileSync(join(dir,'package.json'),'utf8'),readFileSync(patch,'utf8')],filesBefore)
      assert.ok(ctx.get('multiRootReviewContext'))
      const {session} = await autoReviewBattery(ctx,name)
      await setEnabled(false)
      assert.equal(ctx.permissionPresets.current(session),'danger-full-access')
      assert.equal(ctx.get('multiRootReviewContext'),undefined)
      assert.equal(ctx.permissionPresets.names.filter(x=>x==='auto').length,1)
      assert.ok([...ctx.loader.entries()].some(row=>row.options.name===official&&!row.disabled))
      await setEnabled(true)
      assert.equal(ctx.permissionPresets.current(session),'danger-full-access')
      assert.ok(ctx.get('multiRootReviewContext'))
      assert.equal(ctx.permissionPresets.names.filter(x=>x==='auto').length,1)
      await setEnabled(false)
      assert.ok(ctx.get('fs')); assert.ok(ctx.get('sandbox')); assert.ok(ctx.get('multiRootRegistry'))
      console.log(`[auto-review] ${name}: single row toggle, both bundle orders, repeated reload, owner drain and official restore passed`)
    } finally { await ctx.fiber.dispose() }
    ;({ctx} = await bootProfile(name,home,prepare))
    try {
      assert.equal(ctx.get('multiRootReviewContext'),undefined)
      assert.equal(ctx.permissionPresets.names.filter(x=>x==='auto').length,1)
    } finally { await ctx.fiber.dispose() }
  }
} finally {
  await removeBehaviorHome(home,process.env.DSH_SMOKE_DEFER_HOME_CLEANUP === '1')
  await disposeHistoricalFixture(fixtureBuildDir)
}
