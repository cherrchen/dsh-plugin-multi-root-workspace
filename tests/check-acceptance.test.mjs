import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadRegistry, validateAcceptance, checkTraceFreshness, validateStage6 } from '../scripts/check-acceptance.mjs'

const registry = loadRegistry()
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

test('complete registry passes the acceptance gate', () => {
  const issues = []
  checkTraceFreshness(issues, {
    obligations: registry.obligations,
    coverage: validateAcceptance({ model: registry.model, obligations: registry.obligations, cases: registry.cases, certification: registry.certification }).coverage,
  })
  assert.deepEqual(validateAcceptance({ model: registry.model, obligations: registry.obligations, cases: registry.cases, certification: registry.certification }).errors, [])
  assert.deepEqual(issues, [])
})

test('rejects a dropped case leaving an obligation uncovered', () => {
  const context = fresh()
  const ref = 'INV-OPS-008'
  const covering = context.cases.filter(item => (item.invariants ?? []).includes(ref))
  assert.ok(covering.length > 0)
  context.cases = context.cases.filter(item => !covering.includes(item))
  assert.ok(errorsOf(context).some(message => message.includes(ref) && message.includes('has no acceptance case')))
})

test('rejects a removed obligation and shrunken denominator', () => {
  const context = fresh()
  context.obligations.obligations = context.obligations.obligations.filter(item => item.id !== 'INV-OPS-008')
  const errors = errorsOf(context)
  assert.ok(errors.some(message => message.includes('invariants') && message.includes('!= frozen')))
})

test('rejects tampered frozen denominators', () => {
  const context = fresh()
  context.model.frozenDenominators.retain = 63
  assert.ok(errorsOf(context).some(message => message.includes('retain') && message.includes('!= frozen')))
})

test('rejects a dangling obligation reference', () => {
  const context = fresh()
  findCase(context.cases, 'ACC-GOV-001').invariants = ['INV-NOPE-999']
  assert.ok(errorsOf(context).some(message => message.includes('unknown obligation reference INV-NOPE-999')))
})

test('rejects a missing implementation path', () => {
  const context = fresh()
  findCase(context.cases, 'ACC-GOV-001').evidence.implementation = ['src/does-not-exist.ts']
  assert.ok(errorsOf(context).some(message => message.includes('missing path')))
})

test('rejects deny assertions without an observable absence', () => {
  const context = fresh()
  const target = findCase(context.cases, 'ACC-GOV-001')
  target.verification.assertions = [{ kind: 'deny', expect: 'must reject' }]
  assert.ok(errorsOf(context).some(message => message.includes('observable absence')))
})

test('rejects runtime evidence claims during Stage 5F', () => {
  const context = fresh()
  findCase(context.cases, 'ACC-GOV-001').evidence.target_status = 'pass'
  assert.ok(errorsOf(context).some(message => message.includes('target_status')))
})

test('rejects cross-platform inference in per-platform evidence', () => {
  const context = fresh()
  const target = findCase(context.cases, 'ACC-GOV-009')
  target.evidence.scope = 'per-platform'
  target.applicability.platforms = ['darwin', 'linux']
  assert.ok(errorsOf(context).some(message => message.includes('exactly one platform')))
})

test('rejects a missing mandatory evidence class', () => {
  const context = fresh()
  findCase(context.cases, 'ACC-GOV-009').evidence.requirements = ['identity']
  assert.ok(errorsOf(context).some(message => message.includes('requires evidence class')))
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

test('rejects a stale traceability projection', () => {
  const context = fresh()
  const target = findCase(context.cases, 'ACC-GOV-001')
  target.invariants = ['INV-LOCAL-005']
  const result = validateAcceptance(context)
  const issues = []
  checkTraceFreshness(issues, { obligations: context.obligations, coverage: result.coverage })
  assert.ok(issues.some(item => item.message.includes('is stale')))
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
