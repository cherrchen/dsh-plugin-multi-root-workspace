#!/usr/bin/env node
/**
 * S6-6B/S6-6C: verify the latest dual-artifact pair (or build it when absent).
 *
 * Usage: node scripts/check-artifact-parity.mjs [--json] [--help]
 */

import { createHash } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyPackedTypes } from './check-packed-types.mjs'
import {
  ALIAS_PACKAGE_NAME, SCOPED_PACKAGE_NAME,
  createDualArtifacts, findLatestDualArtifacts, verifyArtifactPair,
} from './lib/artifact-parity.mjs'
import { auditBuildMetafiles, auditPackedIsolation } from './lib/production-isolation.mjs'
import { emitJson, runningAsJsonChild, runJsonChild } from './lib/artifact-cli.mjs'
import { resolveResourcePolicy } from './lib/resource-policy.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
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

async function computeIsolation(pair) {
  const metafiles = auditBuildMetafiles({ root: REPO_ROOT, metafileRoot: METAFILE_ROOT })
  const scoped = await auditPackedIsolation({
    tarball: pair.scopedTarball, packageName: SCOPED_PACKAGE_NAME, root: REPO_ROOT, metafileRoot: METAFILE_ROOT,
  })
  const alias = await auditPackedIsolation({
    tarball: pair.aliasTarball, packageName: ALIAS_PACKAGE_NAME, root: REPO_ROOT, metafileRoot: METAFILE_ROOT,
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
  const summaryDigest = createHash('sha256').update(stableJson({ ok, checks, packages })).digest('hex')
  return { isolation: { ok, failures, checks, packages, summaryDigest }, metafiles, scoped, alias }
}

async function verifyIsolation(pair) {
  const computed = await computeIsolation(pair)
  const recorded = pair.manifest?.isolation
  if (recorded === null || typeof recorded !== 'object') throw new Error('dual manifest lacks isolation audit')
  if (recorded.ok !== computed.isolation.ok || !computed.isolation.ok) {
    throw new Error(`isolation audit failed: ${computed.isolation.failures.join('; ') || 'manifest is not ok'}`)
  }
  if (recorded.summaryDigest !== computed.isolation.summaryDigest) throw new Error('dual manifest isolation summary digest does not match current audit')
  if (!Array.isArray(recorded.checks) || !Array.isArray(recorded.packages)
    || JSON.stringify(recorded.checks.map(({ id, ok: value }) => ({ id, ok: value }))) !== JSON.stringify(computed.isolation.checks)
    || JSON.stringify(recorded.packages.map(({ name, ok: value }) => ({ name, ok: value }))) !== JSON.stringify(computed.isolation.packages)) {
    throw new Error('dual manifest isolation checks/packages do not match current audit')
  }
  return { ...computed.isolation, metafiles: computed.metafiles, scoped: computed.scoped, alias: computed.alias }
}
const USAGE = `Usage: node scripts/check-artifact-parity.mjs [--json] [--help]

Reads .engineering/artifacts/dual/<latest>/manifest.json, building the pair via
scripts/lib/artifact-parity.mjs when no retained pair exists, then verifies
normalized member parity, manifest provenance (including required build
metafiles under .engineering/metafile/*.json) and packed types under each
package's actual name for both packages.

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
      pair = await createDualArtifacts({
        root: REPO_ROOT,
        policy: resolveResourcePolicy(),
        requireMetafiles: true,
      })
      const { isolation } = await computeIsolation(pair)
      if (!isolation.ok) throw new Error(`isolation audit failed: ${isolation.failures.join('; ')}`)
      const manifest = { ...pair.manifest, isolation }
      writeJsonAtomic(pair.manifestFile, manifest)
      pair.manifest = manifest
      source = 'built'
    }
    const verification = await verifyArtifactPair(pair.scopedTarball, pair.aliasTarball, {
      root: REPO_ROOT,
      requireManifest: true,
      requireMetafiles: true,
    })
    const isolation = await verifyIsolation(pair)
    await verifyPackedTypes(pair.scopedTarball, { expectedPackageName: SCOPED_PACKAGE_NAME })
    await verifyPackedTypes(pair.aliasTarball, { expectedPackageName: ALIAS_PACKAGE_NAME })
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
      provenance: verification.provenance?.provenance ?? pair.manifest?.provenance ?? null,
      isolation: {
        ok: isolation.ok,
        checks: isolation.checks,
        packages: isolation.packages,
        summaryDigest: isolation.summaryDigest,
        envNames: [...new Set([...isolation.scoped.envNames, ...isolation.alias.envNames])].sort(),
      },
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
    console.log(`  isolation: ${result.isolation.ok ? 'pass' : 'fail'} summary=${result.isolation.summaryDigest}`)
    console.log('[check-artifact-parity] parity and packed types passed for both artifacts')
  }
}

await main()
