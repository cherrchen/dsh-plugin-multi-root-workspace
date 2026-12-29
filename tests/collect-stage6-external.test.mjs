import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import test from 'node:test'
import { REPO_ROOT } from '../scripts/check-acceptance.mjs'
import { collectAttempt, productChecklist } from '../scripts/collect-stage6-external.mjs'
import { sha256 } from '../scripts/lib/acceptance-evidence.mjs'
import { stage6ProductTrace } from '../scripts/lib/stage6-trace.mjs'

test('collects every expanded live declaration without opening a supplied descriptor or starting a test', () => {
  const sentinel = 'unreadable-private-fixture'
  const result = spawnSync(process.execPath, ['scripts/collect-stage6-external.mjs'], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 120_000,
    env: { ...process.env, DSH_MULTI_ROOT_SSH_LIVE: sentinel, DSH_MULTI_ROOT_BROKER_LIVE: sentinel,
      DSH_TEST_WINDOWS_OPENSSH_FIXTURE: sentinel, DSH_TEST_WSL_BRIDGE_FIXTURE: sentinel,
      DSH_TEST_GROUP: 'unit', S65_DESCRIPTOR: sentinel, S65_INPUT: sentinel },
  })
  assert.equal(result.status, 0)
  assert.ok(!result.stdout.includes(sentinel) && !result.stderr.includes(sentinel))
  assert.ok(!result.stdout.includes(REPO_ROOT))
  const plan = JSON.parse(result.stdout)
  assert.equal(plan.certification, false)
  assert.equal(plan.present.S65_INPUT, true)
  assert.equal(plan.attempt, undefined)
  assert.equal(plan.runtime.length, 80)
  assert.equal(new Set(plan.runtime.map(row => row.id)).size, 80)
  assert.equal(new Set(plan.runtime.map(row => row.file)).size, 9)
  assert.deepEqual(plan.byLane, { ssh: 25, broker: 12, openssh: 8, password: 7, passwordSetup: 1,
    helper: 1, switch: 4, bridge: 19, terminate: 3 })
  for (const row of plan.runtime) {
    assert.ok(row.line > 0 && row.observe && row.title && row.status === 'NOT_RUN')
    assert.equal(row.inputs.includes('DSH_TEST_WSL_BRIDGE_TERMINATE'), row.title.includes('Debian terminate'))
    assert.equal(row.inputs.includes('S65_INPUT'), row.title.startsWith('protects password fixture '))
    assert.equal(row.inputs.includes('S65_GUEST'), row.title.startsWith('installs pinned Helper '))
    assert.equal(row.inputs.includes('DSH_TEST_S65_WSL'), row.title.startsWith('persists real selections '))
  }
})

test('carries reviewed combinations, companion duties and refusal effects without creating reviews', () => {
  const { live, manual } = productChecklist()
  assert.deepEqual(live.totals, { cases: 12, assertions: 39, mandatory: 132, optional: 60, excluded: 0 })
  assert.deepEqual(manual.totals, { cases: 7, assertions: 23, mandatory: 52, optional: 0, excluded: 3 })
  const { scope, assertions, receipts } = stage6ProductTrace()
  for (const row of [...live.cases, ...manual.cases]) {
    assert.deepEqual(row.combinations, scope.cases[row.caseId].combinations)
    assert.deepEqual(row.receipts, receipts[row.caseId])
    assert.ok(row.prompt && row.status === 'NOT_RUN' && !row.review)
    const expected = assertions.filter(item => item.caseId === row.caseId)
    assert.equal(row.assertions.length, expected.length)
    for (const { index, collect, ...assertion } of row.assertions) {
      assert.deepEqual(assertion, expected[index].assertion)
      assert.equal(collect.includes('absenceSha256'), assertion.kind === 'deny')
    }
  }
  assert.deepEqual(manual.cases.find(row => row.caseId === 'ACC-HOST-012').combinations.map(x => x.kind), ['excluded'])
})

const runtime = [
  { id: 'first', file: 'tests/a.live.e2e.ts', title: 'suite alpha' },
  { id: 'second', file: 'tests/b.live.e2e.ts', title: 'suite alpha' },
]
const report = () => ({
  success: true, numTotalTests: 1, numPassedTests: 0, numPendingTests: 1, numTodoTests: 0, numFailedTests: 0,
  numTotalTestSuites: 1, numPassedTestSuites: 1, numFailedTestSuites: 0, numPendingTestSuites: 0,
  testResults: [{ name: join(REPO_ROOT, runtime[0].file), status: 'passed', assertionResults: [
    { fullName: 'suite alpha', status: 'skipped', failureMessages: ['private diagnostic'] },
  ] }],
})

test('retains skipped and missing IDs separately even on a successful runner exit', () => {
  const bytes = JSON.stringify(report())
  assert.deepEqual(collectAttempt(runtime, bytes), {
    runnerSuccess: true, reportSha256: sha256(bytes), states: { first: 'skipped' }, missing: ['second'],
    suiteCounts: { total: 1, passed: 1, failed: 0, pending: 0 }, files: { [runtime[0].file]: 'passed' },
    counts: { passed: 0, failed: 0, skipped: 1, todo: 0 },
  })
})

test('retains failures without including private runner messages or attributing a later pass to them', () => {
  const failed = report()
  failed.testResults[0].status = 'failed'
  failed.numFailedTestSuites = 1
  failed.numPassedTestSuites = 0
  failed.testResults[0].assertionResults[0].status = 'failed'
  const attempt = collectAttempt(runtime, JSON.stringify({ ...failed, success: false, numPendingTests: 0, numFailedTests: 1 }))
  assert.equal(attempt.runnerSuccess, false)
  assert.equal(attempt.states.first, 'failed')
  assert.ok(!JSON.stringify(attempt).includes('private diagnostic'))
  const retry = report()
  retry.testResults[0].name = runtime[1].file
  retry.testResults[0].assertionResults[0].status = 'passed'
  const separate = collectAttempt(runtime, JSON.stringify({ ...retry, numPendingTests: 0, numPassedTests: 1 }))
  assert.deepEqual(separate.states, { second: 'passed' })
  assert.deepEqual(separate.missing, ['first'])
})

test('counts nested suites separately from files, including pending suites', () => {
  const input = { ...report(), numTotalTestSuites: 3, numPassedTestSuites: 2, numPendingTestSuites: 1 }
  const attempt = collectAttempt(runtime, JSON.stringify(input))
  assert.deepEqual(attempt.suiteCounts, { total: 3, passed: 2, failed: 0, pending: 1 })
  assert.deepEqual(attempt.files, { [runtime[0].file]: 'passed' })
  assert.equal(attempt.runnerSuccess, true)
})

// Reduce total and passed together so arithmetic alone cannot catch a missing suite.
function skippedSuites(pathsByFile, total) {
  const rows = []
  const testResults = pathsByFile.map((paths, fileIndex) => {
    const file = runtime[fileIndex].file
    const assertionResults = paths.map((ancestorTitles, index) => {
      const title = 'case ' + index
      const fullName = [...ancestorTitles, title].join(' ')
      rows.push({ id: 'row-' + rows.length, file, title: fullName })
      return { ancestorTitles, title, fullName, status: 'skipped' }
    })
    return { name: file, status: 'passed', assertionResults }
  })
  return collectAttempt(rows, JSON.stringify({
    ...report(), testResults, numTotalTestSuites: total, numPassedTestSuites: total,
    numTotalTests: rows.length, numPendingTests: rows.length,
  }))
}

test('counts each visible prefix once per file, including parents with no direct tests', () => {
  const paths = [[['outer', 'inner'], ['outer', 'inner'], ['outer', 'other'], []]]
  assert.throws(() => skippedSuites(paths, 3), /inconsistent external collection/u)
  const attempt = skippedSuites(paths, 4)
  assert.equal(attempt.counts.skipped, 4)
  assert.deepEqual(attempt.states, skippedSuites(paths, 6).states)
})

test('counts identical ancestor paths independently across files', () => {
  const paths = [[['outer']], [['outer']]]
  assert.throws(() => skippedSuites(paths, 2), /inconsistent external collection/u)
  assert.throws(() => skippedSuites(paths, 3), /inconsistent external collection/u)
  assert.equal(skippedSuites(paths, 4).suiteCounts.total, 4)
})

test('keeps same-named children under distinct parents and literal separators distinct', () => {
  const paths = [[['a', 'child'], ['b', 'child'], ['a > child'], ['a']]]
  assert.throws(() => skippedSuites(paths, 5), /inconsistent external collection/u)
  assert.equal(skippedSuites(paths, 6).counts.skipped, 4)
})

function failedSuite() {
  const input = { ...report(), success: false, numFailedTestSuites: 1, numPassedTestSuites: 0 }
  input.testResults[0].status = 'failed'
  input.testResults[0].message = 'private hook diagnostic'
  return input
}

test('preserves a suite failure after a passed assertion and rejects the same report marked successful', () => {
  const input = failedSuite()
  input.numPendingTests = 0
  input.numPassedTests = 1
  input.testResults[0].assertionResults[0].status = 'passed'
  const attempt = collectAttempt(runtime, JSON.stringify(input))
  assert.equal(attempt.runnerSuccess, false)
  assert.equal(attempt.suiteCounts.failed, 1)
  assert.equal(attempt.files[runtime[0].file], 'failed')
  assert.deepEqual(attempt.states, { first: 'passed' })
  assert.ok(!JSON.stringify(attempt).includes('private hook diagnostic'))
  assert.throws(() => collectAttempt(runtime, JSON.stringify({ ...input, success: true })), /inconsistent external collection/u)
})

test('keeps skipped and absent assertions distinct when setup or collection fails', () => {
  const input = failedSuite()
  assert.equal(collectAttempt(runtime, JSON.stringify(input)).counts.skipped, 1)
  input.numTotalTests = input.numPendingTests = 0
  input.testResults[0].assertionResults = []
  const attempt = collectAttempt(runtime, JSON.stringify(input))
  assert.equal(attempt.runnerSuccess, false)
  assert.deepEqual(attempt.states, {})
  assert.deepEqual(attempt.missing, ['first', 'second'])
  input.testResults[0].name = 'other/unknown.ts'
  assert.throws(() => collectAttempt(runtime, JSON.stringify(input)), /inconsistent external collection/u)
})

for (const [condition, mutate] of Object.entries({
  'failed assertion in a passed file with coherent failure counts': r => {
    r.testResults[0].assertionResults[0].status = 'failed'
    Object.assign(r, { success: false, numPendingTests: 0, numFailedTests: 1, numTotalTestSuites: 2, numFailedTestSuites: 1 })
  },
  'failed file with no failures counted': r => { r.testResults[0].status = 'failed' },
  'failed suite with success true and all assertions skipped': r => { Object.assign(r, failedSuite(), { success: true }) },
  'success false without a failed test or suite': r => { r.success = false },
  'unknown file state': r => { r.testResults[0].status = 'skipped' },
  'missing file state': r => { delete r.testResults[0].status },
  'missing suite counter': r => { delete r.numPendingTestSuites },
  'non-array ancestor path': r => { r.testResults[0].assertionResults[0].ancestorTitles = 'outer' },
  'non-string ancestor name': r => {
    r.numTotalTestSuites = r.numPassedTestSuites = 2
    r.testResults[0].assertionResults[0].ancestorTitles = [null]
  },
  'contradictory suite total': r => { r.numTotalTestSuites++ },
  'negative suite counter': r => { r.numPassedTestSuites = 2; r.numPendingTestSuites = -1 },
  'fractional suite counters': r => { r.numPassedTestSuites = r.numPendingTestSuites = 0.5 },
  'unsafe suite counters': r => { r.numTotalTestSuites = r.numPassedTestSuites = Number.MAX_SAFE_INTEGER + 1 },
  'fewer suites than files': r => {
    r.testResults.push({ ...r.testResults[0], name: runtime[1].file })
    r.numTotalTests = r.numPendingTests = 2
  },
  'suite failures assigned to passed file roots': r => {
    Object.assign(r, { success: false, numPassedTestSuites: 0, numFailedTestSuites: 1 })
  },
  'duplicate suite': r => r.testResults.push(r.testResults[0]),
  'duplicate row': r => r.testResults[0].assertionResults.push(r.testResults[0].assertionResults[0]),
  'wrong directory': r => { r.testResults[0].name = 'other/a.live.e2e.ts' },
  'unknown title': r => { r.testResults[0].assertionResults[0].fullName = 'alpha' },
  'unknown result': r => { r.testResults[0].assertionResults[0].status = 'ok' },
  'inconsistent totals': r => { r.numPendingTests = 0 },
  'empty report': r => { r.testResults = []; r.numTotalTests = r.numPendingTests = 0 },
})) {
  test('rejects ' + condition, () => {
    const input = report()
    mutate(input)
    assert.throws(() => collectAttempt(runtime, JSON.stringify(input)), /inconsistent external collection/u)
  })
}
