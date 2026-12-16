#!/usr/bin/env node
/** acceptance:migration [check] [--json] [--write-initial] — daily regression for the latest accepted stage */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkDueContracts, generateInitialMigration, validateMigration, validateStageExit } from './lib/acceptance-migration.mjs'

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export function main(args = process.argv.slice(2), root = REPO_ROOT) {
  const command = args[0] && !args[0].startsWith('--') ? args[0] : 'check'
  try {
    if (args.some(arg => arg === '--stage' || arg.startsWith('--stage='))) throw new Error('candidate stage exit requires acceptance:stage-exit --stage <S6-x>; acceptance:migration remains the daily regression gate for the latest accepted stage')
    if (command === '--write-initial' || args.includes('--write-initial')) {
      const file = join(root, 'scripts/acceptance/entry-migration.json')
      writeFileSync(file, JSON.stringify(generateInitialMigration(root), null, 2) + '\n')
      console.log('[acceptance:migration] wrote ' + file)
      return 0
    }
    if (command !== 'check') throw new Error('usage: acceptance:migration [check] [--json]')
    const migration = JSON.parse(readFileSync(join(root, 'scripts/acceptance/entry-migration.json'), 'utf8'))
    const result = validateMigration({ root, migration })
    const stage = JSON.parse(readFileSync(join(root, 'scripts/acceptance/stage-6.json'), 'utf8'))
    const exit = validateStageExit({ root, migration, stagePlan: stage.stagePlan })
    const errors = [...result.errors, ...exit.errors, ...checkDueContracts(root)]
    const summary = { ...result, stage: exit.stage, mode: 'daily-regression', current: stage.stagePlan.current, candidateStageExit: 'NOT_RUN', errors }
    if (args.includes('--json')) console.log(JSON.stringify(summary, null, 2))
    else {
      console.log('[acceptance:migration] historical=' + migration.historicalCommit + ' mappings=' + result.mappings + ' additions=' + result.additions + ' cases=' + result.cases + ' stage=' + exit.stage + ' mode=daily-regression current=' + stage.stagePlan.current + ' candidate-stage-exit=NOT_RUN')
      for (const error of errors) console.error('[acceptance:migration] ' + error)
    }
    return errors.length ? 1 : 0
  } catch (error) {
    console.error('[acceptance:migration] ' + error.message)
    return 1
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main()
