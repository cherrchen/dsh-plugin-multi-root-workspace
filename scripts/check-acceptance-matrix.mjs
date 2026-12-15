#!/usr/bin/env node
/** acceptance:matrix [check] [--json] — plan only, never certification. */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { expandMatrix } from './lib/acceptance-matrix.mjs'
import { caseEntries } from './lib/acceptance-migration.mjs'

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export function main(args = process.argv.slice(2), root = REPO_ROOT) {
  const command = args[0] && !args[0].startsWith('--') ? args[0] : 'check'
  if (command !== 'check') { console.error('[acceptance:matrix] usage: acceptance:matrix [check] [--json]'); return 1 }
  try {
    const read = file => JSON.parse(readFileSync(join(root, file), 'utf8'))
    const model = read('scripts/acceptance/model.json')
    const certification = read('scripts/acceptance/certification.json')
    const stage = read('scripts/acceptance/stage-6.json')
    const result = expandMatrix({ root, model, certification, cases: caseEntries(root), stage })
    if (args.includes('--json')) console.log(JSON.stringify(result.summary ? { errors: result.errors, ...result.summary } : result, null, 2))
    else {
      console.log('[acceptance:matrix] status=NOT_RUN certification=false cases=' + stage.frozenDenominators.cases + ' targets=' + certification.targets.length + ' expansions=' + result.expansions?.length)
      for (const error of result.errors) console.error('[acceptance:matrix] ' + error)
    }
    return result.errors.length ? 1 : 0
  } catch (error) {
    console.error('[acceptance:matrix] ' + error.message)
    return 1
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main()
