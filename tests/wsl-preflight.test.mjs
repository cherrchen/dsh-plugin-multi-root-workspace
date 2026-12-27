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
const groupedRows = [
  's3|registry|0|absent|ok',
  's3|machine|yes|ok',
  's3|processor|no|unknown|yes|ok',
  's3|virtualMachinePlatform|enabled|ok',
  's3|subsystem|enabled|ok',
]
const stageStart = 's4|cim|import-start'
const stageReady = 's4|cim|import-ready'
const stageFailed = 's4|cim|import-failed'
const rawLines = rows => rows.join('\r\n') + (rows.length ? '\r\n' : '')
const cimPoints = ['manifest', 'import', 'command']
const loadMarkers = cimPoints.map(name => 's5|cim|' + name)
const queryPoints = ['machine', 'processor', 'virtualMachinePlatform', 'subsystem']
const queryMarkers = queryPoints.map(name => 's5|query|' + name)
const wire = rows => rows.length < 2 ? rows : [
  rows[0], stageStart, ...loadMarkers, stageReady,
  ...rows.slice(1).flatMap((row, index) => [queryMarkers[index], row]),
]
const readyMarkers = [stageStart, ...loadMarkers, stageReady]
const lines = rows => rawLines(wire(rows))
const system = lines(groupedRows)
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
  assert.equal(calls[1].command, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe')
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
    const facts = result(lines([
      groupedRows[0], 's3|machine|' + hypervisor + '|ok', 's3|processor|unknown|no|yes|ok',
      's3|virtualMachinePlatform|disabled|ok', 's3|subsystem|absent|ok',
    ]))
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
  const partial = fixture({ 1: result(system.replace('machine|yes|ok', 'machine|unknown|read-error')) }).get()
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

// For a partially failed system query, the registry can be intact while another source failed.
const registry = (count, entry, read = 'ok') => {
  const response = system.replace('|0|absent|', '|' + count + '|' + entry + '|')
  return result(read === 'ok' ? response : response.replace('machine|yes|ok', 'machine|unknown|read-error'))
}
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

const sourceKeys = ['registry', 'machine', 'processor', 'virtualMachinePlatform', 'subsystem']
const sourceFields = [
  ['registryCount', 'defaultEntry'], ['hypervisorPresent'], ['firmware', 'vmMonitor', 'slat'],
  ['virtualMachinePlatform'], ['subsystem'],
]
const timeout = (text, err = '') => ({ ...result(text, null, err), error: { code: 'ETIMEDOUT' } })
const timeFailure = { state: 'ERROR', reason: 'timeout', exit: null }
const failedRows = index => groupedRows.map((line, i) => i !== index ? line :
  ['s3', sourceKeys[i], ...sourceFields[i].map(() => 'unknown'), 'read-error'].join('|'))

test('uses local client-only Name keys for the two known features within the original budget', () => {
  const { get, calls } = fixture()
  get()
  assert.equal(calls.length, 4)
  const ps = calls[1]
  assert.equal(ps.options.timeout, 20_000)
  assert.equal(ps.options.maxBuffer, 64 * 1024)
  const code = ps.args[4]
  assert.match(code, /New-CimInstance -ClientOnly -ClassName Win32_OptionalFeature -Key Name -Property @\{ Name = \$name \}/u)
  assert.match(code, /Get-CimInstance -InputObject \$instance -OperationTimeoutSec 3/u)
  assert.doesNotMatch(code, /-ComputerName|-CimSession|Get-CimInstance -ClassName Win32_OptionalFeature|-Filter|-Query|Set-Cim|Remove-Cim/iu)
  const callsOnly = code.replace("$required = @('Get-CimInstance', 'New-CimInstance')", '')
  assert.equal(callsOnly.match(/New-CimInstance/gu)?.length, 1)
  assert.equal(callsOnly.match(/Get-CimInstance/gu)?.length, 3)
  assert.equal(code.match(/-OperationTimeoutSec 3/gu)?.length, 3)
  assert.match(code, /Write-S3Feature 'virtualMachinePlatform' 'VirtualMachinePlatform'/u)
  assert.match(code, /Write-S3Feature 'subsystem' 'Microsoft-Windows-Subsystem-Linux'/u)
  assert.match(code, /\[Console\]::Out\.Flush\(\)/u)
})

test('keeps every complete source on timeout without crediting even a fully flushed process', () => {
  for (let n = 0; n <= groupedRows.length; n++) {
    const response = timeout(lines(groupedRows.slice(0, n)))
    const report = fixture({ 1: response }).get()
    const { system: facts, list, status } = report.probes
    assert.equal(report.complete, false)
    assert.equal(report.registration, 'unknown')
    assert.equal(report.execution.boot, 'NOT_RUN')
    assert.deepEqual(list, { state: 'FAILED', reason: 'no-registrations-message', exit: 4294967295 })
    assert.equal(status.defaultVersion, 2)
    if (!n) assert.deepEqual(facts, timeFailure)
    else {
      assert.deepEqual([facts.state, facts.exit, facts.reason], ['ERROR', null, 'timeout'])
      assert.equal(facts.registryCount, 0)
      assert.equal(facts.defaultEntry, 'absent')
      for (const [index, key] of sourceKeys.entries()) {
        assert.equal(facts.sources[key], index < n ? 'OBSERVED' : 'UNRECORDED')
        for (const field of sourceFields[index]) assert.equal(Object.hasOwn(facts, field), index < n)
      }
    }
  }
})

test('keeps a failed source unknown and preserves later independent observations', () => {
  for (const [i, key] of sourceKeys.entries()) {
    const report = fixture({ 1: result(lines(failedRows(i))) }).get()
    const facts = report.probes.system
    assert.deepEqual([facts.state, facts.exit, facts.reason], ['ERROR', 0, 'read-failed'])
    assert.deepEqual([report.complete, report.registration], [false, 'unknown'])
    assert.equal(facts.sources[key], 'ERROR')
    for (const field of sourceFields[i]) assert.equal(facts[field], 'unknown')
    for (const other of sourceKeys) if (other !== key) assert.equal(facts.sources[other], 'OBSERVED')
    if (i !== 0) assert.equal(facts.registryCount, 0)
    if (i !== 4) assert.equal(facts.subsystem, 'enabled')
  }
  const partial = fixture({ 1: timeout(lines(failedRows(0).slice(0, 1))) }).get().probes.system
  assert.equal(partial.sources.registry, 'ERROR')
  assert.equal(partial.sources.machine, 'UNRECORDED')
  assert.equal(partial.registryCount, 'unknown')
  assert.equal(partial.reason, 'timeout')
})

test('never uses a partial, duplicated, reordered, mixed or invalid output line', () => {
  const prefix = rawLines([groupedRows[0], ...readyMarkers, queryMarkers[0]])
  for (const raw of [groupedRows[0], 'marker\n', prefix + 'marker\n', prefix + prefix,
    prefix + lines([groupedRows[2]]), prefix.replace('|ok', '|read-error'),
    lines(groupedRows) + 'marker\n', prefix.replace('|0|', '|marker|')]) {
    const report = fixture({ 1: timeout(raw) }).get()
    assert.deepEqual(report.probes.system, timeFailure)
    assert.equal(report.complete, false)
    assert.doesNotMatch(JSON.stringify(report), /marker/u)
  }
  assert.deepEqual(fixture({ 1: timeout(prefix, 'marker') }).get().probes.system, timeFailure)
  const cut = fixture({ 1: timeout(prefix + 's3|machine|ye') }).get().probes.system
  assert.equal(cut.registryCount, 0)
  assert.equal(cut.sources.machine, 'UNRECORDED')
  assert.equal(Object.hasOwn(cut, 'hypervisorPresent'), false)
  const malformed = fixture({ 1: result(prefix) }).get().probes.system
  assert.deepEqual(malformed, { state: 'ERROR', reason: 'unknown-output', exit: 0 })
})

test('keeps contradictions from a timed-out prefix and emits the upload receipt only for the failed report', () => {
  const data = timeout(lines(['s3|registry|1|absent|ok']))
  const events = []
  const failure = runWslStep(env, host, {
    execute: fixture({ 1: data }).execute,
    write(path, text, options) {
      const report = JSON.parse(text)
      assert.equal(options.flag, 'wx')
      events.push([report.registration, report.complete, report.probes.system.reason])
    },
    append(path, value) { events.push([path, value]) },
  })
  assert.equal(failure, 'probe')
  assert.deepEqual(events, [['conflict', false, 'timeout'], [env.GITHUB_OUTPUT, 'collected=true\n']])
})

test('retains complete records when timeout cuts CRLF or a UTF-16 code unit in half', () => {
  for (const encoding of ['utf8', 'utf16le']) {
    // Include every original source cut as well as every new marker cut.
    const bytes = Buffer.from(lines(groupedRows), encoding)
    const ends = groupedRows.map((_, i) => Buffer.byteLength(lines(groupedRows.slice(0, i + 1)), encoding))
    for (let cut = 0; cut <= bytes.length; cut++) {
      const complete = ends.filter(end => end <= cut).length
      const stdout = bytes.subarray(0, cut)
      const response = { ...timeout(''), stdout }
      const report = fixture({ 1: response }).get()
      const observed = Object.values(report.probes.system.sources ?? {}).filter(value => value === 'OBSERVED')
      assert.equal(observed.length, complete, encoding + ' offset ' + cut)
      assert.deepEqual([report.probes.system.reason, report.complete, report.registration], ['timeout', false, 'unknown'])
    }
  }
})

const conflictPrefix = rawLines(['s3|registry|1|absent|ok', ...readyMarkers, queryMarkers[0]])
for (const [label, suffix] of [
  ['an impossible read-error', 's3|machine|yes|read-error'],
  ['an impossible read-error prefix', 's3|machine|yes|read-e'],
  ['CR after an incomplete source', 's3|mach\r'],
  ['CR after a partial state', 's3|machine|unknown|read-e\r'],
  ['a repeated CR', 's3|machine|yes|ok\r\r\n'],
  ['one known field of a failed processor source', 's3|machine|yes|ok\r\ns5|query|processor\r\ns3|processor|unknown|yes|unknown|r'],
]) {
  test('discards all timeout fields for ' + label, () => {
    for (const encoding of ['utf8', 'utf16le']) {
      const response = { ...timeout(''), stdout: Buffer.from(conflictPrefix + suffix, encoding) }
      const report = fixture({ 1: response }).get()
      assert.deepEqual([report.registration, report.complete, report.probes.system], ['unknown', false, timeFailure])
    }
  })
}

test('validates the low byte of a split UTF-16 code unit before retaining a conflicting prefix', () => {
  for (const suffix of ['s3|mach!', 's3|mach\r', 's3|machine|yes|r', 's3|machine|yes|ok\r!']) {
    const stdout = Buffer.from(conflictPrefix + suffix, 'utf16le').subarray(0, -1)
    const report = fixture({ 1: { ...timeout(''), stdout } }).get()
    assert.deepEqual([report.registration, report.complete, report.probes.system], ['unknown', false, timeFailure])
  }
})

test('retains the earlier conflict across every valid cut of an all-unknown read error', () => {
  for (const encoding of ['utf8', 'utf16le']) {
    const bytes = Buffer.from(conflictPrefix + lines(['s3|machine|unknown|read-error']), encoding)
    for (let cut = Buffer.byteLength(conflictPrefix, encoding); cut <= bytes.length; cut++) {
      const report = fixture({ 1: { ...timeout(''), stdout: bytes.subarray(0, cut) } }).get()
      assert.deepEqual([report.registration, report.complete, report.probes.system.reason], ['conflict', false, 'timeout'])
      const facts = report.probes.system
      assert.equal(facts.sources.registry, 'OBSERVED')
      assert.equal(facts.sources.machine, cut === bytes.length ? 'ERROR' : 'UNRECORDED')
      assert.equal(facts.hypervisorPresent, cut === bytes.length ? 'unknown' : undefined)
    }
  }
})

test('limits explicit CIM loading to the fixed PowerShell 7 directory and process', () => {
  const { get, calls } = fixture({}, { PSModulePath: 'excluded', HOMEPATH: 'excluded', LOCALAPPDATA: 'excluded' })
  get()
  const original = { SystemRoot: env.SystemRoot, Path: env.PATH, TEMP: undefined, TMP: undefined, WSL_UTF8: '1' }
  for (const index of [0, 2, 3]) assert.deepEqual(calls[index].options.env, original)
  const bin = 'C:\\Windows\\System32'
  const ps = 'C:\\Program Files\\PowerShell\\7'
  assert.deepEqual(calls[1].options.env, {
    SystemRoot: env.SystemRoot, windir: env.SystemRoot, TEMP: undefined, TMP: undefined,
    SystemDrive: 'C:', ProgramFiles: 'C:\\Program Files', Path: [bin, bin + '\\wbem', ps].join(';'),
    PSModulePath: ps + '\\Modules', PSModuleAnalysisCachePath: 'NUL',
    POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off',
  })
  const code = calls[1].args[4]
  assert.equal(code.match(/Import-Module/gu)?.length, 1)
  assert.match(code, /\$PSModuleAutoLoadingPreference = 'None'/u)
  assert.match(code, /CimCmdlets\\CimCmdlets\.psd1/u)
  assert.match(code, /\[IO\.File\]::Exists\(\$manifest\)/u)
  assert.match(code, /Import-Module -Name \$manifest -Cmdlet \$required -Scope Local -ErrorAction Stop/u)
  assert.match(code, /Get-Command -ListImported -Name \$cmd -CommandType Cmdlet -Module CimCmdlets/u)
  assert.doesNotMatch(code, /-ListAvailable|-Force|-Global|-UseWindowsPowerShell|Get-ChildItem|Get-Module|Install-Module/iu)
  const positions = ["Write-S3Source 'registry'", stageStart, 'Import-Module', 'Get-Command', stageReady, 'Win32_ComputerSystem']
    .map(text => code.indexOf(text))
  assert.ok(positions.every((value, i) => value >= 0 && (!i || value > positions[i - 1])))
})

test('refuses a marker-free completion and requires all five sources with ordered load markers', () => {
  const ready = [groupedRows[0], ...readyMarkers]
  for (const input of [groupedRows, ready, ready.slice(0, 2), wire(groupedRows.slice(0, 4))]) {
    const report = fixture({ 1: result(rawLines(input)) }).get()
    assert.deepEqual(report.probes.system, { state: 'ERROR', reason: 'unknown-output', exit: 0 })
    assert.equal(report.complete, false)
  }
  const report = fixture({ 1: result(lines(groupedRows)) }).get()
  assert.equal(report.probes.system.state, 'OBSERVED')
  assert.equal(report.registration, 'empty')
  assert.equal(Object.hasOwn(report.probes.system, 'cimStage'), false)
})

test('distinguishes module failure from read failure without inventing any downstream query', () => {
  for (const [first, expected, state] of [
    [groupedRows[0], 'unknown', 'OBSERVED'], ['s3|registry|1|absent|ok', 'conflict', 'OBSERVED'],
    [failedRows(0)[0], 'unknown', 'ERROR'],
  ]) {
    const input = rawLines([first, stageStart, ...loadMarkers, stageFailed])
    const report = fixture({ 1: result(input) }).get()
    const facts = report.probes.system
    assert.deepEqual([report.registration, report.complete], [expected, false])
    assert.deepEqual([facts.state, facts.reason, facts.exit, facts.cimStage], ['ERROR', 'module-load', 0, 'import-failed'])
    assert.deepEqual(Object.values(facts.sources), [state, 'UNRECORDED', 'UNRECORDED', 'UNRECORDED', 'UNRECORDED'])
    for (const field of sourceFields.slice(1).flat()) assert.equal(Object.hasOwn(facts, field), false)
    const timed = fixture({ 1: timeout(input) }).get().probes.system
    assert.deepEqual(timed, { ...facts, reason: 'timeout', exit: null })
  }
})

test('tracks only newline-terminated import markers through every valid byte cut', () => {
  for (const encoding of ['utf8', 'utf16le']) for (const outcome of [stageReady, stageFailed]) {
    const start = [groupedRows[0], stageStart]
    const bytes = Buffer.from(rawLines([...start, ...loadMarkers, outcome]), encoding)
    const importAt = Buffer.byteLength(rawLines(start), encoding)
    const points = loadMarkers.map((_, i) =>
      Buffer.byteLength(rawLines([...start, ...loadMarkers.slice(0, i + 1)]), encoding))
    for (let cut = Buffer.byteLength(rawLines([groupedRows[0]]), encoding); cut <= bytes.length; cut++) {
      const report = fixture({ 1: { ...timeout(''), stdout: bytes.subarray(0, cut) } }).get()
      const facts = report.probes.system
      const stage = cut === bytes.length ? outcome.split('|')[2] : cut >= importAt ? 'import-start' : undefined
      const point = stage === 'import-ready' ? undefined : cimPoints[points.filter(end => end <= cut).length - 1]
      assert.deepEqual([facts.cimStage, facts.cimPoint, facts.registryCount, facts.reason],
        [stage, point, 0, 'timeout'], encoding + ' cut ' + cut)
      assert.equal(facts.sources.machine, 'UNRECORDED')
      assert.deepEqual([report.registration, report.complete], ['unknown', false])
    }
  }
})

test('discards facts on contradictory module phases, out-of-order records or impossible truncated markers', () => {
  const first = 's3|registry|1|absent|ok'
  for (const rows of [
    [stageStart, first], [first, stageReady], [first, stageFailed], [first, stageStart, stageStart],
    [first, stageStart, groupedRows[1]], [first, stageStart, stageReady, stageReady],
    [first, stageStart, stageFailed, groupedRows[1]], [first, stageStart, stageReady, stageFailed],
    [first, stageStart, stageReady, groupedRows[1], stageStart],
  ]) {
    const report = fixture({ 1: timeout(rawLines(rows)) }).get()
    assert.deepEqual([report.probes.system, report.registration, report.complete], [timeFailure, 'unknown', false])
  }
  for (const suffix of ['s4|cim|import-rea\r', 's4|cim|import-private', stageFailed + '\r\ns', stageReady + '\r\ns4']) {
    const response = timeout(rawLines([first, stageStart, ...loadMarkers]) + suffix)
    const report = fixture({ 1: response }).get()
    assert.deepEqual([report.probes.system, report.registration], [timeFailure, 'unknown'])
    assert.doesNotMatch(JSON.stringify(report), /private/u)
  }
})

test('pins pwsh to the system drive, keeps user settings out and never falls back on absence', () => {
  const { get, calls } = fixture({ 1: missing }, {
    SystemRoot: 'E:\\Windows', ProgramFiles: 'excluded', SystemDrive: 'excluded', PSModulePath: 'excluded',
    PATH: 'excluded', USERPROFILE: 'excluded', POWERSHELL_UPDATECHECK: 'Default',
  })
  const report = get()
  const ps = 'E:\\Program Files\\PowerShell\\7'
  assert.equal(calls[1].command, ps + '\\pwsh.exe')
  assert.equal(calls.length, 4)
  assert.equal(calls[1].options.env.PSModulePath, ps + '\\Modules')
  assert.equal(calls[1].options.env.POWERSHELL_TELEMETRY_OPTOUT, '1')
  assert.equal(calls[1].options.env.POWERSHELL_UPDATECHECK, 'Off')
  assert.ok(!Object.values(calls[1].options.env).includes('excluded'))
  assert.deepEqual(report.probes.system, { state: 'NOT_RUN', exit: null, reason: 'absent' })
  assert.equal(report.registration, 'unknown')
  assert.equal(report.execution.boot, 'NOT_RUN')
})

test('requires unambiguous CIM load and query points before recording the five observations', () => {
  const { get, calls } = fixture({ 1: result(rawLines(wire(groupedRows))) })
  const report = get()
  assert.equal(report.probes.system.state, 'OBSERVED')
  assert.equal(report.registration, 'empty')
  for (const name of ['cimStage', 'cimPoint', 'queryPoint']) assert.ok(!Object.hasOwn(report.probes.system, name))
  const script = calls[1].args[4]
  const order = [stageStart, loadMarkers[0], '::Exists($manifest)', loadMarkers[1], 'Import-Module',
    loadMarkers[2], 'Get-Command', stageReady, queryMarkers[0], 'Win32_ComputerSystem',
    queryMarkers[1], 'Win32_Processor', queryMarkers[2], "Write-S3Feature 'virtualMachinePlatform'",
    queryMarkers[3], "Write-S3Feature 'subsystem'"].map(value => script.indexOf(value))
  assert.ok(order.every((value, i) => value >= 0 && (!i || value > order[i - 1])))
})

test('identifies each load failure precisely without recording downstream queries or a successful step', () => {
  for (const [i, point] of cimPoints.entries()) {
    const rows = [groupedRows[0], stageStart, ...loadMarkers.slice(0, i + 1)]
    for (const [response, reason, stage] of [
      [timeout(rawLines(rows)), 'timeout', 'import-start'],
      [timeout(rawLines([...rows, stageFailed])), 'timeout', 'import-failed'],
      [result(rawLines([...rows, stageFailed])), 'module-load', 'import-failed'],
    ]) {
      const report = fixture({ 1: response }).get()
      const facts = report.probes.system
      assert.deepEqual([facts.cimStage, facts.cimPoint, facts.reason], [stage, point, reason])
      assert.deepEqual([report.complete, report.registration], [false, 'unknown'])
      assert.equal(Object.hasOwn(facts, 'queryPoint'), false)
      for (const source of queryPoints) assert.equal(facts.sources[source], 'UNRECORDED')
    }
  }
})

test('binds a query timeout to the first unrecorded source only after a complete query marker', () => {
  const entries = wire(groupedRows)
  for (const encoding of ['utf8', 'utf16le']) for (const [i, name] of queryPoints.entries()) {
    const at = entries.indexOf(queryMarkers[i])
    const begin = Buffer.byteLength(rawLines(entries.slice(0, at)), encoding)
    const markerEnd = Buffer.byteLength(rawLines(entries.slice(0, at + 1)), encoding)
    const bytes = Buffer.from(rawLines(entries.slice(0, at + 2)), encoding)
    for (let cut = begin; cut <= bytes.length; cut++) {
      const report = fixture({ 1: { ...timeout(''), stdout: bytes.subarray(0, cut) } }).get()
      const facts = report.probes.system
      const pending = cut >= markerEnd && cut < bytes.length
      assert.equal(facts.queryPoint, pending ? name : undefined)
      assert.equal(facts.cimPoint, undefined)
      assert.equal(facts.cimStage, !i && cut < bytes.length ? 'import-ready' : undefined)
      assert.equal(facts.sources[name], cut < bytes.length ? 'UNRECORDED' : 'OBSERVED')
      assert.deepEqual([facts.reason, report.complete, report.registration], ['timeout', false, 'unknown'])
    }
  }
})

test('rejects legacy, missing, repeated, swapped or contradictory point markers', () => {
  const rows = wire(['s3|registry|1|absent|ok', ...groupedRows.slice(1)])
  const malformed = [[rows[0], stageStart, stageFailed], [rows[0], stageStart, stageReady, ...groupedRows.slice(1)]]
  for (const point of [...loadMarkers, ...queryMarkers]) {
    const index = rows.indexOf(point)
    malformed.push(rows.filter(value => value !== point),
      [...rows.slice(0, index), point, ...rows.slice(index)],
      [...rows.slice(0, index), rows[index + 1], point, ...rows.slice(index + 2)])
  }
  for (const input of malformed) {
    const data = rawLines(input)
    const timed = fixture({ 1: timeout(data) }).get()
    assert.deepEqual([timed.probes.system, timed.registration, timed.complete], [timeFailure, 'unknown', false])
    const finished = fixture({ 1: result(data) }).get()
    assert.deepEqual(finished.probes.system, { state: 'ERROR', reason: 'unknown-output', exit: 0 })
  }
})
