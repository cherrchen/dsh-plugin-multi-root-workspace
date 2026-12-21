/**
 * Typecheck entry with separate incremental caches.
 *
 * `--noEmit` runs never write declarations, and each project uses its own
 * `tsBuildInfoFile`, so a typecheck cannot poison the build's incremental
 * state (or the other way around). The Auto Review joint lane keeps its own
 * cache entry as well.
 *
 * @module scripts/typecheck
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCommand } from './lib/spawn-child.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TSC = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
const CACHE = join(REPO_ROOT, 'node_modules', '.cache', 'types')
mkdirSync(CACHE, { recursive: true })

const projects = [
  ['tsconfig.host.json', 'typecheck-host.tsbuildinfo'],
  ['tsconfig.client.json', 'typecheck-client.tsbuildinfo'],
]
// The host program resolves the private workspace packages through their
// declaration outputs; build them first so a clean checkout typechecks.
const workspace = await runCommand(process.execPath, [join(REPO_ROOT, 'scripts', 'build-workspace.mjs')], {
  cwd: REPO_ROOT,
  timeoutMs: resolveResourcePolicy().timeoutMs,
})
if (workspace.code !== 0) process.exit(workspace.code)

for (const [project, cache] of projects) {
  console.log(`[typecheck] ${project}`)
  const result = await runCommand(process.execPath, [
    TSC, '-p', project, '--noEmit', '--pretty', 'false', '--tsBuildInfoFile', join(CACHE, cache),
  ], { cwd: REPO_ROOT, timeoutMs: resolveResourcePolicy().timeoutMs })
  if (result.code !== 0) process.exit(result.code)
}

const autoReview = await runCommand(process.execPath, [join(REPO_ROOT, 'scripts', 'build-auto-review.mjs')], {
  cwd: REPO_ROOT,
  env: { ...process.env, DSH_TYPECHECK_ONLY: '1' },
  timeoutMs: resolveResourcePolicy().timeoutMs,
})
process.exit(autoReview.code)
