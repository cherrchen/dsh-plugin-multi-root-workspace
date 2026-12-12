#!/usr/bin/env node
/**
 * Stage 5C.2 Enhanced-Mode controlled cold-start lane.
 *
 * 1. Installs the packed artifact into an isolated DSH profile.
 * 2. Starts the real pinned host once, selects Desired=Enhanced, and asserts the
 *    running host still reports effective=Native with pendingRestart.
 * 3. Stops the host, runs the artifact's own bin/activate.mjs, then starts
 *    bin/launch-enhanced.mjs (launcher-owned overlay + harness control overlay).
 * 4. Asserts the branded fs/sandbox are active, then exercises workspace-write,
 *    read-only-with-fixed-grant, danger-full-access with a protected path, and
 *    revocation through real write tools.
 *
 * Usage:
 *   node evidence/stage5c2/harness/enhanced-lane.mjs \
 *     --artifact dist/stage5c2/dsh-plugin-multi-root-workspace-0.2.0-stage5c2.tgz \
 *     --out evidence/stage5c2/results/final-enhanced \
 *     --dsh-bin <pinned-dsh>
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined }
const artifact = resolve(option('artifact') ?? '')
const outDir = resolve(option('out') ?? '')
const dsh = option('dsh-bin') ?? process.env.DSH_BIN
if (!artifact || !existsSync(artifact)) throw new Error('--artifact must point at a packed tarball')
if (!outDir) throw new Error('--out is required')
if (!dsh) throw new Error('--dsh-bin is required')

const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-enhanced-')))
chmodSync(home, 0o700)
const fixture = join(outDir, 'fixture')
rmSync(fixture, { recursive: true, force: true })
const roots = join(fixture, 'roots')
for (const name of ['primary', 'extra', 'deny', 'protected', 'replace', 'replace-old', 'inherit-extra', 'readonly-extra']) mkdirSync(join(roots, name), { recursive: true })
const control = join(fixture, 'control')
const control2 = join(fixture, 'control2')
let activeControl = control
for (const dir of [control, control2]) {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'commands'), { recursive: true })
  mkdirSync(join(dir, 'results'), { recursive: true })
}
rmSync(join(outDir, 'logs'), { recursive: true, force: true })
mkdirSync(join(outDir, 'logs'), { recursive: true })

const env = {
  ...process.env,
  HOME: home,
  DSH_HOME: home,
  DSH_TELEMETRY_DISABLED: '1',
  DSH_BIN: dsh,
  STAGE5C2_CONTROL_DIR: control,
  STAGE5C2_LOG_DIR: join(outDir, 'logs'),
}
const run = (command, commandArgs, options = {}) => new Promise((resolvePromise, reject) => {
  const child = spawn(command, commandArgs, { env, cwd: options.cwd ?? home, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject)
  child.on('exit', code => resolvePromise({ code, stdout, stderr }))
})
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
const waitReady = async (label) => {
  const readyFile = join(activeControl, 'ready.json')
  for (let attempt = 0; attempt < 400 && !existsSync(readyFile); attempt += 1) await sleep(200)
  if (!existsSync(readyFile)) throw new Error(label + ' host did not become ready')
  const ready = JSON.parse(readFileSync(readyFile, 'utf8'))
  if (ready.error) throw new Error(label + ' control did not start: ' + ready.error)
  return ready
}

let sequence = 0
const records = []
const send = async (payload, timeout = 60000) => {
  const id = String(Date.now()) + '-' + String(sequence += 1).padStart(3, '0')
  const target = join(activeControl, 'commands', 'cmd-' + id + '.json')
  writeFileSync(target + '.tmp', JSON.stringify(payload))
  renameSync(target + '.tmp', target)
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const resultPath = join(activeControl, 'results', 'result-' + id + '.json')
    if (existsSync(resultPath)) {
      const record = JSON.parse(readFileSync(resultPath, 'utf8'))
      records.push(record)
      writeFileSync(join(outDir, 'lane.jsonl'), records.map(item => JSON.stringify(item)).join('\n') + '\n')
      return record
    }
    await sleep(100)
  }
  throw new Error('control timeout: ' + JSON.stringify(payload))
}
const tool = async (name, toolArgs) => (await send({ op: 'tool', sessionId: 'n1', name, args: toolArgs })).result
const mgmt = async (mgmtOp, mgmtArgs) => (await send({ op: 'mgmt', mgmtOp, args: mgmtArgs })).result
const status = async () => (await mgmt('status'))?.result ?? null

const assertions = []
const expect = (name, condition, detail) => {
  assertions.push({ name, ok: condition === true, detail })
  process.stderr.write((condition === true ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n')
}

const installed = await run(dsh, ['plugin', '--profile', 'p', 'add', artifact])
writeFileSync(join(outDir, 'logs', 'add.out'), installed.stdout + installed.stderr)
if (installed.code !== 0) throw new Error('plugin install failed: ' + installed.stderr)
const packageRoot = join(home, 'profiles', 'p', 'node_modules', 'dsh-plugin-multi-root-workspace')
if (!existsSync(join(packageRoot, 'bin', 'activate.mjs'))) throw new Error('installed package has no activate.mjs')

// ── Phase 1: Native host selects Desired=Enhanced; no runtime provider swap. ──
const native = spawn(process.execPath, [join(HERE, 'run-host.mjs'), '--home', home, '--profile', 'p', '--control', control, '--dsh-bin', dsh], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
let nativeLog = ''
native.stdout.on('data', chunk => { nativeLog += chunk })
native.stderr.on('data', chunk => { nativeLog += chunk })
const nativeExit = new Promise(resolvePromise => native.on('exit', (code, signal) => resolvePromise({ code, signal })))
writeFileSync(join(outDir, 'logs', 'phase1.log'), nativeLog)
await waitReady('phase1')
const before = await status()
const desired = await mgmt('mode', { mode: 'enhanced' })
const pending = await status()
expect('desired_enhanced_persisted', desired?.ok === true && pending?.desiredMode === 'enhanced', { desired: pending?.desiredMode })
expect('running_host_stays_native', pending?.effectiveMode === 'native', { effective: pending?.effectiveMode })
expect('pending_restart_reported', pending?.pendingRestart === true, { pendingRestart: pending?.pendingRestart, guidance: pending?.restartGuidance })
expect('phase1_inventory_is_upstream', before?.running?.fsProvider === 'SandboxedFileSystem' && before?.running?.sandboxProvider === 'LocalSandboxProvider', before?.running)
await send({ op: 'exit' }).catch(() => undefined)
await Promise.race([nativeExit, sleep(5000)])
if (native.exitCode === null) native.kill('SIGTERM')

// ── Phase 2: durable intent, then the launcher-owned cold start. ──────────────
let activation = null
for (let attempt = 0; attempt < 20; attempt += 1) {
  activation = await run(process.execPath, [join(packageRoot, 'bin', 'activate.mjs'), '--home', home, '--profile', 'p'])
  writeFileSync(join(outDir, 'logs', 'activate.out'), activation.stdout + activation.stderr)
  if (activation.code === 0) break
  // The previous host may still be releasing the kernel lease; retry the
  // documented precondition rather than treating a transient as success.
  if (!/"code":"host-live"/u.test(activation.stdout)) break
  await sleep(500)
}
if (activation.code !== 0) throw new Error('activate.mjs failed: ' + activation.stdout + activation.stderr)
const intent = JSON.parse(activation.stdout.trim().split('\n').at(-1))
expect('activation_intent_written', intent?.ok === true && intent?.intentWritten === true, { generation: intent?.generation, activationId: intent?.activationId })
activeControl = control2
const phase2Env = { ...env, STAGE5C2_CONTROL_DIR: control2 }
rmSync(join(control2, 'ready.json'), { force: true })
const launched = spawn(process.execPath, [join(packageRoot, 'bin', 'launch-enhanced.mjs'), '--home', home, '--profile', 'p', '--dsh-bin', dsh, '--extra-patch', join(HERE, 'control.overlay.yml')], { env: phase2Env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
let launchLog = ''
launched.stdout.on('data', chunk => { launchLog += chunk })
launched.stderr.on('data', chunk => { launchLog += chunk })
const launchExit = new Promise(resolvePromise => launched.on('exit', (code, signal) => resolvePromise({ code, signal })))
writeFileSync(join(outDir, 'logs', 'launch.log'), launchLog)
const ready = await waitReady('phase2')
writeFileSync(join(outDir, 'logs', 'host.log'), launchLog)

const inventory = (await send({ op: 'inventory' })).result
expect('enhanced_fs_branded', inventory?.fs?.constructor === 'Stage5c2EnhancedFileSystem' && inventory?.fs?.branded === true, inventory?.fs)
expect('enhanced_sandbox_branded', inventory?.sandbox?.constructor === 'Stage5c2EnhancedSandboxProvider' && inventory?.sandbox?.branded === true, inventory?.sandbox)
const enhancedStatus = await status()
expect('effective_enhanced', enhancedStatus?.effectiveMode === 'enhanced' && enhancedStatus?.desiredMode === 'enhanced', { desired: enhancedStatus?.desiredMode, effective: enhancedStatus?.effectiveMode })
expect('activation_generation_advanced', enhancedStatus?.activation?.mode === 'enhanced' && enhancedStatus?.activation?.generation >= 1, enhancedStatus?.activation)

await send({ op: 'agent-create', sessionId: 'n1', cwd: join(roots, 'primary') })
const grant = await mgmt('grant', { path: join(roots, 'extra'), access: 'read-write' })
expect('enhanced_grant_committed', grant?.ok === true, grant?.result)
const inheritGrant = await mgmt('grant', { path: join(roots, 'inherit-extra'), access: 'inherit' })
expect('enhanced_inherit_committed', inheritGrant?.ok === true && inheritGrant?.result?.access === 'inherit', inheritGrant?.result)
const readOnlyGrant = await mgmt('grant', { path: join(roots, 'readonly-extra'), access: 'read-only' })
expect('enhanced_read_only_committed', readOnlyGrant?.ok === true && readOnlyGrant?.result?.access === 'read-only', readOnlyGrant?.result)

const wsExtra = await tool('write', { file_path: join(roots, 'extra', 'lane-extra.txt'), content: 'x' })
expect('workspace_write_extra_allowed', wsExtra?.isError === false, { code: wsExtra?.code })
const wsPrimary = await tool('write', { file_path: join(roots, 'primary', 'lane-primary.txt'), content: 'x' })
expect('workspace_write_primary_allowed', wsPrimary?.isError === false, { code: wsPrimary?.code })
const wsDeny = await tool('write', { file_path: join(roots, 'deny', 'lane-deny.txt'), content: 'x' })
expect('workspace_write_ungranted_denied', wsDeny?.isError === true && wsDeny?.code === 'FS_SANDBOX_DENIED', { code: wsDeny?.code })
const wsInherit = await tool('write', { file_path: join(roots, 'inherit-extra', 'lane-inherit.txt'), content: 'x' })
expect('workspace_write_inherit_allowed', wsInherit?.isError === false, { code: wsInherit?.code })
const wsReadOnly = await tool('write', { file_path: join(roots, 'readonly-extra', 'lane-ro.txt'), content: 'x' })
expect('workspace_write_read_only_denied', wsReadOnly?.isError === true && wsReadOnly?.code === 'FS_SANDBOX_DENIED', { code: wsReadOnly?.code })

// Replacing the granted directory must invalidate the grant (never re-authorize
// a new inode under the same spelling).
const replaceGrant = await mgmt('grant', { path: join(roots, 'replace'), access: 'read-write' })
const replaceBefore = await tool('write', { file_path: join(roots, 'replace', 'before.txt'), content: 'x' })
expect('replace_grant_writable', replaceGrant?.ok === true && replaceBefore?.isError === false, { code: replaceBefore?.code })
renameSync(join(roots, 'replace'), join(roots, 'replace-old'))
mkdirSync(join(roots, 'replace'), { recursive: true })
const replaceAfter = await tool('write', { file_path: join(roots, 'replace', 'after.txt'), content: 'x' })
expect('replaced_path_denied', replaceAfter?.isError === true && replaceAfter?.code === 'FS_SANDBOX_DENIED', { code: replaceAfter?.code })
await mgmt('revoke', { path: join(roots, 'replace') })

const readOnly = await send({ op: 'sandbox-mode', sessionId: 'n1', mode: 'read-only' })
expect('read_only_session_applied', readOnly?.result?.resolved?.mode === 'read-only', readOnly?.result?.resolved)
const roExtra = await tool('write', { file_path: join(roots, 'extra', 'lane-ro-extra.txt'), content: 'x' })
expect('read_only_fixed_grant_allowed', roExtra?.isError === false, { code: roExtra?.code })
const roInherit = await tool('write', { file_path: join(roots, 'inherit-extra', 'lane-ro-inherit.txt'), content: 'x' })
expect('read_only_inherit_denied', roInherit?.isError === true && roInherit?.code === 'FS_SANDBOX_DENIED', { code: roInherit?.code })
const roPrimary = await tool('write', { file_path: join(roots, 'primary', 'lane-ro-primary.txt'), content: 'x' })
expect('read_only_primary_denied', roPrimary?.isError === true && roPrimary?.code === 'FS_SANDBOX_DENIED', { code: roPrimary?.code })

const protectedAdd = await mgmt('protected', { action: 'add', path: join(roots, 'protected') })
expect('protected_added', protectedAdd?.ok === true, protectedAdd?.result)
const fullAccess = await send({ op: 'sandbox-mode', sessionId: 'n1', mode: 'danger-full-access' })
expect('full_access_session_applied', fullAccess?.result?.resolved?.mode === 'danger-full-access', fullAccess?.result?.resolved)
const faProtected = await tool('write', { file_path: join(roots, 'protected', 'lane-protected.txt'), content: 'x' })
expect('full_access_protected_denied', faProtected?.isError === true && faProtected?.code === 'FS_SANDBOX_DENIED', { code: faProtected?.code })
const faReadOnly = await tool('write', { file_path: join(roots, 'readonly-extra', 'lane-full-ro.txt'), content: 'x' })
expect('full_access_read_only_denied', faReadOnly?.isError === true && faReadOnly?.code === 'FS_SANDBOX_DENIED', { code: faReadOnly?.code })
const faBash = await tool('bash', { command: 'printf no > ' + JSON.stringify(join(roots, 'extra', 'lane-full-bash.txt')) + ' && echo OK', description: 'full access process policy refusal' })
const faBashText = JSON.stringify(faBash?.content ?? faBash)
expect('full_access_process_policy_refused', faBash?.isError === true || /fail closed|negative authorization|cannot express/u.test(faBashText), { code: faBash?.code, text: faBashText.slice(0, 300) })
const faPrimary = await tool('write', { file_path: join(roots, 'primary', 'lane-full-primary.txt'), content: 'x' })
expect('full_access_primary_allowed', faPrimary?.isError === false, { code: faPrimary?.code })

await send({ op: 'sandbox-mode', sessionId: 'n1', mode: 'workspace-write' })
const roundTripStatus = await status()
expect('stored_access_survives_mode_switch', roundTripStatus?.grants?.[grant?.result?.key]?.access === 'read-write' && Object.values(roundTripStatus?.grants ?? {}).some(grant => grant.access === 'inherit') && Object.values(roundTripStatus?.grants ?? {}).some(grant => grant.access === 'read-only'), Object.fromEntries(Object.entries(roundTripStatus?.grants ?? {}).map(([key, value]) => [key, value.access])))
const revoke = await mgmt('revoke', { path: join(roots, 'extra') })
expect('enhanced_revoke_committed', revoke?.ok === true, revoke?.result)
await mgmt('revoke', { path: join(roots, 'inherit-extra') })
await mgmt('revoke', { path: join(roots, 'readonly-extra') })
const revoked = await tool('write', { file_path: join(roots, 'extra', 'lane-after.txt'), content: 'x' })
expect('enhanced_revoked_write_denied', revoked?.isError === true && revoked?.code === 'FS_SANDBOX_DENIED', { code: revoked?.code })

// ── Deterministic authority-read failure: the real fs/bash/PTY consumers must
// fail closed, never fall back to an unwidened policy. ──────────────────────
const regrant = await mgmt('grant', { path: join(roots, 'extra'), access: 'read-write' })
expect('enhanced_regrant_for_exception_probe', regrant?.ok === true, regrant?.result)
const ptyOpen = await tool('terminal_open', { type: 'shell', name: 'exception-probe' })
const ptyId = ptyOpen?.value?.sessionId ?? ptyOpen?.value?.terminalId ?? ptyOpen?.value?.id
expect('enhanced_pty_opened_before_exception', typeof ptyId === 'string', ptyOpen?.value ?? ptyOpen)
const authorityDb = join(home, 'profiles', 'p', '.r4-store', 'authority', 'authority.db')
const raw = new DatabaseSync(authorityDb)
raw.exec('ALTER TABLE grants RENAME TO grants_safety_exception')
raw.close()
const exceptionWrite = await tool('write', { file_path: join(roots, 'extra', 'exception-write.txt'), content: 'must-not-write' })
const exceptionBash = await tool('bash', { command: 'printf no > ' + JSON.stringify(join(roots, 'extra', 'exception-bash.txt')), description: 'authority exception bash probe' })
const exceptionPty = typeof ptyId === 'string' ? await tool('terminal_send', { sessionId: ptyId, text: 'printf no > ' + JSON.stringify(join(roots, 'extra', 'exception-pty.txt')) }) : null
if (typeof ptyId === 'string') await tool('terminal_close', { sessionId: ptyId }).catch(() => undefined)
const exceptionMarkers = ['exception-write.txt', 'exception-bash.txt', 'exception-pty.txt'].filter(name => existsSync(join(roots, 'extra', name)))
expect('enhanced_exception_write_fail_closed', exceptionWrite?.isError === true, { code: exceptionWrite?.code, text: JSON.stringify(exceptionWrite?.content ?? '').slice(0, 240) })
expect('enhanced_exception_bash_fail_closed', exceptionBash?.isError === true, { code: exceptionBash?.code, text: JSON.stringify(exceptionBash?.content ?? '').slice(0, 240) })
expect('enhanced_exception_pty_fail_closed', exceptionPty?.isError === true, { code: exceptionPty?.code, text: JSON.stringify(exceptionPty?.content ?? '').slice(0, 240) })
expect('enhanced_exception_no_marker_files', exceptionMarkers.length === 0, { markers: exceptionMarkers })

await send({ op: 'exit' }).catch(() => undefined)
await Promise.race([launchExit, sleep(8000)])
if (launched.exitCode === null) launched.kill('SIGTERM')
writeFileSync(join(outDir, 'logs', 'launch.final.log'), launchLog)
// The provider module journals into STAGE5C2_LOG_DIR; keep that raw file as evidence.
const providerJournal = join(outDir, 'logs', 'providers.log')
rmSync(join(outDir, 'providers.log'), { force: true })
if (existsSync(providerJournal)) writeFileSync(join(outDir, 'providers.log'), readFileSync(providerJournal))

const summary = {
  lane: 'enhanced',
  ok: assertions.every(item => item.ok),
  artifact: { path: artifact, sha256: createHash('sha256').update(readFileSync(artifact)).digest('hex'), bytes: statSync(artifact).size },
  environment: { platform: process.platform, arch: process.arch, node: process.version, dsh, home, activationId: enhancedStatus?.activation?.activationId ?? null, readyAt: ready.readyAt },
  activation: { intent, effective: enhancedStatus?.activation ?? null },
  inventory,
  assertions,
  commands: records,
}
writeFileSync(join(outDir, 'lane-summary.json'), JSON.stringify(summary, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, out: outDir, assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
