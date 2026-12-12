#!/usr/bin/env node
/**
 * Stage 5C.2 live-owner takeover lane.
 *
 * Starts two real pinned DSH hosts on one Profile: the first becomes the Core
 * owner, the second attaches as a follower through the Strict IPC socket. The
 * owner is killed with SIGKILL; the follower must promote itself, keep the same
 * Store identity/revision, and continue serving authorization decisions.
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
if (!artifact || !existsSync(artifact)) throw new Error('--artifact is required')
if (!outDir) throw new Error('--out is required')
if (!dsh) throw new Error('--dsh-bin is required')

const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-takeover-')))
chmodSync(home, 0o700)
const fixture = join(outDir, 'fixture')
rmSync(fixture, { recursive: true, force: true })
const roots = join(fixture, 'roots')
for (const name of ['primary', 'extra']) mkdirSync(join(roots, name), { recursive: true })
rmSync(join(outDir, 'logs'), { recursive: true, force: true })
mkdirSync(join(outDir, 'logs'), { recursive: true })
const env = { ...process.env, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_BIN: dsh }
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

let sequence = 0
const startHost = async (label, options = {}) => {
  const control = join(fixture, 'control-' + label)
  mkdirSync(join(control, 'commands'), { recursive: true })
  mkdirSync(join(control, 'results'), { recursive: true })
  const childEnv = { ...env, STAGE5C2_CONTROL_DIR: control, STAGE5C2_LOG_DIR: join(outDir, 'logs'), ...(options.barrier ? { STAGE5C2_TEST_TAKEOVER_BARRIER: options.barrier } : {}) }
  const child = spawn(process.execPath, [join(HERE, 'run-host.mjs'), '--home', home, '--profile', 'p', '--control', control, '--dsh-bin', dsh], { env: childEnv, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  child.stdout.on('data', chunk => { log += chunk })
  child.stderr.on('data', chunk => { log += chunk })
  const exited = new Promise(resolvePromise => child.on('exit', (code, signal) => resolvePromise({ code, signal })))
  const readyFile = join(control, 'ready.json')
  for (let attempt = 0; attempt < 300 && !existsSync(readyFile); attempt += 1) await sleep(200)
  if (!existsSync(readyFile)) throw new Error(label + ' not ready: ' + log)
  const ready = JSON.parse(readFileSync(readyFile, 'utf8'))
  const send = async (payload, timeout = 30000) => {
    const id = String(Date.now()) + '-' + String(sequence += 1).padStart(3, '0')
    const target = join(control, 'commands', 'cmd-' + id + '.json')
    writeFileSync(target + '.tmp', JSON.stringify(payload))
    renameSync(target + '.tmp', target)
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const resultPath = join(control, 'results', 'result-' + id + '.json')
      if (existsSync(resultPath)) return JSON.parse(readFileSync(resultPath, 'utf8'))
      await sleep(100)
    }
    throw new Error('control timeout: ' + JSON.stringify(payload))
  }
  return { ready, send, exited, child, log: () => log }
}
const statusOf = async host => (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
const waitFor = async (fn, label, timeout = 20000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await fn()
    if (value !== undefined && value !== null && value !== false) return value
    await sleep(200)
  }
  throw new Error('timeout waiting for ' + label)
}

const assertions = []
const expect = (name, condition, detail) => {
  assertions.push({ name, ok: condition === true, detail })
  process.stderr.write((condition === true ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n')
}

const owner = await startHost('owner')
const ownerStatus = await statusOf(owner)
expect('first_host_is_owner', ownerStatus?.result?.running?.role === 'owner' && ownerStatus?.result?.status === 'ready', ownerStatus?.result?.running)
const storeId = ownerStatus?.result?.running?.storeId

const barrier = join(fixture, 'takeover-barrier')
const follower = await startHost('follower', { barrier })
const followerBefore = await waitFor(async () => {
  const value = await statusOf(follower)
  return value?.result?.running?.role === 'follower' ? value : undefined
}, 'follower attach')
expect('second_host_is_follower', followerBefore?.result?.running?.role === 'follower', followerBefore?.result?.running)
expect('follower_same_store', followerBefore?.result?.running?.storeId === storeId, { owner: storeId, follower: followerBefore?.result?.running?.storeId })
const generationBefore = followerBefore?.result?.running?.authorityGeneration

await follower.send({ op: 'agent-create', sessionId: 'n1', cwd: join(roots, 'primary') })
const beforeGrant = (await follower.send({ op: 'tool', sessionId: 'n1', name: 'write', args: { file_path: join(roots, 'extra', 'before.txt'), content: 'x' } })).result
expect('follower_without_grant_denied', beforeGrant?.isError === true && beforeGrant?.code === 'FS_SANDBOX_DENIED', { code: beforeGrant?.code })
const ownerGrant = (await owner.send({ op: 'mgmt', mgmtOp: 'grant', args: { path: join(roots, 'extra'), access: 'inherit' } })).result
expect('owner_grant_committed', ownerGrant?.ok === true, ownerGrant?.result)
await waitFor(async () => { const value = await statusOf(follower); return Object.keys(value?.result?.grants ?? {}).length === 1 ? value : undefined }, 'follower sees grant')
const followerAllow = (await follower.send({ op: 'tool', sessionId: 'n1', name: 'write', args: { file_path: join(roots, 'extra', 'allowed.txt'), content: 'x' } })).result
expect('follower_inherit_native_writable', followerAllow?.isError === false, { code: followerAllow?.code })
const ownerRevoke = (await owner.send({ op: 'mgmt', mgmtOp: 'revoke', args: { path: join(roots, 'extra') } })).result
expect('owner_revoke_committed', ownerRevoke?.ok === true, ownerRevoke?.result)
const immediateDenied = (await follower.send({ op: 'tool', sessionId: 'n1', name: 'write', args: { file_path: join(roots, 'extra', 'immediate.txt'), content: 'x' } })).result
expect('follower_revoke_propagates_before_stale_write', immediateDenied?.isError === true && immediateDenied?.code === 'FS_SANDBOX_DENIED', { code: immediateDenied?.code })
const ownerGrantAgain = (await owner.send({ op: 'mgmt', mgmtOp: 'grant', args: { path: join(roots, 'extra'), access: 'read-write' } })).result
expect('owner_grant_again_committed', ownerGrantAgain?.ok === true, ownerGrantAgain?.result)
await waitFor(async () => { const value = await statusOf(follower); return Object.keys(value?.result?.grants ?? {}).length === 1 ? value : undefined }, 'follower sees re-grant')
const followerAllowAgain = (await follower.send({ op: 'tool', sessionId: 'n1', name: 'write', args: { file_path: join(roots, 'extra', 'allowed-again.txt'), content: 'x' } })).result
expect('follower_regrant_writable', followerAllowAgain?.isError === false, { code: followerAllowAgain?.code })

process.kill(owner.ready.pid, 'SIGKILL')
await Promise.race([owner.exited, sleep(5000)])
let barrierHeld = false
for (let attempt = 0; attempt < 300 && !barrierHeld; attempt += 1) { barrierHeld = existsSync(join(barrier, 'ready.json')); if (!barrierHeld) await sleep(50) }
expect('takeover_barrier_held_before_promotion', barrierHeld, { barrier })
const roleImmediately = await statusOf(follower).then(value => value?.result?.running?.role ?? null).catch(() => null)
expect('follower_not_promoted_while_barrier_held', roleImmediately !== 'owner', { role: roleImmediately })
const staleWrite = (await follower.send({ op: 'tool', sessionId: 'n1', name: 'write', args: { file_path: join(roots, 'extra', 'stale.txt'), content: 'x' } })).result
expect('follower_denies_stale_permission_before_takeover', staleWrite?.isError === true && staleWrite?.code === 'FS_SANDBOX_DENIED', { role: roleImmediately, code: staleWrite?.code })
writeFileSync(join(barrier, 'go'), 'go\n')
const promoted = await waitFor(async () => {
  const value = await statusOf(follower).catch(() => undefined)
  return value?.result?.running?.role === 'owner' ? value : undefined
}, 'follower promotion')
expect('follower_promoted_to_owner', promoted?.result?.running?.role === 'owner', promoted?.result?.running)
expect('promotion_keeps_store', promoted?.result?.running?.storeId === storeId, { before: storeId, after: promoted?.result?.running?.storeId })
expect('promotion_advances_generation', Number(promoted?.result?.running?.authorityGeneration) > Number(generationBefore), { before: generationBefore, after: promoted?.result?.running?.authorityGeneration })

const grant = (await follower.send({ op: 'mgmt', mgmtOp: 'grant', args: { path: join(roots, 'extra'), access: 'read-write' } })).result
expect('promoted_owner_can_grant', grant?.ok === true, grant?.result)
const created = (await follower.send({ op: 'tool', sessionId: 'n1', name: 'write', args: { file_path: join(roots, 'extra', 'takeover.txt'), content: 'x' } })).result
expect('promoted_owner_can_write', created?.isError === false, { code: created?.code })
const revoked = (await follower.send({ op: 'mgmt', mgmtOp: 'revoke', args: { path: join(roots, 'extra') } })).result
const denied = (await follower.send({ op: 'tool', sessionId: 'n1', name: 'write', args: { file_path: join(roots, 'extra', 'after.txt'), content: 'x' } })).result
expect('promoted_owner_can_revoke', revoked?.ok === true && denied?.isError === true && denied?.code === 'FS_SANDBOX_DENIED', { revoked: revoked?.ok, code: denied?.code })

await follower.send({ op: 'exit' }).catch(() => undefined)
await Promise.race([follower.exited, sleep(5000)])
if (follower.child.exitCode === null) follower.child.kill('SIGTERM')
writeFileSync(join(outDir, 'logs', 'owner.log'), owner.log())
writeFileSync(join(outDir, 'logs', 'follower.log'), follower.log())

const summary = { lane: 'owner-takeover', ok: assertions.every(item => item.ok), artifact, home, assertions }
writeFileSync(join(outDir, 'takeover-summary.json'), JSON.stringify(summary, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
