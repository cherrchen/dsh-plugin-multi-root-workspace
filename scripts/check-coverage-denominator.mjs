#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditCoverageDenominator } from './lib/coverage-denominator.mjs'

const ROOT = resolve(dirname(dirname(fileURLToPath(import.meta.url))))

function usage() {
  console.log('usage: node scripts/check-coverage-denominator.mjs [--coverage-file path] [--json] [--help]')
  console.log('audits merged Istanbul coverage against every current production file and the exact static exclusions')
}

function parseArgs(argv) {
  let coverageFile
  let json = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') json = true
    else if (arg === '--help' || arg === '-h') { usage(); process.exit(0) }
    else if (arg === '--coverage-file') {
      coverageFile = argv[++index]
      if (coverageFile === undefined || coverageFile === '') throw new Error('--coverage-file requires a path')
    } else throw new Error(`unknown argument ${JSON.stringify(arg)}`)
  }
  return { coverageFile, json }
}

async function main(argv = process.argv.slice(2)) {
  const { coverageFile, json } = parseArgs(argv)
  const defaultDirectory = process.env.DSH_COVERAGE_DIR === undefined
    ? join(ROOT, 'coverage')
    : resolve(process.env.DSH_COVERAGE_DIR)
  const file = coverageFile ?? join(defaultDirectory, 'coverage-final.json')
  if (!existsSync(file)) {
    console.error(`[coverage] merged coverage file not found: ${file}`)
    process.exitCode = 1
    return
  }
  const audit = await auditCoverageDenominator({ root: ROOT, coverageFile: file })
  if (json) {
    console.log(JSON.stringify(audit, null, 2))
  } else {
    for (const failure of audit.failures) console.error(`[coverage] FAIL ${failure}`)
    const { total, required, covered, zeroHit, excluded, unaccounted, extra } = audit.counts
    console.log(`[coverage] denominator ${total} production files: ${required} required, ${covered} covered, ${zeroHit} zero-hit, ${excluded} excluded, ${unaccounted} unaccounted, ${extra} extra`)
  }
  if (!audit.ok) process.exitCode = 1
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    await main()
  } catch (error) {
    console.error(`[coverage] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
