#!/usr/bin/env node
/**
 * Stage 5C.2 lifecycle lane.
 *
 * Uses only the pinned DSH CLI and the packed artifacts:
 *   - scoped tarball installs and composes the Native-safe default patch;
 *   - the installed package is self-contained (no Lab checkout, no Core env var);
 *   - a rebuilt 0.2.1 tarball upgrades in place, keeping Store identity and grants;
 *   - removing the bundle while the host runs writes the uninstalled marker and a
 *     later reinstall requires explicit confirmation;
 *   - a Core-schema-incompatible artifact goes inert while Native still boots;
 *   - scoped + unscoped in one Profile is refused before any Core owner exists.
 */
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const option = name => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined }
const scoped = resolve(option('scoped') ?? '')
const unscoped = resolve(option('unscoped') ?? '')
const staged = resolve(option('staged') ?? '')
const outDir = resolve(option('out') ?? '')
const dsh = option('dsh-bin') ?? process.env.DSH_BIN
for (const [label, value] of [['--scoped', scoped], ['--unscoped', unscoped], ['--staged', staged], ['--out', outDir]]) {
  if (!value || !existsSync(value)) throw new Error(label + ' must exist')
}
if (!dsh) throw new Error('--dsh-bin is required')

rmSync(join(outDir, 'logs'), { recursive: true, force: true })
mkdirSync(join(outDir, 'logs'), { recursive: true })
const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
const assertions = []
const expect = (name, condition, detail) => {
  assertions.push({ name, ok: condition === true, detail })
  process.stderr.write((condition === true ? 'PASS ' : 'FAIL ') + name + ' ' + JSON.stringify(detail ?? null) + '\n')
}

const makeHome = () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 's5c2-lifecycle-')))
  return home
}
const run = (home, command, commandArgs, extraEnv = {}) => new Promise((resolvePromise, reject) => {
  const env = { ...process.env, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_BIN: dsh, ...extraEnv }
  const child = spawn(command, commandArgs, { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject)
  child.on('exit', code => resolvePromise({ code, stdout, stderr }))
})

let hostSequence = 0
const startHost = async (home, controlRoot, options = {}) => {
  const control = join(controlRoot, 'host-' + String(hostSequence += 1))
  mkdirSync(join(control, 'commands'), { recursive: true })
  mkdirSync(join(control, 'results'), { recursive: true })
  const env = { ...process.env, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', DSH_BIN: dsh, STAGE5C2_CONTROL_DIR: control, STAGE5C2_LOG_DIR: join(outDir, 'logs') }
  const childArgs = options.enhanced === true
    ? [join(options.packageRoot, 'bin', 'launch-enhanced.mjs'), '--home', home, '--profile', 'p', '--dsh-bin', dsh, '--extra-patch', join(HERE, 'control.overlay.yml')]
    : [join(HERE, 'run-host.mjs'), '--home', home, '--profile', 'p', '--control', control, '--dsh-bin', dsh]
  const child = spawn(process.execPath, childArgs, { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] })
  let log = ''
  child.stdout.on('data', chunk => { log += chunk })
  child.stderr.on('data', chunk => { log += chunk })
  const exited = new Promise(resolvePromise => child.on('exit', (code, signal) => resolvePromise({ code, signal })))
  const readyFile = join(control, 'ready.json')
  for (let attempt = 0; attempt < 300 && !existsSync(readyFile); attempt += 1) await sleep(200)
  if (!existsSync(readyFile)) throw new Error('host not ready: ' + log)
  let sequence = 0
  const send = async (payload, timeout = 60000) => {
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
  const stop = async () => {
    await send({ op: 'exit' }).catch(() => undefined)
    await Promise.race([exited, sleep(5000)])
    if (child.exitCode === null) child.kill('SIGTERM')
    return log
  }
  return { control, ready: JSON.parse(readFileSync(readyFile, 'utf8')), send, stop }
}

const packVariant = async (sourceDir, changes) => {
  const staging = mkdtempSync(join(tmpdir(), 's5c2-variant-'))
  cpSync(sourceDir, staging, { recursive: true })
  const manifestPath = join(staging, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.version = changes.version
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  if (changes.schema !== undefined) {
    const patchPath = join(staging, 'cordis.patch.yml')
    const text = readFileSync(patchPath, 'utf8').replace('        artifactName:', '        requiredCoreSchema: ' + changes.schema + '\n        artifactName:')
    writeFileSync(patchPath, text)
  }
  const packDir = join(staging, 'packed')
  mkdirSync(packDir, { recursive: true })
  const packed = await new Promise((resolvePromise, reject) => {
    const child = spawn('pnpm', ['pack', '--pack-destination', packDir], { cwd: staging, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('exit', code => resolvePromise({ code, stdout, stderr }))
  })
  if (packed.code !== 0) throw new Error('variant pack failed: ' + packed.stderr)
  const tgz = readdirSync(packDir).find(name => name.endsWith('.tgz'))
  return join(packDir, tgz)
}

// ── 1. scoped install, Native-safe default patch, self-contained package. ─────
const homeA = makeHome()
const controlRoot = mkdtempSync(join(tmpdir(), 's5c2-lifecycle-control-'))
const install = await run(homeA, dsh, ['plugin', '--profile', 'p', 'add', scoped])
writeFileSync(join(outDir, 'logs', 'scoped-add.out'), install.stdout + install.stderr)
expect('scoped_install', install.code === 0, { code: install.code })
const dump = await run(homeA, dsh, ['--profile', 'p', '--dump-config'])
writeFileSync(join(outDir, 'logs', 'dump-config.txt'), dump.stdout + dump.stderr)
const composed = dump.stdout
expect('dump_config_ok', dump.code === 0, { code: dump.code })
expect('default_patch_inserts_management', composed.includes('stage5c2-management') && /artifactName: ['"]@dsh-electron\/dsh-plugin-multi-root-workspace['"]/u.test(composed), null)
const fsRow = composed.indexOf('id: fs-sandbox')
const sandboxRow = composed.indexOf('id: sandbox')
expect('default_patch_keeps_native_fs', fsRow >= 0 && !/\n\s+disabled: true/u.test(composed.slice(fsRow, fsRow + 120)), null)
expect('default_patch_keeps_native_sandbox', sandboxRow >= 0 && !/\n\s+disabled: true/u.test(composed.slice(sandboxRow, sandboxRow + 120)), null)
const installedRoot = join(homeA, 'profiles', 'p', 'node_modules', '@dsh-electron', 'dsh-plugin-multi-root-workspace')
let leaks = []
for (const entry of readdirSync(installedRoot, { recursive: true })) {
  const path = join(installedRoot, String(entry))
  try { if (statSync(path).isFile() && /process\.env\.STAGE5C2_CORE_DIR|\/dsh-multi-root-workspace-lab\//u.test(readFileSync(path, 'utf8'))) leaks.push(String(entry)) } catch {}
}
expect('packed_artifact_is_self_contained', leaks.length === 0, leaks.slice(0, 5))

let host = await startHost(homeA, controlRoot)
const status0 = (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
const storeId = status0?.result?.running?.storeId
expect('native_host_ready', status0?.ok === true && status0?.result?.status === 'ready', { status: status0?.result?.status })
mkdirSync(join(homeA, 'root-extra'), { recursive: true })
const grant = (await host.send({ op: 'mgmt', mgmtOp: 'grant', args: { path: join(homeA, 'root-extra'), access: 'read-write' } })).result
expect('native_grant_committed', grant?.ok === true, grant?.result)
const hostLog1 = await host.stop()
writeFileSync(join(outDir, 'logs', 'lifecycle-host-1.log'), hostLog1)

// ── 2. upgrade to a rebuilt 0.2.1 tarball; identity and grants survive. ───────
const upgradeTgz = await packVariant(staged, { version: '0.2.1-stage5c2' })
const upgrade = await run(homeA, dsh, ['plugin', '--profile', 'p', 'add', upgradeTgz])
writeFileSync(join(outDir, 'logs', 'upgrade-add.out'), upgrade.stdout + upgrade.stderr)
expect('upgrade_install', upgrade.code === 0, { code: upgrade.code })
host = await startHost(homeA, controlRoot)
const upgraded = (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
expect('upgrade_version_visible', upgraded?.result?.installed?.version === '0.2.1-stage5c2', { installed: upgraded?.result?.installed })
expect('upgrade_preserves_store', upgraded?.result?.running?.storeId === storeId, { before: storeId, after: upgraded?.result?.running?.storeId })
expect('upgrade_preserves_grant', Object.keys(upgraded?.result?.grants ?? {}).length === 1, { grants: upgraded?.result?.grants })

// Enhanced -> Native round trip: mode changes Effective Grant only.
const desiredEnhanced = (await host.send({ op: 'mgmt', mgmtOp: 'mode', args: { mode: 'enhanced' } })).result
expect('roundtrip_desired_enhanced', desiredEnhanced?.ok === true, desiredEnhanced?.result)
const upgradedGrants = upgraded?.result?.grants ?? {}
const hostLog2 = await host.stop()
writeFileSync(join(outDir, 'logs', 'lifecycle-host-2.log'), hostLog2)
const activation = await run(homeA, process.execPath, [join(installedRoot, 'bin', 'activate.mjs'), '--home', homeA, '--profile', 'p'])
writeFileSync(join(outDir, 'logs', 'roundtrip-activate.out'), activation.stdout + activation.stderr)
expect('roundtrip_activation', activation.code === 0, { code: activation.code, stdout: activation.stdout.trim().slice(-300) })
host = await startHost(homeA, controlRoot, { enhanced: true, packageRoot: installedRoot })
const enhancedRoundTrip = (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
expect('roundtrip_effective_enhanced', enhancedRoundTrip?.result?.effectiveMode === 'enhanced', { effective: enhancedRoundTrip?.result?.effectiveMode })
expect('roundtrip_enhanced_preserves_grants', JSON.stringify(enhancedRoundTrip?.result?.grants ?? {}) === JSON.stringify(upgradedGrants), { before: upgradedGrants, after: enhancedRoundTrip?.result?.grants })
const desiredNative = (await host.send({ op: 'mgmt', mgmtOp: 'mode', args: { mode: 'native' } })).result
expect('roundtrip_desired_native', desiredNative?.ok === true, desiredNative?.result)
const hostLog3 = await host.stop()
writeFileSync(join(outDir, 'logs', 'lifecycle-host-3.log'), hostLog3)
host = await startHost(homeA, controlRoot)
const nativeRoundTrip = (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
expect('roundtrip_effective_native', nativeRoundTrip?.result?.effectiveMode === 'native', { effective: nativeRoundTrip?.result?.effectiveMode })
expect('roundtrip_native_preserves_grants', JSON.stringify(nativeRoundTrip?.result?.grants ?? {}) === JSON.stringify(upgradedGrants), { before: upgradedGrants, after: nativeRoundTrip?.result?.grants })
const hostLog4 = await host.stop()
writeFileSync(join(outDir, 'logs', 'lifecycle-host-4.log'), hostLog4)

// Compatible rollback: reinstall 0.2.0 over 0.2.1 without losing the store.
const rollback = await run(homeA, dsh, ['plugin', '--profile', 'p', 'add', scoped])
writeFileSync(join(outDir, 'logs', 'rollback-add.out'), rollback.stdout + rollback.stderr)
expect('rollback_install', rollback.code === 0, { code: rollback.code })
host = await startHost(homeA, controlRoot)
const rolledBack = (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
expect('rollback_version_visible', rolledBack?.result?.installed?.version === '0.2.0-stage5c2', { installed: rolledBack?.result?.installed })
expect('rollback_preserves_store', rolledBack?.result?.running?.storeId === storeId, { before: storeId, after: rolledBack?.result?.running?.storeId })
expect('rollback_preserves_grant', JSON.stringify(rolledBack?.result?.grants ?? {}) === JSON.stringify(upgradedGrants), { before: upgradedGrants, after: rolledBack?.result?.grants })
// Remove the bundle while the rolled-back host is live so the dispose hook runs.
const remove = await run(homeA, dsh, ['plugin', '--profile', 'p', 'remove', '@dsh-electron/dsh-plugin-multi-root-workspace'])
writeFileSync(join(outDir, 'logs', 'remove.out'), remove.stdout + remove.stderr)
await sleep(1500)
const liveLog = await host.stop()
writeFileSync(join(outDir, 'logs', 'lifecycle-remove.log'), liveLog)
expect('remove_completed', remove.code === 0, { code: remove.code })

// ── 3. reinstall requires confirmation; confirm clears the marker. ───────────
const reinstall = await run(homeA, dsh, ['plugin', '--profile', 'p', 'add', scoped])
writeFileSync(join(outDir, 'logs', 'reinstall.out'), reinstall.stdout + reinstall.stderr)
host = await startHost(homeA, controlRoot)
const pendingStatus = (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
expect('reinstall_requires_confirmation', pendingStatus?.result?.reinstallConfirmationRequired === true, { reinstallPending: pendingStatus?.result?.reinstallConfirmationRequired })
const confirm = (await host.send({ op: 'mgmt', mgmtOp: 'confirm-reinstall', args: {} })).result
const confirmed = (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
expect('confirm_clears_marker', confirm?.ok === true && confirmed?.result?.reinstallConfirmationRequired === false, { confirmed: confirmed?.result?.reinstallConfirmationRequired })
await host.stop()

// ── 4. incompatible Core schema goes inert, Native host still starts. ────────
const badTgz = await packVariant(staged, { version: '0.2.2-bad', schema: 3 })
const badHome = makeHome()
const badInstall = await run(badHome, dsh, ['plugin', '--profile', 'p', 'add', badTgz])
writeFileSync(join(outDir, 'logs', 'bad-add.out'), badInstall.stdout + badInstall.stderr)
expect('bad_artifact_installs', badInstall.code === 0, { code: badInstall.code })
host = await startHost(badHome, mkdtempSync(join(tmpdir(), 's5c2-lifecycle-control-')))
const badStatus = (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
const badInventory = (await host.send({ op: 'inventory' })).result
expect('bad_schema_goes_inert', badStatus?.ok === false && badStatus?.code === 'core-schema-unsupported', { code: badStatus?.code })
expect('bad_schema_keeps_native', badInventory?.fs?.constructor === 'SandboxedFileSystem' && badInventory?.sandbox?.constructor === 'LocalSandboxProvider', { fs: badInventory?.fs, sandbox: badInventory?.sandbox })
await host.stop()

// ── 5. scoped + unscoped in one Profile is refused before a Core owner. ─────
const dualHome = makeHome()
await run(dualHome, dsh, ['plugin', '--profile', 'p', 'add', scoped])
const dualInstall = await run(dualHome, dsh, ['plugin', '--profile', 'p', 'add', unscoped])
writeFileSync(join(outDir, 'logs', 'dual-add.out'), dualInstall.stdout + dualInstall.stderr)
host = await startHost(dualHome, mkdtempSync(join(tmpdir(), 's5c2-lifecycle-control-')))
const dualStatus = (await host.send({ op: 'mgmt', mgmtOp: 'status' })).result
expect('dual_name_conflict_refused', dualStatus?.ok === false && dualStatus?.code === 'legacy-package-conflict', { code: dualStatus?.code, result: dualStatus?.result })
await host.stop()

const summary = {
  lane: 'lifecycle',
  ok: assertions.every(item => item.ok),
  artifacts: { scoped, unscoped, staged, upgrade: upgradeTgz, bad: badTgz },
  assertions,
}
writeFileSync(join(outDir, 'lifecycle-summary.json'), JSON.stringify(summary, null, 2) + '\n')
process.stdout.write(JSON.stringify({ ok: summary.ok, assertions: assertions.length }) + '\n')
process.exitCode = summary.ok ? 0 : 1
