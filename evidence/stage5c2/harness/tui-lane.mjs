#!/usr/bin/env node
/**
 * Stage 5C.2 TUI vertical lane.
 *
 * Installs the pinned TUI tarball and the packed candidate into one isolated
 * dsh-tui profile, then drives the real TUI in a real PTY (node-pty +
 * @xterm/headless) through:
 *   1. Settings edit: Desired=Enhanced persists while the running host stays
 *      Native and reports Restart required.
 *   2. Restart: the same edits are read back; /multi-root status agrees.
 *   3. Owner/Follower IPC: the TUI owner grants and revokes; an authenticated
 *      follower observes each revision and is refused a mutation without a
 *      capability.
 *
 * The PTY driver is the Lab SP-28B driver (read-only reference); it is not a
 * production dependency of the artifact.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined }
const tuiTgz = resolve(option('tui-tgz') ?? '')
const artifact = resolve(option('artifact') ?? '')
const outDir = resolve(option('out') ?? '')
const dsh = option('dsh-bin') ?? process.env.DSH_BIN
const tuiSource = resolve(option('tui-source') ?? '')
const driver = resolve(option('driver') ?? '')
for (const [label, value] of [['--tui-tgz', tuiTgz], ['--artifact', artifact], ['--out', outDir], ['--tui-source', tuiSource], ['--driver', driver]]) {
  if (!value || !existsSync(value)) throw new Error(label + ' must exist')
}
if (!dsh) throw new Error('--dsh-bin is required')

const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-tui-')))
const roots = join(home, 'roots')
for (const name of ['primary', 'extra', 'deny']) mkdirSync(join(roots, name), { recursive: true })
rmSync(outDir, { recursive: true, force: true })
mkdirSync(join(outDir, 'logs'), { recursive: true })
const launcher = join(home, 'profiles', 'dsh-tui', 'node_modules', '.bin', 'dsh-tui')
const installed = join(home, 'profiles', 'dsh-tui', 'node_modules', 'dsh-plugin-multi-root-workspace')
const logs = join(outDir, 'logs')

const run = (command, commandArgs, extraEnv = {}) => new Promise((resolvePromise, reject) => {
  const env = { ...process.env, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_BIN: dsh, PATH: dirname(dsh) + ':' + (process.env.PATH ?? ''), ...extraEnv }
  const child = spawn(command, commandArgs, { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject)
  child.on('exit', code => resolvePromise({ code, stdout, stderr }))
})

const tuiInstall = await run(dsh, ['plugin', '--profile', 'dsh-tui', 'add', tuiTgz])
writeFileSync(join(logs, 'tui-add.out'), tuiInstall.stdout + tuiInstall.stderr)
if (tuiInstall.code !== 0) throw new Error('TUI install failed: ' + tuiInstall.stderr)
const artifactInstall = await run(dsh, ['plugin', '--profile', 'dsh-tui', 'add', artifact])
writeFileSync(join(logs, 'artifact-add.out'), artifactInstall.stdout + artifactInstall.stderr)
if (artifactInstall.code !== 0) throw new Error('artifact install failed: ' + artifactInstall.stderr)
if (!existsSync(launcher)) throw new Error('TUI launcher missing: ' + launcher)

const baseEnv = { STAGE5C2_LOG_DIR: logs }
const scenario = (name, actions, extraEnv = {}) => {
  const path = join(outDir, 'scenario-' + name + '.json')
  writeFileSync(path, JSON.stringify({ env: { ...baseEnv, ...extraEnv }, args: [join(roots, 'primary')], actions }, null, 2) + '\n')
  return path
}
const drive = async (name, scriptPath) => {
  const out = join(outDir, name)
  const result = await run(process.execPath, [driver, '--home', home, '--dsh-home', home, '--cwd', join(roots, 'primary'), '--launcher', launcher, '--out', out, '--script', scriptPath], {
    SP28B_DSH_INSTALL: resolve(option('dsh-install') ?? dirname(dirname(dsh))),
    SP28B_TUI_SOURCE: tuiSource,
  })
  writeFileSync(join(logs, name + '.log'), result.stdout + result.stderr)
  const resultPath = join(out, 'result.json')
  if (!existsSync(resultPath)) throw new Error(name + ' produced no result.json: ' + result.stderr)
  const parsed = JSON.parse(readFileSync(resultPath, 'utf8'))
  return { parsed, exitCode: result.code, out }
}

const openSettings = [
  { type: 'sleep', ms: 3000 },
  { type: 'send', data: '/settings' },
  { type: 'sleep', ms: 1200 },
  { type: 'send', data: '\r' },
  { type: 'sleep', ms: 3500 },
  { type: 'tabUntil', name: 'section_reached', regex: 'Desired mode', maxTabs: 4, settleMs: 900 },
]
const editScenario = scenario('edit', [
  ...openSettings,
  { type: 'downUntil', name: 'desired_focus', regex: 'Desired mode', maxDowns: 6, settleMs: 300 },
  { type: 'cycleSelect', name: 'edit_desired_enhanced', arrow: 'right', regex: 'Enhanced', settleMs: 2000 },
  { type: 'snapshot', name: 'after-edit' },
  { type: 'expect', name: 'desired_enhanced_visible', regex: 'Desired mode[^|]{0,200}Enhanced' },
  { type: 'expect', name: 'effective_native_visible', regex: 'Effective mode[^|]{0,200}native' },
  { type: 'expect', name: 'pending_true_visible', regex: 'Restart required' },
  { type: 'key', name: 'esc' },
  { type: 'sleep', ms: 900 },
  { type: 'quit' },
])
const verifyScenario = scenario('verify', [
  ...openSettings,
  { type: 'snapshot', name: 'settings-after-restart' },
  { type: 'expect', name: 'desired_persisted_enhanced', regex: 'Desired mode[^|]{0,200}Enhanced' },
  { type: 'expect', name: 'effective_native_after_restart', regex: 'Effective mode[^|]{0,200}native' },
  { type: 'expect', name: 'pending_visible_after_restart', regex: 'Restart required' },
  { type: 'key', name: 'esc' },
  { type: 'sleep', ms: 900 },
  { type: 'clear' },
  { type: 'send', data: '/multi-root status' },
  { type: 'sleep', ms: 1500 },
  { type: 'send', data: '\r' },
  { type: 'sleep', ms: 2500 },
  { type: 'snapshot', name: 'command-status' },
  { type: 'expect', name: 'core_desired_enhanced', regex: '"desiredMode":"enhanced"' },
  { type: 'expect', name: 'core_effective_native', regex: '"effectiveMode":"native"' },
  { type: 'expect', name: 'core_pending_true', regex: '"pendingRestart":true' },
  { type: 'quit' },
])
const followerScenario = scenario('follower', [
  { type: 'sleep', ms: 6000 },
  { type: 'key', name: 'esc' },
  { type: 'sleep', ms: 1200 },
  { type: 'key', name: 'esc' },
  { type: 'sleep', ms: 1200 },
  { type: 'expect', name: 'prompt_ready', regex: 'Say something|❯' },
  { type: 'exec', name: 'follower_before', command: process.execPath, args: [join(HERE, 'follower-probe.mjs'), '{{dshHome}}', 'dsh-tui', installed], env: { DSH_MULTI_ROOT_TEST_ALLOW_RESTRICTED: '1' }, expect: '"attached":true.*"followerMutationWithoutCapability":"capability-required"' },
  { type: 'send', data: '/multi-root grant ' + join(roots, 'extra') + ' inherit' },
  { type: 'sleep', ms: 1500 },
  { type: 'send', data: '\r' },
  { type: 'sleep', ms: 2500 },
  { type: 'expect', name: 'grant_success', regex: 'granted|revision' },
  { type: 'exec', name: 'follower_after_grant', command: process.execPath, args: [join(HERE, 'follower-probe.mjs'), '{{dshHome}}', 'dsh-tui', installed], env: { DSH_MULTI_ROOT_TEST_ALLOW_RESTRICTED: '1' }, expect: '"grants":\\["mr-' },
  { type: 'clear' },
  { type: 'send', data: '/multi-root status' },
  { type: 'sleep', ms: 1500 },
  { type: 'send', data: '\r' },
  { type: 'sleep', ms: 2000 },
  { type: 'expect', name: 'tui_status_stores_inherit', regex: '"access":"inherit"' },
  { type: 'send', data: '/multi-root revoke ' + join(roots, 'extra') },
  { type: 'sleep', ms: 1500 },
  { type: 'send', data: '\r' },
  { type: 'sleep', ms: 2500 },
  { type: 'expect', name: 'revoke_success', regex: 'revoked|revision' },
  { type: 'exec', name: 'follower_after_revoke', command: process.execPath, args: [join(HERE, 'follower-probe.mjs'), '{{dshHome}}', 'dsh-tui', installed], env: { DSH_MULTI_ROOT_TEST_ALLOW_RESTRICTED: '1' }, expect: '"grants":\\[\\]' },
  { type: 'quit' },
], { DSH_MULTI_ROOT_TEST_ALLOW_RESTRICTED: '1' })

const editRun = await drive('tui-edit', editScenario)
const verifyRun = await drive('tui-verify', verifyScenario)
const followerRun = await drive('tui-follower', followerScenario)

const assertions = []
for (const [phase, runResult] of [['edit', editRun], ['verify', verifyRun], ['follower', followerRun]]) {
  for (const item of runResult.parsed.assertions ?? []) assertions.push({ phase, ...item })
}
const expect = (name, condition, detail) => {
  assertions.push({ phase: 'lane', name, ok: condition === true, detail })
  process.stderr.write((condition === true ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n')
}
expect('settings_edit_ok', editRun.parsed.ok === true && editRun.exitCode === 0, { exitCode: editRun.exitCode })
expect('settings_restart_ok', verifyRun.parsed.ok === true && verifyRun.exitCode === 0, { exitCode: verifyRun.exitCode })
expect('follower_ok', followerRun.parsed.ok === true && followerRun.exitCode === 0, { exitCode: followerRun.exitCode })

const settingsResult = {
  launcher,
  cwd: join(roots, 'primary'),
  environment: { platform: process.platform, arch: process.arch, node: process.version, home, tuiTgz, artifact },
  edit: editRun.parsed,
  verify: verifyRun.parsed,
  assertions: assertions.filter(item => item.phase !== 'follower'),
  ok: assertions.filter(item => item.phase !== 'follower').every(item => item.ok),
}
const followerResult = {
  launcher,
  environment: { platform: process.platform, arch: process.arch, node: process.version, home, tuiTgz, artifact },
  follower: followerRun.parsed,
  assertions: assertions.filter(item => item.phase === 'follower'),
  ok: followerRun.parsed.ok === true && followerRun.exitCode === 0,
}
writeFileSync(join(outDir, 'tui-settings-result.json'), JSON.stringify(settingsResult, null, 2) + '\n')
writeFileSync(join(outDir, 'tui-follower-result.json'), JSON.stringify(followerResult, null, 2) + '\n')
writeFileSync(join(outDir, 'tui-lane-summary.json'), JSON.stringify({ ok: assertions.every(item => item.ok), assertions }, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: assertions.every(item => item.ok), assertions: assertions.length }) + '\n')
process.exitCode = assertions.every(item => item.ok) ? 0 : 1
