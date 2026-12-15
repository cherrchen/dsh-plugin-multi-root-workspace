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

async function runProjects(stage, args) {
  const started = Date.now()
  let next = 0
  let failure
  const worker = async () => {
    while (failure === undefined) {
      const index = next++
      if (index >= WORKSPACE_PACKAGES.length) return
      const item = WORKSPACE_PACKAGES[index]
      const cwd = join(REPO_ROOT, 'packages', item.directory)
      console.log(`[workspace:build] ${stage}: ${item.name}`)
      const result = await runCommand(process.execPath, [TSC, '-p', 'tsconfig.json', '--pretty', 'false', ...args], {
        cwd, env, timeoutMs: policy.timeoutMs,
      })
      if (result.code !== 0) failure ??= `${item.name} exited ${result.code}`
    }
  }
  await Promise.all(Array.from({ length: policy.workspaceConcurrency }, worker))
  results.push({ stage, status: failure === undefined ? 'pass' : 'fail', seconds: Math.round((Date.now() - started) / 1000) })
  if (failure !== undefined) throw new Error(`[workspace:build] ${stage}: ${failure}`)
}

console.log(`[workspace:build] policy ${policySummary(policy)}`)
await runProjects('typecheck', ['--noEmit', '--incremental', 'false'])
for (const item of WORKSPACE_PACKAGES) {
  rmSync(join(REPO_ROOT, 'packages', item.directory, 'lib'), { recursive: true, force: true })
}
await runProjects('build', ['--incremental', 'false'])

console.log('[workspace:build] stage summary')
for (const result of results) console.log(`  ${result.status} ${result.stage} ${result.seconds}s`)
