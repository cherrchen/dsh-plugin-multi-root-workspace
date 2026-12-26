#!/usr/bin/env node
/** Registry coverage and policy-bypass gate. */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { validateBaseline, validateRatchet } from './lib/resource-evidence.mjs'
import { loadWorkspaceGraph } from './lib/workspace-graph.mjs'
import { readBounded } from './lib/bounded-read.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'

const ROOT = process.env.DSH_RESOURCE_REGISTRY_ROOT ?? dirname(dirname(fileURLToPath(import.meta.url)))
const registry = JSON.parse(readFileSync(join(ROOT, 'scripts/engineering/task-registry.json'), 'utf8'))
const manual = JSON.parse(readBounded(join(ROOT, 'scripts/engineering/manual-measurements.json'), resolveResourcePolicy().maxFileReadBytes))
const needsRecord = task => task.measurement === 'manual' && !['manual', 'interactive', 'side-effectful'].includes(task.level)
const errors = []
const warnings = []
const check = (condition, message) => { if (!condition) errors.push(message) }

function pnpmBypass(source) {
  if (typeof source !== 'string') return false
  return source.split(/\r?\n|[;&|]/u).some(line => /\bpnpm\s+[^'"\n]*?(?:--filter(?:\s|=)|-F(?:\s|=)|-r(?:\s|$)|--recursive\b|-C(?:\s+|=)|--dir(?:\s+|=))/u.test(line))
}

export function validateRegistry({ registry: candidate = registry, manualMeasurements = manual, manifest, workspaceManifests = [], ciEntries = [], policy, verifySource, ciRunner, agent, format, baseline, ratchet, scenarios = [] }) {
  const issues = []
  const ids = new Set()
  const levels = new Set(['lightweight', 'standard', 'heavy', 'exclusive', 'interactive', 'manual', 'side-effectful'])
  for (const task of candidate.tasks) {
    if (ids.has(task.id)) issues.push(`duplicate task id: ${task.id}`)
    ids.add(task.id)
    if (!/^[a-z0-9][a-z0-9:.-]*$/u.test(task.id)) issues.push(`${task.id}: invalid task id`)
    if (!(task.command || task.script || task.entry)) issues.push(`${task.id}: missing entry`)
    if (!levels.has(task.level)) issues.push(`${task.id}: invalid resource level`)
    if (!Array.isArray(task.dependsOn) || !Array.isArray(task.outputs) || !Array.isArray(task.sideEffects) || !Array.isArray(task.platforms) || task.platforms.length === 0) issues.push(`${task.id}: incomplete governance declaration`)
    for (const dependency of task.dependsOn ?? []) if (dependency !== 'install' && !candidate.tasks.some(other => other.id === dependency)) issues.push(`${task.id}: unknown dependency ${dependency}`)
  }
  // Applicability never grants execution, a budget exception or a passing result.
  const records = Array.isArray(manualMeasurements) ? manualMeasurements : []
  if (!Array.isArray(manualMeasurements)) issues.push('manual measurements must be an array')
  const pending = new Map(candidate.tasks.filter(needsRecord).map(task => [task.id, task]))
  for (const row of records) {
    const task = pending.get(row?.id)
    if (!task) {
      issues.push('unknown or duplicate manual measurement record: ' + row?.id)
      continue
    }
    pending.delete(task.id)
    if (row.entry !== (task.entry ?? task.script) || row.scope !== (task.class === 'release' ? 'release' : 'explicit') ||
      typeof row.requires !== 'string' || !row.requires.trim() || task.defaultAcceptance !== false ||
      Object.keys(row).some(key => !['id', 'scope', 'entry', 'requires'].includes(key))) {
      issues.push(task.id + ': invalid manual measurement applicability')
    }
  }
  for (const id of pending.keys()) issues.push(id + ': missing manual measurement applicability')
  for (const name of Object.keys(manifest.scripts)) {
    const count = candidate.tasks.filter(task => task.command === name).length
    if (count !== 1) issues.push(`package script ${name} must have exactly one registry declaration (found ${count})`)
  }
  for (const match of verifySource.matchAll(/script:\s*'([^']+)'/gu)) {
    if (!candidate.tasks.some(task => task.command === match[1])) issues.push(`verify:all subtask ${match[1]} is not governed`)
  }
  for (const packageManifest of workspaceManifests) {
    for (const name of Object.keys(packageManifest.scripts ?? {})) {
      const count = candidate.tasks.filter(task => task.command === name).length
      if (count !== 1) issues.push(`workspace package script ${packageManifest.name}/${name} must have exactly one registry declaration (found ${count})`)
    }
  }
  for (const file of ciEntries) {
    if (!candidate.tasks.some(task => task.entry?.startsWith(`node ${file}`) || task.entry?.startsWith(`${file} `) || task.entry === file || task.script === file.replace(/^scripts\//u, ''))) issues.push(`direct CI engineering entry ${file} is not governed`)
  }
  for (const source of [verifySource, ciRunner]) {
    if (pnpmBypass(source)) issues.push('pnpm workspace/filter/directory bypasses the task registry')
  }
  if (pnpmBypass(JSON.stringify(manifest.scripts))) issues.push('package script bypasses registry with pnpm workspace/filter/directory flags')
  if (!(policy.defaults.workspaceConcurrency === 1 && policy.defaults.heavyConcurrency === 1 && policy.defaults.browserConcurrency === 1)) issues.push('default exclusive/heavy/browser concurrency was raised')
  if (/const\s+concurrent\s*=\s*full\s*\?\s*2\s*:\s*1/u.test(ciRunner)) issues.push('CI version-lane concurrency bypasses resource policy')
  if (/DSH_TEST_MAX_WORKERS:\s*workers/u.test(ciRunner)) issues.push('CI worker count bypasses resource policy')
  if (/from 'node:child_process'/u.test(agent)) issues.push('Agent test bypasses shared Process Supervisor')
  if (/files\.set\(rel,\s*fs\.readFileSync/u.test(format)) issues.push('Docs inventory still retains every file Buffer')
  if (!baseline.baselines.some(item => item.id === 'historical-c258c026')) issues.push('historical resource baseline was removed')
  issues.push(...validateBaseline(baseline, { scenarios }))
  if (ratchet === undefined) issues.push('resource ratchet is missing')
  else issues.push(...validateRatchet(ratchet, { baseline, scenarios, now: Date.now() }))
  return issues
}

const ids = new Set()
for (const task of registry.tasks) {
  check(!ids.has(task.id), `duplicate task id: ${task.id}`)
  ids.add(task.id)
  check(Boolean(task.command || task.script || task.entry), `${task.id}: missing entry`)
  check(task.dependsOn.every(id => id === 'install' || registry.tasks.some(other => other.id === id)), `${task.id}: unknown dependency`)
  check(task.outputs.length + task.sideEffects.length > 0 || task.class === 'cleanup', `${task.id}: outputs and side effects are not declared`)
}
for (const task of registry.tasks) {
  const scriptPath = task.script?.split(' ')[0] ?? task.entry?.match(/scripts\/[\w./-]+\.mjs/u)?.[0]
  if (scriptPath && !existsSync(scriptPath.startsWith('scripts/') ? join(ROOT, scriptPath) : join(ROOT, 'scripts', scriptPath))) errors.push(`${task.id}: missing script ${scriptPath}`)
  if (needsRecord(task)) {
    const row = Array.isArray(manual) && manual.find(item => item?.id === task.id)
    warnings.push(`${task.id}: manual measurement [${row?.scope ?? 'missing'}] ${row?.requires ?? 'needs an applicability record'}`)
  }
}

const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const workspaceManifests = []
const workspaceGraph = loadWorkspaceGraph(ROOT)
for (const workspacePackage of workspaceGraph.packages.values()) {
  if (workspacePackage.manifest.name !== manifest.name) workspaceManifests.push(workspacePackage.manifest)
}
const ciEntries = []
for (const name of Object.keys(manifest.scripts)) {
  const matches = registry.tasks.filter(task => task.command === name)
  check(matches.length === 1, `package script ${name} must have exactly one registry declaration (found ${matches.length})`)
}
const verifySource = readFileSync(join(ROOT, 'scripts/verify-all.mjs'), 'utf8')
for (const match of verifySource.matchAll(/script:\s*'([^']+)'/gu)) {
  check(manifest.scripts[match[1]] !== undefined, `verify:all references missing package script ${match[1]}`)
  check(registry.tasks.some(task => task.command === match[1]), `verify:all subtask ${match[1]} is not governed`)
}

function filesUnder(directory, result = []) {
  if (!existsSync(directory)) return result
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) filesUnder(full, result)
    else if (entry.isFile()) result.push(full)
  }
  return result
}
const knownScripts = new Set(registry.tasks.map(task => task.script && join(ROOT, 'scripts', task.script)))
for (const file of filesUnder(join(ROOT, 'scripts'))) {
  if (!file.endsWith('.mjs') || file.includes(`${join('scripts', 'lib')}`) || file.includes(`${join('scripts', 'ci')}`)) continue
  if (!knownScripts.has(file) && !registry.tasks.some(task => task.entry?.includes(relative(ROOT, file)))) {
    warnings.push(`unregistered engineering script: ${relative(ROOT, file)}`)
  }
}

for (const workflow of filesUnder(join(ROOT, '.github/workflows')).filter(file => /\.ya?ml$/u.test(file))) {
  const source = readFileSync(workflow, 'utf8')
  for (const match of source.matchAll(/\bnode\s+(scripts\/[\w./-]+\.mjs)/gu)) ciEntries.push(match[1])
  for (const match of source.matchAll(/pnpm\s+([a-z][a-z0-9:-]*)/gu)) {
    if (match[1] === 'exec' || match[1] === 'install' || match[1] === 'dlx') continue
    if (['exec', 'install', 'dlx'].includes(match[1])) continue
    if (['run', 'pack', 'publish', 'vitest'].includes(match[1])) {
      check(registry.tasks.some(task => task.class === 'package-manager' || task.class === 'release' || task.class === 'test'), `${relative(ROOT, workflow)}: built-in pnpm ${match[1]} needs an explicit execution boundary`)
      continue
    }
    check(manifest.scripts[match[1]] !== undefined, `${relative(ROOT, workflow)}: unknown pnpm task ${match[1]}`)
    check(registry.tasks.some(task => task.command === match[1]), `${relative(ROOT, workflow)}: ungoverned pnpm task ${match[1]}`)
  }
  if (/max-parallel:/u.test(source)) warnings.push(`${relative(ROOT, workflow)}: max-parallel must use the shared CI resource profile`)
  if (pnpmBypass(source)) errors.push(`${relative(ROOT, workflow)}: pnpm workspace/filter/directory bypasses the task registry`)
}

const policy = JSON.parse(readFileSync(join(ROOT, 'scripts/engineering/resource-policy.json'), 'utf8'))
check(policy.defaults.workspaceConcurrency === 1 && policy.defaults.heavyConcurrency === 1 && policy.defaults.browserConcurrency === 1, 'default exclusive/heavy/browser concurrency was raised')
const ciRunner = readFileSync(join(ROOT, 'scripts/ci/run-group.mjs'), 'utf8')
check(!/const\s+concurrent\s*=\s*full\s*\?\s*2\s*:\s*1/u.test(ciRunner), 'CI version-lane concurrency bypasses resource policy')
check(!/DSH_TEST_MAX_WORKERS:\s*workers/u.test(ciRunner), 'CI worker count bypasses resource policy')
const agent = readFileSync(join(ROOT, 'scripts/test-agent.mjs'), 'utf8')
check(!/from 'node:child_process'/u.test(agent), 'Agent test bypasses shared Process Supervisor')
const format = readFileSync(join(ROOT, 'scripts/check-docs-format.mjs'), 'utf8')
check(!/files\.set\(rel,\s*fs\.readFileSync/u.test(format), 'Docs inventory still retains every file Buffer')
const coverage = readFileSync(join(ROOT, 'scripts/merge-coverage.mjs'), 'utf8')
check(!/istanbul-lib-report/u.test(coverage) || /report-only|DSH_COVERAGE_REPORT_ONLY/u.test(coverage), 'coverage report rendering is not a separate stage')
const baseline = JSON.parse(readFileSync(join(ROOT, 'scripts/engineering/resource-baseline.json'), 'utf8'))
const ratchet = JSON.parse(readFileSync(join(ROOT, 'scripts/engineering/resource-ratchet.json'), 'utf8'))
const scenarios = [...new Set(registry.tasks.map(task => task.measurement).filter(name => typeof name === 'string' && !['manual', 'self', 'interactive', 'benchmark', 'resources'].includes(name)))]
const sourceIssues = validateRegistry({
  registry, manifest, policy: JSON.parse(readFileSync(join(ROOT, 'scripts/engineering/resource-policy.json'), 'utf8')),
  workspaceManifests, ciEntries,
  verifySource, ciRunner: readFileSync(join(ROOT, 'scripts/ci/run-group.mjs'), 'utf8'),
  agent: readFileSync(join(ROOT, 'scripts/test-agent.mjs'), 'utf8'), format,
  baseline, ratchet, scenarios,
})
errors.push(...sourceIssues)
check(baseline.baselines.some(item => item.id === 'historical-c258c026'), 'historical resource baseline was removed')
check(baseline.baselines.some(item => item.id === 'previous-7bf5331'), 'previous resource baseline was removed')
check(ratchet.version === 2, 'resource ratchet version must be 2')

let sha = ''
try { sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim() } catch { /* source archive */ }
const inventory = {
  version: 1,
  commit: sha,
  policyProfile: registry.policyProfile,
  manualMeasurements: manual,
  tasks: registry.tasks.map(task => ({ id: task.id, class: task.class, level: task.level, command: task.command ?? null, script: task.script ?? null, dependsOn: task.dependsOn, measurement: task.measurement, defaultAcceptance: task.defaultAcceptance, platforms: task.platforms, outputs: task.outputs, sideEffects: task.sideEffects })),
}
if (process.argv.includes('--json')) console.log(JSON.stringify({ ...inventory, errors, warnings }, null, 2))
else {
  if (process.argv.includes('--inventory')) console.log(JSON.stringify(inventory, null, 2))
  else {
    for (const task of inventory.tasks) console.log(`${task.id}\t${task.level}\t${task.measurement}\t${task.defaultAcceptance ? 'acceptance' : 'explicit'}`)
    for (const warning of warnings) console.warn(`[resources] warning ${warning}`)
    for (const error of errors) console.error(`[resources] error ${error}`)
    console.log(`[resources] ${inventory.tasks.length} tasks, ${errors.length} error(s), ${warnings.length} warning(s)`)
  }
}
process.exitCode = errors.length > 0 ? 1 : 0
