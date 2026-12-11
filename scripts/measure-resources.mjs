/**
 * Repeatable resource measurement.
 *
 * Records the numbers a governance report needs:
 *
 * - peak process-tree RSS (sum of the root and all descendants per sample);
 * - peak individual process RSS (never presented as the pipeline's memory);
 * - wall-clock time;
 * - build / pack invocation counts from the run ledger;
 * - test execution count;
 * - coverage gate result (for the coverage scenario);
 * - `lib/` and tarball sizes.
 *
 * Sampling limits are documented in `scripts/lib/process-metrics.mjs`: POSIX
 * samples every 250 ms, Windows every 500 ms, so a peak can be missed by up to
 * one interval. Reports must carry that limitation.
 *
 * Usage:
 * `node scripts/measure-resources.mjs --scenario build-cold|build-incremental|pack|test|coverage|verify [--out file]`
 *
 * @module scripts/measure-resources
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { cpus, totalmem } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanEngineeringState, inspectArtifact } from './lib/artifact-store.mjs'
import {
  ENGINEERING_ROOT, engineeringRunId, readEngineeringEvents, summarizeEngineeringEvents,
} from './lib/engineering-ledger.mjs'
import { formatMiB, runMeasured } from './lib/process-metrics.mjs'
import { policySummary, resolveResourcePolicy } from './lib/resource-policy.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SCENARIOS = new Set(['build-cold', 'build-incremental', 'pack', 'test', 'coverage', 'verify'])

function parse(argv) {
  let scenario
  let out
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--scenario') scenario = argv[++index]
    else if (argv[index] === '--out') out = argv[++index]
    else throw new Error(`[measure] unknown argument ${JSON.stringify(argv[index])}`)
  }
  if (scenario === undefined || !SCENARIOS.has(scenario)) {
    throw new Error(`[measure] --scenario must be one of ${[...SCENARIOS].join(', ')}`)
  }
  return { scenario, out }
}

function directoryBytes(directory) {
  if (!existsSync(directory)) return 0
  let total = 0
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    total += entry.isDirectory() ? directoryBytes(path) : statSync(path).size
  }
  return total
}

const { scenario, out } = parse(process.argv.slice(2).filter(arg => arg !== '--'))
const policy = resolveResourcePolicy()
process.env.DSH_ENGINEERING_RUN = engineeringRunId()
console.log(`[measure] scenario=${scenario} run=${process.env.DSH_ENGINEERING_RUN} policy ${policySummary(policy)}`)

const started = Date.now()
let measurement
if (scenario === 'build-cold') {
  cleanEngineeringState()
  measurement = await runMeasured('node', [join(REPO_ROOT, 'scripts', 'build.mjs')], {
    cwd: REPO_ROOT,
    cleanup: policy.processCleanup,
  })
} else {
  const script = {
    'build-incremental': 'build',
    pack: 'pack:check',
    test: 'test',
    coverage: 'test:coverage',
    verify: 'verify:all',
  }[scenario]
  const execPath = process.env.npm_execpath ?? ''
  const viaNode = /\.c?js$/u.test(execPath)
  measurement = await runMeasured(viaNode ? process.execPath : execPath === '' ? 'pnpm' : execPath,
    viaNode ? [execPath, 'run', script] : ['run', script], {
      cwd: REPO_ROOT,
      cleanup: policy.processCleanup,
      shell: process.platform === 'win32' && !viaNode,
    })
}

const events = readEngineeringEvents()
const counts = summarizeEngineeringEvents(events)
const artifact = inspectArtifact(policy)
const packManifest = artifact.manifest?.key === undefined
  ? undefined
  : (() => {
      const file = join(ENGINEERING_ROOT, 'artifacts', artifact.key, 'pack.json')
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
    })()

const report = {
  scenario,
  run: process.env.DSH_ENGINEERING_RUN,
  at: new Date().toISOString(),
  host: {
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    cpus: cpus().length,
    totalMemoryBytes: totalmem(),
  },
  policy,
  seconds: Math.round((Date.now() - started) / 1000),
  measurement: {
    wallMs: measurement.wallMs,
    exitCode: measurement.exitCode,
    peakTreeRssBytes: measurement.peakTreeRssBytes,
    peakProcessRssBytes: measurement.peakProcessRssBytes,
    samples: measurement.samples,
    cleanedProcesses: measurement.cleanedProcesses,
  },
  invocations: counts,
  artifacts: {
    buildKey: artifact.key,
    libDigest: artifact.libDigest,
    libBytes: directoryBytes(join(REPO_ROOT, 'lib')),
    tarballBytes: packManifest?.bytes,
    tarballSha256: packManifest?.sha256,
  },
  coverage: scenario === 'coverage'
    ? (existsSync(join(REPO_ROOT, 'coverage', 'coverage-summary.json'))
        ? JSON.parse(readFileSync(join(REPO_ROOT, 'coverage', 'coverage-summary.json'), 'utf8')).total
        : undefined)
    : undefined,
}

const destination = out ?? join(ENGINEERING_ROOT, 'measurements', `${new Date().toISOString().replace(/[:.]/gu, '-')}-${scenario}.json`)
mkdirSync(dirname(destination), { recursive: true })
writeFileSync(destination, `${JSON.stringify(report, null, 2)}\n`)

console.log(`[measure] exit=${measurement.exitCode} wall=${(measurement.wallMs / 1000).toFixed(1)}s`)
console.log(`[measure] peak tree RSS ${formatMiB(measurement.peakTreeRssBytes)}; peak process RSS ${formatMiB(measurement.peakProcessRssBytes)} (${measurement.samples} samples)`)
console.log(`[measure] builds=${counts.builds} packs=${counts.packs} testGroups=${counts.testGroups} testExecutions=${counts.testExecutions}`)
console.log(`[measure] artifact lib=${formatMiB(report.artifacts.libBytes)} tarball=${report.artifacts.tarballBytes === undefined ? 'n/a' : formatMiB(report.artifacts.tarballBytes)}`)
if (report.coverage !== undefined) {
  console.log(`[measure] coverage lines=${report.coverage.lines.pct}% statements=${report.coverage.statements.pct}% functions=${report.coverage.functions.pct}% branches=${report.coverage.branches.pct}%`)
}
console.log(`[measure] report ${destination}`)
process.exit(measurement.exitCode)
