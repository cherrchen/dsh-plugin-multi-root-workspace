#!/usr/bin/env node
/** Resource baseline regression gate. Candidate budgets never become accepted implicitly. */
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { resolveResourcePolicy, policySummary } from './lib/resource-policy.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const baseline = JSON.parse(readFileSync(join(ROOT, 'scripts/engineering/resource-baseline.json'), 'utf8'))
const args = process.argv.slice(2)
const index = args.indexOf('--measurement')
const measurement = index < 0 ? undefined : JSON.parse(readFileSync(args[index + 1], 'utf8'))
const errors = []
const warnings = []
const ratchet = JSON.parse(readFileSync(join(ROOT, 'scripts/engineering/resource-ratchet.json'), 'utf8'))
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
if (digest(baseline.baselines.filter(item => item.kind !== 'candidate')) !== ratchet.historicalBaselinesSha256) errors.push('historical resource baseline ratchet failed')
const { RESOURCE_DEFAULTS } = await import('./lib/resource-policy.mjs')
if (digest(RESOURCE_DEFAULTS) !== ratchet.defaultResourcePolicySha256) errors.push('default resource policy ratchet failed')
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
const scenarioIndex = args.indexOf('--scenario')
const scenario = scenarioIndex < 0 ? undefined : args[scenarioIndex + 1]
if (scenarioIndex >= 0 && scenario === undefined) errors.push('--scenario needs a value')
const candidate = scenario && baseline.candidateBudgets[scenario]
if (scenario && !candidate) errors.push(`no candidate budget for ${scenario}`)
if (measurement) {
  if (measurement.host?.platform !== process.platform || measurement.host?.arch !== process.arch) errors.push('measurement platform identity mismatch')
  if (measurement.policy && policySummary(measurement.policy) !== policySummary(resolveResourcePolicy())) warnings.push('measurement policy differs from current policy')
  const peak = measurement.measurement?.peakTreeRssBytes
  if (candidate && peak !== undefined) {
    if (peak > candidate.peakTreeRssBytes) errors.push(`${scenario} exceeds candidate ceiling: ${peak} > ${candidate.peakTreeRssBytes}`)
    const previous = baseline.baselines.find(item => item.id === 'previous-7bf5331')?.measurements[scenario]?.peakTreeRssBytes
    if (previous !== undefined && peak > previous * candidate.relativeThreshold + candidate.toleranceBytes) errors.push(`${scenario} regresses beyond candidate relative threshold`)
  }
  const residual = measurement.measurement?.residualProcesses
  if (residual !== undefined && residual > baseline.invariants.maxResidualProcesses) errors.push(`resource lifecycle invariant failed: ${residual} residual processes`)
}
for (const [name, budget] of Object.entries(baseline.acceptedBudgets)) {
  const ceiling = budget.peakTreeRssBytes
  if (measurement && (scenario === name || measurement.scenario === name) && measurement.measurement?.peakTreeRssBytes > ceiling) errors.push(`${name} exceeds accepted ceiling`)
}
for (const item of baseline.baselines) {
  if (item.kind === 'candidate' && item.commit !== sha) warnings.push(`candidate baseline commit ${item.commit} differs from HEAD ${sha}`)
}
if (args.includes('--json')) console.log(JSON.stringify({ commit: sha, scenario, errors, warnings }, null, 2))
else {
  for (const warning of warnings) console.warn(`[resources] warning ${warning}`)
  for (const error of errors) console.error(`[resources] error ${error}`)
  console.log(`[resources] ${errors.length ? 'FAIL' : 'PASS'} (candidate budgets are diagnostic until maintainer acceptance)`)
}
process.exitCode = errors.length ? 1 : 0
