#!/usr/bin/env node
/** acceptance:migration [check] [--json] [--write-initial] */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { generateInitialMigration, validateMigration } from './lib/acceptance-migration.mjs'

export const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export function main(args = process.argv.slice(2), root = REPO_ROOT) {
  const command = args[0] && !args[0].startsWith('--') ? args[0] : 'check'
  try {
    if (command === '--write-initial' || args.includes('--write-initial')) {
      const file = join(root, 'scripts/acceptance/entry-migration.json')
      writeFileSync(file, JSON.stringify(generateInitialMigration(root), null, 2) + '\n')
      console.log('[acceptance:migration] wrote ' + file)
      return 0
    }
    if (command !== 'check') throw new Error('usage: acceptance:migration [check] [--json]')
    const migration = JSON.parse(readFileSync(join(root, 'scripts/acceptance/entry-migration.json'), 'utf8'))
    const result = validateMigration({ root, migration })
    if (args.includes('--json')) console.log(JSON.stringify(result, null, 2))
    else {
      console.log('[acceptance:migration] historical=' + migration.historicalCommit + ' mappings=' + result.mappings + ' cases=' + result.cases)
      for (const error of result.errors) console.error('[acceptance:migration] ' + error)
    }
    return result.errors.length ? 1 : 0
  } catch (error) {
    console.error('[acceptance:migration] ' + error.message)
    return 1
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main()
