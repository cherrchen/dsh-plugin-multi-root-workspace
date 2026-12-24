#!/usr/bin/env node
/**
 * S6-6B/S6-6C: isolated consumer smoke for both distribution artifacts.
 *
 * Uses the retained dual pair (building it when absent), verifies pair parity,
 * extracts each tarball into a clean consumer tree, imports every public export,
 * rejects the unexported internal subpath, and runs mixed-install, symlink-drift
 * and tamper negative checks. The full behavior battery remains `smoke:packed`.
 *
 * Usage: node scripts/smoke-packed-dual.mjs [--json] [--help]
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createDualArtifacts, findLatestDualArtifacts, verifyArtifactPair, verifyPackedConsumption,
} from './lib/artifact-parity.mjs'
import { emitJson, runningAsJsonChild, runJsonChild } from './lib/artifact-cli.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const USAGE = `Usage: node scripts/smoke-packed-dual.mjs [--json] [--help]

Loads the latest retained dual-artifact pair (or builds it when absent), then
runs isolated consumer extraction, public export imports, unexported subpath
rejection, cordis row resolution and negative installation/tamper checks for
both the scoped and alias packages. Does not run the full behavior battery.

Options:
  --json    print one machine-readable JSON summary on stdout
  --help    show this help
`

function parseArgs(argv) {
  const options = { json: false, help: false }
  for (const arg of argv) {
    if (arg === '--json') options.json = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`unknown argument ${JSON.stringify(arg)}`)
  }
  return options
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[smoke:packed:dual] ${error instanceof Error ? error.message : String(error)}`)
    console.error(USAGE)
    process.exit(2)
  }
  if (options.help) {
    console.log(USAGE)
    return
  }
  if (options.json && !runningAsJsonChild()) {
    process.exitCode = runJsonChild(import.meta.url, process.argv.slice(2))
    return
  }
  let result
  let failure
  try {
    let pair = findLatestDualArtifacts({ root: REPO_ROOT })
    let source = 'latest'
    if (pair === undefined) {
      pair = await createDualArtifacts({ root: REPO_ROOT, policy: resolveResourcePolicy() })
      source = 'built'
    }
    const verification = await verifyArtifactPair(pair.scopedTarball, pair.aliasTarball, {
      root: REPO_ROOT,
      requireManifest: true,
    })
    const consumption = await verifyPackedConsumption(pair.scopedTarball, pair.aliasTarball, {
      root: REPO_ROOT,
      keep: process.env.DSH_ENGINEERING_KEEP === '1',
    })
    result = {
      ok: true,
      command: 'smoke-packed-dual',
      source,
      directory: pair.dir,
      manifest: pair.manifestFile,
      scoped: { name: verification.scoped.name, version: verification.scoped.version, tarball: resolve(pair.scopedTarball) },
      alias: { name: verification.alias.name, version: verification.alias.version, tarball: resolve(pair.aliasTarball) },
      verification,
      consumption,
    }
  } catch (error) {
    failure = error
  }
  if (failure !== undefined) {
    const message = failure instanceof Error ? failure.message : String(failure)
    if (options.json) {
      emitJson({ ok: false, command: 'smoke-packed-dual', error: message })
    } else {
      console.error(`[smoke:packed:dual] FAIL ${message}`)
    }
    process.exit(1)
  }
  if (options.json) {
    emitJson(result)
  } else {
    console.log(`[smoke:packed:dual] pair ${result.source}: ${result.directory}`)
    for (const item of result.consumption.packages) {
      console.log(`  ${item.name}: ${item.imported.length} export import(s), unexported=${item.unexportedCode}, rows=${item.rowSpecifiers.length}, loader=${item.clientLoaderIds.join(',')}`)
    }
    console.log('[smoke:packed:dual] isolated consumer checks passed for both artifacts')
  }
}

await main()
