/**
 * Agent-facing test runner.
 *
 * `pnpm test` runs the resource-controlled group runner. This wrapper keeps
 * the whole Vitest collection in one process for focused Agent runs and answers
 * the questions an Agent needs without a wall of passing dots: the exit code,
 * pass/fail/skip counts, duration, the failure block, and the skip reasons. The complete output is always written to a log file, so a
 * compressed console never destroys evidence.
 *
 * Usage: `pnpm test:agent [-- extra vitest args]`, e.g. `pnpm test:agent -- --coverage`.
 *
 * @module scripts/test-agent
 */

import { spawn } from 'node:child_process'
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'gu')
const strip = text => text.replace(ANSI, '')

/**
 * Extract the fields a reader needs from Vitest's final output.
 * @param output - complete Vitest output (ANSI is stripped here).
 * @returns counts, duration and the failure block, if any.
 */
export function summarize(output) {
  const text = strip(output).replace(/\r\n?/gu, '\n')
  const pick = label => new RegExp(`^\\s*${label}\\s+(.+)$`, 'mu').exec(text)?.[1]?.trim()
  const failureStart = text.indexOf('Failed Tests')
  const failureEnd = text.indexOf('Test Files', failureStart < 0 ? 0 : failureStart)
  const failure = failureStart < 0 ? undefined : text.slice(failureStart, failureEnd < 0 ? undefined : failureEnd).trim()
  return {
    files: pick('Test Files'),
    tests: pick('Tests'),
    duration: pick('Duration'),
    ...(failure === undefined ? {} : { failure }),
  }
}

/**
 * Summarize skipped cases from the case reporter's JSON.
 * @param cases - parsed `{ state, note? }` entries.
 * @returns counts by state and the most common skip notes.
 */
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

/**
 * Normalize wrapper argv into Vitest argv. `pnpm test:agent -- <args>` may
 * leave the separator in place, so drop one leading `--`; everything else is
 * forwarded unchanged.
 * @param argv - arguments after the script path.
 * @returns Vitest arguments.
 */
export function vitestArgs(argv) {
  const forwarded = argv[0] === '--' ? argv.slice(1) : argv
  return ['run', '--reporter=dot', '--reporter=./scripts/ci/vitest-reporter.mjs', ...forwarded]
}

async function main() {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
  const logDir = process.env.DSH_TEST_LOG_DIR ?? join(REPO_ROOT, '.test-logs')
  mkdirSync(logDir, { recursive: true })
  const logPath = join(logDir, `test-${stamp}.log`)
  const casesPath = join(logDir, `test-${stamp}.cases.json`)
  const vitest = join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs')
  const args = vitestArgs(process.argv.slice(2))

  writeFileSync(logPath, '')
  console.log(`[test] running vitest; full log: ${logPath}`)
  const log = createWriteStream(logPath, { flags: 'a' })
  const child = spawn(process.execPath, [vitest, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', DSH_CI_VITEST_REPORT: casesPath },
    stdio: ['inherit', 'pipe', 'pipe'],
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', chunk => { output += chunk; log.write(chunk) })
  }
  let code
  try {
    code = await new Promise((settle, fail) => {
      child.once('error', fail)
      child.once('close', value => settle(value ?? 1))
    })
  } finally {
    await new Promise(settle => log.end(settle))
  }

  const summary = summarize(output)
  const cases = (() => {
    try { return JSON.parse(readFileSync(casesPath, 'utf8')) } catch { return undefined }
  })()
  const breakdown = cases === undefined ? undefined : skipBreakdown(cases)

  console.log(`[test] exit ${code}`)
  if (summary.files !== undefined) console.log(`[test] files: ${summary.files}`)
  if (summary.tests !== undefined) console.log(`[test] tests: ${summary.tests}`)
  if (summary.duration !== undefined) console.log(`[test] duration: ${summary.duration}`)
  if (breakdown !== undefined && breakdown.topReasons.length > 0) {
    console.log('[test] top skip reasons:')
    for (const reason of breakdown.topReasons) console.log(`  ${reason}`)
  }
  if (code !== 0 && summary.failure !== undefined) {
    console.log('\n[test] failing block (full log has the complete trace):\n')
    console.log(summary.failure.split('\n').slice(0, 160).join('\n'))
  }
  console.log(`[test] full log: ${logPath}`)
  process.exitCode = code
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`[test] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
