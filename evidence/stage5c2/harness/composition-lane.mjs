#!/usr/bin/env node
/** SG-03: partial/mixed provider composition must fail closed. */
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined }
const artifact = resolve(option('artifact') ?? '')
const outDir = resolve(option('out') ?? '')
const dsh = option('dsh-bin') ?? process.env.DSH_BIN
if (!artifact || !existsSync(artifact)) throw new Error('--artifact is required')
if (!outDir) throw new Error('--out is required')
if (!dsh) throw new Error('--dsh-bin is required')

const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-composition-')))
chmodSync(home, 0o700)
const fixture = join(outDir, 'fixture')
rmSync(fixture, { recursive: true, force: true })
const roots = join(fixture, 'roots')
for (const name of ['primary', 'extra']) mkdirSync(join(roots, name), { recursive: true })
rmSync(join(outDir, 'logs'), { recursive: true, force: true })
mkdirSync(join(outDir, 'logs'), { recursive: true })
const env = { ...process.env, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_BIN: dsh, STAGE5C2_LOG_DIR: join(outDir, 'logs') }
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
const run = (command, commandArgs, extraEnv = {}) => new Promise((resolvePromise, reject) => {
  const child = spawn(command, commandArgs, { env: { ...env, ...extraEnv }, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''; let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject); child.on('exit', code => resolvePromise({ code, stdout, stderr }))
})
const install = await run(dsh, ['plugin', '--profile', 'p', 'add', artifact])
writeFileSync(join(outDir, 'logs', 'add.out'), install.stdout + install.stderr)
if (install.code !== 0) throw new Error('install failed: ' + install.stderr)

let sequence = 0
const commandFor = async (control, payload, timeout = 30000) => {
  const id = String(Date.now()) + '-' + String(sequence += 1).padStart(3, '0')
  const target = join(control, 'commands', 'cmd-' + id + '.json')
  writeFileSync(target + '.tmp', JSON.stringify(payload)); renameSync(target + '.tmp', target)
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const resultPath = join(control, 'results', 'result-' + id + '.json')
    if (existsSync(resultPath)) return JSON.parse(readFileSync(resultPath, 'utf8'))
    await sleep(100)
  }
  return { op: payload.op, code: 'probe-timeout' }
}
const assertions = []
const expect = (name, condition, detail) => {
  assertions.push({ name, ok: condition === true, detail })
  process.stderr.write((condition === true ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n')
}

// Seed a real Profile through the Native host: select Enhanced and grant one
// additional root, so the later composition has something to widen.
const nativeControl = join(fixture, 'control-native')
mkdirSync(join(nativeControl, 'commands'), { recursive: true }); mkdirSync(join(nativeControl, 'results'), { recursive: true })
const native = spawn(process.execPath, [join(HERE, 'run-host.mjs'), '--home', home, '--profile', 'p', '--control', nativeControl, '--dsh-bin', dsh], {
  env: { ...env, STAGE5C2_CONTROL_DIR: nativeControl }, cwd: home, stdio: ['ignore', 'pipe', 'pipe'],
})
let nativeLog = ''; native.stdout.on('data', chunk => { nativeLog += chunk }); native.stderr.on('data', chunk => { nativeLog += chunk })
for (let attempt = 0; attempt < 300 && !existsSync(join(nativeControl, 'ready.json')); attempt += 1) await sleep(200)
if (!existsSync(join(nativeControl, 'ready.json'))) throw new Error('native seed host not ready: ' + nativeLog)
await commandFor(nativeControl, { op: 'agent-create', sessionId: 'n1', cwd: join(roots, 'primary') })
const seedGrant = await commandFor(nativeControl, { op: 'mgmt', mgmtOp: 'grant', args: { path: join(roots, 'extra'), access: 'read-write' } })
expect('seed_grant_committed', seedGrant?.result?.ok === true, seedGrant?.result)
const desired = await commandFor(nativeControl, { op: 'mgmt', mgmtOp: 'mode', args: { mode: 'enhanced' } })
expect('seed_desired_enhanced', desired?.result?.ok === true, desired?.result)
await commandFor(nativeControl, { op: 'exit' }).catch(() => undefined)
await Promise.race([new Promise(resolvePromise => native.on('exit', resolvePromise)), sleep(5000)])
if (native.exitCode === null) native.kill('SIGTERM')
const activate = await run(process.execPath, [join(home, 'profiles', 'p', 'node_modules', 'dsh-plugin-multi-root-workspace', 'bin', 'activate.mjs'), '--home', home, '--profile', 'p'])
expect('activation_intent_written', activate.code === 0, { code: activate.code, stderr: activate.stderr.slice(0, 400) })

const controlOverlay = join(HERE, 'control-composition.overlay.yml')
const scenarios = [
  { name: 'mixed', overlay: join(fixture, 'mixed.overlay.yml'), yaml: '- id: sandbox\n  disabled: false\n' },
  { name: 'partial', overlay: join(fixture, 'partial.overlay.yml'), yaml: '- id: stage5c2-enhanced-sandbox\n  disabled: true\n' },
]
const evidence = {}
for (const scenario of scenarios) {
  writeFileSync(scenario.overlay, scenario.yaml)
  const activateAgain = await run(process.execPath, [join(home, 'profiles', 'p', 'node_modules', 'dsh-plugin-multi-root-workspace', 'bin', 'activate.mjs'), '--home', home, '--profile', 'p'])
  if (scenario.name === 'partial') expect('partial_activation_intent_renewed', activateAgain.code === 0, { code: activateAgain.code, stderr: activateAgain.stderr.slice(0, 300) })
  const control = join(fixture, 'control-' + scenario.name)
  mkdirSync(join(control, 'commands'), { recursive: true }); mkdirSync(join(control, 'results'), { recursive: true })
  const launch = spawn(process.execPath, [join(home, 'profiles', 'p', 'node_modules', 'dsh-plugin-multi-root-workspace', 'bin', 'launch-enhanced.mjs'),
    '--home', home, '--profile', 'p', '--dsh-bin', dsh, '--extra-patch', scenario.overlay, '--extra-patch', controlOverlay], {
    env: { ...env, STAGE5C2_CONTROL_DIR: control }, cwd: home, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''; launch.stdout.on('data', chunk => { log += chunk }); launch.stderr.on('data', chunk => { log += chunk })
  const exited = new Promise(resolvePromise => launch.on('exit', code => resolvePromise({ code })))
  let ready = null
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (existsSync(join(control, 'ready.json'))) { ready = JSON.parse(readFileSync(join(control, 'ready.json'), 'utf8')); break }
    if (launch.exitCode !== null) break
    await sleep(200)
  }
  const state = { ready: ready !== null, exitCode: launch.exitCode, results: {}, markers: [] }
  if (ready !== null) {
    state.results.evaluate = (await commandFor(control, { op: 'evaluate', args: { targetKey: realpathSync(join(roots, 'extra')), mode: 'workspace-write', workspaceRoot: realpathSync(join(roots, 'primary')) } })).result
    state.results.status = (await commandFor(control, { op: 'status' })).result
    await commandFor(control, { op: 'exit' }).catch(() => undefined)
  }
  const outcome = await Promise.race([exited, sleep(8000)])
  if (launch.exitCode === null) launch.kill('SIGTERM')
  writeFileSync(join(outDir, 'logs', scenario.name + '.log'), log)
  state.markers = []
  state.outcome = outcome
  evidence[scenario.name] = state
  const statusValue = state.results.status?.result ?? state.results.status ?? null
  const running = statusValue?.running ?? statusValue ?? null
  expect(scenario.name + '_extra_fence_not_allowed', state.results.evaluate?.result?.allowed !== true, state.results.evaluate ?? null)
  expect(scenario.name + '_not_both_providers_branded', !(running?.brandedFs === true && running?.brandedSandbox === true), running ?? { ready: false })
  if (scenario.name === 'mixed' && !state.ready) {
    expect('mixed_composition_error_is_explicit', /did not activate|service "sandbox" has been registered/u.test(log), { log: log.slice(-600) })
  }
  if (!state.ready) expect(scenario.name + '_composition_error_is_explicit', /did not activate|pending \(waiting for service|hostExited/u.test(log), { log: log.slice(-500) })
}

const summary = { lane: 'composition', ok: assertions.every(item => item.ok), artifact: { path: artifact, sha256: (await import('node:crypto')).createHash('sha256').update(readFileSync(artifact)).digest('hex') }, environment: { platform: process.platform, arch: process.arch, node: process.version, dsh, home }, assertions, scenarios: evidence }
writeFileSync(join(outDir, 'composition-summary.json'), JSON.stringify(summary, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
