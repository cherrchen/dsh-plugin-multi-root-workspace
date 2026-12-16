#!/usr/bin/env node
/** acceptance:evidence [record --input file.json | summary | check] [--json] */
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkEvidence, recordEvidence, summarizeEvidenceFrom } from './lib/acceptance-evidence.mjs'

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export function main(args = process.argv.slice(2), root = REPO_ROOT) {
  const command = args[0] && !args[0].startsWith('--') ? args[0] : 'check'
  try {
    if (command === 'record') {
      const index = args.indexOf('--input')
      if (index === -1 || !args[index + 1]) throw new Error('record requires --input <json>')
      const run = recordEvidence({ root, input: JSON.parse(readFileSync(args[index + 1], 'utf8')) })
      console.log(JSON.stringify({ recorded: run.runId, status: run.review.status }, null, 2))
      return 0
    }
    if (command === 'summary') {
      console.log(JSON.stringify(summarizeEvidenceFrom(root), null, 2))
      return 0
    }
    if (command !== 'check') throw new Error('usage: acceptance:evidence [record --input file.json | summary | check] [--json]')
    const result = checkEvidence({ root })
    if (args.includes('--json')) console.log(JSON.stringify(result, null, 2))
    else {
      const byClass = Object.entries(result.summary.acceptedByClass).map(([value, count]) => value + '=' + count).join(',')
      console.log('[acceptance:evidence] status=NOT_RUN certification=false runs=' + result.summary.total + ' accepted=' + result.summary.accepted + ' covered=' + result.summary.coveredCases + '/' + result.summary.cases + ' sharedLogicCases=' + result.summary.sharedLogicCases + ' acceptedByClass=' + byClass)
      for (const error of result.errors) console.error('[acceptance:evidence] ' + error.runId + ': ' + error.message)
    }
    return result.errors.length ? 1 : 0
  } catch (error) {
    console.error('[acceptance:evidence] ' + error.message)
    return 1
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main()
