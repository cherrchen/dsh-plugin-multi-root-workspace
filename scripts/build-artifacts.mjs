#!/usr/bin/env node
/**
 * S6-6B: build both complete npm distribution artifacts from one immutable build.
 *
 * Usage: node scripts/build-artifacts.mjs [--json] [--fresh] [--help]
 */

import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  ALIAS_PACKAGE_NAME, SCOPED_PACKAGE_NAME, createDualArtifacts, verifyArtifactPair,
} from './lib/artifact-parity.mjs'
import { auditBuildMetafiles, auditPackedIsolation } from './lib/production-isolation.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'
import { verifyPackedTypes } from './check-packed-types.mjs'
import { emitJson, runningAsJsonChild, runJsonChild } from './lib/artifact-cli.mjs'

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

const METAFILE_ROOT = join(REPO_ROOT, '.engineering', 'metafile')

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function writeJsonAtomic(file, value) {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`)
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

async function auditIsolation(pair) {
  const metafiles = auditBuildMetafiles({ root: REPO_ROOT, metafileRoot: METAFILE_ROOT })
  const scoped = await auditPackedIsolation({
    tarball: pair.scopedTarball,
    packageName: SCOPED_PACKAGE_NAME,
    root: REPO_ROOT,
    metafileRoot: METAFILE_ROOT,
  })
  const alias = await auditPackedIsolation({
    tarball: pair.aliasTarball,
    packageName: ALIAS_PACKAGE_NAME,
    root: REPO_ROOT,
    metafileRoot: METAFILE_ROOT,
  })
  const checks = [
    { id: 'build-metafiles', ok: metafiles.ok },
    { id: 'scoped-production-isolation', ok: scoped.ok },
    { id: 'alias-production-isolation', ok: alias.ok },
  ].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  const packages = [
    { name: SCOPED_PACKAGE_NAME, ok: scoped.ok },
    { name: ALIAS_PACKAGE_NAME, ok: alias.ok },
  ].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const failures = [
    ...metafiles.failures.map(item => `metafiles: ${item}`),
    ...scoped.failures.map(item => `scoped: ${item}`),
    ...alias.failures.map(item => `alias: ${item}`),
  ]
  const ok = failures.length === 0
  const isolation = {
    ok,
    failures,
    checks,
    packages,
    summaryDigest: createHash('sha256').update(stableJson({
      ok,
      checks: checks.map(({ id, ok: passed }) => ({ id, ok: passed })),
      packages: packages.map(({ name, ok: passed }) => ({ name, ok: passed })),
    })).digest('hex'),
  }
  return { isolation, metafiles, scoped, alias }
}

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
      requireMetafiles: true,
    })
    const { isolation, metafiles, scoped, alias } = await auditIsolation(pair)
    if (!isolation.ok) throw new Error(`production isolation failed: ${isolation.failures.join('; ')}`)
    const manifest = { ...pair.manifest, isolation }
    writeJsonAtomic(pair.manifestFile, manifest)
    pair.manifest = manifest
    const verification = await verifyArtifactPair(pair.scopedTarball, pair.aliasTarball, {
      root: REPO_ROOT,
      manifest,
      requireMetafiles: true,
    })
    await verifyPackedTypes(pair.scopedTarball, { expectedPackageName: SCOPED_PACKAGE_NAME })
    await verifyPackedTypes(pair.aliasTarball, { expectedPackageName: ALIAS_PACKAGE_NAME })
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
      provenance: manifest.provenance,
      isolation,
      verification,
      types: { scoped: 'pass', alias: 'pass' },
      isolationSummary: {
        metafiles: metafiles.faces,
        scopedChunks: scoped.chunks,
        aliasChunks: alias.chunks,
        envNames: [...new Set([...scoped.envNames, ...alias.envNames])].sort(),
      },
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
    console.log(`  isolation: ${result.isolation.ok ? 'pass' : 'fail'} (${result.isolation.checks.map(check => `${check.id}=${check.ok}`).join(', ')})`)
    console.log(`  allowed differences: ${result.normalized.allowedDifferences.map(item => item.path).join(', ')}`)
    console.log('[build-artifacts] parity and packed types passed for both artifacts')
  }
}

await main()
