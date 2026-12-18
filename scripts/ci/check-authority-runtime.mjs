/** Positive native observations, independent of the aggregate Vitest exit code. */
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

const git = rev => execFileSync('git', ['rev-parse', rev], { encoding: 'utf8' }).trim()
const [commit, tree, runtime] = readFileSync('runtime-results/identity.txt', 'utf8').trim().split(/\r?\n/u)
assert.equal(commit, process.env.GITHUB_SHA)
assert.equal(commit, git('HEAD'))
assert.equal(tree, git('HEAD^{tree}'))
assert.deepEqual(JSON.parse(runtime), [process.platform, process.arch, process.version])
assert.ok(['linux', 'darwin', 'win32'].includes(process.platform))
const report = JSON.parse(readFileSync(process.platform === 'win32' ? 'runtime-results/windows.json' : 'runtime-results/posix.json', 'utf8'))
assert.equal(report.success, true)
const registry = JSON.parse(readFileSync('scripts/acceptance/stage-6.json', 'utf8'))
const stage = registry.stagePlan.stages['S6-2']
const required = stage.nativeObservations.filter(row => row.platforms.includes(process.platform))
assert.ok(required.length >= ({ win32: 10, linux: 11, darwin: 10 })[process.platform])
for (const { obligation, testFile, title } of required) {
  assert.ok(stage.runtimeObligations.some(row => row.id === obligation), obligation)
  const suffix = '/' + testFile
  const suites = report.testResults.filter(suite => suite.name.replaceAll('\\', '/').endsWith(suffix))
  assert.equal(suites.length, 1, testFile)
  const results = suites[0].assertionResults.filter(test => test.title === title)
  assert.deepEqual(results.map(test => test.status), ['passed'], title)
}
