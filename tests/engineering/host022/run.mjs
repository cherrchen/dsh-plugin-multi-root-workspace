// Dedicated test-only supervised installation, using the existing CLI fixture pins.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { authorityStorePaths } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { extractTestPair } from './media.mjs'
import { installCli } from '../../support/managed-boot-fixture.ts'
import { createHash, randomUUID } from 'node:crypto'
import { type, release } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createDualArtifacts } from '../../../scripts/lib/artifact-parity.mjs'
import { readInstalledVersion } from '../../../src/compat/dsh-version.ts'
import { asHash, asU64 } from '../../support/application-memory.ts'
import { NODE_CHILD_WARNING_ARGS, SOURCE_LOADER_PATH } from '../../support/node-ts.ts'

async function startFixture(base, variant, extra, media) {
  const artifact = asHash(media.sha256)
  const installed = await installCli(base, artifact)
  const { coreDigest } = installed.options.inspect()
  const dsh = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox')
  const context = {
    id: randomUUID(), dsh, hostVersion: dsh, mode: 'native', host: 'cli', source: 'verified',
    packageName: media.name, version: media.version,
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
  const launch = {
    entry: fileURLToPath(new URL('./child.mjs', import.meta.url)),
    args: [base, variant, extra, media.url, media.expected, process.argv[2]],
    execArgv: [...NODE_CHILD_WARNING_ARGS, '--import', 'tsx/esm', '--import', pathToFileURL(SOURCE_LOADER_PATH).href],
    confirm: async () => true,
    readVerifiedCatalog: () => bytes,
  }
  const program = sha256Hex(canonicalJson({ entry: launch.entry, args: launch.args, execArgv: launch.execArgv,
    content: createHash('sha256').update(readFileSync(launch.entry)).digest('hex'), executable: process.execPath }))
  const cold = {
    desiredEnhancedVersion: () => version,
    confirmRestart: async () => false,
    ...installed.options, entry: launch.entry, args: launch.args, execArgv: launch.execArgv, confirm: launch.confirm,
    inspect: () => ({ ...installed.options.inspect(), evidencePin, program,
      enhancedEvidencePin: { ...evidencePin, provider: overlay.provider,
        certification: sha256Hex(canonicalJson(overlay)) } }),
    readVerifiedCatalog: launch.readVerifiedCatalog,
  }

  const database = authorityStorePaths(installed.root, installed.plan.profile.store).database
  return { database, open: () => media.open(cold, installed.plan), dsh }

}

const scratch = realpathSync.native(process.env.TMPDIR)
assert.equal(process.env.HOME, join(scratch, 'home'))
assert.equal(process.env.DSH_HOME, join(scratch, 'home', 'dsh'))
assert.equal(process.env.npm_config_offline, 'true')
const [, , driver] = process.argv
assert.ok(driver.startsWith('file:'))
const pair = await createDualArtifacts({ fresh: true })
for (const label of ['scoped', 'alias']) {
  for (const variant of process.argv[3] === 'blocked' ? ['blocked'] : ['normal', 'legacy-file', 'withdraw']) {
    await runCase(label, variant)
  }
}

async function runCase(label, variant) {
  const base = join(scratch, label + '-' + variant)
  process.env.HOME = join(base, 'home')
  process.env.DSH_HOME = join(process.env.HOME, 'dsh')
  process.env.TMPDIR = base
  mkdirSync(process.env.DSH_HOME, { mode: 0o700, recursive: true })
  const extra = join(base, 'candidate')
  mkdirSync(extra, { mode: 0o700 })
  if (variant === 'legacy-file') writeFileSync(join(process.env.DSH_HOME, 'storages'), 'not a directory', { flag: 'wx' })
  const cleanups = []
  try {
    const media = await extractTestPair(pair, label, cleanups)
    const { open, dsh, database } = await startFixture(base, variant, extra, media)
    if (variant === 'blocked') {
      const stat = lstatSync(database)
      assert.ok(stat.isFile() && stat.nlink === 1 && stat.size > 0)
      const before = readFileSync(database)
      let supervisor, ready = false, stage = 'open'
      chmodSync(database, 0)
      try {
        assert.throws(() => readFileSync(database), { code: 'EACCES' })
        try {
          supervisor = await open()
          stage = 'start'
          const child = supervisor.start()
          ready = !!await child.ready
          if (ready) await child.stop()
        } catch {
          stage += '-rejected'
        } finally {
          await supervisor?.close()
        }
      } finally {
        chmodSync(database, stat.mode & 0o777)
      }
      const unchanged = before.equals(readFileSync(database))
      const started = existsSync(join(base, 'started'))
      assert.ok(!ready && !started && unchanged && media.current())
      console.log('H22 ' + JSON.stringify({ label, variant, version: dsh, artifact: media.sha256,
        stage, deniedRead: true, ready, started, unchanged }))
      return
    }
    const supervisor = await open()
    let ready, clean, run
    try {
      assert.equal(dsh, '0.2.2-rc.5')
      const child = supervisor.start()
      run = child.run
      ready = !!await child.ready
      if (ready) clean = await child.stop()
    } finally {
      await supervisor.close()
    }
    assert.ok(media.current())
    const data = JSON.parse(readFileSync(join(base, 'observation.json'), 'utf8'))
    assert.equal(data.version, dsh)
    const db = new DatabaseSync(database, { readOnly: true })
    try {
      const phase = db.prepare('SELECT phase FROM host_run WHERE run=?').get(run)?.phase
      const store = db.prepare(`SELECT rev, (SELECT count(*) FROM receipt) AS receipts,
        (SELECT count(*) FROM commits) AS commits, (SELECT count(*) FROM consumption) AS consumed,
        (SELECT count(*) FROM member) AS members FROM meta`).get()
      console.log('H22 ' + JSON.stringify({ label, name: media.name, artifact: media.sha256,
        launcher: media.expected, ready, clean, phase, store, ...data }))
    } finally { db.close() }
  } finally {
    for (const cleanup of cleanups.reverse()) cleanup()
  }
}
