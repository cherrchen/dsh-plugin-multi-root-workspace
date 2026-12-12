#!/usr/bin/env node
/**
 * Resource governance gate.
 *
 * Without measurement evidence this is the STATIC governance gate: task and
 * budget consistency, deletion-only anchors, accepted-budget authority and an
 * optional PR-base ratchet comparison. It never claims dynamic acceptance.
 *
 * With `--scenario` and `--measurement` it is the RESOURCE EVIDENCE gate and
 * validates the report's scenario/task, commit and source snapshot, toolchain,
 * platform, policy, exit status, metrics, lifecycle invariants, repeat
 * statistics and budget ceilings.
 *
 * @module scripts/check-resource-baseline
 */

import { readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'
import { sourceIdentity, toolchainIdentity } from './lib/source-identity.mjs'
import {
  compareWithBase, evaluateBudgets, readBoundedJson, validateBaseline, validateEvidence, validateRatchet,
} from './lib/resource-evidence.mjs'
import { resolveMeasurementScenario } from './lib/engineering-tasks.mjs'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const NON_EVIDENCE_SCENARIOS = new Set(['manual', 'self', 'interactive', 'benchmark', 'resources'])

function usage(message) {
  if (message) console.error(`[resources] ${message}`)
  console.error('[resources] usage: check-resource-baseline.mjs [--root <dir>] [--static] [--base <git-ref>] [--scenario <name> --measurement <file>] [--commit <sha>] [--json]')
  process.exit(2)
}

function parse(argv) {
  const options = { root: REPO_ROOT, static: false, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--') continue
    if (argument === '--static') options.static = true
    else if (argument === '--json') options.json = true
    else if (['--root', '--base', '--scenario', '--measurement', '--commit'].includes(argument)) {
      const value = argv[++index]
      if (!value || value.startsWith('--')) usage(`${argument} needs a value`)
      options[argument.slice(2)] = value
    } else usage(`unknown argument ${argument}`)
  }
  if (options.static && options.measurement !== undefined) usage('--static cannot be combined with --measurement')
  if (options.scenario !== undefined && options.measurement === undefined) usage('--scenario requires --measurement')
  if (options.measurement !== undefined && options.scenario === undefined) usage('--measurement requires --scenario')
  if (options.commit !== undefined && !/^[a-f0-9]{40}$/u.test(options.commit)) usage('--commit must be a 40-character lowercase SHA')
  return options
}

function loadJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function readBaseJson(root, ref, file) {
  const repoPath = relative(root, file).split('\\').join('/')
  try {
    return JSON.parse(execFileSync('git', ['show', `${ref}:${repoPath}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
  } catch {
    try {
      execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    } catch {
      throw new Error(`base ref ${JSON.stringify(ref)} is not a commit in this repository`)
    }
    return undefined
  }
}

const options = parse(process.argv.slice(2))
const root = options.root
const baselinePath = join(root, 'scripts/engineering/resource-baseline.json')
const ratchetPath = join(root, 'scripts/engineering/resource-ratchet.json')
const registryPath = join(root, 'scripts/engineering/task-registry.json')
const baseline = loadJson(baselinePath)
const ratchet = loadJson(ratchetPath)
const registry = loadJson(registryPath)
const errors = []
const warnings = []

const taskIdsByScenario = new Map()
for (const task of registry.tasks) {
  if (typeof task.measurement !== 'string' || NON_EVIDENCE_SCENARIOS.has(task.measurement)) continue
  const ids = taskIdsByScenario.get(task.measurement) ?? new Set()
  ids.add(task.id)
  taskIdsByScenario.set(task.measurement, ids)
}
const scenarios = [...taskIdsByScenario.keys()]
const policy = resolveResourcePolicy()
let currentHead = ''
try {
  currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
} catch { /* source archive without git */ }

errors.push(...validateBaseline(baseline, { scenarios }))
errors.push(...validateRatchet(ratchet, { baseline, scenarios, now: Date.now() }))

let scenario
if (options.scenario !== undefined) {
  const resolved = resolveMeasurementScenario(registry, options.scenario)
  if (resolved.task === undefined) errors.push(`unknown measurement scenario ${JSON.stringify(options.scenario)}`)
  else if (!taskIdsByScenario.has(resolved.scenario)) errors.push(`${resolved.scenario} is not an evidence measurement scenario`)
  else scenario = resolved.scenario
}

if (options.base !== undefined) {
  try {
    const baseBaseline = readBaseJson(root, options.base, baselinePath)
    const baseRatchet = readBaseJson(root, options.base, ratchetPath)
    if (baseBaseline === undefined || baseRatchet === undefined) warnings.push(`base ${options.base} does not contain both governance files; PR-base comparison skipped`)
    else {
      const comparison = compareWithBase({ baseline, ratchet, baseBaseline, baseRatchet })
      errors.push(...comparison.errors)
      warnings.push(...comparison.warnings)
    }
  } catch (error) {
    errors.push(error.message)
  }
}

let evidence
if (options.measurement !== undefined) {
  if (scenario === undefined) {
    // The scenario error is already recorded.
  } else {
    const currentSource = sourceIdentity(root)
    const toolchain = toolchainIdentity(root)
    const expectedCommit = options.commit ?? currentSource.commit
    if (options.commit !== undefined && options.commit !== currentSource.commit) errors.push(`--commit ${options.commit} does not match the checked-out commit ${currentSource.commit}`)
    if (currentSource.complete !== true) errors.push('current source snapshot identity is unavailable; dynamic resource evidence cannot be verified')
    if (toolchain.lockfileSha256 === null) errors.push('current dependency identity is unavailable; dynamic resource evidence cannot be verified')
    if (toolchain.compiler === null) errors.push('current TypeScript compiler identity is unavailable; dynamic resource evidence cannot be verified')
    try {
      const report = readBoundedJson(options.measurement, policy.maxFileReadBytes)
      evidence = validateEvidence(report, {
        scenario, taskIdsByScenario, expectedCommit, currentSource, toolchain, currentPolicy: policy, baseline,
      })
      errors.push(...evidence.errors)
      warnings.push(...evidence.warnings)
      if (evidence.maxPeakTreeRssBytes !== null) {
        const budgets = evaluateBudgets({ scenario, peakTreeRssBytes: evidence.maxPeakTreeRssBytes, baseline, ratchet })
        errors.push(...budgets.errors)
        warnings.push(...budgets.warnings)
      }
    } catch (error) {
      errors.push(`measurement evidence is unreadable: ${error.message}`)
    }
  }
}

const result = {
  mode: options.measurement === undefined ? 'static' : 'evidence',
  commit: options.commit ?? currentHead,
  scenario: scenario ?? null,
  base: options.base ?? null,
  samples: evidence?.statistics?.count ?? 0,
  statistics: evidence?.statistics ?? null,
  acceptedBudget: scenario === undefined ? null : ratchet.acceptedBudgets?.[scenario] ?? null,
  candidateBudget: scenario === undefined ? null : baseline.candidateBudgets?.[scenario] ?? null,
  errors,
  warnings,
}
if (options.json) console.log(JSON.stringify(result, null, 2))
else {
  for (const warning of warnings) console.warn(`[resources] warning ${warning}`)
  for (const error of errors) console.error(`[resources] error ${error}`)
  if (result.mode === 'static') {
    console.log(`[resources] ${errors.length === 0 ? 'PASS' : 'FAIL'} static governance gate; no measurement evidence was evaluated (dynamic resource acceptance is NOT proven)`)
  } else if (evidence?.statistics !== null && evidence?.statistics !== undefined) {
    const statistics = evidence.statistics
    console.log(`[resources] evidence scenario=${scenario} samples=${statistics.count} max peak tree RSS=${statistics.peakTreeRssBytes.max} median=${statistics.peakTreeRssBytes.median} residual max=${statistics.residualProcesses.max}`)
    console.log(`[resources] ${errors.length === 0 ? 'PASS' : 'FAIL'} resource evidence gate${ratchet.acceptedBudgets?.[scenario] === undefined ? ' (diagnostic candidate budget only; not maintainer-accepted)' : ' (maintainer-accepted budget)'}`)
  } else {
    console.log(`[resources] ${errors.length === 0 ? 'PASS' : 'FAIL'} resource evidence gate`)
  }
}
process.exitCode = errors.length > 0 ? 1 : 0
