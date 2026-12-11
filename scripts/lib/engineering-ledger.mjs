/**
 * One run's engineering ledger.
 *
 * Builds, packs, test groups and verification stages append one JSON line per
 * event. The ledger is how a report proves "one build, one pack" instead of
 * trusting the console: the same run id is exported to every child, and every
 * stage records whether it ran or reused an artifact.
 *
 * Events live under `.engineering/runs/<runId>/events.jsonl` (git-ignored).
 * Append-only lines are small and written with `O_APPEND`, so independent
 * group processes can record concurrently without a lock.
 *
 * @module scripts/lib/engineering-ledger
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root (this file lives in `scripts/lib/`). */
export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
/** Root for all derived engineering state (git-ignored). */
export const ENGINEERING_ROOT = join(REPO_ROOT, '.engineering')

/**
 * The run id shared with children.
 * @returns `$DSH_ENGINEERING_RUN` or a timestamp/pid id stable for this process.
 */
export function engineeringRunId() {
  if (process.env.DSH_ENGINEERING_RUN) return process.env.DSH_ENGINEERING_RUN
  const now = new Date().toISOString().replace(/[-:.TZ]/gu, '').slice(0, 14)
  process.env.DSH_ENGINEERING_RUN = `${now}-${process.pid}`
  return process.env.DSH_ENGINEERING_RUN
}

/**
 * Append one event to this run's ledger.
 * @param event - event name (`build`, `pack`, `test-group`, `coverage`, `stage`).
 * @param detail - JSON-serializable evidence.
 */
export function recordEngineeringEvent(event, detail = {}) {
  const directory = join(ENGINEERING_ROOT, 'runs', engineeringRunId())
  mkdirSync(directory, { recursive: true })
  const line = JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...detail })
  appendFileSync(join(directory, 'events.jsonl'), `${line}\n`)
}

/**
 * Read every event of a run.
 * @param runId - run id; defaults to this process's run.
 * @returns parsed events, oldest first.
 */
export function readEngineeringEvents(runId = engineeringRunId()) {
  const file = join(ENGINEERING_ROOT, 'runs', runId, 'events.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line))
}

/**
 * Count the invocations a report must disclose.
 * @param events - ledger events.
 * @returns `{ builds, packs, testGroups, testExecutions, coverageMerges, stages, reusedBuilds, reusedPacks }`.
 */
export function summarizeEngineeringEvents(events) {
  const count = name => events.filter(event => event.event === name).length
  return {
    builds: events.filter(event => event.event === 'build' && event.result === 'built').length,
    packs: events.filter(event => event.event === 'pack' && event.result === 'packed').length,
    buildChecks: count('build'),
    packChecks: count('pack'),
    testGroups: count('test-group'),
    testExecutions: events.filter(event => event.event === 'test-group').reduce((sum, event) => sum + (event.executions ?? 0), 0),
    coverageMerges: count('coverage-merge'),
    stages: count('stage'),
    reusedBuilds: events.filter(event => event.event === 'build' && event.result === 'reused').length,
    reusedPacks: events.filter(event => event.event === 'pack' && event.result === 'reused').length,
  }
}

/**
 * List run ids present on disk, newest first.
 * @returns run ids.
 */
export function listEngineeringRuns() {
  const root = join(ENGINEERING_ROOT, 'runs')
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort()
    .reverse()
}
