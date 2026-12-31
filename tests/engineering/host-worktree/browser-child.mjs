import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import * as host from '@deepseek-ai/dsh-app-boot'
import settings from '@deepseek-ai/dsh-settings'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import { serveInstalledHost } from '../../../lib/authority-launcher.js'
import { id, stage } from '../host001/play.mjs'
import { browse, prepareTree } from './play.mjs'
const base = process.argv[2], tgz = process.argv[3]
const require = createRequire(import.meta.url)
const installAnchor = require.resolve('@deepseek-ai/dsh/package.json')
const fromHost = createRequire(installAnchor)
const { DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot } = fromHost('@deepseek-ai/dsh-launch-environment')
const { provideCmdline } = fromHost('@deepseek-ai/dsh-cmdline')
const dir = join(base, 'primary')
const packageName = 'managed-settings'
const packageDir = join(dir, 'node_modules', packageName)
const patchPath = join(packageDir, 'cordis.patch.yml')
const startedBundles = [packageName]
const editor = createRequire(require.resolve('@deepseek-ai/dsh-app-boot/package.json'))('@deepseek-ai/dsh-config-editor').default
const result = {}
let retired
let active
const save = step => { result.step = step; writeFileSync(join(base, active.mode + '.json'), JSON.stringify(result)) }
result.digest = stage(dir, tgz)
host.initProfile(dir, startedBundles)
mkdirSync(packageDir, { recursive: true })
writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: packageName, version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } }))
writeFileSync(patchPath, JSON.stringify([{
  insert: [
    { id: 'config-editor', name: 'cordis:editor' },
    { id: 'settings', name: 'cordis:settings' },
    { id: 'multi-root-worktrees', name: 'cordis:managed-worktree-settings' }
  ]
}]))
writeFileSync(join(dir, 'cordis.yml'), '[]')
const full = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', id]
const manifest = { ...host.readProfileManifest('web', dir), dependencies: { [id]: 'file:' + tgz } }
host.writeProfileBundles(dir, manifest, full)
const snapshot = host.loadProfileDirectory('web', dir, installAnchor)
const all = host.composeEntries(snapshot.layers.map(layer => layer.patches))
// The supervisor and settings fixture already provide these services. Preserve the
// actual Web App and bare plugin loader rows, including their original providers.
const owned = ['config-editor', 'settings', 'sandbox-policy', 'session-projection', 'sandbox', 'fs-sandbox', 'multi-root-compat']
const insert = all.filter(row => !owned.includes(row.id) && row.id !== 'ui-settings-general')
const general = all.find(row => row.id === 'ui-settings-general')
if (!general || all.filter(row => row.name === id).length !== 1) throw Error('incomplete graph')
// Preview acknowledgement must be writable and persist across the managed restart.
const userFile = join(dir, 'cordis.patch.yml')
if (!existsSync(join(base, 'profile-ready'))) {
  writeFileSync(userFile, JSON.stringify([{ insert: [general] }]))
  writeFileSync(join(base, 'profile-ready'), 'yes')
}
result.rows = { composed: all.length, overlay: insert.length, anchor: all.filter(row => row.name === id).length }
host.writeProfileBundles(dir, manifest, startedBundles)
const profile = {
  name: 'web', dir, home: base, startedBundles, patchPath: join(dir, 'cordis.patch.yml'),
  installAnchor, cwd: dir, overlays: [{ insert }], overlayPaths: [], telemetryDisabledEnv: '1'
}
const resolution = await host.createRuntimeResolution({ installAnchor, profile: snapshot })
process.chdir(dir)
const ready = new Set()
await serveInstalledHost({
  host, settings, editor,
  approve(binding) {
    active = binding
    save('approval')
    return { profile, approved: { dir, installAnchor, packageName, packageDir, patchPath }, legacyRoot: join(base, 'legacy') }
  },
  current: binding => binding === active,
  confirmRoots: async ({ plan, request }) => {
    result.confirmations = (result.confirmations ?? 0) + 1
    result.requestHash = createHash('sha256').update(request).digest('hex')
    return { id: plan.id, digest: plan.digest, request }
  },
  async prepare(ctx) {
    save('prepare')
    ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]))
    await ctx.plugin(host.PluginPackages, { resolution })
    provideCmdline(ctx, { args: ['--no-open', '--host', '127.0.0.1', '--port', '0'], exit: code => { result.code = code; save('exit') }, ready: { onReady: fn => { ready.add(fn); return () => ready.delete(fn) } } })
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: dir })
    save('prepared')
  },
  async start(ctx, binding, managed, originOf, files) {
    save('started')
    for (const fn of ready) fn()
    const origin = ctx.webServer.getOrigin()
    result.live = managed.currentState().ready
    try {
      save('git')
      prepareTree(base, dir, binding.mode)
      save('enable')
      if (binding.mode === 'native') await ctx.settings.mutate('multi-root-worktrees', [{ op: 'set', path: ['enabled'], value: true }])
      const observed = { ctx, dir, mode: binding.mode, originOf, files }
      await browse(ctx.connection.authenticatedUrl(origin), base, result, observed)
      retired = observed.retired
      result.passed = result.live && result.stockPrimary !== false && (process.argv[4] !== '--files' || result.files === true) && result.worktree && result.blocked === 0 && result.errors.length === 0
    } catch (e) { result.error = e.name; result.loc = e.stack?.match(/play.mjs:\d+/u)?.[0] }
    save(result.step)
  }
})
if (retired) {
  const released = await retired().catch(() => false)
  writeFileSync(join(base, active.mode + '.released'), JSON.stringify(released))
}
