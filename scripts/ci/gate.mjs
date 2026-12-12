import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { nodeForRelease } from './plan.mjs'
import { resolveResourcePolicy } from '../lib/resource-policy.mjs'
import { atomicWriteJson, aggregateTestReports, readTestReport } from '../lib/test-evidence.mjs'

export const artifactName = ({ os, group }) => `ci-group-${os}-${group}`

export function platformForImage(os) {
  if (os === 'windows-latest') return 'win32'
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

export function verifyResults(plan, sha, records, reports) {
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
      || record.os !== entry.os || record.group !== entry.group || record.node !== entry.node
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
    const runId = `${sha}-${entry?.os}-group-${entry?.group}`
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

function readResult(path) {
  const policy = resolveResourcePolicy()
  const size = statSync(path).size
  if (size > policy.maxFileReadBytes) throw new Error(`Result exceeds ${policy.maxFileReadBytes} bytes: ${path}`)
  return JSON.parse(readFileSync(path, 'utf8'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir] = process.argv.slice(2)
  const { CI_MATRIX, GITHUB_SHA, PLAN_RESULT, VERIFY_RESULT, NODE26_RESULT } = process.env
  if (PLAN_RESULT !== 'success' || VERIFY_RESULT !== 'success' || NODE26_RESULT !== 'success') {
    throw new Error(`CI jobs must succeed: releases=${PLAN_RESULT} verify=${VERIFY_RESULT} node26=${NODE26_RESULT}`)
  }
  const plan = JSON.parse(CI_MATRIX).include
  const artifacts = new Map(plan.map(entry => [artifactName(entry), entry]))
  const records = []
  const reports = []
  for (const [artifact, entry] of artifacts) {
    const groupDirectory = join(dir, artifact, `group-${entry.group}`)
    if (!existsSync(groupDirectory)) throw new Error(`Missing CI artifact: ${artifact}`)
    for (const version of entry.versions) {
      const lane = join(groupDirectory, version)
      records.push({ artifact, record: readResult(join(lane, 'result.json')) })
      reports.push({ artifact, version, report: readTestReport(join(lane, 'vitest-cases.json')) })
    }
  }
  const extras = readdirSync(dir).filter(artifact => !artifacts.has(artifact))
  if (extras.length > 0) throw new Error(`Unexpected CI artifacts: ${extras.join(', ')}`)
  const count = verifyResults(plan, GITHUB_SHA, records, reports)
  for (const aggregate of aggregateResults(plan, GITHUB_SHA, reports)) {
    atomicWriteJson(join(dir, aggregate.version, 'vitest-cases.json'), aggregate)
  }
  console.log(`Verified ${count} successful image × exact release results at ${GITHUB_SHA}`)
}
