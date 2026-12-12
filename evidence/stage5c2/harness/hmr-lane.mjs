#!/usr/bin/env node
/**
 * Stage 5C.2 unrelated-plugin real v1->v2 HMR lane.
 *
 * Installs an ordinary plugin fixture v1.0.0, starts the real pinned host,
 * replaces the package with v2.0.0, reloads the profile patch layer, and polls
 * the live service until the new runtime value appears without a host restart.
 */
import { spawn } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined }
const artifact = resolve(option('artifact') ?? '')
const fixture = resolve(option('fixture') ?? '')
const outDir = resolve(option('out') ?? '')
const dsh = option('dsh-bin') ?? process.env.DSH_BIN
if (!artifact || !existsSync(artifact)) throw new Error('--artifact is required')
if (!fixture || !existsSync(fixture)) throw new Error('--fixture must point at the Lab hmr-probe fixture')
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
const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-hmr-')))
const env = { ...process.env, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_BIN: dsh, PATH: dirname(dsh) + ':' + (process.env.PATH ?? '') }
const run = (command, commandArgs, cwd = home) => new Promise((resolvePromise, reject) => {
  const child = spawn(command, commandArgs, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''; let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject)
  child.on('exit', code => resolvePromise({ code, stdout, stderr }))
})
const packFixture = async version => {
  const source = join(fixture, '..', '..', 'tmp', 'build', 'build', 'sp26-hmr-probe-' + version)
  if (!existsSync(source)) throw new Error('missing fixture build ' + source)
  const staging = mkdtempSync(join(tmpdir(), 's5c2-hmr-pack-'))
  cpSync(source, staging, { recursive: true })
  const packDir = join(staging, 'packed'); mkdirSync(packDir, { recursive: true })
  const packed = await run('pnpm', ['pack', '--pack-destination', packDir], staging)
  if (packed.code !== 0) throw new Error('pack failed: ' + packed.stderr)
  return join(packDir, readdirSync(packDir).find(name => name.endsWith('.tgz')))
}
const selectBundle = () => {
  const path = join(home, 'profiles', 'p', 'package.json')
  const manifest = JSON.parse(readFileSync(path, 'utf8'))
  manifest.dsh ??= {}; manifest.dsh.profile ??= {}; manifest.dsh.profile.bundles ??= []
  if (!manifest.dsh.profile.bundles.includes('sp26-hmr-probe')) manifest.dsh.profile.bundles.push('sp26-hmr-probe')
  writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n')
}
const v1 = await packFixture('0.1.0')
const v2 = await packFixture('0.2.0')
const install = await run(dsh, ['plugin', '--profile', 'p', 'add', artifact])
writeFileSync(join(outDir, 'logs', 'artifact-add.out'), install.stdout + install.stderr)
expect('artifact_install', install.code === 0, { code: install.code })
const installV1 = await run(dsh, ['plugin', '--profile', 'p', 'add', v1])
expect('hmr_v1_install', installV1.code === 0, { code: installV1.code })
selectBundle()

const control = join(outDir, 'control')
mkdirSync(join(control, 'commands'), { recursive: true }); mkdirSync(join(control, 'results'), { recursive: true })
const logDir = join(outDir, 'logs')
const hostEnv = { ...env, STAGE5C2_CONTROL_DIR: control, STAGE5C2_LOG_DIR: logDir, SP26_LOG_DIR: logDir }
const host = spawn(process.execPath, [join(HERE, 'run-host.mjs'), '--home', home, '--profile', 'p', '--control', control, '--dsh-bin', dsh], { env: hostEnv, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
let hostLog = ''
host.stdout.on('data', chunk => { hostLog += chunk })
host.stderr.on('data', chunk => { hostLog += chunk })
const exited = new Promise(resolvePromise => host.on('exit', (code, signal) => resolvePromise({ code, signal })))
for (let attempt = 0; attempt < 300 && !existsSync(join(control, 'ready.json')); attempt += 1) await sleep(200)
expect('host_ready', existsSync(join(control, 'ready.json')), null)
let sequence = 0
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
const version = async () => (await send({ op: 'custom', service: 'sp26HmrProbe', field: 'version' }))?.result?.value ?? null
const before = await version()
expect('v1_runtime_value', before === '0.1.0', { version: before })
const installV2 = await run(dsh, ['plugin', '--profile', 'p', 'add', v2])
expect('hmr_v2_install', installV2.code === 0, { code: installV2.code })
const afterInstall = await version()
appendFileSync(join(home, 'profiles', 'p', 'cordis.patch.yml'), '# HMR profile reload trigger\n')
let after = null
const deadline = Date.now() + 45000
while (Date.now() < deadline) {
  after = await version()
  if (after === '0.2.0') break
  await sleep(500)
}
expect('v1_to_v2_hmr_without_restart', after === '0.2.0', { before, afterInstall, after, pid: (await send({ op: 'inventory' }))?.result?.pid ?? null })
const applyCount = existsSync(join(logDir, 'hmr-probe.log')) ? readFileSync(join(logDir, 'hmr-probe.log'), 'utf8').trim().split('\n').filter(line => line.includes('"event":"apply"')).length : 0
const disposeCount = existsSync(join(logDir, 'hmr-probe.log')) ? readFileSync(join(logDir, 'hmr-probe.log'), 'utf8').trim().split('\n').filter(line => line.includes('"event":"dispose"')).length : 0
expect('hmr_applied_and_disposed', applyCount >= 2 && disposeCount >= 1, { applyCount, disposeCount })
const inventory = (await send({ op: 'inventory' })).result
expect('native_fs_survives_hmr', inventory?.fs?.constructor === 'SandboxedFileSystem' && inventory?.sandbox?.constructor === 'LocalSandboxProvider', { fs: inventory?.fs, sandbox: inventory?.sandbox })
await send({ op: 'exit' }).catch(() => undefined)
await Promise.race([exited, sleep(5000)])
if (host.exitCode === null) host.kill('SIGTERM')
writeFileSync(join(outDir, 'logs', 'host.log'), hostLog)
const summary = { lane: 'hmr', ok: assertions.every(item => item.ok), artifact, fixture, home, assertions }
writeFileSync(join(outDir, 'hmr-summary.json'), JSON.stringify(summary, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
