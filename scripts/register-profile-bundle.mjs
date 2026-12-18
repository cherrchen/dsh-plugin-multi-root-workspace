#!/usr/bin/env node
/**
 * Register (or unregister) this package as a profile bundle without a running Host.
 *
 * Why this exists: DSH Desktop's plugin page writes the package into the profile
 * `dependencies` first, and only a later "enable" step writes it into
 * `dsh.profile.bundles`. Enabling a *provider-replacement* bundle while the Host is
 * running cannot work — the old `fs-sandbox` / `sandbox` providers are still alive
 * when this bundle's providers register (see
 * docs/troubleshooting/desktop-install-missing-bundle.md). The supported recovery is
 * to register the bundle offline and let the next cold start compose it.
 *
 * This script performs exactly that offline write, atomically and idempotently, so a
 * user does not have to hand-edit the profile JSON.
 *
 * Usage:
 *   node scripts/register-profile-bundle.mjs                      # ~/.dsh, profile desktop
 *   node scripts/register-profile-bundle.mjs --dry-run            # show the plan only
 *   node scripts/register-profile-bundle.mjs --profile web        # any profile
 *   node scripts/register-profile-bundle.mjs --home /path/to/home # DSH_HOME override
 *   node scripts/register-profile-bundle.mjs --remove             # unregister
 *
 * The package name defaults to this repository's package.json `name`.
 */

import { readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF_DIR = dirname(fileURLToPath(import.meta.url))
const PACKAGE_ROOT = resolve(SELF_DIR, '..')

function readJson(path) {
  const text = readFileSync(path, 'utf8')
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error.message}`)
  }
}

function parseArgs(argv) {
  const options = {
    profile: 'desktop',
    home: process.env.DSH_HOME ?? join(homedir(), '.dsh'),
    packageName: undefined,
    remove: false,
    dryRun: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new Error(`${argument} requires a value`)
      index += 1
      return next
    }
    switch (argument) {
      case '--profile': options.profile = value(); break
      case '--home': options.home = value(); break
      case '--package': options.packageName = value(); break
      case '--remove': options.remove = true; break
      case '--dry-run': options.dryRun = true; break
      case '--help':
      case '-h':
        options.help = true
        break
      default: throw new Error(`unknown argument ${JSON.stringify(argument)}`)
    }
  }
  return options
}

/** Write preserved permissions through a temporary file, then rename into place. */
function writeJsonAtomic(path, value) {
  const mode = statSync(path).mode
  const temporary = `${path}.tmp-${process.pid}`
  try {
    writeFileSync(temporary, `${JSON.stringify(value, undefined, 2)}\n`, { mode })
    renameSync(temporary, path)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // The temporary file never existed.
    }
    throw error
  }
}

function bundlesOf(manifest) {
  const bundles = manifest?.dsh?.profile?.bundles
  return Array.isArray(bundles) ? bundles : undefined
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    const header = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]
    console.log(header.replace(/^#![^\n]*\n/, '').trim())
    return 0
  }

  const packageName = options.packageName ?? readJson(join(PACKAGE_ROOT, 'package.json')).name
  const profileDir = join(resolve(options.home), 'profiles', options.profile)
  const manifestPath = join(profileDir, 'package.json')

  let manifest
  try {
    manifest = readJson(manifestPath)
  } catch (error) {
    console.error(`dsh multi-root: cannot read the profile manifest at ${manifestPath}`)
    console.error(`  ${(error instanceof Error ? error.message : String(error))}`)
    console.error('  Start the profile once so DSH creates it, or pass --profile / --home for the right target.')
    return 1
  }

  const dependencies = manifest.dependencies ?? {}
  const installed = Object.keys(dependencies).includes(packageName)
  if (!options.remove && !installed) {
    console.error(`dsh multi-root: ${packageName} is not a dependency of profile "${options.profile}".`)
    console.error('  Install it first, e.g. through the Desktop plugin page or:')
    console.error(`    dsh plugin --profile ${options.profile} add ${packageName}`)
    return 1
  }

  const bundles = bundlesOf(manifest)
  if (bundles === undefined) {
    console.error(`dsh multi-root: ${manifestPath} has no dsh.profile.bundles array; refusing to guess its shape.`)
    return 1
  }

  const present = bundles.includes(packageName)
  const wanted = !options.remove
  if (present === wanted) {
    console.log(`dsh multi-root: ${packageName} is already ${wanted ? 'registered in' : 'absent from'} dsh.profile.bundles.`)
    console.log(`  ${manifestPath}`)
    return 0
  }

  const next = { ...manifest }
  next.dsh = { ...manifest.dsh }
  next.dsh.profile = { ...manifest.dsh.profile }
  next.dsh.profile.bundles = wanted ? [...bundles, packageName] : bundles.filter((name) => name !== packageName)

  console.log(`dsh multi-root: profile "${options.profile}" at ${profileDir}`)
  console.log(`  dsh.profile.bundles: [${next.dsh.profile.bundles.join(', ')}]`)

  if (options.dryRun) {
    console.log('  --dry-run: nothing written')
    return 0
  }

  writeJsonAtomic(manifestPath, next)
  console.log(`  ${wanted ? 'registered' : 'unregistered'} and written to ${manifestPath}`)
  console.log('')
  console.log('Next: fully quit DSH (Desktop: quit including the tray, then reopen), so the bundle is composed at startup.')
  console.log('Hot-enabling a provider-replacement bundle in a running Host cannot work by design; see')
  console.log('docs/troubleshooting/desktop-install-missing-bundle.md for the full explanation.')
  return 0
}

try {
  process.exitCode = main()
} catch (error) {
  console.error(`dsh multi-root: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
