/**
 * Declaration generation + assembly stage.
 *
 * Runs the two `tsc --emitDeclarationOnly` projects one after the other, then
 * the Auto Review declaration assembly. Every project is its own process and
 * its own `tsBuildInfoFile`, so a warm build only rechecks what changed.
 * `lib/types/` is rebuilt after both projects succeed: a deleted source must not leave a stale
 * published declaration behind.
 *
 * @module scripts/build-declarations
 */

import { emitProject, publishProjects } from './lib/declaration-project.mjs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCommand } from './lib/spawn-child.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TSC = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
const projects = ['host', 'client']

// The host program consumes the built declarations of the private workspace
// packages through path aliases, so emit them before checking root sources.
const workspace = await runCommand(process.execPath, [join(REPO_ROOT, 'scripts', 'build-workspace.mjs')], {
  cwd: REPO_ROOT,
  timeoutMs: resolveResourcePolicy().timeoutMs,
})
if (workspace.code !== 0) process.exit(workspace.code)

for (const project of projects) {
  console.log(`[build:types] tsconfig.${project}.json`)
  const result = await emitProject(REPO_ROOT, project, args => runCommand(process.execPath, [TSC, ...args], {
    cwd: REPO_ROOT,
    timeoutMs: resolveResourcePolicy().timeoutMs,
  }))
  if (result.code !== 0) process.exit(result.code)
}
publishProjects(REPO_ROOT, projects)

console.log('[build:types] assemble Auto Review declarations')
const autoReview = await runCommand(process.execPath, [join(REPO_ROOT, 'scripts', 'build-auto-review.mjs')], {
  cwd: REPO_ROOT,
  timeoutMs: resolveResourcePolicy().timeoutMs,
})
if (autoReview.code !== 0) process.exit(autoReview.code)

console.log('[build:types] assemble declaration specifiers')
const assembled = await runCommand(process.execPath, [join(REPO_ROOT, 'scripts', 'assemble-declarations.mjs')], {
  cwd: REPO_ROOT,
  timeoutMs: resolveResourcePolicy().timeoutMs,
})
process.exit(assembled.code)
