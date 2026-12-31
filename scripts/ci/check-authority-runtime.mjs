/** Positive native observations, independent of the aggregate Vitest exit code. */
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

const git = rev => execFileSync('git', ['rev-parse', rev], { encoding: 'utf8' }).trim()
const [commit, tree, runtime] = readFileSync('runtime-results/identity.txt', 'utf8').trim().split(/\r?\n/u)
assert.equal(commit, process.env.GITHUB_SHA)
assert.equal(commit, git('HEAD'))
assert.equal(tree, git('HEAD^{tree}'))
assert.deepEqual(JSON.parse(runtime), [process.platform, process.arch, process.version])
assert.ok(['linux', 'darwin', 'win32'].includes(process.platform))
const report = JSON.parse(readFileSync(process.platform === 'win32' ? 'runtime-results/windows.json' : 'runtime-results/posix.json', 'utf8'))
assert.equal(report.success, true)
const lifecycle = report.testResults.find(suite => suite.name.replaceAll('\\', '/').endsWith('/tests/engineering/process-lifecycle.spec.ts'))
const lifecycleTitles = [
  ...[0, 7, 124, 'timeout'].map(outcome => 'independently observes descendant cleanup after ' + outcome),
  'acknowledges cancellation during startup without leaving an owned process',
  'reaps nested descendants after cancellation',
]
for (const title of lifecycleTitles) {
  assert.deepEqual(lifecycle?.assertionResults.filter(test => test.title === title).map(test => test.status), ['passed'], title)
}
const recoveryTitle = 'orders a three-process revoke before fresh admission and recovers its receipt without replay'
const recovery = report.testResults.filter(suite => suite.name.replaceAll('\\', '/').endsWith('/tests/e2e/authority-process.e2e.ts'))
assert.equal(recovery.length, 1, 'Expected one native Authority process suite')
assert.deepEqual(recovery[0].assertionResults.filter(test => test.title === recoveryTitle).map(test => test.status), ['passed'], recoveryTitle)
const registry = JSON.parse(readFileSync('scripts/acceptance/stage-6.json', 'utf8'))
const stage = registry.stagePlan.stages['S6-2']
const required = stage.nativeObservations.filter(row => row.platforms.includes(process.platform))
assert.ok(required.length >= ({ win32: 10, linux: 17, darwin: 16 })[process.platform])
for (const { obligation, testFile, title } of required) {
  assert.ok(stage.runtimeObligations.some(row => row.id === obligation), obligation)
  const suffix = '/' + testFile
  const suites = report.testResults.filter(suite => suite.name.replaceAll('\\', '/').endsWith(suffix))
  assert.equal(suites.length, 1, testFile)
  const results = suites[0].assertionResults.filter(test => test.title === title)
  assert.deepEqual(results.map(test => test.status), ['passed'], title)
}

// These are supplemental regressions. Keep the frozen observations unchanged.
if (process.platform === 'darwin') {
  assert.equal(process.env.DSH_NATIVE_AUTHORITY, '1', 'Darwin recovery requires strict native IPC')
  const supplemental = JSON.parse(readFileSync('runtime-results/darwin-recovery.json', 'utf8'))
  assert.equal(supplemental.success, true)
  const expected = {
    reopen: ['stop', 'kill'].map(end => `recovers a Follower after Owner ${end} without replaying the pending operation`),
    wal: ['store', 'identity'].map(phase =>
      `recovers the original request after ${phase} COMMIT before delivery, with unbackfilled WAL frames and no retry`),
  }
  for (const [name, titles] of Object.entries(expected)) {
    const file = resolve('tests/engineering/authority-recovery', name + '.e2e.ts')
    const suites = supplemental.testResults.filter(suite => resolve(suite.name) === file)
    assert.equal(suites.length, 1, name)
    assert.equal(suites[0].status, 'passed', name)
    for (const title of titles) {
      const results = supplemental.testResults.flatMap(suite => suite.assertionResults
        .filter(test => test.title === title)
        .map(test => [resolve(suite.name), test.status]))
      assert.deepEqual(results, [[file, 'passed']], title)
    }
  }
}

// An observation can support one clause without satisfying the full case.
writeFileSync('runtime-results/native-observations.json', JSON.stringify({
  commit, tree, runtime: JSON.parse(runtime), run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT,
  observedAt: new Date().toISOString(), certification: false, observations: required, lifecycleTitles, recoveryTitle,
}, null, 2))
