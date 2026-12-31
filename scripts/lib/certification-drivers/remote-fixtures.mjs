/**
 * Reusable real remote-backend fixtures for certification drivers.
 *
 * The helpers here spawn only real tools/services (OpenSSH client keys and a
 * throwaway loopback `sshd` with read-only internal-sftp, or the disposable
 * Windows guest fixture supplied through `S66_WINDOWS_GUEST`) and load real
 * installed artifact chunks from the exact runtime anchor. Missing tools or
 * fixture facts return a blocked reason; nothing is mocked or synthesized.
 *
 * @module scripts/lib/certification-drivers/remote-fixtures
 */

import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { connect, createServer } from 'node:net'
import { userInfo } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { normalizeVersion, runBounded, startSupervisedProcess } from '../certification-execution.mjs'

export const REMOTE_SSH_PEERS = Object.freeze([
  '@deepseek-ai/dsh-ssh',
  '@deepseek-ai/dsh-fs-ssh',
  '@deepseek-ai/dsh-subprocess-ssh',
  '@deepseek-ai/dsh-sandbox-ssh',
])

const GUEST_SAMPLE_PATTERN = /^\/var\/lib\/s66-readonly\/[0-9a-f]{64}$/u
const SHA256_PATTERN = /^[0-9a-f]{64}$/u
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'

/** Resolve a tool executable in one PATH/PATHEXT environment. */
export function findExecutable(name, env = process.env, platform = process.platform) {
  const pathValue = env.PATH ?? env.Path ?? ''
  const separator = platform === 'win32' ? ';' : ':'
  const suffixes = platform === 'win32'
    ? (() => {
      const ext = String(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
      const list = ext.split(';').filter(Boolean)
      return /\.[A-Za-z0-9]+$/u.test(name) ? [''] : ['', ...list]
    })()
    : ['']
  for (const directory of pathValue.split(separator)) {
    if (directory === '') continue
    for (const suffix of suffixes) {
      const candidate = join(directory, suffix === '' ? name : `${name}${suffix}`)
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
      } catch { /* unreadable PATH entry is skipped */ }
    }
  }
  if (platform === 'win32' && /\.exe$/iu.test(name)) {
    const root = env.SystemRoot ?? env.windir
    if (typeof root === 'string' && root !== '') {
      const system32 = join(root, 'System32', name)
      try { if (existsSync(system32) && statSync(system32).isFile()) return system32 } catch { /* ignore */ }
    }
  }
  return undefined
}

/** Resolve the real Windows/POSIX OpenSSH client, including System32 OpenSSH. */
export function findSshClient(env = process.env, platform = process.platform) {
  const fromPath = findExecutable('ssh', env, platform)
  if (fromPath !== undefined || platform !== 'win32') return fromPath
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir
  if (typeof root !== 'string' || root === '') return undefined
  const candidate = join(root, 'System32', 'OpenSSH', 'ssh.exe')
  try {
    return existsSync(candidate) && statSync(candidate).isFile() ? candidate : undefined
  } catch {
    return undefined
  }
}

/** Resolve the loopback-only OpenSSH fixture tools from PATH. */
export function loopbackSftpTools(env = process.env, platform = process.platform) {
  if (platform === 'win32') return undefined
  const sshd = findExecutable('sshd', env, platform)
  const ssh = findExecutable('ssh', env, platform)
  const sshKeygen = findExecutable('ssh-keygen', env, platform)
  if (sshd === undefined || ssh === undefined || sshKeygen === undefined) return undefined
  return { sshd, ssh, sshKeygen }
}

/** Human-readable missing-tool reason for the loopback SFTP fixture. */
export function loopbackSftpPrerequisite(env = process.env, platform = process.platform) {
  if (platform === 'win32') return `loopback SFTP fixture requires a POSIX host, got ${platform}`
  const tools = loopbackSftpTools(env, platform)
  if (tools !== undefined) return undefined
  const missing = ['sshd', 'ssh', 'ssh-keygen'].filter(name => findExecutable(name, env, platform) === undefined)
  return missing.length > 0
    ? `OpenSSH loopback tools unavailable: missing ${missing.join(', ')}`
    : 'OpenSSH loopback tools unavailable'
}

/** Validate and parse the disposable Windows guest fixture carried by env. */
export function guestFixtureFor(env = process.env, backend = 'ssh-sftp') {
  const raw = env?.S66_WINDOWS_GUEST
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, reason: 'S66_WINDOWS_GUEST fixture is unavailable' }
  }
  let guest
  try {
    guest = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'S66_WINDOWS_GUEST is not valid JSON' }
  }
  if (guest === null || typeof guest !== 'object' || Array.isArray(guest)) {
    return { ok: false, reason: 'S66_WINDOWS_GUEST must be an object' }
  }
  const reasons = validateWindowsGuestProfile(guest, backend)
  if (reasons.length > 0) return { ok: false, reason: `Windows guest fixture is incomplete: ${reasons.join('; ')}`, guest }
  return { ok: true, guest }
}

/** Validate the disposable Windows guest fixture required by one backend. */
export function validateWindowsGuestProfile(guest, backend = 'ssh-sftp') {
  if (guest === null || typeof guest !== 'object' || Array.isArray(guest)) return ['guest fixture is not an object']
  const reasons = []
  if (typeof guest.config !== 'string' || guest.config === '') reasons.push('guest.config is missing')
  if (typeof guest.sample !== 'string' || !GUEST_SAMPLE_PATTERN.test(guest.sample)) reasons.push('guest.sample is not a pinned read-only sample path')
  if (typeof guest.digest !== 'string' || !SHA256_PATTERN.test(guest.digest)) reasons.push('guest.digest is missing')
  if (typeof guest.hostKey !== 'string' || guest.hostKey === '') reasons.push('guest.hostKey is missing')
  if (!Number.isInteger(guest.port) || guest.port <= 0 || guest.port > 65_535) reasons.push('guest.port is invalid')
  if (backend === 'wsl-bridge') {
    const ubuntu = guest.ubuntu
    if (ubuntu === null || typeof ubuntu !== 'object' || Array.isArray(ubuntu)) reasons.push('guest.ubuntu facts are missing')
    else {
      if (typeof ubuntu.node !== 'string' || ubuntu.node === '') reasons.push('guest.ubuntu.node is missing')
      if (typeof ubuntu.ssh !== 'string' || ubuntu.ssh === '') reasons.push('guest.ubuntu.ssh is missing')
      if (ubuntu.bridge === null || ubuntu.bridge === undefined || typeof ubuntu.bridge !== 'object') reasons.push('guest.ubuntu.bridge pin is missing')
    }
  }
  return reasons
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function snapshotDirectory(root) {
  const entries = []
  if (!existsSync(root)) return entries
  const walk = (directory, depth) => {
    if (depth > 6 || entries.length > 2000) return
    let names = []
    try { names = readdirSync(directory) } catch { return }
    for (const name of names) {
      if (name === 'node_modules' || name === '.pnpm') continue
      const path = join(directory, name)
      let stat
      try { stat = statSync(path) } catch { continue }
      const rel = relative(root, path).split(sep).join('/')
      if (stat.isDirectory()) {
        entries.push(`${rel}/`)
        walk(path, depth + 1)
      } else {
        let digest = ''
        try { digest = createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16) } catch { digest = 'unreadable' }
        entries.push(`${rel}:${stat.size}:${digest}`)
      }
      if (entries.length > 2000) return
    }
  }
  walk(root, 0)
  entries.sort()
  return entries
}

function isolatedProbeDir(context, label) {
  return mkdtempSync(join(context.scratchRoot, `${label}-`))
}

export function runtimeAnchor(runtimeEntry) {
  if (typeof runtimeEntry.packageRoot === 'string' && runtimeEntry.packageRoot !== '') {
    return join(runtimeEntry.packageRoot, 'package.json')
  }
  const require = createRequire(runtimeEntry.cli)
  try { return require.resolve('@deepseek-ai/dsh/package.json') } catch { return runtimeEntry.cli }
}

function check(id, kind, assertion, expected, actual, result, extra = {}) {
  return { id, kind, assertion, expected, actual, result, ...extra }
}

function denyCheck(id, assertion, expected, actual, ok, denialCode, zeroSideEffect) {
  const passed = ok === true && zeroSideEffect === true
  return check(id, 'deny', assertion, expected, actual, passed ? 'pass' : 'fail', {
    denialCode,
    zeroSideEffect: passed,
  })
}

// ---------------------------------------------------------------------------
// Real in-process profile probe (spawned per exact runtime)
// ---------------------------------------------------------------------------

const PROBE_SCRIPT = String.raw`
import { createRequire, registerHooks } from 'node:module'
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, renameSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const input = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const outputPath = input.outputPath
let output = { ok: false, stage: 'start' }

function writeOut() { writeFileSync(outputPath, JSON.stringify(output, null, 2)) }
function errInfo(error) { return { name: error && error.name, code: error && error.code, message: error instanceof Error ? error.message : String(error) } }

function snapshot(root) {
  const out = []
  const walk = (dir, prefix) => {
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.pnpm') continue
      const full = join(dir, entry.name)
      const rel = prefix === '' ? entry.name : prefix + '/' + entry.name
      if (entry.isDirectory()) { out.push(rel + '/'); walk(full, rel) }
      else if (entry.isFile()) {
        let sha = 'unreadable'; let size = 0
        try { const data = readFileSync(full); size = data.length; sha = createHash('sha256').update(data).digest('hex').slice(0, 16) } catch {}
        out.push(rel + ':' + size + ':' + sha)
      } else out.push(rel + ':special')
    }
  }
  walk(root, '')
  return out
}

function findAnchor(runtime) {
  if (typeof runtime.packageRoot === 'string' && runtime.packageRoot !== '') return join(runtime.packageRoot, 'package.json')
  let dir = dirname(runtime.cli)
  for (let i = 0; i < 12; i += 1) {
    const p = join(dir, 'package.json')
    if (existsSync(p)) {
      try { const j = JSON.parse(readFileSync(p, 'utf8')); if (j && j.name === '@deepseek-ai/dsh') return p } catch {}
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return createRequire(runtime.cli).resolve('@deepseek-ai/dsh/package.json')
}

function profileContextOverlays() {
  return { overlays: [], overlayPaths: [] }
}

let pluginResolutionInstalled = false
function installPluginResolution(pluginRoot) {
  if (pluginResolutionInstalled || typeof registerHooks !== 'function') return
  if (typeof pluginRoot !== 'string' || pluginRoot === '') return
  pluginResolutionInstalled = true
  const anchor = findAnchor(input.runtime)
  const resolver = createRequire(anchor)
  const prefixes = new Set([pathToFileURL(pluginRoot).href + '/'])
  try { prefixes.add(pathToFileURL(realpathSync(pluginRoot)).href + '/') } catch {}
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context)
      } catch (error) {
        if (context.parentURL !== undefined
          && !specifier.startsWith('.') && !specifier.startsWith('/')
          && !specifier.startsWith('file:') && !specifier.startsWith('node:') && !specifier.startsWith('#')) {
          for (const prefix of prefixes) {
            if (!context.parentURL.startsWith(prefix)) continue
            try {
              return { url: pathToFileURL(resolver.resolve(specifier)).href, shortCircuit: true }
            } catch { /* fall through to original resolution error */ }
          }
        }
        throw error
      }
    },
  })
}

async function bootProfile(input) {
  process.env.DSH_HOME = input.home
  process.env.DSH_TELEMETRY_DISABLED = '1'
  if (!process.env.DSH_PERMISSION_MODE) process.env.DSH_PERMISSION_MODE = 'workspace-write'
  const anchor = findAnchor(input.runtime)
  const hostRequire = createRequire(anchor)
  const appBootEntry = hostRequire.resolve('@deepseek-ai/dsh-app-boot')
  const appBoot = await import(pathToFileURL(appBootEntry).href)
  const profileName = input.profile || 'headless'
  const BIN_NAME = 'dsh-multi-root-cert'
  const profile = appBoot.loadProfile(BIN_NAME, profileName, anchor, input.home, { userLayer: true })
  let resolution
  if (typeof appBoot.healProfilesModuleFallback === 'function') {
    await appBoot.healProfilesModuleFallback({ installAnchor: anchor, profile })
  } else if (typeof appBoot.createRuntimeResolution === 'function') {
    resolution = await appBoot.createRuntimeResolution({ installAnchor: anchor, profile })
  } else {
    throw Object.assign(new Error('app-boot exports neither healProfilesModuleFallback nor createRuntimeResolution'), { code: 'APP_BOOT_UNSUPPORTED' })
  }
  writeFileSync(join(profile.dir, 'cordis.yml'), '# dsh certification probe root\n[]\n')
  const profilePatch = typeof appBoot.loadOptionalPatches === 'function'
    ? appBoot.loadOptionalPatches(BIN_NAME, join(profile.dir, appBoot.PROFILE_PATCH_FILENAME || 'cordis.patch.yml')) || []
    : []
  const patches = [...profile.layers.flatMap(layer => layer.patches), ...profilePatch]
  let ready = false
  const listeners = new Set()
  const prepare = async hostCtx => {
    if (resolution !== undefined) await hostCtx.plugin(appBoot.PluginPackages, { resolution })
    const cmdlineEntry = hostRequire.resolve('@deepseek-ai/dsh-cmdline')
    const { provideCmdline } = await import(pathToFileURL(cmdlineEntry).href)
    provideCmdline(hostCtx, { args: ['-'], exit: () => {} })
    if (hostCtx.get('appReady') === undefined) {
      hostCtx.provide('appReady', {
        onReady(listener) { if (ready) listener(); else listeners.add(listener); return () => listeners.delete(listener) },
      })
    }
    if (hostCtx.get('profileContext') === undefined) {
      hostCtx.provide('profileContext', {
        name: profileName,
        dir: profile.dir,
        home: input.home,
        installAnchor: anchor,
        cwd: input.workspace,
        patchPath: join(profile.dir, appBoot.PROFILE_PATCH_FILENAME || 'cordis.patch.yml'),
        startedBundles: profile.layers.map(layer => layer.packageName),
        ...profileContextOverlays(),
        telemetryDisabledEnv: process.env.DSH_TELEMETRY_DISABLED,
      })
    }
  }
  const ctx = await appBoot.boot(BIN_NAME, join(profile.dir, 'cordis.yml'), patches, prepare)
  ready = true
  for (const listener of listeners) listener()
  listeners.clear()
  return { ctx, appBoot, profile }
}

async function createAgent(ctx, workspace) {
  if (!ctx.agents || typeof ctx.agents.create !== 'function') {
    throw Object.assign(new Error('agents service is unavailable'), { code: 'AGENTS_UNAVAILABLE' })
  }
  return await ctx.agents.create({ sessionId: input.sessionId || ('dsh-cert-' + process.pid), meta: { cwd: workspace } })
}

async function commandsRunner(ctx, agentHandle) {
  if (!ctx.commands || typeof ctx.commands.execute !== 'function') return undefined
  const agent = agentHandle.agent
  return async line => {
    try {
      const raw = await ctx.commands.execute(agent, line, [], new AbortController().signal)
      const result = raw && typeof raw === 'object' && raw.result !== undefined ? raw.result : raw
      return {
        line,
        kind: result && typeof result === 'object' ? (result.kind || null) : null,
        text: result && typeof result === 'object' && typeof result.text === 'string' ? result.text : (result === undefined || result === null ? null : String(result)),
      }
    } catch (error) {
      return { line, kind: 'throw', code: error && error.code ? String(error.code) : null, text: error instanceof Error ? error.message : String(error) }
    }
  }
}

function scopeAdditionalRoots(ctx, primary, mode) {
  const scope = ctx.get('multiRootScope') || ctx.multiRootScope
  if (!scope) return null
  if (typeof scope.snapshot === 'function') {
    const snap = scope.snapshot({ workspaceRoot: primary, mode: mode || 'workspace-write' })
    if (snap && Array.isArray(snap.additionalRoots)) return snap.additionalRoots
  }
  if (typeof scope.scopeOf === 'function') {
    const roots = scope.scopeOf(primary)
    if (Array.isArray(roots)) return roots
  }
  return null
}

async function taskCommands005(ctx, agentHandle) {
  const run = await commandsRunner(ctx, agentHandle)
  if (!run) throw Object.assign(new Error('commands service is unavailable'), { code: 'COMMANDS_UNAVAILABLE' })
  const primary = input.primaryRoot
  const extra = input.extraRoot
  const moved = input.extraMoved
  const registry = ctx.get('multiRootRegistry') || ctx.multiRootRegistry
  const observations = { services: { registry: registry !== undefined, scope: (ctx.get('multiRootScope') || ctx.multiRootScope) !== undefined } }
  observations.initial = await run('/workspace-folders list')
  observations.add = await run('/workspace-folders add ' + extra)
  observations.listAfterAdd = await run('/workspace-folders list')
  observations.registryStatusesAfterAdd = registry && typeof registry.list === 'function'
    ? registry.list(primary).map(item => ({ path: item.path, state: item.state, access: item.access }))
    : null
  observations.scopeAfterAdd = scopeAdditionalRoots(ctx, primary, 'workspace-write')
  renameSync(extra, moved)
  observations.listMissing = await run('/workspace-folders list')
  observations.scopeWhileMissing = scopeAdditionalRoots(ctx, primary, 'workspace-write')
  renameSync(moved, extra)
  observations.listRestored = await run('/workspace-folders list')
  observations.scopeAfterRestore = scopeAdditionalRoots(ctx, primary, 'workspace-write')
  observations.aliasId = await run('/workspace-folders alias-id 1 payments')
  observations.listAfterAliasId = await run('/workspace-folders list')
  const before = snapshot(input.storeDir)
  observations.invalids = []
  for (const line of [
    '/workspace-folders nope',
    '/workspace-folders add relative/path',
    '/workspace-folders add ' + primary,
    '/workspace-folders add ' + input.primarySub,
  ]) observations.invalids.push(await run(line))
  const after = snapshot(input.storeDir)
  observations.invalidSideEffectFree = JSON.stringify(before) === JSON.stringify(after)
  observations.workspaceFiles = snapshot(input.workspace)
  observations.remove = await run('/workspace-folders remove 1')
  observations.listAfterRemove = await run('/workspace-folders list')
  observations.scopeAfterRemove = scopeAdditionalRoots(ctx, primary, 'workspace-write')
  return observations
}

async function taskCommands022(ctx, agentHandle) {
  const run = await commandsRunner(ctx, agentHandle)
  if (!run) throw Object.assign(new Error('commands service is unavailable'), { code: 'COMMANDS_UNAVAILABLE' })
  const { observeOrdinaryCommands } = await import(${JSON.stringify(new URL('./cli-command.mjs', import.meta.url).href)})
  return observeOrdinaryCommands(run, input.home, input.workspace, input.extraRoot)
}

async function taskCompat(ctx, agentHandle) {
  const primary = input.primaryRoot
  const extra = input.extraRoot
  const observations = {}
  const compatService = ctx.get('multiRootCompat') || ctx.multiRootCompat
  observations.liveCompat = compatService && compatService.report ? {
    verdict: compatService.report.verdict,
    release: compatService.report.release,
    supported: compatService.supported === true,
    packages: (compatService.report.packages || []).map(item => ({ name: item.name, version: item.version, required: item.required })),
  } : null
  const pluginRoot = input.pluginRoot
  const indexUrl = pathToFileURL(join(pluginRoot, 'lib', 'index.js')).href
  const registryUrl = pathToFileURL(join(pluginRoot, 'lib', 'registry.js')).href
  const index = await import(indexUrl)
  observations.supportedReleases = Array.isArray(index.SUPPORTED_DSH_RELEASES) ? index.SUPPORTED_DSH_RELEASES : null
  try {
    const indexText = readFileSync(join(pluginRoot, 'lib', 'index.js'), 'utf8')
    const chunk = /["']\.\/(dsh-version-[^"']+\.js)["']/u.exec(indexText)
    if (chunk !== null) {
      const versionModule = await import(pathToFileURL(join(pluginRoot, 'lib', chunk[1])).href)
      const candidates = Object.values(versionModule).filter(value => Array.isArray(value)
        && value.length > 0 && value.every(item => typeof item === 'string' && /^\d+\.\d+\.\d+/u.test(item))
        && value.includes('0.2.2-rc.1') && value.length < (observations.supportedReleases ? observations.supportedReleases.length : 29))
      if (candidates.length > 0) observations.sshSupportedReleases = candidates[0]
    }
  } catch (error) {
    observations.sshSupportedReleasesError = errInfo(error)
  }
  const classify = index.classifyInstallation
  if (typeof classify === 'function') {
    observations.installedCompat = classify()
    const real = observations.installedCompat
    const realVersions = {}
    for (const item of real.packages || []) realVersions[item.name] = item.version
    const requiredNames = (real.packages || []).filter(item => item.required).map(item => item.name)
    const firstRequired = requiredNames[0]
    const attempt = (reader, enforcement) => {
      const report = classify(reader)
      let threw = null
      try { index.assertSupportedInstallation(report, enforcement) } catch (error) { threw = errInfo(error) }
      return { report: { verdict: report.verdict, release: report.release, message: report.message }, threw }
    }
    observations.negatives = {
      unsupported: attempt(() => '9.9.9', 'enforce'),
      mixed: attempt(name => name === firstRequired ? '9.9.9' : realVersions[name], 'warn'),
      incomplete: attempt(name => name === firstRequired ? undefined : realVersions[name], 'enforce'),
    }
  }
  try {
    const registryModule = await import(registryUrl)
    if (typeof registryModule.nativeHostAvailability === 'function') observations.nativeHost = await registryModule.nativeHostAvailability()
  } catch (error) {
    observations.nativeHost = { available: false, reason: errInfo(error).message }
  }
  const registry = ctx.get('multiRootRegistry') || ctx.multiRootRegistry
  const scope = ctx.get('multiRootScope') || ctx.multiRootScope
  const policy = ctx.sandboxPolicy.resolve({ session: agentHandle.agent.session })
  const can = registry !== undefined && scope !== undefined
  observations.registry = { available: can }
  if (can) {
    const beforeAdd = snapshot(input.storeDir)
    await registry.add(primary, { path: extra })
    const statusesAfterAdd = typeof registry.list === 'function' ? registry.list(primary) : []
    observations.registry.scopeAfterAdd = scopeAdditionalRoots(ctx, primary, policy.mode)
    observations.registry.statusAfterAdd = statusesAfterAdd.map(item => ({ id: item.id, path: item.path, state: item.state, access: item.access }))
    if (typeof registry.withOperation === 'function' && ctx.sandbox && typeof ctx.sandbox.confine === 'function') {
      try {
        const confined = await registry.withOperation(policy, 'process', () => ctx.sandbox.confine([process.execPath, '-e', 'process.exit(0)'], policy))
        const argv = Array.isArray(confined) ? confined : confined && Array.isArray(confined.argv) ? confined.argv : null
        observations.registry.confine = { ok: Array.isArray(argv), argv }
      } catch (error) {
        observations.registry.confine = { ok: false, error: errInfo(error) }
      }
    }
    const extraRow = statusesAfterAdd.find(item => item.path === extra) || statusesAfterAdd[0]
    if (extraRow !== undefined && typeof registry.removeAt === 'function' && typeof extraRow.id === 'string') {
      await registry.removeAt(primary, { kind: 'id', id: extraRow.id })
    } else {
      await registry.remove(primary, { kind: 'path', path: extra })
    }
    observations.registry.scopeAfterRemove = scopeAdditionalRoots(ctx, primary, policy.mode)
    const beforeDeny = snapshot(input.storeDir)
    try {
      await registry.add(primary, { path: primary })
      observations.registry.deny = { refused: false, code: null, message: null }
    } catch (error) {
      observations.registry.deny = { refused: true, code: error && error.code ? String(error.code) : 'unknown', message: error instanceof Error ? error.message : String(error) }
    }
    const afterDeny = snapshot(input.storeDir)
    observations.registry.denySideEffectFree = JSON.stringify(beforeDeny) === JSON.stringify(afterDeny)
    observations.registry.beforeAdd = beforeAdd
  }
  const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'))
  observations.peerContract = {
    peerDependencies: pkg.peerDependencies || {},
    dependencies: Object.keys(pkg.dependencies || {}).filter(name => name.startsWith('@deepseek-ai/')),
    optionalDependencies: Object.keys(pkg.optionalDependencies || {}).filter(name => name.startsWith('@deepseek-ai/')),
  }
  return observations
}

async function installedExport(prefix, name) {
  const files = readdirSync(join(input.pluginRoot, 'lib')).filter(file =>
    file.startsWith(prefix + '-') && /^[\w-]+\.js$/u.test(file))
  if (files.length !== 1) throw new Error('ambiguous installed chunk: ' + prefix)
  const mod = await import(pathToFileURL(join(input.pluginRoot, 'lib', files[0])).href)
  const found = Object.values(mod).filter(value => typeof value === 'function' && value.name === name)
  if (found.length !== 1) throw new Error('installed export unavailable: ' + name)
  return found[0]
}

async function taskSftp(ctx) {
  if (input.direct !== true && !ctx?.get('multiRootWorktrees')?.compositionMounted) throw new Error('composition unavailable')
  const guest = input.guest
  const windows = process.platform === 'win32'
  if (windows && (!guest || !/^\/var\/lib\/s66-readonly\/[0-9a-f]{64}$/u.test(input.sample))) {
    throw new Error('disposable Windows sample required')
  }
  let bridge, client, version, staleDenied
  try {
    if (input.backend === 'wsl-bridge') {
      output.stage = 'bridge-load'
      const probe = await installedExport('wsl-deployment', 'probeWslRuntime')
      const create = await installedExport('wsl-bridge-runtime', 'createWslInitiator')
      const convert = await installedExport('windows-credentials', 'toDeploymentManifest')
      const digest = await installedExport('ssh-environment', 'environmentDigest')
      output.stage = 'bridge-runtime'
      const facts = await probe({ distribution: 'Ubuntu', node: guest.ubuntu.node, ssh: guest.ubuntu.ssh })
      const environmentId = 'fixture-box'
      const { manifest } = convert({ schemaVersion: 2, revision: 1, bindings: [], environments: [{
        environmentId, platform: 'linux', endpoint: { hostname: '127.0.0.1', port: guest.port, user: 'fixture' },
        credential: { kind: 'ssh-config', alias: 'fixture' }, hostKey: guest.hostKey, helper: null,
        transfer: { maxBytes: 1024 * 1024, timeoutMs: 30_000 },
      }] }, '<isolated-s66>', facts.identity)
      output.stage = 'bridge-rebind'
      bridge = create({ facts, pin: guest.ubuntu.bridge, logger: { debug() {}, warn() {} } }).runtime
      await bridge.rebind(manifest)
      if (!bridge.capability.eligible) throw new Error('missing WSL Bridge ACK')
      const expected = digest(manifest.environments[0])
      try { await bridge.openSftp(environmentId, undefined, '0'.repeat(64)) }
      catch (error) { staleDenied = error.code === 'binding-changed' && bridge.sftpGenerationOf(environmentId) === 'stale' }
      output.stage = 'bridge-open'
      const opened = await bridge.openSftp(environmentId, undefined, expected)
      client = opened.client
      version = opened.version.version
    } else {
      const Client = await installedExport('ssh-environment', 'SftpClient')
      client = Client.connect(windows ? 'fixture' : 's66-local', {
        ssh: windows ? join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe') : input.sshPath,
        configFile: windows ? guest.config : input.configFile,
      })
      version = (await client.init()).version
    }
    const readDigest = async () => {
      const handle = await client.open(input.sample, 1)
      try { return createHash('sha256').update(await client.read(handle, 0, 128)).digest('hex') }
      finally { await client.close(handle) }
    }
    output.stage = 'sftp-read'
    const digest = await readDigest()
    if (windows && digest !== guest.digest) throw new Error('wrong guest sample')
    let denial
    output.stage = 'sftp-deny-and-reread'
    try { await client.remove(input.sample) } catch (error) { denial = error.code }
    return { version, digest, denial, staleDenied, unchanged: await readDigest() === digest }
  } finally {
    if (bridge) await bridge.disposeAll()
    else await client?.dispose()
  }
}

async function taskBaseline(ctx, agentHandle) {
  const services = {
    fs: ctx.get('fs') !== undefined || ctx.fs !== undefined,
    sandbox: ctx.get('sandbox') !== undefined || ctx.sandbox !== undefined,
    shell: ctx.get('shell') !== undefined || ctx.shell !== undefined,
    multiRootRegistry: (ctx.get('multiRootRegistry') || ctx.multiRootRegistry) !== undefined,
    multiRootCompat: (ctx.get('multiRootCompat') || ctx.multiRootCompat) !== undefined,
  }
  const policy = ctx.sandboxPolicy.resolve({ session: agentHandle.agent.session })
  const target = join(input.workspace, 'native-baseline-write.txt')
  let write = { ok: false }
  try {
    await ctx.fs.writeText(await ctx.fs.resolve(target), 'native-ok', undefined, undefined, policy)
    write = { ok: existsSync(target) && readFileSync(target, 'utf8') === 'native-ok' }
  } catch (error) {
    write = { ok: false, error: errInfo(error) }
  }
  return { services, write, observedFile: existsSync(target) }
}

async function main() {
  installPluginResolution(input.pluginRoot)
  if (input.task === 'inspect') {
    const mod = await import(pathToFileURL(input.modulePath).href)
    const fn = mod[input.exportName]
    if (typeof fn !== 'function') throw Object.assign(new Error('missing export ' + input.exportName), { code: 'EXPORT_MISSING' })
    output = { ok: true, stage: 'inspect', observations: await fn() }
    writeOut()
    return
  }
  if (input.task === 'sftp' && input.direct === true) {
    output.stage = 'sftp'
    output = { ok: true, stage: 'sftp', observations: await taskSftp(undefined) }
    writeOut()
    return
  }
  const booted = await bootProfile(input)
  const ctx = booted.ctx
  try {
    const agentHandle = await createAgent(ctx, input.workspace)
    let observations
    try {
      if (input.task === 'commands-005') observations = await taskCommands005(ctx, agentHandle)
      else if (input.task === 'commands-022') observations = await taskCommands022(ctx, agentHandle)
      else if (input.task === 'compat') observations = await taskCompat(ctx, agentHandle)
      else if (input.task === 'sftp') observations = await taskSftp(ctx)
      else if (input.task === 'baseline') observations = await taskBaseline(ctx, agentHandle)
      else throw new Error('unknown probe task ' + input.task)
    } finally {
      try { await agentHandle.dispose() } catch {}
    }
    output = { ok: true, stage: input.task, observations }
  } finally {
    try { if (ctx.fiber && typeof ctx.fiber.dispose === 'function') await ctx.fiber.dispose() } catch {}
    if (output.ok) writeOut()
  }
}

main().catch(error => {
  output = { ...output, ok: false, stage: output.stage === 'start' ? 'boot' : output.stage, error: input.task === 'commands-022'
    ? { code: ['AGENTS_UNAVAILABLE', 'COMMANDS_UNAVAILABLE', 'APP_BOOT_UNSUPPORTED', 'MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND']
      .includes(error?.code) ? error.code : 'COMMAND_PROBE_FAILED' }
    : errInfo(error) }
  try { writeOut() } catch {}
  process.exitCode = 1
})
`

async function runProbe(context, runtimeEntry, task, extraInput, env, policy) {
  const probeDir = mkdtempSync(join(context.scratchRoot, 'cli-probe-'))
  const scriptPath = join(probeDir, 'probe.mjs')
  const inputPath = join(probeDir, 'input.json')
  const outputPath = join(probeDir, 'output.json')
  writeFileSync(scriptPath, PROBE_SCRIPT)
  writeFileSync(inputPath, JSON.stringify({
    task,
    outputPath,
    home: context.home,
    workspace: context.workspace ?? resolve(context.scratchRoot),
    runtime: { cli: runtimeEntry.cli, packageRoot: runtimeEntry.packageRoot, version: runtimeEntry.version },
    sessionId: `dsh-cert-${task}-${process.pid}`,
    ...extraInput,
  }, null, 2))
  try {
    const run = await runBounded(process.execPath, [scriptPath, inputPath], {
      cwd: probeDir,
      env: { ...env, HOME: context.home, USERPROFILE: context.home, DSH_HOME: context.home },
      timeoutMs: Math.min(policy.timeoutMs, 120_000),
      maxBytes: Math.min(policy.maxLogBytes, 4 * 1024 * 1024),
    })
    let parsed
    if (existsSync(outputPath)) {
      try { parsed = JSON.parse(readFileSync(outputPath, 'utf8')) } catch { parsed = undefined }
    }
    if (task === 'commands-022') {
      // The Host may log command input or a thrown diagnostic. Do not forward
      // stdout, stderr, tails or arbitrary error messages even on failure.
      const { code, signal, timedOut, interrupted, overflow } = run
      return { ok: parsed?.ok === true && code === 0 && !signal && !timedOut && !interrupted && !overflow,
        run: { code, signal, timedOut, interrupted, overflow }, output: parsed }
    }
    return { ok: parsed?.ok === true, run, output: parsed }
  } finally {
    rmSync(probeDir, { recursive: true, force: true })
  }
}

/** Resolve the exact runtime's four SSH peer packages and the real ssh client. */
export async function probeSshPeers(context, runtimeEntry, env, policy) {
  const anchor = runtimeAnchor(runtimeEntry)
  const require = createRequire(anchor)
  const resolved = []
  const missing = []
  const mismatched = []
  for (const name of REMOTE_SSH_PEERS) {
    try {
      const manifestPath = require.resolve(`${name}/package.json`)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (manifest.version === normalizeVersion(String(context.version))) resolved.push({ name, version: manifest.version, root: dirname(manifestPath) })
      else mismatched.push(`${name}@${manifest.version}`)
    } catch {
      missing.push(name)
    }
  }
  const ssh = findSshClient(env)
  let sshRun
  let sshVersion
  if (ssh !== undefined) {
    sshRun = await runBounded(ssh, ['-V'], {
      cwd: context.scratchRoot,
      env: { ...env, HOME: context.home, USERPROFILE: context.home },
      timeoutMs: Math.min(policy.timeoutMs, 10_000),
      maxBytes: Math.min(policy.maxLogBytes, 256 * 1024),
    })
    const output = `${sshRun.stdout}\n${sshRun.stderr}`.trim()
    sshVersion = /OpenSSH_[^\s]+/u.exec(output)?.[0] ?? output.slice(0, 120)
  }
  return {
    packages: [...REMOTE_SSH_PEERS],
    resolved,
    missing,
    mismatched,
    sshPath: ssh,
    sshVersion,
    sshOk: ssh !== undefined && sshRun?.code === 0 && typeof sshVersion === 'string' && /OpenSSH/u.test(sshVersion),
    sshRun,
  }
}

/** Probe real OpenSSH refusal of an unresolvable peer inside an isolated home. */
export async function probeSshRefusal(context, sshPath, env, policy) {
  const base = isolatedProbeDir(context, 'ssh-probe')
  try {
    const home = join(base, 'home')
    mkdirSync(home)
    const before = snapshotDirectory(base)
    const run = await runBounded(sshPath, [
      '-F', NULL_DEVICE,
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=1',
      '-o', 'StrictHostKeyChecking=no',
      '-o', `UserKnownHostsFile=${NULL_DEVICE}`,
      '-o', `GlobalKnownHostsFile=${NULL_DEVICE}`,
      'dsh-cert-nonexistent.invalid',
      'true',
    ], {
      cwd: base,
      env: { ...env, HOME: home, USERPROFILE: home },
      timeoutMs: Math.min(policy.timeoutMs, 8_000),
      maxBytes: Math.min(policy.maxLogBytes, 256 * 1024),
    })
    const after = snapshotDirectory(base)
    const zero = JSON.stringify(before) === JSON.stringify(after)
    return { refused: run.code !== 0, code: run.code, zeroSideEffect: zero, stdoutTail: run.stdoutTail, stderrTail: run.stderrTail }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

async function waitForLoopbackPort(port, daemon, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const exited = daemon.exitInfo()
    if (exited !== undefined) {
      throw new Error(`loopback sshd exited before listening (exit ${exited.code ?? 'unknown'})`)
    }
    const connected = await new Promise(resolveSocket => {
      const socket = connect({ host: '127.0.0.1', port })
      const finish = value => {
        socket.removeAllListeners()
        socket.destroy()
        resolveSocket(value)
      }
      socket.once('connect', () => finish(true))
      socket.once('error', () => finish(false))
    })
    if (connected) return
    await delay(100)
  }
  throw new Error('loopback sshd did not listen before timeout')
}

/*
 * The throwaway loopback sshd serves only read-only SFTP (internal-sftp -R)
 * for one pinned key and one generated sample. It starts from PATH-resolved
 * OpenSSH tools so no host-specific installation path is assumed, and the
 * daemon/keys/directory are torn down in the same finally block on any exit.
 */
export async function probePackedSftp(context, runtime, env, policy, options = {}) {
  const platform = options.platform ?? process.platform
  const tools = options.tools ?? loopbackSftpTools(env, platform)
  if (tools === undefined) {
    return { checks: [], blockedReason: loopbackSftpPrerequisite(env, platform) ?? 'OpenSSH loopback tools unavailable' }
  }
  const username = userInfo().username
  if (!/^[\w.-]+$/u.test(username)) throw new Error('unsupported fixture account')
  const dir = realpathSync(mkdtempSync(join(context.scratchRoot, 'sftp-')))
  const sample = join(dir, 'sample')
  const host = join(dir, 'host')
  const key = join(dir, 'client')
  const known = join(dir, 'known')
  const configFile = join(dir, 'config')
  const serverConfig = join(dir, 'sshd_config')
  const toolDirs = [...new Set([tools.sshd, tools.ssh, tools.sshKeygen].map(tool => dirname(tool)))]
  const isolated = { PATH: toolDirs.join(':'), HOME: dir }
  let daemon
  let stopped
  let checks
  try {
    if (/["\r\n%\\]/u.test(dir)) throw new Error('unsupported fixture path')
    for (const file of [host, key]) {
      const generated = await runBounded(tools.sshKeygen, ['-q', '-t', 'ed25519', '-N', '', '-f', file], { env: isolated, timeoutMs: 10_000 })
      if (generated.code !== 0) throw new Error('temporary identity unavailable')
    }
    const port = await new Promise((accept, reject) => {
      const server = createServer()
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const bound = server.address().port
        server.close(() => accept(bound))
      })
    })
    const put = (file, data) => writeFileSync(file, data + '\n', { mode: 0o600 })
    put(sample, randomUUID())
    const digest = sha256File(sample)
    put(known, '[127.0.0.1]:' + port + ' ' + readFileSync(host + '.pub', 'utf8').split(' ').slice(0, 2).join(' '))
    put(configFile, [
      'Host s66-local', 'HostName 127.0.0.1', 'Port ' + port, 'User ' + username,
      'IdentityFile "' + key + '"', 'IdentitiesOnly yes', 'IdentityAgent none',
      'UserKnownHostsFile "' + known + '"', 'GlobalKnownHostsFile /dev/null',
      'ConnectTimeout 5', 'StrictHostKeyChecking yes', 'BatchMode yes',
    ].join('\n'))
    put(serverConfig, [
      'ListenAddress 127.0.0.1', 'Port ' + port, 'AllowUsers ' + username,
      'HostKey "' + host + '"', 'PidFile "' + join(dir, 'pid') + '"',
      'AuthorizedKeysFile "' + key + '.pub"', 'AuthenticationMethods publickey',
      'UsePAM no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no',
      'PermitUserRC no', 'PermitTTY no', 'DisableForwarding yes',
      'Subsystem sftp internal-sftp', 'ForceCommand internal-sftp -R',
    ].join('\n'))
    daemon = startSupervisedProcess(tools.sshd, ['-D', '-e', '-f', serverConfig], { env: isolated, cwd: dir })
    await waitForLoopbackPort(port, daemon)
    const probe = await runProbe(context, runtime, 'sftp', {
      pluginRoot: options.pluginRoot ?? context.pluginRoot,
      sample,
      configFile,
      sshPath: tools.ssh,
      ...(options.direct === true ? { direct: true } : {}),
    }, env, policy)
    const obs = probe.output?.observations
    const unchanged = existsSync(sample) && sha256File(sample) === digest
    const read = probe.ok && probe.run.code === 0 && obs?.version === 3 && obs.digest === digest
    const ids = { read: 'packed-sftp-read', deny: 'packed-sftp-deny', ...(options.checkIds ?? {}) }
    checks = [
      check(ids.read, 'allow', 'installed SFTP v3 reads the exact fixture over pinned OpenSSH', 'matched', read ? 'matched' : 'unverified', read ? 'pass' : 'fail'),
      denyCheck(ids.deny, 'read-only SFTP rejects removal and retains identical bytes',
        'SSH_FX_PERMISSION_DENIED', String(obs?.denial), obs?.denial === 3, 'sftp-permission-denied', unchanged),
    ]
  } finally {
    try { stopped = await daemon?.stop() } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  if (!stopped?.ok) throw new Error('loopback fixture cleanup failed')
  return { checks }
}

/** Run the real installed-module SFTP task against the Windows guest fixture. */
export async function probeGuestSftp(context, runtime, env, policy, options = {}) {
  const backend = options.backend ?? context.backend
  if (!['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend)) {
    return { blockedReason: `unsupported Windows guest SFTP backend ${String(backend)}` }
  }
  let guest = options.guest
  if (guest === undefined) {
    const fixture = guestFixtureFor(env, backend)
    if (!fixture.ok) return { blockedReason: fixture.reason }
    guest = fixture.guest
  } else {
    const reasons = validateWindowsGuestProfile(guest, backend)
    if (reasons.length > 0) return { blockedReason: `Windows guest fixture is incomplete: ${reasons.join('; ')}` }
  }
  const probe = await runProbe(context, runtime, 'sftp', {
    pluginRoot: options.pluginRoot ?? context.pluginRoot,
    backend,
    guest,
    sample: guest.sample,
    ...(options.direct === true ? { direct: true } : {}),
  }, env, policy)
  const obs = probe.output?.observations
  const read = probe.ok && probe.run.code === 0 && obs?.version === 3 && obs.digest === guest.digest
  const code = probe.output?.error?.code
  const diagnostic = [probe.output?.stage ?? 'no-output', /^[a-z0-9_-]{1,64}$/i.test(String(code)) ? code : 'unknown'].join('/')
  return { probe, obs, guest, read, diagnostic }
}

export { runProbe }
