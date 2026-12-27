import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectWslPrerequisites, runWslStep } from '../scripts/ci/s6r/wsl-preflight.mjs'

const sha = 'a'.repeat(40)
const tree = 'b'.repeat(40)
const env = {
  GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/develop',
  GITHUB_REPOSITORY: 'cherrchen/dsh-plugin-multi-root-workspace', GITHUB_SHA: sha, GITHUB_JOB: 'wsl',
  GITHUB_RUN_ID: '107', GITHUB_RUN_ATTEMPT: '2', GITHUB_WORKSPACE: 'D:\\marker\\checkout',
  S2_ENVIRONMENT: 'github-hosted', S2_LABEL: 'windows-2025', RUNNER_OS: 'Windows', RUNNER_ARCH: 'X64',
  ImageOS: 'win25-vs2026', ImageVersion: '20261213.340.1', SystemRoot: 'C:\\Windows',
  RUNNER_TEMP: 'D:\\marker\\tmp', GITHUB_OUTPUT: 'D:\\marker\\tmp\\command', PATH: 'marker',
  USERNAME: 'excluded', USERPROFILE: 'excluded', GITHUB_TOKEN: 'excluded',
}
const host = { platform: 'win32', arch: 'x64', node: '24.22.3', osBuild: '10.0.26100', cwd: env.GITHUB_WORKSPACE }
const system = 'v1|enabled|enabled|yes|no|unknown|yes|0|absent|ok'
const empty = 'Windows Subsystem for Linux has no installed distributions.'
const result = (text, status = 0, error = '', encoding = 'utf8') => ({
  status, signal: null, stdout: Buffer.from(text, encoding), stderr: Buffer.from(error, encoding),
})
const samples = [
  result('D:/marker/checkout\r\n' + sha + '\r\n' + tree + '\r\n'), result(system),
  result('Default Version: 2\r\n', 0, '', 'utf16le'), result(empty + '\n', 4294967295),
]

function fixture(responses = {}, overrides = {}) {
  const calls = []
  const execute = (command, args, options) => {
    const index = calls.push({ command, args, options }) - 1
    return responses[index] ?? samples[index]
  }
  const get = () => inspectWslPrerequisites({ ...env, ...overrides }, host, execute)
  return { get, execute, calls }
}

test('binds fixed local reads to a single hosted Windows checkout and attempt', () => {
  const { get, calls } = fixture()
  const report = get()
  assert.deepEqual([report.sha, report.tree, report.job, report.runId, report.attempt], [sha, tree, 'wsl', '107', 2])
  assert.equal(report.certification, false)
  assert.deepEqual(report.execution, { installation: 'NOT_RUN', boot: 'NOT_RUN', cleanup: 'NOT_RUN' })
  assert.equal(calls.length, 4)
  assert.equal(calls[0].command, 'git')
  assert.deepEqual(calls[0].args, ['rev-parse', '--show-toplevel', 'HEAD', 'HEAD^{tree}'])
  assert.equal(calls[1].command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.deepEqual(calls[1].args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'])
  assert.equal(calls[1].args.length, 5)
  const script = calls[1].args[4]
  assert.match(script, /OpenSubKey\('[^']+Lxss', \$false\)/u)
  assert.match(script, /VirtualizationFirmwareEnabled,VMMonitorModeExtensions,SecondLevelAddressTranslationExtensions/u)
  assert.doesNotMatch(script, /marker|excluded|Start-Process|Set-Item|Get-Credential|RunAs|--exec|--install|Invoke-|https?:|ssh/iu)
  for (const entry of calls.slice(2)) assert.equal(entry.command, 'C:\\Windows\\System32\\wsl.exe')
  assert.deepEqual(calls.slice(2).map(c => c.args), [['--status'], ['--list', '--all', '--verbose']])
  for (const { options } of calls) {
    assert.equal(options.shell, false)
    assert.equal(options.cwd, host.cwd)
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe'])
    assert.ok(options.timeout > 0 && options.timeout <= 20_000)
    assert.ok(options.maxBuffer > 0 && options.maxBuffer <= 65536)
    assert.ok(!Object.values(options.env).includes('excluded'))
  }
  assert.doesNotMatch(JSON.stringify(report), /marker|excluded|System32|Lxss|Windows Subsystem/u)
})

test('rejects self-hosting and incorrect platform, branch, job, workspace or attempt before probing', () => {
  for (const entry of Object.entries({
    GITHUB_REF: 'refs/heads/other', GITHUB_WORKSPACE: 'D:\\other', GITHUB_RUN_ATTEMPT: '0', GITHUB_RUN_ID: '',
    S2_ENVIRONMENT: 'self-hosted', S2_LABEL: 'windows-latest', GITHUB_JOB: 'remote', GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REPOSITORY: 'other/repository', RUNNER_OS: 'Linux', RUNNER_ARCH: 'ARM64', SystemRoot: '\\\\server\\path',
    ImageOS: 'win22', ImageVersion: 'marker', DSH_PROCESS_CLEANUP: '0',
  })) {
    const { get, calls } = fixture({}, Object.fromEntries([entry]))
    assert.throws(get, /identity/u)
    assert.equal(calls.length, 0)
  }
})

test('checks the actual checkout root, commit and tree before any OS query', () => {
  for (const first of [result('D:/other\n' + sha + '\n' + tree), result('D:/marker/checkout\n' + tree + '\n' + sha),
    result('D:/marker/checkout\n' + sha), result('marker', 128)]) {
    const { get, calls } = fixture({ 0: first })
    assert.throws(get, /git/u)
    assert.equal(calls.length, 1)
  }
})

test('requires separate registry and status observations for an empty registration conclusion', () => {
  const report = fixture().get()
  assert.equal(report.registration, 'empty')
  assert.equal(report.complete, true)
  assert.deepEqual(report.probes.list, { state: 'FAILED', reason: 'no-registrations-message', exit: 4294967295 })
  assert.deepEqual(report.probes.status, { state: 'OBSERVED', defaultReported: false, defaultVersion: 2, exit: 0 })
  for (const overrides of [
    { 1: result(system.replace('|0|absent|', '|unknown|unknown|')) }, { 2: result('marker', 1) },
    { 3: result('', 4294967295) }, { 3: result(empty, 4294967295, 'marker') },
    { 3: result('marker\n' + empty, 1) }, { 3: result('marker', 4294967295) }, { 3: { error: { code: 'ENOENT' } } },
  ]) assert.equal(fixture(overrides).get().registration, 'unknown')
})

test('counts WSL registrations without exposing their names and retains disagreement', () => {
  const status = result('Default Distribution: private-marker\nDefault Version: 1\n')
  const list = result('\uFEFF  NAME              STATE           VERSION\r\n* private-marker    Stopped         2\r\n', 0, '', 'utf16le')
  const observed = fixture({ 1: result(system.replace('|0|absent|', '|1|present|')), 2: status, 3: list }).get()
  assert.equal(observed.registration, 'nonempty')
  assert.equal(observed.probes.status.defaultVersion, 1)
  assert.equal(observed.probes.list.count, 1)
  assert.doesNotMatch(JSON.stringify(observed), /marker|Stopped/u)
  for (const inconsistency of [{ 2: status }, { 3: list }, { 1: result(system.replace('|0|', '|2|')) }]) {
    const report = fixture(inconsistency).get()
    assert.equal(report.registration, 'conflict')
    assert.equal(report.complete, false)
  }
})

test('keeps feature states independent of each CPU flag and hypervisor presence', () => {
  for (const hypervisor of ['yes', 'no', 'unknown']) {
    const facts = result('v1|disabled|absent|' + hypervisor + '|unknown|no|yes|0|absent|ok')
    const report = fixture({ 1: facts }).get()
    assert.deepEqual(report.probes.system, {
      state: 'OBSERVED', exit: 0, virtualMachinePlatform: 'disabled', subsystem: 'absent',
      hypervisorPresent: hypervisor, firmware: 'unknown', vmMonitor: 'no', slat: 'yes',
      registryCount: 0, defaultEntry: 'absent',
    })
    assert.equal(report.execution.boot, 'NOT_RUN')
    assert.doesNotMatch(JSON.stringify(report), /ready|supported|available|bootable/iu)
  }
})

test('preserves partial read failures and distinguishes unavailable, failed and malformed queries', () => {
  const partial = fixture({ 1: result(system.replace('|ok', '|read-error')) }).get()
  assert.equal(partial.probes.system.state, 'ERROR')
  assert.equal(partial.probes.system.reason, 'read-failed')
  assert.equal(partial.probes.system.firmware, 'no')
  assert.equal(partial.registration, 'unknown')
  assert.equal(partial.complete, false)
  for (const [response, state, reason] of [
    [result('marker', 5), 'FAILED', 'tool-exit'], [{ error: { code: 'ENOENT' } }, 'NOT_RUN', 'absent'],
    [result(system + '|marker'), 'ERROR', 'unknown-output'], [result(system, 0, 'marker'), 'ERROR', 'diagnostic-output'],
    [{ error: { code: 'ETIMEDOUT' } }, 'ERROR', 'timeout'], [{ error: { code: 'ENOBUFS' } }, 'ERROR', 'oversize'],
  ]) {
    const report = fixture({ 1: response }).get()
    assert.equal(report.probes.system.state, state)
    assert.equal(report.probes.system.reason, reason)
    assert.equal(report.registration, 'unknown')
    assert.equal(report.complete, state !== 'ERROR')
    assert.doesNotMatch(JSON.stringify(report), /marker/u)
  }
})

test('rejects malformed inventories and never returns private names or diagnostic fragments', () => {
  const heading = '  NAME          STATE           VERSION'
  const row = '  marker        Stopped         2'
  for (const response of [
    result(empty + '\nmarker'), result(heading + '\n' + row + '\n' + row),
    result(heading + '\n' + row + '\nmarker'), result(heading + '\n  marker    Stopped    5'),
    result('marker\n' + heading + '\n' + row), result(''), result(empty, 0, 'marker'),
  ]) {
    const report = fixture({ 3: response }).get()
    assert.equal(report.registration, 'unknown')
    assert.equal(report.probes.list.state, 'ERROR')
    assert.equal(report.complete, false)
    assert.doesNotMatch(JSON.stringify(report), /marker/u)
  }
  for (const text of ['Default Version: 3', 'marker\nDefault Version: 2', 'Default Version: 2\nmarker']) {
    const report = fixture({ 2: result(text) }).get()
    assert.equal(report.probes.status.state, 'ERROR')
    assert.equal(report.registration, 'unknown')
    assert.doesNotMatch(JSON.stringify(report), /marker/u)
  }
})

test('rejects report aliases, invalid paths and output targets outside the runner temporary directory', () => {
  for (const out of [undefined, env.RUNNER_TEMP, env.RUNNER_TEMP + '\\S2-WINDOWS.json',
    env.RUNNER_TEMP + '\\..\\outside', 'C:\\other', '\\\\server\\share']) {
    const failure = runWslStep({ ...env, GITHUB_OUTPUT: out }, host, {
      execute: fixture().execute, write: assert.fail, append: assert.fail,
    })
    assert.equal(failure, 'output')
  }
})

test('records incomplete observations and never marks stale or unwritable files for upload', () => {
  for (const phase of [null, 'write', 'probe', 'output', 'git', 'identity']) {
    const input = phase === 'identity' ? { ...env, GITHUB_JOB: 'other' } : env
    const invalid = phase === 'probe' ? { 1: result('marker') } : phase === 'git' ? { 0: result('', 1) } : {}
    const events = []
    const resultCode = runWslStep(input, host, {
      execute: fixture(invalid).execute,
      write(path, contents, options) {
        if (phase === 'write') throw new Error('already exists')
        events.push([path, options.flag, JSON.parse(contents).complete])
      },
      append(path, value) {
        if (phase === 'output') throw new Error('marker')
        events.push([path, value])
      },
    })
    assert.equal(resultCode, phase)
    const expected = []
    if ([null, 'probe', 'output'].includes(phase)) expected.push(['D:\\marker\\tmp\\s2-windows.json', 'wx', phase !== 'probe'])
    if ([null, 'probe'].includes(phase)) expected.push([env.GITHUB_OUTPUT, 'collected=true\n'])
    assert.deepEqual(events, expected)
  }
})

const registry = (count, entry, read = 'ok') => result(system.replace('|0|absent|ok', '|' + [count, entry, read].join('|')))
const missing = { error: { code: 'ENOENT' } }
const failed = result('marker', 5)
const hasDefault = result('Default Distribution: marker\nDefault Version: 2')
const one = result('  NAME          STATE           VERSION\n  marker        Stopped         2')
const unknownRegistry = registry('unknown', 'unknown')
const noDefault = samples[2]
const emptyFailure = samples[3]

// Compare independent facts even if a third query is absent, failed or incomplete.
for (const [label, facts, status, list] of [
  ['two registrations and an empty diagnostic despite status failure', registry(2, 'absent'), failed, emptyFailure],
  ['default reported with empty list and registry unavailable', unknownRegistry, hasDefault, result(empty)],
  ['zero registrations and one listed despite status failure', registry(0, 'absent'), failed, one],
  ['default reported against absent entry despite list failure', registry(0, 'absent'), hasDefault, failed],
  ['default entry against absent status default despite list failure', registry(1, 'present'), noDefault, failed],
  ['known count mismatch despite unknown default entry', registry(2, 'unknown'), noDefault, one],
  ['known default mismatch despite unknown count and absent list', registry('unknown', 'absent'), hasDefault, missing],
  ['reported default and known zero despite unknown entry and absent list', registry(0, 'unknown'), hasDefault, missing],
  ['recorded default and empty list despite absent status', registry('unknown', 'present'), missing, result(empty)],
  ['reported default and empty diagnostic despite missing system query', missing, hasDefault, emptyFailure],
  ['two registrations and one listed despite malformed status', registry(2, 'absent'), result('marker'), one],
  ['partial count and empty list', registry(1, 'unknown', 'read-error'), missing, emptyFailure],
  ['partial default and absent status default', registry('unknown', 'present', 'read-error'), noDefault, failed],
]) {
  test('detects registration conflict for ' + label, () => {
    const report = fixture({ 1: facts, 2: status, 3: list }).get()
    assert.deepEqual([report.registration, report.complete], ['conflict', false])
    for (const [input, row] of [[facts, report.probes.system], [status, report.probes.status], [list, report.probes.list]]) {
      if (input === missing) assert.deepEqual(row, { state: 'NOT_RUN', exit: null, reason: 'absent' })
      if (input === failed) assert.deepEqual(row, { state: 'FAILED', exit: 5, reason: 'tool-exit' })
      if (input === emptyFailure) assert.deepEqual(row, { state: 'FAILED', exit: 4294967295, reason: 'no-registrations-message' })
    }
    assert.equal(report.execution.boot, 'NOT_RUN')
    assert.doesNotMatch(JSON.stringify(report), /marker/u)
  })
}

test('requires sufficient observations after ruling out conflicts and never infers zero from no default', () => {
  for (const [facts, status, list, expected, complete] of [
    [registry(0, 'absent'), noDefault, result(empty), 'empty', true],
    [registry(1, 'absent'), noDefault, one, 'nonempty', true],
    [unknownRegistry, noDefault, emptyFailure, 'unknown', true],
    [registry(1, 'unknown'), noDefault, one, 'unknown', true],
    [registry('unknown', 'absent'), noDefault, one, 'unknown', true],
    [registry(1, 'absent'), failed, one, 'unknown', true],
    [registry(1, 'absent'), noDefault, missing, 'unknown', true],
    [registry(1, 'absent', 'read-error'), noDefault, one, 'unknown', false],
  ]) {
    const report = fixture({ 1: facts, 2: status, 3: list }).get()
    assert.deepEqual([report.registration, report.complete], [expected, complete])
    if (!complete) assert.equal(report.probes.system.reason, 'read-failed')
  }
})
