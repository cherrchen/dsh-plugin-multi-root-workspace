/**
 * Agent-facing test runner.
 *
 * Runs focused Vitest work under the shared resource policy, streams the full
 * output to disk with backpressure, and prints only structured evidence:
 * exit status, file/test counts, bounded failures and skip reasons.
 *
 * Usage: `pnpm test:agent [-- extra vitest args]`.
 *
 * @module scripts/test-agent
 */

import { once } from 'node:events'
import { createWriteStream, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { policyEnvironment, resolveResourcePolicy } from './lib/resource-policy.mjs'
import { runCommand } from './lib/spawn-child.mjs'
import { atomicWriteJson, readTestReport, reporterIdentity, testEvidence } from './lib/test-evidence.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const REPORTER = './scripts/ci/vitest-reporter.mjs'
const MAX_CONSOLE_CHARS = 16 * 1024
const MAX_FAILURE_CHARS = 24 * 1024

/** Build a small reader summary from structured evidence, never console text. */
export function summarize(report) {
  const states = skipBreakdown(report.cases).states
  const count = state => states[state] ?? 0
  const failed = report.cases.filter(item => item.state === 'failed')
  return {
    files: String(new Set(report.cases.map(item => item.file)).size),
    tests: [failed.length > 0 && `${failed.length} failed`, `${count('passed')} passed`,
      `${count('skipped')} skipped`].filter(Boolean).join(' | '),
    duration: undefined,
    ...(failed.length > 0 && { failure: failed.map(item => `${item.file} > ${item.name}\n${item.failure ?? ''}`).join('\n\n') }),
  }
}

/** Counts by state and the most common skip notes. */
export function skipBreakdown(cases) {
  const states = {}
  const reasons = {}
  for (const item of cases) {
    states[item.state] = (states[item.state] ?? 0) + 1
    if (item.state !== 'skipped') continue
    const reason = item.note?.trim() || '(no note: platform or environment gate)'
    reasons[reason] = (reasons[reason] ?? 0) + 1
  }
  const topReasons = Object.entries(reasons)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([reason, count]) => `${count} × ${reason}`)
  return { states, topReasons }
}

/** Drop one leading separator and forward the remaining arguments. */
export function vitestArgs(argv) {
  const forwarded = argv[0] === '--' ? argv.slice(1) : argv
  return ['run', '--reporter=dot', `--reporter=${REPORTER}`, ...forwarded]
}

export function boundedConsole(text, limit = MAX_CONSOLE_CHARS) {
  const value = String(text)
  return value.length <= limit ? value : value.slice(0, limit) + '\n[console tail truncated; full log retained]'
}

/** Full-fidelity disk log; pause the producer until the flush completes. */
export async function streamLog(log, chunk) {
  if (!log.write(chunk)) await once(log, 'drain')
}

async function main() {
  const policy = resolveResourcePolicy()
  const owner = process.env.DSH_TEST_EVIDENCE_ID === undefined ? undefined : reporterIdentity()
  const owned = owner === undefined ? testEvidence() : testEvidence({
    group: owner.group, scope: owner.scope, runId: owner.runId, version: owner.version,
  })
  const reportPath = owner === undefined ? owned.reportPath : process.env.DSH_CI_VITEST_REPORT
  if (reportPath === undefined) throw new Error('DSH_TEST_EVIDENCE_ID requires DSH_CI_VITEST_REPORT')
  const { runId, group, scope, platform, version, logPath, directory } = owned
  mkdirSync(directory, { recursive: true })
  const vitest = join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs')
  const args = vitestArgs(process.argv.slice(2))
  const identity = { runId, group, scope, platform, version }
  const env = {
    ...process.env, ...policyEnvironment(policy), FORCE_COLOR: '0', NO_COLOR: '1',
    DSH_TEST_EVIDENCE_ID: JSON.stringify(identity), DSH_CI_VITEST_REPORT: reportPath,
  }

  console.log(`[test] policy testWorkers=${policy.testMaxWorkers}; full log: ${logPath}`)
  const log = createWriteStream(logPath, { flags: 'w' })
  const writes = [streamLog(log, '')]
  let output = ''
  const result = await runCommand(process.execPath, [vitest, ...args], {
    cwd: REPO_ROOT,
    env,
    timeoutMs: policy.timeoutMs,
    cleanup: policy.processCleanup,
    stdio: ['inherit', 'pipe', 'pipe'],
    onSpawn: child => {
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8')
        stream.on('data', chunk => {
          output = (output + chunk).slice(-MAX_CONSOLE_CHARS)
          writes.push(streamLog(log, chunk))
        })
      }
    },
  })
  await Promise.all(writes)
  await new Promise(settle => log.end(settle))

  let report
  let evidenceError
  try {
    report = readTestReport(reportPath, policy)
    if (JSON.stringify(report.identity) !== JSON.stringify(identity)) throw new Error('evidence identity mismatch')
    if (report.complete !== true) throw new Error('incomplete reporter evidence')
  } catch (error) {
    evidenceError = error
  }
  const summary = report === undefined ? undefined : summarize(report)
  const breakdown = report === undefined ? undefined : skipBreakdown(report.cases)
  const subtaskFailure = report?.cases.some(item => item.state === 'failed' || item.state === 'pending') === true

  console.log(`[test] exit ${result.code}`)
  if (summary !== undefined) {
    console.log(`[test] files: ${summary.files}`)
    console.log(`[test] tests: ${summary.tests}`)
  }
  if (breakdown?.topReasons.length > 0) {
    console.log('[test] top skip reasons:')
    for (const reason of breakdown.topReasons) console.log(`  ${reason}`)
  }
  if (summary?.failure !== undefined) {
    console.log('\n[test] failing block (full log has the complete trace):\n')
    console.log(boundedConsole(summary.failure, MAX_FAILURE_CHARS))
  }
  if (evidenceError !== undefined) {
    console.error(`[test] evidence unavailable: ${evidenceError.message}`)
    console.error(boundedConsole(output))
    atomicWriteJson(reportPath, {
      schemaVersion: 1, identity, complete: false, cases: [], error: evidenceError.message,
    })
  }
  console.log(`[test] report: ${reportPath}`)
  console.log(`[test] full log: ${logPath}`)
  process.exitCode = result.code !== 0 || evidenceError !== undefined || subtaskFailure ? 1 : 0
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`[test] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
