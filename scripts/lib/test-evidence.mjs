import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveResourcePolicy } from './resource-policy.mjs'

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const VERSION = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version
const MAX_STRING = 16 * 1024
const IDENTIFIER = /^[\w.-]+$/u
const STATES = new Set(['passed', 'failed', 'skipped', 'pending'])

function safePart(value, label) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new Error(`[test-evidence] invalid ${label}`)
  return value
}

function normalizeIdentity(value) {
  if (value === null || typeof value !== 'object') throw new Error('[test-evidence] missing evidence identity')
  const { runId, group, scope, platform, version } = value
  if (!['agent', 'single', 'group'].includes(scope)) throw new Error('[test-evidence] invalid evidence scope')
  return {
    runId: safePart(runId, 'run id'), group: safePart(group, 'group'), scope,
    platform: safePart(platform, 'platform'), version: safePart(version, 'version'),
  }
}

function bounded(value, limit = MAX_STRING) {
  const text = String(value)
  if (text.length <= limit) return text
  const marker = `\n[truncated ${text.length - limit} characters]`
  return text.slice(0, Math.max(0, limit - marker.length)) + marker
}

function newRunId() {
  return new Date().toISOString().replace(/[:.]/gu, '-') + '-' + process.pid + '-' + randomUUID().slice(0, 8)
}

/** Unique paths for one test process; all dimensions survive parallel groups. */
export function testEvidence({
  root = process.env.DSH_TEST_LOG_DIR ?? join(REPO_ROOT, '.test-logs'),
  group = 'agent', scope = 'agent', runId = newRunId(), version = VERSION,
} = {}) {
  const identity = normalizeIdentity({ runId, group, scope, platform: process.platform, version })
  const directory = join(root, identity.runId, identity.group, identity.platform, identity.version)
  mkdirSync(directory, { recursive: true })
  return {
    ...identity, directory,
    logPath: join(directory, 'tests.log'),
    reportPath: join(directory, 'report.json'),
  }
}

/** Reporter identity supplied by the owning runner. */
export function reporterIdentity() {
  const raw = process.env.DSH_TEST_EVIDENCE_ID
  if (raw !== undefined) {
    try { return normalizeIdentity(JSON.parse(raw)) } catch (error) {
      throw new Error(`[test-evidence] invalid DSH_TEST_EVIDENCE_ID: ${error.message}`)
    }
  }
  const group = process.env.DSH_TEST_GROUP ?? 'agent'
  return normalizeIdentity({
    runId: newRunId(), group, scope: group === 'agent' ? 'agent' : 'group',
    platform: process.platform, version: VERSION,
  })
}

export function atomicWriteJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(value) + '\n')
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function validateCase(item, label) {
  if (item === null || typeof item !== 'object' || typeof item.file !== 'string'
    || typeof item.name !== 'string' || !STATES.has(item.state)) {
    throw new Error(`[test-evidence] invalid case in ${label}`)
  }
  const result = {
    file: bounded(item.file), name: bounded(item.name), state: item.state,
    ...(item.note !== undefined ? { note: bounded(item.note) } : {}),
    ...(item.failure !== undefined ? { failure: bounded(item.failure) } : {}),
  }
  return result
}

/** Bounded, schema-validated report read. A partial report can never pass. */
export function readTestReport(path, policy = resolveResourcePolicy()) {
  const size = statSync(path).size
  if (size > policy.maxFileReadBytes) throw new Error(`[test-evidence] report exceeds ${policy.maxFileReadBytes} bytes: ${path}`)
  const report = JSON.parse(readFileSync(path, 'utf8'))
  if (report?.schemaVersion !== 1 || !Array.isArray(report.cases)) throw new Error(`[test-evidence] invalid report: ${path}`)
  return {
    schemaVersion: 1, identity: normalizeIdentity(report.identity),
    complete: report.complete === true,
    cases: report.cases.map(item => validateCase(item, path)),
  }
}

/**
 * Join required group reports, rejecting absent, duplicate or stale identity.
 * A failed/pending case is a subtask failure even when the process exited zero.
 */
export function aggregateTestReports(reports, expectedGroups = []) {
  const loaded = reports.map(entry => typeof entry === 'string'
    ? { group: readTestReport(entry).identity.group, path: entry }
    : entry)
  const identities = loaded.map(entry => normalizeIdentity(entry.identity ?? readTestReport(entry.path).identity))
  if (new Set(identities.map(item => item.group)).size !== identities.length) throw new Error('[test-evidence] duplicate group report')
  const baseline = identities[0]
  if (baseline !== undefined && identities.some(item => item.runId !== baseline.runId
    || item.platform !== baseline.platform || item.version !== baseline.version || item.scope !== 'group')) {
    throw new Error('[test-evidence] evidence identity mismatch')
  }
  const missing = expectedGroups.filter(group => !identities.some(item => item.group === group))
  if (missing.length > 0) throw new Error(`[test-evidence] missing required groups: ${missing.join(', ')}`)
  const cases = []
  for (const entry of loaded) {
    const report = entry.cases === undefined ? readTestReport(entry.path) : entry
    if (report.complete !== true) throw new Error(`[test-evidence] incomplete report for ${report.identity.group}`)
    cases.push(...report.cases.map(item => validateCase(item, report.identity.group)))
  }
  if (cases.length === 0) throw new Error('[test-evidence] empty group evidence')
  return { schemaVersion: 1, complete: true, identities, cases }
}
