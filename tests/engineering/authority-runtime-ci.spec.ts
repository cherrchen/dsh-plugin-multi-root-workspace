import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { parse } from 'yaml'

const registry = JSON.parse(readFileSync('scripts/acceptance/stage-6.json', 'utf8'))
const reportPath = 'runtime-results/darwin-recovery.json'
const files = ['reopen', 'wal'].map(name => 'tests/engineering/authority-recovery/' + name + '.e2e.ts')
const titles = [
  'recovers a Follower after Owner stop without replaying the pending operation',
  'recovers a Follower after Owner kill without replaying the pending operation',
  'recovers the original request after store COMMIT before delivery, with unbackfilled WAL frames and no retry',
  'recovers the original request after identity COMMIT before delivery, with unbackfilled WAL frames and no retry',
]

function suite(file: string, names: string[]) {
  return { name: resolve(file), status: 'passed', assertionResults: names.map(title => ({ title, status: 'passed' })) }
}

function supplemental() {
  return { success: true, testResults: files.map((file, i) => suite(file, titles.slice(i * 2, i * 2 + 2))) }
}

function baseline(platform: string) {
  const tests = new Map<string, string[]>([
    ['tests/engineering/process-lifecycle.spec.ts', [
      ...[0, 7, 124, 'timeout'].map(code => 'independently observes descendant cleanup after ' + code),
      'acknowledges cancellation during startup without leaving an owned process',
      'reaps nested descendants after cancellation',
    ]],
    ['tests/e2e/authority-process.e2e.ts', [
      'orders a three-process revoke before fresh admission and recovers its receipt without replay',
    ]],
  ])
  const rows = registry.stagePlan.stages['S6-2'].nativeObservations
  for (const { platforms, testFile, title } of rows) {
    if (platforms.includes(platform)) tests.set(testFile, [...new Set([...(tests.get(testFile) ?? []), title])])
  }
  return { success: true, testResults: Array.from(tests, ([file, names]) => suite(file, names)) }
}

// Exercise the actual checker, with no Git checkout or evidence writes.
async function check(platform: string, extra?: ReturnType<typeof supplemental>, original = baseline(platform), strict = '1') {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }))
  vi.stubEnv('DSH_NATIVE_AUTHORITY', strict)
  vi.stubEnv('GITHUB_SHA', 'commit')
  const input = new Map([
    ['runtime-results/identity.txt', 'commit\ntree\n' + JSON.stringify([platform, process.arch, process.version])],
    ['runtime-results/' + (platform === 'win32' ? 'windows' : 'posix') + '.json', JSON.stringify(original)],
    ['scripts/acceptance/stage-6.json', JSON.stringify(registry)],
  ])
  if (extra) input.set(reportPath, JSON.stringify(extra))
  const writeFileSync = vi.fn()
  vi.doMock('node:child_process', () => ({ execFileSync: (_git: string, args: string[]) => args[1] === 'HEAD' ? 'commit' : 'tree' }))
  vi.doMock('node:fs', () => ({
    readFileSync(path: string) {
      if (!input.has(path)) throw new Error('Missing ' + path)
      return input.get(path)
    },
    writeFileSync,
  }))
  await import('../../scripts/ci/check-authority-runtime.mjs')
  expect(writeFileSync).toHaveBeenCalledOnce()
  return JSON.parse(writeFileSync.mock.calls[0]![1])
}

afterEach(() => {
  vi.doUnmock('node:fs')
  vi.doUnmock('node:child_process')
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetModules()
})

it('collects both files only on macOS with a short private fixture root', () => {
  const workflow = parse(readFileSync('.github/workflows/authority-runtime.yml', 'utf8'))
  expect(workflow.env.DSH_NATIVE_AUTHORITY).toBe('1')
  const steps = workflow.jobs.posix.steps as { run?: string }[]
  const run = steps.find(step => step.run?.includes(reportPath))!.run!
  const block = run.split('if [[ "$RUNNER_OS" == macOS ]]; then')[1]!.split('\nfi')[0]!
  expect(block).toContain('mktemp -d /tmp/mrw.XXXXXX')
  expect(block).toContain('DSH_AUTHORITY_FIXTURE_ROOT="$recovery_root" pnpm exec vitest run')
  expect(block).toContain('rmdir "$recovery_root"')
  for (const file of files) expect(block).toContain(file)
  expect(block).toContain('--outputFile.json=' + reportPath)
  expect(run.indexOf('node scripts/ci/check-authority-runtime.mjs')).toBeGreaterThan(run.indexOf(reportPath))
  expect(JSON.stringify(workflow.jobs.windows)).not.toContain('authority-recovery/')
})

it.each(['darwin', 'linux', 'win32'])('preserves the frozen %s observations and the previous gate', async platform => {
  const report = await check(platform, platform === 'darwin' ? supplemental() : undefined)
  expect(report.certification).toBe(false)
  expect(report.observations).toEqual(registry.stagePlan.stages['S6-2'].nativeObservations
    .filter((row: { platforms: string[] }) => row.platforms.includes(platform)))
})

it.each(['darwin', 'linux', 'win32'])('still rejects a missing %s native observation', async platform => {
  const report = baseline(platform)
  report.testResults.pop()
  await expect(check(platform, supplemental(), report)).rejects.toThrow()
})

it('requires the Darwin report', async () => {
  await expect(check('darwin')).rejects.toThrow(reportPath)
})

it('requires strict IPC on Darwin', async () => {
  await expect(check('darwin', supplemental(), baseline('darwin'), '0')).rejects.toThrow(/strict native IPC/)
})

it.each(['missing', 'duplicate', 'failed', 'wrong path', 'aggregate failure'])('rejects a %s recovery suite', async fault => {
  const report = supplemental()
  const first = report.testResults[0]!
  if (fault === 'missing') report.testResults.shift()
  if (fault === 'duplicate') report.testResults.push(first)
  if (fault === 'failed') first.status = 'failed'
  if (fault === 'wrong path') first.name = resolve('other', files[0]!)
  if (fault === 'aggregate failure') report.success = false
  await expect(check('darwin', report)).rejects.toThrow()
})

for (const [index, title] of titles.entries()) {
  it.each(['missing', 'duplicate', 'cross-file duplicate', 'pending', 'skipped', 'failed', 'renamed'])('rejects %s for ' + title, async fault => {
    const report = supplemental()
    const rows = report.testResults[Math.floor(index / 2)]!.assertionResults
    const row = rows[index % 2]!
    if (fault === 'missing') rows.splice(index % 2, 1)
    else if (fault === 'duplicate') rows.push(row)
    else if (fault === 'cross-file duplicate') report.testResults[1 - Math.floor(index / 2)]!.assertionResults.push(row)
    else if (fault === 'renamed') row.title += ' (old)'
    else row.status = fault
    await expect(check('darwin', report)).rejects.toThrow(title)
  })
}

it.each(['darwin', 'linux', 'win32'])('rejects skipped lifecycle evidence on %s', async platform => {
  const input = baseline(platform)
  const lifecycle = input.testResults.find(row => row.name === resolve('tests/engineering/process-lifecycle.spec.ts'))!
  const original = lifecycle.assertionResults[0]!
  original.status = 'skipped'
  await expect(check(platform, supplemental(), input)).rejects.toThrow(original.title)
})

it.each(['darwin', 'linux', 'win32'])('rejects a repeated three-process result on %s', async platform => {
  const input = baseline(platform)
  const results = input.testResults.find(row => row.name === resolve('tests/e2e/authority-process.e2e.ts'))!.assertionResults
  results.push(results[0]!)
  await expect(check(platform, supplemental(), input)).rejects.toThrow(results[0]!.title)
})

it('does not equate an empty strict flag with native IPC', async () => {
  await expect(check('darwin', supplemental(), baseline('darwin'), '')).rejects.toThrow(/strict native IPC/)
})

it('requires the second suite itself to have passed', async () => {
  const input = supplemental()
  input.testResults[1]!.status = 'skipped'
  await expect(check('darwin', input)).rejects.toThrow('wal')
})

for (const [index, title] of titles.entries()) {
  it.each(['moved', 'conflicting status', 'unrelated suite'])('rejects %s for unique title ' + title, async fault => {
    const input = supplemental()
    const owner = Math.floor(index / 2)
    const rows = input.testResults[owner]!.assertionResults
    if (fault === 'moved') {
      input.testResults[1 - owner]!.assertionResults.push(...rows.splice(index % 2, 1))
    } else if (fault === 'conflicting status') {
      rows.push({ title, status: 'pending' })
    } else {
      input.testResults.push(suite('tests/other.e2e.ts', [title]))
    }
    await expect(check('darwin', input)).rejects.toThrow(title)
  })
}
