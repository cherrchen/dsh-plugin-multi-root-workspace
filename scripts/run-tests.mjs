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
 * Structured case reports are identity-bound to the run, group, platform and
 * version. Group reports are validated before an atomic aggregate is written;
 * missing, incomplete or mismatched evidence always fails the run.
 *
 * Exit status is the first non-zero group's, or the merge's, so a missing group
 * can never be reported as success.
 *
 * @module scripts/run-tests
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureBuild } from './lib/artifact-store.mjs'
import { recordEngineeringEvent } from './lib/engineering-ledger.mjs'
import { runCommand, terminateGroup } from './lib/spawn-child.mjs'
import { policyEnvironment, resolveResourcePolicy } from './lib/resource-policy.mjs'
import { checkProcessCases, combineActivationReports, groupProcesses, selectGroups } from './lib/test-groups.mjs'
import {
  aggregateTestReports, atomicWriteJson, readTestReport, reporterIdentity, testEvidence,
} from './lib/test-evidence.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const VITEST = join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs')
const MERGE = join(REPO_ROOT, 'scripts', 'merge-coverage.mjs')
const REPORTER = './scripts/ci/vitest-reporter.mjs'

function usage() {
  console.error('usage: node scripts/run-tests.mjs [--coverage] [--report-only|--no-report] [--groups unit,integration,e2e,runtime] [-- <vitest args>]')
}

function parse(argv) {
  let coverage = false
  let groups
  let report
  const passthrough = []
  const forwarded = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--coverage') coverage = true
    else if (arg === '--report-only' || arg === '--no-report') report = arg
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
  return { coverage, groups, report, passthrough, forwarded }
}

const options = parse(process.argv.slice(2).filter((arg, index) => !(arg === '--' && index === 0)))
if (options.passthrough.some(arg => arg === '--help' || arg === '-h')) {
  usage()
  process.exit(0)
}

const policy = resolveResourcePolicy()
const RUN_ID = `${new Date().toISOString().replace(/[:.]/gu, '-')}-${process.pid}`
const owner = process.env.DSH_TEST_EVIDENCE_ID === undefined ? undefined : reporterIdentity()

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
      timeoutMs: policy.timeoutMs,
      cleanup: policy.processCleanup,
      onSpawn: child => { active = child },
    })
  } finally {
    process.removeListener('SIGINT', onInterrupt)
    process.removeListener('SIGTERM', onTerminate)
  }
}

function saveOwnerReport(report, reportPath) {
  const destination = process.env.DSH_CI_VITEST_REPORT ?? reportPath
  atomicWriteJson(destination, owner === undefined ? report : { ...report, identity: owner })
}

function validateOwnerReport(report) {
  if (owner !== undefined && JSON.stringify(report.identity) !== JSON.stringify(owner)) {
    throw new Error('evidence identity mismatch')
  }
}

function removeReport(path) {
  if (path !== undefined) rmSync(path, { force: true })
}

function evidenceRunId() {
  return owner?.runId ?? process.env.DSH_TEST_RUN_ID ?? RUN_ID
}

function currentGroupReports(groups) {
  const runId = evidenceRunId()
  const reports = groups.map(group => readTestReport(testEvidence({
    group: group.name, scope: 'group', runId,
  }).reportPath, policy))
  const aggregate = aggregateTestReports(reports, groups.map(group => group.name))
  if (aggregate.cases.length === 0) throw new Error('empty current-run group evidence')
  if (owner !== undefined && aggregate.identities.some(identity => JSON.stringify({
    ...identity, group: owner.group,
  }) !== JSON.stringify(owner))) throw new Error('evidence identity mismatch')
  return aggregate
}

function validateCurrentCoverage(groups) {
  const coverageRoot = process.env.DSH_COVERAGE_DIR ?? join(REPO_ROOT, 'coverage')
  const path = join(coverageRoot, '.raw', 'evidence.json')
  if (!existsSync(path)) throw new Error('missing raw coverage identity')
  const evidence = JSON.parse(readFileSync(path, 'utf8'))
  if (evidence.runId !== evidenceRunId() || evidence.complete !== true
    || JSON.stringify(evidence.groups) !== JSON.stringify(groups.map(group => group.name))) {
    throw new Error('raw coverage identity mismatch')
  }
}

function saveCurrentCoverage(groups) {
  const coverageRoot = process.env.DSH_COVERAGE_DIR ?? join(REPO_ROOT, 'coverage')
  atomicWriteJson(join(coverageRoot, '.raw', 'evidence.json'), {
    runId: evidenceRunId(), groups: groups.map(group => group.name), complete: true,
  })
}

async function singleRun() {
  const evidence = owner === undefined
    ? testEvidence({ group: 'single', scope: 'single', runId: RUN_ID })
    : { ...owner, reportPath: process.env.DSH_CI_VITEST_REPORT }
  if (evidence.reportPath === undefined) throw new Error('DSH_TEST_EVIDENCE_ID requires DSH_CI_VITEST_REPORT')
  const env = {
    ...process.env, ...policyEnvironment(policy),
    DSH_TEST_EVIDENCE_ID: JSON.stringify(evidence.identity ?? evidence),
    DSH_CI_VITEST_REPORT: evidence.reportPath,
  }
  delete env.DSH_TEST_GROUP
  delete env.DSH_COVERAGE_RAW
  removeReport(evidence.reportPath)
  if (options.coverage) env.DSH_COVERAGE_DIR = process.env.DSH_COVERAGE_DIR ?? join(REPO_ROOT, 'coverage')
  console.log(`[test] single Vitest process; args: ${options.passthrough.join(' ') || '(all)'}`)
  console.log(`[test] evidence: ${evidence.reportPath}`)
  const result = await runVitest([
    ...(options.coverage ? ['--coverage'] : []),
    ...options.forwarded, ...options.passthrough, `--reporter=${REPORTER}`,
  ], env)
  let evidenceError
  try {
    const report = readTestReport(evidence.reportPath, policy)
    validateOwnerReport(report)
    if (owner !== undefined) saveOwnerReport(report, evidence.reportPath)
    if (!report.complete || report.cases.length === 0) throw new Error('incomplete or empty evidence')
  } catch (error) { evidenceError = error }
  if (evidenceError !== undefined) console.error(`[test] evidence unavailable: ${evidenceError.message}`)
  process.exit(result.code !== 0 || evidenceError !== undefined ? 1 : 0)
}

async function mergeCoverage(nodeGroups, allPassed) {
  const directory = process.env.DSH_COVERAGE_DIR ?? join(REPO_ROOT, 'coverage')
  const names = nodeGroups.map(group => group.name)
  const args = ['--expect-groups', names.join(','), '--dir', directory]
  if (options.report) args.push(options.report)
  if (!allPassed) args.push('--no-gate')
  const result = await runCommand(process.execPath, [MERGE, ...args], {
    cwd: REPO_ROOT, timeoutMs: policy.timeoutMs, cleanup: policy.processCleanup,
  })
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
  if (owner !== undefined && groups.length === 1 && options.passthrough.length === 0) {
    await singleRun()
    return
  }
  if (options.coverage) {
    const browser = groups.filter(group => group.kind !== 'node')
    if (browser.length > 0) {
      console.error(`[test] browser groups do not produce Node coverage: ${browser.map(group => group.name).join(', ')}`)
      process.exit(2)
    }
    if (!policy.coverageMerge) {
      console.error('[test] DSH_COVERAGE_MERGE=0 cannot provide formal grouped coverage acceptance')
      process.exit(2)
    }
  }

  if (options.coverage && options.report === '--report-only') {
    console.log('[test] validating current-run group evidence and raw coverage (--report-only)')
    try {
      currentGroupReports(groups)
      validateCurrentCoverage(groups)
    } catch (error) {
      console.error(`[test] report-only acceptance failed: ${error.message}`)
      process.exit(1)
    }
    await mergeCoverage(groups.filter(group => group.kind === 'node'), true)
    return
  }
  if (options.report === '--report-only') {
    console.log('[test] validating current-run group evidence (--report-only)')
    currentGroupReports(groups)
    process.exit(0)
  }

  // Both grouped Node tasks depend on build. Resolve it before forking
  // workers so a cold rebuild cannot race lib consumers or consume the
  // artifact-reuse test's 30-second assertion budget.
  if (groups.some(group => group.name === 'unit')) {
    const build = await ensureBuild({ policy })
    console.log(`[test] ${build.reused ? 'reused' : 'built'} prerequisite ${build.key.slice(0, 12)}`)
  }

  const coverageRoot = process.env.DSH_COVERAGE_DIR ?? join(REPO_ROOT, 'coverage')
  if (options.coverage) {
    rmSync(join(coverageRoot, '.raw'), { recursive: true, force: true })
    mkdirSync(join(coverageRoot, '.raw'), { recursive: true })
    saveCurrentCoverage(groups)
  }

  const light = groups.filter(group => !group.heavy)
  const heavy = groups.filter(group => group.heavy)
  const results = []
  const reports = []

  const processes = group => groupProcesses(group, process.platform, options.coverage, owner !== undefined)
  const required = groups.flatMap(processes)
  const runGroup = async group => {
    for (const part of processes(group)) await runProcess(part)
  }
  const runProcess = async group => {
    const started = Date.now()
    const evidence = testEvidence({ group: group.name, scope: 'group', runId: RUN_ID })
    removeReport(evidence.reportPath)
    const identity = {
      runId: evidence.runId, group: evidence.group, scope: evidence.scope,
      platform: evidence.platform, version: evidence.version,
    }
    const env = {
      ...process.env,
      ...policyEnvironment(policy),
      DSH_TEST_EVIDENCE_ID: JSON.stringify(identity), DSH_CI_VITEST_REPORT: evidence.reportPath,
      ...(group.kind === 'node' ? { DSH_TEST_GROUP: group.selection ?? group.name } : {}),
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
      ...(group.filters ?? []),
      ...options.forwarded,
      `--reporter=${REPORTER}`,
    ]
    console.log(`[test] group ${group.name}${options.coverage ? ' (raw coverage)' : ''}; evidence: ${evidence.reportPath}`)
    const result = await runVitest(args, env)
    const seconds = Math.round((Date.now() - started) / 1000)
    let evidenceError
    try {
      const report = readTestReport(evidence.reportPath, policy)
      if (JSON.stringify(report.identity) !== JSON.stringify(identity)) throw new Error('evidence identity mismatch')
      if (!report.complete || report.cases.length === 0) throw new Error('incomplete or empty evidence')
      checkProcessCases(group, report.cases)
      reports.push(report)
    } catch (error) { evidenceError = error }
    const code = result.code !== 0 || evidenceError !== undefined ? 1 : 0
    results.push({ group: group.name, code, seconds })
    recordEngineeringEvent('test-group', {
      group: group.name,
      status: code === 0 ? 'pass' : 'fail',
      seconds,
      workers: group.kind === 'browser' ? policy.browserConcurrency : group.heavy ? 1 : policy.testMaxWorkers,
      executions: 1,
      coverage: Boolean(options.coverage),
    })
    if (code !== 0) console.error(`[test] group ${group.name} failed (exit ${result.code}${evidenceError !== undefined ? '; missing/invalid evidence' : ''}) after ${seconds}s`)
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
  let aggregationError
  try {
    const aggregate = aggregateTestReports(combineActivationReports(reports), required.map(group => group.name))
    saveOwnerReport(aggregate, join(
      process.env.DSH_TEST_LOG_DIR ?? join(REPO_ROOT, '.test-logs'), RUN_ID, 'report.json',
    ))
  } catch (error) { aggregationError = error }
  console.log(`[test] ${required.length} group(s): ${required.length - failed.length} passed, ${failed.length} failed`)
  if (aggregationError !== undefined) console.error(`[test] aggregation failed: ${aggregationError.message}`)
  if (options.coverage) {
    if (failed.length === 0 && aggregationError === undefined) validateCurrentCoverage(groups)
    await mergeCoverage(groups, failed.length === 0 && aggregationError === undefined)
    return
  }
  process.exit(failed.length === 0 && aggregationError === undefined ? 0 : 1)
}

main().catch(error => {
  console.error(`[test] ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
