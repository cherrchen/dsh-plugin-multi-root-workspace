/**
 * Coverage denominator policy and audit.
 *
 * The coverage map classifies every production source file against the
 * global/security denominators. This module owns the separate, exact static
 * exclusion policy applied when Vitest serializes Istanbul coverage: files
 * outside the Vitest V8 process, vendored upstream reviewer sources, and the
 * inactive Auto Review generation for the current development pin.
 *
 * There are no temporary coverage exemptions. `auditCoverageDenominator`
 * verifies the merged coverage JSON accounts for every production file as
 * either required (and present, including zero-hit files) or statically
 * excluded, rejects stale/extra records, and fails if a waiver entry appears.
 *
 * @module scripts/lib/coverage-denominator
 */

import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AUTO_REVIEW_CONTRACT_DATA } from './auto-review-development.mjs'
import { analyzeCoverageMap } from './coverage-map.mjs'
import { matchesGlob } from './coverage-glob.mjs'
import { readCoverageRecords } from './coverage-records.mjs'
import { COVERAGE_METRICS, COVERAGE_THRESHOLDS } from './coverage-thresholds.mjs'
import { readBounded } from './bounded-read.mjs'

const DEFAULT_ROOT = resolve(dirname(dirname(dirname(fileURLToPath(import.meta.url)))))
const MAX_JSON_BYTES = 1024 * 1024

/** Standalone process/runner entries executed outside the Vitest V8 process. */
export const STANDALONE_PROCESS_ENTRIES = Object.freeze([
  'src/windows-runner.ts',
  'src/windows-deny.ts',
  'packages/execution/src/windows-runner.ts',
  'src/remote/broker/main.ts',
])

/** Verbatim upstream Auto Review reviewer sources vendored for both baselines. */
export const VENDORED_REVIEWER_SOURCES = Object.freeze([
  'src/auto-review/legacy/upstream.ts',
  'src/auto-review/current/upstream.ts',
])

/** Stable rationale text for each exclusion class. */
export const COVERAGE_EXCLUSION_REASONS = Object.freeze({
  typeOnly: 'Type-only declaration surface has no executable statements to instrument.',
  standaloneProcess: 'Standalone process/runner entrypoint executed by packed e2e, smoke, or Windows lanes outside the Vitest V8 process.',
  vendoredReviewer: 'Vendored upstream Auto Review reviewer source is not plugin-owned coverage; the active baseline has a separate built-artifact differential contract.',
})

/** Temporary exemptions are forbidden; the file may exist only as an empty array. */
export const COVERAGE_WAIVER_FILE = 'scripts/engineering/coverage-waivers.json'

/**
 * Vitest coverage excludes for the inactive Auto Review generation.
 * The current development pin's baseline is the only generation collected.
 * @param pin - the exact `@deepseek-ai/dsh` development pin.
 * @returns glob patterns for the inactive generation.
 */
export function inactiveAutoReviewCoverageExclude(pin) {
  const activeBaseline = AUTO_REVIEW_CONTRACT_DATA.baselineOf(pin)
  return [
    ...(activeBaseline === '0.2.1' ? [] : ['src/auto-review/legacy/**']),
    ...(activeBaseline === '0.2.2' ? [] : ['src/auto-review/current/**']),
  ]
}

/** Exact standalone process entries excluded from Vitest coverage. */
export function standaloneCoverageExclusions() {
  return [...STANDALONE_PROCESS_ENTRIES]
}

function inactiveAutoReviewReason(activeBaseline, pattern) {
  return `Inactive Auto Review generation (${pattern}) for development baseline ${activeBaseline ?? 'unresolved'}; the coverage lane collects only the active generation.`
}

/**
 * Build the complete static Vitest coverage exclusion policy.
 * @param pin - the exact `@deepseek-ai/dsh` development pin.
 * @returns the ordered exclude patterns, exact paths, rules and reasons.
 */
export function coverageExclusions(pin) {
  const activeBaseline = AUTO_REVIEW_CONTRACT_DATA.baselineOf(pin)
  const inactivePatterns = inactiveAutoReviewCoverageExclude(pin)
  const rules = [
    {
      id: 'type-only',
      kind: 'glob',
      pattern: 'src/**/*.d.ts',
      production: false,
      reason: COVERAGE_EXCLUSION_REASONS.typeOnly,
    },
    ...VENDORED_REVIEWER_SOURCES.map(path => ({
      id: 'vendored-reviewer',
      kind: 'path',
      path,
      production: true,
      reason: COVERAGE_EXCLUSION_REASONS.vendoredReviewer,
    })),
    ...inactivePatterns.map(pattern => ({
      id: 'inactive-auto-review',
      kind: 'glob',
      pattern,
      production: true,
      reason: inactiveAutoReviewReason(activeBaseline, pattern),
    })),
    ...STANDALONE_PROCESS_ENTRIES.map(path => ({
      id: 'standalone-process-entry',
      kind: 'path',
      path,
      production: true,
      reason: COVERAGE_EXCLUSION_REASONS.standaloneProcess,
    })),
  ]
  const patterns = rules.map(rule => (rule.kind === 'path' ? rule.path : rule.pattern))
  const paths = rules.filter(rule => rule.kind === 'path').map(rule => rule.path)
  const reasons = Object.fromEntries(rules.map(rule => [
    rule.kind === 'path' ? rule.path : rule.pattern,
    rule.reason,
  ]))
  return { pin, activeBaseline, paths, patterns, inactivePatterns, rules, reasons }
}

function readPin(root) {
  try {
    const manifest = JSON.parse(readBounded(join(root, 'package.json'), MAX_JSON_BYTES).toString('utf8'))
    return manifest?.devDependencies?.['@deepseek-ai/dsh']
  } catch {
    return undefined
  }
}

function relativePath(root, file) {
  return relative(root, resolve(root, file)).split(sep).join('/')
}

function recordHasHits(record) {
  for (const field of ['s', 'f']) {
    const counts = record?.[field]
    if (counts !== null && typeof counts === 'object') {
      for (const count of Object.values(counts)) {
        if (typeof count === 'number' && count > 0) return true
      }
    }
  }
  const branches = record?.b
  if (branches !== null && typeof branches === 'object') {
    for (const counts of Object.values(branches)) {
      if (!Array.isArray(counts)) continue
      for (const count of counts) {
        if (typeof count === 'number' && count > 0) return true
      }
    }
  }
  return false
}

function expectedExclusions(analysis, policy) {
  const mapFiles = new Set(analysis.files)
  const reasons = new Map()
  const ruleIds = new Map()
  const stale = []
  for (const rule of policy.rules) {
    if (!rule.production) continue
    const matched = rule.kind === 'path'
      ? (mapFiles.has(rule.path) ? [rule.path] : [])
      : analysis.files.filter(file => matchesGlob(file, rule.pattern))
    if (matched.length === 0) {
      stale.push(rule.kind === 'path' ? rule.path : rule.pattern)
      continue
    }
    for (const file of matched) {
      if (!reasons.has(file)) reasons.set(file, new Set())
      reasons.get(file).add(rule.reason)
      if (!ruleIds.has(file)) ruleIds.set(file, new Set())
      ruleIds.get(file).add(rule.id)
    }
  }
  const paths = [...reasons.keys()].sort()
  const entries = paths.map(path => ({
    path,
    ruleIds: [...ruleIds.get(path)].sort(),
    reasons: [...reasons.get(path)].sort(),
  }))
  return { paths, entries, stale }
}

function auditThresholds(thresholds, analysis, failures) {
  if (thresholds === null || typeof thresholds !== 'object' || Array.isArray(thresholds)) {
    failures.push('coverage thresholds must be an object')
    return
  }
  const checkMetrics = (scope, value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      failures.push(`coverage threshold ${scope} must be an object`)
      return
    }
    for (const metric of COVERAGE_METRICS) {
      const threshold = value[metric]
      if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
        failures.push(`coverage threshold ${scope}.${metric} must be a finite percentage`)
      }
    }
  }
  checkMetrics('global', thresholds)
  const thresholdGlobs = Object.keys(thresholds).filter(key => !COVERAGE_METRICS.includes(key))
  for (const glob of thresholdGlobs) checkMetrics(glob, thresholds[glob])
  const mapGlobs = analysis.groups
    .filter(group => group.name !== 'global' && group.name !== 'inherited')
    .map(group => group.glob)
  const thresholdSet = new Set(thresholdGlobs)
  for (const glob of thresholdGlobs) {
    if (!mapGlobs.includes(glob)) failures.push(`coverage threshold glob has no coverage map security group: ${glob}`)
  }
  for (const glob of mapGlobs) {
    if (!thresholdSet.has(glob)) failures.push(`coverage map security group is not thresholded: ${glob}`)
  }
}

function auditWaivers(root, failures) {
  const file = join(root, COVERAGE_WAIVER_FILE)
  if (!existsSync(file)) return { file: COVERAGE_WAIVER_FILE, exists: false, entries: [] }
  let parsed
  try {
    parsed = JSON.parse(readBounded(file, MAX_JSON_BYTES).toString('utf8'))
  } catch {
    failures.push(`coverage waiver file is unreadable or malformed: ${COVERAGE_WAIVER_FILE}`)
    return { file: COVERAGE_WAIVER_FILE, exists: true, entries: [] }
  }
  if (!Array.isArray(parsed)) {
    failures.push(`coverage waiver file must be a JSON array: ${COVERAGE_WAIVER_FILE}`)
    return { file: COVERAGE_WAIVER_FILE, exists: true, entries: [] }
  }
  if (parsed.length > 0) {
    failures.push(`temporary coverage exemptions must remain zero: ${COVERAGE_WAIVER_FILE} contains ${parsed.length} entr${parsed.length === 1 ? 'y' : 'ies'}`)
  }
  return { file: COVERAGE_WAIVER_FILE, exists: true, entries: parsed }
}

/**
 * Audit the merged coverage denominator against the current production map.
 * @param options - root, merged coverage file, optional pin/rules/thresholds.
 * @returns the denominator partition, reported exclusions and failures.
 */
export async function auditCoverageDenominator({
  root = DEFAULT_ROOT,
  coverageFile,
  pin,
  thresholds = COVERAGE_THRESHOLDS,
  rules,
} = {}) {
  root = resolve(root)
  const resolvedPin = pin ?? readPin(root)
  const policy = coverageExclusions(resolvedPin)
  const analysis = analyzeCoverageMap({ root, ...(rules === undefined ? {} : { rules }) })
  const failures = []
  for (const issue of analysis.issues) failures.push(`coverage map classification: ${issue}`)

  const expected = expectedExclusions(analysis, policy)
  for (const stale of expected.stale) {
    failures.push(`stale coverage exclusion refers to no current production file: ${stale}`)
  }
  auditThresholds(thresholds, analysis, failures)
  const waivers = auditWaivers(root, failures)

  const absoluteCoverageFile = coverageFile === undefined
    ? join(root, 'coverage', 'coverage-final.json')
    : (isAbsolute(coverageFile) ? coverageFile : resolve(root, coverageFile))

  const coverage = new Map()
  const coverageFileExists = existsSync(absoluteCoverageFile)
  let coverageReadable = coverageFileExists
  if (coverageFileExists) {
    try {
      for await (const [key, record] of readCoverageRecords(absoluteCoverageFile)) {
        const file = relativePath(root, key)
        if (coverage.has(file)) failures.push(`duplicate merged coverage record: ${file}`)
        coverage.set(file, recordHasHits(record))
      }
    } catch (error) {
      coverageReadable = false
      failures.push(`merged coverage file unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }
  } else {
    failures.push(`merged coverage file not found: ${absoluteCoverageFile}`)
  }

  const mapFiles = analysis.files
  const mapSet = new Set(mapFiles)
  const expectedSet = new Set(expected.paths)
  const required = mapFiles.filter(file => !expectedSet.has(file))
  const missing = required.filter(file => !coverage.has(file))
  const extra = [...coverage.keys()].filter(file => !mapSet.has(file)).sort()
  const coveredInMap = required.filter(file => coverage.has(file))
  const excludedPresent = expected.paths.filter(file => coverage.has(file))
  const zeroHit = required.filter(file => coverage.has(file) && !coverage.get(file))
  const unaccounted = mapFiles.filter(file => !expectedSet.has(file) && !coverage.has(file))

  if (required.length + expected.paths.length !== mapFiles.length) {
    failures.push('coverage denominator partition does not cover every production file')
  }
  if (coverageReadable) {
    for (const file of missing) failures.push(`missing required production file in merged coverage: ${file}`)
    for (const file of extra) failures.push(`stale merged coverage record is not a current production file: ${file}`)
  }

  const counts = {
    total: mapFiles.length,
    required: required.length,
    covered: coveredInMap.length,
    zeroHit: zeroHit.length,
    excluded: expected.paths.length,
    unaccounted: unaccounted.length,
    extra: extra.length,
    excludedPresent: excludedPresent.length,
    coverageRecords: coverage.size,
  }

  return {
    ok: failures.length === 0,
    root,
    coverageFile: absoluteCoverageFile,
    pin: resolvedPin,
    activeBaseline: policy.activeBaseline,
    counts,
    files: {
      map: mapFiles,
      required,
      excluded: expected.paths,
      covered: coveredInMap,
      missing,
      unaccounted,
      extra,
      excludedPresent,
      zeroHit,
      staleExclusions: expected.stale,
    },
    exclusions: {
      policy,
      entries: expected.entries,
    },
    waivers,
    failures,
  }
}
