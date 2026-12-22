#!/usr/bin/env node
/**
 * Production isolation gate: audits the latest retained dual artifacts and the
 * build metafiles emitted by tsdown.
 *
 * Usage: node scripts/check-production-isolation.mjs [--json] [--help]
 */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { emitJson, runningAsJsonChild, runJsonChild } from './lib/artifact-cli.mjs'
import { findLatestDualArtifacts } from './lib/artifact-parity.mjs'
import { auditBuildMetafiles, auditPackedIsolation } from './lib/production-isolation.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const METAFILE_ROOT = join(REPO_ROOT, '.engineering', 'metafile')
const USAGE = `Usage: node scripts/check-production-isolation.mjs [--json] [--help]

Audits the latest retained scoped and alias tarballs under
.engineering/artifacts/dual/<latest>/ together with the three tsdown build
metafiles under .engineering/metafile/ (host, wsl-bridge, client).

Checks packed executable reachability, conditional exports, AST environment
reads, dynamic import/require and evaluation targets, hidden test hooks,
sourcemaps, test/experimental paths, metafile digests and production/test graph
separation. Exits 1 when any failure is found.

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

function packageSummary(audit) {
  return {
    ok: audit.ok,
    packageName: audit.packageName,
    version: audit.version,
    conditions: audit.conditions,
    chunks: audit.chunks,
    envNames: audit.envNames,
    dynamicImports: audit.dynamicImports,
    testModules: audit.testModules,
    failures: audit.failures,
  }
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[check-production-isolation] ${error instanceof Error ? error.message : String(error)}`)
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
    const pair = findLatestDualArtifacts({ root: REPO_ROOT })
    if (pair === undefined) {
      throw new Error('no retained dual artifact pair under .engineering/artifacts/dual; run build:artifacts first')
    }
    const metafiles = auditBuildMetafiles({ root: REPO_ROOT, metafileRoot: METAFILE_ROOT })
    const scoped = await auditPackedIsolation({
      tarball: pair.scopedTarball,
      packageName: pair.scoped.name,
      root: REPO_ROOT,
      metafileRoot: METAFILE_ROOT,
    })
    const alias = await auditPackedIsolation({
      tarball: pair.aliasTarball,
      packageName: pair.alias.name,
      root: REPO_ROOT,
      metafileRoot: METAFILE_ROOT,
    })
    const failures = [
      ...metafiles.failures.map(item => `metafiles: ${item}`),
      ...scoped.failures.map(item => `scoped: ${item}`),
      ...alias.failures.map(item => `alias: ${item}`),
    ]
    result = {
      ok: failures.length === 0,
      command: 'check-production-isolation',
      source: 'latest',
      directory: pair.dir,
      metafileRoot: '.engineering/metafile',
      metafiles,
      packages: {
        scoped: packageSummary(scoped),
        alias: packageSummary(alias),
      },
      summary: {
        packages: 2,
        chunks: {
          scoped: { reachable: scoped.chunks.reachable.length, unreachable: scoped.chunks.unreachable.length },
          alias: { reachable: alias.chunks.reachable.length, unreachable: alias.chunks.unreachable.length },
        },
        envNames: [...new Set([...scoped.envNames, ...alias.envNames])].sort(),
        testModules: [...new Set([...scoped.testModules, ...alias.testModules, ...metafiles.testModules])].sort(),
        failureCount: failures.length,
      },
      failures,
    }
  } catch (error) {
    failure = error
  }

  if (failure !== undefined) {
    const message = failure instanceof Error ? failure.message : String(failure)
    if (options.json) {
      emitJson({ ok: false, command: 'check-production-isolation', error: message, failures: [message] })
    } else {
      console.error(`[check-production-isolation] FAIL ${message}`)
    }
    process.exit(1)
  }

  if (options.json) {
    emitJson(result)
  } else {
    console.log(`[check-production-isolation] artifacts ${result.directory}`)
    for (const [key, audit] of Object.entries(result.packages)) {
      const label = key === 'scoped' ? 'scoped' : 'alias '
      console.log(`  ${label}: ${audit.packageName}@${audit.version} chunks=${audit.chunks.reachable.length}${audit.chunks.unreachable.length > 0 ? ` unreachable=${audit.chunks.unreachable.length}` : ''} env=${audit.envNames.length} dynamic=${audit.dynamicImports.length}`)
    }
    console.log(`  metafiles: ${Object.keys(result.metafiles.faces).join(', ')} modules=${Object.values(result.metafiles.faces).reduce((sum, face) => sum + face.modules, 0)}`)
    console.log(`  env names: ${result.summary.envNames.join(', ')}`)
    if (result.failures.length > 0) {
      for (const item of result.failures) console.error(`[check-production-isolation] FAIL ${item}`)
      process.exit(1)
    }
    console.log('[check-production-isolation] packed isolation and metafile audit passed')
  }
  if (!result.ok) process.exit(1)
}

await main()
