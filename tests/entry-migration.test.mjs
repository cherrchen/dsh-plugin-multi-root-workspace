import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { caseEntries, checkDueContracts, generateInitialMigration, gitTree, HISTORICAL_COMMIT, resolveHistoricalPath, targetForPath, validateMigration, validateStageExit } from '../scripts/lib/acceptance-migration.mjs'

const stage = JSON.parse(readFileSync(new URL('../scripts/acceptance/stage-6.json', import.meta.url), 'utf8'))
const stagePlan = () => {
  const plan = structuredClone(stage.stagePlan)
  plan.stages['S6-1'].requiredEntries = []
  return plan
}
const migrationFile = () => JSON.parse(readFileSync(new URL('../scripts/acceptance/entry-migration.json', import.meta.url), 'utf8'))
const generatedWithAdditions = () => ({ ...generateInitialMigration(), additions: migrationFile().additions })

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

test('entry migration keeps 1218 historical mappings and stage-level pending due stages', () => {
  const migration = migrationFile()
  assert.equal(migration.historicalCommit, HISTORICAL_COMMIT)
  assert.equal(migration.mappings.length, 1218)
  assert.equal(migration.additions.length, 4)
  assert.ok(migration.mappings.every(row => row.status !== 'pending' || /^S6-[2-6]$/u.test(row.dueStage)))
  const additions = new Map(migration.additions.map(row => [row.targetEntry, row]))
  assert.equal(additions.get('packages/domain/src/index.ts').targetPackage, '@dsh-plugin-multi-root-workspace/domain')
  assert.equal(additions.get('packages/domain/src/index.ts').targetExport, '.')
  assert.equal(additions.get('packages/application/src/use-cases.ts').targetExport, './use-cases')
  assert.ok(migration.additions.every(row => row.status === 'migrated' && row.dueStage === 'S6-1' && row.migrationCommit === stage.stagePlan.accepted['S6-1'] && row.targetTestNames.length > 0))
})

test('stage exit checks the latest accepted stage and allows future due work', () => {
  const migration = generatedWithAdditions()
  const plan = stagePlan()
  assert.deepEqual(validateStageExit({ migration, stagePlan: plan }).errors, [])
  const row = migration.mappings.find(item => item.status === 'pending' && item.dueStage === 'S6-2')
  assert.ok(row)
  row.dueStage = 'S6-1'
  const errors = validateStageExit({ migration, stagePlan: plan }).errors
  assert.ok(errors.some(message => message.includes(row.caseId) && message.includes(row.sourcePath) && message.includes('due at S6-1') && message.includes('blocks stage exit S6-1')))
  row.dueStage = 'stage-6'
  assert.ok(!validateStageExit({ migration, stagePlan: plan }).errors.some(message => message.includes(row.caseId) && /blocks stage exit/u.test(message)))
})

test('stage exit verifies required entries, target paths and discoverable test names', () => {
  const migration = generatedWithAdditions()
  const plan = stagePlan()
  plan.stages['S6-1'].requiredEntries = [['scripts/lib/acceptance-migration.mjs', 'tests/entry-migration.test.mjs']]
  assert.deepEqual(validateStageExit({ migration, stagePlan: plan }).errors, [])
  plan.stages['S6-1'].requiredEntries = [['packages/domain/src/missing.ts', 'tests/contracts/missing.spec.ts']]
  const missing = validateStageExit({ migration, stagePlan: plan }).errors
  assert.ok(missing.some(message => /required entry missing: packages\/domain\/src\/missing\.ts/u.test(message)))
  assert.ok(missing.some(message => /required test missing: tests\/contracts\/missing\.spec\.ts/u.test(message)))
  const actual = migrationFile()
  const addition = actual.additions.find(row => row.targetEntry === 'packages/domain/src/index.ts')
  addition.targetTestPath = 'tests/engineering/coverage-map.spec.ts'
  addition.targetTestNames = ['definitely absent test title']
  const nameErrors = validateMigration({ migration: actual }).errors
  assert.ok(nameErrors.some(message => /target test name is absent/u.test(message)))
  addition.targetTestNames = ['retains the global and security denominators without lowering thresholds']
  assert.ok(!validateMigration({ migration: actual }).errors.some(message => /target test name/u.test(message)))
})

test('additions validate reason, identity, source absence and declared package export', () => {
  const migration = migrationFile()
  const addition = migration.additions[0]
  delete addition.reason
  let errors = validateMigration({ migration }).errors
  assert.ok(errors.some(message => /addition requires reason/u.test(message)))
  addition.reason = 'restored'
  addition.sourcePath = 'src/index.ts'
  errors = validateMigration({ migration }).errors
  assert.ok(errors.some(message => /must not declare sourcePath/u.test(message)))
  delete addition.sourcePath
  addition.targetExport = './missing'
  errors = validateMigration({ migration }).errors
  assert.ok(errors.some(message => /targetPackage\/export mismatch/u.test(message)))
  addition.targetExport = '.'
  migration.additions.push(structuredClone(addition))
  errors = validateMigration({ migration }).errors
  assert.ok(errors.some(message => /duplicate addition identity/u.test(message)))
})

test('stage plan validates order, prerequisites and accepted predecessors', () => {
  const migration = generatedWithAdditions()
  const swapped = stagePlan()
  swapped.order = ['S6-1', 'S6-0', 'S6-2', 'S6-3', 'S6-4', 'S6-5', 'S6-6']
  assert.ok(validateStageExit({ migration, stagePlan: swapped }).errors.some(message => /stage plan order/u.test(message)))
  const unaccepted = stagePlan()
  delete unaccepted.accepted['S6-0']
  assert.ok(validateStageExit({ migration, stagePlan: unaccepted }).errors.some(message => /requires accepted prerequisite S6-0/u.test(message)))
  const backward = stagePlan()
  backward.stages['S6-1'].prerequisites = ['S6-2']
  assert.ok(validateStageExit({ migration, stagePlan: backward }).errors.some(message => /must precede S6-1/u.test(message)))
  const unknownCurrent = stagePlan()
  unknownCurrent.current = 'S6-9'
  assert.ok(validateStageExit({ migration, stagePlan: unknownCurrent }).errors.some(message => /current must name a stage/u.test(message)))
})

test('stage exit validates due assertions structurally and against migrated additions', () => {
  const plan = structuredClone(stage.stagePlan)
  const migration = structuredClone(migrationFile())
  const errors = (nextPlan, nextMigration = migration) => validateStageExit({ migration: nextMigration, stagePlan: nextPlan }).errors
  assert.deepEqual(errors(plan, migration), [])
  const row = plan.stages['S6-1'].dueAssertions[0]
  const tampered = (change = () => {}) => {
    const next = structuredClone(plan)
    change(next.stages['S6-1'].dueAssertions)
    return errors(next)
  }
  assert.ok(tampered(rows => { rows[0].assertionSha256 = '0'.repeat(64) }).some(message => /assertionSha256 does not match/u.test(message)))
  assert.ok(tampered(rows => { rows[0].ordinal = 999 }).some(message => /ordinal is out of range/u.test(message)))
  assert.ok(tampered(rows => { rows[0].ordinal = 0 }).some(message => /positive integer/u.test(message)))
  assert.ok(tampered(rows => { rows[0].scope = 'full-stack' }).some(message => /scope must be shared-logic/u.test(message)))
  assert.ok(tampered(rows => { rows[0].extra = true }).some(message => /unknown field extra/u.test(message)))
  assert.ok(tampered(rows => { rows[0].entry = 'packages/domain/src/missing.ts' }).some(message => /not a declared addition/u.test(message)))
  assert.ok(tampered(rows => { rows[0].caseId = 'ACC-GOV-001' }).some(message => /is not declared by addition/u.test(message)))
  assert.ok(tampered(rows => { rows[0].testName = 'unlisted test name' }).some(message => /is not declared by addition/u.test(message)))
  assert.ok(tampered(rows => { rows[0].ordinal = 2 }).some(message => /assertionSha256 does not match/u.test(message)))
  assert.ok(tampered(rows => { rows.pop() }).some(message => /missing due assertion coverage for test/u.test(message)))
  assert.ok(tampered(rows => { rows[1] = { ...rows[0] } }).some(message => /duplicates entry\/testName/u.test(message)))
  const absentSource = structuredClone(migration)
  absentSource.additions.find(item => item.targetEntry === 'packages/domain/src/index.ts').targetTestPath = 'tests/engineering/coverage-map.spec.ts'
  assert.ok(errors(plan, absentSource).some(message => /testName is absent from addition target test source/u.test(message)))
  const missingDue = structuredClone(plan)
  delete missingDue.stages['S6-1'].dueAssertions
  assert.ok(errors(missingDue).some(message => /stage S6-1 must declare non-empty dueAssertions/u.test(message)))
  const emptyDue = structuredClone(plan)
  emptyDue.stages['S6-1'].dueAssertions = []
  assert.ok(errors(emptyDue).some(message => /dueAssertions must be a non-empty array/u.test(message)))
  assert.ok(row)
})

test('checkDueContracts requires exactly one passed report result per due assertion', () => {
  const migration = migrationFile()
  const due = stage.stagePlan.stages['S6-1'].dueAssertions
  const additions = new Map(migration.additions.map(item => [item.targetEntry, item]))
  const buildReport = () => {
    const files = new Map()
    for (const row of due) {
      const path = additions.get(row.entry).targetTestPath
      if (!files.has(path)) files.set(path, { name: join(process.cwd(), path), assertionResults: [] })
      files.get(path).assertionResults.push({ title: row.testName, status: 'passed' })
    }
    return { testResults: [...files.values()] }
  }
  const report = buildReport()
  assert.deepEqual(checkDueContracts(process.cwd(), { report }), [])
  assert.deepEqual(checkDueContracts(process.cwd(), { runTests: ({ files }) => {
    assert.deepEqual(files.sort(), ['tests/contracts/application.spec.ts', 'tests/contracts/domain.spec.ts'])
    return report
  } }), [])
  const failed = structuredClone(report)
  failed.testResults[0].assertionResults[0].status = 'failed'
  assert.ok(checkDueContracts(process.cwd(), { report: failed }).some(message => /due test did not pass/u.test(message)))
  const skipped = structuredClone(report)
  skipped.testResults[0].assertionResults[0].status = 'skipped'
  assert.ok(checkDueContracts(process.cwd(), { report: skipped }).some(message => /due test did not pass.*skipped/u.test(message)))
  const missing = structuredClone(report)
  missing.testResults[0].assertionResults.pop()
  assert.ok(checkDueContracts(process.cwd(), { report: missing }).some(message => /missing due test result/u.test(message)))
  const duplicated = structuredClone(report)
  duplicated.testResults[0].assertionResults.push({ ...duplicated.testResults[0].assertionResults[0] })
  assert.ok(checkDueContracts(process.cwd(), { report: duplicated }).some(message => /duplicate due test result/u.test(message)))
  assert.ok(checkDueContracts(process.cwd(), { report: { testResults: [] } }).some(message => /missing due test result/u.test(message)))
})
