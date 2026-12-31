// Isolated Worktree development fixture. All approvals and capability pins are synthetic.
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, existsSync, mkdtempSync, realpathSync } from 'node:fs'
import { type, release } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Hash, Id, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import { ensureWindowsUserOwner } from '../../support/windows.ts'
import { installProfile, openInstalledSupervisor } from '../../../src/production/launcher.ts'
import { readInstalledVersion } from '../../../src/compat/dsh-version.ts'
import { NODE_CHILD_WARNING_ARGS, SOURCE_LOADER_PATH } from '../../support/node-ts.ts'

const install = sha256Hex('fixture install')
const coreDigest = sha256Hex('fixture core')
const overlayDigest = sha256Hex('fixture overlay')
async function installWeb(base: string, artifact: Hash) {
  ensureWindowsUserOwner()
  const dir = join(base, 'primary')
  const endpointDirectory = join(base, 'ipc')
  const legacy = join(base, 'legacy')
  const root = join(base, 'store')
  for (const path of [dir, endpointDirectory, legacy]) mkdirSync(path, { mode: 0o700 })
  const ctx = new Context()
  ctx.provide('profileContext', { dir } as never)
  const options = {
    host: 'web' as const, dir, root, legacyRoot: legacy, endpointDirectory, maxAdditionalRoots: 2,
    config: sha256Hex('config'), health: sha256Hex('health'),
    budget: { signal: AbortSignal.timeout(60_000), deadlineMonoMs: performance.now() + 60_000 },
    inspect: () => ({ install, coreDigest, overlayDigest, artifact, exclusion: sha256Hex('controlled') }),
    authorize: ({ operation }: { operation: Id }) => ({
      kind: 'fresh' as const, operation, verifyNoLegacy: () => true,
    }),
  }
  await installProfile(ctx, options)
  return options
}

async function supervisedWeb(base: string) {
  const artifact = sha256Hex('web-fixture')
  const options = await installWeb(base, artifact)
  const dsh = readInstalledVersion('@deepseek-ai/dsh-fs-sandbox')!
  const context = {
    id: randomUUID(), dsh, hostVersion: dsh, mode: 'native', host: 'web', source: 'verified',
    packageName: '@dsh-electron/dsh-plugin-multi-root-workspace', version: 'fixture',
    os: process.platform, osBuild: type() + ' ' + release(), arch: process.arch,
    node: process.versions.node, abi: process.versions.modules, core: coreDigest, tarball: artifact,
    adapter: sha256Hex('adapter'), provider: sha256Hex('fixture'), runtime: sha256Hex('flags'),
  }
  const { stableJson, defaultDefinitions, defaultRequirements } =
    await import(new URL('../../../scripts/lib/capability-catalog.mjs', import.meta.url).href)
  // Test-only capability fixture, never a deployment receipt or acceptance source.
  const fileOperations = process.argv[3] === '--files' ? ['files', 'tree', 'search'] : []
  const requirements = defaultRequirements().filter((r: { operation: string }) =>
    ['write', 'edit', 'apply_patch', 'delete', 'write.staging', 'write.residue', 'write.exclusive', 'worktree', ...fileOperations].includes(r.operation))
  const definitions = defaultDefinitions().filter((def: { id: string; kind: string }) => def.kind === 'mandatory' ||
    requirements.some((row: { all: string[] }) => row.all.includes(def.id)) ||
    requirements.some((row: { extra: { require: string[] }[] }) => row.extra.some(item => item.require.includes(def.id))))
  const caps = definitions.map((def: { id: string }) => def.id) as string[]
  const proof = { id: randomUUID(), report: sha256Hex('fixture'), revision: 'fixture', contexts: [context.id],
    caps, scope: 'native', cases: [randomUUID()], negative: [randomUUID()], result: 'pass' }
  const catalog = { schema: 1, contexts: [context], evidence: [proof], requirements, definitions,
    rules: caps.map(cap => ({ id: randomUUID(), cap, contexts: [context.id], verdict: { status: 'SUPPORTED', evidence: [proof.id] } })) }
  const overlay = { ...context, id: randomUUID(), mode: 'enhanced', provider: sha256Hex('overlay') }
  catalog.contexts.push(overlay)
  proof.contexts.push(overlay.id)
  for (const rule of catalog.rules) rule.contexts.push(overlay.id)
  const bytes: string = stableJson(catalog)
  const evidencePin = { packageName: context.packageName, version: context.version, dsh,
    provider: context.provider, runtime: context.runtime, adapter: context.adapter,
    catalog: sha256Hex(bytes), certification: sha256Hex(canonicalJson(context)) }
  const version = '3' as U64
  let confirmed = false
  const launch = {
    entry: fileURLToPath(new URL('./browser-child.mjs', import.meta.url)),
    args: [base, ...process.argv.slice(2)],
    execArgv: [...NODE_CHILD_WARNING_ARGS, '--import', 'tsx/esm', '--import', pathToFileURL(SOURCE_LOADER_PATH).href],
    confirm: async () => true,
    readVerifiedCatalog: () => bytes,
  }
  const program = sha256Hex(canonicalJson({ entry: launch.entry, args: launch.args, execArgv: launch.execArgv,
    content: createHash('sha256').update(readFileSync(launch.entry)).digest('hex'), executable: process.execPath }))
  const cold = {
    desiredEnhancedVersion: () => version,
    confirmRestart: async () => confirmed,
    ...options, entry: launch.entry, args: launch.args, execArgv: launch.execArgv, confirm: launch.confirm,
    inspect: () => ({ ...options.inspect(), evidencePin, program,
      enhancedEvidencePin: { ...evidencePin, provider: overlay.provider,
        certification: sha256Hex(canonicalJson(overlay)) } }),
    readVerifiedCatalog: launch.readVerifiedCatalog,
  }

  if (dsh !== '0.2.2-rc.5') throw new Error('requires isolated rc.5 workspace')
  const supervisor = await openInstalledSupervisor(cold)
  return { supervisor, dsh, version, confirm() { confirmed = true } }
}

if (!process.env.HOME || process.env.HOME !== process.env.DSH_HOME || process.env.TMPDIR !== process.env.HOME ||
  !process.env.HOME.includes('h001-')) throw new Error('use the isolated browser.mjs entry')
const base = realpathSync.native(mkdtempSync(join(process.env.HOME, 'owner-')))
try {
  const { supervisor, dsh, version, confirm } = await supervisedWeb(base)
  let intent
  try {
    const withdrawal = process.argv[4] === '--native-withdraw'
    for (const mode of withdrawal ? ['native'] : ['native', 'enhanced']) {
      const child = supervisor.start(intent)
      const ready = await child.ready
      const file = join(base, mode + '.json')
      const report = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
      if (ready && mode === 'native' && !withdrawal) {
        confirm()
        intent = await supervisor.request(child.run, version, Date.now() + 60_000)
      }
      const clean = await child.stop()
      if (report && process.argv[3] === '--files') {
        const released = join(base, mode + '.released')
        report.released = existsSync(released) && readFileSync(released, 'utf8') === 'true'
        report.passed &&= report.released
      }
      console.log(JSON.stringify({ dsh, mode, withdrawal, approval: 'fixture', filesRequested: process.argv[3] === '--files', ready, clean, report }))
      if (!ready || !clean || !report?.passed) process.exitCode = 1
      if (!ready || !clean) break
    }
  } finally { await supervisor.close() }
} finally { rmSync(base, { recursive: true, force: true }) }
