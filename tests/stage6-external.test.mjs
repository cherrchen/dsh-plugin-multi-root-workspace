import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { REPO_ROOT } from '../scripts/check-acceptance.mjs'
import { buildExecutionPlan, ledgerReconciliation } from '../scripts/stage6-external.mjs'
import { stage6ProductTrace } from '../scripts/lib/stage6-trace.mjs'

const cli = (args, timeout = 120_000) => spawnSync(process.execPath, ['scripts/stage6-external.mjs', ...args], {
  cwd: REPO_ROOT, encoding: 'utf8', timeout,
})

function fixtureLedger() {
  const trace = stage6ProductTrace()
  const counts = new Map()
  for (const row of trace.assertions) {
    if (row.stage === 'stage-6') counts.set(row.caseId, (counts.get(row.caseId) ?? 0) + 1)
  }
  const cases = Object.keys(trace.scope.cases).map(caseId => ({ caseId, assertions: counts.get(caseId) }))
  const ids = ['U', 'K', 'E', 'T', 'I', 'G', 'F', 'J', 'L', 'W', 'S', 'H', 'P', 'Q', 'V', 'M', 'Z']
  const packages = Object.fromEntries(ids.map(id => [id, { caseIds: [], assertions: 0 }]))
  packages.U = { caseIds: cases.map(row => row.caseId), assertions: cases.reduce((sum, row) => sum + row.assertions, 0) }
  return { scope: { product: [246, 917] }, packages }
}

test('projects frozen inputs into V/Z/M entries without claiming execution', () => {
  const plan = buildExecutionPlan()
  assert.equal(plan.kind, 'stage6-external-vzm')
  assert.equal(plan.certification, false)
  assert.deepEqual(plan.denominators.product, { cases: 246, assertions: 917 })
  assert.equal(plan.denominators.obligations, 228)
  assert.equal(plan.denominators.designExpansions, 6150)
  assert.deepEqual(plan.denominators.certification, { targets: 11, slots: 215 })
  assert.deepEqual(plan.denominators.full, { targets: 19, slots: 559 })
  assert.deepEqual(plan.denominators.external, {
    live: { cases: 12, assertions: 39, mandatory: 132, optional: 60, excluded: 0 },
    manual: { cases: 7, assertions: 23, mandatory: 52, optional: 0, excluded: 3 },
  })
  assert.deepEqual(Object.keys(plan.phases), ['v', 'z', 'm'])
  for (const phase of Object.values(plan.phases)) {
    assert.equal(phase.certification, false)
    assert.equal(phase.status, 'NOT_RUN')
    assert.ok(phase.prerequisites.length && phase.entries.length)
    for (const entry of phase.entries) {
      assert.ok(entry.id && entry.command && entry.kind)
      assert.equal(typeof entry.requiresAuthorization, 'boolean')
    }
  }
  assert.equal(plan.phases.m.cases.live.length, 12)
  assert.equal(plan.phases.m.cases.manual.length, 7)
  assert.ok(plan.phases.m.cases.manual.some(row => row.caseId === 'ACC-HOST-012'))
  assert.ok(plan.phases.v.entries.some(entry => entry.command.includes('--run-local')))
  assert.ok(plan.phases.z.entries.filter(entry => entry.kind === 'external').every(entry => entry.requiresAuthorization))
  assert.ok(plan.phases.m.entries.some(entry => entry.command === 'node scripts/stage6-external.mjs m --report <single-vitest-json>'))
})

test('reconciles a 17-package ledger with the frozen 246/917 partition and rejects drift', () => {
  const ledger = fixtureLedger()
  const summary = ledgerReconciliation(ledger)
  assert.equal(summary.packages, 17)
  assert.equal(summary.cases, 246)
  assert.equal(summary.assertions, 917)
  assert.equal(summary.distinctCases, 246)
  assert.equal(summary.obligations, 228)
  assert.equal(summary.perPackage.find(row => row.id === 'U').cases, 246)
  assert.equal(summary.scope, 'denominator-and-package-partition')
  assert.match(summary.limitation, /per-assertion runtime execution/u)
  assert.match(summary.limitation, /historical responsibility attribution/u)

  const duplicate = fixtureLedger()
  duplicate.packages.K.caseIds.push(duplicate.packages.U.caseIds[0])
  assert.throws(() => ledgerReconciliation(duplicate), /inconsistent stage6 external/u)

  const wrongCount = fixtureLedger()
  wrongCount.packages.U.assertions--
  assert.throws(() => ledgerReconciliation(wrongCount), /inconsistent stage6 external/u)

  const renamed = fixtureLedger()
  renamed.packages.UU = renamed.packages.U
  delete renamed.packages.U
  assert.throws(() => ledgerReconciliation(renamed), /inconsistent stage6 external/u)

  const swapped = fixtureLedger()
  swapped.packages.X = swapped.packages.V
  delete swapped.packages.V
  assert.throws(() => ledgerReconciliation(swapped), /inconsistent stage6 external/u)

  const missingPackage = fixtureLedger()
  delete missingPackage.packages.Z
  assert.throws(() => ledgerReconciliation(missingPackage), /inconsistent stage6 external/u)

  const missingCase = fixtureLedger()
  missingCase.packages.U.caseIds.pop()
  missingCase.packages.U.assertions = 916
  assert.throws(() => ledgerReconciliation(missingCase), /inconsistent stage6 external/u)

  const wrongScope = fixtureLedger()
  wrongScope.scope.product = [246, 916]
  assert.throws(() => ledgerReconciliation(wrongScope), /inconsistent stage6 external/u)
})

test('prints the plan without leaking local paths', () => {
  const result = cli(['plan'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!result.stdout.includes(REPO_ROOT) && !result.stderr.includes(REPO_ROOT))
  const plan = JSON.parse(result.stdout)
  assert.equal(plan.kind, 'stage6-external-vzm')
  assert.equal(plan.phases.m.cases.live.length, 12)
})

test('checks a supplied ledger and fails closed on invalid or missing input', () => {
  const directory = mkdtempSync(join(tmpdir(), 'stage6-external-'))
  try {
    const validPath = join(directory, 'ledger.json')
    writeFileSync(validPath, JSON.stringify(fixtureLedger()))
    const valid = cli(['check', '--ledger', validPath])
    assert.equal(valid.status, 0, valid.stderr)
    assert.ok(!valid.stdout.includes(directory) && !valid.stderr.includes(directory))
    const summary = JSON.parse(valid.stdout)
    assert.equal(summary.kind, 'stage6-external-check')
    assert.equal(summary.ledger.packages, 17)
    assert.equal(summary.ledger.cases, 246)
    assert.equal(summary.ledger.assertions, 917)

    const invalidPath = join(directory, 'invalid.json')
    const invalid = fixtureLedger()
    invalid.packages.U.assertions = 0
    writeFileSync(invalidPath, JSON.stringify(invalid))
    const mismatch = cli(['check', '--ledger', invalidPath])
    assert.equal(mismatch.status, 1)
    assert.ok(!mismatch.stdout && !mismatch.stderr.includes(directory) && !mismatch.stderr.includes(REPO_ROOT))

    const renamedPath = join(directory, 'renamed.json')
    const renamed = fixtureLedger()
    renamed.packages.UU = renamed.packages.U
    delete renamed.packages.U
    writeFileSync(renamedPath, JSON.stringify(renamed))
    const renameResult = cli(['check', '--ledger', renamedPath])
    assert.equal(renameResult.status, 1)
    assert.ok(!renameResult.stdout && !renameResult.stderr.includes(directory) && !renameResult.stderr.includes(REPO_ROOT))

    const missing = cli(['check', '--ledger', join(directory, 'absent.json')])
    assert.equal(missing.status, 1)
    assert.ok(!missing.stderr.includes(directory) && !missing.stderr.includes(REPO_ROOT))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('prints each phase entry and validates command-specific actions', () => {
  for (const phase of ['v', 'z', 'm']) {
    const result = cli([phase])
    assert.equal(result.status, 0, result.stderr)
    const entry = JSON.parse(result.stdout)
    assert.equal(entry.id, phase.toUpperCase())
    assert.equal(entry.certification, false)
    assert.ok(entry.entries.length)
  }
  assert.equal(cli(['v', '--check']).status, 1)
  assert.equal(cli(['z', '--run-local']).status, 1)
  assert.equal(cli(['m', '--collect', '--run-local']).status, 1)
  assert.equal(cli(['z', '--check', '--collect']).status, 1)
  assert.equal(cli(['unknown']).status, 1)
})

test('reports candidate identity and cleanliness without mutating the tree', () => {
  const result = cli(['z', '--check'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!result.stdout.includes(REPO_ROOT) && !result.stderr.includes(REPO_ROOT))
  const check = JSON.parse(result.stdout)
  assert.equal(check.kind, 'stage6-external-z-check')
  assert.equal(check.certification, false)
  assert.equal(check.profile, 'dsh-0.2.2-rc.5')
  assert.match(check.candidate.commit, /^[0-9a-f]{40}$/u)
  assert.match(check.candidate.tree, /^[0-9a-f]{40}$/u)
  assert.equal(typeof check.candidate.dirty, 'boolean')
  assert.equal(check.clean, !check.candidate.dirty)
  assert.match(check.specDigest, /^[0-9a-f]{64}$/u)
})

test('m --collect expands the external inventory through the collection driver', () => {
  const result = cli(['m', '--collect'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!result.stdout.includes(REPO_ROOT) && !result.stderr.includes(REPO_ROOT))
  const inventory = JSON.parse(result.stdout)
  assert.equal(inventory.kind, 'stage6-external-preparation')
  assert.equal(inventory.certification, false)
  assert.equal(inventory.runtime.length, 80)
  assert.equal(inventory.product.live.totals.cases, 12)
  assert.equal(inventory.product.manual.totals.cases, 7)
})

test('m --report and m --collect --report share one read-only report syntax', () => {
  const inventory = JSON.parse(cli(['m', '--collect']).stdout)
  const row = inventory.runtime[0]
  const report = {
    success: true, numTotalTests: 1, numPassedTests: 0, numPendingTests: 1, numTodoTests: 0, numFailedTests: 0,
    numTotalTestSuites: 1, numPassedTestSuites: 1, numFailedTestSuites: 0, numPendingTestSuites: 0,
    testResults: [{ name: row.file, status: 'passed', assertionResults: [
      { fullName: row.title, ancestorTitles: [], title: row.title, status: 'skipped' },
    ] }],
  }
  const directory = mkdtempSync(join(tmpdir(), 'stage6-external-report-'))
  try {
    const reportPath = join(directory, 'vitest.json')
    writeFileSync(reportPath, JSON.stringify(report))
    for (const args of [['m', '--report', reportPath], ['m', '--collect', '--report', reportPath]]) {
      const result = cli(args)
      assert.equal(result.status, 0, result.stderr)
      assert.ok(!result.stdout.includes(directory) && !result.stderr.includes(REPO_ROOT))
      const collected = JSON.parse(result.stdout)
      assert.equal(collected.kind, 'stage6-external-preparation')
      assert.equal(collected.attempt.runnerSuccess, true)
      assert.equal(collected.attempt.states[row.id], 'skipped')
      assert.equal(collected.attempt.missing.length, 79)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('rejects a missing or bad ledger before m collection starts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'stage6-external-ledger-'))
  try {
    const badPath = join(directory, 'bad.json')
    const bad = fixtureLedger()
    bad.packages.U.assertions = 0
    writeFileSync(badPath, JSON.stringify(bad))
    for (const ledgerPath of [join(directory, 'missing.json'), badPath]) {
      const result = cli(['m', '--collect', '--ledger', ledgerPath])
      assert.equal(result.status, 1)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, /stage6-external: command failed/u)
      assert.ok(!result.stderr.includes(directory) && !result.stderr.includes(REPO_ROOT))
    }

    const validPath = join(directory, 'valid.json')
    writeFileSync(validPath, JSON.stringify(fixtureLedger()))
    const valid = cli(['m', '--collect', '--ledger', validPath])
    assert.equal(valid.status, 0, valid.stderr)
    assert.ok(!valid.stdout.includes(directory) && !valid.stderr.includes(directory))
    const inventory = JSON.parse(valid.stdout)
    assert.equal(inventory.kind, 'stage6-external-preparation')
    assert.equal(inventory.runtime.length, 80)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
