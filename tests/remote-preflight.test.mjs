import test from 'node:test'
import assert from 'node:assert/strict'
import { win32 } from 'node:path'
import { inspectRemoteRunner, runInventoryStep, saveInventory } from '../scripts/ci/s6r/remote-preflight.mjs'

const sha = 'a'.repeat(40)
const tree = 'b'.repeat(40)
const env = {
  GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/develop',
  GITHUB_REPOSITORY: 'cherrchen/dsh-plugin-multi-root-workspace', GITHUB_SHA: sha,
  GITHUB_RUN_ID: '111', GITHUB_RUN_ATTEMPT: '2', GITHUB_JOB: 'remote',
  S0_ENVIRONMENT: 'github-hosted', S0_LABEL: 'windows-2025', RUNNER_OS: 'Windows', RUNNER_ARCH: 'X64',
  ImageOS: 'win25-vs2026', ImageVersion: '20261213.340.1', SystemRoot: 'C:\\Windows',
  ProgramFiles: 'C:\\Program Files', RUNNER_TEMP: 'D:\\Runner_Temp', UNRELATED: 'private-marker',
}
const host = { platform: 'win32', arch: 'x64', node: '24.22.3', osBuild: '10.0.26100' }
const version = 'WSL version: 2.6.3.0\r\nKernel version: 6.6.87.2-1\r\n'
const list = '  NAME               STATE           VERSION\r\n* private-marker     Running         1\r\n  Another Guest      Stopped         2\r\n'
const success = (stdout, stderr = '', encoding = 'utf8') => ({
  stdout: Buffer.from(stdout, encoding), stderr: Buffer.from(stderr, encoding), status: 0, signal: null,
})
const results = [
  success(sha + '\r\n' + tree + '\r\n'),
  success('', 'OpenSSH_for_Windows_9.5p2, private-marker\n'),
  success(version + 'Windows version: 10.0.26100.0\r\n', '', 'utf16le'),
  success('Default Distribution: private-marker\r\nDefault Version: 2\r\n'),
  success('\uFEFF' + list, '', 'utf16le'),
]

function fixture(overrides = {}, options = {}) {
  const log = []
  const io = {
    execute(command, args, settings) {
      const index = log.push({ command, args, settings }) - 1
      return overrides[index] ?? results[index]
    },
    stat: options.stat ?? (() => ({ isFile: () => true })),
  }
  const get = () => inspectRemoteRunner({ ...env, ...options.env }, { ...host, ...options.host }, io)
  return { get, log, io }
}

test('binds inventory to one checkout, Windows run and attempt, without starting a guest or connection', () => {
  const { get, log } = fixture()
  const report = get()
  assert.deepEqual(log.map(({ command, args }) => [win32.basename(command), ...args]), [
    ['git', 'rev-parse', 'HEAD', 'HEAD^{tree}'], ['ssh.exe', '-V'],
    ['wsl.exe', '--version'], ['wsl.exe', '--status'], ['wsl.exe', '--list', '--verbose'],
  ])
  for (const { command, settings } of log) {
    if (command !== 'git') assert.ok(command.startsWith('C:\\Windows\\System32\\'))
    assert.equal(settings.shell, false)
    assert.ok(settings.timeout > 0 && settings.timeout <= 15000)
    assert.ok(settings.maxBuffer > 0 && settings.maxBuffer <= 65536)
    assert.deepEqual(settings.stdio, ['ignore', 'pipe', 'pipe'])
    assert.equal(settings.env.UNRELATED, undefined)
  }
  assert.deepEqual([report.sha, report.tree, report.runId, report.attempt, report.job], [sha, tree, '111', 2, 'remote'])
  assert.equal(report.complete, true)
  assert.equal(report.certification, false)
  assert.deepEqual(report.execution, { openssh: 'NOT_RUN', wslBridge: 'NOT_RUN', guest: 'NOT_RUN', broker: 'NOT_RUN' })
  assert.deepEqual(report.probes, {
    openSSH: { state: 'OBSERVED', exit: 0, version: 'OpenSSH_for_Windows_9.5p2' },
    wslVersion: { state: 'OBSERVED', exit: 0, version: '2.6.3.0', kernel: '6.6.87.2-1' },
    wslStatus: { state: 'OBSERVED', exit: 0, defaultVersion: 2 },
    wslList: { state: 'OBSERVED', exit: 0, v1: 1, v2: 1 },
  })
  assert.doesNotMatch(JSON.stringify(report), /private-marker|Another Guest|System32|Runner_Temp/u)
})

test('rejects untrusted environment, job and identity fields before the first command', () => {
  for (const entry of Object.entries({
    GITHUB_REF: 'refs/heads/other', GITHUB_SHA: 'abc', GITHUB_RUN_ID: '', GITHUB_RUN_ATTEMPT: '0',
    GITHUB_JOB: 'inventory', GITHUB_ACTIONS: 'false', GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REPOSITORY: 'another/repo', RUNNER_OS: 'Linux', RUNNER_ARCH: 'ARM64',
    S0_LABEL: 'windows-latest', S0_ENVIRONMENT: 'self-hosted', ImageOS: 'win22',
    ImageVersion: 'private-marker', SystemRoot: '\\\\server\\path', ProgramFiles: '.', RUNNER_TEMP: '.',
    DSH_PROCESS_CLEANUP: '0',
  })) {
    const { get, log } = fixture({}, { env: Object.fromEntries([entry]) })
    assert.throws(get, /Invalid remote inventory identity/u)
    assert.equal(log.length, 0)
  }
  for (const [key, value] of Object.entries({ platform: 'linux', arch: 'arm64', node: '26.0.0', osBuild: '' })) {
    assert.throws(fixture({}, { host: { [key]: value } }).get, /identity/u)
  }
})

test('rejects failed git, wrong commit, missing or extra tree before invoking either client', () => {
  for (const first of [{ status: 128 }, success(tree + '\n' + sha), success(sha), success(sha + '\n' + tree + '\n' + tree)]) {
    const { get, log } = fixture({ 0: first })
    assert.throws(get, /identity/u)
    assert.equal(log.length, 1)
  }
})

test('does not execute absent or inaccessible files or infer presence from PATH', () => {
  for (const code of ['ENOENT', 'EACCES']) {
    const { get, log } = fixture({}, { stat() { throw Object.assign(new Error('private-marker'), { code }) } })
    const report = get()
    assert.equal(log.length, 1)
    assert.equal(report.complete, code === 'ENOENT')
    for (const value of Object.values(report.probes)) {
      assert.deepEqual(value, { state: 'NOT_RUN', reason: code === 'ENOENT' ? 'absent' : 'read-failed', exit: null })
    }
  }
})

test('nonzero tool status remains failed even when output resembles a usable kernel', () => {
  const report = fixture({ 2: { ...success(version, 'private-marker'), status: 43 } }).get()
  assert.equal(report.complete, true)
  assert.deepEqual(report.probes.wslVersion, { state: 'FAILED', reason: 'tool-exit', exit: 43 })
  assert.equal(report.execution.wslBridge, 'NOT_RUN')
  assert.doesNotMatch(JSON.stringify(report), /private-marker/u)
})

test('rejects timed out, oversized, undecodable or malformed output without leaking raw text', () => {
  for (const [override, reason] of [
    [{ error: { code: 'ETIMEDOUT' } }, 'timeout'], [{ error: { code: 'ENOBUFS' } }, 'oversize'],
    [{ signal: 'SIGKILL' }, 'execution-failed'], [success('private-marker'), 'unknown-output'],
    [{ status: 0, stdout: Buffer.from([255]) }, 'unknown-output'],
    [success(list.replace('Another Guest', 'private-marker')), 'unknown-output'],
  ]) {
    const report = fixture({ 4: override }).get()
    assert.equal(report.complete, false)
    assert.deepEqual(report.probes.wslList, { state: 'ERROR', reason, exit: override.status ?? null })
    assert.doesNotMatch(JSON.stringify(report), /private-marker/u)
  }
})

test('refuses mixed diagnostics and duplicate WSL fields even when the command exits zero', () => {
  for (const answer of [success(version, 'private-marker'), success(version + version), success('private-marker\n' + version)]) {
    const report = fixture({ 2: answer }).get()
    assert.equal(report.complete, false)
    assert.equal(report.probes.wslVersion.state, 'ERROR')
    assert.equal(report.probes.wslVersion.reason, answer.stderr.length ? 'diagnostic-output' : 'unknown-output')
    assert.doesNotMatch(JSON.stringify(report), /private-marker/u)
  }
})

test('distinguishes a successful empty WSL inventory from unknown output', () => {
  const report = fixture({ 4: success('Windows Subsystem for Linux has no installed distributions.\r\n') }).get()
  assert.deepEqual(report.probes.wslList, { state: 'OBSERVED', exit: 0, v1: 0, v2: 0 })
  assert.equal(report.execution.guest, 'NOT_RUN')
  const different = fixture({ 4: { ...success('Windows Subsystem for Linux has no installed distributions.\nprivate-marker'), status: 1 } }).get()
  assert.deepEqual(different.probes.wslList, { state: 'FAILED', reason: 'no-registered-distributions', exit: 1 })
  assert.doesNotMatch(JSON.stringify(different), /private-marker/u)
})

test('retains the first inventory and propagates an existing file error', () => {
  const report = fixture().get()
  const output = new Map()
  const write = (name, value, options) => {
    assert.equal(name, 'D:\\Runner_Temp\\s0-windows.json')
    assert.equal(options.flag, 'wx')
    if (output.has(name)) throw new Error('EEXIST')
    output.set(name, value)
  }
  saveInventory(env.RUNNER_TEMP, report, write)
  assert.throws(() => saveInventory(env.RUNNER_TEMP, {}, write), /EEXIST/u)
  assert.deepEqual(JSON.parse([...output.values()][0]), report)
})

test('only accepts complete ordered WSL version rows with optional known components', () => {
  const extra = [
    'WSLg version: 1.0.71', 'MSRDC version: 1.2.6353', 'Direct3D version: 1.611.1-81528511',
    'DXCore version: 10.0.26100.1-240331-1435.ge-release', 'Windows version: 10.0.26100.0',
  ]
  for (const payload of [version, version + extra.join('\r\n')]) {
    const report = fixture({ 2: success(payload) }).get()
    assert.equal(report.complete, true)
    assert.deepEqual(report.probes.wslVersion, { state: 'OBSERVED', exit: 0, version: '2.6.3.0', kernel: '6.6.87.2-1' })
  }
  for (const payload of [
    version + 'unexpected diagnostic sentinel\n',
    version.replace('\r\n', '\r\nunexpected diagnostic sentinel\r\n'),
    version + '  Kernel version: 4.3.2\n',
    version + extra[1] + '\n' + extra[1],
    version + extra[2] + '\n' + extra[0],
    version + extra[4] + ' sentinel',
    version + '其他版本: 1.2.3',
  ]) {
    const report = fixture({ 2: success(payload) }).get()
    assert.equal(report.complete, false)
    assert.deepEqual(report.probes.wslVersion, { state: 'ERROR', reason: 'unknown-output', exit: 0 })
    assert.doesNotMatch(JSON.stringify(report), /sentinel|其他版本/u)
  }
})

test('passes either Windows spelling of PATH once to git without exporting it in the report', () => {
  for (const key of ['Path', 'PATH']) {
    const { get, log } = fixture({}, { env: { [key]: 'path-marker' } })
    assert.doesNotMatch(JSON.stringify(get()), /path-marker/u)
    assert.equal(log[0].command, 'git')
    assert.equal(log[0].settings.env.Path, 'path-marker')
    assert.equal(Object.keys(log[0].settings.env).filter(name => /^path$/iu.test(name)).length, 1)
  }
})

const stepEnv = { ...env, GITHUB_OUTPUT: 'D:\\Runner_Temp\\_runner_file_commands\\set_output_steps' }
test('marks only newly written reports, retaining incomplete evidence as a failed step', () => {
  for (const complete of [true, false]) {
    const events = []
    const failure = runInventoryStep(stepEnv, host, {
      ...fixture(complete ? {} : { 2: success(version + 'diagnostic') }).io,
      write(file, data, options) { events.push([file, options.flag, JSON.parse(data).complete]) },
      append(file, value) { events.push([file, value]) },
    })
    assert.equal(failure, complete ? null : 'probe')
    assert.deepEqual(events, [
      [win32.join(stepEnv.RUNNER_TEMP, 's0-windows.json'), 'wx', complete],
      [stepEnv.GITHUB_OUTPUT, 'collected=true\n'],
    ])
  }
})

test('never marks an existing or partially written report and emits only a fixed phase on failure', () => {
  const fail = () => { throw new Error('private-marker') }
  for (const [phase, input, overrides] of [
    ['identity', { GITHUB_REF: 'wrong' }, {}],
    ['git', {}, { execute: fail }],
    ['output', { GITHUB_OUTPUT: undefined }, {}],
    ['output', { GITHUB_OUTPUT: 'D:\\Runner_Temp\\s0-windows.json' }, {}],
    ['write', {}, { write: () => { throw Object.assign(new Error('old inventory'), { code: 'EEXIST' }) } }],
    ['write', {}, { write: fail }],
    ['output', {}, { append: fail }],
  ]) {
    const markers = []
    const result = runInventoryStep({ ...stepEnv, ...input }, host, {
      ...fixture().io, write() {}, append(_file, value) { markers.push(value) }, ...overrides,
    })
    assert.equal(result, phase)
    assert.deepEqual(markers, [])
  }
})
