// @ts-nocheck
/**
 * Deterministic artifact / Core identity shared by the packed artifact, the
 * activation entry, the management plane and the branded providers.
 *
 * artifactDigest(root) = sha256(sorted "relpath:sha256(file)" lines) over the
 * installed package, excluding only runtime caches and dependency trees.
 *
 * coreSha256(root) is bound to the packaged `core-manifest.json`, which the
 * build writes from the actual emitted Stage 5C.2 modules. A source checkout
 * falls back to hashing `src/stage5c2/core` + `core-api.ts` so tests can prove
 * the same guard without a tarball.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const sha256 = value => createHash('sha256').update(value).digest('hex')
const SKIP: Readonly<Record<string, true>> = { node_modules: true, '.git': true, cache: true, '.cache': true, tmp: true }

function walk (root, current, out, filter) {
  for (const name of readdirSync(current).sort()) {
    if (SKIP[name] === true) continue
    const abs = join(current, name)
    const info = statSync(abs)
    if (info.isDirectory()) walk(root, abs, out, filter)
    else if (filter === undefined || filter(abs)) out.push(relative(root, abs).split(sep).join('/') + ':' + sha256(readFileSync(abs)))
  }
}

/** Package root: walk up from the module to the nearest package.json. */
export function artifactRootFrom (moduleUrl) {
  let current = dirname(fileURLToPath(moduleUrl))
  for (;;) {
    if (existsSync(join(current, 'package.json'))) return current
    const parent = dirname(current)
    if (parent === current) throw new Error('no package.json above ' + fileURLToPath(moduleUrl))
    current = parent
  }
}

export function artifactFiles (artifactRoot) {
  const out = []
  walk(artifactRoot, artifactRoot, out, undefined)
  return out.sort()
}

export function artifactDigest (artifactRoot) {
  return sha256(artifactFiles(artifactRoot).join('\n'))
}

export function coreSha256 (artifactRoot) {
  const manifest = join(artifactRoot, 'core-manifest.json')
  if (existsSync(manifest)) return sha256(readFileSync(manifest))
  // Source fallback: the same module set the build manifest names.
  const coreDir = join(artifactRoot, 'src', 'stage5c2', 'core')
  if (!existsSync(coreDir)) throw new Error('no core manifests or source Core under ' + artifactRoot)
  const out = []
  walk(coreDir, coreDir, out, abs => abs.endsWith('.ts'))
  const api = join(artifactRoot, 'src', 'stage5c2', 'core-api.ts')
  if (existsSync(api)) out.push('core-api.ts:' + sha256(readFileSync(api)))
  return sha256(out.sort().join('\n'))
}
