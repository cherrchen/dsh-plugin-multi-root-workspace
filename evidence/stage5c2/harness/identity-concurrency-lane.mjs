import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathToFileURL } from 'node:url'
const pkg = process.argv[2]
if (!pkg) throw new Error('usage: identity-concurrency-lane.mjs <installed-package>')
const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-idc-')))
process.env.DSH_HOME = home
const { core } = await import(pathToFileURL(join(pkg, 'lib', 'stage5c2', 'core-api.js')).href)
for (const dir of ['profiles', 'identity', 'host']) mkdirSync(join(home, dir), { recursive: true, mode: 0o700 })
core.index.ensureIdentityIndex(home).close()
const child = fileURLToPath(new URL('./identity-child.mjs', import.meta.url))
const run = name => new Promise(resolve => {
  const p = spawn(process.execPath, [child, pkg, home, name], { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
  p.on('close', code => { let json = null; try { json = JSON.parse(out.trim().split('\n').pop()) } catch {} ; resolve({ name, code, json, err: err.slice(-400) }) })
})
const results = await Promise.all(['a', 'b', 'c', 'd'].map(run))
const index = core.index.openIndex(home)
let identities = []
try { identities = core.index.listIdentities(index, 'active') } finally { index.close() }
const unique = new Set(identities.map(row => row.store_id))
const ok = results.every(r => r.code === 0 && r.json?.ok === true) && identities.length === 4 && unique.size === 4
process.stdout.write(JSON.stringify({ ok, home, results, active: identities.map(row => ({ profile: row.profile_name, storeId: row.store_id })), unique: unique.size }, null, 2) + '\n')
rmSync(home, { recursive: true, force: true })
if (!ok) process.exit(1)
