/**
 * `pnpm verify:all` — the unified local engineering entry.
 *
 * Every stage is a separate process, in the documented order. The run gets one
 * engineering id, so the ledger can prove:
 *
 * - the build happened once (later stages reuse the recorded `lib/` digest);
 * - the tarball was packed once (pack check, packed smoke, Auto Review packed
 *   lane and type verification share the artifact store);
 * - every test group ran, and coverage was merged before its single gate.
 *
 * `--fresh` performs the independent clean build (removes `lib/` and the
 * TypeScript cache) while still packing once for the flow.
 *
 * @module scripts/verify-all
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectArtifactSnapshot } from './lib/artifact-store.mjs'
import {
  ENGINEERING_ROOT, engineeringRunId, readEngineeringEvents, summarizeEngineeringEvents,
} from './lib/engineering-ledger.mjs'
import { policySummary, resolveResourcePolicy } from './lib/resource-policy.mjs'
import { runCommand } from './lib/spawn-child.mjs'
import { resolveTaskCommand } from './lib/engineering-tasks.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2).filter(arg => arg !== '--')
const fresh = args.includes('--fresh')
if (args.some(arg => arg !== '--fresh')) {
  console.error('[verify:all] usage: node scripts/verify-all.mjs [--fresh]')
  process.exit(2)
}

const policy = resolveResourcePolicy()
process.env.DSH_ENGINEERING_RUN = engineeringRunId()
console.log(`[verify:all] run=${process.env.DSH_ENGINEERING_RUN} policy ${policySummary(policy)}${fresh ? ' fresh' : ''}`)

const ALL_STAGES = [
  { name: 'docs', script: 'docs:check' },
  { name: 'acceptance', script: 'acceptance:check' },
  { name: 'acceptance-test', script: 'acceptance:test' },
  { name: 'acceptance-evidence', script: 'acceptance:evidence' },
  { name: 'acceptance-migration', script: 'acceptance:migration' },
  { name: 'acceptance-matrix', script: 'acceptance:matrix' },
  { name: 'coverage-map', script: 'coverage:check' },
  { name: 'lint', script: 'lint' },
  { name: 'imports', script: 'imports:check' },
  { name: 'workspace', script: 'workspace:check' },
  { name: 'workspace-build', script: 'workspace:build' },
  { name: 'typecheck', script: 'typecheck' },
  { name: 'build', script: 'build' },
  { name: 'licenses', script: 'licenses:check' },
  { name: 'kernel', script: 'kernel:probe' },
  { name: 'test', script: 'test' },
  { name: 'smoke', script: 'smoke' },
  { name: 'pack', script: 'pack:check' },
  { name: 'build-artifacts', script: 'build:artifacts' },
  { name: 'artifact-parity', script: 'check:artifact-parity' },
  { name: 'production-isolation', script: 'check:production-isolation' },
  { name: 'packed-dual', script: 'smoke:packed:dual' },
  { name: 'packed-dual-behavior', script: 'smoke:packed:dual:behavior' },
  { name: 'packed-lifecycle', script: 'verify:packed:lifecycle' },
  { name: 'packed', script: 'smoke:packed' },
  { name: 'auto-review-fork', script: 'auto-review:fork' },
  { name: 'auto-review-smoke', script: 'smoke:auto-review' },
]
const STAGES = ALL_STAGES

const registry = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts/engineering/task-registry.json'), 'utf8'))
const started = Date.now()
const results = []
try {
  for (const stage of STAGES) {
    const stageStarted = Date.now()
    console.log(`[verify:all] ${stage.name} (${stage.script})`)
    const extra = stage.script === 'build' && fresh ? ['--fresh'] : []
    const task = registry.tasks.find(item => item.command === stage.script)
    const resolved = resolveTaskCommand(task, REPO_ROOT)
    const result = await runCommand(resolved.command, [...resolved.args, ...extra], { cwd: REPO_ROOT })
    const seconds = Math.round((Date.now() - stageStarted) / 1000)
    results.push({ ...stage, status: result.code === 0 ? 'pass' : 'fail', seconds })
    if (result.code !== 0) throw new Error(`stage ${stage.name} exited ${result.code} after ${seconds}s`)
  }
} catch (error) {
  console.error(`[verify:all] ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}

const events = readEngineeringEvents()
const counts = summarizeEngineeringEvents(events)
const artifact = await inspectArtifactSnapshot({ policy })
const packFile = join(ENGINEERING_ROOT, 'artifacts', artifact.key.slice(0, 16), 'pack.json')
const pack = existsSync(packFile) ? JSON.parse(readFileSync(packFile, 'utf8')) : undefined

console.log('[verify:all] stage summary')
for (const result of results) console.log(`  ${result.status} ${result.name} ${result.seconds}s`)
console.log(`[verify:all] total ${Math.round((Date.now() - started) / 1000)}s; builds=${counts.builds}/${counts.buildChecks} packs=${counts.packs}/${counts.packChecks} testGroups=${counts.testGroups} coverageMerges=${counts.coverageMerges}`)
if (artifact.libDigest !== '') console.log(`[verify:all] build ${artifact.key.slice(0, 12)} lib=${artifact.libDigest.slice(0, 12)}`)
if (pack !== undefined) console.log(`[verify:all] tarball sha256=${pack.sha256.slice(0, 16)} size=${pack.bytes}`)
else console.error('[verify:all] no packed artifact was recorded')

// A clean flow must build exactly once and pack exactly once. This is not a
// substitute for the stage exit codes; it is the evidence that the reuse path
// actually worked instead of silently rebuilding.
if (counts.builds > 1) console.error(`[verify:all] duplicate builds detected: ${counts.builds}`)
if (counts.packs > 1) console.error(`[verify:all] duplicate packs detected: ${counts.packs}`)
if (counts.buildChecks < 1 || counts.packChecks < 1) console.error('[verify:all] build or pack was never consulted')
if (process.exitCode === 1) process.exit(1)
if (counts.builds > 1 || counts.packs > 1 || counts.buildChecks < 1 || counts.packChecks < 1) process.exit(1)
