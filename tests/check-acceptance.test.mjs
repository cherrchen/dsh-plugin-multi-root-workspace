import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadRegistry, validateAcceptance, checkTraceFreshness, validateStage6 } from '../scripts/check-acceptance.mjs'
import { generateInitialMigration, validateMigration, validateStageExit } from '../scripts/lib/acceptance-migration.mjs'

const registry = loadRegistry()
// Attach the actual gate diagnostics to each isolated GOV-008 probe. The
// TAP reporter keeps test outcomes separate from their underlying observations.
function observe(t, probe, errors) {
  t.diagnostic(JSON.stringify({ caseId: 'ACC-GOV-008', probe, errors }))
}
const clone = value => JSON.parse(JSON.stringify(value))
const fresh = () => clone({ model: registry.model, obligations: registry.obligations, cases: registry.cases, certification: registry.certification })
const errorsOf = context => validateAcceptance(context).errors.map(item => item.message)
const findCase = (cases, id) => cases.find(item => item.id === id)

test('Stage 6 locks 287 cases, 228 obligations and 19 CT targets without certifying', () => {
  const stage = JSON.parse(readFileSync(new URL('../scripts/acceptance/stage-6.json', import.meta.url), 'utf8'))
  assert.equal(stage.frozenDenominators.cases, 287)
  assert.equal(stage.frozenDenominators.obligations, 228)
  assert.equal(stage.frozenDenominators.certificationTargets, 19)
  assert.equal(registry.model.frozenDenominators.targets, 15)
  assert.ok(registry.cases.every(item => item.evidence.target_status === 'pending'))
  assert.deepEqual(validateStage6(), [])
})

test('rejects Stage 6 identity and denominator drift', () => {
  const stage = JSON.parse(readFileSync(new URL('../scripts/acceptance/stage-6.json', import.meta.url), 'utf8'))
  const model = clone(registry.model)
  stage.frozenDenominators.cases = 288
  model.baseline.signedDesign = '0'.repeat(40)
  const errors = validateStage6({ stage, model }).map(item => item.message)
  assert.ok(errors.some(message => /denominator drift: cases/.test(message)))
  assert.ok(errors.some(message => /baseline drift: signedDesign/.test(message)))
})

test('complete registry passes the acceptance gate', t => {
  const issues = []
  const { errors, coverage } = validateAcceptance({ model: registry.model, obligations: registry.obligations,
    cases: registry.cases, certification: registry.certification })
  checkTraceFreshness(issues, { obligations: registry.obligations, coverage })
  assert.deepEqual(errors, [])
  assert.deepEqual(issues, [])
  observe(t, 'positive', errors)
})

test('rejects a dropped case leaving an obligation uncovered', t => {
  const context = fresh()
  const ref = 'INV-OPS-008'
  const covering = context.cases.filter(item => (item.invariants ?? []).includes(ref))
  assert.ok(covering.length > 0)
  context.cases = context.cases.filter(item => !covering.includes(item))
  const errors = errorsOf(context)
  assert.ok(errors.some(message => message.includes(ref) && message.includes('has no acceptance case')))
  observe(t, 'missing-case', errors)
})

test('rejects a removed obligation and shrunken denominator', t => {
  const context = fresh()
  context.obligations.obligations = context.obligations.obligations.filter(item => item.id !== 'INV-OPS-008')
  const errors = errorsOf(context)
  assert.ok(errors.some(message => message.includes('invariants') && message.includes('!= frozen')))
  observe(t, 'missing-obligation', errors)
})

test('rejects tampered frozen denominators', t => {
  const context = fresh()
  context.model.frozenDenominators.retain = 63
  const errors = errorsOf(context)
  assert.ok(errors.some(message => message.includes('retain') && message.includes('!= frozen')))
  observe(t, 'denominator', errors)
})

test('rejects a dangling obligation reference', t => {
  const context = fresh()
  findCase(context.cases, 'ACC-GOV-001').invariants = ['INV-NOPE-999']
  const errors = errorsOf(context)
  assert.ok(errors.some(message => message.includes('unknown obligation reference INV-NOPE-999')))
  observe(t, 'reference', errors)
})

test('rejects a missing implementation path', t => {
  const context = fresh()
  findCase(context.cases, 'ACC-GOV-001').evidence.implementation = ['src/does-not-exist.ts']
  const errors = errorsOf(context)
  assert.ok(errors.some(message => message.includes('missing path')))
  observe(t, 'path', errors)
})

test('rejects deny assertions without an observable absence', t => {
  const context = fresh()
  const target = findCase(context.cases, 'ACC-GOV-001')
  target.verification.assertions = [{ kind: 'deny', expect: 'must reject' }]
  const errors = errorsOf(context)
  assert.ok(errors.some(message => message.includes('observable absence')))
  observe(t, 'effect', errors)
})

test('rejects runtime evidence claims during Stage 5F', t => {
  const context = fresh()
  findCase(context.cases, 'ACC-GOV-001').evidence.target_status = 'pass'
  const errors = errorsOf(context)
  assert.ok(errors.some(message => message.includes('target_status')))
  observe(t, 'target-status', errors)
})

test('rejects cross-platform inference in per-platform evidence', t => {
  const context = fresh()
  const target = findCase(context.cases, 'ACC-GOV-009')
  target.evidence.scope = 'per-platform'
  target.applicability.platforms = ['darwin', 'linux']
  const errors = errorsOf(context)
  assert.ok(errors.some(message => message.includes('exactly one platform')))
  observe(t, 'axes', errors)
})

test('rejects a missing mandatory evidence class', t => {
  const context = fresh()
  findCase(context.cases, 'ACC-GOV-009').evidence.requirements = ['identity']
  const errors = errorsOf(context)
  assert.ok(errors.some(message => message.includes('requires evidence class')))
  observe(t, 'class', errors)
})

test('rejects duplicate case ids', () => {
  const context = fresh()
  context.cases.push(clone(findCase(context.cases, 'ACC-GOV-001')))
  assert.ok(errorsOf(context).some(message => message.includes('duplicate case id')))
})

test('rejects a case stored under the wrong shard', () => {
  const context = fresh()
  findCase(context.cases, 'ACC-GOV-001').shard = '5F-B'
  assert.ok(errorsOf(context).some(message => message.includes('prefix does not belong to shard')))
})

test('rejects a target contract that drifts from the frozen 5E projection', () => {
  const context = fresh()
  context.obligations.obligations.find(item => item.id === 'INV-LOCAL-008').target = 'TGT-LOCAL-AUTH'
  assert.ok(errorsOf(context).some(message => message.includes('INV-LOCAL-008') && message.includes('frozen')))
})

test('rejects a stale traceability projection', t => {
  const context = fresh()
  const target = findCase(context.cases, 'ACC-GOV-001')
  target.invariants = ['INV-LOCAL-005']
  const result = validateAcceptance(context)
  const issues = []
  checkTraceFreshness(issues, { obligations: context.obligations, coverage: result.coverage })
  assert.ok(issues.some(item => item.message.includes('is stale')))
  observe(t, 'trace', issues.map(item => item.message))
})

test('rejects a missing model even when there are no cases to load', () => {
  assert.ok(errorsOf({ ...fresh(), model: { __missing: true }, cases: [] }).includes('missing model.json'))
})

test('rejects nonexistent top-level evidence paths', () => {
  const context = fresh()
  context.cases[0].evidence.tests = ['absent.test.mjs']
  assert.ok(errorsOf(context).some(message => message.includes('missing path: absent.test.mjs')))
})

test('rejects obligations in the wrong reference field', () => {
  const context = fresh()
  context.cases[0].obligations = ['INV-LOCAL-001']
  assert.ok(errorsOf(context).some(message => message.includes('does not belong in obligations')))
})

test('rejects target references outside the declared case scope', () => {
  const context = fresh()
  const item = findCase(context.cases, 'ACC-HOST-001')
  item.applicability.platforms = ['linux']
  assert.ok(errorsOf(context).some(message => message.includes('CT-web-darwin-rc5 outside applicability.platforms')))
})

test('refuses partial trace projections', () => {
  const script = fileURLToPath(new URL('../scripts/check-acceptance.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, '--shard', '5F-D', '--render-trace'], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /full registry/)
  assert.equal(result.stdout, '')
})

test('requires a current contract for domain acceptance criteria', () => {
  const context = fresh()
  const item = findCase(context.cases, 'ACC-OPS-012')
  item.contracts = item.contracts.filter(key => key.startsWith('TGT-'))
  assert.ok(errorsOf(context).some(message => message.includes('AC-LOCAL-007 requires an AS-IS contract')))
})

test('Stage 6 enforces stage plan, stage exit and migration additions', () => {
  const stage = JSON.parse(readFileSync(new URL('../scripts/acceptance/stage-6.json', import.meta.url), 'utf8'))
  const migration = JSON.parse(readFileSync(new URL('../scripts/acceptance/entry-migration.json', import.meta.url), 'utf8'))
  assert.equal(stage.stagePlan.order.length, 7)
  assert.equal(stage.stagePlan.current, 'S6-6')
  assert.deepEqual(stage.stagePlan.accepted, {
    'S6-0': '70deb15613bb99bc056c6fd5be50ede4a7e04422',
    'S6-1': '297a9d99da0cc2caa03e295a3e721a48c7216aa2',
    'S6-2': '0b97afcc6b300f0377278c05cb56b294e7b99dd2',
    'S6-3': '0c023a574e4e3e8dcf0fb139e53a14b193ac1572',
    'S6-4': '9b7818727ce50b56c65dae78eb882889725c87e8',
    'S6-5': '6e9312d94b1e544afd364a3f5be9c5fe948e76cf',
    'S6-6': '3106e51af72ade97fe92b66d70d39627fcd36181',
  })
  const plan = structuredClone(stage.stagePlan)
  delete plan.accepted['S6-6']
  delete plan.accepted['S6-5']
  delete plan.accepted['S6-4']
  delete plan.accepted['S6-3']
  delete plan.accepted['S6-2']
  plan.stages['S6-1'].requiredEntries = []
  const generated = { ...generateInitialMigration(), additions: migration.additions }
  const pending = generated.mappings.find(row => row.status === 'pending' && row.dueStage === 'S6-2')
  assert.ok(pending)
  pending.dueStage = 'S6-1'
  const blocked = validateStageExit({ migration: generated, stagePlan: plan }).errors
  assert.ok(blocked.some(message => message.includes(pending.caseId) && message.includes(pending.sourcePath) && message.includes('due at S6-1')))
  pending.dueStage = 'S6-2'
  assert.deepEqual(validateStageExit({ migration: generated, stagePlan: plan }).errors, [])
  const missingRequired = structuredClone(stage)
  missingRequired.stagePlan.stages['S6-5'].requiredEntries = [['missing/entry.ts', 'missing/test.spec.ts']]
  const requiredErrors = validateStage6({ stage: missingRequired }).map(item => item.message)
  assert.ok(requiredErrors.some(message => /required entry missing: missing\/entry\.ts/u.test(message)))
  const noReason = structuredClone(migration)
  delete noReason.additions[0].reason
  assert.ok(validateMigration({ migration: noReason }).errors.some(message => /addition requires reason/u.test(message)))
  const absentName = structuredClone(migration)
  const domainAddition = absentName.additions.find(row => row.targetEntry === 'packages/domain/src/index.ts')
  domainAddition.targetTestPath = 'tests/engineering/coverage-map.spec.ts'
  domainAddition.targetTestNames = ['definitely absent test title']
  assert.ok(validateMigration({ migration: absentName }).errors.some(message => /target test name is absent/u.test(message)))
  const swapped = structuredClone(stage.stagePlan)
  swapped.order = ['S6-1', 'S6-0', 'S6-2', 'S6-3', 'S6-4', 'S6-5', 'S6-6']
  assert.ok(validateStageExit({ migration: generated, stagePlan: swapped }).errors.some(message => /stage plan order/u.test(message)))
  const unaccepted = structuredClone(stage.stagePlan)
  delete unaccepted.accepted['S6-4']
  assert.ok(validateStageExit({ migration: generated, stagePlan: unaccepted }).errors.some(message => /requires accepted prerequisite S6-4/u.test(message)))
  const tampered = structuredClone(stage)
  tampered.stagePlan.stages['S6-1'].dueAssertions[0].assertionSha256 = '0'.repeat(64)
  assert.ok(validateStage6({ stage: tampered }).some(item => /due assertion|assertionSha256/u.test(item.message)))
  const missingDue = structuredClone(stage)
  delete missingDue.stagePlan.stages['S6-1'].dueAssertions
  assert.ok(validateStage6({ stage: missingDue }).some(item => /non-empty dueAssertions/u.test(item.message)))
  const scope = structuredClone(stage)
  scope.stagePlan.stages['S6-1'].dueAssertions[0].scope = 'platform'
  assert.ok(validateStage6({ stage: scope }).some(item => /scope must be shared-logic/u.test(item.message)))
})
