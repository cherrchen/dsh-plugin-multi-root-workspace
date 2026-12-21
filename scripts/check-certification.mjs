#!/usr/bin/env node
/** S6-6 certification evidence gate: validate sealed records and exact target coverage. */

import { pathToFileURL } from 'node:url'
import { REPO_ROOT, checkCertificationRegistry } from './lib/certification.mjs'

function parseArgs(args) {
  const options = { json: false, requireCertified: false, commit: 'HEAD' }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') options.json = true
    else if (arg === '--require-certified') options.requireCertified = true
    else if (arg === '--commit') options.commit = args[++index]
    else if (arg === '--help') {
      console.log('usage: node scripts/check-certification.mjs [--json] [--commit <rev>] [--require-certified]')
      process.exit(0)
    } else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

export function main(args = process.argv.slice(2), root = REPO_ROOT) {
  const options = parseArgs(args)
  const result = checkCertificationRegistry(root, { commit: options.commit })
  if (options.json) console.log(JSON.stringify(result, null, 2))
  else {
    console.log(`[certification:check] commit=${result.testedCommit.slice(0, 12)} records=${result.records} current=${result.currentRecords} stale=${result.staleRecords} certified=${result.certified}/${result.targets} certification=${result.certification}`)
    console.log(`[certification:check] distribution=${JSON.stringify(result.distributions)}`)
    for (const verdict of result.verdicts) {
      if (verdict.status !== 'PASS') console.log(`  ${verdict.status} ${verdict.targetId}${verdict.reason === undefined ? '' : `: ${verdict.reason}`}`)
    }
  }
  if (options.requireCertified && !result.certification) {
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
