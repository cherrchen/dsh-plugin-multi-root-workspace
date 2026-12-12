#!/usr/bin/env node
/** Separated Web-profile host lane (no TUI, no Desktop). */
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
const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-web-')))
chmodSync(home, 0o700)
const fixture = join(outDir, 'fixture'); rmSync(fixture, { recursive: true, force: true })
const roots = join(fixture, 'roots'); mkdirSync(join(roots, 'primary'), { recursive: true }); mkdirSync(join(roots, 'extra'), { recursive: true })
const control = join(fixture, 'control'); mkdirSync(join(control, 'commands'), { recursive: true }); mkdirSync(join(control, 'results'), { recursive: true })
const controlOverlay = join(HERE, 'control-composition.overlay.yml')
rmSync(join(outDir, 'logs'), { recursive: true, force: true }); mkdirSync(join(outDir, 'logs'), { recursive: true })
const env = { ...process.env, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_BIN: dsh, STAGE5C2_CONTROL_DIR: control, STAGE5C2_LOG_DIR: join(outDir, 'logs') }
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
const run = (command, commandArgs) => new Promise((resolvePromise, reject) => {
  const child = spawn(command, commandArgs, { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''; let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject); child.on('exit', code => resolvePromise({ code, stdout, stderr }))
})
const install = await run(dsh, ['plugin', '--profile', 'web', 'add', artifact])
writeFileSync(join(outDir, 'logs', 'add.out'), install.stdout + install.stderr)
if (install.code !== 0) throw new Error('install failed: ' + install.stderr)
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
  throw new Error('control timeout: ' + JSON.stringify(payload))
}
const assertions = []
const expect = (name, condition, detail) => { assertions.push({ name, ok: condition === true, detail }); process.stderr.write((condition === true ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n') }
const host = spawn(dsh, ['--profile', 'web', '--patch', controlOverlay, '--no-open'], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
let hostLog = ''; host.stdout.on('data', chunk => { hostLog += chunk }); host.stderr.on('data', chunk => { hostLog += chunk })
for (let attempt = 0; attempt < 400 && !existsSync(join(control, 'ready.json')); attempt += 1) await sleep(200)
if (!existsSync(join(control, 'ready.json'))) throw new Error('web host not ready: ' + hostLog)
const status = (await send({ op: 'status' })).result?.result
expect('web_profile_host_ready', status?.running?.profileName === 'web' && status?.status === 'ready', status?.running ?? status)
expect('web_profile_native_effective', status?.effectiveMode === 'native' && status?.running?.brandedFs === false && status?.running?.brandedSandbox === false, { effectiveMode: status?.effectiveMode, running: status?.running })
const denied = (await send({ op: 'evaluate', args: { targetKey: realpathSync(join(roots, 'extra')), mode: 'workspace-write', workspaceRoot: realpathSync(join(roots, 'primary')) } })).result
expect('web_host_fence_denies_ungranted_root', denied?.allowed !== true, denied)
expect('web_host_started_http_surface', /web|http:\/\//iu.test(hostLog), { sample: hostLog.slice(0, 300) })
await send({ op: 'exit' }).catch(() => undefined)
await Promise.race([new Promise(resolvePromise => host.on('exit', resolvePromise)), sleep(5000)])
if (host.exitCode === null) host.kill('SIGTERM')
writeFileSync(join(outDir, 'logs', 'host.log'), hostLog)
const summary = { lane: 'web-profile', ok: assertions.every(item => item.ok), artifact: { path: artifact, sha256: (await import('node:crypto')).createHash('sha256').update(readFileSync(artifact)).digest('hex') }, environment: { platform: process.platform, arch: process.arch, node: process.version, dsh, home, profile: 'web' }, assertions }
writeFileSync(join(outDir, 'web-summary.json'), JSON.stringify(summary, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
