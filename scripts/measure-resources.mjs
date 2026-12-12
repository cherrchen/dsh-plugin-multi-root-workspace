/** Registry-driven repeatable engineering resource measurements. */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { cpus, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { cleanEngineeringState, inspectArtifactSnapshot } from './lib/artifact-store.mjs'
import { ENGINEERING_ROOT, engineeringRunId, readEngineeringEvents, summarizeEngineeringEvents } from './lib/engineering-ledger.mjs'
import { formatMiB, runMeasured } from './lib/process-metrics.mjs'
import { policySummary, resolveResourcePolicy } from './lib/resource-policy.mjs'
import { resolveTaskCommand } from './lib/engineering-tasks.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const registry = JSON.parse(readFileSync(join(ROOT, 'scripts/engineering/task-registry.json'), 'utf8'))
const aliases = new Map([
  ['verify', 'verify:all'], ['docs', 'docs:check'], ['docs-agents', 'docs:agents'], ['docs-structural', 'docs:structural'], ['docs-format', 'docs:format'], ['imports', 'imports:check'], ['licenses', 'licenses:check'], ['compat', 'compat:check'], ['pack', 'pack:check'], ['build-types', 'build:types'], ['packed-types', 'packed:types'], ['coverage-merge', 'coverage:merge'], ['coverage-report', 'coverage:report'], ['smoke-packed', 'smoke:packed'], ['smoke-compose', 'smoke:compose'], ['smoke-behavior', 'smoke:behavior'], ['smoke-journey', 'smoke:journey'], ['smoke-auto-review', 'smoke:auto-review'], ['kernel-probe', 'kernel:probe'], ['registry-probe', 'registry:probe'], ['package-manager-startup', 'package-manager-startup'], ['ci-version-lane', 'ci:version-lane'],
  ['test-agent', 'test:agent'], ['test-group', 'test-group'], ['test-browser', 'test:browser'], ['build-incremental', 'build'],
])

function parse(argv) {
  let scenario
  let out
  let repeat = 1
  const forwarded = []
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--scenario') scenario = argv[++index]
    else if (argv[index] === '--out') out = argv[++index]
    else if (argv[index] === '--repeat') repeat = Number(argv[++index])
    else if (argv[index] === '--') { forwarded.push(...argv.slice(index + 1)); break }
    else forwarded.push(argv[index])
  }
  scenario = aliases.get(scenario) ?? scenario
  const task = registry.tasks.find(item => item.id === scenario)
  if (!task) throw new Error(`[measure] unregistered scenario ${scenario}`)
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error('[measure] --repeat must be a positive integer')
  return { scenario, task, out, repeat, forwarded }
}

function directoryBytes(directory) {
  if (!existsSync(directory)) return 0
  let total = 0
  for (const entry of readdirSync(directory, { withFileTypes: true })) total += entry.isDirectory() ? directoryBytes(join(directory, entry.name)) : statSync(join(directory, entry.name)).size
  return total
}

function identity() {
  let commit = ''
  try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim() } catch { /* source archive */ }
  const lock = existsSync(join(ROOT, 'pnpm-lock.yaml')) ? createHash('sha256').update(readFileSync(join(ROOT, 'pnpm-lock.yaml'))).digest('hex') : null
  return { commit, lockfileSha256: lock, node: process.versions.node, pnpm: process.env.npm_config_user_agent ?? null, compiler: JSON.parse(readFileSync(join(ROOT, 'node_modules/typescript/package.json'), 'utf8')).version }
}

const { scenario, task, out, repeat, forwarded } = parse(process.argv.slice(2))
const policy = resolveResourcePolicy()
process.env.DSH_ENGINEERING_RUN = engineeringRunId()
const reports = []
for (let iteration = 0; iteration < repeat; iteration += 1) {
  if (iteration > 0) process.env.DSH_ENGINEERING_RUN = engineeringRunId()
  if (scenario === 'build-cold') cleanEngineeringState()
  const resolved = resolveTaskCommand(task, ROOT, forwarded)
  const started = Date.now()
  console.log(`[measure] scenario=${scenario} run=${process.env.DSH_ENGINEERING_RUN} policy ${policySummary(policy)}`)
  const measurement = await runMeasured(resolved.command, resolved.args, { cwd: ROOT, cleanup: policy.processCleanup, timeoutMs: policy.timeoutMs })
  const events = readEngineeringEvents()
  const counts = summarizeEngineeringEvents(events)
  const artifact = await inspectArtifactSnapshot({ policy })
  const packManifest = existsSync(join(ENGINEERING_ROOT, 'artifacts', artifact.key.slice(0, 16), 'pack.json')) ? JSON.parse(readFileSync(join(ENGINEERING_ROOT, 'artifacts', artifact.key.slice(0, 16), 'pack.json'), 'utf8')) : undefined
  reports.push({
    scenario, taskId: task.id, iteration, run: process.env.DSH_ENGINEERING_RUN, at: new Date().toISOString(),
    host: { platform: process.platform, arch: process.arch, node: process.versions.node, cpus: cpus().length, totalMemoryBytes: totalmem() },
    identity: identity(), policy, state: scenario.includes('cold') ? 'cold' : scenario.includes('incremental') ? 'warm' : 'current',
    measurementMethod: { treeRss: 'sampled', intervalMs: measurement.sampleIntervalMs, posixDefaultIntervalMs: 250, windowsDefaultIntervalMs: 500, internalMetrics: 'node-exit-hook-when-available', sharedPagesMayBeDoubleCounted: true },
    measurement: {
      wallMs: measurement.wallMs, exitCode: measurement.exitCode,
      peakTreeRssBytes: measurement.peakTreeRssBytes, peakProcessRssBytes: measurement.peakProcessRssBytes, peakAtMs: measurement.peakAtMs ?? null,
      samples: measurement.samples, cleanedProcesses: measurement.cleanedProcesses,
      residualProcesses: measurement.residualProcesses ?? null,
      childProcessCount: measurement.observedProcesses ?? null,
      cpuMs: measurement.internalMetrics?.cpuMs ?? null,
      internal: measurement.internalMetrics ?? { available: false, reason: 'task did not export metrics' },
    },
    invocations: counts,
    artifacts: { buildKey: artifact.key, libDigest: artifact.libDigest, libBytes: directoryBytes(join(ROOT, 'lib')), tarballBytes: packManifest?.bytes, tarballSha256: packManifest?.sha256, temporaryBytes: directoryBytes(join(ENGINEERING_ROOT, 'tmp')) },
    coverage: scenario === 'coverage' && existsSync(join(ROOT, 'coverage/coverage-summary.json')) ? JSON.parse(readFileSync(join(ROOT, 'coverage/coverage-summary.json'), 'utf8')).total : undefined,
    seconds: Math.round((Date.now() - started) / 1000),
  })
}
const report = repeat === 1 ? reports[0] : { scenario, taskId: task.id, samples: reports, statistics: { peakTreeRssBytes: { min: Math.min(...reports.map(item => item.measurement.peakTreeRssBytes)), max: Math.max(...reports.map(item => item.measurement.peakTreeRssBytes)) } } }
const destination = out ?? join(ENGINEERING_ROOT, 'measurements', `${new Date().toISOString().replace(/[:.]/gu, '-')}-${scenario}.json`)
mkdirSync(dirname(destination), { recursive: true })
writeFileSync(destination, `${JSON.stringify(report, null, 2)}\n`)
for (const item of reports) console.log(`[measure] ${scenario} exit=${item.measurement.exitCode} wall=${(item.measurement.wallMs / 1000).toFixed(1)}s peak tree RSS ${formatMiB(item.measurement.peakTreeRssBytes)} builds=${item.invocations.builds} packs=${item.invocations.packs} testGroups=${item.invocations.testGroups}`)
console.log(`[measure] report ${destination}`)
process.exit(reports.some(item => item.measurement.exitCode !== 0) ? 1 : 0)
