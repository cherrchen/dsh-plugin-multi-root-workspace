import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { nodeForRelease, planMatrix, refactorLane } from './plan.mjs'
import { resolveResourcePolicy } from '../lib/resource-policy.mjs'
import { atomicWriteJson, aggregateTestReports, readTestReport } from '../lib/test-evidence.mjs'
import { REQUIRED_COMMANDS, groupRunId, matchesAttempt, verifyFoundationEvidence, workflowAttempt } from './platform-lanes.mjs'
import { parseFoundationEvidenceLine } from './check-foundation.mjs'

export const artifactName = ({ os, group }) => `ci-group-${os}-${group}`

export function platformForImage(os) {
  if (os === 'windows-latest' || os === 'windows-2025') return 'win32'
  if (os.startsWith('macos-')) return 'darwin'
  if (os.startsWith('ubuntu-')) return 'linux'
  throw new Error(`Unknown CI image: ${os}`)
}

function identityErrors(plan) {
  const errors = []
  const seen = new Set()
  for (const entry of plan) {
    const key = artifactName(entry)
    if (seen.has(key)) errors.push(`Duplicate planned artifact: ${key}`)
    seen.add(key)
    if (!Number.isInteger(entry.group) || entry.group < 1) errors.push(`Invalid group identity: ${key}`)
    if (!Array.isArray(entry.versions) || entry.versions.length < 1) errors.push(`Invalid version lane: ${key}`)
    for (const version of entry.versions ?? []) {
      if (nodeForRelease(version) !== entry.node) errors.push(`Mismatched Node lane: ${key}/${version}`)
    }
    platformForImage(entry.os)
  }
  return errors
}

export function verifyResults(plan, sha, records, reports, env = {}) {
  const attempt = workflowAttempt(env, sha)
  const errors = identityErrors(plan)
  const expected = new Map(plan.flatMap(entry => entry.versions.map(version => [`${artifactName(entry)}/${version}`, entry])))
  if (expected.size === 0) errors.push('The CI plan is empty')
  const identities = new Map()
  for (const { artifact, record } of records) {
    const key = `${artifact}/${record.version}`
    const entry = expected.get(key)
    if (entry === undefined || identities.has(key)) errors.push(`Unexpected or duplicate result: ${key}`)
    else identities.set(key, record)
    if (record.sha !== sha || entry === undefined || artifact !== artifactName(record)
      || !matchesAttempt(record, attempt, entry.os) || record.os !== entry.os || record.group !== entry.group || record.node !== entry.node
      || record.platform !== platformForImage(entry.os) || record.status !== 'success') {
      errors.push(`Unsuccessful or mismatched result: ${key} (${record.status})`)
    }
  }
  for (const key of expected.keys()) if (!identities.has(key)) errors.push(`Missing result: ${key}`)
  const reportKeys = new Set()
  for (const { artifact, version, report } of reports ?? []) {
    const key = `${artifact}/${version}`
    const entry = expected.get(key)
    if (entry === undefined || reportKeys.has(key)) errors.push(`Unexpected or duplicate report: ${key}`)
    reportKeys.add(key)
    const identity = report.identity
    const runId = groupRunId(sha, entry?.os, entry?.group, attempt)
    if (entry === undefined || identity.runId !== runId || identity.group !== String(entry.group)
      || identity.scope !== 'group' || identity.platform !== platformForImage(entry.os) || identity.version !== version) {
      errors.push(`Mismatched report identity: ${key}`)
    }
    try { aggregateTestReports([report]) } catch (error) { errors.push(`Invalid report: ${key}: ${error.message}`) }
    if (report.complete !== true) errors.push(`Incomplete report: ${key}`)
    if (report.cases.some(item => item.state === 'failed' || item.state === 'pending')) errors.push(`Failed or pending test case: ${key}`)
  }
  for (const key of expected.keys()) if (!reportKeys.has(key)) errors.push(`Missing report: ${key}`)
  if (errors.length) throw new Error(errors.join('\n'))
  return records.length
}

// rc.5 must exercise modern OPS as well as the unconditional production cases.
export const productionCases = Object.freeze([
  'root production distribution composition > reflects a late mode preference without changing the live provider pair',
  'root production distribution composition > creates one shared runtime and OpsFeature per application Context and fails closed on invalid providers',
  'root production distribution composition > attaches the shared runtime lifetime to the application root, not a caller row',
  'root production distribution composition > derives the FeatureGate scope from the live root Registry/Scope and preserves header-cwd identity',
  'root production distribution composition > routes OPS feature admissions through the root gate and keeps root token semantics',
  'root production distribution composition > uses the runtime review feature with hooks registered before applySettings',
  'root production distribution composition > reflects tool caps and protected home in the derived FeatureScope',
])

export function verifyProductionCases(artifact, cases) {
  const composition = cases.filter(item => item.file.replaceAll('\\', '/') === 'tests/integration/production-composition.integration.spec.ts')
  const passed = new Set(composition.filter(item => item.state === 'passed').map(item => item.name))
  if (productionCases.some(name => !passed.has(name)) || composition.some(item => item.state !== 'passed')) {
    throw new Error('Missing or unsuccessful production composition tests: ' + artifact)
  }
}

export function aggregateResults(plan, sha, reports) {
  const byVersion = new Map()
  for (const { artifact, version, report } of reports) {
    const entry = plan.find(candidate => artifactName(candidate) === artifact && candidate.versions.includes(version))
    const cases = byVersion.get(version) ?? []
    cases.push(...report.cases.map(item => ({ ...item, os: entry.os, group: entry.group, node: entry.node })))
    byVersion.set(version, cases)
  }
  return [...byVersion].map(([version, cases]) => ({
    schemaVersion: 1, complete: true, sha, version, cases,
    identities: reports.filter(report => report.version === version).map(report => report.report.identity),
  }))
}

/** Every foundation command must have one successful same-commit result. */
export function verifyFoundationResults(sha, results, evidence = [], env = {}) {
  const attempt = workflowAttempt(env, sha)
  const errors = []
  const seen = new Set()
  for (const result of results) {
    if (!REQUIRED_COMMANDS.includes(result.command)) errors.push(`Unexpected foundation command: ${result.command}`)
    if (seen.has(result.command)) errors.push(`Duplicate foundation command result: ${result.command}`)
    seen.add(result.command)
    if (result.sha !== sha || result.platform !== process.platform || result.status !== 'success' || !matchesAttempt(result, attempt, 'ubuntu-latest')) {
      errors.push(`Unsuccessful or mismatched foundation command: ${result.command}`)
    }
  }
  for (const command of REQUIRED_COMMANDS) if (!seen.has(command)) errors.push(`Missing required command result: ${command}`)
  for (const item of evidence) {
    try { verifyFoundationEvidence(item, sha, env) } catch (error) { errors.push(error.message) }
  }
  if (errors.length > 0) throw new Error(errors.join('\n'))
  return results.length
}

function readResult(path) {
  const policy = resolveResourcePolicy()
  const size = statSync(path).size
  if (size > policy.maxFileReadBytes) throw new Error(`Result exceeds ${policy.maxFileReadBytes} bytes: ${path}`)
  return JSON.parse(readFileSync(path, 'utf8'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir] = process.argv.slice(2)
  const { CI_MATRIX, GITHUB_SHA, PLAN_RESULT, VERIFY_RESULT, NODE26_RESULT, PLATFORM_RESULT, CI_FOUNDATION_EVIDENCE } = process.env
  if (PLAN_RESULT !== 'success' || VERIFY_RESULT !== 'success' || NODE26_RESULT !== 'success' || PLATFORM_RESULT !== 'success') {
    throw new Error(`CI jobs must succeed: releases=${PLAN_RESULT} verify=${VERIFY_RESULT} node26=${NODE26_RESULT} platform=${PLATFORM_RESULT}`)
  }
  if (CI_FOUNDATION_EVIDENCE === undefined) throw new Error('Missing required foundation evidence path')
  const foundation = readResult(CI_FOUNDATION_EVIDENCE)
  parseFoundationEvidenceLine(readFileSync(CI_FOUNDATION_EVIDENCE, 'utf8').trim())
  verifyFoundationResults(GITHUB_SHA, Object.entries(foundation.commands ?? {}).map(([command, result]) => ({ command, ...result })), [foundation], process.env)
  const plan = JSON.parse(CI_MATRIX).include
  if (process.argv.includes('--branch-plan')) {
    const expectedPlan = planMatrix(process.env.DSH_WINDOWS_CI === '1', refactorLane(), process.env)
    if (JSON.stringify(plan) !== JSON.stringify(expectedPlan)) throw new Error('CI matrix differs from branch contract')
    if (refactorLane()) console.log('Refactor regression only. Full release compatibility remains unverified.')
  }
  const artifacts = new Map(plan.map(entry => [artifactName(entry), entry]))
  const records = []
  const reports = []
  for (const [artifact, entry] of artifacts) {
    // run-group uploads ci-results with its image directory intact.
    const groupDirectory = join(dir, artifact, entry.os, `group-${entry.group}`)
    if (!existsSync(groupDirectory)) throw new Error(`Missing CI artifact: ${artifact}`)
    for (const version of entry.versions) {
      const lane = join(groupDirectory, version)
      records.push({ artifact, record: readResult(join(lane, 'result.json')) })
      reports.push({ artifact, version, report: readTestReport(join(lane, 'vitest-cases.json')) })
    }
  }
  const extras = readdirSync(dir).filter(artifact => !artifacts.has(artifact))
  if (extras.length > 0) throw new Error(`Unexpected CI artifacts: ${extras.join(', ')}`)
  const count = verifyResults(plan, GITHUB_SHA, records, reports, process.env)
  if (process.argv.includes('--branch-plan') && refactorLane()) {
    for (const { artifact, report } of reports) verifyProductionCases(artifact, report.cases)
  }
  for (const aggregate of aggregateResults(plan, GITHUB_SHA, reports)) {
    atomicWriteJson(join(dir, aggregate.version, 'vitest-cases.json'), aggregate)
  }
  console.log(`Verified ${count} successful image × exact release results at ${GITHUB_SHA}`)
}
