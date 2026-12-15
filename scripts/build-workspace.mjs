#!/usr/bin/env node
/** Build and typecheck the private scaffold package projects directly. */
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WORKSPACE_PACKAGES, validateWorkspace } from './check-workspace.mjs'
import { policyEnvironment, policySummary, resolveResourcePolicy } from './lib/resource-policy.mjs'
import { runCommand } from './lib/spawn-child.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TSC = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
const policy = resolveResourcePolicy()
const env = { ...process.env, ...policyEnvironment(policy) }
const results = []
const errors = validateWorkspace(REPO_ROOT)
if (errors.length > 0) {
  for (const error of errors) console.error(`[workspace:build] ${error}`)
  process.exit(1)
}

function dependencyLevels(packages) {
  const remaining = new Map(packages.map(item => [item.directory, item]))
  const levels = []
  while (remaining.size > 0) {
    const level = [...remaining.values()].filter(item => item.dependencies.every(dependency => !remaining.has(dependency)))
    if (level.length === 0) throw new Error('[workspace:build] cyclic workspace package dependencies')
    levels.push(level)
    for (const item of level) remaining.delete(item.directory)
  }
  return levels
}

async function runProjects(stage, levels, args) {
  const started = Date.now()
  let failure
  for (const level of levels) {
    let next = 0
    const worker = async () => {
      while (failure === undefined) {
        const index = next++
        if (index >= level.length) return
        const item = level[index]
        const cwd = join(REPO_ROOT, 'packages', item.directory)
        console.log(`[workspace:build] ${stage}: ${item.name}`)
        const result = await runCommand(process.execPath, [TSC, '-p', 'tsconfig.json', '--pretty', 'false', ...args], {
          cwd, env, timeoutMs: policy.timeoutMs,
        })
        if (result.code !== 0) failure ??= `${item.name} exited ${result.code}`
      }
    }
    await Promise.all(Array.from({ length: policy.workspaceConcurrency }, worker))
    if (failure !== undefined) break
  }
  results.push({ stage, status: failure === undefined ? 'pass' : 'fail', seconds: Math.round((Date.now() - started) / 1000) })
  if (failure !== undefined) throw new Error(`[workspace:build] ${stage}: ${failure}`)
}

console.log(`[workspace:build] policy ${policySummary(policy)}`)
const levels = dependencyLevels(WORKSPACE_PACKAGES)
for (const item of WORKSPACE_PACKAGES) {
  rmSync(join(REPO_ROOT, 'packages', item.directory, 'lib'), { recursive: true, force: true })
}
await runProjects('build', levels, ['--incremental', 'false'])
await runProjects('typecheck', levels, ['--noEmit', '--incremental', 'false'])

console.log('[workspace:build] stage summary')
for (const result of results) console.log(`  ${result.status} ${result.stage} ${result.seconds}s`)
