/**
 * Declaration assembly.
 *
 * TypeScript's `rewriteRelativeImportExtensions` rewrites emitted JavaScript,
 * not declaration specifiers: `tsc --emitDeclarationOnly` leaves `./x.ts` in
 * `.d.ts`, which no consumer can resolve inside the tarball (there is no
 * `x.ts`). Root public declarations also reference types owned by the private
 * workspace packages; those closures are copied under `lib/types/_workspace`
 * and every package specifier is rewritten to a packed relative path so the
 * published types never require unpublished workspace packages.
 *
 * @module scripts/assemble-declarations
 */

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TYPES = join(REPO_ROOT, 'lib', 'types')
const WORKSPACE_TYPES = join(TYPES, '_workspace')
const WORKSPACE_SCOPE = '@dsh-plugin-multi-root-workspace/'

function walk(directory, files = []) {
  if (!existsSync(directory)) return files
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) walk(path, files)
    else if (entry.isFile() && entry.name.endsWith('.d.ts')) files.push(path)
  }
  return files
}

/** Copy every private package's emitted declarations and map its public subpaths. */
function prepareWorkspaceTypeClosure() {
  rmSync(WORKSPACE_TYPES, { recursive: true, force: true })
  const map = new Map()
  const packages = join(REPO_ROOT, 'packages')
  for (const entry of readdirSync(packages, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const packageRoot = join(packages, entry.name)
    const manifestPath = join(packageRoot, 'package.json')
    const typesRoot = join(packageRoot, 'lib', 'types')
    if (!existsSync(manifestPath) || !existsSync(typesRoot)) continue
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (typeof manifest.name !== 'string' || !manifest.name.startsWith(WORKSPACE_SCOPE)) continue
    const copiedRoot = join(WORKSPACE_TYPES, entry.name)
    mkdirSync(dirname(copiedRoot), { recursive: true })
    cpSync(typesRoot, copiedRoot, { recursive: true })
    if (manifest.exports === null || typeof manifest.exports !== 'object' || Array.isArray(manifest.exports)) continue
    for (const [subpath, target] of Object.entries(manifest.exports)) {
      const specifier = manifest.name + (subpath === '.' ? '' : subpath.slice(1))
      const typesTarget = typeof target === 'string' ? target : target?.types
      if (typeof typesTarget !== 'string') continue
      const normalized = typesTarget.replace(/^\.\//u, '')
      if (!normalized.startsWith('lib/types/')) continue
      map.set(specifier, join(copiedRoot, normalized.slice('lib/types/'.length)))
    }
  }
  return map
}

const workspaceTypes = prepareWorkspaceTypeClosure()
const filesToWalk = walk(TYPES)
let rewritten = 0
let files = 0
let workspaceSpecifiers = 0
for (const file of filesToWalk) {
  const source = readFileSync(file, 'utf8')
  let assembled = source.replace(/(['"])(@dsh-plugin-multi-root-workspace\/[^'"]+)\1/gu, (match, quote, specifier) => {
    const target = workspaceTypes.get(specifier)
    if (target === undefined) return match
    let path = relative(dirname(file), target).split(sep).join('/')
    if (!path.startsWith('.')) path = `./${path}`
    if (path.endsWith('.d.ts')) path = `${path.slice(0, -5)}.js`
    workspaceSpecifiers += 1
    return `${quote}${path}${quote}`
  })
  assembled = assembled.replace(/(['"])(\.{1,2}\/[^'"]+)\.tsx?\1/gu, (match, quote, specifier) => {
    rewritten += 1
    return `${quote}${specifier}.js${quote}`
  })
  if (assembled !== source) writeFileSync(file, assembled)
  files += 1
}
console.log(`[build:types] assembled ${files} declaration file(s); rewrote ${rewritten} relative specifier(s) to .js and ${workspaceSpecifiers} private workspace specifier(s) to packed closures`)
