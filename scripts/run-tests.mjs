/**
 * Resource-controlled test entry.
 *
 * `pnpm test`, `pnpm test:coverage` and the browser scripts use this runner:
 *
 * - Node suites are split into `unit`, `integration`, `e2e`, `runtime`; browser
 *   suites keep their own configs (`panel-browser`, `remote-tree-browser`).
 * - Each group is one Vitest process with its own worker cap. Heavy groups run
 *   one at a time (`DSH_HEAVY_CONCURRENCY`), and every process group is reaped
 *   after it exits.
 * - `--coverage` lets each Node group write raw V8 JSON into
 *   `coverage/.raw/<group>/`, then merges once and applies the global gate.
 *   No group threshold is evaluated against a partial suite.
 * - Positional arguments are forwarded to a single Vitest run (single file,
 *   module or `-t` filter), which stays the fast local path.
 *
 * Exit status is the first non-zero group's, or the merge's, so a missing group
 * can never be reported as success.
 *
 * @module scripts/run-tests
 */

import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { recordEngineeringEvent } from './lib/engineering-ledger.mjs'
import { runCommand, terminateGroup } from './lib/spawn-child.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'
import { selectGroups } from './lib/test-groups.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const VITEST = join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs')
const MERGE = join(REPO_ROOT, 'scripts', 'merge-coverage.mjs')

function usage() {
  console.error('usage: node scripts/run-tests.mjs [--coverage] [--groups unit,integration,e2e,runtime] [-- <vitest args>]')
}

function parse(argv) {
  let coverage = false
  let groups
  const passthrough = []
  const forwarded = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--coverage') coverage = true
    else if (arg === '--groups') {
      groups = argv[++index]
      if (groups === undefined) throw new Error('--groups needs a value')
    } else if (arg === '--reporter') {
      forwarded.push('--reporter', argv[++index] ?? 'default')
    } else if (arg.startsWith('--reporter=')) {
      forwarded.push(arg)
    } else if (arg === '--') {
      passthrough.push(...argv.slice(index + 1))
      break
    } else {
      passthrough.push(arg)
    }
  }
  return { coverage, groups, passthrough, forwarded }
}

const options = parse(process.argv.slice(2).filter((arg, index) => !(arg === '--' && index === 0)))
if (options.passthrough.some(arg => arg === '--help' || arg === '-h')) {
  usage()
  process.exit(0)
}

const policy = resolveResourcePolicy()

async function runVitest(args, env) {
  let active
  const forward = async signal => {
    if (active?.pid !== undefined) await terminateGroup(active.pid)
    process.exit(128 + signal)
  }
  const onInterrupt = () => { void forward(2) }
  const onTerminate = () => { void forward(15) }
  process.once('SIGINT', onInterrupt)
  process.once('SIGTERM', onTerminate)
  try {
    return await runCommand(process.execPath, [VITEST, 'run', ...args], {
      cwd: REPO_ROOT,
      env,
      onSpawn: child => { active = child },
    })
  } finally {
    process.removeListener('SIGINT', onInterrupt)
    process.removeListener('SIGTERM', onTerminate)
  }
}

async function singleRun() {
  const env = { ...process.env }
  delete env.DSH_TEST_GROUP
  delete env.DSH_COVERAGE_RAW
  if (options.coverage) env.DSH_COVERAGE_DIR = process.env.DSH_COVERAGE_DIR ?? join(REPO_ROOT, 'coverage')
  console.log(`[test] single Vitest process; args: ${options.passthrough.join(' ') || '(all)'}`)
  const result = await runVitest([...(options.coverage ? ['--coverage'] : []), ...options.forwarded, ...options.passthrough], env)
  process.exit(result.code)
}

async function mergeCoverage(nodeGroups, allPassed) {
  const directory = process.env.DSH_COVERAGE_DIR ?? join(REPO_ROOT, 'coverage')
  const names = nodeGroups.map(group => group.name)
  const args = ['--expect-groups', names.join(','), '--dir', directory]
  if (!allPassed) args.push('--no-gate')
  const result = await runCommand(process.execPath, [MERGE, ...args], { cwd: REPO_ROOT })
  if (!allPassed && result.code === 0) {
    console.error('[test] a required group failed; coverage is reported but the gate is not a pass')
    process.exit(1)
  }
  process.exit(result.code)
}

async function main() {
  console.log(`[test] policy workspace=${policy.workspaceConcurrency} testWorkers=${policy.testMaxWorkers} heavy=${policy.heavyConcurrency} browser=${policy.browserConcurrency} coverageMerge=${policy.coverageMerge ? 'on' : 'off'}`)

  if (options.passthrough.length > 0) {
    await singleRun()
    return
  }

  const groups = selectGroups(options.groups)
  if (options.coverage) {
    const browser = groups.filter(group => group.kind !== 'node')
    if (browser.length > 0) {
      console.error(`[test] browser groups do not produce Node coverage: ${browser.map(group => group.name).join(', ')}`)
      process.exit(2)
    }
    if (!policy.coverageMerge) {
      console.log('[test] DSH_COVERAGE_MERGE=0: single-process coverage (debug mode)')
      await singleRun()
      return
    }
  }

  const coverageRoot = process.env.DSH_COVERAGE_DIR ?? join(REPO_ROOT, 'coverage')
  if (options.coverage) {
    rmSync(join(coverageRoot, '.raw'), { recursive: true, force: true })
    mkdirSync(join(coverageRoot, '.raw'), { recursive: true })
  }

  const light = groups.filter(group => !group.heavy)
  const heavy = groups.filter(group => group.heavy)
  const results = []

  const runGroup = async group => {
    const started = Date.now()
    const env = {
      ...process.env,
      ...(group.kind === 'node' ? { DSH_TEST_GROUP: group.name } : {}),
      ...(options.coverage
        ? { DSH_COVERAGE_RAW: '1', DSH_COVERAGE_DIR: join(coverageRoot, '.raw', group.name) }
        : { DSH_COVERAGE_RAW: '0' }),
    }
    if (group.kind !== 'node') {
      delete env.DSH_TEST_GROUP
      env.DSH_TEST_MAX_WORKERS = String(policy.browserConcurrency)
    }
    const args = [
      ...(group.kind === 'browser' ? ['--config', group.config] : []),
      ...(options.coverage ? ['--coverage'] : []),
      ...options.forwarded,
    ]
    console.log(`[test] group ${group.name}${options.coverage ? ' (raw coverage)' : ''}`)
    const result = await runVitest(args, env)
    const seconds = Math.round((Date.now() - started) / 1000)
    results.push({ group: group.name, code: result.code, seconds })
    recordEngineeringEvent('test-group', {
      group: group.name,
      status: result.code === 0 ? 'pass' : 'fail',
      seconds,
      workers: group.kind === 'browser' ? policy.browserConcurrency : group.heavy ? 1 : policy.testMaxWorkers,
      executions: 1,
      coverage: Boolean(options.coverage),
    })
    if (result.code !== 0) console.error(`[test] group ${group.name} failed (exit ${result.code}) after ${seconds}s`)
  }

  // Light groups can share the workspace lane; the default is one at a time.
  for (let start = 0; start < light.length; start += policy.workspaceConcurrency) {
    await Promise.all(light.slice(start, start + policy.workspaceConcurrency).map(runGroup))
  }
  // Heavy groups: chunks of DSH_HEAVY_CONCURRENCY (default 1 = serial).
  for (let start = 0; start < heavy.length; start += policy.heavyConcurrency) {
    await Promise.all(heavy.slice(start, start + policy.heavyConcurrency).map(runGroup))
  }

  const failed = results.filter(result => result.code !== 0)
  console.log(`[test] ${groups.length} group(s): ${groups.length - failed.length} passed, ${failed.length} failed`)
  if (options.coverage) {
    await mergeCoverage(groups, failed.length === 0)
    return
  }
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch(error => {
  console.error(`[test] ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
