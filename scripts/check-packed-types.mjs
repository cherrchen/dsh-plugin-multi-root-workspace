/**
 * Packed-artifact type verification.
 *
 * Derives the package name from the tarball's `package/package.json`, installs
 * the extracted package under `node_modules/<actual name>`, compiles a probe
 * importing every public export subpath by that actual name, and verifies the
 * manifest's export conditions resolve to packed members.
 *
 * @module scripts/check-packed-types
 */

import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validatePackedPackageName } from './lib/artifact-parity.mjs'
import { openTarGz } from './lib/tar.mjs'
import { runCommand } from './lib/spawn-child.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TSC = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
const ALLOWED_CONDITIONS = new Set(['types', 'default', 'import'])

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

function specifierForSubpath(packageName, subpath) {
  return subpath === '.' ? packageName : `${packageName}/${subpath.slice(2)}`
}

function exportTargetExists(target, memberNames) {
  if (typeof target !== 'string' || !target.startsWith('./')) return false
  if (target.includes('*')) {
    const pattern = new RegExp(`^package/${target.slice(2).split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.+')}$`, 'u')
    return [...memberNames].some(name => pattern.test(name))
  }
  return memberNames.has(`package/${target.slice(2)}`)
}

function collectExportConditions(pkg, memberNames, fail) {
  const conditions = {}
  const probes = []
  const exportsField = pkg.exports
  if (exportsField === undefined || exportsField === null || typeof exportsField !== 'object' || Array.isArray(exportsField)) {
    fail('package.json exports must be an object of public subpaths')
    return { conditions, probes }
  }
  for (const subpath of Object.keys(exportsField).sort()) {
    const entry = exportsField[subpath]
    if (!subpath.startsWith('.')) {
      fail(`exports key ${JSON.stringify(subpath)} must be a package subpath`)
      continue
    }
    if (typeof entry === 'string') {
      conditions[subpath] = entry
      if (!exportTargetExists(entry, memberNames)) {
        fail(`exports target ${entry} is not in the tarball`)
      }
      if (subpath === './package.json' || subpath.includes('*')) continue
      fail(`exports[${JSON.stringify(subpath)}] declares no types condition`)
      continue
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`exports[${JSON.stringify(subpath)}] must be a condition map`)
      continue
    }
    for (const condition of Object.keys(entry)) {
      if (!ALLOWED_CONDITIONS.has(condition)) {
        fail(`exports[${JSON.stringify(subpath)}] condition ${JSON.stringify(condition)} is not allowed`)
      }
    }
    const conditionMap = {}
    for (const condition of ['types', 'default', 'import']) {
      const value = entry[condition]
      if (condition === 'types') {
        if (typeof value !== 'string') {
          fail(`exports[${JSON.stringify(subpath)}].types is missing`)
          continue
        }
        conditionMap.types = value
        if (!exportTargetExists(value, memberNames)) {
          fail(`exports[${JSON.stringify(subpath)}].types names missing package/${value.replace(/^\.\//u, '')}`)
        }
      } else if (condition === 'default') {
        if (typeof value !== 'string') {
          fail(`exports[${JSON.stringify(subpath)}].default is missing`)
          continue
        }
        conditionMap.default = value
        if (!exportTargetExists(value, memberNames)) {
          fail(`exports target ${value} is not in the tarball`)
        }
      } else if (value !== undefined) {
        if (typeof value !== 'string') {
          fail(`exports[${JSON.stringify(subpath)}].import must point to a file`)
          continue
        }
        conditionMap.import = value
        if (!exportTargetExists(value, memberNames)) {
          fail(`exports target ${value} is not in the tarball`)
        }
      }
    }
    conditions[subpath] = conditionMap
    if (typeof entry.types === 'string' && subpath !== './package.json' && !subpath.includes('*')) {
      probes.push({ subpath, types: entry.types })
    }
  }
  return { conditions, probes }
}

/**
 * Verify the public types of a packed tarball under its actual package name.
 * @param tarball - packed archive.
 * @param options - `{ expectedPackageName?, keep? }`.
 * @returns `{ ok, packageName, conditions, ... }`; throws with all failures.
 */
export async function verifyPackedTypes(tarball, options = {}) {
  const { expectedPackageName, keep = process.env.DSH_ENGINEERING_KEEP === '1' } = options
  const reader = await openTarGz(tarball, { maxArchiveBytes: 512 * 1024 * 1024 })
  const manifest = reader.has('package/package.json')
    ? await reader.read('package/package.json', { maxBytes: 1024 * 1024 }) : undefined
  if (manifest === undefined) throw new Error('[pack:types] the tarball has no package/package.json')
  let pkg
  try {
    pkg = JSON.parse(manifest.toString('utf8'))
  } catch (error) {
    throw new Error(`[pack:types] invalid package/package.json: ${error instanceof Error ? error.message : String(error)}`)
  }
  const packageName = validatePackedPackageName(pkg?.name, 'tarball package name')
  if (expectedPackageName !== undefined) {
    const expected = validatePackedPackageName(expectedPackageName, 'expected package name')
    if (packageName !== expected) {
      throw new Error(`[pack:types] tarball package name ${JSON.stringify(packageName)} != expected ${JSON.stringify(expected)}`)
    }
  }

  const memberNames = new Set(reader.keys())
  const failures = []
  const fail = message => failures.push(message)

  const declarations = [...memberNames].filter(name => /^package\/lib\/types\/.*\.d\.ts$/u.test(name))
  if (declarations.length === 0) fail('the tarball ships no lib/types/**/*.d.ts')
  for (const name of declarations) {
    const source = (await reader.read(name, { maxBytes: 16 * 1024 * 1024 })).toString('utf8')
    for (const specifier of specifiers(source)) {
      if (specifier.startsWith('@dsh-plugin-multi-root-workspace/')) {
        fail(`${name} imports private workspace package ${JSON.stringify(specifier)}`)
        continue
      }
      if (/(^|\/)src\//u.test(specifier) || specifier.endsWith('.ts')) {
        fail(`${name} references repository source path ${JSON.stringify(specifier)}`)
        continue
      }
      if (!specifier.startsWith('.')) continue
      const target = resolveMember(name, specifier, memberNames)
      if (target === undefined || (!target.endsWith('.d.ts') && !target.endsWith('.json'))) {
        fail(`${name} imports ${JSON.stringify(specifier)}, which is not packed as a declaration`)
      }
    }
  }

  const { conditions, probes } = collectExportConditions(pkg, memberNames, fail)

  const root = join(REPO_ROOT, '.engineering', 'packed-types', `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  const extractRoot = join(root, 'extract')
  const packageRoot = join(root, 'node_modules', ...packageName.split('/'))
  try {
    await reader.extractTo(extractRoot, { maxBytes: 512 * 1024 * 1024 })
    const extracted = join(extractRoot, 'package')
    if (!existsSync(join(extracted, 'package.json'))) {
      throw new Error(`[pack:types] ${tarball} did not extract a package/ directory`)
    }
    mkdirSync(dirname(packageRoot), { recursive: true })
    renameSync(extracted, packageRoot)
    const probe = probes.map(({ subpath }, index) => {
      const specifier = specifierForSubpath(packageName, subpath)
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
    if (result.code !== 0) fail(`tsc could not resolve every public export of ${packageName} in the packed artifact`)
  } finally {
    if (!keep) rmSync(root, { recursive: true, force: true })
    else console.log(`[pack:types] kept consumer at ${root}`)
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(`[pack:types] FAIL ${failure}`)
    throw new Error(`[pack:types] ${failures.length} packed type problem(s)`)
  }
  console.log(`[pack:types] ${declarations.length} declaration file(s); ${probes.length} public export(s) resolve from the tarball`)
  return {
    ok: true,
    packageName,
    packageRoot,
    declarations: declarations.length,
    publicExports: probes.length,
    exports: probes.sort((left, right) => (left.subpath < right.subpath ? -1 : left.subpath > right.subpath ? 1 : 0)),
    conditions,
  }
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
