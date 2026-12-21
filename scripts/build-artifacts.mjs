#!/usr/bin/env node
/**
 * S6-6B: build both complete npm distribution artifacts from one immutable build.
 *
 * Usage: node scripts/build-artifacts.mjs [--json] [--fresh] [--help]
 */

import { fileURLToPath } from 'node:url'
import { createDualArtifacts, verifyArtifactPair } from './lib/artifact-parity.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'
import { verifyPackedTypes } from './check-packed-types.mjs'
import { emitJson, runningAsJsonChild, runJsonChild } from './lib/artifact-cli.mjs'
import { resolve } from 'node:path'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const USAGE = `Usage: node scripts/build-artifacts.mjs [--json] [--fresh] [--help]

Builds the scoped and alias distribution tarballs from the same immutable
production build, verifies their normalized parity and checks packed types for
both packages.

Options:
  --json    print one machine-readable JSON summary on stdout
  --fresh   ignore retained dual artifacts and re-pack both staging trees
  --help    show this help
`

function parseArgs(argv) {
  const options = { json: false, fresh: false, help: false }
  for (const arg of argv) {
    if (arg === '--json') options.json = true
    else if (arg === '--fresh') options.fresh = true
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
    console.error(`[build-artifacts] ${error instanceof Error ? error.message : String(error)}`)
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
    const pair = await createDualArtifacts({
      root: REPO_ROOT,
      policy: resolveResourcePolicy(),
      fresh: options.fresh,
    })
    const verification = await verifyArtifactPair(pair.scopedTarball, pair.aliasTarball, { root: REPO_ROOT })
    await verifyPackedTypes(pair.scopedTarball)
    await verifyPackedTypes(pair.aliasTarball)
    result = {
      ok: true,
      command: 'build-artifacts',
      reused: pair.reused,
      directory: pair.dir,
      manifest: pair.manifestFile,
      scoped: pair.scoped,
      alias: pair.alias,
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
      emitJson({ ok: false, command: 'build-artifacts', error: message })
    } else {
      console.error(`[build-artifacts] FAIL ${message}`)
    }
    process.exit(1)
  }
  if (options.json) {
    emitJson(result)
  } else {
    console.log(`[build-artifacts] artifacts ${result.reused ? 'reused' : 'packed'} in ${result.directory}`)
    console.log(`  scoped: ${result.scoped.name}@${result.scoped.version} ${resolve(result.scoped.path)} sha256=${result.scoped.sha256}`)
    console.log(`  alias:  ${result.alias.name}@${result.alias.version} ${resolve(result.alias.path)} sha256=${result.alias.sha256}`)
    console.log(`  manifest: ${result.manifest}`)
    console.log(`  normalized comparison digest: ${result.normalized.comparisonDigest} (${result.normalized.memberCount} members)`)
    console.log(`  allowed differences: ${result.normalized.allowedDifferences.map(item => item.path).join(', ')}`)
    console.log('[build-artifacts] parity and packed types passed for both artifacts')
  }
}

await main()
