/**
 * Packed-artifact type verification.
 *
 * A checkout can typecheck while the published tarball cannot: `files` may drop
 * a declaration, an `exports.types` target may point outside the archive, or a
 * relative declaration import may name a member that was never packed. This
 * check extracts the real tarball into a throwaway consumer package, imports
 * every public export by name, and runs `tsc --noEmit` from the repository (so
 * upstream types resolve from the checkout's `node_modules`, exactly like a
 * consumer with the peer packages installed).
 *
 * @module scripts/check-packed-types
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readTarGz } from './lib/tar.mjs'
import { runCommand } from './lib/spawn-child.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TSC = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
const PACKAGE_NAME = '@dsh-electron/dsh-plugin-multi-root-workspace'

function specifiers(source) {
  const found = []
  const pattern = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/gu
  let match
  while ((match = pattern.exec(source)) !== null) found.push(match[1])
  return found
}

function resolveMember(from, specifier, members) {
  const base = posix.join(posix.dirname(from), specifier)
  const candidates = [base, `${base}.d.ts`, posix.join(base, 'index.d.ts'), `${base.slice(0, -3)}.d.ts`]
  return candidates.find(candidate => members.has(candidate))
}

function exportSubpaths(pkg) {
  return Object.entries(pkg.exports ?? {})
    .filter(([, entry]) => typeof entry === 'object' && entry !== null && typeof entry.types === 'string')
    .map(([subpath, entry]) => ({ subpath, types: entry.types }))
    .filter(({ subpath }) => !subpath.includes('*'))
}

/**
 * Verify the public types of a packed tarball.
 * @param tarball - `pnpm pack` archive.
 * @returns nothing; throws with all failures.
 */
export async function verifyPackedTypes(tarball) {
  const members = readTarGz(tarball)
  const manifest = members.get('package/package.json')
  if (manifest === undefined) throw new Error('[pack:types] the tarball has no package/package.json')
  const pkg = JSON.parse(manifest.toString('utf8'))
  const failures = []
  const fail = message => failures.push(message)

  const declarations = [...members.keys()].filter(name => /^package\/lib\/types\/.*\.d\.ts$/u.test(name))
  if (declarations.length === 0) fail('the tarball ships no lib/types/**/*.d.ts')
  for (const name of declarations) {
    const source = members.get(name).toString('utf8')
    for (const specifier of specifiers(source)) {
      if (/(^|\/)src\//u.test(specifier) || specifier.endsWith('.ts')) {
        fail(`${name} references repository source path ${JSON.stringify(specifier)}`)
        continue
      }
      if (!specifier.startsWith('.')) continue
      const target = resolveMember(name, specifier, members)
      if (target === undefined || (!target.endsWith('.d.ts') && !target.endsWith('.json'))) {
        fail(`${name} imports ${JSON.stringify(specifier)}, which is not packed as a declaration`)
      }
    }
  }

  const exports = exportSubpaths(pkg)
  for (const { subpath, types } of exports) {
    const member = `package/${types.replace(/^\.\//u, '')}`
    if (!members.has(member)) fail(`exports[${JSON.stringify(subpath)}].types names missing ${member}`)
  }

  const keep = process.env.DSH_ENGINEERING_KEEP === '1'
  const root = join(REPO_ROOT, '.engineering', 'packed-types', `${process.pid}-${Date.now()}`)
  const packageRoot = join(root, 'node_modules', ...PACKAGE_NAME.split('/'))
  try {
    mkdirSync(packageRoot, { recursive: true })
    for (const [name, body] of members) {
      if (!name.startsWith('package/') || name.endsWith('/')) continue
      const target = join(root, name.replace(/^package\//u, ''))
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, body)
    }
    // The consumer lives next to its private node_modules, so NodeNext
    // resolution finds the extracted package first and the checkout's installed
    // peers (DSH, React) further up the directory tree.
    const probe = exports.filter(({ subpath }) => subpath !== './package.json')
      .map(({ subpath }, index) => {
        const specifier = subpath === '.' ? PACKAGE_NAME : `${PACKAGE_NAME}/${subpath.slice(2)}`
        return `import type * as Public${index} from ${JSON.stringify(specifier)}`
      })
    const consumers = [
      ...probe,
      `export type Probe = [${probe.map((_, index) => `typeof Public${index}`).join(', ')}]`,
    ]
    writeFileSync(join(root, 'consumer.ts'), `${consumers.join('\n')}\n`)
    writeFileSync(join(root, 'tsconfig.json'), `${JSON.stringify({
      compilerOptions: {
        target: 'ES2024',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2024', 'DOM', 'DOM.Iterable'],
        types: ['node', 'react'],
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      },
      include: ['consumer.ts'],
    }, null, 2)}\n`)
    const result = await runCommand(process.execPath, [TSC, '-p', join(root, 'tsconfig.json'), '--pretty', 'false'], {
      cwd: REPO_ROOT,
    })
    if (result.code !== 0) fail('tsc could not resolve every public export of the packed artifact')
  } finally {
    if (!keep) rmSync(root, { recursive: true, force: true })
    else console.log(`[pack:types] kept consumer at ${root}`)
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(`[pack:types] FAIL ${failure}`)
    throw new Error(`[pack:types] ${failures.length} packed type problem(s)`)
  }
  console.log(`[pack:types] ${declarations.length} declaration file(s); ${exports.length} public export(s) resolve from the tarball`)
}

// Allow direct invocation against an already packed tarball.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [tarball] = process.argv.slice(2)
  if (tarball === undefined) {
    const { policy } = await import('./lib/resource-policy.mjs').then(module => ({ policy: module.resolveResourcePolicy() }))
    const { ensureTarball } = await import('./lib/artifact-store.mjs')
    const artifact = await ensureTarball({ policy })
    await verifyPackedTypes(artifact.tarball)
  } else {
    await verifyPackedTypes(tarball)
  }
}
