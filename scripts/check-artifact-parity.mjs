#!/usr/bin/env node
/**
 * S6-6B/S6-6C: verify the latest dual-artifact pair (or build it when absent).
 *
 * Usage: node scripts/check-artifact-parity.mjs [--json] [--help]
 */

import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyPackedTypes } from './check-packed-types.mjs'
import {
  createDualArtifacts, findLatestDualArtifacts, verifyArtifactPair,
} from './lib/artifact-parity.mjs'
import { emitJson, runningAsJsonChild, runJsonChild } from './lib/artifact-cli.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const USAGE = `Usage: node scripts/check-artifact-parity.mjs [--json] [--help]

Reads .engineering/artifacts/dual/<latest>/manifest.json, building the pair via
scripts/lib/artifact-parity.mjs when no retained pair exists, then verifies
normalized member parity and packed types for both packages.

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
    console.error(`[check-artifact-parity] ${error instanceof Error ? error.message : String(error)}`)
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
    const verification = await verifyArtifactPair(pair.scopedTarball, pair.aliasTarball, { root: REPO_ROOT })
    await verifyPackedTypes(pair.scopedTarball)
    await verifyPackedTypes(pair.aliasTarball)
    result = {
      ok: true,
      command: 'check-artifact-parity',
      source,
      directory: pair.dir,
      manifest: pair.manifestFile,
      scoped: {
        name: verification.scoped.name,
        version: verification.scoped.version,
        tarball: resolve(pair.scopedTarball),
        sha256: pair.scoped.sha256,
        bytes: pair.scoped.bytes,
      },
      alias: {
        name: verification.alias.name,
        version: verification.alias.version,
        tarball: resolve(pair.aliasTarball),
        sha256: pair.alias.sha256,
        bytes: pair.alias.bytes,
      },
      build: pair.build,
      normalized: pair.normalized,
      verification,
      types: { scoped: 'pass', alias: 'pass' },
    }
  } catch (error) {
    failure = error
  }
  if (failure !== undefined) {
    const message = failure instanceof Error ? failure.message : String(failure)
    if (options.json) {
      emitJson({ ok: false, command: 'check-artifact-parity', error: message })
    } else {
      console.error(`[check-artifact-parity] FAIL ${message}`)
    }
    process.exit(1)
  }
  if (options.json) {
    emitJson(result)
  } else {
    console.log(`[check-artifact-parity] pair ${result.source}: ${result.directory}`)
    console.log(`  scoped: ${result.scoped.name}@${result.scoped.version} sha256=${result.scoped.sha256}`)
    console.log(`  alias:  ${result.alias.name}@${result.alias.version} sha256=${result.alias.sha256}`)
    console.log(`  normalized comparison digest: ${result.normalized.comparisonDigest} (${result.normalized.memberCount} members)`)
    console.log('[check-artifact-parity] parity and packed types passed for both artifacts')
  }
}

await main()
