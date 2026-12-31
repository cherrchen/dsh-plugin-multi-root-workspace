// Opt-in macOS preflight. Only use a trusted tarball from the current offline build.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tarballContentDigest } from '../../../scripts/lib/certification-drivers/web.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const require = createRequire(import.meta.url)
const version = '0.2.2-rc.5'
const seen = new Set()
function inspect(loader, name) {
  const file = loader.resolve(name + '/package.json')
  if (seen.has(file)) return
  seen.add(file)
  const manifest = loader(file)
  if (manifest.version !== version) throw new Error('mixed DSH installation')
  for (const dep of Object.keys(manifest.dependencies ?? {})) {
    if (dep.startsWith('@deepseek-ai/dsh')) inspect(createRequire(file), dep)
  }
}
if (process.platform !== 'darwin' || !process.env.PLAYWRIGHT_BROWSERS_PATH || !process.argv[2]) {
  throw new Error('requires macOS, PLAYWRIGHT_BROWSERS_PATH and the trusted local pack')
}
const deps = require('../../../package.json').devDependencies
for (const [name, pin] of Object.entries(deps)) {
  if (!name.startsWith('@deepseek-ai/dsh')) continue
  if (pin !== version) throw new Error('use paired rc.5 manifests')
  inspect(require, name)
}
const tgz = realpathSync(process.argv[2])
const packed = tarballContentDigest(tgz)
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex')
for (const name of ['lib/authority-launcher.js', 'lib/client.js']) {
  if (!packed.entries.some(entry => entry.path === name)) throw new Error('missing entry')
}
for (const entry of packed.entries) {
  if (entry.path.startsWith('lib/') && sha(join(root, entry.path)) !== entry.sha256) throw new Error('build mismatch')
}
console.log(JSON.stringify({ version, packages: seen.size, playwright: require('playwright/package.json').version,
  tarball: sha(tgz), digest: packed.digest, files: packed.files }))
const test = 'tests/engineering/host001/'
for (const ordinary of [true, false]) {
  const home = mkdtempSync('/private/tmp/h001-')
  try {
    const args = ordinary ? [test + 'ordinary.mjs'] :
      ['--import', 'tsx/esm', '--import', './tests/support/source-loader.mjs', test + 'run.ts']
    const run = spawnSync('/usr/bin/sandbox-exec', ['-f', test + 'loopback.sb', process.execPath, ...args, tgz], {
      cwd: root, timeout: 240_000, encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, DSH_HOME: home, TMPDIR: home, npm_config_offline: 'true',
        DSH_TELEMETRY_DISABLED: '1', PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH },
    })
    const reports = run.stdout?.split('\n').filter(line => line.startsWith(ordinary ? '{"version":' : '{"dsh":'))
      .map(line => JSON.parse(line)) ?? []
    for (const record of reports) console.log(JSON.stringify(record))
    if (run.status !== 0 || reports.length !== (ordinary ? 1 : 2) || reports.some((record, i) => {
      const result = ordinary ? record : record.report
      return !result?.passed || result.digest !== packed.digest || (ordinary ? record.version !== version :
        record.dsh !== version || !record.ready || !record.clean || record.mode !== ['native', 'enhanced'][i])
    })) process.exitCode = 1
  } finally { rmSync(home, { recursive: true, force: true }) }
}
