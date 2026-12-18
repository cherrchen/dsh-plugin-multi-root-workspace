#!/usr/bin/env node
/** acceptance:stage-exit --stage <S6-x> [--json] */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { STAGE_ORDER, VERIFICATION_CLASSES, executeDueAssertions, executeRuntimeObligations, normalizeDueStage, validateMigration, validateStageExit } from './lib/acceptance-migration.mjs'
import { checkEvidence } from './lib/acceptance-evidence.mjs'

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const STAGE_INDEX = new Map(STAGE_ORDER.map((stage, index) => [stage, index]))

function initialResult(stage, current, errors) {
  return {
    gate: 'acceptance:stage-exit',
    mode: 'explicit-stage-exit',
    stage: typeof stage === 'string' && stage.trim() !== '' ? stage : null,
    current: typeof current === 'string' ? current : null,
    status: 'FAIL',
    certification: false,
    migration: { historicalCommit: null, mappings: 0, additions: 0, cases: 0 },
    due: { stage: null, mappings: { total: 0, resolved: 0, pending: 0 }, additions: { total: 0, resolved: 0, pending: 0 } },
    sharedLogic: { executed: false, assertions: 0, passed: 0, failed: 0 },
    runtimeObligations: { executed: false, obligations: 0, passed: 0, failed: 0, tests: 0, passedTests: 0, failedTests: 0, entries: [] },
    downstreamPending: { status: 'NOT_RUN', mappings: 0, additions: 0, dueStages: {} },
    acceptanceEvidence: {
      status: 'NOT_RUN',
      certification: false,
      runs: 0,
      accepted: 0,
      acceptedByClass: Object.fromEntries(VERIFICATION_CLASSES.map(value => [value, 0])),
      sharedLogicCases: 0,
      coveredCases: 0,
      cases: null,
      errors: [],
    },
    errors: [...errors],
  }
}

function evidenceStatus(root) {
  const base = {
    status: 'NOT_RUN',
    certification: false,
    runs: 0,
    accepted: 0,
    acceptedByClass: Object.fromEntries(VERIFICATION_CLASSES.map(value => [value, 0])),
    sharedLogicCases: 0,
    coveredCases: 0,
    cases: null,
    errors: [],
  }
  if (!existsSync(join(root, '.engineering/acceptance/index.json'))) return base
  try {
    const { errors, summary } = checkEvidence({ root })
    return {
      status: summary.status,
      certification: summary.certification,
      runs: summary.total,
      accepted: summary.accepted,
      acceptedByClass: summary.acceptedByClass,
      sharedLogicCases: summary.sharedLogicCases,
      coveredCases: summary.coveredCases,
      cases: summary.cases,
      errors: errors.map(error => (error.runId ?? '') + ': ' + error.message),
    }
  } catch (error) {
    return { ...base, errors: ['acceptance evidence unavailable: ' + error.message] }
  }
}

function pendingSummary(migration, targetRank) {
  const byStage = {}
  let mappings = 0
  for (const row of Array.isArray(migration?.mappings) ? migration.mappings : []) {
    if (!row || typeof row !== 'object' || row.status !== 'pending') continue
    const due = normalizeDueStage(row.dueStage)
    const rank = STAGE_INDEX.get(due)
    if (rank === undefined || rank <= targetRank) continue
    byStage[due] = (byStage[due] ?? 0) + 1
    mappings += 1
  }
  let additions = 0
  for (const row of Array.isArray(migration?.additions) ? migration.additions : []) {
    if (!row || typeof row !== 'object' || row.status !== 'pending') continue
    const due = normalizeDueStage(row.dueStage)
    const rank = STAGE_INDEX.get(due)
    if (rank === undefined || rank <= targetRank) continue
    additions += 1
  }
  const ordered = Object.fromEntries(Object.entries(byStage).sort(([left], [right]) => STAGE_INDEX.get(left) - STAGE_INDEX.get(right)))
  return { status: 'NOT_RUN', mappings, additions, dueStages: ordered }
}

function dueSummary(migration, stage) {
  const rows = Array.isArray(migration?.mappings) ? migration.mappings.filter(row => row && typeof row === 'object' && normalizeDueStage(row.dueStage) === stage) : []
  const additions = Array.isArray(migration?.additions) ? migration.additions.filter(row => row && typeof row === 'object' && normalizeDueStage(row.dueStage) === stage) : []
  const summarize = rows => ({ total: rows.length, resolved: rows.filter(row => row.status !== 'pending').length, pending: rows.filter(row => row.status === 'pending').length })
  return { stage, mappings: summarize(rows), additions: summarize(additions) }
}

/**
 * Run the explicit candidate stage exit: validate migration and stage plan for
 * the declared current stage, execute its shared-logic due assertions and real
 * runtime obligations, summarize downstream pending work, and summarize the
 * non-certifying acceptance evidence registry. Reads only; never records evidence.
 *
 * @param root - repository root.
 * @param options - { stage, stagePlan?, migration?, report?, dueReport?, runtimeReport?, runTests? }.
 * @returns structured gate result with separate shared-logic, runtime, pending and evidence summaries.
 */
export function runStageExit(root = process.cwd(), options = {}) {
  const stage = options.stage
  if (typeof stage !== 'string' || stage.trim() === '') {
    return initialResult(stage, null, ['stage exit requires --stage <S6-x>; the daily regression gate never substitutes for a candidate stage exit'])
  }
  let plan
  let migration
  try { plan = options.stagePlan ?? JSON.parse(readFileSync(join(root, 'scripts/acceptance/stage-6.json'), 'utf8'))?.stagePlan } catch (error) { return initialResult(stage, null, ['stage plan unavailable: ' + error.message]) }
  try { migration = options.migration ?? JSON.parse(readFileSync(join(root, 'scripts/acceptance/entry-migration.json'), 'utf8')) } catch (error) { return initialResult(stage, null, ['entry migration unavailable: ' + error.message]) }
  const current = typeof plan?.current === 'string' ? plan.current : null
  const result = initialResult(stage, current, [])
  const issue = message => { if (!result.errors.includes(message)) result.errors.push(message) }

  if (!STAGE_INDEX.has(stage)) {
    issue('unknown stage ' + stage + '; expected one of ' + STAGE_ORDER.join(', '))
    return { ...result, status: 'FAIL' }
  }
  if (current && STAGE_INDEX.has(current)) {
    if (STAGE_INDEX.get(stage) > STAGE_INDEX.get(current)) {
      issue('stage exit ' + stage + ' cannot exceed current stage ' + current)
      return { ...result, status: 'FAIL' }
    }
    if (stage !== current) {
      issue('stage exit ' + stage + ' must target current stage ' + current + '; accepted stages are covered by the daily regression gate')
      return { ...result, status: 'FAIL' }
    }
  }

  const migrationResult = validateMigration({ root, migration })
  for (const error of migrationResult.errors) issue(error)
  result.migration = {
    historicalCommit: migration?.historicalCommit ?? null,
    mappings: migrationResult.mappings ?? 0,
    additions: migrationResult.additions ?? 0,
    cases: migrationResult.cases ?? 0,
  }
  const targetRank = STAGE_INDEX.get(stage)
  result.due = dueSummary(migration, stage)
  result.downstreamPending = pendingSummary(migration, targetRank)

  const exitResult = validateStageExit({ root, migration, stagePlan: plan, stage })
  for (const error of exitResult.errors) issue(error)

  const due = executeDueAssertions(root, { ...options, stage, stagePlan: plan, migration, report: options.dueReport ?? options.report })
  for (const error of due.errors) issue(error)
  result.sharedLogic = { executed: due.executed, assertions: due.total, passed: due.passed, failed: due.failed }

  const runtime = executeRuntimeObligations(root, { ...options, stage, stagePlan: plan, migration, report: options.runtimeReport ?? options.report })
  for (const error of runtime.errors) issue(error)
  result.runtimeObligations = {
    executed: runtime.executed,
    obligations: runtime.total,
    passed: runtime.passed,
    failed: runtime.failed,
    tests: runtime.tests,
    passedTests: runtime.passedTests,
    failedTests: runtime.failedTests,
    entries: runtime.obligations,
  }

  // Registrations constrain the named jobs. Only the corresponding native
  // runner can produce observations for its platform.
  const native = plan?.stages?.[stage]?.nativeObservations
  if (Array.isArray(native)) {
    result.nativeRegistration = {
      certification: false,
      required: Object.fromEntries(['linux', 'darwin', 'win32'].map(platform =>
        [platform, native.filter(row => Array.isArray(row?.platforms) && row.platforms.includes(platform)).length])),
    }
  }
  const evidence = evidenceStatus(root)
  for (const error of evidence.errors) issue('acceptance evidence: ' + error)
  result.acceptanceEvidence = { ...evidence, cases: evidence.cases ?? result.migration.cases }
  result.status = result.errors.length === 0 ? 'PASS' : 'FAIL'
  return result
}

function parseArgs(args) {
  let stage
  let json = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') { json = true; continue }
    if (arg === '--stage' || arg.startsWith('--stage=')) {
      if (stage !== undefined) throw new Error('--stage may be specified once')
      const value = arg === '--stage' ? args[index + 1] : arg.slice('--stage='.length)
      if (arg === '--stage') {
        if (!value || value.startsWith('--')) throw new Error('--stage requires a stage id (' + STAGE_ORDER.join(', ') + ')')
        index += 1
      }
      if (!value) throw new Error('--stage requires a stage id (' + STAGE_ORDER.join(', ') + ')')
      stage = value
      continue
    }
    throw new Error('unknown argument: ' + arg + ' (usage: acceptance:stage-exit --stage <S6-x> [--json])')
  }
  if (stage === undefined) throw new Error('--stage <S6-x> is required; candidate stage exit never defaults to the latest accepted stage')
  return { stage, json }
}

function printResult(result) {
  const shared = result.sharedLogic
  const runtime = result.runtimeObligations
  const evidence = result.acceptanceEvidence
  console.log('[acceptance:stage-exit] gate=' + result.gate + ' mode=' + result.mode + ' stage=' + result.stage + ' current=' + result.current + ' status=' + result.status + ' certification=' + result.certification)
  console.log('[acceptance:stage-exit] shared-logic: executed=' + shared.executed + ' assertions=' + shared.assertions + ' passed=' + shared.passed + ' failed=' + shared.failed)
  console.log('[acceptance:stage-exit] runtime-obligations: executed=' + runtime.executed + ' obligations=' + runtime.obligations + ' passed=' + runtime.passed + ' failed=' + runtime.failed + ' tests=' + runtime.tests + ' passedTests=' + runtime.passedTests + ' failedTests=' + runtime.failedTests)
  console.log('[acceptance:stage-exit] due: stage=' + result.due.stage + ' mappings=' + result.due.mappings.resolved + '/' + result.due.mappings.total + ' additions=' + result.due.additions.resolved + '/' + result.due.additions.total + ' pendingMappings=' + result.due.mappings.pending)
  console.log('[acceptance:stage-exit] downstream-pending: mappings=' + result.downstreamPending.mappings + ' additions=' + result.downstreamPending.additions + ' dueStages=' + JSON.stringify(result.downstreamPending.dueStages) + ' status=' + result.downstreamPending.status)
  console.log('[acceptance:stage-exit] acceptance-evidence: status=' + evidence.status + ' certification=' + evidence.certification + ' runs=' + evidence.runs + ' accepted=' + evidence.accepted + ' sharedLogicCases=' + evidence.sharedLogicCases + ' coveredCases=' + evidence.coveredCases + '/' + evidence.cases)
  console.log('[acceptance:stage-exit] migration: historical=' + result.migration.historicalCommit + ' mappings=' + result.migration.mappings + ' additions=' + result.migration.additions + ' cases=' + result.migration.cases)
  for (const error of result.errors) console.error('[acceptance:stage-exit] ' + error)
}

export function main(args = process.argv.slice(2), root = REPO_ROOT) {
  try {
    const parsed = parseArgs(args)
    const result = runStageExit(root, { stage: parsed.stage })
    if (parsed.json) console.log(JSON.stringify(result, null, 2))
    else printResult(result)
    return result.errors.length ? 1 : 0
  } catch (error) {
    console.error('[acceptance:stage-exit] ' + error.message)
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main()
