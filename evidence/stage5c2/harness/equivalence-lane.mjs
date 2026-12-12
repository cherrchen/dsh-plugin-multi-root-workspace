#!/usr/bin/env node
/**
 * Stage 5C.2 scoped/unscoped normalized equivalence.
 *
 * The two editions must be the same source and runtime bytes; only the package
 * identity and the package-name/in patch reference may differ. Every lib/ file,
 * binary, activation overlay (normalized) and non-identity manifest entry must
 * match exactly.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const args = process.argv.slice(2)
const option = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined }
const scoped = resolve(option('scoped') ?? '')
const unscoped = resolve(option('unscoped') ?? '')
const outDir = resolve(option('out') ?? '')
if (!existsSync(scoped) || !existsSync(unscoped) || !outDir) throw new Error('--scoped --unscoped --out are required')
mkdirSync(outDir, { recursive: true })
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const walk = (root, current = root, out = []) => {
  for (const name of readdirSync(current).sort()) {
    const path = join(current, name)
    if (readdirSync(current, { withFileTypes: true }).find(entry => entry.name === name).isDirectory()) walk(root, path, out)
    else out.push(relative(root, path).split('\\').join('/'))
  }
  return out
}
const assertions = []
const expect = (name, condition, detail) => {
  assertions.push({ name, ok: condition === true, detail })
  process.stderr.write((condition === true ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n')
}

const filesA = walk(scoped)
const filesB = new Set(walk(unscoped))
const libFiles = filesA.filter(file => file.startsWith('lib/') || file.startsWith('bin/'))
const missing = libFiles.filter(file => !filesB.has(file))
expect('same_lib_and_bin_file_set', missing.length === 0, { missing })
const libMismatch = libFiles.filter(file => filesB.has(file) && sha(join(scoped, file)) !== sha(join(unscoped, file)))
expect('same_lib_and_bin_bytes', libMismatch.length === 0, { mismatch: libMismatch.slice(0, 5) })

const normalizePatch = path => readFileSync(path, 'utf8').replaceAll('@dsh-electron/dsh-plugin-multi-root-workspace', '<pkg>').replaceAll('dsh-plugin-multi-root-workspace', '<pkg>')
expect('normalized_default_patch_equal', normalizePatch(join(scoped, 'cordis.patch.yml')) === normalizePatch(join(unscoped, 'cordis.patch.yml')), null)
expect('normalized_activation_overlay_equal', normalizePatch(join(scoped, 'activation', 'host.patch.yml')) === normalizePatch(join(unscoped, 'activation', 'host.patch.yml')), null)

const manifestA = JSON.parse(readFileSync(join(scoped, 'core-manifest.json'), 'utf8'))
const manifestB = JSON.parse(readFileSync(join(unscoped, 'core-manifest.json'), 'utf8'))
const identityEntries = new Set(['cordis.patch.yml', 'package.json', 'core-manifest.json'])
const entryMap = manifest => new Map(manifest.files.map(entry => { const index = entry.lastIndexOf(':'); return [entry.slice(0, index), entry.slice(index + 1)] }))
const mapA = entryMap(manifestA); const mapB = entryMap(manifestB)
const manifestMismatch = [...mapA.keys()].filter(key => !identityEntries.has(key) && mapA.get(key) !== mapB.get(key))
expect('normalized_core_manifest_equal', manifestA.coreVersion === manifestB.coreVersion && manifestA.schema === manifestB.schema && manifestMismatch.length === 0, { coreVersion: [manifestA.coreVersion, manifestB.coreVersion], mismatch: manifestMismatch.slice(0, 5) })

const pkgA = JSON.parse(readFileSync(join(scoped, 'package.json'), 'utf8'))
const pkgB = JSON.parse(readFileSync(join(unscoped, 'package.json'), 'utf8'))
expect('package_identity_differs_only', pkgA.name === '@dsh-electron/dsh-plugin-multi-root-workspace' && pkgB.name === 'dsh-plugin-multi-root-workspace' && pkgA.version === pkgB.version, { scoped: pkgA.name, unscoped: pkgB.name })
const summary = { lane: 'equivalence', ok: assertions.every(item => item.ok), scoped, unscoped, files: filesA.length, assertions }
writeFileSync(join(outDir, 'equivalence-summary.json'), JSON.stringify(summary, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
