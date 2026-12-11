/**
 * Declaration-artifact verification (checkout).
 *
 * `tsc -p … --emitDeclarationOnly` can succeed while the emitted tree is not a
 * publishable artifact: a declaration may point at `src/**`, a relative import
 * may lose its target, or an `exports.types` entry may name a file nobody
 * wrote. This check walks the `.d.ts` files under `lib/types/` and fails on
 * all three.
 *
 * The packed-artifact consumer check (`scripts/check-packed-types.mjs`) is the
 * second half; this one runs in the build pipeline, before packing.
 *
 * @module scripts/verify-declarations
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TYPES = join(REPO_ROOT, 'lib', 'types')
const PACKAGE_JSON = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))

const failures = []
const fail = message => failures.push(message)

function walk(directory, files = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) walk(path, files)
    else if (entry.isFile()) files.push(path)
  }
  return files
}

function specifiers(source) {
  const found = []
  const pattern = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/gu
  let match
  while ((match = pattern.exec(source)) !== null) found.push(match[1])
  return found
}

function declarationTarget(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier)
  if (specifier.endsWith('.js')) return `${base.slice(0, -3)}.d.ts`
  if (specifier.endsWith('.json')) return base
  return `${base}.d.ts`
}

if (!existsSync(TYPES)) {
  console.error('[verify:declarations] lib/types is missing; run the declaration stage first')
  process.exit(1)
}

const declarations = walk(TYPES).filter(file => file.endsWith('.d.ts'))
for (const file of declarations) {
  const rel = relative(REPO_ROOT, file).split(sep).join('/')
  const source = readFileSync(file, 'utf8')
  for (const specifier of specifiers(source)) {
    if (!specifier.startsWith('.')) {
      if (/(^|\/)src\//u.test(specifier) || specifier.endsWith('.ts')) {
        fail(`${rel} imports repository source path ${JSON.stringify(specifier)}`)
      }
      continue
    }
    const target = declarationTarget(file, specifier)
    const targetRel = relative(TYPES, target)
    if (targetRel.startsWith('..') || targetRel === '') {
      const outside = relative(REPO_ROOT, target).split(sep).join('/')
      if (outside !== 'package.json' && !outside.startsWith('lib/types/')) {
        fail(`${rel} points outside lib/types: ${JSON.stringify(specifier)} -> ${outside}`)
      }
      continue
    }
    if (!existsSync(target)) fail(`${rel} imports ${JSON.stringify(specifier)}, but ${relative(REPO_ROOT, target)} is missing`)
  }
}

for (const [subpath, entry] of Object.entries(PACKAGE_JSON.exports ?? {})) {
  if (typeof entry !== 'object' || entry === null || typeof entry.types !== 'string') continue
  if (entry.types.includes('*')) continue
  const file = join(REPO_ROOT, entry.types.replace(/^\.\//u, ''))
  if (!existsSync(file)) fail(`exports[${JSON.stringify(subpath)}].types names missing ${entry.types}`)
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`[verify:declarations] FAIL ${failure}`)
  console.error(`[verify:declarations] ${failures.length} declaration problem(s)`)
  process.exit(1)
}
console.log(`[verify:declarations] ${declarations.length} declaration file(s); exports and relative references resolve`)
