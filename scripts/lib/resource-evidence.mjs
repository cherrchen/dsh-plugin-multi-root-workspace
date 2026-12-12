/**
 * Resource governance evidence and ratchet contract.
 *
 * This module owns the executable meaning of `resource-baseline.json` and
 * `resource-ratchet.json`. It separates two questions that must never be
 * conflated:
 *
 * - the static governance gate: are tasks, budgets, anchors and authorization
 *   records internally consistent, and did a change weaken a PR-base floor?
 * - the resource evidence gate: does a concrete measurement prove the claimed
 *   task, commit/source snapshot, toolchain, platform, policy, exit status,
 *   resource metrics and lifecycle invariants?
 *
 * Missing, expired, mismatched or failed evidence is an error. A static pass is
 * never reported as dynamic resource acceptance.
 *
 * @module scripts/lib/resource-evidence
 */

import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { RESOURCE_DEFAULTS } from './resource-policy.mjs'

/** Serialized measurement report version produced by measure-resources.mjs. */
export const MEASUREMENT_VERSION = 2

const BASELINE_KINDS = new Set(['historical', 'previous-recorded', 'candidate'])
const BUDGET_KEYS = ['peakTreeRssBytes', 'relativeThreshold', 'toleranceBytes']
const INVOCATION_KEYS = ['builds', 'packs', 'buildChecks', 'packChecks', 'testGroups', 'testExecutions', 'coverageMerges', 'stages', 'reusedBuilds', 'reusedPacks']
const DEFAULT_MAX_EVIDENCE_AGE_HOURS = 168

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isInteger = value => Number.isSafeInteger(value)
const isNonNegativeInteger = value => isInteger(value) && value >= 0
const isPositiveInteger = value => isInteger(value) && value > 0
const isHex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const isCommit = value => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value)
const isText = value => typeof value === 'string' && value.trim().length > 0
const isDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))

/** Stable JSON for equality checks; object key order is not evidence. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** SHA-256 over the canonical form. The baseline anchor uses JSON.stringify order. */
export function canonicalDigest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function budgetCore(value) {
  return { peakTreeRssBytes: value.peakTreeRssBytes, relativeThreshold: value.relativeThreshold, toleranceBytes: value.toleranceBytes }
}

function budgetIssues(value, label, { authority = false } = {}) {
  const issues = []
  if (!isObject(value)) return [`${label} must be an object`]
  if (!isPositiveInteger(value.peakTreeRssBytes)) issues.push(`${label}.peakTreeRssBytes must be a positive integer`)
  if (!(typeof value.relativeThreshold === 'number' && Number.isFinite(value.relativeThreshold) && value.relativeThreshold >= 1)) issues.push(`${label}.relativeThreshold must be a number >= 1`)
  if (!isNonNegativeInteger(value.toleranceBytes)) issues.push(`${label}.toleranceBytes must be a non-negative integer`)
  if (authority) issues.push(...authorityIssues(value.authority, `${label}.authority`, { changes: ['accept', 'tighten', 'loosen'] }))
  const allowed = new Set([...BUDGET_KEYS, ...(authority ? ['authority'] : [])])
  for (const key of Object.keys(value)) if (!allowed.has(key)) issues.push(`${label}.${key} is not a budget field`)
  return issues
}

function authorityIssues(value, label, { changes }) {
  const issues = []
  if (!isObject(value)) return [`${label} must be an object`]
  if (!changes.includes(value.change)) issues.push(`${label}.change must be one of ${changes.join(', ')}`)
  if (!isText(value.approvedBy)) issues.push(`${label}.approvedBy must be a non-empty string`)
  if (!isDate(value.date)) issues.push(`${label}.date must be YYYY-MM-DD`)
  if (!isText(value.reason)) issues.push(`${label}.reason must be a non-empty string`)
  if (!Object.hasOwn(value, 'from')) issues.push(`${label}.from is required (null for a first acceptance)`)
  const allowed = new Set(['change', 'from', 'approvedBy', 'date', 'reason'])
  for (const key of Object.keys(value)) if (!allowed.has(key)) issues.push(`${label}.${key} is not an authority field`)
  return issues
}

/** Validate the baseline document shape. Returns every issue, never throws. */
export function validateBaseline(baseline, { scenarios = [] } = {}) {
  if (!isObject(baseline)) return ['resource-baseline.json must be an object']
  const issues = []
  if (baseline.version !== 1) issues.push('resource-baseline.json version must be 1')
  if (!isText(baseline.scope)) issues.push('resource-baseline.json scope must be a non-empty string')
  if (Object.hasOwn(baseline, 'acceptedBudgets') || Object.hasOwn(baseline, 'acceptanceAuthority')) {
    issues.push('accepted budgets and acceptance authority must live in resource-ratchet.json')
  }
  const baselineKeys = new Set(['version', 'scope', 'baselines', 'candidateBudgets', 'invariants', 'acceptedBudgets', 'acceptanceAuthority'])
  for (const key of Object.keys(baseline)) if (!baselineKeys.has(key)) issues.push(`resource-baseline.json.${key} is not a baseline field`)
  if (!Array.isArray(baseline.baselines) || baseline.baselines.length === 0) {
    issues.push('resource-baseline.json baselines must be a non-empty array')
  } else {
    const ids = new Set()
    for (const [index, entry] of baseline.baselines.entries()) {
      const label = `baselines[${index}]`
      if (!isObject(entry)) { issues.push(`${label} must be an object`); continue }
      const entryKeys = new Set(['id', 'kind', 'commit', 'acceptance', 'record', 'measurements'])
      for (const key of Object.keys(entry)) if (!entryKeys.has(key)) issues.push(`${label}.${key} is not a baseline record field`)
      if (!isText(entry.id)) issues.push(`${label}.id must be a non-empty string`)
      else if (ids.has(entry.id)) issues.push(`${label}.id is duplicated: ${entry.id}`)
      else ids.add(entry.id)
      if (!BASELINE_KINDS.has(entry.kind)) issues.push(`${label}.kind must be historical, previous-recorded or candidate`)
      if (!isCommit(entry.commit)) issues.push(`${label}.commit must be a 40-character lowercase SHA`)
      if (!isText(entry.acceptance)) issues.push(`${label}.acceptance must be a non-empty string`)
      if (entry.record !== undefined && !isText(entry.record)) issues.push(`${label}.record must be a non-empty string`)
      if (!isObject(entry.measurements) || Object.keys(entry.measurements).length === 0) {
        issues.push(`${label}.measurements must be a non-empty object`)
      } else {
        for (const [scenario, measurement] of Object.entries(entry.measurements)) {
          if (!isObject(measurement)) { issues.push(`${label}.measurements.${scenario} must be an object`); continue }
          const measurementKeys = new Set(['peakTreeRssBytes', 'peakAtMs', 'status', 'exitCode', 'residualProcesses'])
          for (const key of Object.keys(measurement)) if (!measurementKeys.has(key)) issues.push(`${label}.measurements.${scenario}.${key} is not a measurement field`)
          if (!isNonNegativeInteger(measurement.peakTreeRssBytes)) issues.push(`${label}.measurements.${scenario}.peakTreeRssBytes must be a non-negative integer`)
          if (measurement.peakAtMs !== undefined && !isNonNegativeInteger(measurement.peakAtMs)) issues.push(`${label}.measurements.${scenario}.peakAtMs must be a non-negative integer`)
          if (measurement.status !== undefined && !isText(measurement.status)) issues.push(`${label}.measurements.${scenario}.status must be a non-empty string`)
          if (measurement.exitCode !== undefined && !isInteger(measurement.exitCode)) issues.push(`${label}.measurements.${scenario}.exitCode must be an integer`)
          if (measurement.residualProcesses !== undefined && !isNonNegativeInteger(measurement.residualProcesses)) issues.push(`${label}.measurements.${scenario}.residualProcesses must be a non-negative integer`)
        }
      }
    }
  }
  if (!isObject(baseline.candidateBudgets)) {
    issues.push('resource-baseline.json candidateBudgets must be an object')
  } else {
    for (const [scenario, budget] of Object.entries(baseline.candidateBudgets)) {
      if (scenarios.length > 0 && !scenarios.includes(scenario)) issues.push(`candidateBudgets.${scenario} is not a registered measurement scenario`)
      issues.push(...budgetIssues(budget, `candidateBudgets.${scenario}`))
    }
  }
  const invariants = baseline.invariants
  if (!isObject(invariants)) {
    issues.push('resource-baseline.json invariants must be an object')
  } else {
    if (!isNonNegativeInteger(invariants.maxResidualProcesses)) issues.push('invariants.maxResidualProcesses must be a non-negative integer')
    if (!isNonNegativeInteger(invariants.maxBuildsPerVerify)) issues.push('invariants.maxBuildsPerVerify must be a non-negative integer')
    if (!isNonNegativeInteger(invariants.maxPacksPerVerify)) issues.push('invariants.maxPacksPerVerify must be a non-negative integer')
    if (invariants.requiredEvidenceComplete !== true) issues.push('invariants.requiredEvidenceComplete must remain true')
    if (invariants.requireExplicitBudgetAcceptance !== true) issues.push('invariants.requireExplicitBudgetAcceptance must remain true')
    if (!isPositiveInteger(invariants.maxEvidenceAgeHours)) issues.push('invariants.maxEvidenceAgeHours must be a positive integer')
  }
  return issues
}

function authorityFromIssues(value, label, coreFields = BUDGET_KEYS) {
  if (value === null) return []
  if (!isObject(value)) return [`${label}.from must be null or an object`]
  if (coreFields === BUDGET_KEYS) return budgetIssues(value, `${label}.from`)
  const issues = []
  if (!isPositiveInteger(value.peakTreeRssBytes)) issues.push(`${label}.from.peakTreeRssBytes must be a positive integer`)
  if (!isDate(value.expires)) issues.push(`${label}.from.expires must be YYYY-MM-DD`)
  return issues
}

/**
 * Validate the ratchet document and its anchors.
 *
 * @param ratchet - parsed resource-ratchet.json.
 * @param options - `{baseline, scenarios, now}`; scenarios is the set of
 *   registered measurement scenario names.
 * @returns every issue.
 */
export function validateRatchet(ratchet, { baseline, scenarios = [], now = Date.now() } = {}) {
  if (!isObject(ratchet)) return ['resource-ratchet.json must be an object']
  const issues = []
  const keys = new Set(['version', 'historicalBaselinesSha256', 'defaultResourcePolicySha256', 'acceptedBudgets', 'exceptions', 'notes'])
  for (const key of Object.keys(ratchet)) if (!keys.has(key)) issues.push(`resource-ratchet.json.${key} is not a ratchet field`)
  if (ratchet.version !== 2) issues.push('resource-ratchet.json version must be 2')
  if (!isHex64(ratchet.historicalBaselinesSha256)) issues.push('resource-ratchet.json historicalBaselinesSha256 must be a SHA-256')
  if (!isHex64(ratchet.defaultResourcePolicySha256)) issues.push('resource-ratchet.json defaultResourcePolicySha256 must be a SHA-256')
  const known = new Set(scenarios)
  if (!isObject(ratchet.acceptedBudgets)) {
    issues.push('resource-ratchet.json acceptedBudgets must be an object')
  } else {
    for (const [scenario, budget] of Object.entries(ratchet.acceptedBudgets)) {
      if (known.size > 0 && !known.has(scenario)) issues.push(`acceptedBudgets.${scenario} is not a registered measurement scenario`)
      issues.push(...budgetIssues(budget, `acceptedBudgets.${scenario}`, { authority: true }))
      if (isObject(budget) && isObject(budget.authority)) {
        if (budget.authority.change === 'accept' && budget.authority.from !== null) issues.push(`acceptedBudgets.${scenario}.authority.from must be null for a first acceptance`)
        if (budget.authority.change !== 'accept') issues.push(...authorityFromIssues(budget.authority.from, `acceptedBudgets.${scenario}.authority`))
      }
    }
  }
  if (!Array.isArray(ratchet.exceptions)) {
    issues.push('resource-ratchet.json exceptions must be an array')
  } else {
    const ids = new Set()
    for (const [index, exception] of ratchet.exceptions.entries()) {
      const label = `exceptions[${index}]`
      if (!isObject(exception)) { issues.push(`${label} must be an object`); continue }
      if (!isText(exception.id)) issues.push(`${label}.id must be a non-empty string`)
      else if (ids.has(exception.id)) issues.push(`${label}.id is duplicated: ${exception.id}`)
      else ids.add(exception.id)
      if (known.size > 0 && !known.has(exception.scenario)) issues.push(`${label}.scenario is not a registered measurement scenario`)
      if (!isPositiveInteger(exception.peakTreeRssBytes)) issues.push(`${label}.peakTreeRssBytes must be a positive integer`)
      if (!isDate(exception.expires) || Date.parse(`${exception.expires}T23:59:59Z`) < now) issues.push(`${label}.expires must be a future YYYY-MM-DD`)
      issues.push(...authorityIssues(exception.authority, `${label}.authority`, { changes: ['exception'] }))
      if (isObject(exception.authority)) {
        if (exception.authority.change === 'exception' && exception.authority.from !== null) {
          issues.push(...authorityFromIssues(exception.authority.from, `${label}.authority`, ['peakTreeRssBytes', 'expires']))
        }
      }
      const allowed = new Set(['id', 'scenario', 'peakTreeRssBytes', 'expires', 'authority'])
      for (const key of Object.keys(exception)) if (!allowed.has(key)) issues.push(`${label}.${key} is not an exception field`)
    }
  }
  if (ratchet.notes !== undefined && !isText(ratchet.notes)) issues.push('resource-ratchet.json notes must be a non-empty string')
  if (baseline) {
    if (ratchet.historicalBaselinesSha256 !== canonicalDigest(baseline.baselines.filter(item => item.kind !== 'candidate'))) {
      issues.push('historical resource baseline ratchet failed')
    }
    if (ratchet.defaultResourcePolicySha256 !== canonicalDigest(RESOURCE_DEFAULTS)) {
      issues.push('default resource policy ratchet failed')
    }
  }
  return issues
}

function looserThan(current, base) {
  return current.peakTreeRssBytes > base.peakTreeRssBytes
    || current.relativeThreshold > base.relativeThreshold
    || current.toleranceBytes > base.toleranceBytes
}

/**
 * Compare current files with the PR base. This is the independent check that a
 * PR cannot update the baseline and the ratchet together to erase a floor.
 *
 * @returns `{errors, warnings}`.
 */
export function compareWithBase({ baseline, ratchet, baseBaseline, baseRatchet, now = Date.now() }) {
  const errors = []
  const warnings = []
  if (!isObject(baseBaseline) && !isObject(baseRatchet)) return { errors, warnings }

  if (isObject(baseBaseline) && Array.isArray(baseBaseline.baselines) && Array.isArray(baseline.baselines)) {
    const baseById = new Map(baseBaseline.baselines.map(entry => [entry.id, entry]))
    const currentById = new Map(baseline.baselines.map(entry => [entry.id, entry]))
    for (const [id, entry] of baseById) {
      const current = currentById.get(id)
      if (current === undefined) {
        warnings.push(`baseline record ${id} was removed; historical records are deletion-only`)
        continue
      }
      if (canonical(current) !== canonical(entry)) {
        if (entry.kind === 'candidate') warnings.push(`candidate baseline record ${id} was updated against the PR base`)
        else errors.push(`baseline record ${id} was modified against the PR base`)
      }
    }
    for (const [id, entry] of currentById) {
      if (baseById.has(id)) continue
      if (entry.kind === 'candidate') warnings.push(`candidate baseline record ${id} is new against the PR base`)
      else errors.push(`new ${entry.kind} baseline ${id} is not allowed against the PR base`)
    }
  }

  const baseCandidates = isObject(baseBaseline?.candidateBudgets) ? baseBaseline.candidateBudgets : {}
  const currentCandidates = isObject(baseline.candidateBudgets) ? baseline.candidateBudgets : {}
  for (const [scenario, baseBudget] of Object.entries(baseCandidates)) {
    const current = currentCandidates[scenario]
    if (!isObject(current)) {
      errors.push(`candidate budget ${scenario} was removed against the PR base`)
    } else if (looserThan(current, baseBudget)) {
      errors.push(`candidate budget ${scenario} was loosened against the PR base`)
    } else if (canonical(current) !== canonical(baseBudget)) {
      warnings.push(`candidate budget ${scenario} was tightened against the PR base`)
    }
  }
  for (const scenario of Object.keys(currentCandidates)) {
    if (!Object.hasOwn(baseCandidates, scenario)) warnings.push(`candidate budget ${scenario} is new against the PR base`)
  }

  const baseInvariants = isObject(baseBaseline?.invariants) ? baseBaseline.invariants : {}
  for (const [key, baseValue] of Object.entries(baseInvariants)) {
    const current = baseline.invariants?.[key]
    if (current === undefined) errors.push(`invariant ${key} was removed against the PR base`)
    else if (typeof baseValue === 'number' && typeof current === 'number' && current > baseValue) errors.push(`invariant ${key} was weakened against the PR base`)
    else if (baseValue === true && current !== true) errors.push(`invariant ${key} was disabled against the PR base`)
  }

  if (isObject(baseRatchet)) {
    if (isHex64(baseRatchet.historicalBaselinesSha256) && baseRatchet.historicalBaselinesSha256 !== ratchet.historicalBaselinesSha256) {
      const deletionOnly = isObject(baseBaseline) && Array.isArray(baseBaseline.baselines) && Array.isArray(baseline.baselines)
        && baseBaseline.baselines.every(entry => {
          if (entry.kind === 'candidate') return true
          const current = baseline.baselines.find(item => item.id === entry.id)
          return current === undefined || canonical(current) === canonical(entry)
        })
      if (deletionOnly) warnings.push('historical baseline anchor changed after deletion-only edits')
      else errors.push('historical resource baseline anchor changed against the PR base')
    }
    if (isHex64(baseRatchet.defaultResourcePolicySha256) && baseRatchet.defaultResourcePolicySha256 !== ratchet.defaultResourcePolicySha256) {
      errors.push('default resource policy anchor changed against the PR base')
    }
  }

  const baseBudgets = isObject(baseRatchet?.acceptedBudgets) && Object.keys(baseRatchet.acceptedBudgets).length > 0
    ? baseRatchet.acceptedBudgets
    : (isObject(baseBaseline?.acceptedBudgets) ? baseBaseline.acceptedBudgets : {})
  const currentBudgets = isObject(ratchet.acceptedBudgets) ? ratchet.acceptedBudgets : {}
  for (const [scenario, currentBudget] of Object.entries(currentBudgets)) {
    const baseBudget = baseBudgets[scenario]
    const authority = isObject(currentBudget) ? currentBudget.authority : undefined
    if (!isObject(baseBudget)) {
      if (authority?.change !== 'accept' || authority.from !== null) errors.push(`accepted budget ${scenario} is new; it needs authority.change=accept and from=null`)
      else warnings.push(`accepted budget ${scenario} accepted by ${authority.approvedBy} (${authority.date})`)
      continue
    }
    if (canonical(budgetCore(currentBudget)) === canonical(budgetCore(baseBudget))) continue
    if (!isObject(authority)) {
      errors.push(`accepted budget ${scenario} changed without an authority record`)
      continue
    }
    if (canonical(authority.from) !== canonical(budgetCore(baseBudget))) errors.push(`accepted budget ${scenario}.authority.from does not match the PR base`)
    const tightened = !looserThan(currentBudget, baseBudget)
    if (tightened && authority.change !== 'tighten') errors.push(`accepted budget ${scenario} was tightened but authority.change is ${authority.change}`)
    if (!tightened && authority.change !== 'loosen') errors.push(`accepted budget ${scenario} was loosened but authority.change is ${authority.change}`)
  }
  for (const scenario of Object.keys(baseBudgets)) {
    if (!Object.hasOwn(currentBudgets, scenario)) errors.push(`accepted budget ${scenario} was removed; accepted budgets cannot be deleted`)
  }

  const baseExceptions = isObject(baseRatchet) && Array.isArray(baseRatchet.exceptions) ? baseRatchet.exceptions : []
  const currentExceptions = Array.isArray(ratchet.exceptions) ? ratchet.exceptions : []
  const baseExceptionById = new Map(baseExceptions.map(entry => [entry.id, entry]))
  for (const exception of currentExceptions) {
    const base = baseExceptionById.get(exception.id)
    if (base === undefined) {
      if (exception.authority?.from !== null) errors.push(`exception ${exception.id} is new; it needs authority.from=null`)
      continue
    }
    if (canonical(exception) === canonical(base)) continue
    if (canonical(exception.authority?.from) !== canonical({ peakTreeRssBytes: base.peakTreeRssBytes, expires: base.expires })) {
      errors.push(`exception ${exception.id}.authority.from does not match the PR base`)
    }
  }
  for (const [id, base] of baseExceptionById) {
    if (!currentExceptions.some(entry => entry.id === id)) {
      if (Date.parse(`${base.expires}T23:59:59Z`) < now) warnings.push(`expired exception ${id} was removed`)
    }
  }
  return { errors, warnings }
}

/** Compute the report statistics criterion used by both measurement and gate. */
export function summarizeSamples(samples) {
  const peaks = samples.map(sample => sample.measurement.peakTreeRssBytes).sort((left, right) => left - right)
  const middle = Math.floor(peaks.length / 2)
  const median = peaks.length % 2 === 1 ? peaks[middle] : Math.round((peaks[middle - 1] + peaks[middle]) / 2)
  const mean = Math.round(peaks.reduce((sum, value) => sum + value, 0) / peaks.length)
  return {
    count: samples.length,
    criterion: 'max',
    peakTreeRssBytes: { min: peaks[0], max: peaks[peaks.length - 1], median, mean },
    exitCodes: samples.map(sample => sample.measurement.exitCode),
    residualProcesses: { max: Math.max(...samples.map(sample => sample.measurement.residualProcesses)) },
  }
}

function reportSamples(report, errors) {
  if (isObject(report) && Array.isArray(report.samples)) {
    if (report.samples.length === 0) { errors.push('measurement report has no samples'); return [] }
    if (report.samples.length > 64) { errors.push('measurement report exceeds 64 samples'); return [] }
    return report.samples
  }
  return [report]
}

/**
 * Validate one measurement report against the current source and policy.
 *
 * @param report - single measurement or `--repeat` report.
 * @param context - expected scenario, current source/toolchain/policy and
 *   baseline invariants.
 * @returns `{errors, warnings, samples, statistics, maxPeakTreeRssBytes}`.
 */
export function validateEvidence(report, {
  scenario,
  taskIdsByScenario = new Map(),
  expectedCommit,
  currentSource,
  toolchain,
  currentPolicy,
  baseline,
  now = Date.now(),
  platform = process.platform,
  arch = process.arch,
  node = process.versions.node,
  maxEvidenceAgeHours = baseline?.invariants?.maxEvidenceAgeHours ?? DEFAULT_MAX_EVIDENCE_AGE_HOURS,
}) {
  const errors = []
  const warnings = []
  const samples = reportSamples(report, errors)
  if (samples.length === 0) return { errors, warnings, samples, statistics: null, maxPeakTreeRssBytes: null }

  if (!isObject(report) || report.version !== MEASUREMENT_VERSION) errors.push(`measurement report version must be ${MEASUREMENT_VERSION}`)
  if (report.scenario !== scenario) errors.push(`measurement scenario ${JSON.stringify(report.scenario)} does not match ${JSON.stringify(scenario)}`)
  if (!isText(report.taskId) || !(taskIdsByScenario.get(scenario) ?? new Set()).has(report.taskId)) errors.push(`measurement task ${JSON.stringify(report.taskId)} is not registered for ${scenario}`)
  if (samples.length > 1) {
    if (!isObject(report.statistics)) errors.push('repeat report is missing statistics')
    if (report.statistics?.criterion !== 'max') errors.push('repeat report statistics.criterion must be max')
  }
  const expectedTaskId = report.taskId
  const maxAgeMs = maxEvidenceAgeHours * 60 * 60 * 1000
  let previousIdentity
  let previousPolicy
  let previousHost

  for (const [index, sample] of samples.entries()) {
    const label = samples.length > 1 ? `samples[${index}]` : 'measurement'
    if (!isObject(sample)) { errors.push(`${label} must be an object`); continue }
    if (sample.version !== MEASUREMENT_VERSION) errors.push(`${label}.version must be ${MEASUREMENT_VERSION}`)
    if (sample.scenario !== scenario) errors.push(`${label}.scenario must be ${scenario}`)
    if (sample.taskId !== expectedTaskId) errors.push(`${label}.taskId must be ${expectedTaskId}`)
    if (samples.length > 1 && sample.iteration !== index) errors.push(`${label}.iteration must be ${index}`)
    if (samples.length === 1 && !isNonNegativeInteger(sample.iteration)) errors.push(`${label}.iteration must be a non-negative integer`)

    const at = typeof sample.at === 'string' ? Date.parse(sample.at) : Number.NaN
    if (Number.isNaN(at)) errors.push(`${label}.at must be an ISO timestamp`)
    else {
      const age = now - at
      if (age < -5 * 60 * 1000) errors.push(`${label}.at is in the future`)
      else if (age > maxAgeMs) errors.push(`${label}.at is older than ${maxEvidenceAgeHours}h`)
    }

    if (!isObject(sample.host)) errors.push(`${label}.host must be an object`)
    else {
      if (sample.host.platform !== platform) errors.push(`${label}.host.platform does not match ${platform}`)
      if (sample.host.arch !== arch) errors.push(`${label}.host.arch does not match ${arch}`)
      if (sample.host.node !== node) errors.push(`${label}.host.node does not match ${node}`)
      if (!isPositiveInteger(sample.host.cpus)) errors.push(`${label}.host.cpus must be a positive integer`)
      if (!isPositiveInteger(sample.host.totalMemoryBytes)) errors.push(`${label}.host.totalMemoryBytes must be a positive integer`)
    }

    const identity = sample.identity
    if (!isObject(identity)) errors.push(`${label}.identity must be an object`)
    else {
      if (!isCommit(identity.commit)) errors.push(`${label}.identity.commit must be a 40-character SHA`)
      else if (identity.commit !== expectedCommit) errors.push(`${label}.identity.commit does not match the evaluated commit`)
      if (!isCommit(identity.tree)) errors.push(`${label}.identity.tree must be a 40-character SHA`)
      else if (currentSource?.complete === true && identity.tree !== currentSource.tree) errors.push(`${label}.identity.tree does not match the current source tree`)
      if (identity.sourceDigest === null || !isHex64(identity.sourceDigest)) errors.push(`${label}.identity.sourceDigest must be a SHA-256`)
      else if (currentSource?.complete !== true) errors.push(`${label}.identity.sourceDigest cannot be verified: current source snapshot is unavailable`)
      else if (identity.sourceDigest !== currentSource.sourceDigest) errors.push(`${label}.identity.sourceDigest does not match the current source snapshot`)
      if (identity.stable !== true) errors.push(`${label}.identity.stable must be true (source changed during measurement)`)
      if (identity.lockfileSha256 !== toolchain.lockfileSha256) errors.push(`${label}.identity.lockfileSha256 does not match the current lockfile`)
      if (identity.compiler !== toolchain.compiler) errors.push(`${label}.identity.compiler does not match the installed TypeScript`)
      if (identity.node !== node) errors.push(`${label}.identity.node does not match ${node}`)
      if (identity.pnpm !== null && typeof identity.pnpm !== 'string') errors.push(`${label}.identity.pnpm must be a string or null`)
    }

    if (canonical(sample.policy) !== canonical(currentPolicy)) errors.push(`${label}.policy does not match the current resource policy`)
    if (!['cold', 'warm', 'current'].includes(sample.state)) errors.push(`${label}.state must be cold, warm or current`)
    if (scenario.includes('cold') && sample.state !== 'cold') errors.push(`${label}.state must be cold for ${scenario}`)
    if (scenario.includes('incremental') && sample.state !== 'warm') errors.push(`${label}.state must be warm for ${scenario}`)

    const method = sample.measurementMethod
    if (!isObject(method)) errors.push(`${label}.measurementMethod must be an object`)
    else {
      if (method.treeRss !== 'sampled') errors.push(`${label}.measurementMethod.treeRss must be sampled`)
      if (!isPositiveInteger(method.intervalMs) || method.intervalMs > 5000) errors.push(`${label}.measurementMethod.intervalMs must be a positive integer <= 5000`)
      if (method.sharedPagesMayBeDoubleCounted !== true) errors.push(`${label}.measurementMethod.sharedPagesMayBeDoubleCounted must be true`)
      if (method.internalMetrics !== 'node-exit-hook-when-available') errors.push(`${label}.measurementMethod.internalMetrics must be node-exit-hook-when-available`)
    }

    const measurement = sample.measurement
    if (!isObject(measurement)) {
      errors.push(`${label}.measurement must be an object`)
    } else {
      if (!isNonNegativeInteger(measurement.wallMs)) errors.push(`${label}.measurement.wallMs must be a non-negative integer`)
      if (measurement.exitCode !== 0) errors.push(`${label}.measurement.exitCode must be 0, got ${JSON.stringify(measurement.exitCode)}`)
      if (!isPositiveInteger(measurement.peakTreeRssBytes)) errors.push(`${label}.measurement.peakTreeRssBytes must be a positive integer`)
      if (!isNonNegativeInteger(measurement.peakProcessRssBytes)) errors.push(`${label}.measurement.peakProcessRssBytes must be a non-negative integer`)
      else if (isPositiveInteger(measurement.peakTreeRssBytes) && measurement.peakProcessRssBytes > measurement.peakTreeRssBytes) errors.push(`${label}.measurement.peakProcessRssBytes exceeds peakTreeRssBytes`)
      if (!isPositiveInteger(measurement.samples)) errors.push(`${label}.measurement.samples must be a positive integer`)
      if (!Array.isArray(measurement.cleanedProcesses)) errors.push(`${label}.measurement.cleanedProcesses must be an array`)
      if (!isNonNegativeInteger(measurement.residualProcesses)) errors.push(`${label}.measurement.residualProcesses must be a non-negative integer`)
      else if (measurement.residualProcesses > baseline.invariants.maxResidualProcesses) errors.push(`${label} leaves ${measurement.residualProcesses} residual processes (max ${baseline.invariants.maxResidualProcesses})`)
      if (measurement.peakAtMs !== null && !isNonNegativeInteger(measurement.peakAtMs)) errors.push(`${label}.measurement.peakAtMs must be null or a non-negative integer`)
      if (measurement.childProcessCount !== null && !isNonNegativeInteger(measurement.childProcessCount)) errors.push(`${label}.measurement.childProcessCount must be null or a non-negative integer`)
      if (measurement.cpuMs !== null && !(typeof measurement.cpuMs === 'number' && Number.isFinite(measurement.cpuMs) && measurement.cpuMs >= 0)) errors.push(`${label}.measurement.cpuMs must be null or a non-negative number`)
      if (!isObject(measurement.internal)) errors.push(`${label}.measurement.internal must be an object`)
      else if (typeof measurement.internal.available !== 'boolean') errors.push(`${label}.measurement.internal.available must be boolean`)
      if (baseline.invariants.requiredEvidenceComplete === true && !Array.isArray(measurement.cleanedProcesses)) errors.push(`${label}: lifecycle evidence is incomplete`)
    }

    const invocations = sample.invocations
    if (!isObject(invocations)) errors.push(`${label}.invocations must be an object`)
    else {
      for (const key of INVOCATION_KEYS) if (!isNonNegativeInteger(invocations[key])) errors.push(`${label}.invocations.${key} must be a non-negative integer`)
      if (scenario === 'verify') {
        if (isNonNegativeInteger(invocations.builds) && invocations.builds > baseline.invariants.maxBuildsPerVerify) errors.push(`${label}: ${invocations.builds} builds exceed maxBuildsPerVerify ${baseline.invariants.maxBuildsPerVerify}`)
        if (isNonNegativeInteger(invocations.packs) && invocations.packs > baseline.invariants.maxPacksPerVerify) errors.push(`${label}: ${invocations.packs} packs exceed maxPacksPerVerify ${baseline.invariants.maxPacksPerVerify}`)
        if (isNonNegativeInteger(invocations.buildChecks) && invocations.buildChecks < 1) errors.push(`${label}: verify never consulted the build artifact`)
        if (isNonNegativeInteger(invocations.packChecks) && invocations.packChecks < 1) errors.push(`${label}: verify never consulted the packed artifact`)
        if (isNonNegativeInteger(invocations.testGroups) && invocations.testGroups < 1) errors.push(`${label}: verify ran no test group`)
      }
      if (scenario === 'pack' && isNonNegativeInteger(invocations.packChecks) && invocations.packChecks < 1) errors.push(`${label}: pack never consulted the packed artifact`)
      if (scenario === 'build-cold' && isNonNegativeInteger(invocations.builds) && invocations.builds < 1) errors.push(`${label}: build-cold recorded no actual build`)
      if (scenario === 'build-incremental' && isNonNegativeInteger(invocations.buildChecks) && invocations.buildChecks < 1) errors.push(`${label}: build-incremental never consulted the build artifact`)
    }

    const artifacts = sample.artifacts
    if (!isObject(artifacts)) errors.push(`${label}.artifacts must be an object`)
    else {
      if (!isText(artifacts.buildKey)) errors.push(`${label}.artifacts.buildKey must be a non-empty string`)
      if (!isText(artifacts.libDigest)) errors.push(`${label}.artifacts.libDigest must be a non-empty string`)
      if (!isNonNegativeInteger(artifacts.libBytes)) errors.push(`${label}.artifacts.libBytes must be a non-negative integer`)
      if (!isNonNegativeInteger(artifacts.temporaryBytes)) errors.push(`${label}.artifacts.temporaryBytes must be a non-negative integer`)
      if (artifacts.tarballSha256 !== undefined && !isHex64(artifacts.tarballSha256)) errors.push(`${label}.artifacts.tarballSha256 must be a SHA-256`)
      if (artifacts.tarballBytes !== undefined && !isPositiveInteger(artifacts.tarballBytes)) errors.push(`${label}.artifacts.tarballBytes must be a positive integer`)
    }
    if ((scenario === 'verify' || scenario === 'pack' || scenario === 'smoke-packed') && !isHex64(artifacts?.tarballSha256)) {
      errors.push(`${label}: ${scenario} evidence is missing the packed tarball identity`)
    }
    if (scenario === 'verify' && !isPositiveInteger(artifacts?.tarballBytes)) errors.push(`${label}: verify evidence is missing tarballBytes`)
    if (scenario === 'coverage' && !isObject(sample.coverage)) {
      errors.push(`${label}: ${scenario} evidence is missing coverage totals`)
    }

    if (previousIdentity !== undefined && canonical(sample.identity) !== canonical(previousIdentity)) errors.push(`${label}.identity differs from earlier samples`)
    if (previousPolicy !== undefined && canonical(sample.policy) !== canonical(previousPolicy)) errors.push(`${label}.policy differs from earlier samples`)
    if (previousHost !== undefined && canonical(sample.host) !== canonical(previousHost)) errors.push(`${label}.host differs from earlier samples`)
    previousIdentity = sample.identity
    previousPolicy = sample.policy
    previousHost = sample.host
  }

  if (samples.length > 1 && samples.every(sample => isObject(sample.measurement) && isPositiveInteger(sample.measurement.peakTreeRssBytes))) {
    const statistics = summarizeSamples(samples)
    if (report.statistics?.count !== statistics.count) errors.push('repeat report statistics.count does not match samples')
    for (const key of ['min', 'max', 'median']) {
      if (report.statistics?.peakTreeRssBytes?.[key] !== statistics.peakTreeRssBytes[key]) errors.push(`repeat report statistics.peakTreeRssBytes.${key} does not match samples`)
    }
    if (report.statistics?.criterion !== statistics.criterion) errors.push('repeat report statistics criterion does not match samples')
    return { errors, warnings, samples, statistics, maxPeakTreeRssBytes: statistics.peakTreeRssBytes.max }
  }
  const statistics = samples.every(sample => isObject(sample.measurement) && isPositiveInteger(sample.measurement.peakTreeRssBytes))
    ? summarizeSamples(samples)
    : null
  return { errors, warnings, samples, statistics, maxPeakTreeRssBytes: statistics?.peakTreeRssBytes.max ?? null }
}

/**
 * Apply accepted, candidate and exception budgets to the worst measured peak.
 * @returns `{errors, warnings, accepted, candidate, exception}`.
 */
export function evaluateBudgets({ scenario, peakTreeRssBytes, baseline, ratchet, now = Date.now() }) {
  const errors = []
  const warnings = []
  const accepted = ratchet.acceptedBudgets?.[scenario]
  const candidate = baseline.candidateBudgets?.[scenario]
  if (!isObject(accepted) && !isObject(candidate)) errors.push(`no accepted or candidate budget exists for ${scenario}`)
  const previous = baseline.baselines.find(entry => entry.id === 'previous-7bf5331')?.measurements?.[scenario]?.peakTreeRssBytes
  const overruns = []
  const check = (budget, kind) => {
    if (!isObject(budget)) return
    if (peakTreeRssBytes > budget.peakTreeRssBytes) overruns.push(`${kind} ceiling exceeded: ${peakTreeRssBytes} > ${budget.peakTreeRssBytes}`)
    if (typeof budget.relativeThreshold === 'number' && isNonNegativeInteger(previous)) {
      const ceiling = previous * budget.relativeThreshold + (budget.toleranceBytes ?? 0)
      if (peakTreeRssBytes > ceiling) overruns.push(`${kind} relative threshold exceeded: ${peakTreeRssBytes} > ${Math.round(ceiling)}`)
    }
  }
  check(accepted, 'accepted')
  check(candidate, 'candidate')
  const exception = (ratchet.exceptions ?? []).find(entry => entry.scenario === scenario
    && entry.peakTreeRssBytes >= peakTreeRssBytes
    && Date.parse(`${entry.expires}T23:59:59Z`) >= now)
  if (overruns.length > 0) {
    if (exception !== undefined) {
      warnings.push(`authorized exception ${exception.id} covers ${peakTreeRssBytes} bytes (${exception.authority.approvedBy}, expires ${exception.expires})`)
    } else {
      errors.push(...overruns)
    }
  }
  if (!isObject(accepted) && isObject(candidate)) warnings.push('no accepted budget; measurement is checked against the diagnostic candidate budget only')
  return { errors, warnings, accepted: accepted ?? null, candidate: candidate ?? null, exception: exception ?? null }
}

/**
 * Read a bounded JSON document without allocating the configured cap.
 * The read is exact-sized after `fstat`, and truncation or growth during the
 * read is a cache miss/evidence error rather than a partial parse.
 */
export function readBoundedJson(file, maxBytes) {
  const descriptor = openSync(file, 'r')
  try {
    const stats = fstatSync(descriptor)
    if (!stats.isFile()) throw new Error('not a regular file')
    if (stats.size <= 0) throw new Error('empty file')
    if (stats.size > maxBytes) throw new Error(`file is ${stats.size} bytes, exceeds ${maxBytes} bytes`)
    const bytes = Buffer.alloc(stats.size)
    let offset = 0
    while (offset < stats.size) {
      const read = readSync(descriptor, bytes, offset, stats.size - offset, offset)
      if (read === 0) throw new Error('file was truncated while reading')
      offset += read
    }
    if (readSync(descriptor, Buffer.alloc(1), 0, 1, stats.size) === 1) throw new Error('file grew while reading')
    return JSON.parse(bytes.toString('utf8'))
  } finally {
    closeSync(descriptor)
  }
}
