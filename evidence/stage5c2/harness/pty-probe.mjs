#!/usr/bin/env node
/**
 * Stage 5C.2 PTY-consumer probe (evidence only; never a pass unless a real
 * terminal actually opens and executes). Records the tool inventory and every
 * terminal_* response verbatim so a missing backend is visible, not inferred.
 */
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
if (!artifact || !outDir || !dsh) throw new Error('--artifact --out --dsh-bin are required')
const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-pty-')))
chmodSync(home, 0o700)
const fixture = join(outDir, 'fixture')
rmSync(fixture, { recursive: true, force: true })
const roots = join(fixture, 'roots')
for (const name of ['primary', 'extra']) mkdirSync(join(roots, name), { recursive: true })
mkdirSync(join(fixture, 'outside'), { recursive: true })
const control = join(fixture, 'control')
mkdirSync(join(control, 'commands'), { recursive: true })
mkdirSync(join(control, 'results'), { recursive: true })
rmSync(join(outDir, 'logs'), { recursive: true, force: true })
mkdirSync(join(outDir, 'logs'), { recursive: true })
const env = { ...process.env, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_BIN: dsh, STAGE5C2_CONTROL_DIR: control, STAGE5C2_LOG_DIR: join(outDir, 'logs') }
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
const run = (command, commandArgs) => new Promise((resolvePromise, reject) => {
  const child = spawn(command, commandArgs, { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject)
  child.on('exit', code => resolvePromise({ code, stdout, stderr }))
})
const install = await run(dsh, ['plugin', '--profile', 'p', 'add', artifact])
writeFileSync(join(outDir, 'logs', 'add.out'), install.stdout + install.stderr)
if (install.code !== 0) throw new Error('install failed: ' + install.stderr)
const host = spawn(process.execPath, [join(HERE, 'run-host.mjs'), '--home', home, '--profile', 'p', '--control', control, '--dsh-bin', dsh], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
let hostLog = ''
host.stdout.on('data', chunk => { hostLog += chunk })
host.stderr.on('data', chunk => { hostLog += chunk })
const exited = new Promise(resolvePromise => host.on('exit', (code, signal) => resolvePromise({ code, signal })))
for (let attempt = 0; attempt < 300 && !existsSync(join(control, 'ready.json')); attempt += 1) await sleep(200)
if (!existsSync(join(control, 'ready.json'))) throw new Error('host not ready: ' + hostLog)
let sequence = 0
const records = []
const send = async (payload, timeout = 45000) => {
  const id = String(Date.now()) + '-' + String(sequence += 1).padStart(3, '0')
  const target = join(control, 'commands', 'cmd-' + id + '.json')
  writeFileSync(target + '.tmp', JSON.stringify(payload))
  renameSync(target + '.tmp', target)
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const resultPath = join(control, 'results', 'result-' + id + '.json')
    if (existsSync(resultPath)) { const record = JSON.parse(readFileSync(resultPath, 'utf8')); records.push(record); return record }
    await sleep(100)
  }
  return { op: payload.op, code: 'probe-timeout' }
}
const inventory = (await send({ op: 'inventory' })).result
await send({ op: 'agent-create', sessionId: 'n1', cwd: join(roots, 'primary') })
await send({ op: 'mgmt', mgmtOp: 'grant', args: { path: join(roots, 'extra'), access: 'read-write' } })
const attempts = []
for (const [name, terminalArgs] of [['terminal_open_shell', { type: 'shell', name: 'pty' }], ['terminal_open_bash', { type: 'bash' }]]) {
  const result = await send({ op: 'tool', sessionId: 'n1', name: 'terminal_open', args: terminalArgs })
  attempts.push({ name, args: terminalArgs, result: result?.result ?? result })
}
const openedId = attempts.map(item => item.result?.value?.sessionId ?? item.result?.value?.terminalId ?? item.result?.value?.id).find(value => typeof value === 'string')
if (typeof openedId === 'string') {
  attempts.push({ name: 'terminal_send_extra', args: { sessionId: openedId, text: 'printf pty > ' + JSON.stringify(join(roots, 'extra', 'pty.txt')) }, result: (await send({ op: 'tool', sessionId: 'n1', name: 'terminal_send', args: { sessionId: openedId, text: 'printf pty > ' + JSON.stringify(join(roots, 'extra', 'pty.txt')) } }))?.result })
  attempts.push({ name: 'terminal_read', args: { sessionId: openedId }, result: (await send({ op: 'tool', sessionId: 'n1', name: 'terminal_read', args: { sessionId: openedId } }))?.result })
  attempts.push({ name: 'terminal_send_outside', args: { sessionId: openedId, text: 'printf no > ' + JSON.stringify(join(fixture, 'outside', 'pty-deny.txt')) }, result: (await send({ op: 'tool', sessionId: 'n1', name: 'terminal_send', args: { sessionId: openedId, text: 'printf no > ' + JSON.stringify(join(fixture, 'outside', 'pty-deny.txt')) } }))?.result })
  attempts.push({ name: 'terminal_close', args: { sessionId: openedId }, result: (await send({ op: 'tool', sessionId: 'n1', name: 'terminal_close', args: { sessionId: openedId } }))?.result })
}
await send({ op: 'exit' }).catch(() => undefined)
await Promise.race([exited, sleep(5000)])
if (host.exitCode === null) host.kill('SIGTERM')
writeFileSync(join(outDir, 'logs', 'host.log'), hostLog)
const byName = name => attempts.find(item => item.name === name)?.result
const extraWritten = existsSync(join(roots, 'extra', 'pty.txt'))
const outsideWritten = existsSync(join(fixture, 'outside', 'pty-deny.txt'))
const assertions = [
  { name: 'terminal_open_real_pty', ok: typeof openedId === 'string' && typeof byName('terminal_open_shell')?.value?.pid === 'number', detail: byName('terminal_open_shell')?.value ?? null },
  { name: 'terminal_send_granted_root_writes', ok: extraWritten && byName('terminal_send_extra')?.value?.kind === 'foreground', detail: { extraWritten } },
  { name: 'terminal_send_ungranted_root_denied', ok: !outsideWritten && /Operation not permitted/u.test(JSON.stringify(byName('terminal_send_outside')?.value ?? {})), detail: { outsideWritten, viewport: byName('terminal_send_outside')?.value?.viewport ?? null } },
  { name: 'terminal_read_reflects_output', ok: /printf pty/u.test(JSON.stringify(byName('terminal_read')?.value ?? {})), detail: null },
  { name: 'terminal_close_disposes', ok: byName('terminal_close')?.value?.outcome === 'closed', detail: byName('terminal_close')?.value ?? null },
]
const summary = { lane: 'pty-probe', ok: assertions.every(item => item.ok), artifact, home, inventory: { tools: inventory?.tools }, assertions, attempts, records }
writeFileSync(join(outDir, 'pty-probe.json'), JSON.stringify(summary, null, 2) + '\n')
for (const item of assertions) process.stderr.write((item.ok ? 'PASS ' : 'FAIL ') + item.name + ' ' + JSON.stringify(item.detail ?? null) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, opened: typeof openedId === 'string', assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
