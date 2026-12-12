#!/usr/bin/env node
/** SG-02 cross-Workspace primary isolation through real write tools. */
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
const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-workspace-')))
chmodSync(home, 0o700)
const fixture = join(outDir, 'fixture')
rmSync(fixture, { recursive: true, force: true })
const roots = join(fixture, 'roots'); mkdirSync(join(roots, 'a'), { recursive: true }); mkdirSync(join(roots, 'b'), { recursive: true })
const control = join(fixture, 'control'); mkdirSync(join(control, 'commands'), { recursive: true }); mkdirSync(join(control, 'results'), { recursive: true })
rmSync(join(outDir, 'logs'), { recursive: true, force: true }); mkdirSync(join(outDir, 'logs'), { recursive: true })
const env = { ...process.env, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_BIN: dsh, STAGE5C2_CONTROL_DIR: control, STAGE5C2_LOG_DIR: join(outDir, 'logs') }
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
const run = (command, commandArgs) => new Promise((resolvePromise, reject) => {
  const child = spawn(command, commandArgs, { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''; let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk }); child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject); child.on('exit', code => resolvePromise({ code, stdout, stderr }))
})
const install = await run(dsh, ['plugin', '--profile', 'p', 'add', artifact])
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
const tool = async (sessionId, name, toolArgs) => (await send({ op: 'tool', sessionId, name, args: toolArgs })).result
const mgmt = async (mgmtOp, mgmtArgs) => (await send({ op: 'mgmt', mgmtOp, args: mgmtArgs })).result
const assertions = []
const expect = (name, condition, detail) => { assertions.push({ name, ok: condition === true, detail }); process.stderr.write((condition === true ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n') }
const host = spawn(process.execPath, [join(HERE, 'run-host.mjs'), '--home', home, '--profile', 'p', '--control', control, '--dsh-bin', dsh], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
let hostLog = ''; host.stdout.on('data', chunk => { hostLog += chunk }); host.stderr.on('data', chunk => { hostLog += chunk })
for (let attempt = 0; attempt < 300 && !existsSync(join(control, 'ready.json')); attempt += 1) await sleep(200)
if (!existsSync(join(control, 'ready.json'))) throw new Error('host not ready: ' + hostLog)
await send({ op: 'agent-create', sessionId: 'n1', cwd: join(roots, 'a') })
await send({ op: 'agent-create', sessionId: 'n2', cwd: join(roots, 'b') })
const write = async (sessionId, root, name) => await tool(sessionId, 'write', { file_path: join(roots, root, name), content: 'x' })
const a1 = await write('n1', 'a', 'n1-a.txt')
const b1 = await write('n1', 'b', 'n1-b-pregrant.txt')
expect('workspace_a_reads_own_primary', a1?.isError === false, { code: a1?.code })
expect('workspace_a_cannot_write_foreign_primary', b1?.isError === true && b1?.code === 'FS_SANDBOX_DENIED', { code: b1?.code })
const b2 = await write('n2', 'b', 'n2-b.txt')
const a2 = await write('n2', 'a', 'n2-a-pregrant.txt')
expect('workspace_b_reads_own_primary', b2?.isError === false, { code: b2?.code })
expect('workspace_b_cannot_write_foreign_primary', a2?.isError === true && a2?.code === 'FS_SANDBOX_DENIED', { code: a2?.code })
const ro = await mgmt('grant', { path: join(roots, 'b'), access: 'read-only' })
expect('foreign_primary_read_only_grant_committed', ro?.ok === true, ro?.result)
const b1ro = await write('n1', 'b', 'n1-b-readonly.txt')
expect('read_only_grant_still_denies_write', b1ro?.isError === true && b1ro?.code === 'FS_SANDBOX_DENIED', { code: b1ro?.code })
const a1again = await write('n1', 'a', 'n1-a-again.txt')
expect('workspace_a_primary_still_allowed', a1again?.isError === false, { code: a1again?.code })
const revoke = await mgmt('revoke', { path: join(roots, 'b') })
expect('read_only_grant_revoked', revoke?.ok === true, revoke?.result)
const b2again = await write('n2', 'b', 'n2-b-again.txt')
expect('workspace_b_primary_still_allowed_after_revoke', b2again?.isError === false, { code: b2again?.code })
await send({ op: 'exit' }).catch(() => undefined)
await Promise.race([new Promise(resolvePromise => host.on('exit', resolvePromise)), sleep(5000)])
if (host.exitCode === null) host.kill('SIGTERM')
writeFileSync(join(outDir, 'logs', 'host.log'), hostLog)
const summary = { lane: 'workspace-isolation', ok: assertions.every(item => item.ok), artifact: { path: artifact, sha256: (await import('node:crypto')).createHash('sha256').update(readFileSync(artifact)).digest('hex') }, environment: { platform: process.platform, arch: process.arch, node: process.version, dsh, home }, assertions }
writeFileSync(join(outDir, 'workspace-summary.json'), JSON.stringify(summary, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
