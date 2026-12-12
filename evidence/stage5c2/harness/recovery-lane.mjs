#!/usr/bin/env node
/**
 * Stage 5C.2 Enhanced-overlay recovery lane.
 *
 * A deliberately bad launcher-owned activation overlay must fail loudly, and
 * the same installed artifact must still boot Native with the upstream
 * providers and the stored authority intact.
 */
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined }
const staged = resolve(option('staged') ?? '')
const outDir = resolve(option('out') ?? '')
const dsh = option('dsh-bin') ?? process.env.DSH_BIN
if (!staged || !existsSync(staged)) throw new Error('--staged must point at the staged package')
if (!outDir) throw new Error('--out is required')
if (!dsh) throw new Error('--dsh-bin is required')
rmSync(outDir, { recursive: true, force: true })
mkdirSync(join(outDir, 'logs'), { recursive: true })
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
const assertions = []
const expect = (name, condition, detail) => {
  assertions.push({ name, ok: condition === true, detail })
  process.stderr.write((condition === true ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n')
}

const staging = mkdtempSync(join(tmpdir(), 's5c2-bad-overlay-'))
cpSync(staged, staging, { recursive: true })
const manifest = JSON.parse(readFileSync(join(staging, 'package.json'), 'utf8'))
manifest.version = '0.2.4-bad-overlay'
writeFileSync(join(staging, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
const overlayPath = join(staging, 'activation', 'host.patch.yml')
writeFileSync(overlayPath, readFileSync(overlayPath, 'utf8') + "\n- insert:\n    - id: stage5c2-missing-provider\n      name: 'missing-provider-package'\n")
const packDir = join(staging, 'packed'); mkdirSync(packDir, { recursive: true })
const packed = await new Promise((resolvePromise, reject) => {
  const child = spawn('pnpm', ['pack', '--pack-destination', packDir], { cwd: staging, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject)
  child.on('exit', code => resolvePromise({ code, stderr }))
})
if (packed.code !== 0) throw new Error('pack failed: ' + packed.stderr)
const tgz = join(packDir, readdirSync(packDir).find(name => name.endsWith('.tgz')))

const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-recovery-')))
const env = { ...process.env, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_BIN: dsh }
const run = (command, commandArgs, cwd = home) => new Promise((resolvePromise, reject) => {
  const child = spawn(command, commandArgs, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''; let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject)
  child.on('exit', code => resolvePromise({ code, stdout, stderr }))
})
const install = await run(dsh, ['plugin', '--profile', 'p', 'add', tgz])
writeFileSync(join(outDir, 'logs', 'add.out'), install.stdout + install.stderr)
expect('bad_overlay_artifact_installs', install.code === 0, { code: install.code })
const packageRoot = join(home, 'profiles', 'p', 'node_modules', '@dsh-electron', 'dsh-plugin-multi-root-workspace')

let sequence = 0
const startHost = async (enhanced) => {
  const control = join(outDir, 'control-' + String(sequence += 1))
  mkdirSync(join(control, 'commands'), { recursive: true })
  mkdirSync(join(control, 'results'), { recursive: true })
  const childEnv = { ...env, STAGE5C2_CONTROL_DIR: control, STAGE5C2_LOG_DIR: join(outDir, 'logs') }
  const childArgs = enhanced
    ? [join(packageRoot, 'bin', 'launch-enhanced.mjs'), '--home', home, '--profile', 'p', '--dsh-bin', dsh, '--extra-patch', join(HERE, 'control.overlay.yml')]
    : [join(HERE, 'run-host.mjs'), '--home', home, '--profile', 'p', '--control', control, '--dsh-bin', dsh]
  const child = spawn(process.execPath, childArgs, { env: childEnv, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  child.stdout.on('data', chunk => { log += chunk })
  child.stderr.on('data', chunk => { log += chunk })
  const exited = new Promise(resolvePromise => child.on('exit', (code, signal) => resolvePromise({ code, signal })))
  const readyFile = join(control, 'ready.json')
  for (let attempt = 0; attempt < 150 && !existsSync(readyFile); attempt += 1) await sleep(200)
  const send = async (payload, timeout = 30000) => {
    const id = String(Date.now()) + '-' + String(sequence += 1).padStart(3, '0')
    const target = join(control, 'commands', 'cmd-' + id + '.json')
    writeFileSync(target + '.tmp', JSON.stringify(payload)); renameSync(target + '.tmp', target)
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const resultPath = join(control, 'results', 'result-' + id + '.json')
      if (existsSync(resultPath)) return JSON.parse(readFileSync(resultPath, 'utf8'))
      await sleep(100)
    }
    throw new Error('control timeout')
  }
  return { child, exited, log: () => log, ready: existsSync(readyFile), send }
}

// Native first: it must create the ProfileContext and accept a grant.
let host = await startHost(false)
expect('bad_overlay_native_boots', host.ready, null)
const status = (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
const storeId = status?.result?.running?.storeId
mkdirSync(join(home, 'root-extra'), { recursive: true })
await host.send({ op: 'mgmt', mgmtOp: 'grant', args: { path: join(home, 'root-extra'), access: 'inherit' } })
await host.send({ op: 'mgmt', mgmtOp: 'mode', args: { mode: 'enhanced' } })
await host.send({ op: 'exit' }).catch(() => undefined)
await Promise.race([host.exited, sleep(5000)])
if (host.child.exitCode === null) host.child.kill('SIGTERM')
const activation = await run(process.execPath, [join(packageRoot, 'bin', 'activate.mjs'), '--home', home, '--profile', 'p'])
writeFileSync(join(outDir, 'logs', 'activate.out'), activation.stdout + activation.stderr)
expect('bad_overlay_activation_intent', activation.code === 0, { code: activation.code })

// The bad overlay must be loud. DSH may keep booting the other entries after
// reporting a failed provider import; the branded providers must still be the
// ones enforcing, and Native must remain recoverable.
host = await startHost(true)
const launchOutcome = await Promise.race([host.exited, sleep(5000).then(() => ({ timeout: true }))])
writeFileSync(join(outDir, 'logs', 'bad-launch.log'), host.log())
const reported = /did not activate|ERR_MODULE_NOT_FOUND|missing-provider-package/u.test(host.log())
expect('bad_overlay_is_reported', reported || (launchOutcome.timeout !== true && (launchOutcome.code !== 0 || launchOutcome.signal !== null)), { reported, outcome: launchOutcome })
if (host.ready) {
  const badInventory = (await host.send({ op: 'inventory' })).result
  expect('bad_overlay_keeps_branded_providers', badInventory?.fs?.constructor === 'Stage5c2EnhancedFileSystem' && badInventory?.sandbox?.constructor === 'Stage5c2EnhancedSandboxProvider', { fs: badInventory?.fs, sandbox: badInventory?.sandbox })
  await host.send({ op: 'exit' }).catch(() => undefined)
  await Promise.race([host.exited, sleep(5000)])
}
if (host.child.exitCode === null) host.child.kill('SIGTERM')

// Native must still boot from the same installed artifact after the failure.
host = await startHost(false)
expect('native_recovers_after_bad_overlay', host.ready, null)
const recovered = (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
const inventory = (await host.send({ op: 'inventory' })).result
expect('recovery_keeps_store_and_grant', recovered?.result?.running?.storeId === storeId && Object.values(recovered?.result?.grants ?? {}).some(grant => grant.access === 'inherit'), { store: recovered?.result?.running?.storeId, grants: recovered?.result?.grants })
expect('recovery_is_native', inventory?.fs?.constructor === 'SandboxedFileSystem' && inventory?.sandbox?.constructor === 'LocalSandboxProvider', { fs: inventory?.fs, sandbox: inventory?.sandbox })
await host.send({ op: 'exit' }).catch(() => undefined)
await Promise.race([host.exited, sleep(5000)])
if (host.child.exitCode === null) host.child.kill('SIGTERM')

const summary = { lane: 'recovery', ok: assertions.every(item => item.ok), artifact: tgz, home, assertions }
writeFileSync(join(outDir, 'recovery-summary.json'), JSON.stringify(summary, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
