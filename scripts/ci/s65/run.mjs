// Only static case names, counters and machine facts cross the artifact boundary.
// Live subprocesses may print secrets on failure. Never forward their transcripts.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { live } from './live.mjs'

const lane = process.argv[2]
const dir = mkdtempSync(join(tmpdir(), 's65-'))
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const out = join(process.env.RUNNER_TEMP, 'evidence')
function record(name, data) {
  writeFileSync(join(out, name + '.json'), JSON.stringify(data, null, 2))
  console.log(name, JSON.stringify({ ...data, cases: undefined }))
}
function fail(code) { process.exitCode ||= code || 1 }
function counts(cases) {
  return {
    passed: cases.filter(c => c.state === 'passed').length,
    failed: cases.filter(c => c.state === 'failed').length,
    skipped: cases.filter(c => !['passed', 'failed'].includes(c.state)).length,
  }
}
function suite(name, files, env = {}, minimum = 1, pattern) {
  const raw = join(dir, name + '.json')
  const run = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...files,
    '--reporter=json', '--outputFile=' + raw, ...(pattern ? ['-t', pattern] : [])],
  { encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 })
  const results = existsSync(raw) ? json(raw).testResults : []
  const cases = results.flatMap(r => r.assertionResults.map(a => ({
    file: r.name.split(/[\\/]/).pop(), name: a.fullName, state: a.status,
    ...(a.status === 'failed' ? { diagnostic: a.failureMessages.map(m =>
      ({
        reason: m.match(/AssertionError|TimeoutError|Error: (?:prepare |confirm )?(?:wsl-bridge |windows-openssh )?[a-z-]{3,55}\b|timed out|ECONNREFUSED|ETIMEDOUT/)?.[0] ?? 'test failure',
        ...(name === 'openssh-live' && a.title.includes('binary stdin') ? {
          relayLength: m.match(/expected (\d{1,8}) to be 65537/)?.[1],
        } : {}),
        frames: m.match(/[a-z0-9-]+(?:\.integration|\.live)?\.(?:e2e|spec)\.ts:\d+:\d+/gi)?.slice(0, 3),
      })) } : {}),
  })))
  const summary = counts(cases)
  const missing = files.filter(f => !cases.some(c => f.endsWith('/' + c.file) && c.state === 'passed'))
  const status = summary.failed ? 'FAIL' : summary.passed < minimum || missing.length ? 'NOT_RUN' : run.status === 0 ? 'PASS' : 'FAIL'
  record(name, { status, exit: run.status, missing, ...summary, cases })
  if (status !== 'PASS' || run.status !== 0) fail(run.status)
  return status === 'PASS'
}
function gate() {
  const raw = join(dir, 'report.json')
  const args = { test: ['test'], coverage: ['test:coverage'], exit: ['acceptance:stage-exit', '--stage', 'S6-5', '--json'] }[lane]
  console.log('pnpm', ...args)
  const run = spawnSync('cmd.exe', ['/d', '/c', 'pnpm', ...args], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: lane === 'exit' ? process.env : { ...process.env, DSH_CI_VITEST_REPORT: raw },
  })
  const result = { exit: run.status, status: 'NOT_RUN' }
  if (lane === 'exit' && run.stdout?.includes('{')) {
    const report = JSON.parse(run.stdout.slice(run.stdout.indexOf('{')))
    const { sharedLogic, runtimeObligations: { entries: _entries, ...runtime }, due, downstreamPending, certification } = report
    Object.assign(result, { sharedLogic, runtime, due, downstreamPending, certification })
    if (sharedLogic.assertions && runtime.tests) result.status = report.status
  } else if (existsSync(raw)) {
    const report = json(raw)
    Object.assign(result, counts(report.cases), { complete: report.complete, groups: report.identities,
      failures: report.cases.filter(c => c.state === 'failed').map(c => ({ file: c.file, name: c.name })) })
    if (result.passed && result.complete) result.status = run.status === 0 ? 'PASS' : 'FAIL'
    if (lane === 'coverage' && existsSync('coverage/coverage-summary.json')) {
      const { total, ...files } = json('coverage/coverage-summary.json')
      result.coverage = total
      const rows = Object.entries(files).map(([file, metrics]) => [relative('.', file).replaceAll('\\', '/'), metrics])
        .filter(([file]) => /^(?:src|packages)\/[a-z0-9_./-]+\.tsx?$/i.test(file) && !file.includes('..'))
      writeFileSync(join(out, 'coverage-files.json'), JSON.stringify(Object.fromEntries(rows)))
      const allowed = new Set(rows.map(([file]) => file))
      const gaps = {}
      for (const [path, record] of Object.entries(json('coverage/coverage-final.json'))) {
        const file = relative('.', path).replaceAll('\\', '/')
        if (!allowed.has(file)) continue
        gaps[file] = Object.entries(record.s).filter(([, hits]) => hits === 0)
          .map(([id]) => record.statementMap[id].start.line).filter(Number.isSafeInteger)
      }
      writeFileSync(join(out, 'uncovered-lines.json'), JSON.stringify(gaps))
    }
  }
  if (run.status !== 0) result.status = 'FAIL'
  result.summary = (run.stdout + '\n' + run.stderr).split(/\r?\n/).filter(line =>
    /^\[test\] (group \w+ failed|\d+ group)|^\[coverage\] FAIL|^\[acceptance:stage-exit\]|^\s*(Statements|Branches|Functions|Lines)\s*:/u.test(line))
  record(lane, result)
  if (result.status !== 'PASS') fail(run.status)
}
try {
  if (lane === 'portable') {
    suite('storage', ['authority-owner', 'authority-facade', 'sqlite-storage', 'sqlite-boundaries', 'sqlite-recovery', 'migration', 'profile-identity', 'ipc-protocol', 'ipc-peer-auth']
      .map(file => 'tests/integration/' + file + '.spec.ts'))
    suite('remote', ['remote-files-service', 'remote-exec', 'remote-tools', 'remote-copy'].map(file => 'tests/' + file + '.spec.ts').concat('tests/remote-journey.e2e.ts'))
  } else if (lane === 'native') {
    suite('reconstructed', [
      'tests/integration/adapters-windows-initiator.integration.spec.ts',
      'tests/integration/features-composition.integration.spec.ts',
      'tests/integration/lifecycle-hosts.integration.spec.ts',
      'tests/integration/windows-authority.spec.ts', 'tests/registry-multiprocess.e2e.ts',
      'tests/shared-registry-multiprocess.e2e.ts', 'tests/contracts/features-remote.spec.ts',
      'tests/contracts/features-remote-bridge.spec.ts', 'tests/windows-ssh-initiator.spec.ts',
      'tests/windows-ssh-initiator-host.spec.ts', 'tests/windows-ssh-initiator-selection.spec.ts',
      'tests/windows-wsl-init.spec.ts', 'tests/wsl-bridge-runtime.spec.ts',
    ])
    for (let i = 1; i <= 3; i++) suite('lease-' + i, ['tests/registry-lease.spec.ts'], {}, 11)
    suite('acl', ['tests/windows-native.e2e.ts'])
  } else if (lane === 'limited') {
    suite('limited', ['tests/windows-native.e2e.ts'], {}, 1, 'refuses an uninspectable tree')
  } else if (['openssh', 'bridge'].includes(lane)) {
    await live(lane, dir, suite, record)
  } else gate()
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
