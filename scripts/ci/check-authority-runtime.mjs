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
const required = process.platform === 'win32' ? [
  ['windows-authority', 'attests both Windows pipe peers before an authenticated exchange'],
  ['windows-authority', 'binds NTFS volume, full FileIdInfo and USN evidence and detects replacement'],
  ['windows-authority', 'creates private media and detects an added hard link'],
  ['windows-authority', 'keeps an exclusive lease until the holding process exits'],
  ['windows-authority', 'excludes concurrent holders and verifies SQLite sidecars through recovery and reopen'],
] : [
  ['platform-lease', 'elects one holder across real OS processes and refuses a child blocker'],
  ['platform-creation', 'creates 0700 directories and 0600 files under parent umasks 000, 022 and 077 without changing the parent umask'],
  ['physical-identity', process.platform === 'linux'
    ? 'pins ext4 export handles and detects directory replacement'
    : 'pins a real APFS directory with canonical path, volume UUID, FileID and capability evidence'],
  ['ipc-peer-auth', 'accepts a same-uid unrestricted child under the strict default peer policy'],
  ['ipc-protocol', 'completes the mrw-authority/2 handshake, correlates request and reply, and cleans the endpoint'],
  ['migration', 'seals an imported Store through Owner confirmation, consumption and receipt lookup'],
  ['profile-identity', 'consumes confirmed fork and rebind plans in the receiving Store transaction'],
]
for (const title of [
  'serves a follower process through the authenticated transport with one Authority',
  'takes over after the owner dies and fences the stale follower connection',
  'refuses a process whose Profile is not bound to the Store',
]) required.push(['authority-process', title])
for (const [file, title] of required) {
  const suffix = file === 'authority-process' ? '/tests/e2e/authority-process.e2e.ts' : '/tests/integration/' + file + '.spec.ts'
  const suites = report.testResults.filter(suite => suite.name.replaceAll('\\', '/').endsWith(suffix))
  assert.equal(suites.length, 1, file)
  const results = suites[0].assertionResults.filter(test => test.title === title)
  assert.deepEqual(results.map(test => test.status), ['passed'], title)
}
