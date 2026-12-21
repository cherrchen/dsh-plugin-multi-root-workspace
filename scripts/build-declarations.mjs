/**
 * Declaration generation + assembly stage.
 *
 * Runs the two `tsc --emitDeclarationOnly` projects one after the other, then
 * the Auto Review declaration assembly. Every project is its own process and
 * its own `tsBuildInfoFile`, so a warm build only rechecks what changed.
 * `lib/types/` is removed first: a deleted source must not leave a stale
 * published declaration behind.
 *
 * @module scripts/build-declarations
 */

import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCommand } from './lib/spawn-child.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TSC = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
const TYPES = join(REPO_ROOT, 'lib', 'types')
const CACHE = join(REPO_ROOT, 'node_modules', '.cache', 'types')

function declarations(directory, files = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) declarations(path, files)
    else if (entry.isFile() && entry.name.endsWith('.d.ts')) files.push(path)
  }
  return files
}

// tsc does not notice deleted emit targets, so a warm tsbuildinfo may skip
// every file. A missing sentinel per project forces that project cold.
for (const [cache, sentinel] of [
  ['host.tsbuildinfo', 'index.d.ts'],
  ['client.tsbuildinfo', join('client', 'index.d.ts')],
]) {
  if (!existsSync(join(TYPES, sentinel))) rmSync(join(CACHE, cache), { force: true })
}
mkdirSync(TYPES, { recursive: true })

// Remove declarations whose source file no longer exists. Everything else is
// left in place so incremental emit keeps working.
for (const file of declarations(TYPES)) {
  const relative = file.slice(TYPES.length + 1).replace(/\.d\.ts$/u, '')
  const candidates = [join(REPO_ROOT, 'src', `${relative}.ts`), join(REPO_ROOT, 'src', `${relative}.tsx`), join(REPO_ROOT, 'src', `${relative}.d.ts`)]
  if (!candidates.some(existsSync)) rmSync(file, { force: true })
}

// The host program consumes the built declarations of the private workspace
// packages through path aliases, so emit them before checking root sources.
const workspace = await runCommand(process.execPath, [join(REPO_ROOT, 'scripts', 'build-workspace.mjs')], {
  cwd: REPO_ROOT,
  timeoutMs: resolveResourcePolicy().timeoutMs,
})
if (workspace.code !== 0) process.exit(workspace.code)

for (const project of ['tsconfig.host.json', 'tsconfig.client.json']) {
  console.log(`[build:types] ${project}`)
  const result = await runCommand(process.execPath, [TSC, '-p', project, '--pretty', 'false'], {
    cwd: REPO_ROOT,
    timeoutMs: resolveResourcePolicy().timeoutMs,
  })
  if (result.code !== 0) process.exit(result.code)
}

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
