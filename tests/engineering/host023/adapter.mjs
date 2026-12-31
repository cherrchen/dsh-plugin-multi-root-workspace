// Invoke the pinned adapter's own discovery and root preparation, never a replacement kernel.
import assert from 'node:assert/strict'
import { realpathSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { measureTuiBackend } from '../../../scripts/lib/certification-drivers/tui.mjs'
import { TUI_NPM_INTEGRITY_SHA512 } from '../../../scripts/lib/tui-provenance.mjs'

const [phase, entry, cli, pack, tui] = process.argv.slice(2)
assert.match(process.env.HOME, /^\/private\/tmp\/h023-[\w-]+\/home$/u)
assert.equal(process.env.DSH_HOME, join(process.env.HOME, '.dsh'))
assert.equal(createHash('sha512').update(readFileSync(tui)).digest('hex'), TUI_NPM_INTEGRITY_SHA512)
assert.equal(measureTuiBackend(cli), '0.2.2-rc.5')
const pkg = dirname(dirname(entry))
const manifest = JSON.parse(readFileSync(join(pkg, 'package.json')))
assert.equal(manifest.version, '0.20.2')
assert.equal(join(pkg, manifest.bin['dsh-tui']), entry)
const adapter = await import(pathToFileURL(join(pkg, 'lib/types/dsh-adapter/host-dsh.js')))
const host = await adapter.loadHostDsh()
assert.equal(host.version, '0.2.2-rc.5')
assert.equal(realpathSync(join(host.packageDir, 'lib/bin.js')), cli)
console.log('loaded')
const name = 'dsh-tui'
const dir = join(process.env.DSH_HOME, 'profiles', name)
const plugin = '@dsh-electron/dsh-plugin-multi-root-workspace'
const bundles = ['@deepseek-ai/dsh-base', plugin, manifest.name]
if (phase === 'initial') {
  host.appBoot.initProfile(dir, [bundles[0]])
  const current = host.appBoot.readProfileManifest(name, dir)
  host.appBoot.writeProfileBundles(dir, { ...current, dependencies: { [plugin]: 'file:' + pack, [manifest.name]: 'file:' + tui } }, bundles)
}
const root = await adapter.prepareHostRoot(host, { profile: name, args: [], exitSeam: {} })
console.log('prepared')
try {
  await root.selectKernel(true)
  console.log('selected')
  const ctx = root.ctx.get('profileContext')
  assert.equal(realpathSync(ctx.dir), dir)
  assert.deepEqual(ctx.startedBundles, bundles)
  assert.deepEqual(ctx.overlays, [])
  console.log('layers')
} finally {
  root.uninstallFailLoud()
  await root.ctx.fiber.dispose()
}
console.log('disposed')
