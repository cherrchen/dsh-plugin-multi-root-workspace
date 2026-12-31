// CLI composition control only. The dump does not start a managed Host.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateDumpConfig } from '../../../scripts/lib/certification-drivers/cli.mjs'

const base = process.env.DSH_HOME
assert.equal(base, join(process.env.HOME, 'case'))
const cli = join(dirname(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')), 'lib/bin.js')
const invoke = (...args) => execFileSync(process.execPath, [cli, ...args], {
  cwd: base, timeout: 15_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
})
const dsh = invoke('--version').trim()
const dump = (...args) => evaluateDumpConfig('@dsh-electron/dsh-plugin-multi-root-workspace',
  invoke('--profile', 'headless', ...args, '--dump-config'))
const baseline = dump()
assert.deepEqual(baseline.missing, ['exact cold Native row set'])
const patch = fileURLToPath(new URL('../../../cordis.patch.yml', import.meta.url))
const overlay = dump('--patch', patch)
console.log('H19 ' + JSON.stringify({ variant: 'cold', dsh, baseline: baseline.ok, overlay: overlay.ok }))
