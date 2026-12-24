#!/usr/bin/env node
/** S6-6 certification evidence gate: validate sealed records and exact target coverage. */

import { pathToFileURL } from 'node:url'
import { REPO_ROOT, checkCertificationRegistry } from './lib/certification.mjs'

function parseArgs(args) {
  const options = { json: false, requireCertified: false, requireArtifactManifest: false, commit: 'HEAD', profile: undefined }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') options.json = true
    else if (arg === '--require-certified') options.requireCertified = true
    else if (arg === '--require-artifact-manifest') options.requireArtifactManifest = true
    else if (arg === '--commit') {
      const value = args[++index]
      if (value === undefined || value.length === 0) throw new Error('--commit requires a revision')
      options.commit = value
    } else if (arg === '--profile') {
      const value = args[++index]
      if (value === undefined || value.trim().length === 0) throw new Error('--profile requires a profile id')
      options.profile = value
    } else if (arg === '--help') {
      console.log('usage: node scripts/check-certification.mjs [--json] [--commit <rev>] [--profile <id>] [--require-certified] [--require-artifact-manifest]')
      process.exit(0)
    } else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

function printBounded(label, values, limit = 20) {
  for (const value of values.slice(0, limit)) console.log(`  ${label} ${value}`)
  if (values.length > limit) console.log(`  ${label} ... ${values.length - limit} more`)
}

export function main(args = process.argv.slice(2), root = REPO_ROOT) {
  const options = parseArgs(args)
  const result = checkCertificationRegistry(root, {
    commit: options.commit,
    ...(options.profile === undefined ? {} : { profile: options.profile }),
  })
  if (options.json) console.log(JSON.stringify(result, null, 2))
  else {
    console.log(`[certification:check] commit=${result.testedCommit.slice(0, 12)} profile=${result.profile?.id ?? 'full'} records=${result.records} current=${result.currentRecords} stale=${result.staleRecords} certified=${result.certified}/${result.targets} certification=${result.certification}`)
    console.log(`[certification:check] requirements=${result.requirements} covered=${result.covered} missing=${result.missing.length} conflicts=${result.conflicts.length} missingSlots=${result.missingRequirements.length} conflictSlots=${result.conflictRequirements.length} staleArtifacts=${result.staleArtifactRecords} manifest=${result.artifactManifest === null ? 'missing' : 'present'}`)
    console.log(`[certification:check] distribution=${JSON.stringify(result.distributions)}`)
    for (const verdict of result.verdicts) {
      if (verdict.status !== 'PASS' || !verdict.certified) {
        const details = []
        if (verdict.reason !== undefined) details.push(verdict.reason)
        if (verdict.required !== undefined) details.push(`${verdict.covered ?? 0}/${verdict.required}`)
        if ((verdict.missing?.length ?? 0) > 0) details.push(`missing=${verdict.missing.length}`)
        if ((verdict.conflicts?.length ?? 0) > 0) details.push(`conflicts=${verdict.conflicts.length}`)
        console.log(`  ${verdict.status} certified=${verdict.certified} ${verdict.targetId}${details.length === 0 ? '' : `: ${details.join('; ')}`}`)
      }
    }
    printBounded('missing-target', result.missing)
    printBounded('conflict-target', result.conflicts)
    printBounded('missing-slot', result.missingRequirements, 10)
    printBounded('conflict-slot', result.conflictRequirements, 10)
  }
  if (options.requireArtifactManifest && result.artifactManifest === null) {
    console.error('[certification:check] a current dual-artifact manifest is required')
    return 1
  }
  const expectedTargets = result.profile?.expectedTargets ?? 19
  const required = result.certification === true
    && result.targets === expectedTargets
    && result.certified === expectedTargets
    && result.artifactManifest !== null
    && result.missing.length === 0
    && result.conflicts.length === 0
    && result.staleArtifactRecords === 0
  if (options.requireCertified && !required) {
    console.error('[certification:check] required exact Host certification is incomplete; no cross-target extrapolation is allowed')
    return 1
  }
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`[certification:check] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
