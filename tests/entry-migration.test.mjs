import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { caseEntries, generateInitialMigration, gitTree, HISTORICAL_COMMIT, resolveHistoricalPath, targetForPath, validateMigration } from '../scripts/lib/acceptance-migration.mjs'

test('all 287 cases and every historical reference resolve at the signed tree', () => {
  const cases = caseEntries()
  assert.equal(cases.length, 287)
  const generated = generateInitialMigration()
  assert.equal(validateMigration({ migration: generated }).errors.length, 0)
  assert.ok(generated.mappings.every(row => row.status === 'pending' || row.status === 'retained'))
})

test('historical resolver fails closed when the signed tree is unavailable', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-no-tree-'))
  try {
    assert.throws(() => gitTree(root), /missing signed historical tree/)
    assert.throws(() => resolveHistoricalPath(root, 'src/index.ts'), /missing signed historical tree/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('missing target without a due stage fails; explicitly pending targets are allowed', () => {
  const migration = generateInitialMigration()
  const pending = migration.mappings.find(row => row.status === 'pending')
  pending.dueStage = null
  assert.ok(validateMigration({ migration }).errors.some(error => /dueStage/.test(error)))
  pending.dueStage = 'stage-6'
  assert.ok(!validateMigration({ migration }).errors.some(error => /dueStage/.test(error)))
  const retained = migration.mappings.find(row => row.status === 'retained')
  retained.targetEntry = null
  assert.ok(validateMigration({ migration }).errors.some(error => /missing targetEntry/.test(error)))
})

test('split and merge preserve every source and obligation mapping', () => {
  const migration = generateInitialMigration()
  const row = migration.mappings.find(row => row.sourcePath === 'src/index.ts')
  const sourceCount = migration.mappings.filter(item => item.sourcePath === row.sourcePath).length
  const split = { ...structuredClone(row), caseId: 'ACC-GOV-002', caseType: 'governance', sourcePath: row.sourcePath, targetEntry: 'lib/part-a.js', relation: 'split' }
  const merge = { ...structuredClone(split), caseId: 'ACC-GOV-003', targetEntry: 'lib/merged.js', relation: 'merge' }
  migration.mappings.push(split, merge)
  const errors = validateMigration({ migration }).errors
  assert.ok(!errors.some(error => /missing migration mapping/.test(error)))
  assert.ok(errors.some(error => /cross-axis inference/.test(error)))
  assert.equal(migration.mappings.filter(item => item.sourcePath === row.sourcePath).length, sourceCount + 2)
})

test('duplicate and unknown mappings fail without dropping references', () => {
  const migration = generateInitialMigration()
  migration.mappings.push(structuredClone(migration.mappings[0]))
  assert.ok(validateMigration({ migration }).errors.some(error => /duplicate mapping/.test(error)))
  migration.mappings.pop()
  migration.mappings = migration.mappings.filter(row => row.sourcePath !== 'src/index.ts')
  assert.ok(validateMigration({ migration }).errors.some(error => /missing migration mapping/.test(error)))
})

test('missing migrated target and fabricated test name fail closed', () => {
  const migration = generateInitialMigration()
  const row = migration.mappings.find(row => row.status === 'retained' && row.targetTestPath)
  row.targetEntry = 'lib/does-not-exist.js'
  assert.ok(validateMigration({ migration }).errors.some(error => /missing target path/.test(error)))
  row.targetEntry = row.sourcePath
  row.targetTestName = 'definitely-not-a-real-test-name'
  assert.ok(validateMigration({ migration }).errors.some(error => /test name is absent/.test(error)))
})

test('migration planning does not require transient build outputs', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-no-lib-'))
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@dsh-electron/dsh-plugin-multi-root-workspace', exports: { '.': { default: './lib/index.js' }, './compat': { default: './lib/compat.js' } } }))
    assert.deepEqual(targetForPath(root, 'src/index.ts'), { packageName: '@dsh-electron/dsh-plugin-multi-root-workspace', packageExport: '.', entry: 'lib/index.js', symbol: null })
    assert.deepEqual(targetForPath(root, 'src/other.ts'), { packageName: '@dsh-electron/dsh-plugin-multi-root-workspace', packageExport: '.', entry: 'lib/index.js', symbol: 'src/other.ts' })
    assert.deepEqual(targetForPath(root, 'src/compat.ts'), { packageName: '@dsh-electron/dsh-plugin-multi-root-workspace', packageExport: './compat', entry: 'lib/compat.js', symbol: null })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('absent target test names fail closed', () => {
  const migration = generateInitialMigration()
  const row = migration.mappings.find(row => row.status === 'retained' && row.targetTestPath === 'tests/check-acceptance.test.mjs')
  row.targetTestName = 'absent [literal]'
  const errors = validateMigration({ migration }).errors
  assert.ok(errors.some(error => /not an executed test/.test(error)))
})

test('migration commits must resolve to a retained tree', () => {
  const migration = generateInitialMigration()
  const row = migration.mappings.find(row => row.status === 'retained' && row.targetEntry)
  row.migrationCommit = 'a'.repeat(40)
  const errors = validateMigration({ migration }).errors
  assert.ok(errors.some(error => /missing retention tree/.test(error)))
})

test('historical tree contains the signed acceptance registry', () => {
  const result = execFileSync('git', ['show', HISTORICAL_COMMIT + ':scripts/acceptance/model.json'], { encoding: 'utf8' })
  assert.equal(JSON.parse(result).schema, 1)
})
