// @ts-nocheck
/**
 * Read-only Profile composition inspection shared by the management plane and
 * the controlled activation entry.
 *
 * The single artifact must refuse to activate the shared Core while a legacy
 * multi-root package or any provider-replacing bundle is selected in the same
 * Profile: one Profile must never end up with two logical management planes or
 * two provider compositions. This inspection is a pre-activation gate; it does
 * not modify the Profile and does not claim to prevent the pinned DSH host from
 * composing such rows (that residual F01/F03 risk is measured and reported).
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function readJsonFile (path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

export function providerReplacingPatch (text) {
  return /-\s*id:\s*(fs-sandbox|sandbox)\s*\n\s*disabled:\s*true/m.test(text) ||
    /name:\s*[^\n]*(fs-provider|sandbox-provider)\.mjs/.test(text)
}

export function inspectProfileConflicts (profileDir, artifactName) {
  const manifest = readJsonFile(join(profileDir, 'package.json')) ?? {}
  const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const dependencies = Object.keys(manifest.dependencies ?? {})
  const conflicts = []
  for (const dep of dependencies) {
    if (dep === artifactName) continue
    if (/multi-root-workspace/.test(dep) && !dep.startsWith('dsh-plugin-multi-root-workspace')) conflicts.push({ kind: 'legacy-package-dependency', name: dep, reason: 'legacy multi-root package remains installed in the same Profile' })
  }
  for (const bundle of bundles) {
    if (bundle === artifactName) continue
    const dir = join(profileDir, 'node_modules', bundle)
    if (!existsSync(join(dir, 'package.json'))) continue
    const bundleManifest = readJsonFile(join(dir, 'package.json')) ?? {}
    if (/multi-root-workspace/.test(String(bundleManifest.name ?? '')) && !String(bundleManifest.name).startsWith('dsh-plugin-multi-root-workspace')) {
      conflicts.push({ kind: 'legacy-package-selected', name: String(bundleManifest.name), reason: 'legacy multi-root package is selected in the same Profile' })
    }
    const patchRel = bundleManifest.dsh?.bundle?.patch
    if (typeof patchRel !== 'string') continue
    let text = ''
    try { text = readFileSync(join(dir, patchRel), 'utf8') } catch { continue }
    if (providerReplacingPatch(text)) conflicts.push({ kind: 'provider-replacing-bundle', name: bundle, path: join(dir, patchRel), reason: 'a selected bundle replaces the native fs/sandbox providers' })
  }
  return { bundles, dependencies, conflicts }
}