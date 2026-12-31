import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { STAGE_ORDER, caseEntries, checkDueContracts, checkRuntimeObligations, defaultDueStageForSource, executeDueAssertions, executeRuntimeObligations, generateInitialMigration, gitTree, HISTORICAL_COMMIT, normalizeDueStage, resolveHistoricalPath, targetForPath, validateMigration, validateStageExit, validateStageExitReport } from '../scripts/lib/acceptance-migration.mjs'
import { runStageExit } from '../scripts/check-stage-exit.mjs'

const stage = JSON.parse(readFileSync(new URL('../scripts/acceptance/stage-6.json', import.meta.url), 'utf8'))
const stagePlan = () => {
  const plan = structuredClone(stage.stagePlan)
  // Reproduce the S6-1 exit with the generated, pre-S6-2 migration map.
  delete plan.accepted['S6-6']
  delete plan.accepted['S6-5']
  delete plan.accepted['S6-4']
  delete plan.accepted['S6-3']
  delete plan.accepted['S6-2']
  plan.stages['S6-1'].requiredEntries = []
  return plan
}
const migrationFile = () => JSON.parse(readFileSync(new URL('../scripts/acceptance/entry-migration.json', import.meta.url), 'utf8'))
const generatedWithAdditions = () => ({ ...generateInitialMigration(), additions: migrationFile().additions })
const stageExitScript = fileURLToPath(new URL('../scripts/check-stage-exit.mjs', import.meta.url))
const migrationScript = fileURLToPath(new URL('../scripts/check-entry-migration.mjs', import.meta.url))
const runtimeTestFile = 'tests/engineering/gate-foundation.spec.ts'
const sharedLogicTestFile = 'tests/contracts/application.spec.ts'
const fixtureRuntimeTitle = 'keeps every product release lane and requires all existing results'
const fixtureSecondRuntimeTitle = 'CLI gate rejects missing or mismatched foundation evidence'
const fixtureSharedTitle = 'constructs ok, fail and denial values with conditional optional fields'
const domainDueAssertion = stage.stagePlan.stages['S6-1'].dueAssertions[0]
const stageExitFixture = ({ completeMappings = true } = {}) => {
  const plan = structuredClone(stage.stagePlan)
  plan.current = 'S6-2'
  delete plan.accepted['S6-6']
  delete plan.accepted['S6-5']
  delete plan.accepted['S6-4']
  delete plan.accepted['S6-3']
  delete plan.accepted['S6-2']
  plan.stages['S6-2'] = {
    title: plan.stages['S6-2']?.title ?? 'Authority 与存储',
    prerequisites: ['S6-1'],
    requiredEntries: [['packages/authority/src/owner.ts', runtimeTestFile]],
    dueAssertions: [{ caseId: domainDueAssertion.caseId, ordinal: domainDueAssertion.ordinal, assertionSha256: domainDueAssertion.assertionSha256, scope: 'shared-logic', entry: 'packages/authority/src/follower.ts', testName: fixtureSharedTitle }],
    // The synthetic plan has one obligation. Keep the actual platform observations
    // for schema validation, with the fixture's single obligation as their parent.
    nativeObservations: plan.stages['S6-2'].nativeObservations.map(row => ({ ...row, obligation: 'RT-PROCESS-01' })),
    runtimeObligations: [{ id: 'RT-PROCESS-01', area: 'authority-process', description: 'fixture real authority process test', testFile: runtimeTestFile, testNames: [fixtureRuntimeTitle], requires: ['real-process'] }],
    evidenceRequirements: { verificationClasses: ['shared-logic', 'authority-runtime'], requires: ['real-process'], requiredEvidence: ['identity', 'environment', 'observation', 'negative-path', 'retention', 'reproduction'], outputStatus: 'NOT_RUN', certification: false },
  }
  const migration = { ...structuredClone(generateInitialMigration()), additions: structuredClone(migrationFile().additions.filter(row => normalizeDueStage(row.dueStage) === 'S6-1')) }
  if (completeMappings) {
    for (const row of migration.mappings) {
      if (row.status !== 'pending') continue
      const due = normalizeDueStage(row.dueStage)
      if (due === undefined || STAGE_ORDER.indexOf(due) > STAGE_ORDER.indexOf('S6-2')) continue
      row.status = 'migrated'
      row.targetEntry = 'packages/application/src/ports.ts'
      row.targetSymbol = null
      row.targetTestPath = null
      row.targetTestName = null
      row.testNameStatus = 'not-applicable'
      row.migrationCommit = null
    }
  }
  migration.additions.push(
    { caseIds: [domainDueAssertion.caseId], reason: 'fixture shared-logic addition', targetPackage: '@dsh-plugin-multi-root-workspace/authority', targetExport: './follower', targetEntry: 'packages/authority/src/follower.ts', targetSymbols: ['fixtureSharedEntry'], targetTestPath: sharedLogicTestFile, status: 'migrated', dueStage: 'S6-2', migrationCommit: null, targetTestNames: [fixtureSharedTitle] },
    { caseIds: [domainDueAssertion.caseId], reason: 'fixture runtime addition with no historical source path', targetPackage: '@dsh-plugin-multi-root-workspace/authority', targetExport: './owner', targetEntry: 'packages/authority/src/owner.ts', targetSymbols: ['fixtureRuntimeEntry'], targetTestPath: runtimeTestFile, status: 'migrated', dueStage: 'S6-2', migrationCommit: null, targetTestNames: [fixtureRuntimeTitle] },
  )
  const dueReport = { testResults: [{ name: join(process.cwd(), sharedLogicTestFile), assertionResults: [{ title: fixtureSharedTitle, status: 'passed' }] }] }
  const runtimeReport = { testResults: [{ name: join(process.cwd(), runtimeTestFile), assertionResults: [{ title: fixtureRuntimeTitle, status: 'passed' }] }] }
  return { plan, migration, dueReport, runtimeReport }
}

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

test('entry migration keeps 1218 historical mappings and stage-level due stages', () => {
  const migration = migrationFile()
  assert.equal(migration.historicalCommit, HISTORICAL_COMMIT)
  assert.equal(migration.mappings.length, 1218)
  assert.equal(migration.additions.length, 29)
  assert.ok(migration.mappings.every(row => row.status !== 'pending'))
  const additions = new Map(migration.additions.map(row => [row.targetEntry, row]))
  assert.equal(additions.get('packages/domain/src/index.ts').targetPackage, '@dsh-plugin-multi-root-workspace/domain')
  assert.equal(additions.get('packages/domain/src/index.ts').targetExport, '.')
  assert.equal(additions.get('packages/application/src/use-cases.ts').targetExport, './use-cases')
  const s61 = migration.additions.filter(row => row.dueStage === 'S6-1')
  assert.equal(s61.length, 4)
  assert.ok(s61.every(row => row.status === 'migrated' && row.migrationCommit === stage.stagePlan.accepted['S6-1'] && row.targetTestNames.length > 0))
  const s62 = migration.additions.filter(row => row.dueStage === 'S6-2')
  assert.equal(s62.length, 6)
  assert.ok(s62.every(row => row.status === 'migrated' && row.migrationCommit === stage.stagePlan.accepted['S6-2'] && Array.isArray(row.caseIds) && row.caseIds.length > 0 && row.targetTestNames.length > 0 && row.targetTestPath))
  assert.equal(migration.mappings.filter(row => row.dueStage === 'S6-2' && row.status === 'migrated' && row.migrationCommit === stage.stagePlan.accepted['S6-2']).length, 96)
  assert.equal(migration.mappings.filter(row => row.status === 'pending' && row.dueStage === 'S6-2').length, 0)
  const s63 = migration.additions.filter(row => row.dueStage === 'S6-3')
  assert.equal(s63.length, 4)
  assert.ok(s63.every(row => row.status === 'migrated' && row.migrationCommit === stage.stagePlan.accepted['S6-3'] && Array.isArray(row.caseIds) && row.caseIds.length > 0 && row.targetTestNames.length > 0 && row.targetTestPath))
  assert.equal(migration.mappings.filter(row => row.dueStage === 'S6-3' && row.status === 'migrated' && row.migrationCommit === stage.stagePlan.accepted['S6-3']).length, 118)
  assert.equal(migration.mappings.filter(row => row.status === 'pending' && row.dueStage === 'S6-3').length, 0)
  const s64 = migration.additions.filter(row => row.dueStage === 'S6-4')
  assert.equal(s64.length, 6)
  assert.ok(s64.every(row => row.status === 'migrated' && row.migrationCommit === stage.stagePlan.accepted['S6-4'] && Array.isArray(row.caseIds) && row.caseIds.length > 0 && row.targetTestNames.length > 0 && row.targetTestPath))
  assert.equal(migration.mappings.filter(row => row.dueStage === 'S6-4' && row.status === 'migrated' && row.migrationCommit === stage.stagePlan.accepted['S6-4']).length, 114)
  assert.equal(migration.mappings.filter(row => row.status === 'pending' && row.dueStage === 'S6-4').length, 0)
  const s65 = migration.additions.filter(row => row.dueStage === 'S6-5')
  assert.equal(s65.length, 8)
  assert.ok(s65.every(row => row.status === 'migrated' && row.migrationCommit === stage.stagePlan.accepted['S6-5'] && Array.isArray(row.caseIds) && row.caseIds.length > 0 && row.targetTestNames.length > 0 && row.targetTestPath))
  assert.equal(migration.mappings.filter(row => row.status === 'migrated' && row.dueStage === 'S6-5' && row.migrationCommit === stage.stagePlan.accepted['S6-5']).length, 175)
  assert.equal(migration.mappings.filter(row => row.status === 'pending' && row.dueStage === 'S6-5').length, 0)
  const s66 = migration.additions.filter(row => row.dueStage === 'S6-6')
  assert.equal(s66.length, 1)
  assert.ok(s66.every(row => row.status === 'migrated' && row.migrationCommit === stage.stagePlan.accepted['S6-6'] && row.targetEntry === 'packages/distribution/src/internal/certification.ts' && row.targetTestPath === 'tests/engineering/certification.spec.ts' && row.targetTestNames.length === 3))
  const s66Mappings = migration.mappings.filter(row => row.dueStage === 'S6-6')
  assert.equal(s66Mappings.length, 41)
  assert.ok(s66Mappings.every(row => row.status === 'migrated' && row.migrationCommit === stage.stagePlan.accepted['S6-6']))
  assert.equal(migration.mappings.filter(row => row.status === 'pending').length, 0)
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
  assert.ok(tampered(rows => { rows.pop() }).some(message => /missing due assertion or runtime obligation coverage for test/u.test(message)))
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

function checkReport(stageId, expectedFiles, options) {
  const check = args => checkDueContracts(process.cwd(), { ...options, ...args })
  const migration = migrationFile()
  const due = stage.stagePlan.stages[stageId].dueAssertions
  const additions = new Map(migration.additions.map(item => [item.targetEntry, item]))
  const buildReport = () => {
    const files = new Map()
    for (const row of due) {
      const path = additions.get(row.entry).targetTestPath
      if (!files.has(path)) files.set(path, { name: join(process.cwd(), path), assertionResults: [] })
      // Multiple entries can reference one Vitest case in the same file.
      const results = files.get(path).assertionResults
      if (!results.some(result => result.title === row.testName)) results.push({ title: row.testName, status: 'passed' })
    }
    return { testResults: [...files.values()] }
  }
  const report = buildReport()
  assert.deepEqual(check({ report }), [])
  assert.deepEqual(check({ runTests: ({ files }) => {
    assert.deepEqual(files.sort(), expectedFiles)
    return report
  } }), [])
  const failed = structuredClone(report)
  failed.testResults[0].assertionResults[0].status = 'failed'
  assert.ok(check({ report: failed }).some(message => /due test did not pass/u.test(message)))
  const skipped = structuredClone(report)
  skipped.testResults[0].assertionResults[0].status = 'skipped'
  assert.ok(check({ report: skipped }).some(message => /due test did not pass.*skipped/u.test(message)))
  const missing = structuredClone(report)
  missing.testResults[0].assertionResults.pop()
  assert.ok(check({ report: missing }).some(message => /missing due test result/u.test(message)))
  const duplicated = structuredClone(report)
  duplicated.testResults[0].assertionResults.push({ ...duplicated.testResults[0].assertionResults[0] })
  assert.ok(check({ report: duplicated }).some(message => /duplicate due test result/u.test(message)))
  assert.ok(check({ report: { testResults: [] } }).some(message => /missing due test result/u.test(message)))
}

test('checkDueContracts requires exactly one passed report result per due assertion', () => {
  checkReport('S6-1', ['tests/contracts/application.spec.ts', 'tests/contracts/domain.spec.ts'], { stage: 'S6-1' })
  checkReport('S6-2', ['tests/contracts/authority.spec.ts'], { stage: 'S6-2' })
  checkReport('S6-3', [
    'tests/contracts/execution-enhanced.spec.ts',
    'tests/contracts/execution-native.spec.ts',
    'tests/contracts/execution-runtime.spec.ts',
  ], { stage: 'S6-3' })
  checkReport('S6-4', [
    'tests/contracts/lifecycle-activation.spec.ts',
    'tests/contracts/lifecycle-composition.spec.ts',
  ], { stage: 'S6-4' })
  checkReport('S6-5', [
    'tests/contracts/adapters-feature-ports.spec.ts',
    'tests/contracts/features-context.spec.ts',
    'tests/contracts/features-files.spec.ts',
    'tests/contracts/features-ops.spec.ts',
    'tests/contracts/features-remote.spec.ts',
    'tests/contracts/features-review.spec.ts',
    'tests/contracts/features-worktrees.spec.ts',
  ], { stage: 'S6-5' })
  checkReport('S6-6', ['tests/engineering/certification.spec.ts'], {})
})

test('due-stage corrections route S6-2 responsibility edges and keep 1218 mappings', () => {
  assert.equal(defaultDueStageForSource('src/registry-operation.ts'), 'S6-3')
  assert.equal(defaultDueStageForSource('src/profile-isolation.ts'), 'S6-3')
  for (const path of ['src/remote/plane.ts', 'src/remote/manifest.ts', 'src/remote/capabilities.ts', 'src/remote/ssh-environment.ts']) assert.equal(defaultDueStageForSource(path), 'S6-5', path)
  for (const path of ['src/registry.ts', 'src/registry-lease.ts', 'src/registry-lease-win32.ts', 'src/authority/native.ts', 'src/authority/protocol.ts', 'src/compat/authority-storage.ts']) assert.equal(defaultDueStageForSource(path), 'S6-2', path)
  const migration = migrationFile()
  assert.equal(migration.mappings.length, 1218)
  const nativeDue = new Map([['src/registry-operation.ts', 'S6-3'], ['src/profile-isolation.ts', 'S6-3'], ['src/remote/plane.ts', 'S6-5'], ['src/remote/manifest.ts', 'S6-5'], ['src/remote/capabilities.ts', 'S6-5'], ['src/remote/ssh-environment.ts', 'S6-5']])
  for (const [source, due] of nativeDue) {
    const rows = migration.mappings.filter(row => row.sourcePath === source)
    assert.ok(rows.length > 0, source)
    assert.ok(rows.every(row => row.status === 'migrated' && row.dueStage === due), source)
  }
  const dueS62 = migration.mappings.filter(row => normalizeDueStage(row.dueStage) === 'S6-2')
  assert.equal(dueS62.length, 96)
  assert.ok(dueS62.every(row => row.status === 'pending' || row.status === 'migrated'))
  assert.deepEqual([...new Set(dueS62.map(row => row.sourcePath))].sort(), [
    'src/authority/native-win32.ts', 'src/authority/native.ts', 'src/authority/protocol.ts', 'src/authority/recovery.ts',
    'src/compat/authority-storage.ts', 'src/registry-lease-win32.ts', 'src/registry-lease.ts', 'src/registry.ts',
  ])
  const dueS63 = migration.mappings.filter(row => normalizeDueStage(row.dueStage) === 'S6-3')
  assert.equal(dueS63.length, 118)
  assert.ok(dueS63.every(row => row.status === 'migrated'))
  assert.deepEqual([...new Set(dueS63.map(row => row.sourcePath))].sort(), [
    'src/compat/process-entrypoints.ts', 'src/compat/tool-context.ts', 'src/compat/windows-deny-preflight.ts',
    'src/compat/windows-path-guard.ts', 'src/compat/windows-private-file-security.ts', 'src/dialects.ts', 'src/fs.ts',
    'src/process-fence.ts', 'src/profile-isolation.ts', 'src/registry-operation.ts', 'src/sandbox.ts',
    'src/windows-broker.ts', 'src/windows-deny.ts', 'src/windows-profile.ts', 'src/windows-runner-contract.ts', 'src/windows-runner.ts',
  ])
})

test('checkDueContracts and checkRuntimeObligations generalise beyond S6-1 and stay separate', () => {
  const { plan, migration, dueReport, runtimeReport } = stageExitFixture()
  const due = executeDueAssertions(process.cwd(), { stage: 'S6-2', stagePlan: plan, migration, report: dueReport })
  assert.deepEqual(due.errors, [])
  assert.equal(due.executed, true)
  assert.equal(due.total, 1)
  assert.equal(due.passed, 1)
  assert.deepEqual(due.files, [sharedLogicTestFile])
  assert.deepEqual(checkDueContracts(process.cwd(), { stage: 'S6-2', stagePlan: plan, migration, report: dueReport }), [])
  const runtime = executeRuntimeObligations(process.cwd(), { stage: 'S6-2', stagePlan: plan, migration, report: runtimeReport })
  assert.deepEqual(runtime.errors, [])
  assert.equal(runtime.executed, true)
  assert.equal(runtime.total, 1)
  assert.equal(runtime.passed, 1)
  assert.equal(runtime.tests, 1)
  assert.equal(runtime.passedTests, 1)
  assert.deepEqual(runtime.files, [runtimeTestFile])
  assert.deepEqual(checkRuntimeObligations(process.cwd(), { stage: 'S6-2', stagePlan: plan, migration, report: runtimeReport }), [])
})

test('explicit S6-2 stage exit passes only with due work, runtime obligations and separate summaries', () => {
  const { plan, migration, dueReport, runtimeReport } = stageExitFixture()
  assert.deepEqual(validateMigration({ root: process.cwd(), migration }).errors, [])
  assert.deepEqual(validateStageExit({ root: process.cwd(), migration, stagePlan: plan, stage: 'S6-2' }).errors, [])
  const index = join(process.cwd(), '.engineering/acceptance/index.json')
  const before = existsSync(index) ? readFileSync(index, 'utf8') : null
  const result = runStageExit(process.cwd(), { stage: 'S6-2', stagePlan: plan, migration, dueReport, runtimeReport })
  assert.deepEqual(result.errors, [])
  assert.equal(result.status, 'PASS')
  assert.equal(result.certification, false)
  assert.equal(result.stage, 'S6-2')
  assert.equal(result.current, 'S6-2')
  assert.deepEqual(result.sharedLogic, { executed: true, assertions: 1, passed: 1, failed: 0 })
  assert.equal(result.runtimeObligations.executed, true)
  assert.equal(result.runtimeObligations.obligations, 1)
  assert.equal(result.runtimeObligations.passed, 1)
  assert.equal(result.runtimeObligations.failed, 0)
  assert.equal(result.runtimeObligations.tests, 1)
  assert.equal(result.runtimeObligations.passedTests, 1)
  assert.deepEqual(result.nativeRegistration, { certification: false, required: { linux: 17, darwin: 16, win32: 10 } })
  assert.equal(result.runtimeObligations.entries[0].id, 'RT-PROCESS-01')
  assert.equal(result.runtimeObligations.entries[0].status, 'passed')
  assert.equal(result.due.mappings.pending, 0)
  assert.equal(result.due.mappings.resolved, 96)
  assert.equal(result.downstreamPending.status, 'NOT_RUN')
  assert.equal(result.downstreamPending.mappings, 448)
  assert.deepEqual(result.downstreamPending.dueStages, { 'S6-3': 118, 'S6-4': 114, 'S6-5': 175, 'S6-6': 41 })
  assert.equal(result.acceptanceEvidence.status, 'NOT_RUN')
  assert.equal(result.acceptanceEvidence.certification, false)
  assert.equal(result.acceptanceEvidence.cases, 287)
  assert.equal(result.acceptanceEvidence.acceptedByClass['shared-logic'], 0)
  assert.equal(existsSync(index) ? readFileSync(index, 'utf8') : null, before)
})

test('explicit S6-2 exit fails while S6-2 pending mappings, entries or obligations are incomplete', () => {
  const pendingFixture = stageExitFixture({ completeMappings: false })
  const pending = runStageExit(process.cwd(), { stage: 'S6-2', stagePlan: pendingFixture.plan, migration: pendingFixture.migration, dueReport: pendingFixture.dueReport, runtimeReport: pendingFixture.runtimeReport })
  assert.equal(pending.status, 'FAIL')
  assert.equal(pending.due.mappings.pending, 96)
  assert.ok(pending.errors.some(message => /pending mapping due at S6-2 blocks stage exit S6-2/.test(message)))
  const entryFixture = stageExitFixture()
  entryFixture.plan.stages['S6-2'].requiredEntries = [['packages/authority/src/missing.ts', 'tests/missing.spec.ts']]
  const entries = runStageExit(process.cwd(), { stage: 'S6-2', stagePlan: entryFixture.plan, migration: entryFixture.migration, dueReport: entryFixture.dueReport, runtimeReport: entryFixture.runtimeReport })
  assert.equal(entries.status, 'FAIL')
  assert.ok(entries.errors.some(message => /required entry missing: packages\/authority\/src\/missing\.ts/.test(message)))
  assert.ok(entries.errors.some(message => /required test missing: tests\/missing\.spec\.ts/.test(message)))
  const obligationFixture = stageExitFixture()
  delete obligationFixture.plan.stages['S6-2'].runtimeObligations
  const obligations = runStageExit(process.cwd(), { stage: 'S6-2', stagePlan: obligationFixture.plan, migration: obligationFixture.migration, dueReport: obligationFixture.dueReport, runtimeReport: obligationFixture.runtimeReport })
  assert.equal(obligations.status, 'FAIL')
  assert.ok(obligations.errors.some(message => /must declare non-empty runtimeObligations/.test(message)))
  assert.equal(obligations.runtimeObligations.executed, false)
})

test('S6-4 selects registered runtime titles and still requires one exact pass per file and title', () => {
  const rows = stage.stagePlan.stages['S6-4'].runtimeObligations
  const testResults = rows.map(row => ({
    name: row.testFile,
    assertionResults: row.testNames.map(title => ({ title, status: 'passed' })),
  }))
  const result = executeRuntimeObligations(process.cwd(), {
    stage: 'S6-4',
    runTests({ files, kind, testNamePattern }) {
      assert.equal(kind, 'runtime-obligation')
      assert.deepEqual(files, [...new Set(rows.map(row => row.testFile))])
      const pattern = new RegExp(testNamePattern)
      for (const title of rows.flatMap(row => row.testNames)) {
        assert.ok(pattern.test('suite nested ' + title))
        assert.ok(!pattern.test(title + ' (unregistered)'))
        assert.ok(!pattern.test('prefix-' + title))
      }
      assert.ok(!pattern.test('suite refuses to stop the CLI before durable removal (closing)'))
      return { testResults }
    },
  })
  assert.deepEqual(result.errors, [])
  assert.equal(result.passedTests, rows.flatMap(row => row.testNames).length)
  const assertions = testResults[0].assertionResults
  testResults[1].assertionResults.push(assertions.pop())
  assertions.push({ ...assertions[0], status: 'skipped' })
  assertions[1].status = 'pending'
  const errors = checkRuntimeObligations(process.cwd(), { stage: 'S6-4', report: { testResults } })
  for (const reason of ['missing runtime obligation', 'duplicate runtime obligation', 'did not pass']) {
    assert.ok(errors.some(message => message.includes(reason)), reason)
  }
})

test('runtime obligations reject failed tests, missing files/names, shared-logic files and bad requires', () => {
  const base = stageExitFixture()
  const failedReport = structuredClone(base.runtimeReport)
  failedReport.testResults[0].assertionResults[0].status = 'failed'
  const failed = runStageExit(process.cwd(), { stage: 'S6-2', stagePlan: base.plan, migration: base.migration, dueReport: base.dueReport, runtimeReport: failedReport })
  assert.equal(failed.status, 'FAIL')
  assert.equal(failed.sharedLogic.passed, 1)
  assert.equal(failed.runtimeObligations.passed, 0)
  assert.equal(failed.runtimeObligations.failed, 1)
  assert.equal(failed.runtimeObligations.passedTests, 0)
  assert.equal(failed.runtimeObligations.failedTests, 1)
  assert.ok(failed.errors.some(message => /runtime obligation test did not pass: RT-PROCESS-01/.test(message)))
  assert.ok(checkRuntimeObligations(process.cwd(), { stage: 'S6-2', stagePlan: base.plan, migration: base.migration, report: failedReport }).some(message => /runtime obligation test did not pass/.test(message)))
  assert.ok(checkRuntimeObligations(process.cwd(), { stage: 'S6-2', stagePlan: base.plan, migration: base.migration, report: { testResults: [] } }).some(message => /missing runtime obligation test result/.test(message)))
  const duplicateReport = structuredClone(base.runtimeReport)
  duplicateReport.testResults[0].assertionResults.push({ ...duplicateReport.testResults[0].assertionResults[0] })
  assert.ok(checkRuntimeObligations(process.cwd(), { stage: 'S6-2', stagePlan: base.plan, migration: base.migration, report: duplicateReport }).some(message => /duplicate runtime obligation test result/.test(message)))
  const missingFile = stageExitFixture()
  missingFile.plan.stages['S6-2'].runtimeObligations[0].testFile = 'tests/integration/does-not-exist.spec.ts'
  assert.ok(validateStageExit({ root: process.cwd(), migration: missingFile.migration, stagePlan: missingFile.plan, stage: 'S6-2' }).errors.some(message => /testFile missing: tests\/integration\/does-not-exist\.spec\.ts/.test(message)))
  const missingName = stageExitFixture()
  missingName.plan.stages['S6-2'].runtimeObligations[0].testNames = ['definitely absent runtime title']
  assert.ok(validateStageExit({ root: process.cwd(), migration: missingName.migration, stagePlan: missingName.plan, stage: 'S6-2' }).errors.some(message => /testName is absent from runtime test source: definitely absent runtime title/.test(message)))
  const shared = stageExitFixture()
  shared.plan.stages['S6-2'].runtimeObligations[0].testFile = sharedLogicTestFile
  shared.plan.stages['S6-2'].runtimeObligations[0].testNames = [fixtureSharedTitle]
  assert.ok(validateStageExit({ root: process.cwd(), migration: shared.migration, stagePlan: shared.plan, stage: 'S6-2' }).errors.some(message => /testFile is a shared-logic due-assertion test file: tests\/contracts\/application\.spec\.ts/.test(message)))
  const badRequires = stageExitFixture()
  badRequires.plan.stages['S6-2'].runtimeObligations[0].requires = ['bogus']
  assert.ok(validateStageExit({ root: process.cwd(), migration: badRequires.migration, stagePlan: badRequires.plan, stage: 'S6-2' }).errors.some(message => /requires must be a non-empty unique array/.test(message)))
})

test('runtime obligations may cover addition test names while shared-logic due assertions remain required', () => {
  const base = stageExitFixture()
  assert.deepEqual(validateStageExit({ root: process.cwd(), migration: base.migration, stagePlan: base.plan, stage: 'S6-2' }).errors, [])
  const uncovered = stageExitFixture()
  uncovered.plan.stages['S6-2'].runtimeObligations[0].testNames = [fixtureSecondRuntimeTitle]
  const errors = validateStageExit({ root: process.cwd(), migration: uncovered.migration, stagePlan: uncovered.plan, stage: 'S6-2' }).errors
  assert.ok(errors.some(message => /missing due assertion or runtime obligation coverage for test keeps every product release lane and requires all existing results/.test(message)))
  const noDue = stageExitFixture()
  noDue.plan.stages['S6-2'].dueAssertions = []
  const dueErrors = validateStageExit({ root: process.cwd(), migration: noDue.migration, stagePlan: noDue.plan, stage: 'S6-2' }).errors
  assert.ok(dueErrors.some(message => /dueAssertions must be a non-empty array/.test(message)))
  assert.ok(dueErrors.some(message => /missing due assertion or runtime obligation coverage for test constructs ok, fail and denial values/.test(message)))
})

test('runtime obligations and evidence requirements are validated structurally', () => {
  const errorsFor = change => {
    const fixture = stageExitFixture()
    change(fixture.plan.stages['S6-2'])
    return validateStageExit({ root: process.cwd(), migration: fixture.migration, stagePlan: fixture.plan, stage: 'S6-2' }).errors
  }
  assert.ok(errorsFor(stage => { stage.runtimeObligations = [] }).some(message => /runtimeObligations must be a non-empty array/.test(message)))
  assert.ok(errorsFor(stage => { delete stage.evidenceRequirements }).some(message => /must declare evidenceRequirements/.test(message)))
  assert.ok(errorsFor(stage => { stage.evidenceRequirements.verificationClasses = ['shared-logic'] }).some(message => /must declare runtime verification classes/.test(message)))
  assert.ok(errorsFor(stage => { stage.evidenceRequirements.verificationClasses = ['shared-logic', 'execution-runtime'] }).some(message => /stage S6-2 evidenceRequirements must include authority-runtime/.test(message)))
  assert.ok(errorsFor(stage => { stage.evidenceRequirements.requires = ['sqlite'] }).some(message => /must include runtime obligation requirement real-process/.test(message)))
  assert.ok(errorsFor(stage => { stage.evidenceRequirements.requires = ['real-process', 'sqlite'] }).some(message => /has no runtime obligation for sqlite/.test(message)))
  assert.ok(errorsFor(stage => { stage.evidenceRequirements.requiredEvidence = ['identity', 'environment', 'observation', 'negative-path', 'reproduction'] }).some(message => /requiredEvidence missing retention/.test(message)))
  assert.ok(errorsFor(stage => { stage.evidenceRequirements.outputStatus = 'PASS' }).some(message => /outputStatus must be NOT_RUN/.test(message)))
  assert.ok(errorsFor(stage => { stage.evidenceRequirements.certification = true }).some(message => /certification must be false/.test(message)))
  assert.ok(errorsFor(stage => { stage.runtimeObligations[0].extra = true }).some(message => /has unknown field extra/.test(message)))
  assert.ok(errorsFor(stage => { stage.runtimeObligations.push({ ...stage.runtimeObligations[0], testNames: [fixtureSecondRuntimeTitle] }) }).some(message => /runtimeObligation RT-PROCESS-01 duplicate id/.test(message)))
  assert.ok(errorsFor(stage => { stage.runtimeObligations[0].requires = [] }).some(message => /requires must be a non-empty unique array/.test(message)))
})

test('explicit stage exit requires --stage and never falls back to the latest accepted stage', () => {
  const missing = runStageExit(process.cwd(), {})
  assert.equal(missing.status, 'FAIL')
  assert.equal(missing.stage, null)
  assert.ok(missing.errors.some(message => /requires --stage/.test(message)))
  const noArgs = spawnSync(process.execPath, [stageExitScript], { cwd: process.cwd(), encoding: 'utf8' })
  assert.equal(noArgs.status, 1)
  assert.match(noArgs.stderr, /--stage <S6-x> is required/)
  const missingValue = spawnSync(process.execPath, [stageExitScript, '--stage'], { cwd: process.cwd(), encoding: 'utf8' })
  assert.equal(missingValue.status, 1)
  assert.match(missingValue.stderr, /--stage requires a stage id/)
  const emptyValue = spawnSync(process.execPath, [stageExitScript, '--stage='], { cwd: process.cwd(), encoding: 'utf8' })
  assert.equal(emptyValue.status, 1)
  assert.match(emptyValue.stderr, /--stage requires a stage id/)
})

test('explicit stage exit rejects wrong, future and unknown stages', () => {
  const current = stage.stagePlan.current
  const currentRank = STAGE_ORDER.indexOf(current)
  const accepted = Object.keys(stage.stagePlan.accepted).sort((left, right) => STAGE_ORDER.indexOf(left) - STAGE_ORDER.indexOf(right))
  const latestAccepted = accepted.filter(id => id !== current).at(-1)
  if (latestAccepted && latestAccepted !== current) {
    const wrong = runStageExit(process.cwd(), { stage: latestAccepted })
    assert.equal(wrong.status, 'FAIL')
    assert.ok(wrong.errors.some(message => message.includes('must target current stage ' + current)))
    const cli = spawnSync(process.execPath, [stageExitScript, '--stage', latestAccepted], { cwd: process.cwd(), encoding: 'utf8' })
    assert.equal(cli.status, 1)
    assert.match(cli.stderr, /must target current stage/)
  }
  const beyond = STAGE_ORDER[currentRank + 1]
  if (beyond) {
    const future = runStageExit(process.cwd(), { stage: beyond })
    assert.equal(future.status, 'FAIL')
    assert.ok(future.errors.some(message => message.includes('cannot exceed current stage ' + current)))
  }
  const unknown = runStageExit(process.cwd(), { stage: 'S9-9' })
  assert.equal(unknown.status, 'FAIL')
  assert.ok(unknown.errors.some(message => /unknown stage S9-9/.test(message)))
})

test('daily migration gate stays on the latest accepted stage and never claims current-stage completion', () => {
  const current = stage.stagePlan.current
  const accepted = Object.keys(stage.stagePlan.accepted).sort((left, right) => STAGE_ORDER.indexOf(left) - STAGE_ORDER.indexOf(right))
  const expectedDaily = accepted.at(-1)
  const exit = validateStageExit({ root: process.cwd() })
  assert.equal(exit.stage, expectedDaily)
  assert.equal(exit.current, current)
  if (expectedDaily !== current) assert.notEqual(exit.stage, current)
  const cli = spawnSync(process.execPath, [migrationScript], { cwd: process.cwd(), encoding: 'utf8', timeout: 120_000 })
  assert.equal(cli.status, 0, cli.stderr)
  assert.ok(cli.stdout.includes('stage=' + expectedDaily))
  assert.ok(cli.stdout.includes('mode=daily-regression'))
  assert.ok(cli.stdout.includes('current=' + current))
  assert.ok(cli.stdout.includes('candidate-stage-exit=NOT_RUN'))
  assert.equal(cli.stdout.includes('stage=' + current), expectedDaily === current)
  const rejected = spawnSync(process.execPath, [migrationScript, '--stage', 'S6-2'], { cwd: process.cwd(), encoding: 'utf8' })
  assert.equal(rejected.status, 1)
  assert.match(rejected.stderr, /acceptance:stage-exit/)
})

test('rejects detached native observations, skipped platforms and frozen assertion drift', () => {
  for (const mutate of [
    rows => { rows.push(rows[0]) },
    rows => { rows[0].obligation = 'missing' },
    rows => { rows[0].platforms = [] },
    rows => { rows[0].relatedAssertion.sha256 = '0'.repeat(64) },
    rows => { rows[0].title = 'nonexistent native observation' },
  ]) {
    for (const target of ['S6-2', 'S6-3']) {
      const plan = structuredClone(stage.stagePlan)
      mutate(plan.stages[target].nativeObservations)
      assert.ok(validateStageExit({ stagePlan: plan, stage: target }).errors.some(message => message.includes('native observation')))
    }
  }
})

test('S6-4 plans every lifecycle source against an exported entry and a required test pair', () => {
  const migration = migrationFile()
  const plan = stage.stagePlan.stages['S6-4']
  const rows = migration.mappings.filter(row => row.dueStage === 'S6-4')
  assert.equal(rows.length, 114)
  const sources = new Map([
    ['src/scope.ts', [38, 'distribution', 'bootstrap']],
    ['src/command.ts', [16, 'hosts', 'commands']],
    ['src/contract.ts', [14, 'application', 'views']],
    ['src/compat.ts', [15, 'adapters', 'dsh']],
    ['src/compat/dsh-version.ts', [11, 'adapters', 'dsh']],
    ['src/index.ts', [10, 'distribution', 'bootstrap']],
    ['src/providers.ts', [10, 'distribution', 'bootstrap']],
  ])
  for (const [source, [count, pkg, entry]] of sources) {
    const manifest = JSON.parse(readFileSync(join('packages', pkg, 'package.json'), 'utf8'))
    const matches = rows.filter(row => row.sourcePath === source)
    assert.equal(matches.length, count, source)
    for (const row of matches) {
      assert.equal(row.targetPackage, manifest.name)
      assert.equal(row.targetExport, './' + entry)
      assert.equal(manifest.exports[row.targetExport].import, './lib/' + entry + '.js')
      assert.equal(row.targetEntry, 'packages/' + pkg + '/src/' + entry + '.ts')
      assert.ok(plan.requiredEntries.some(([path, file]) => path === row.targetEntry && file === row.targetTestPath))
      if (row.status === 'pending') {
        assert.equal(row.migrationCommit, null)
        assert.equal(row.testNameStatus, 'unresolved')
      } else assert.equal(row.status, 'migrated')
    }
  }
})

test('S6-4 registration binds frozen assertions and separates live Host obligations before implementation', () => {
  const plan = stage.stagePlan.stages['S6-4']
  assert.deepEqual(plan.prerequisites, ['S6-3'])
  const cases = new Map(caseEntries().map(item => [item.id, item]))
  const contracts = new Set(plan.requiredEntries.filter(([, file]) => file.startsWith('tests/contracts/')).map(([entry]) => entry))
  assert.ok(plan.dueAssertions.length >= 14)
  const associations = new Set()
  for (const row of plan.dueAssertions) {
    assert.equal(row.scope, 'shared-logic')
    assert.ok(contracts.has(row.entry))
    const assertion = cases.get(row.caseId).verification.assertions[row.ordinal - 1]
    assert.equal(row.assertionSha256, createHash('sha256').update(JSON.stringify(assertion)).digest('hex'))
    assert.ok(row.testName.trim())
    associations.add(row.entry + '\0' + row.testName)
  }
  assert.equal(associations.size, plan.dueAssertions.length)
  const obligations = plan.runtimeObligations
  for (const id of ['VOR-02', 'VOR-20', 'VOR-22', 'VOR-24']) assert.ok(obligations.some(row => row.id === id))
  const runtimeNames = new Set()
  for (const row of obligations) {
    assert.ok(row.testFile.startsWith('tests/integration/'))
    assert.ok(plan.requiredEntries.some(([, file]) => row.testFile === file))
    assert.ok(row.requires.includes('real-process'))
    assert.ok(row.testNames.length)
    for (const name of row.testNames) {
      assert.ok(name.trim())
      assert.ok(!runtimeNames.has(name))
      runtimeNames.add(name)
    }
  }
  assert.ok(runtimeNames.size >= 15)
  const evidence = plan.evidenceRequirements
  assert.deepEqual(evidence.verificationClasses, ['shared-logic', 'host-runtime'])
  assert.deepEqual(new Set(evidence.requires), new Set(obligations.flatMap(row => row.requires)))
  assert.equal(evidence.outputStatus, 'NOT_RUN')
  assert.equal(evidence.certification, false)
})

test('S6-4 exit rejects execution-only evidence in place of real Host verification', () => {
  const plan = structuredClone(stage.stagePlan)
  plan.stages['S6-4'].evidenceRequirements.verificationClasses = ['shared-logic', 'execution-runtime']
  const { errors } = validateStageExit({ stagePlan: plan, stage: 'S6-4' })
  assert.ok(errors.includes('stage S6-4 evidenceRequirements must include host-runtime'))
})


test('S6-5 ties all ACC-REMOTE-019 sources to the three-surface runtime observation', () => {
  const plan = stage.stagePlan.stages['S6-5']
  const rows = migrationFile().mappings.filter(row => row.dueStage === 'S6-5' && row.caseId === 'ACC-REMOTE-019')
  assert.equal(rows.length, 3)
  const observation = plan.nativeObservations.find(row => row.relatedAssertion.caseId === 'ACC-REMOTE-019')
  assert.match(observation.title, /^ACC-REMOTE-019 .*model .*panel .*logs/u)
  const runtime = plan.runtimeObligations.find(row => row.id === observation.obligation)
  assert.equal(runtime.testFile, observation.testFile)
  assert.ok(runtime.testNames.includes(observation.title))
  for (const row of rows) {
    assert.equal(row.targetTestPath, observation.testFile)
    assert.equal(row.targetTestName, observation.title)
  }
})

test('S6-5 stage exit report requires 175 mappings, real runtime obligations and platform observations', () => {
  const report = {
    gate: 'acceptance:stage-exit', mode: 'explicit-stage-exit', stage: 'S6-5', current: 'S6-5',
    status: 'PASS', certification: false, errors: [],
    migration: { historicalCommit: HISTORICAL_COMMIT, mappings: 1218, additions: 26, cases: 287 },
    due: { stage: 'S6-5', mappings: { total: 175, resolved: 175, pending: 0 }, additions: { total: 6, resolved: 6, pending: 0 } },
    sharedLogic: { executed: true, assertions: 64, passed: 64, failed: 0 },
    runtimeObligations: { executed: true, obligations: 6, passed: 6, failed: 0, tests: 24, passedTests: 24, failedTests: 0 },
    downstreamPending: { status: 'NOT_RUN', mappings: 41, additions: 0, dueStages: { 'S6-6': 41 } },
    acceptanceEvidence: { status: 'NOT_RUN', certification: false, runs: 0, accepted: 0, coveredCases: 0 },
    nativeRegistration: { certification: false, required: { linux: 4, darwin: 4, win32: 4 } },
  }
  assert.deepEqual(validateStageExitReport(report, { platform: 'linux' }).errors, [])
  assert.deepEqual(validateStageExitReport(report, { platform: 'win32' }).errors, [])
  const mutations = [
    next => { next.status = 'FAIL' },
    next => { next.certification = true },
    next => { next.due.mappings.resolved = 174; next.due.mappings.pending = 0 },
    next => { next.due.mappings.pending = 1 },
    next => { next.due.additions.total = 5 },
    next => { next.sharedLogic.passed = 63 },
    next => { next.runtimeObligations.failed = 1 },
    next => { next.runtimeObligations.tests = 19 },
    next => { next.downstreamPending.status = 'PASS' },
    next => { next.downstreamPending.mappings = 40 },
    next => { next.acceptanceEvidence.accepted = 1 },
    next => { next.acceptanceEvidence.certification = true },
    next => { next.nativeRegistration.required.darwin = 3 },
    next => { next.nativeRegistration.certification = true },
  ]
  for (const mutate of mutations) {
    const bad = structuredClone(report)
    mutate(bad)
    assert.ok(validateStageExitReport(bad, { platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux' }).errors.length > 0, JSON.stringify(mutate))
  }
})

test('only the terminal stage can remain current after acceptance and every terminal migration stays pinned', () => {
  const plan = structuredClone(stage.stagePlan)
  const migration = migrationFile()
  plan.current = 'S6-5'
  delete plan.accepted['S6-6']
  assert.ok(validateStageExit({ migration, stagePlan: plan }).errors.some(message => message.includes('S6-5 must precede current')))
  for (const rows of [migration.mappings, migration.additions]) {
    rows.find(row => row.dueStage === 'S6-6').migrationCommit = null
  }
  const result = validateStageExit({ migration, stagePlan: stage.stagePlan })
  assert.equal(result.errors.filter(message => message.includes('terminal migration must be pinned')).length, 2)
})

test('terminal trace checks predecessor declarations and preserves the SQLite split at both revisions', () => {
  const plan = structuredClone(stage.stagePlan)
  const migration = migrationFile()
  const runtime = Object.values(plan.stages).flatMap(item => item.runtimeObligations ?? [])
  assert.equal(runtime.length, 33)
  assert.equal(runtime.flatMap(item => item.testNames).length, 251)
  assert.equal(Object.values(plan.stages).flatMap(item => item.dueAssertions ?? []).length, 137)
  const storage = runtime.find(row => row.id === 'RT-SQLITE-01')
  const addition = migration.additions.find(row => row.targetTestPath === storage.testFile)
  assert.deepEqual(addition.testRevision.replacements, [
    'rejects incompatible compatibility vectors and foreign platforms',
    'refuses loose modes and symlinked database directories',
  ])
  for (const name of addition.testRevision.replacements) assert.ok(storage.testNames.includes(name))
  assert.deepEqual(validateStageExit({ migration, stagePlan: plan }).errors, [])
  addition.testRevision.previous = 'invented historical title'
  storage.testNames = storage.testNames.filter(name => name !== addition.testRevision.replacements[1])
  runtime.find(row => row.id === 'RT-IPC-02').testNames.push('native-unavailable')
  const { errors } = validateStageExit({ migration, stagePlan: plan })
  assert.ok(errors.some(message => message.includes('missing historical test')))
  assert.ok(errors.some(message => message.includes('missing due assertion or runtime obligation coverage for test refuses loose modes')))
  assert.ok(errors.some(message => message.includes('expected one current test declaration: tests/integration/ipc-peer-auth.spec.ts: native-unavailable')))
})
