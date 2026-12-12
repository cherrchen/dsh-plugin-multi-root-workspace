#!/usr/bin/env node
/**
 * Stage 5C.2 Native-Mode vertical lane.
 *
 * Installs one complete packed artifact into an isolated DSH profile, starts the
 * real pinned DSH host with the harness-only control overlay, and drives the
 * real write/edit/bash tools through ctx.tools.execute. It asserts the Native
 * default keeps the upstream providers, that a granted root is writable, that a
 * non-granted root is denied, and that revocation takes effect immediately.
 *
 * Usage:
 *   node evidence/stage5c2/harness/native-lane.mjs \
 *     --artifact dist/stage5c2/dsh-plugin-multi-root-workspace-0.2.0-stage5c2.tgz \
 *     --out evidence/stage5c2/results/final-native \
 *     --dsh-bin <pinned-dsh>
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
if (!artifact || !existsSync(artifact)) throw new Error('--artifact must point at a packed tarball')
if (!outDir) throw new Error('--out is required')
if (!dsh) throw new Error('--dsh-bin is required')

const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-native-')))
chmodSync(home, 0o700)
const fixture = join(outDir, 'fixture')
rmSync(fixture, { recursive: true, force: true })
const roots = join(fixture, 'roots')
for (const name of ['primary', 'extra', 'deny', 'inherit-extra', 'readonly-extra']) mkdirSync(join(roots, name), { recursive: true })
const control = join(fixture, 'control')
mkdirSync(join(control, 'commands'), { recursive: true })
mkdirSync(join(control, 'results'), { recursive: true })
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

const installed = await run(dsh, ['plugin', '--profile', 'p', 'add', artifact])
writeFileSync(join(outDir, 'logs', 'add.out'), installed.stdout + installed.stderr)
if (installed.code !== 0) throw new Error('plugin install failed: ' + installed.stderr)

const host = spawn(process.execPath, [join(HERE, 'run-host.mjs'), '--home', home, '--profile', 'p', '--control', control, '--dsh-bin', dsh], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
let hostLog = ''
host.stdout.on('data', chunk => { hostLog += chunk })
host.stderr.on('data', chunk => { hostLog += chunk })
const hostExit = new Promise(resolvePromise => host.on('exit', (code, signal) => resolvePromise({ code, signal })))
const readyFile = join(control, 'ready.json')
for (let attempt = 0; attempt < 300 && !existsSync(readyFile); attempt += 1) await sleep(200)
if (!existsSync(readyFile)) { host.kill('SIGTERM'); throw new Error('host did not become ready: ' + hostLog) }
const ready = JSON.parse(readFileSync(readyFile, 'utf8'))
if (ready.error) { host.kill('SIGTERM'); throw new Error('control did not start: ' + ready.error) }

let sequence = 0
const records = []
const send = async (payload, timeout = 60000) => {
  const id = String(Date.now()) + '-' + String(sequence += 1).padStart(3, '0')
  const target = join(control, 'commands', 'cmd-' + id + '.json')
  writeFileSync(target + '.tmp', JSON.stringify(payload))
  renameSync(target + '.tmp', target)
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const resultPath = join(control, 'results', 'result-' + id + '.json')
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
const mgmt = async (mgmtOp, mgmtArgs, sessionId) => (await send({ op: 'mgmt', mgmtOp, args: mgmtArgs, ...(sessionId === undefined ? {} : { sessionId }) })).result

const assertions = []
const expect = (name, condition, detail) => {
  assertions.push({ name, ok: condition === true, detail })
  process.stderr.write((condition === true ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n')
}

const inventory = (await send({ op: 'inventory' })).result
expect('native_keeps_upstream_fs', inventory?.fs?.constructor === 'SandboxedFileSystem' && inventory?.fs?.branded === false, inventory?.fs)
expect('native_keeps_upstream_sandbox', inventory?.sandbox?.constructor === 'LocalSandboxProvider' && inventory?.sandbox?.branded === false, inventory?.sandbox)
expect('management_plane_mounted', inventory?.management?.namespace === 'multi-root', inventory?.management)
await send({ op: 'agent-create', sessionId: 'n1', cwd: join(roots, 'primary') })

// Native cannot express a fixed read-write root under a read-only standing
// session, nor a protected deny set under full access. Both must be refused
// explicitly, without writing authority and without relaxing permissions.
const readOnly = await send({ op: 'sandbox-mode', sessionId: 'n1', mode: 'read-only' })
expect('native_read_only_session_applied', readOnly?.result?.resolved?.mode === 'read-only', readOnly?.result?.resolved)
const refusedGrant = await mgmt('grant', { path: join(roots, 'extra'), access: 'read-write' }, 'n1')
expect('native_read_only_grant_refused', refusedGrant?.ok === false && refusedGrant?.code === 'native-contract-unsupported', { code: refusedGrant?.code, requiredMode: refusedGrant?.requiredMode })
const refusedInherit = await mgmt('grant', { path: join(roots, 'inherit-extra'), access: 'inherit' }, 'n1')
expect('native_read_only_inherit_refused', refusedInherit?.ok === false && refusedInherit?.code === 'native-contract-unsupported', { code: refusedInherit?.code, requiredMode: refusedInherit?.requiredMode })
const readOnlyGrant = await mgmt('grant', { path: join(roots, 'readonly-extra'), access: 'read-only' }, 'n1')
expect('native_read_only_grant_allowed', readOnlyGrant?.ok === true && readOnlyGrant?.result?.access === 'read-only', readOnlyGrant?.result)
if (readOnlyGrant?.ok === true) await mgmt('revoke', { path: join(roots, 'readonly-extra') })
const refusedProtected = await mgmt('protected', { action: 'add', path: join(roots, 'deny') }, 'n1')
expect('native_protected_refused', refusedProtected?.ok === false && refusedProtected?.code === 'native-contract-unsupported', { code: refusedProtected?.code, requiredMode: refusedProtected?.requiredMode })
const afterRefusals = await mgmt('status')
expect('refusals_write_no_authority', Object.keys(afterRefusals?.result?.grants ?? {}).length === 0, { grants: afterRefusals?.result?.grants })
await send({ op: 'sandbox-mode', sessionId: 'n1', mode: 'workspace-write' })

// Real AS-IS Registry document shape: read-only, fixed read-write and inherit.
const legacyRoots = join(fixture, 'legacy-roots')
for (const name of ['ro', 'rw', 'inherit']) mkdirSync(join(legacyRoots, name), { recursive: true })
const legacyPath = join(fixture, 'multi_root_workspace.json')
writeFileSync(legacyPath, JSON.stringify({
  tables: {
    roots: {
      [join(roots, 'primary')]: {
        roots: [
          { id: 'legacy-ro', readOnlyRecordedPath: join(legacyRoots, 'ro') },
          { id: 'legacy-rw', readWriteRecordedPath: join(legacyRoots, 'rw') },
          { id: 'legacy-inherit', recordedPath: join(legacyRoots, 'inherit') },
        ],
      },
    },
  },
}))
const preview = await mgmt('migrate', { path: legacyPath })
expect('legacy_preview_three_entries', preview?.preview?.entries === 3, preview?.preview)
const migrated = preview?.result?.migrated ?? []
const accessOf = name => migrated.find(item => item.path.endsWith('/' + name))?.access ?? null
expect('legacy_migration_maps_access', accessOf('ro') === 'read-only' && accessOf('rw') === 'read-write' && accessOf('inherit') === 'inherit', migrated.map(item => ({ path: item.path.split('/').pop(), access: item.access })))
const repeat = await mgmt('migrate', { path: legacyPath })
expect('legacy_migration_idempotent', repeat?.result?.alreadyMigrated === true, { alreadyMigrated: repeat?.result?.alreadyMigrated })
const inheritWrite = await tool('write', { file_path: join(legacyRoots, 'inherit', 'native-inherit.txt'), content: 'x' })
expect('native_inherit_maps_writable', inheritWrite?.isError === false, { code: inheritWrite?.code })
const migratedRoWrite = await tool('write', { file_path: join(legacyRoots, 'ro', 'native-ro.txt'), content: 'x' })
expect('native_migrated_read_only_denied', migratedRoWrite?.isError === true && migratedRoWrite?.code === 'FS_SANDBOX_DENIED', { code: migratedRoWrite?.code })
for (const item of migrated) await mgmt('revoke', { key: item.key })

const grant = await mgmt('grant', { path: join(roots, 'extra'), access: 'read-write' }, 'n1')
expect('grant_committed', grant?.ok === true && grant?.result?.access === 'read-write', grant)
const inheritGrant = await mgmt('grant', { path: join(roots, 'inherit-extra'), access: 'inherit' }, 'n1')
expect('inherit_grant_committed', inheritGrant?.ok === true && inheritGrant?.result?.access === 'inherit', inheritGrant)
const readOnlyGrant2 = await mgmt('grant', { path: join(roots, 'readonly-extra'), access: 'read-only' }, 'n1')
expect('read_only_grant_committed', readOnlyGrant2?.ok === true && readOnlyGrant2?.result?.access === 'read-only', readOnlyGrant2)

const created = await tool('write', { file_path: join(roots, 'extra', 'lane-fs.txt'), content: 'alpha' })
expect('granted_write_allowed', created?.isError === false, { code: created?.code })
const edited = await tool('edit', { file_path: join(roots, 'extra', 'lane-fs.txt'), old_string: 'alpha', new_string: 'beta' })
expect('granted_edit_allowed', edited?.isError === false, { code: edited?.code })
const inheritWrite2 = await tool('write', { file_path: join(roots, 'inherit-extra', 'lane-inherit.txt'), content: 'x' })
expect('native_inherit_grant_writable', inheritWrite2?.isError === false, { code: inheritWrite2?.code })
const readOnlyWrite = await tool('write', { file_path: join(roots, 'readonly-extra', 'lane-ro.txt'), content: 'x' })
expect('native_read_only_grant_denied', readOnlyWrite?.isError === true && readOnlyWrite?.code === 'FS_SANDBOX_DENIED', { code: readOnlyWrite?.code })
const deniedFs = await tool('write', { file_path: join(roots, 'deny', 'lane-fs.txt'), content: 'no' })
expect('ungranted_write_denied', deniedFs?.isError === true && deniedFs?.code === 'FS_SANDBOX_DENIED', { code: deniedFs?.code })

const bashIn = await tool('bash', { command: 'printf bash > ' + JSON.stringify(join(roots, 'extra', 'lane-bash.txt')) + ' && echo OK', description: 'native lane bash in' })
expect('granted_bash_allowed', bashIn?.isError === false && String(bashIn?.content?.[0]?.text ?? '').includes('OK'), { code: bashIn?.code })
const bashOut = await tool('bash', { command: 'printf no > ' + JSON.stringify(join(roots, 'deny', 'lane-bash.txt')) + ' && echo OK', description: 'native lane bash out' })
const bashDenied = bashOut?.isError === true
  || (bashOut?.value?.exitCode === 1 && bashOut?.value?.sandbox?.denied === true)
expect('ungranted_bash_denied', bashDenied && /Operation not permitted|FS_SANDBOX_DENIED/u.test(JSON.stringify(bashOut?.content ?? bashOut)), { code: bashOut?.code, exitCode: bashOut?.value?.exitCode, sandbox: bashOut?.value?.sandbox })

const revoked = await mgmt('revoke', { path: join(roots, 'extra') })
expect('revoke_committed', revoked?.ok === true && revoked?.result?.revoked === true, revoked)
await mgmt('revoke', { path: join(roots, 'inherit-extra') })
await mgmt('revoke', { path: join(roots, 'readonly-extra') })
const after = await tool('write', { file_path: join(roots, 'extra', 'lane-after.txt'), content: 'no' })
expect('revoked_write_denied', after?.isError === true && after?.code === 'FS_SANDBOX_DENIED', { code: after?.code })
const afterInherit = await tool('write', { file_path: join(roots, 'inherit-extra', 'lane-after.txt'), content: 'no' })
expect('revoked_inherit_write_denied', afterInherit?.isError === true && afterInherit?.code === 'FS_SANDBOX_DENIED', { code: afterInherit?.code })
const status = await mgmt('status')
const grants = status?.result?.grants
expect('status_has_no_grants', grants !== undefined && typeof grants === 'object' && Object.keys(grants).length === 0, { grants })

await send({ op: 'exit' }).catch(() => undefined)
await Promise.race([hostExit, sleep(5000)])
if (host.exitCode === null) host.kill('SIGTERM')
writeFileSync(join(outDir, 'logs', 'host.log'), hostLog)

const summary = {
  lane: 'native',
  ok: assertions.every(item => item.ok),
  artifact: { path: artifact, sha256: (await import('node:crypto')).createHash('sha256').update(readFileSync(artifact)).digest('hex') },
  environment: { platform: process.platform, arch: process.arch, node: process.version, dsh, home, readyAt: ready.readyAt },
  inventory,
  assertions,
  commands: records,
}
writeFileSync(join(outDir, 'lane-summary.json'), JSON.stringify(summary, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, out: outDir, assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
