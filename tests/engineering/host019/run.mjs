// Dedicated test-only supervised installation, using the existing CLI fixture pins.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { authorityStorePaths } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { inspectRetiredCliStore } from '../../../scripts/lib/certification-drivers/cli-plan.mjs'
import { installCli } from '../../support/managed-boot-fixture.ts'
import { createHash, randomUUID } from 'node:crypto'
import { type, release } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { openInstalledSupervisor } from '../../../src/production/launcher.ts'
import { readInstalledVersion } from '../../../src/compat/dsh-version.ts'
import { asU64 } from '../../support/application-memory.ts'
import { NODE_CHILD_WARNING_ARGS, SOURCE_LOADER_PATH } from '../../support/node-ts.ts'

async function startFixture(base, variant, extra) {
  const artifact = sha256Hex('cli')
  const installed = await installCli(base, artifact)
  const { coreDigest } = installed.options.inspect()
  const dsh = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox')
  const context = {
    id: randomUUID(), dsh, hostVersion: dsh, mode: 'native', host: 'cli', source: 'verified',
    packageName: '@dsh-electron/dsh-plugin-multi-root-workspace', version: 'fixture',
    os: process.platform, osBuild: type() + ' ' + release(), arch: process.arch,
    node: process.versions.node, abi: process.versions.modules, core: coreDigest, tarball: artifact,
    adapter: sha256Hex('adapter'), provider: sha256Hex('fixture'), runtime: sha256Hex('flags'),
  }
  const { stableJson, defaultDefinitions, defaultRequirements } =
    await import(new URL('../../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
  const requirements = defaultRequirements().filter(r =>
    ['write', 'edit', 'apply_patch', 'delete', 'write.staging', 'write.residue', 'write.exclusive', 'worktree'].includes(r.operation) ||
    (dsh === '0.2.3-alpha.4' && r.operation === 'bash'))
  const definitions = defaultDefinitions().filter(def => def.kind === 'mandatory' ||
    requirements.some(row => row.all.includes(def.id)) ||
    requirements.some(row => row.extra.some(item => item.require.includes(def.id))))
  const caps = definitions.map(def => def.id)
  const proof = { id: randomUUID(), report: sha256Hex('fixture'), revision: 'fixture', contexts: [context.id],
    caps, scope: 'native', cases: [randomUUID()], negative: [randomUUID()], result: 'pass' }
  const catalog = { schema: 1, contexts: [context], evidence: [proof], requirements, definitions,
    rules: caps.map(cap => ({ id: randomUUID(), cap, contexts: [context.id], verdict: { status: 'SUPPORTED', evidence: [proof.id] } })) }
  const overlay = { ...context, id: randomUUID(), mode: 'enhanced', provider: sha256Hex('overlay') }
  catalog.contexts.push(overlay)
  proof.contexts.push(overlay.id)
  for (const rule of catalog.rules) rule.contexts.push(overlay.id)
  const bytes = stableJson(catalog)
  const evidencePin = { packageName: context.packageName, version: context.version, dsh,
    provider: context.provider, runtime: context.runtime, adapter: context.adapter,
    catalog: sha256Hex(bytes), certification: sha256Hex(canonicalJson(context)) }
  const version = asU64('3')
  let confirmed = false
  const launch = {
    entry: fileURLToPath(new URL('./child.mjs', import.meta.url)),
    args: [base, variant, extra],
    execArgv: [...NODE_CHILD_WARNING_ARGS, '--import', 'tsx/esm', '--import', pathToFileURL(SOURCE_LOADER_PATH).href],
    confirm: async () => true,
    readVerifiedCatalog: () => bytes,
  }
  const program = sha256Hex(canonicalJson({ entry: launch.entry, args: launch.args, execArgv: launch.execArgv,
    content: createHash('sha256').update(readFileSync(launch.entry)).digest('hex'), executable: process.execPath }))
  const cold = {
    desiredEnhancedVersion: () => version,
    confirmRestart: async () => confirmed,
    ...installed.options, entry: launch.entry, args: launch.args, execArgv: launch.execArgv, confirm: launch.confirm,
    inspect: () => ({ ...installed.options.inspect(), evidencePin, program,
      enhancedEvidencePin: { ...evidencePin, provider: overlay.provider,
        certification: sha256Hex(canonicalJson(overlay)) } }),
    readVerifiedCatalog: launch.readVerifiedCatalog,
  }

  return { database: authorityStorePaths(installed.root, installed.plan.profile.store).database, supervisor: await openInstalledSupervisor(cold), version, dsh, confirm() { confirmed = true } }
}

const base = process.env.DSH_HOME
const variant = process.argv[2]
assert.equal(base, join(process.env.HOME, 'case'))
assert.equal(realpathSync.native(base), base)
assert.deepEqual(readdirSync(base), [])
assert.ok(['cancel', 'commit'].includes(variant))
const extra = join(base, 'candidate')
mkdirSync(extra, { mode: 0o700 })
let interrupts = 0
process.on('SIGINT', () => { interrupts++ })
const { supervisor, version, dsh, confirm, database } = await startFixture(base, variant, extra)
const runs = []
try {
  let intent
  for (const mode of variant === 'cancel' ? ['native', 'enhanced'] : ['native']) {
    const child = supervisor.start(intent)
    const ready = await child.ready
    assert.ok(ready, 'child not ready')
    const data = JSON.parse(readFileSync(join(base, mode + '.json'), 'utf8'))
    assert.equal(data.version, dsh)
    if (mode === 'native' && variant === 'cancel') {
      confirm()
      intent = await supervisor.request(child.run, version, Date.now() + 60_000)
    }
    const clean = await child.stop()
    assert.ok(clean)
    runs.push({ mode, run: child.run, ready, clean, ...data })
  }
} finally {
  await supervisor.close()
}
for (const row of runs) {
  if (variant === 'cancel') row.store = await inspectRetiredCliStore(database, row.run)
  else {
    const db = new DatabaseSync(database, { readOnly: true })
    try {
      const request = db.prepare('SELECT request FROM receipt').get()?.request
      assert.equal(createHash('sha256').update(request).digest('hex'), row.requestDigest)
      delete row.requestDigest
      row.store = db.prepare(`SELECT rev, (SELECT count(*) FROM receipt) AS receipts,
        (SELECT count(*) FROM commits) AS commits, (SELECT count(*) FROM consumption) AS consumed,
        (SELECT count(*) FROM commits JOIN receipt USING(request,rev) JOIN consumption USING(request)) AS matched
        FROM meta`).get()
    } finally { db.close() }
  }
  delete row.run
}
const markers = readdirSync(base, { recursive: true }).filter(file => ['marker', '.installation-v1'].includes(file.split('/').at(-1)))
console.log('H19 ' + JSON.stringify({ dsh, variant, interrupts, markers: markers.length, runs }))
