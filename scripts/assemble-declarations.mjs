/**
 * Declaration assembly.
 *
 * TypeScript's `rewriteRelativeImportExtensions` rewrites emitted JavaScript,
 * not declaration specifiers: `tsc --emitDeclarationOnly` leaves `./x.ts` in
 * `.d.ts`, which no consumer can resolve inside the tarball (there is no
 * `x.ts`). Assembly rewrites every relative `.ts`/`.tsx` specifier to `.js`,
 * the spelling NodeNext substitutes with `x.d.ts`, and leaves package
 * specifiers untouched.
 *
 * @module scripts/assemble-declarations
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TYPES = join(REPO_ROOT, 'lib', 'types')

function walk(directory, files = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) walk(path, files)
    else if (entry.isFile() && entry.name.endsWith('.d.ts')) files.push(path)
  }
  return files
}

let rewritten = 0
let files = 0
for (const file of walk(TYPES)) {
  const source = readFileSync(file, 'utf8')
  const assembled = source.replace(/(['"])(\.{1,2}\/[^'"]+)\.tsx?\1/gu, (match, quote, specifier) => {
    rewritten += 1
    return `${quote}${specifier}.js${quote}`
  })
  if (assembled !== source) writeFileSync(file, assembled)
  files += 1
}
console.log(`[build:types] assembled ${files} declaration file(s); rewrote ${rewritten} relative specifier(s) to .js`)
