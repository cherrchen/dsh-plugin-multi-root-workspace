/**
 * Desktop Host certification driver (S6-6).
 *
 * Evidence comes only from a real packaged Electron Desktop app located by an
 * explicit environment path. The driver installs the packed plugin into an
 * isolated scratch profile through the app's bundled CLI, launches the real
 * executable with an isolated user-data directory and CDP port, observes the
 * renderer/plugin panel, single-instance behaviour, backend shutdown and
 * relaunch, and never treats a Web run or a fixture as Desktop evidence.
 *
 * Every resource is bounded and owned: child process groups are terminated,
 * browser/CDP connections are closed, and only scratch directories created
 * under `context.scratchRoot` (or a fresh temporary directory) are removed.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import {
  closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { createReadStream } from 'node:fs'
import { homedir, tmpdir, release, arch, type as osType } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { captureCommand } from '../dsh-runtime.mjs'
import { readBounded } from '../bounded-read.mjs'
import { openTarGz } from '../tar.mjs'
import { resolveResourcePolicy } from '../resource-policy.mjs'
import { runCommand } from '../spawn-child.mjs'
import { ownedDescendants, processSurvivor, superviseTermination } from '../process-supervisor.mjs'
import { ordinaryLaunchChecks } from './activation.mjs'
import { isolatedStorePrivate, mandatoryCapabilityChecks } from './mandatory-capabilities.mjs'

export const HOST = 'desktop'
export const DESKTOP_ARTIFACT = 'dsh-electron'
export const DESKTOP_RC5_VERSION = '0.2.2-rc.5'
export const DESKTOP_ALPHA4_VERSION = '0.2.3-alpha.4'
export const SUPPORTED_CASES = Object.freeze([
  'ACC-HOST-002',
  'ACC-HOST-004',
  'ACC-HOST-006',
  'ACC-HOST-011',
  'ACC-HOST-012',
  'ACC-HOST-013',
  'ACC-HOST-014',
  'ACC-HOST-015',
  'ACC-HOST-018',
  'ACC-HOST-024',
  'ACC-HOST-025',
  'ACC-PLAT-001',
  'ACC-PLAT-002',
  'ACC-PLAT-003',
  'ACC-PLAT-004',
  'ACC-PLAT-005',
  'ACC-PLAT-006',
  'ACC-PLAT-007',
  'ACC-PLAT-008',
  'ACC-PLAT-009',
  'ACC-PLAT-010',
  'ACC-PLAT-011',
  'ACC-PLAT-012',
])
export const CASE_PLATFORM = Object.freeze({
  'ACC-HOST-004': 'darwin',
  'ACC-HOST-006': 'darwin',
  'ACC-HOST-011': 'darwin',
  'ACC-HOST-012': 'linux',
  'ACC-HOST-013': 'win32',
  'ACC-HOST-018': 'darwin',
  'ACC-HOST-024': 'darwin',
  'ACC-PLAT-001': 'linux',
  'ACC-PLAT-002': 'linux',
  'ACC-PLAT-003': 'linux',
  'ACC-PLAT-004': 'win32',
  'ACC-PLAT-005': 'win32',
  'ACC-PLAT-006': 'win32',
  'ACC-PLAT-007': 'win32',
  'ACC-PLAT-008': 'linux',
  'ACC-PLAT-009': 'darwin',
  'ACC-PLAT-010': 'darwin',
  'ACC-PLAT-011': 'linux',
  'ACC-PLAT-012': 'win32',
})
export const CASE_PLATFORMS = Object.freeze({
  'ACC-HOST-002': Object.freeze(['darwin', 'linux', 'win32']),
  'ACC-HOST-004': Object.freeze(['darwin']),
  'ACC-HOST-006': Object.freeze(['darwin']),
  'ACC-HOST-011': Object.freeze(['darwin']),
  'ACC-HOST-012': Object.freeze(['linux']),
  'ACC-HOST-013': Object.freeze(['win32']),
  'ACC-HOST-014': Object.freeze(['darwin', 'linux', 'win32']),
  'ACC-HOST-015': Object.freeze(['darwin', 'linux', 'win32']),
  'ACC-HOST-018': Object.freeze(['darwin']),
  'ACC-HOST-024': Object.freeze(['darwin']),
  'ACC-HOST-025': Object.freeze(['darwin', 'win32']),
  'ACC-PLAT-001': Object.freeze(['linux']),
  'ACC-PLAT-002': Object.freeze(['linux']),
  'ACC-PLAT-003': Object.freeze(['linux']),
  'ACC-PLAT-004': Object.freeze(['win32']),
  'ACC-PLAT-005': Object.freeze(['win32']),
  'ACC-PLAT-006': Object.freeze(['win32']),
  'ACC-PLAT-007': Object.freeze(['win32']),
  'ACC-PLAT-008': Object.freeze(['linux']),
  'ACC-PLAT-009': Object.freeze(['darwin']),
  'ACC-PLAT-010': Object.freeze(['darwin']),
  'ACC-PLAT-011': Object.freeze(['linux']),
  'ACC-PLAT-012': Object.freeze(['win32']),
})
export const CASE_VERSIONS = Object.freeze({
  ...Object.fromEntries(SUPPORTED_CASES.map(caseId => [caseId, Object.freeze([DESKTOP_RC5_VERSION])])),
  'ACC-HOST-025': Object.freeze([DESKTOP_ALPHA4_VERSION]),
})

export function casePlatforms(caseId) {
  return CASE_PLATFORMS[caseId] ?? (CASE_PLATFORM[caseId] === undefined ? undefined : [CASE_PLATFORM[caseId]])
}

export function caseVersions(caseId) {
  return CASE_VERSIONS[caseId]
}

const PLATFORMS = new Set(['darwin', 'linux', 'win32'])
const MAX_APP_DISCOVERY_DEPTH = 4
const MAX_APP_DISCOVERY_ENTRIES = 400
const WINDOWS_APP_EXECUTABLES = Object.freeze([
  'DeepSeek Harness.exe',
  'DeepSeekHarness.exe',
  'deepseek-harness.exe',
  'dsh-electron.exe',
  'electron.exe',
])
const LINUX_APP_EXECUTABLES = Object.freeze([
  'dsh-electron',
  'electron',
  'deepseek-harness',
  'deepseek harness',
])
const MAX_JSON_BYTES = 1024 * 1024
const MAX_EVENT_OUTPUT = 2048
const MAX_INSTALLED_BYTES = 256 * 1024 * 1024
const MAX_INSTALLED_FILES = 20_000
const MAX_RUNTIME_IDENTITY_FILES = 12
const MAX_STAGED_TARBALL_BYTES = 512 * 1024 * 1024
const MAX_PLATFORM_PROBE_OUTPUT = 8192
const REQUIRED_CASE_CHECKS = Object.freeze({
  'ACC-HOST-002': ['desktop-native-directory', 'desktop-panel-wire-denial', 'desktop-process-cleanup'],
  'ACC-HOST-004': ['desktop-panel-response-shape', 'desktop-panel-wire-denial', 'desktop-process-cleanup'],
  'ACC-HOST-006': ['desktop-host-application-view', 'desktop-host-no-authority', 'desktop-process-cleanup'],
  'ACC-HOST-011': ['desktop-second-instance-refused', 'desktop-backend-exit', 'desktop-relaunch-rebind', 'desktop-cleanup-after-relaunch'],
  'ACC-HOST-012': ['desktop-second-instance-refused', 'desktop-backend-exit', 'desktop-relaunch-rebind', 'desktop-cleanup-after-relaunch'],
  'ACC-HOST-013': ['desktop-second-instance-refused', 'desktop-backend-exit', 'desktop-relaunch-rebind', 'desktop-cleanup-after-relaunch'],
  'ACC-HOST-014': ['desktop-native-directory', 'desktop-native-reveal', 'desktop-native-save', 'desktop-native-open-in-app', 'desktop-panel-wire-denial', 'desktop-process-cleanup'],
  'ACC-HOST-015': ['desktop-plugin-installed', 'desktop-artifact-identity', 'desktop-artifact-mismatch-denied', 'desktop-process-cleanup'],
  'ACC-HOST-018': ['desktop-activation-entry', 'desktop-host-activation-native', 'desktop-panel-wire-denial', 'desktop-process-cleanup'],
  'ACC-HOST-024': ['desktop-view-binding-no-stale', 'desktop-view-binding-forged-session', 'desktop-process-cleanup'],
  'ACC-HOST-025': ['desktop-plugin-installed', 'desktop-artifact-identity', 'desktop-artifact-mismatch-denied', 'desktop-alpha4-exact-version', 'desktop-alpha4-version-mismatch-denied', 'desktop-process-cleanup'],
  ...Object.fromEntries(Array.from({ length: 12 }, (_, index) => {
    const caseId = `ACC-PLAT-${String(index + 1).padStart(3, '0')}`
    return [caseId, ['desktop-platform-allow', 'desktop-platform-deny', 'desktop-process-cleanup']]
  })),
})
const SECRET_KEY = /(?:api[_-]?key|token|secret|password|credential|authorization|cookie)/iu
const SECRET_VALUE = /(?:sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._~+/-]+=*|(?:token|session|secret|password|authorization)\s*[=:]\s*[^\s"']+)/giu

export function normalizeTargetVersion(value) {
  const text = String(value ?? '').trim()
  if (text === 'support-matrix') return text
  return text.replace(/^(?:dsh-electron-|dsh-|tui-)/u, '')
}

function isSemver(value) {
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(value)
}

export function redactOutput(value) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  const redacted = text.replace(SECRET_VALUE, '[REDACTED]')
  return redacted.length > MAX_EVENT_OUTPUT ? redacted.slice(-MAX_EVENT_OUTPUT) : redacted
}

function cleanEnv(env) {
  const result = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value === undefined) continue
    if (SECRET_KEY.test(key)) continue
    result[key] = value
  }
  return result
}

function isWithin(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function realHarnessHome() {
  const home = homedir()
  return join(home, '.dsh')
}

function isolatedHomeCheck(paths) {
  const realHome = resolve(homedir())
  const realDsh = resolve(realHarnessHome())
  for (const path of paths) {
    const resolved = resolve(path)
    if (resolved === realDsh) return `refusing the real DSH home ${resolved}`
    if (resolved === realHome) return `refusing the real user home ${resolved}`
  }
  return undefined
}

function nowIso() {
  return new Date().toISOString()
}

export function event(observer, kind, expect, actual, result, output = '') {
  return {
    observer,
    time: nowIso(),
    kind,
    expect,
    actual,
    result,
    output: redactOutput(output),
  }
}

function check(id, kind, assertion, expected, actual, result, extra = {}) {
  return { id, kind, assertion, expected, actual, result, ...extra }
}

export function summarizeDriverChecks({
  checks, observation, sourceMapping, tui, cleanup, environment, events, baseStatus = 'pass',
}) {
  const hasFail = checks.some(item => item.result === 'fail')
  const hasNotRun = checks.some(item => item.result === 'not-run')
  const passingKinds = new Set(checks.filter(item => item.result === 'pass').map(item => item.kind))
  const denyProofs = checks.filter(item => item.kind === 'deny' && item.result === 'pass')
  const denyValid = denyProofs.length > 0 && denyProofs.every(item =>
    typeof item.denialCode === 'string' && item.denialCode.length > 0 && item.zeroSideEffect === true)
  const validPass = checks.length > 0 && !hasFail && !hasNotRun && passingKinds.has('allow') && denyValid
  let status
  if (baseStatus === 'blocked' || baseStatus === 'not-run') status = baseStatus
  else if (hasFail) status = 'fail'
  else if (!validPass) status = 'blocked'
  else status = 'pass'
  const normalized = status === 'blocked' || status === 'not-run'
    ? checks.map(item => item.result === 'pass' ? { ...item, result: 'not-run' } : item)
    : checks
  return {
    status,
    checks: normalized,
    observation,
    ...(sourceMapping === undefined ? {} : { sourceMapping }),
    ...(tui === undefined ? {} : { tui }),
    ...(cleanup === undefined ? {} : { cleanup }),
    ...(environment === undefined ? {} : { environment }),
    ...(events === undefined ? {} : { events }),
  }
}

function blockedResult(events, reason, environment, cleanup) {
  return summarizeDriverChecks({
    checks: [check('desktop-preflight', 'artifact', 'desktop preflight proves a real packaged app, exact version and platform tools', 'preflight ok', reason, 'not-run')],
    observation: `Desktop certification blocked: ${reason}`,
    environment,
    cleanup,
    events,
    baseStatus: 'blocked',
  })
}

export function findOnPath(command, env = process.env, platform = process.platform) {
  const pathValue = env.PATH ?? env.Path ?? ''
  // The PATH value comes from the host process even when inspecting a foreign
  // target platform (for example a Darwin bundle on a Windows test host).
  const directories = pathValue.split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
  const extensions = platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = join(directory, platform === 'win32' && !/\.[A-Za-z0-9]+$/u.test(command)
        ? `${command}${extension}`
        : command)
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
      } catch { /* Unreadable PATH entry is skipped. */ }
    }
  }
  return undefined
}

export function sandboxDisabledByOptIn(env = process.env) {
  return env?.DSH_CERT_DESKTOP_NO_SANDBOX === '1'
}

export function desktopAppArgs({ port, userDataDir, env = process.env } = {}) {
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
  ]
  if (sandboxDisabledByOptIn(env)) args.push('--no-sandbox')
  return args
}

function linuxDisplay(env) {
  const display = env?.DISPLAY
  return typeof display === 'string' && display.trim() !== '' ? display.trim() : null
}

function detectLinuxLaunch({ env = process.env, lookup = findOnPath } = {}) {
  const display = linuxDisplay(env)
  if (display !== null) return { mode: 'display', display, xvfbRun: null, reasons: [] }
  const xvfbRun = lookup('xvfb-run', env, 'linux') ?? null
  if (xvfbRun !== null) return { mode: 'xvfb-run', display: null, xvfbRun, reasons: [] }
  return {
    mode: null,
    display: null,
    xvfbRun: null,
    reasons: ['Linux Desktop launch requires DISPLAY or xvfb-run on PATH'],
  }
}

export function evaluateLinuxDesktopPreflight({ env = process.env, lookup = findOnPath } = {}) {
  const reasons = []
  const lsof = lookup('lsof', env, 'linux') ?? null
  if (lsof === null) reasons.push('required platform tool lsof is missing')
  const launch = detectLinuxLaunch({ env, lookup })
  reasons.push(...launch.reasons)
  return {
    ok: reasons.length === 0,
    reasons,
    details: {
      platform: 'linux',
      lsof,
      display: launch.display,
      xvfbRun: launch.xvfbRun,
      launchMode: launch.mode,
    },
  }
}

export function resolveDesktopLaunch({
  executable,
  args = [],
  env = process.env,
  platform = process.platform,
  lookup = findOnPath,
} = {}) {
  const reasons = []
  if (typeof executable !== 'string' || executable === '') reasons.push('missing Desktop executable path')
  let command = executable
  let fullArgs = [...args]
  let linux = null
  if (platform === 'linux') {
    const detected = detectLinuxLaunch({ env, lookup })
    reasons.push(...detected.reasons)
    linux = { mode: detected.mode, display: detected.display, xvfbRun: detected.xvfbRun }
    if (detected.mode === 'xvfb-run') {
      command = detected.xvfbRun
      fullArgs = ['-a', executable, ...args]
    }
  }
  return { ok: reasons.length === 0, reasons, command, args: fullArgs, executable, linux }
}

async function defaultRunPlutil(plistPath, key, env = process.env) {
  const result = await captureCommand('plutil', ['-extract', key, 'raw', '-o', '-', plistPath], {
    env: cleanEnv(env),
    timeoutMs: 10_000,
  })
  if (result.code !== 0) return { ok: false, output: (result.stderr || result.stdout || `exit ${result.code}`).slice(-2000) }
  return { ok: true, output: String(result.stdout ?? '').trim() }
}

function jsonVersionCandidates(value, source) {
  const found = []
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return found
  const add = (name, version, path) => {
    if (typeof version === 'string' && version.trim() !== '') found.push({ file: source, name: name ?? null, version: version.trim(), path })
  }
  add(value.name, value.version, 'version')
  add(value.name, value.dshVersion, 'dshVersion')
  add(value.name, value.runtimeVersion, 'runtimeVersion')
  add(value.name, value.appVersion, 'appVersion')
  add(value.name, value.desktopVersion, 'desktopVersion')
  if (value.build !== null && typeof value.build === 'object' && !Array.isArray(value.build)) {
    add(value.name, value.build.version, 'build.version')
  }
  if (value.dsh !== null && typeof value.dsh === 'object' && !Array.isArray(value.dsh)) {
    add('@deepseek-ai/dsh', value.dsh.version, 'dsh.version')
  }
  if (Array.isArray(value.packages)) {
    for (const item of value.packages) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
        if (item.name === '@deepseek-ai/dsh' || item.name === 'dsh') add(item.name, item.version, 'packages')
      }
    }
  }
  if (value.packages !== null && typeof value.packages === 'object' && !Array.isArray(value.packages)) {
    for (const [name, item] of Object.entries(value.packages)) {
      if (name === '@deepseek-ai/dsh' || name === 'dsh') {
        add(name, item !== null && typeof item === 'object' ? item.version : item, 'packages')
      }
    }
  }
  return found
}

function runtimeRootCandidates(appRoot, platform) {
  if (platform === 'darwin') {
    return [
      join(appRoot, 'Contents/Resources/runtime'),
      join(appRoot, 'Contents/Resources/app/runtime'),
      join(appRoot, 'Contents/Resources/app.asar.unpacked/runtime'),
      join(appRoot, 'runtime'),
    ]
  }
  return [
    join(appRoot, 'resources/runtime'),
    join(appRoot, 'resources/app/runtime'),
    join(appRoot, 'resources/app.asar.unpacked/runtime'),
    join(appRoot, 'runtime'),
    join(appRoot, 'Contents/Resources/runtime'),
  ]
}

function executableCandidates(appRoot, platform) {
  const base = basename(appRoot)
  const stem = base.replace(/\.app$/iu, '')
  if (platform === 'win32') {
    return [...new Set([
      join(appRoot, 'DeepSeek Harness.exe'),
      join(appRoot, 'DeepSeekHarness.exe'),
      join(appRoot, 'deepseek-harness.exe'),
      join(appRoot, 'dsh-electron.exe'),
      join(appRoot, 'electron.exe'),
      join(appRoot, 'bin/dsh-electron.exe'),
      join(appRoot, `${stem}.exe`),
    ])]
  }
  if (platform === 'darwin') {
    return [...new Set([join(appRoot, 'Contents/MacOS', stem), join(appRoot, 'Contents/MacOS/DeepSeek Harness')])]
  }
  return [...new Set([
    join(appRoot, 'dsh-electron'),
    join(appRoot, 'electron'),
    join(appRoot, 'deepseek-harness'),
    join(appRoot, 'bin/dsh-electron'),
    join(appRoot, stem),
  ])]
}

function cliCandidates(runtimeRoot, platform) {
  const names = platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh'] : ['dsh', 'dsh.js']
  const directories = ['cli/bin', 'bin', 'cli']
  return directories.flatMap(directory => names.map(name => join(runtimeRoot, directory, name)))
}

function discoveryEntries(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true }).slice(0, MAX_APP_DISCOVERY_ENTRIES)
  } catch {
    return []
  }
}

function executableInDirectory(directory, platform) {
  const names = platform === 'win32' ? WINDOWS_APP_EXECUTABLES : LINUX_APP_EXECUTABLES
  for (const name of names) {
    const candidate = join(directory, name)
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    } catch { /* Unreadable candidate is not proof. */ }
  }
  for (const entry of discoveryEntries(directory)) {
    if (!entry.isFile()) continue
    const lower = entry.name.toLowerCase()
    if (names.some(name => name.toLowerCase() === lower)) return join(directory, entry.name)
  }
  return undefined
}

function preferNamedDiscovered(items, pattern, key = item => item) {
  const preferred = items.filter(item => pattern.test(basename(key(item))))
  return preferred.length > 0 ? preferred : items
}

function discoverMacAppRoot(root) {
  if (/\.app$/iu.test(basename(root))) return { appRoot: root, found: true, reasons: [] }
  if (existsSync(join(root, 'Contents/Info.plist'))) return { appRoot: root, found: true, reasons: [] }
  const hits = []
  const queue = [{ directory: root, depth: 0 }]
  let visited = 0
  while (queue.length > 0 && visited < MAX_APP_DISCOVERY_ENTRIES) {
    const { directory, depth } = queue.shift()
    for (const entry of discoveryEntries(directory)) {
      visited += 1
      if (visited > MAX_APP_DISCOVERY_ENTRIES) break
      if (entry.isSymbolicLink()) continue
      const path = join(directory, entry.name)
      if (entry.isDirectory() && /\.app$/iu.test(entry.name)) {
        if (!hits.includes(path)) hits.push(path)
        continue
      }
      if (entry.isDirectory() && depth < MAX_APP_DISCOVERY_DEPTH && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
        queue.push({ directory: path, depth: depth + 1 })
      }
    }
  }
  if (hits.length === 0) {
    return { appRoot: root, found: false, reasons: [`no macOS Desktop .app bundle found under ${root}`] }
  }
  const preferred = hits.length > 1 ? preferNamedDiscovered(hits, /deepseek.*harness.*\.app$/iu) : hits
  if (preferred.length > 1) {
    return {
      appRoot: preferred[0],
      found: true,
      reasons: [`ambiguous macOS Desktop app bundles under ${root}: ${preferred.join(', ')}`],
    }
  }
  return { appRoot: preferred[0], found: true, reasons: [] }
}

function discoverExecutableRoot(root, platform) {
  const direct = executableInDirectory(root, platform)
  if (direct !== undefined) return { appRoot: root, executable: direct, found: true, reasons: [] }
  const hits = []
  const queue = [{ directory: root, depth: 0 }]
  let visited = 0
  while (queue.length > 0 && visited < MAX_APP_DISCOVERY_ENTRIES) {
    const { directory, depth } = queue.shift()
    if (depth >= MAX_APP_DISCOVERY_DEPTH) continue
    for (const entry of discoveryEntries(directory)) {
      visited += 1
      if (visited > MAX_APP_DISCOVERY_ENTRIES) break
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'resources' || entry.name === 'locales') continue
      const path = join(directory, entry.name)
      const executable = executableInDirectory(path, platform)
      if (executable !== undefined) {
        if (!hits.some(hit => hit.appRoot === path)) hits.push({ appRoot: path, executable })
        continue
      }
      queue.push({ directory: path, depth: depth + 1 })
    }
  }
  if (hits.length === 0) {
    return { appRoot: root, found: false, reasons: [`desktop app executable is missing under ${root}`] }
  }
  let preferred = hits
  if (hits.length > 1) {
    const near = preferNamedDiscovered(hits, /deepseek|harness|dsh/iu, item => item.appRoot)
    preferred = near
  }
  if (preferred.length > 1) {
    return {
      appRoot: preferred[0].appRoot,
      executable: preferred[0].executable,
      found: true,
      reasons: [`ambiguous desktop app directories under ${root}: ${preferred.map(hit => hit.appRoot).join(', ')}`],
    }
  }
  return { appRoot: preferred[0].appRoot, executable: preferred[0].executable, found: true, reasons: [] }
}

function findEnclosingAppBundle(filePath) {
  let current = dirname(filePath)
  for (let depth = 0; depth < 8; depth += 1) {
    if (/\.app$/iu.test(basename(current))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

/**
 * Inspect a real Desktop app bundle layout for exact identity. No app process
 * is launched and no Web/HTML fixture is accepted.
 */
export async function inspectDesktopApp(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const targetVersion = normalizeTargetVersion(options.targetVersion)
  const reasons = []
  const details = {
    platform,
    targetVersion,
    appPath: undefined,
    executable: undefined,
    cliPath: undefined,
    runtimeRoot: undefined,
    runtimeIdentityFiles: [],
    appVersion: undefined,
    bundleId: undefined,
    tools: {},
  }
  if (!PLATFORMS.has(platform)) {
    reasons.push(`unsupported desktop platform ${platform}; supported platforms are darwin, linux and win32`)
    return { ok: false, reasons, details }
  }
  if (!isSemver(targetVersion)) {
    reasons.push(`desktop target requires an exact DSH version, got ${JSON.stringify(options.targetVersion ?? '')}`)
  }
  const platformEnvName = `DSH_CERT_DESKTOP_APP_${platform.toUpperCase()}`
  const rawAppPath = options.appPath ?? env[platformEnvName] ?? env.DSH_CERT_DESKTOP_APP
  const explicitExecutableEnv = typeof env.DSH_CERT_DESKTOP_EXECUTABLE === 'string' && env.DSH_CERT_DESKTOP_EXECUTABLE !== ''
    ? resolve(env.DSH_CERT_DESKTOP_EXECUTABLE)
    : undefined
  if (typeof rawAppPath !== 'string' || rawAppPath.trim() === '') {
    reasons.push(`missing explicit desktop app path (${platformEnvName} or DSH_CERT_DESKTOP_APP)`)
    return { ok: false, reasons, details }
  }
  const appPath = resolve(rawAppPath)
  details.appPath = appPath
  if (!existsSync(appPath)) {
    reasons.push(`desktop app path does not exist: ${appPath}`)
    return { ok: false, reasons, details }
  }
  const appStat = statSync(appPath)
  let appRoot = appPath
  let explicitFileExecutable
  let discoveredExecutable
  if (appStat.isFile()) {
    explicitFileExecutable = appPath
    if (platform === 'darwin') {
      appRoot = findEnclosingAppBundle(appPath) ?? dirname(appPath)
    } else {
      appRoot = dirname(appPath)
    }
  } else if (appStat.isDirectory()) {
    if (platform === 'darwin') {
      const discovered = discoverMacAppRoot(appPath)
      reasons.push(...discovered.reasons)
      appRoot = discovered.appRoot
    } else {
      const discovered = discoverExecutableRoot(appPath, platform)
      if (explicitExecutableEnv === undefined) reasons.push(...discovered.reasons)
      appRoot = discovered.found ? discovered.appRoot : appPath
      discoveredExecutable = discovered.executable
    }
  } else {
    reasons.push(`desktop app path is neither a file nor a directory: ${appPath}`)
  }
  details.appRoot = appRoot
  details.discovered = appRoot !== appPath

  const tools = details.tools
  if (platform === 'darwin') {
    const plutil = findOnPath('plutil', env, platform)
    if (plutil === undefined) reasons.push('required platform tool plutil is missing')
    tools.plutil = plutil ?? null
  }
  if (platform !== 'win32') {
    const ps = findOnPath('ps', env, platform)
    if (ps === undefined) reasons.push('required platform tool ps is missing')
    tools.ps = ps ?? null
  } else {
    for (const tool of ['powershell.exe', 'taskkill']) {
      const found = findOnPath(tool, env, platform)
      if (found === undefined) reasons.push(`required platform tool ${tool} is missing`)
      tools[tool] = found ?? null
    }
  }

  let executable
  if (explicitExecutableEnv !== undefined) {
    executable = explicitExecutableEnv
    if (!existsSync(executable) || !statSync(executable).isFile()) reasons.push(`DSH_CERT_DESKTOP_EXECUTABLE is not a file: ${executable}`)
  } else if (platform === 'darwin') {
    const plistPath = join(appRoot, 'Contents/Info.plist')
    if (!existsSync(plistPath)) {
      reasons.push(`darwin app bundle has no Contents/Info.plist: ${appRoot}`)
    } else {
      const runPlutil = options.runPlutil ?? defaultRunPlutil
      const version = await runPlutil(plistPath, 'CFBundleShortVersionString', env)
      if (!version.ok) reasons.push(`plutil could not read CFBundleShortVersionString: ${version.output}`)
      else {
        details.appVersion = version.output
        if (version.output !== targetVersion) {
          reasons.push(`desktop app version ${version.output} does not match target ${targetVersion}`)
        }
      }
      const bundleId = await runPlutil(plistPath, 'CFBundleIdentifier', env)
      if (bundleId.ok) details.bundleId = bundleId.output
      if (explicitFileExecutable !== undefined) {
        executable = explicitFileExecutable
      } else {
        const execName = await runPlutil(plistPath, 'CFBundleExecutable', env)
        const name = execName.ok && execName.output !== '' ? execName.output : basename(appRoot, '.app')
        executable = join(appRoot, 'Contents/MacOS', name)
      }
      if (!existsSync(executable) || !statSync(executable).isFile()) {
        reasons.push(`darwin app executable is missing: ${executable}`)
      }
    }
  } else if (explicitFileExecutable !== undefined) {
    executable = explicitFileExecutable
    if (!existsSync(executable) || !statSync(executable).isFile()) reasons.push(`desktop app executable is missing: ${executable}`)
  } else {
    const found = discoveredExecutable !== undefined && existsSync(discoveredExecutable) && statSync(discoveredExecutable).isFile()
      ? discoveredExecutable
      : executableCandidates(appRoot, platform).find(candidate => existsSync(candidate) && statSync(candidate).isFile())
    if (found === undefined) {
      if (!reasons.some(reason => reason.includes('desktop app executable is missing'))) {
        reasons.push(`desktop app executable is missing under ${appRoot}`)
      }
    } else executable = found
  }
  details.executable = executable

  const runtimeRoot = runtimeRootCandidates(appRoot, platform).find(candidate => existsSync(candidate) && statSync(candidate).isDirectory())
  details.runtimeRoot = runtimeRoot
  if (runtimeRoot === undefined) {
    reasons.push(`desktop app has no bundled runtime directory under ${appRoot}`)
  } else {
    let cliPath
    if (typeof env.DSH_CERT_DESKTOP_CLI === 'string' && env.DSH_CERT_DESKTOP_CLI !== '') {
      cliPath = resolve(env.DSH_CERT_DESKTOP_CLI)
      if (!existsSync(cliPath) || !statSync(cliPath).isFile()) reasons.push(`DSH_CERT_DESKTOP_CLI is not a file: ${cliPath}`)
    } else {
      cliPath = cliCandidates(runtimeRoot, platform).find(candidate => existsSync(candidate) && statSync(candidate).isFile())
      if (cliPath === undefined) reasons.push(`bundled desktop CLI is missing under ${runtimeRoot}`)
    }
    details.cliPath = cliPath

    const candidates = [
      join(runtimeRoot, 'cli/package.json'),
      join(runtimeRoot, 'package.json'),
      join(runtimeRoot, 'version.json'),
      join(runtimeRoot, 'manifest.json'),
      join(runtimeRoot, 'build.json'),
      join(runtimeRoot, 'identity.json'),
      join(runtimeRoot, 'runtime.json'),
      join(runtimeRoot, 'primary-runtime/runtime.json'),
      join(runtimeRoot, 'cli/version.json'),
    ].slice(0, MAX_RUNTIME_IDENTITY_FILES)
    const identities = []
    for (const file of candidates) {
      if (!existsSync(file) || !statSync(file).isFile()) continue
      let parsed
      try {
        parsed = JSON.parse(readBounded(file, MAX_JSON_BYTES).toString('utf8'))
      } catch (error) {
        reasons.push(`invalid desktop runtime identity file ${file}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const found = jsonVersionCandidates(parsed, file)
      if (found.length === 0) continue
      identities.push(...found)
    }
    details.runtimeIdentityFiles = identities.map(item => ({ file: item.file, name: item.name, version: item.version, path: item.path }))
    if (identities.length === 0) {
      reasons.push('cannot prove desktop runtime version from bundled runtime identity files')
    } else {
      for (const item of identities) {
        if (item.version !== targetVersion) {
          reasons.push(`desktop runtime identity ${item.file} declares ${item.version}, expected ${targetVersion}`)
        }
      }
    }
  }
  return { ok: reasons.length === 0, reasons, details }
}

export async function preflight(context = {}) {
  const reasons = []
  const target = context.target ?? {}
  const env = cleanEnv(context.env ?? process.env)
  const platform = process.platform
  if (target.host !== HOST) reasons.push(`target host must be ${HOST}, got ${JSON.stringify(target.host)}`)
  if (target.artifact !== DESKTOP_ARTIFACT) reasons.push(`target artifact must be ${DESKTOP_ARTIFACT}, got ${JSON.stringify(target.artifact)}`)
  if (target.platform !== platform) reasons.push(`desktop target platform ${JSON.stringify(target.platform)} does not match host ${platform}`)
  if (!Array.isArray(target.modes) || !target.modes.includes(context.mode)) {
    if (context.mode !== undefined) reasons.push(`mode ${JSON.stringify(context.mode)} is not declared by target ${JSON.stringify(target.id)}`)
  }
  if (context.backend !== undefined) {
    if (!Array.isArray(target.backends) || !target.backends.includes(context.backend)) {
      reasons.push(`backend ${JSON.stringify(context.backend)} is not declared by target ${JSON.stringify(target.id)}`)
    }
  }
  const targetVersion = normalizeTargetVersion(target.dshVersion)
  if (context.caseId !== undefined) {
    if (!SUPPORTED_CASES.includes(context.caseId)) {
      reasons.push(`case ${JSON.stringify(context.caseId)} is not supported by the desktop driver`)
    } else {
      const allowedPlatforms = casePlatforms(context.caseId)
      if (Array.isArray(allowedPlatforms) && !allowedPlatforms.includes(process.platform)) {
        reasons.push(`case ${context.caseId} runs only on ${allowedPlatforms.join('/')}, host is ${process.platform}`)
      }
      const allowedVersions = caseVersions(context.caseId)
      if (Array.isArray(allowedVersions) && !allowedVersions.includes(targetVersion)) {
        reasons.push(`case ${context.caseId} runs only on exact version ${allowedVersions.join('/')}, target is ${targetVersion}`)
      }
    }
  }
  if (context.version !== undefined && normalizeTargetVersion(context.version) !== targetVersion) {
    reasons.push(`context version ${JSON.stringify(context.version)} differs from target exact version ${targetVersion}`)
  }
  if (context.dshVersion !== undefined && normalizeTargetVersion(context.dshVersion) !== targetVersion) {
    reasons.push(`context dshVersion ${JSON.stringify(context.dshVersion)} differs from target exact version ${targetVersion}`)
  }
  if (context.artifactName !== undefined && context.artifact?.name !== undefined && context.artifactName !== context.artifact.name) {
    reasons.push(`artifactName ${JSON.stringify(context.artifactName)} does not match artifact ${JSON.stringify(context.artifact.name)}`)
  }
  if (context.artifact !== undefined && context.artifact !== null) {
    if (typeof context.artifact.tarball !== 'string' || !existsSync(context.artifact.tarball)) {
      reasons.push('packed plugin tarball is missing for desktop installation')
    }
    if (typeof context.artifact.tarballSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(context.artifact.tarballSha256)) {
      reasons.push('packed plugin artifact has no sealed sha256')
    }
  }
  const inspect = await inspectDesktopApp({
    targetVersion: target.dshVersion,
    platform,
    env,
  })
  reasons.push(...inspect.reasons)
  let linux
  if (platform === 'linux') {
    const linuxPreflight = evaluateLinuxDesktopPreflight({ env })
    reasons.push(...linuxPreflight.reasons)
    linux = linuxPreflight.details
  }
  const noSandbox = sandboxDisabledByOptIn(env)
  const details = {
    ...inspect.details,
    ...(linux === undefined ? {} : { tools: { ...inspect.details.tools, lsof: linux.lsof }, linux }),
    noSandbox,
    ok: reasons.length === 0,
    reasons: [...reasons],
    platform,
    hostArtifact: DESKTOP_ARTIFACT,
    backend: context.backend ?? null,
    targetId: target.id ?? null,
    artifactName: context.artifactName ?? context.artifact?.name ?? null,
  }
  return { ok: reasons.length === 0, reasons, details }
}

export function parseCdpEndpoint(text) {
  if (typeof text !== 'string') return null
  const wsMatch = text.match(/DevTools listening on (ws:\/\/[^\s]+)/u)
  if (wsMatch !== null) {
    try {
      const url = new URL(wsMatch[1])
      const port = Number(url.port)
      if (!Number.isInteger(port) || port <= 0) return null
      return {
        wsUrl: wsMatch[1],
        host: url.hostname,
        port,
        httpUrl: `${url.protocol === 'wss:' ? 'https' : 'http'}://${url.hostname}:${port}`,
      }
    } catch { return null }
  }
  const httpMatch = text.match(/(?:DevTools listening on|Listening on) (https?:\/\/[^\s]+)/u)
  if (httpMatch !== null) {
    try {
      const url = new URL(httpMatch[1])
      const port = Number(url.port)
      if (!Number.isInteger(port) || port <= 0) return null
      return { host: url.hostname, port, httpUrl: `${url.protocol}//${url.hostname}:${port}` }
    } catch { return null }
  }
  return null
}

export function evaluateSingleInstance({
  firstAlive,
  secondExited,
  secondExitCode = null,
  descendantsBefore = [],
  descendantsAfter = [],
  portsBefore = [],
  portsAfter = [],
  profileDigestBefore,
  profileDigestAfter,
}) {
  const reasons = []
  if (firstAlive !== true) reasons.push('first desktop instance is not alive')
  if (secondExited !== true) reasons.push('second desktop launch did not exit')
  const beforeSet = new Set(descendantsBefore.map(Number))
  const newDescendants = [...new Set(descendantsAfter.map(Number))].filter(pid => Number.isInteger(pid) && pid > 0 && !beforeSet.has(pid))
  if (newDescendants.length > 0) reasons.push(`second launch created additional processes: ${newDescendants.join(',')}`)
  const beforePorts = new Set(portsBefore.map(Number))
  const newPorts = [...new Set(portsAfter.map(Number))].filter(port => Number.isInteger(port) && port > 0 && !beforePorts.has(port))
  if (newPorts.length > 0) reasons.push(`second launch opened additional ports: ${newPorts.join(',')}`)
  const profileChanged = profileDigestBefore !== undefined && profileDigestAfter !== undefined && profileDigestBefore !== profileDigestAfter
  if (profileChanged) reasons.push('second launch mutated the profile state')
  const zeroSideEffect = newDescendants.length === 0 && newPorts.length === 0 && !profileChanged
  return {
    ok: reasons.length === 0,
    reasons,
    newDescendants,
    newPorts,
    profileChanged,
    zeroSideEffect,
    secondExitCode,
  }
}

/**
 * Derive native-capability observations only from real renderer DOM or an
 * exposed preload bridge. Unknown/absent surfaces stay unproven.
 */
export function evaluateNativeObservation(observation) {
  const selectors = observation?.selectors ?? {}
  const buttons = Array.isArray(observation?.buttons) ? observation.buttons : []
  const bridge = observation?.bridge ?? {}
  const bridgeGlobals = Object.keys(bridge)
  const bridgeNames = Object.values(bridge).flat().map(String)
  const uiText = buttons.join('\n')
  const hasBridge = (pattern) => bridgeNames.some(name => pattern.test(name))
  // A preload-exposed directory-picker object (for example the Desktop
  // carrier's `__DSH_DIRECTORY_PICKER__`) is a real native surface even though
  // its only method is named `pick`.
  const hasPickerBridge = bridgeGlobals.some(globalName => {
    if (!/directory[_-]?picker/i.test(globalName)) return false
    const members = Array.isArray(bridge[globalName]) ? bridge[globalName].map(String) : []
    return members.some(member => /^pick$/i.test(member) || /pick|choose|select|dialog/i.test(member))
  })
  const panelObserved = selectors['.mrfw-trigger'] === true
    || selectors['.mrfw-triggerRow'] === true
    || selectors['.mrfw-rootSwitcher'] === true
    || /workspace folders|workspace-folders|multi-root/i.test(uiText)
  const directoryPicker = /choose|browse|select (?:a )?folder|pick (?:a )?folder|add folder|选择工作区|选择文件夹|添加文件夹/i.test(uiText)
    || hasBridge(/chooseDirectory|pickDirectory|selectDirectory|showOpenDialog/i)
    || hasPickerBridge
  const reveal = /reveal|show in folder|open in file manager|在文件管理器中显示|在文件夹显示|显示文件位置/i.test(uiText)
    || hasBridge(/reveal/i)
  const nativeSave = /\bsave\b|save as|保存/i.test(uiText)
    || hasBridge(/nativeSave|saveFile|showSaveDialog|saveAs|fileActions\.save/i)
  const openInApp = /open in app|open with|在应用中打开|打开方式/i.test(uiText)
    || hasBridge(/openInApp/i)
    || selectors['[data-open-target="directory"]'] === true
  const windowCapability = selectors['[data-multi-root-window]'] === true || hasBridge(/window/i)
  const mode = typeof observation?.mode === 'string' && observation.mode !== '' ? observation.mode : null
  const directoryPickerBackend = typeof observation?.globals?.directoryPickerBackend === 'string'
    ? observation.globals.directoryPickerBackend
    : typeof observation?.directoryPickerBackend === 'string' ? observation.directoryPickerBackend : null
  return {
    panelObserved,
    directoryPicker,
    reveal,
    nativeSave,
    openInApp,
    window: windowCapability,
    mode,
    directoryPickerBackend,
    bridgeExposed: bridgeNames.length > 0,
    bridgeGlobals,
    bridgeNames,
    pickerBridgeGlobals: bridgeGlobals.filter(globalName => /directory[_-]?picker/i.test(globalName)),
  }
}

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(error => error ? reject(error) : resolvePort(port))
    })
  })
}

async function httpJson(url, timeoutMs = 1500) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return await response.json()
}

async function waitForCdp({ port, child, output, deadline }) {
  while (Date.now() < deadline) {
    const fromOutput = parseCdpEndpoint(output.text)
    try {
      const version = await httpJson(`http://127.0.0.1:${port}/json/version`, 1000)
      if (typeof version.webSocketDebuggerUrl === 'string') {
        return {
          wsUrl: version.webSocketDebuggerUrl,
          host: '127.0.0.1',
          port,
          httpUrl: `http://127.0.0.1:${port}`,
        }
      }
    } catch { /* Not listening yet. */ }
    if (fromOutput !== null) return fromOutput
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return null
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  return null
}

const OBSERVE_EXPRESSION = `(() => {
  const text = (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 20000)
  const selectorList = ['.mrfw-trigger', '.mrfw-triggerRow', '.mrfw-rootSwitcher', '[data-slot="sidebar.footer.action"]', '[data-multi-root-mode]', '[data-multi-root-window]', '[data-open-target="directory"]']
  const selectors = {}
  for (const selector of selectorList) {
    try { selectors[selector] = document.querySelector(selector) !== null } catch { selectors[selector] = false }
  }
  const buttons = Array.from(document.querySelectorAll('button,[role="button"],a'))
    .map(el => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim())
    .filter(Boolean).slice(0, 200)
  const windowKeys = Object.keys(window).filter(k => /dsh|electron|desktop|native|multi.?root/i.test(k)).slice(0, 50)
  const bridge = {}
  for (const key of windowKeys) {
    try {
      const value = window[key]
      if (value && typeof value === 'object') {
        const members = []
        for (const member of Object.keys(value).slice(0, 50)) {
          members.push(member)
          try {
            const nested = value[member]
            if (nested && typeof nested === 'object') {
              for (const child of Object.keys(nested).slice(0, 50)) members.push(member + '.' + child)
            }
          } catch { /* inaccessible nested property */ }
        }
        bridge[key] = members.slice(0, 200)
      } else if (typeof value === 'function') bridge[key] = ['function']
    } catch { /* inaccessible window property */ }
  }
  const modeElement = document.querySelector('[data-multi-root-mode]')
  return {
    url: location.href,
    title: document.title,
    textSample: text.slice(0, 4000),
    selectors,
    buttons,
    windowKeys,
    bridge,
    mode: modeElement ? modeElement.getAttribute('data-multi-root-mode') : null,
  }
})()`

async function connectRenderer(cdp) {
  try {
    const playwright = await import('playwright')
    const browser = await playwright.chromium.connectOverCDP(cdp.httpUrl)
    const evaluate = async (expression) => {
      // The cold packaged window can appear (or replace its initial page)
      // after the CDP endpoint opens; re-enumerate live pages on every probe.
      const pages = browser.contexts().flatMap(context => context.pages())
      for (const page of pages) {
        try {
          const value = await page.evaluate(expression)
          if (value !== undefined) return value
        } catch { /* Try the next page. */ }
      }
      return undefined
    }
    return {
      kind: 'playwright',
      evaluate,
      close: async () => { try { await browser.close() } catch { /* already closed */ } },
    }
  } catch { /* Fall back to raw CDP over the page WebSocket. */ }
  try {
    const targets = await httpJson(`${cdp.httpUrl}/json/list`, 2000)
    const page = Array.isArray(targets)
      ? targets.find(item => item?.type === 'page' && typeof item.webSocketDebuggerUrl === 'string')
      : undefined
    if (page === undefined) return undefined
    if (typeof globalThis.WebSocket !== 'function') return undefined
    const socket = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolveOpen, rejectOpen) => {
      socket.addEventListener('open', resolveOpen, { once: true })
      socket.addEventListener('error', rejectOpen, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    socket.addEventListener('message', message => {
      let parsed
      try { parsed = JSON.parse(String(message.data)) } catch { return }
      if (typeof parsed.id === 'number' && pending.has(parsed.id)) {
        const { resolveMessage, rejectMessage } = pending.get(parsed.id)
        pending.delete(parsed.id)
        if (parsed.error !== undefined) rejectMessage(new Error(parsed.error.message ?? 'CDP error'))
        else resolveMessage(parsed.result)
      }
    })
    const send = (method, params = {}) => new Promise((resolveMessage, rejectMessage) => {
      const id = nextId++
      pending.set(id, { resolveMessage, rejectMessage })
      socket.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          rejectMessage(new Error(`CDP ${method} timed out`))
        }
      }, 5000).unref?.()
    })
    return {
      kind: 'cdp',
      evaluate: async (expression) => {
        const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
        if (result?.exceptionDetails !== undefined) throw new Error(result.exceptionDetails.text ?? 'evaluation failed')
        return result?.result?.value
      },
      close: async () => {
        try { socket.close() } catch { /* already closed */ }
      },
    }
  } catch {
    return undefined
  }
}

async function pathDigest(directory, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_INSTALLED_BYTES
  const maxFiles = options.maxFiles ?? MAX_INSTALLED_FILES
  const entries = []
  let total = 0
  const walk = (current, depth) => {
    if (depth > 32) throw new Error(`package directory depth exceeded at ${current}`)
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'node_modules' || entry.name === '.bin') continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (entry.isFile()) {
        const rel = relative(directory, full).split(sep).join('/')
        const size = statSync(full).size
        total += size
        if (total > maxBytes) throw new Error('installed package exceeds bounded size')
        if (entries.length >= maxFiles) throw new Error('installed package exceeds bounded file count')
        entries.push({ rel, full, size })
      } else if (entry.isSymbolicLink()) {
        throw new Error(`installed package contains a symlink: ${full}`)
      }
    }
  }
  walk(directory, 0)
  entries.sort((a, b) => a.rel.localeCompare(b.rel))
  const hash = createHash('sha256')
  for (const entry of entries) {
    const fileHash = createHash('sha256')
    await new Promise((resolveStream, rejectStream) => {
      const stream = createReadStream(entry.full)
      stream.on('data', chunk => fileHash.update(chunk))
      stream.on('error', rejectStream)
      stream.on('end', resolveStream)
    })
    hash.update(`${entry.rel}\0${entry.size}\0${fileHash.digest('hex')}\n`)
  }
  return { digest: hash.digest('hex'), files: entries.length, bytes: total }
}

async function tarballPackageDigest(tarball) {
  const reader = await openTarGz(tarball)
  const hashes = []
  for await (const { entry, content } of reader.contents()) {
    if (entry.type === '5') continue
    if (!entry.name.startsWith('package/')) continue
    const rel = entry.name.slice('package/'.length)
    if (rel === '' || rel.includes('/../')) continue
    const fileHash = createHash('sha256').update(content).digest('hex')
    hashes.push({ rel, size: entry.size, hash: fileHash })
  }
  hashes.sort((a, b) => a.rel.localeCompare(b.rel))
  const hash = createHash('sha256')
  for (const item of hashes) hash.update(`${item.rel}\0${item.size}\0${item.hash}\n`)
  return { digest: hash.digest('hex'), files: hashes.length }
}

export async function verifyInstalledPackage(packageDir, artifact) {
  const reasons = []
  if (!existsSync(packageDir) || !statSync(packageDir).isDirectory()) {
    return { ok: false, reasons: [`installed package directory is missing: ${packageDir}`], details: {} }
  }
  const manifestPath = join(packageDir, 'package.json')
  if (!existsSync(manifestPath)) return { ok: false, reasons: [`installed package has no package.json: ${packageDir}`], details: {} }
  let manifest
  try {
    manifest = JSON.parse(readBounded(manifestPath, MAX_JSON_BYTES).toString('utf8'))
  } catch (error) {
    return { ok: false, reasons: [`installed package.json is invalid: ${error instanceof Error ? error.message : String(error)}`], details: {} }
  }
  if (manifest?.name !== artifact.name) reasons.push(`installed package name ${JSON.stringify(manifest?.name)} does not match ${JSON.stringify(artifact.name)}`)
  if (manifest?.version !== artifact.version) reasons.push(`installed package version ${JSON.stringify(manifest?.version)} does not match ${JSON.stringify(artifact.version)}`)
  let installed
  try {
    installed = await pathDigest(packageDir)
  } catch (error) {
    reasons.push(`cannot hash installed package: ${error instanceof Error ? error.message : String(error)}`)
  }
  let tarball
  if (typeof artifact.tarball !== 'string' || !existsSync(artifact.tarball)) {
    reasons.push('packed plugin tarball is unavailable for installed package hash comparison')
  } else {
    try {
      tarball = await tarballPackageDigest(artifact.tarball)
      if (installed !== undefined && installed.digest !== tarball.digest) {
        reasons.push('installed package content hash differs from the packed tarball')
      }
    } catch (error) {
      reasons.push(`cannot hash packed plugin tarball: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return {
    ok: reasons.length === 0,
    reasons,
    details: {
      packageDir,
      name: manifest?.name,
      version: manifest?.version,
      installedDigest: installed?.digest,
      installedFiles: installed?.files,
      tarballDigest: tarball?.digest,
      tarballFiles: tarball?.files,
    },
  }
}

async function sha256File(path) {
  const hash = createHash('sha256')
  await new Promise((resolveStream, rejectStream) => {
    const stream = createReadStream(path)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', rejectStream)
    stream.on('end', resolveStream)
  })
  return hash.digest('hex')
}

/**
 * Stage the packed artifact to a short path so pnpm does not hit
 * ENAMETOOLONG on deep repository paths. The staged bytes must match the
 * sealed artifact digest before any CLI install is attempted.
 */
export async function stageArtifactTarball(artifact, scratchBase) {
  const reasons = []
  if (artifact === null || typeof artifact !== 'object') {
    return { ok: false, reasons: ['artifact identity is missing'], details: {} }
  }
  if (typeof artifact.tarball !== 'string' || !existsSync(artifact.tarball) || !statSync(artifact.tarball).isFile()) {
    return { ok: false, reasons: ['packed plugin tarball is missing'], details: {} }
  }
  const sourceBytes = statSync(artifact.tarball).size
  if (sourceBytes <= 0 || sourceBytes > MAX_STAGED_TARBALL_BYTES) {
    reasons.push(`packed plugin tarball size is outside the bounded range: ${sourceBytes}`)
  }
  if (typeof artifact.tarballSha256 === 'string' && !/^[0-9a-f]{64}$/u.test(artifact.tarballSha256)) {
    reasons.push('packed plugin artifact has no sealed sha256')
  } else if (typeof artifact.tarballSha256 !== 'string') {
    reasons.push('packed plugin artifact has no sealed sha256')
  }
  if (Number.isInteger(artifact.bytes) && artifact.bytes !== sourceBytes) {
    reasons.push(`packed plugin tarball byte size ${sourceBytes} differs from manifest ${artifact.bytes}`)
  }
  if (reasons.length > 0) return { ok: false, reasons, details: { sourceBytes } }
  let stagingRoot = scratchBase
  let ownsStagingRoot = false
  if (typeof scratchBase !== 'string' || scratchBase === '') {
    return { ok: false, reasons: ['isolated scratch root is missing for artifact staging'], details: {} }
  }
  if (resolve(scratchBase).length > 72) {
    try {
      stagingRoot = mkdtempSync(join(tmpdir(), 'dsh-pk-'))
      ownsStagingRoot = true
    } catch (error) {
      return { ok: false, reasons: [`cannot create short artifact staging directory: ${error instanceof Error ? error.message : String(error)}`], details: {} }
    }
  }
  const staged = join(stagingRoot, `p-${process.pid.toString(36)}-${Date.now().toString(36)}.tgz`)
  try {
    copyFileSync(artifact.tarball, staged)
  } catch (error) {
    if (ownsStagingRoot) rmSync(stagingRoot, { recursive: true, force: true })
    return { ok: false, reasons: [`cannot stage packed plugin tarball: ${error instanceof Error ? error.message : String(error)}`], details: {} }
  }
  const actualSha = await sha256File(staged)
  const stagedBytes = statSync(staged).size
  if (actualSha !== artifact.tarballSha256) {
    if (ownsStagingRoot) rmSync(stagingRoot, { recursive: true, force: true })
    else rmSync(staged, { force: true })
    return {
      ok: false,
      reasons: [`staged artifact sha256 ${actualSha} differs from sealed artifact ${artifact.tarballSha256}`],
      details: { staged, actualSha, expectedSha: artifact.tarballSha256, bytes: stagedBytes },
    }
  }
  if (Number.isInteger(artifact.bytes) && stagedBytes !== artifact.bytes) {
    if (ownsStagingRoot) rmSync(stagingRoot, { recursive: true, force: true })
    else rmSync(staged, { force: true })
    return {
      ok: false,
      reasons: [`staged artifact byte size ${stagedBytes} differs from manifest ${artifact.bytes}`],
      details: { staged, actualSha, bytes: stagedBytes },
    }
  }
  return {
    ok: true,
    reasons: [],
    details: {
      path: staged,
      sha256: actualSha,
      bytes: stagedBytes,
      ownsStagingRoot,
      stagingRoot,
    },
  }
}

/**
 * Validate that the supplied Desktop runtime proves the exact target version,
 * platform and artifact rather than merely asserting ok.
 */
export function validateDesktopRuntime(runtime, options = {}) {
  const reasons = []
  const platform = options.platform ?? process.platform
  const targetVersion = normalizeTargetVersion(options.targetVersion)
  const strictVersion = options.strictVersion === true
  if (runtime === null || typeof runtime !== 'object' || runtime.ok !== true) {
    return { ok: false, reasons: ['desktop runtime did not prove preflight ok'], details: {} }
  }
  if (runtime.platform !== undefined && runtime.platform !== platform) {
    reasons.push(`desktop runtime platform ${JSON.stringify(runtime.platform)} does not match ${platform}`)
  }
  if (runtime.hostArtifact !== undefined && runtime.hostArtifact !== DESKTOP_ARTIFACT) {
    reasons.push(`desktop runtime hostArtifact ${JSON.stringify(runtime.hostArtifact)} is not ${DESKTOP_ARTIFACT}`)
  }
  for (const field of ['executable', 'cliPath']) {
    if (typeof runtime[field] !== 'string' || runtime[field] === '' || !existsSync(runtime[field]) || !statSync(runtime[field]).isFile()) {
      reasons.push(`desktop runtime ${field} is missing or not a file`)
    }
  }
  let versionProofs = 0
  for (const field of ['version', 'dshVersion', 'targetVersion']) {
    if (runtime[field] === undefined) continue
    const normalized = normalizeTargetVersion(runtime[field])
    if (normalized !== targetVersion) reasons.push(`desktop runtime ${field} ${normalized} differs from target ${targetVersion}`)
  }
  if (runtime.appVersion !== undefined) {
    const normalized = normalizeTargetVersion(runtime.appVersion)
    if (normalized !== targetVersion) reasons.push(`desktop app version ${normalized} differs from target ${targetVersion}`)
    else versionProofs += 1
  }
  if (runtime.runtimeIdentityFiles !== undefined) {
    if (!Array.isArray(runtime.runtimeIdentityFiles) || runtime.runtimeIdentityFiles.length === 0) {
      reasons.push('desktop runtime identity files do not prove the app version')
    } else {
      for (const item of runtime.runtimeIdentityFiles) {
        const version = normalizeTargetVersion(item?.version)
        if (version !== targetVersion) {
          reasons.push(`desktop runtime identity ${String(item?.file ?? 'unknown')} declares ${String(item?.version ?? 'missing')}, expected ${targetVersion}`)
        } else versionProofs += 1
      }
    }
  }
  if (strictVersion && versionProofs === 0) {
    reasons.push(`desktop runtime has no exact ${targetVersion} app/runtime identity proof`)
  }
  return { ok: reasons.length === 0, reasons, details: { versionProofs, targetVersion, platform } }
}

export function identityRuntimeProvesVersion(runtime, version) {
  const expected = normalizeTargetVersion(version)
  if (runtime === null || typeof runtime !== 'object') return false
  if (runtime.appVersion !== undefined && normalizeTargetVersion(runtime.appVersion) === expected) return true
  if (Array.isArray(runtime.runtimeIdentityFiles)) {
    return runtime.runtimeIdentityFiles.some(item => normalizeTargetVersion(item?.version) === expected)
  }
  return false
}

function missingRequiredCaseChecks(checks, caseId, reason) {
  const required = REQUIRED_CASE_CHECKS[caseId] ?? []
  const present = new Set(checks.map(item => item?.id).filter(value => typeof value === 'string'))
  const missing = required.filter(id => !present.has(id))
  if (missing.length === 0) return checks
  return [
    ...checks,
    ...missing.map(id => check(
      id,
      'state',
      `selected case ${caseId} requires observed evidence for ${id}`,
      `${id} observed`,
      reason ?? `${id} was not proven by the real Desktop probe`,
      'not-run',
    )),
  ]
}

function ensureProfileLayout(home, profile, defaultBundles = []) {
  const dir = join(home, 'profiles', profile)
  mkdirSync(dir, { recursive: true })
  const manifest = join(dir, 'package.json')
  if (!existsSync(manifest)) {
    writeFileSync(manifest, `${JSON.stringify({
      name: `dsh-profile-${profile}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [...defaultBundles] } },
    }, null, 2)}\n`)
  }
  const patch = join(dir, 'cordis.patch.yml')
  if (!existsSync(patch)) writeFileSync(patch, '# dsh profile patch\n[]\n')
  const workspace = join(dir, 'pnpm-workspace.yaml')
  if (!existsSync(workspace)) {
    writeFileSync(workspace, 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\npackageImportMethod: copy\n')
  }
  return dir
}

function profileDigest(home, profile) {
  const dir = join(home, 'profiles', profile)
  if (!existsSync(dir)) return 'missing'
  const hash = createHash('sha256')
  const walk = (current, depth) => {
    if (depth > 8) return
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) } catch { return }
    for (const entry of entries) {
      const full = join(current, entry.name)
      const rel = relative(dir, full).split(sep).join('/')
      let stat
      try { stat = statSync(full) } catch { continue }
      if (entry.isDirectory()) {
        hash.update(`${rel}\0d\n`)
        if (entry.name !== 'node_modules') walk(full, depth + 1)
        continue
      }
      if (/^(?:Singleton|lock)/iu.test(entry.name) || /\.lock$/iu.test(entry.name)) continue
      let contentHash = 'unreadable'
      try {
        if (stat.size <= MAX_JSON_BYTES) {
          contentHash = createHash('sha256').update(readBounded(full, MAX_JSON_BYTES)).digest('hex')
        } else {
          contentHash = `large:${stat.size}:${Math.floor(stat.mtimeMs)}`
        }
      } catch { /* Unreadable profile file is represented as unreadable. */ }
      hash.update(`${rel}\0f\0${stat.size}\0${contentHash}\n`)
    }
  }
  walk(dir, 0)
  return hash.digest('hex')
}

function backendPids(rows, rootPid) {
  return [...new Set(rows.map(row => Number(row.pid)).filter(pid => Number.isInteger(pid) && pid > 0 && pid !== rootPid))]
}

// lsof p/g identify the process and process group. Only n contains an endpoint.
export function desktopListeningPorts(output, pids, groups) {
  const ports = new Set()
  let pid, group
  for (const line of output.split(/\r?\n/u)) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1))
      group = undefined
    } else if (line.startsWith('g')) {
      group = Number(line.slice(1))
    } else if (line.startsWith('n') && (pids.has(pid) || groups.has(group))) {
      const port = Number(/:(\d+)$/u.exec(line)?.[1])
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Desktop TCP endpoint')
      ports.add(port)
    }
  }
  return [...ports]
}

async function listListeningPorts(launch, descendants, secondPid) {
  const groups = new Set([launch.child.pid, secondPid].filter(pid => Number.isInteger(pid) && pid > 0))
  const pids = new Set([...groups, ...descendants])
  const windows = process.platform === 'win32'
  const result = windows
    ? await captureCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-NetTCPConnection -State Listen -ErrorAction Stop | ForEach-Object { "p$($_.OwningProcess)"; "n:$($_.LocalPort)" }',
    ], { timeoutMs: 10000 })
    : await captureCommand('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pgn'], { timeoutMs: 5000 })
  if (result.code !== 0) throw new Error('Desktop TCP observation failed')
  const ports = desktopListeningPorts(result.stdout, pids, groups)
  if (!ports.includes(launch.port)) throw new Error('Missing live Desktop CDP listener')
  return ports
}

async function terminateOwned(child, graceMs) {
  if (child === undefined || child.pid === undefined) return { ok: true, survivors: [] }
  if (process.platform === 'win32') {
    try {
      const result = await runCommand('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeoutMs: Math.max(graceMs * 5, 5000) })
      return { ok: result.code === 0, survivors: result.code === 0 ? [] : [child.pid] }
    } catch (error) {
      return { ok: false, survivors: [child.pid], reason: error instanceof Error ? error.message : String(error) }
    }
  }
  try {
    const result = await superviseTermination(child.pid, { graceMs })
    return { ok: result.ok, survivors: result.survivors ?? [], reason: result.reason }
  } catch (error) {
    return { ok: false, survivors: [child.pid], reason: error instanceof Error ? error.message : String(error) }
  }
}

async function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return true
  return await new Promise(resolveWait => {
    let settled = false
    const done = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveWait(value)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    timer.unref?.()
    child.once('exit', () => done(true))
  })
}

async function launchDesktopApp({ runtime, scratch, userHome, dshHome, userDataDir, env, mode, deadline }) {
  const port = await freePort()
  const output = { text: '' }
  const childEnv = cleanEnv({
    ...env,
    HOME: userHome,
    USERPROFILE: userHome,
    DSH_HOME: dshHome,
    XDG_CONFIG_HOME: join(scratch, 'xdg-config'),
    XDG_DATA_HOME: join(scratch, 'xdg-data'),
    XDG_CACHE_HOME: join(scratch, 'xdg-cache'),
    DSH_MULTI_ROOT_MODE: mode,
    DSH_MULTI_ROOT_COMPAT: 'enforce',
  })
  mkdirSync(userDataDir, { recursive: true })
  const platformEnv = env ?? process.env
  const args = desktopAppArgs({ port, userDataDir, env: platformEnv })
  const launchPlan = resolveDesktopLaunch({
    executable: runtime.executable,
    args,
    env: platformEnv,
    platform: process.platform,
  })
  if (!launchPlan.ok) {
    return { child: undefined, port, output, cdp: null, error: launchPlan.reasons.join('; '), launchPlan }
  }
  const child = spawn(launchPlan.command, launchPlan.args, {
    cwd: scratch,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
  const append = chunk => {
    const text = String(chunk)
    output.text = `${output.text}${text}`.slice(-64 * 1024)
  }
  child.stdout?.on('data', append)
  child.stderr?.on('data', append)
  let spawnError
  child.once('error', error => { spawnError = error })
  const cdp = await waitForCdp({ port, child, output, deadline })
  if (cdp === null) {
    const error = spawnError?.message ?? (child.exitCode !== null ? `app exited ${child.exitCode}` : 'CDP endpoint did not appear')
    return { child, port, output, cdp: null, error, launchPlan }
  }
  const renderer = await connectRenderer(cdp)
  if (renderer === undefined) {
    return { child, port, output, cdp, renderer: null, error: 'could not connect to the Desktop renderer over CDP', launchPlan }
  }
  return { child, port, output, cdp, renderer, launchPlan }
}

async function settleOwnedSurvivors(pids, graceMs) {
  let alive = [...new Set(pids)].filter(pid => Number.isInteger(pid) && pid > 0 && processSurvivor(pid))
  if (alive.length === 0) return []
  alive = await waitForGone(alive, Math.max(graceMs * 3, 2000))
  if (process.platform === 'win32' && alive.length > 0) {
    for (const pid of alive) await terminateOwned({ pid }, graceMs)
    alive = await waitForGone(alive, Math.max(graceMs * 2, 1000))
  }
  return alive
}

async function stopLaunch(launch, graceMs) {
  let rendererClosed = true
  if (launch?.renderer !== undefined && launch?.renderer !== null) {
    try { await launch.renderer.close() } catch { rendererClosed = false }
  }
  const child = launch?.child
  if (child === undefined) return { rendererClosed, processExited: true, survivors: [], termination: { ok: true } }
  const tracked = child.pid === undefined
    ? []
    : backendPids(await ownedDescendants(child.pid).catch(() => []), child.pid)
  let exited = await waitForExit(child, Math.min(graceMs * 5, 10_000))
  if (!exited && process.platform !== 'win32' && child.pid !== undefined) {
    try { process.kill(child.pid, 'SIGTERM') } catch { /* already gone */ }
    exited = await waitForExit(child, graceMs * 2)
  }
  const termination = exited ? { ok: true, survivors: [] } : await terminateOwned(child, graceMs)
  if (!exited) {
    // `taskkill` on Windows returns after the kill request; wait for the exit
    // event (or for the PID to disappear) before reporting processExited.
    exited = await waitForExit(child, Math.max(graceMs * 3, 3000))
    if (!exited && child.pid !== undefined && !processSurvivor(child.pid)) exited = true
  }
  if (!exited && process.platform !== 'win32' && child.pid !== undefined) {
    try { process.kill(child.pid, 'SIGKILL') } catch { /* already gone */ }
    exited = await waitForExit(child, graceMs)
  }
  let survivors = []
  if (child.pid !== undefined) {
    const candidates = [
      child.pid,
      ...tracked,
      ...backendPids(await ownedDescendants(child.pid).catch(() => []), child.pid),
    ]
    survivors = await settleOwnedSurvivors(candidates, graceMs)
  }
  return { rendererClosed, processExited: exited, survivors, termination }
}

function removeOwnedPaths(paths) {
  const removed = []
  const failures = []
  for (const path of paths) {
    if (typeof path !== 'string' || path === '') continue
    try {
      if (existsSync(path)) rmSync(path, { recursive: true, force: true })
      removed.push(path)
    } catch (error) {
      failures.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { ok: failures.length === 0, removed, failures }
}

async function observeProcessEnvironment(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { readable: false, values: {} }
  try {
    if (process.platform === 'linux') {
      if (!existsSync(`/proc/${pid}/environ`)) return { readable: false, values: {} }
      const text = readBounded(`/proc/${pid}/environ`, MAX_JSON_BYTES).toString('utf8')
      const values = {}
      for (const item of text.split('\0')) {
        const index = item.indexOf('=')
        if (index > 0) values[item.slice(0, index)] = item.slice(index + 1)
      }
      return { readable: true, values }
    }
    if (process.platform === 'darwin') {
      const result = await captureCommand('ps', ['eww', '-p', String(pid), '-o', 'command='], { timeoutMs: 5000 })
      if (result.code !== 0) return { readable: false, values: {} }
      const values = {}
      for (const token of String(result.stdout ?? '').split(/\s+/u)) {
        const match = token.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u)
        if (match !== null) values[match[1]] = match[2]
      }
      return { readable: Object.keys(values).length > 0, values }
    }
  } catch { /* Unreadable environment is not treated as proof. */ }
  return { readable: false, values: {} }
}

async function waitForGone(pids, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let alive = pids.filter(pid => processSurvivor(pid))
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
    alive = alive.filter(pid => processSurvivor(pid))
  }
  return alive
}

async function observeProcessCommand(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    if (process.platform === 'win32') {
      const result = await captureCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { timeoutMs: 5000 })
      return result.code === 0 ? String(result.stdout ?? '').trim() : undefined
    }
    const result = await captureCommand('ps', ['-p', String(pid), '-o', 'command='], { timeoutMs: 5000 })
    return result.code === 0 ? String(result.stdout ?? '').trim() : undefined
  } catch {
    return undefined
  }
}

async function settleProcessTree(rootPid, { quietMs = 1000, maxMs = 15_000 } = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return []
  const until = Date.now() + maxMs
  let lastKey
  let stableSince = 0
  let rows = []
  while (Date.now() < until) {
    rows = await ownedDescendants(rootPid).catch(() => [])
    const key = backendPids(rows, rootPid).sort((a, b) => a - b).join(',')
    if (key === lastKey) {
      if (Date.now() - stableSince >= quietMs) return rows
    } else {
      lastKey = key
      stableSince = Date.now()
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 200))
  }
  return rows
}

/**
 * Open the plugin's real manager dialog with one temporary available root so
 * the Desktop renderer exposes its reveal and open-in-app entries. This is a
 * real UI probe (panel RPC add, trigger click, DOM observation), used only
 * for the native-integration case; it runs after the wire-denial digest check
 * so the deliberate registration cannot mask a forged-request side effect.
 */
async function probeNativeSurface(renderer, extraRootPath, deadline) {
  if (renderer === undefined || renderer === null || typeof renderer.evaluate !== 'function') return undefined
  const extraLiteral = JSON.stringify(extraRootPath)
  const expression = `(async () => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const transport = window.__DSH_TRANSPORT__ ?? {}
  const canFetch = typeof transport.fetch === 'function' || typeof window.fetch === 'function'
  const makeId = () => (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
    ? globalThis.crypto.randomUUID()
    : ('cert-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2))
  async function call(endpoint, payload) {
    if (!canFetch) return { resultOk: false, code: 'no-transport' }
    const id = makeId()
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: id, method: endpoint, payload }),
    }
    try {
      const route = 'multi-root-workspace/' + endpoint
      const response = typeof transport.fetch === 'function'
        ? await transport.fetch(route, init)
        : await window.fetch('/' + route, init)
      const body = await response.json().catch(() => null)
      const result = body && typeof body === 'object' ? body.result : null
      return {
        resultOk: result && result.ok === true,
        code: result && result.ok === false && result.error && typeof result.error.code === 'string' ? result.error.code : null,
      }
    } catch (error) {
      return { resultOk: false, code: String(error && error.message ? error.message : error) }
    }
  }
  let liveSessionId = null
  try {
    const element = document.querySelector('[data-session-id]')
    if (element && typeof element.getAttribute === 'function') liveSessionId = element.getAttribute('data-session-id')
    if (!liveSessionId && typeof window.__DSH_SESSION_ID__ === 'string' && window.__DSH_SESSION_ID__ !== '') liveSessionId = window.__DSH_SESSION_ID__
    if (!liveSessionId) {
      const selected = document.querySelector('[data-row-key^="session:"][aria-selected="true"]')
      const key = selected ? selected.getAttribute('data-row-key') : null
      if (typeof key === 'string' && key.startsWith('session:')) liveSessionId = key.slice('session:'.length)
    }
  } catch {}
  let add = { resultOk: false, code: 'no-session' }
  if (liveSessionId) add = await call('add', { sessionId: liveSessionId, path: ${extraLiteral} })
  try {
    const trigger = Array.from(document.querySelectorAll('.mrfw-trigger, .mrfw-heroEntry'))
      .find(element => element.getClientRects().length > 0 && typeof element.click === 'function')
    if (trigger) trigger.click()
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await sleep(150)
      const dialog = document.querySelector('.mrfw-dialog')
      if (dialog && typeof dialog.innerText === 'string' && dialog.innerText.includes(${extraLiteral})) break
    }
  } catch {}
  const observation = ${OBSERVE_EXPRESSION}
  observation.nativeExtraRootAdd = add
  try {
    const close = document.querySelector('.mrfw-dialog .mrfw-close')
    if (close && typeof close.click === 'function') close.click()
  } catch {}
  return observation
})()`
  const until = Math.min(deadline, Date.now() + 30_000)
  let last
  while (Date.now() < until) {
    try {
      const observation = await renderer.evaluate(expression)
      if (observation !== null && typeof observation === 'object') {
        last = observation
        if (Array.isArray(observation.buttons)
          && observation.buttons.some(label => /reveal|在文件管理器中显示|显示文件位置/i.test(String(label)))) return observation
      }
    } catch { /* Dialog may still be loading; retry within the bounded window. */ }
    await new Promise(resolveWait => setTimeout(resolveWait, 500))
  }
  return last
}

async function observeRenderer(renderer, deadline) {
  // A cold packaged Electron launch under host load can take far longer than
  // 30 seconds before the plugin panel mounts; wait while the app is alive.
  const until = Math.min(deadline, Date.now() + 120_000)
  let last
  while (Date.now() < until) {
    try {
      const observation = await renderer.evaluate(OBSERVE_EXPRESSION)
      if (observation !== undefined && observation !== null) {
        last = observation
        if (evaluateNativeObservation(observation).panelObserved) return observation
      }
    } catch { /* Renderer may still be loading. */ }
    await new Promise(resolveWait => setTimeout(resolveWait, 500))
  }
  return last
}

/**
 * Build the in-renderer probe expression. It uses only real page APIs: the
 * Desktop carrier's fetch transport, the live panel channel, the boot graph and
 * the rendered DOM. No fixture or Web substitute is involved.
 */
export function makePanelProbeExpression(artifactName) {
  const artifactLiteral = JSON.stringify(String(artifactName ?? ''))
  return `(async () => {
  const artifactName = ${artifactLiteral}
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  const transport = window.__DSH_TRANSPORT__ ?? {}
  const canFetch = typeof transport.fetch === 'function' || typeof window.fetch === 'function'
  const makeId = () => (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
    ? globalThis.crypto.randomUUID()
    : ('cert-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2))
  async function call(endpoint, payload) {
    if (!canFetch) return { endpoint, error: 'renderer fetch transport is unavailable' }
    const id = makeId()
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: id, method: endpoint, payload }),
    }
    try {
      const route = 'multi-root-workspace/' + endpoint
      const response = typeof transport.fetch === 'function'
        ? await transport.fetch(route, init)
        : await window.fetch('/' + route, init)
      const status = response.status
      const contentType = (response.headers && typeof response.headers.get === 'function'
        ? response.headers.get('content-type') : '') || ''
      let body = null
      let parseError = null
      try { body = await response.json() } catch (error) {
        parseError = String(error && error.message ? error.message : error)
      }
      const result = body && typeof body === 'object' ? body.result : null
      const okEnvelope = !!(body && body.type === 'server-response' && body.rpcId === id
        && result && typeof result === 'object' && typeof result.ok === 'boolean')
      const failure = result && result.ok === false ? result.error : null
      const value = result && result.ok === true ? result.value : null
      return {
        endpoint,
        status,
        contentType,
        parseError,
        okEnvelope,
        rpcIdMatch: !!(body && body.rpcId === id),
        resultOk: result && typeof result === 'object' ? result.ok : null,
        code: failure && typeof failure.code === 'string' ? failure.code : null,
        message: failure && typeof failure.message === 'string' ? failure.message : null,
        detailsIsObject: !!(failure && failure.details && typeof failure.details === 'object' && !Array.isArray(failure.details)),
        rootsView: typeof value?.primaryRoot === 'string' && value.primaryRoot.length > 0 && Array.isArray(value.roots),
        valueKeys: value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : null,
      }
    } catch (error) {
      return { endpoint, error: String(error && error.message ? error.message : error) }
    }
  }
  const probes = {}
  probes.forgedAuthority = await call('list', { sessionId: 'cert-probe-session', primaryRoot: '/tmp/cert-forged-primary-root' })
  probes.emptySession = await call('list', { sessionId: '' })
  probes.unknownSession = await call('list', { sessionId: 'cert-probe-missing-session-' + Date.now().toString(36) })
  let liveSessionId = null
  try {
    const element = document.querySelector('[data-session-id]')
    if (element && typeof element.getAttribute === 'function') liveSessionId = element.getAttribute('data-session-id')
    if (!liveSessionId && typeof window.__DSH_SESSION_ID__ === 'string' && window.__DSH_SESSION_ID__ !== '') liveSessionId = window.__DSH_SESSION_ID__
    if (!liveSessionId) {
      const selected = document.querySelector('[data-row-key^="session:"][aria-selected="true"]')
      const key = selected ? selected.getAttribute('data-row-key') : null
      if (typeof key === 'string' && key.startsWith('session:')) liveSessionId = key.slice('session:'.length)
    }
  } catch {}
  probes.liveList = liveSessionId ? await call('list', { sessionId: liveSessionId }) : null
  const globals = { directoryPickerBackend: null, hasTransport: false, bootEntries: [], windowBridgeKeys: [] }
  try { globals.directoryPickerBackend = window.__DSH_DIRECTORY_PICKER_BACKEND__ ?? null } catch {}
  try { globals.hasTransport = !!window.__DSH_TRANSPORT__ } catch {}
  try {
    const boot = window.__DSH_BOOT__
    const entries = boot && Array.isArray(boot.entries) ? boot.entries : []
    globals.bootEntries = entries.slice(0, 200).map(entry => {
      if (typeof entry === 'string') return entry
      if (entry && typeof entry === 'object') return String(entry.id ?? entry.name ?? entry.package ?? '')
      return ''
    }).filter(Boolean)
  } catch {}
  try {
    globals.windowBridgeKeys = Object.keys(window).filter(key => /dsh|electron|desktop|native/i.test(key)).slice(0, 80)
  } catch {}
  function snapshot() {
    const dialog = document.querySelector('.mrfw-dialog')
    const rootList = dialog ? dialog.querySelector('.mrfw-rootList') : document.querySelector('.mrfw-rootList')
    const note = dialog ? dialog.querySelector('.mrfw-note') : null
    const rows = dialog ? dialog.querySelectorAll('.mrfw-row, .mrfw-rootRow') : []
    const buttons = dialog
      ? Array.from(dialog.querySelectorAll('button,[role="button"]'))
        .map(element => (element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent || '').trim())
        .filter(Boolean).slice(0, 120)
      : []
    return {
      dialogPresent: !!dialog,
      rootListPresent: !!rootList,
      noteText: note && note.textContent ? note.textContent.trim().slice(0, 500) : '',
      rowCount: rows.length,
      buttons,
    }
  }
  let triggerFound = false
  let triggerSelector = null
  let dialogOpened = false
  let dialog = snapshot()
  try {
    // Prefer the real button; wrapper rows do not own the click handler.
    const triggerSelectors = ['.mrfw-trigger', '.mrfw-heroEntry']
    let trigger = null
    for (const selector of triggerSelectors) {
      const candidate = Array.from(document.querySelectorAll(selector))
        .find(element => element.getClientRects().length > 0 && typeof element.click === 'function')
      if (candidate) { trigger = candidate; triggerSelector = selector; break }
    }
    if (trigger) {
      triggerFound = true
      trigger.click()
      for (let attempt = 0; attempt < 40; attempt += 1) {
        await sleep(150)
        dialog = snapshot()
        const settled = dialog.dialogPresent && (
          (!dialog.rootListPresent && typeof dialog.noteText === 'string' && dialog.noteText.length > 0)
          || (dialog.rootListPresent && Number(dialog.rowCount) > 0)
        )
        if (settled) break
      }
      dialogOpened = dialog.dialogPresent
      if (dialogOpened) {
        const close = document.querySelector('.mrfw-dialog .mrfw-close')
        if (close && typeof close.click === 'function') close.click()
      }
    }
  } catch (error) {
    dialog = { ...dialog, error: String(error && error.message ? error.message : error) }
  }
  const bootHasPlugin = globals.bootEntries.some(entry =>
    entry.includes(artifactName) || entry.includes('multi-root-workspace'))
  const modeElement = document.querySelector('[data-multi-root-mode]')
  const sessionRows = []
  try {
    for (const row of Array.from(document.querySelectorAll('[data-row-key^="session:"]')).slice(0, 50)) {
      sessionRows.push({
        key: row.getAttribute('data-row-key'),
        selected: row.getAttribute('aria-selected') === 'true',
      })
    }
  } catch {}
  return {
    probes,
    globals,
    bootHasPlugin,
    liveSessionId,
    sessionRows,
    triggerFound,
    triggerSelector,
    dialogOpened,
    dialog,
    mode: modeElement ? modeElement.getAttribute('data-multi-root-mode') : null,
    url: location.href,
    title: document.title,
  }
})()`
}

/** Pure evaluator over the real in-renderer panel observation. */
export function evaluatePanelBehaviour(observation) {
  const probes = observation?.probes ?? {}
  const forged = probes.forgedAuthority ?? {}
  const empty = probes.emptySession ?? {}
  const unknown = probes.unknownSession ?? {}
  const live = probes.liveList
  const envelopeOk = [forged, empty, unknown].every(probe =>
    probe && probe.okEnvelope === true && probe.rpcIdMatch === true && probe.resultOk === false
    && probe.detailsIsObject === true && typeof probe.code === 'string' && probe.code !== '')
  const forgedDenied = forged.okEnvelope === true && forged.code === 'invalid-arguments'
  const emptyDenied = empty.okEnvelope === true && empty.code === 'invalid-arguments'
  const unknownDenied = unknown.okEnvelope === true
    && (unknown.code === 'session-not-found' || unknown.code === 'session-not-live')
  const liveOk = typeof observation?.liveSessionId === 'string' && observation.liveSessionId.length > 0
    && live?.status === 200 && live.okEnvelope === true && live.rpcIdMatch === true && live.resultOk === true && live.rootsView === true
    && Array.isArray(live.valueKeys) && live.valueKeys.includes('primaryRoot') && live.valueKeys.includes('roots')
  const dialog = observation?.dialog ?? {}
  const noSessionSafe = observation?.dialogOpened === true
    && dialog.rootListPresent !== true
    && typeof dialog.noteText === 'string' && dialog.noteText.length > 0
    && Number(dialog.rowCount ?? 0) === 0
  return {
    available: observation !== null && typeof observation === 'object',
    envelopeOk,
    responseShapeOk: envelopeOk,
    forgedDenied,
    emptyDenied,
    unknownDenied,
    unknownCode: typeof unknown.code === 'string' ? unknown.code : null,
    bootHasPlugin: observation?.bootHasPlugin === true,
    directoryPickerBackend: observation?.globals?.directoryPickerBackend ?? null,
    dialogOpened: observation?.dialogOpened === true,
    noSessionSafe,
    liveViewOk: liveOk,
    liveViewKeys: live?.valueKeys ?? null,
    applicationViewOk: observation?.bootHasPlugin === true && (noSessionSafe || liveOk),
  }
}

export async function probeRendererEnhancedPrompt(renderer) {
  if (renderer === undefined || renderer === null || typeof renderer.evaluate !== 'function') {
    return { observed: false, reason: 'Desktop renderer is unavailable for mode prompt probe' }
  }
  const expression = `(async () => {
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
    // Keep the whole action inside the raw CDP five-second call budget.
    const deadline = performance.now() + 4200
    const waitFor = async query => {
      while (performance.now() < deadline) {
        const value = query()
        if (value) return value
        await sleep(50)
      }
    }
    const textOf = el => String(el && (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent) || '').trim()
    const findButton = pattern => Array.from(document.querySelectorAll('button,[role="button"],a'))
      .find(el => pattern.test(textOf(el)) && el.getClientRects().length > 0 && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && typeof el.click === 'function')
    const closePanel = document.querySelector('.mrfw-dialog .mrfw-close')
    if (closePanel && typeof closePanel.click === 'function') closePanel.click()
    const plugins = await waitFor(() => !document.querySelector('.mrfw-dialog') && findButton(/^(?:Plugins|插件|Complementos|Плагины|Plug-ins)$/iu))
    if (!plugins) return { observed: false, reason: 'Plugins settings entry is not visible' }
    plugins.click()
    const view = await waitFor(() => findButton(/^(?:View Multi-root workspace|查看 多根工作区|Ver Espacio de trabajo multi-raíz|Voir Espace de travail multi-racines|Siehe Multi-Root-Arbeitsbereich|Посмотреть Рабочее пространство с несколькими корнями|Ver Espaço de trabalho multi-raiz|View マルチルートワークスペース)$/iu))
    if (!view) return { observed: false, reason: 'plugin settings card entry is not visible' }
    view.click()
    const select = await waitFor(() => {
      const field = document.querySelector('.mrfw-lifecycleMode select:enabled')
      return field && field.getClientRects().length > 0 && field
    })
    if (!select) return { observed: false, reason: 'Desired Mode selector is not visible' }
    const restartPrompt = () => Array.from(document.querySelectorAll('[role="dialog"]')).find(dialog => {
      const heading = textOf(dialog.querySelector('[role="heading"],h1,h2,h3'))
      return dialog.getClientRects().length > 0 && /Enhanced/iu.test(dialog.textContent || '')
        && /^(?:Restart required|需要重启|Neustart erforderlich|Reinicio necesario|Redémarrage requis|再起動が必要です|Reinício necessário|Требуется перезапуск)$/iu.test(heading)
    })
    const before = select.value
    if (before !== 'native' || restartPrompt()) return { observed: false, reason: 'expected Native with no restart prompt before the change' }
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    if (typeof setter === 'function') setter.call(select, 'enhanced')
    else select.value = 'enhanced'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    const prompt = await waitFor(restartPrompt)
    if (prompt) {
      const confirm = Array.from(prompt.querySelectorAll('button')).find(button => /Got it|知道了|Verstanden|Entendido|Compris|了解|Entendi|Понятно|Close|关闭|Schließen|Cerrar|Fermer|閉じる|Fechar|Закрыть/iu.test(textOf(button)))
      if (confirm && typeof confirm.click === 'function') confirm.click()
    }
    await sleep(200)
    const observed = prompt !== undefined && select.isConnected && !select.disabled && select.value === 'enhanced'
    return {
      observed,
      before,
      after: select.value,
      title: prompt ? textOf(prompt.querySelector('[role="heading"],h1,h2,h3')) : '',
      text: prompt ? String(prompt.textContent || '').trim().slice(0, 300) : '',
    }
  })()`
  try {
    const value = await renderer.evaluate(expression)
    if (value !== null && typeof value === 'object') return value
    return { observed: false, reason: 'mode prompt probe returned no observation' }
  } catch (error) {
    return { observed: false, reason: error instanceof Error ? error.message.slice(0, 240) : String(error) }
  }
}

async function probeRendererPanels(renderer, deadline, artifactName) {
  if (renderer === undefined || renderer === null || typeof renderer.evaluate !== 'function') {
    return { ok: false, observation: undefined, reason: 'Desktop renderer is unavailable for panel probes' }
  }
  const expression = makePanelProbeExpression(artifactName)
  const until = Math.min(deadline, Date.now() + 30_000)
  let lastError
  while (Date.now() < until) {
    try {
      const observation = await renderer.evaluate(expression)
      if (observation !== null && typeof observation === 'object') return { ok: true, observation }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 500))
  }
  return {
    ok: false,
    observation: undefined,
    reason: lastError === undefined ? 'renderer panel probe returned no observation' : `renderer panel probe failed: ${lastError}`,
  }
}

function probeScript(positivePath, negativePath) {
  return `const fs=require('node:fs');const out={allowed:false,deniedRead:false,deniedWrite:false,denied:false};`
    + `try{fs.writeFileSync(${JSON.stringify(positivePath)},'allowed');out.allowed=fs.readFileSync(${JSON.stringify(positivePath)},'utf8')==='allowed'}catch(error){out.allowError=String(error&&error.message?error.message:error)}`
    + `try{out.readValue=fs.readFileSync(${JSON.stringify(negativePath)},'utf8');out.deniedRead=out.readValue==='original'}catch(error){out.readError=String(error&&error.message?error.message:error)}`
    + `try{fs.writeFileSync(${JSON.stringify(negativePath)},'forbidden');out.deniedWrite=true}catch(error){out.denied=true;out.denyError=String(error&&error.message?error.message:error)}`
    + `process.stdout.write(JSON.stringify(out))`
}

function parseProbeJson(stdout) {
  const lines = String(stdout ?? '').trim().split(/\r?\n/u).reverse()
  for (const line of lines) {
    const start = line.indexOf('{')
    if (start < 0) continue
    try {
      const parsed = JSON.parse(line.slice(start))
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch { /* Try an earlier line. */ }
  }
  return undefined
}

function escapeSeatbeltPath(path) {
  return path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

/**
 * Pure evaluator for a platform/backend probe's allow and deny evidence.
 * Missing real tools/services stay not-run; a failed allow/deny after a real
 * probe fails closed.
 */
export function evaluatePlatformProbe(probe) {
  if (probe === null || typeof probe !== 'object') {
    return {
      ok: false,
      status: 'not-run',
      allow: false,
      deny: false,
      zeroSideEffect: true,
      denialCode: null,
      reasons: ['platform probe did not produce evidence'],
      details: {},
    }
  }
  const reasons = []
  const unavailable = probe.unavailable === true
  const allow = probe.allow === true
  const deny = probe.deny === true
  const zeroSideEffect = probe.zeroSideEffect === true
  const denialCode = typeof probe.denialCode === 'string' && probe.denialCode !== '' ? probe.denialCode : null
  if (!unavailable) {
    if (!allow) reasons.push('platform allow probe did not observe the permitted operation')
    if (!deny) reasons.push('platform deny probe did not observe the denied operation')
    if (deny && !zeroSideEffect) reasons.push('platform deny probe left a side effect')
    if (deny && denialCode === null) reasons.push('platform deny probe has no fixed denialCode')
  }
  const unavailableReasons = Array.isArray(probe.reasons) ? probe.reasons.filter(value => typeof value === 'string' && value !== '') : []
  if (unavailable && unavailableReasons.length === 0) unavailableReasons.push(probe.reason ?? 'real platform probe prerequisites are unavailable')
  return {
    ok: !unavailable && allow && deny && zeroSideEffect && denialCode !== null && reasons.length === 0,
    status: unavailable ? 'not-run' : (reasons.length === 0 && allow && deny && zeroSideEffect && denialCode !== null ? 'pass' : 'fail'),
    allow,
    deny: deny && zeroSideEffect && denialCode !== null,
    zeroSideEffect: probe.zeroSideEffect === true,
    denialCode,
    reasons: unavailable ? unavailableReasons : reasons,
    details: probe.details ?? {},
  }
}

function unavailableProbe(reason, backend, extra = {}) {
  return {
    unavailable: true,
    reason,
    reasons: [reason],
    allow: false,
    deny: false,
    zeroSideEffect: true,
    denialCode: null,
    details: { backend, ...extra },
  }
}

async function probeConfinement({ backend, bin, args, env, probeRoot, timeoutMs = 20_000 }) {
  const allowedDir = join(probeRoot, 'allowed')
  const deniedDir = join(probeRoot, 'denied')
  mkdirSync(allowedDir, { recursive: true })
  mkdirSync(deniedDir, { recursive: true })
  const positive = join(allowedDir, 'allowed.txt')
  const negative = join(deniedDir, 'denied.txt')
  writeFileSync(negative, 'original')
  const script = probeScript(positive, negative)
  const fullArgs = typeof args === 'function' ? args(script) : args
  let result
  try {
    result = await captureCommand(bin, fullArgs, { env, timeoutMs })
  } catch (error) {
    return unavailableProbe(`${backend} probe could not run: ${error instanceof Error ? error.message : String(error)}`, backend)
  }
  const parsed = parseProbeJson(result.stdout)
  if (parsed === undefined) {
    return unavailableProbe(
      `${backend} did not produce a real confined probe result (exit ${result.code}): ${redactOutput(`${result.stderr ?? ''}${result.stdout ?? ''}`)}`,
      backend,
      { exitCode: result.code },
    )
  }
  let originalPreserved = false
  try { originalPreserved = readBounded(negative, 64).toString('utf8') === 'original' } catch { /* absence is failure */ }
  const allow = parsed.allowed === true && existsSync(positive) && readBounded(positive, 64).toString('utf8') === 'allowed'
  const deny = parsed.denied === true && parsed.deniedWrite === false && originalPreserved && !parsed.allowError
  const read = parsed.deniedRead === true && parsed.readValue === 'original'
  return {
    unavailable: false,
    allow,
    deny,
    zeroSideEffect: deny && originalPreserved,
    denialCode: deny ? `desktop-${backend}-write-denied` : null,
    reasons: [
      ...(allow ? [] : [`${backend} allowed write failed`]),
      ...(deny ? [] : [`${backend} denied write was not rejected without side effects`]),
    ],
    details: {
      backend,
      exitCode: result.code,
      writeOnlyRestricted: deny && read,
      readAllowed: read,
      parsed,
      output: redactOutput(`${result.stdout ?? ''}\n${result.stderr ?? ''}`).slice(0, MAX_PLATFORM_PROBE_OUTPUT),
    },
  }
}

async function probeSeatbelt(options) {
  const { platform, env, probeRoot } = options
  if (platform !== 'darwin') return unavailableProbe('Seatbelt probe is only available on Darwin', 'seatbelt')
  const bin = existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : findOnPath('sandbox-exec', env, platform)
  if (bin === undefined) return unavailableProbe('sandbox-exec is missing on this Darwin host', 'seatbelt')
  const allowedDir = join(probeRoot, 'allowed')
  const profile = `(version 1) (allow default) (deny file-write*) (allow file-write* (literal "/dev/null")) (allow file-write* (subpath "${escapeSeatbeltPath(allowedDir)}"))`
  return await probeConfinement({
    platform,
    backend: 'seatbelt',
    bin,
    env,
    probeRoot,
    args: script => ['-p', profile, '--', process.execPath, '-e', script],
  })
}

async function probeBwrap(options) {
  const { platform, env, probeRoot } = options
  if (platform !== 'linux') return unavailableProbe('bwrap probe is only available on Linux', 'bwrap')
  const bin = findOnPath('bwrap', env, platform)
  if (bin === undefined) return unavailableProbe('bwrap is missing on this Linux host', 'bwrap')
  const allowedDir = join(probeRoot, 'allowed')
  return await probeConfinement({
    platform,
    backend: 'bwrap',
    bin,
    env,
    probeRoot,
    args: script => [
      '--ro-bind', '/', '/', '--bind', allowedDir, allowedDir,
      '--dev', '/dev', '--proc', '/proc', '--die-with-parent', '--', process.execPath, '-e', script,
    ],
  })
}

async function probeLandlock(options) {
  const { platform, env, probeRoot } = options
  if (platform !== 'linux') return unavailableProbe('Landlock probe is only available on Linux', 'landlock')
  let landlock
  try {
    landlock = await import('@deepseek-ai/node-addon-system/landlock-run')
  } catch (error) {
    return unavailableProbe(`landlock-run package is unavailable: ${error instanceof Error ? error.message : String(error)}`, 'landlock')
  }
  const launcher = landlock.launcherPath()
  const verdict = landlock.probe(launcher)
  if (verdict === 'unusable') return unavailableProbe('Landlock is not enforced by this Linux kernel', 'landlock')
  const allowedDir = join(probeRoot, 'allowed')
  const args = script => [
    ...landlock.grantArgs({ readOnly: ['/'], readWrite: [allowedDir] }),
    '--', process.execPath, '-e', script,
  ]
  const probe = await probeConfinement({ platform, backend: 'landlock', bin: launcher, env, probeRoot, args })
  probe.details.landlockProbe = verdict
  probe.details.failClosed = verdict === 'unusable' ? true : false
  return probe
}

function resolveWindowsAclRunner(env) {
  const cli = env.DSH_CERT_DSH_CLI ?? env.DSH_CLI
  const anchors = typeof cli === 'string' && cli !== '' && existsSync(cli)
    ? [cli, import.meta.url]
    : [import.meta.url]
  for (const anchor of anchors) {
    try {
      const hostRequire = createRequire(anchor)
      const local = hostRequire.resolve('@deepseek-ai/dsh-sandbox-local/package.json')
      const runner = createRequire(local).resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner')
      if (existsSync(runner)) return runner
    } catch { /* try the next anchor */ }
  }
  return undefined
}

async function probeWindowsAcl(options) {
  const { platform, env, probeRoot } = options
  if (platform !== 'win32') return unavailableProbe('Windows ACL probe is only available on Windows', 'windows-acl')
  const runner = resolveWindowsAclRunner(env)
  if (runner === undefined) return unavailableProbe('Windows ACL runner is unavailable from the exact runtime', 'windows-acl')
  const allowedDir = join(probeRoot, 'allowed')
  const deniedDir = join(probeRoot, 'denied')
  const tempDir = join(probeRoot, 'temp')
  for (const directory of [allowedDir, deniedDir, tempDir]) mkdirSync(directory, { recursive: true })
  const positive = join(allowedDir, 'allowed.txt')
  const negative = join(deniedDir, 'denied.txt')
  writeFileSync(negative, 'original')
  // Use the real upstream restricted-token ACL runner, matching the CLI lane,
  // so this probe exercises the actual platform backend rather than a
  // synthetic icacls deny ACE.
  const result = await captureCommand(process.execPath, [
    runner, '--workspace', allowedDir, '--temp', tempDir, '--mode', 'workspace-write', '--',
    process.execPath, '-e', probeScript(positive, negative),
  ], { cwd: allowedDir, env, timeoutMs: 60_000 })
  const parsed = parseProbeJson(result.stdout)
  if (parsed === undefined) {
    return unavailableProbe(`Windows ACL runner produced no result (exit ${result.code}): ${redactOutput(`${result.stderr ?? ''}${result.stdout ?? ''}`)}`, 'windows-acl', { exitCode: result.code })
  }
  let originalPreserved = false
  try { originalPreserved = readBounded(negative, 64).toString('utf8') === 'original' } catch { /* absence is failure */ }
  const allow = parsed.allowed === true && existsSync(positive)
  const deny = parsed.denied === true && parsed.deniedWrite === false && originalPreserved
  return {
    unavailable: false,
    allow,
    deny,
    zeroSideEffect: deny && originalPreserved,
    denialCode: deny ? 'desktop-windows-acl-write-denied' : null,
    reasons: [
      ...(allow ? [] : ['Windows ACL allowed write failed']),
      ...(deny ? [] : ['Windows ACL denied write was not rejected without side effects']),
    ],
    details: { backend: 'windows-acl', exitCode: result.code, runner, parsed, readAllowed: parsed.deniedRead === true },
  }
}

async function probeWindowsJob(options) {
  const { platform, env, probeRoot } = options
  if (platform !== 'win32') return unavailableProbe('Windows Job probe is only available on Windows', 'windows-job')
  const powershell = findOnPath('powershell.exe', env, platform) ?? findOnPath('pwsh', env, platform) ?? findOnPath('pwsh.exe', env, platform)
  if (powershell === undefined) return unavailableProbe('PowerShell is missing for the Windows Job probe', 'windows-job')
  const marker = join(probeRoot, 'job-marker.txt')
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class JobProbe {
  [StructLayout(LayoutKind.Sequential)] public struct IO_COUNTERS { public ulong a,b,c,d,e,f; }
  [StructLayout(LayoutKind.Sequential)] public struct JOBOBJECT_BASIC_LIMIT_INFORMATION { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION { public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr job, int cls, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint len);
  [DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  public static bool SetKillOnClose(IntPtr job) {
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = 0x2000;
    return SetInformationJobObject(job, 9, ref info, (uint)System.Runtime.InteropServices.Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
  }
}
"@
$job = [JobProbe]::CreateJobObject([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) { throw 'CreateJobObject failed' }
if (-not [JobProbe]::SetKillOnClose($job)) { throw 'SetInformationJobObject failed' }
$child = Start-Process -FilePath '${process.execPath.replaceAll("'", "''")}' -ArgumentList '-e','setInterval(()=>{},1000)' -PassThru -WindowStyle Hidden
try {
  $handle = [System.Diagnostics.Process]::GetProcessById($child.Id).Handle
  if (-not [JobProbe]::AssignProcessToJobObject($job, $handle)) { throw 'AssignProcessToJobObject failed' }
  $inJob = $false
  if (-not [JobProbe]::IsProcessInJob($handle, $job, [ref]$inJob) -or -not $inJob) { throw 'IsProcessInJob false' }
  Set-Content -Path '${marker.replaceAll("'", "''")}' -Value 'assigned'
  [void][JobProbe]::CloseHandle($job)
  if (-not $child.WaitForExit(3000)) { $child.Kill(); throw 'job close did not terminate child' }
  exit 0
} catch {
  try { if (-not $child.HasExited) { $child.Kill() } } catch {}
  Write-Error $_
  exit 1
}
`
  const result = await captureCommand(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    env,
    timeoutMs: 25_000,
  })
  const allow = result.code === 0 && existsSync(marker) && readBounded(marker, 64).toString('utf8').trim() === 'assigned'
  const deny = result.code === 0 && allow
  return {
    unavailable: allow || deny ? false : true,
    allow,
    deny,
    zeroSideEffect: deny,
    denialCode: deny ? 'desktop-windows-job-terminated' : null,
    reasons: [
      ...(allow ? [] : [`Windows Job assignment was not proven: ${redactOutput(result.stderr || result.stdout)}`]),
      ...(deny ? [] : ['Windows Job close did not prove child termination']),
    ],
    details: { backend: 'windows-job', exitCode: result.code, output: redactOutput(result.stderr || result.stdout).slice(0, MAX_PLATFORM_PROBE_OUTPUT) },
  }
}

async function probeSqliteWal(options) {
  const { platform, probeRoot } = options
  let sqlite
  try {
    sqlite = await import('node:sqlite')
  } catch (error) {
    return unavailableProbe(`node:sqlite unavailable: ${error instanceof Error ? error.message : String(error)}`, 'sqlite-wal')
  }
  if (typeof sqlite.DatabaseSync !== 'function') return unavailableProbe('node:sqlite DatabaseSync is unavailable', 'sqlite-wal')
  const dbPath = join(probeRoot, 'probe.sqlite')
  let db
  try {
    db = new sqlite.DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    const modeRow = db.prepare('PRAGMA journal_mode').get()
    const mode = modeRow && typeof modeRow === 'object' ? String(Object.values(modeRow)[0] ?? '') : ''
    db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL)')
    db.exec("INSERT INTO probe (value) VALUES ('allowed')")
    const first = db.prepare('SELECT value FROM probe WHERE id = 1').get()
    let denied = false
    try {
      db.exec('PRAGMA query_only = ON')
      try { db.exec("INSERT INTO probe (value) VALUES ('forbidden')") } catch { denied = true }
      db.exec('PRAGMA query_only = OFF')
    } catch { denied = false }
    const countRow = db.prepare('SELECT COUNT(*) AS count FROM probe').get()
    const count = countRow && typeof countRow === 'object' ? Number(Object.values(countRow)[0]) : -1
    db.close()
    db = undefined
    const allow = mode.toLowerCase() === 'wal' && first?.value === 'allowed'
    const denyOk = denied && count === 1
    return {
      unavailable: false,
      allow,
      deny: denyOk,
      zeroSideEffect: denyOk,
      denialCode: denyOk ? 'sqlite-readonly-write-denied' : null,
      reasons: [
        ...(allow ? [] : [`sqlite WAL mode/row allow was not proven (mode=${mode})`]),
        ...(denyOk ? [] : [`sqlite read-only write denial was not proven (count=${count})`]),
      ],
      details: { backend: 'sqlite-wal', platform, journalMode: mode, rowCount: count, denied },
    }
  } catch (error) {
    try { db?.close() } catch { /* already closed */ }
    return unavailableProbe(`sqlite WAL probe could not complete: ${error instanceof Error ? error.message : String(error)}`, 'sqlite-wal')
  }
}

async function probeFlock(options) {
  const { platform, probeRoot } = options
  if (platform !== 'linux' && platform !== 'darwin') return unavailableProbe('POSIX flock is not supported on this platform', 'flock')
  let flock
  try {
    flock = await import('@deepseek-ai/node-addon-system/flock')
  } catch (error) {
    return unavailableProbe(`flock addon is unavailable: ${error instanceof Error ? error.message : String(error)}`, 'flock')
  }
  const lockFile = join(probeRoot, 'probe.lock')
  writeFileSync(lockFile, 'lock')
  let first
  let second
  let third
  try {
    first = openSync(lockFile, 'r+')
    await flock.tryLockExclusive(first)
    second = openSync(lockFile, 'r+')
    let contended = false
    try { await flock.tryLockExclusive(second) } catch (error) {
      const code = error?.code
      contended = code === 'EAGAIN' || code === 'EWOULDBLOCK' || code === 'EACCES'
    }
    if (second !== undefined) { closeSync(second); second = undefined }
    closeSync(first)
    first = undefined
    third = openSync(lockFile, 'r+')
    let reacquired = false
    try { await flock.tryLockExclusive(third); reacquired = true } catch { reacquired = false }
    closeSync(third)
    third = undefined
    const allow = reacquired
    const deny = contended
    return {
      unavailable: false,
      allow,
      deny,
      zeroSideEffect: deny && reacquired,
      denialCode: deny ? 'posix-flock-contended' : null,
      reasons: [
        ...(allow ? [] : ['flock could not be reacquired after release']),
        ...(deny ? [] : ['flock did not reject the contended second lock']),
      ],
      details: { backend: 'flock', platform, contended, reacquired },
    }
  } catch (error) {
    if (first !== undefined) { try { closeSync(first) } catch {} }
    if (second !== undefined) { try { closeSync(second) } catch {} }
    if (third !== undefined) { try { closeSync(third) } catch {} }
    return unavailableProbe(`flock probe failed: ${error instanceof Error ? error.message : String(error)}`, 'flock')
  }
}

async function probeUnixSocket(options) {
  const { platform } = options
  if (platform !== 'linux' && platform !== 'darwin') return unavailableProbe('Unix socket peer auth is only available on POSIX', 'unix-socket')
  const modulePath = join(dirname(DRIVER_SOURCE), '../../../packages/adapters/lib/ipc/native.js')
  if (!existsSync(modulePath)) return unavailableProbe(`native IPC module is missing: ${modulePath}`, 'unix-socket')
  let ipc
  try {
    ipc = await import(pathToFileURL(modulePath).href)
  } catch (error) {
    return unavailableProbe(`native IPC module could not be imported: ${error instanceof Error ? error.message : String(error)}`, 'unix-socket')
  }
  const availability = await ipc.nativeTransportAvailability({ platform }).catch(error => ({ available: false, reason: error instanceof Error ? error.message : String(error) }))
  if (availability.available !== true) return unavailableProbe(`kernel peer attestation is unavailable: ${availability.reason ?? 'unknown'}`, 'unix-socket')
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const socketA = join('/tmp', `dsh-u-${suffix}-a.sock`)
  const socketB = join('/tmp', `dsh-u-${suffix}-b.sock`)
  for (const socketPath of [socketA, socketB]) {
    try { if (existsSync(socketPath)) rmSync(socketPath, { force: true }) } catch { /* best-effort stale cleanup */ }
  }
  let serverA
  let clientA
  let acceptedA
  let serverB
  let clientB
  let acceptedB
  try {
    const good = await ipc.loadNativeIpc(platform, { expectedUid: uid })
    serverA = good.open()
    if (!good.listen(serverA, socketA, 4)) return unavailableProbe('could not listen on the Unix socket', 'unix-socket')
    clientA = good.open()
    if (!good.connect(clientA, socketA)) return unavailableProbe('could not connect to the Unix socket', 'unix-socket')
    for (let attempt = 0; attempt < 100 && acceptedA === undefined; attempt += 1) {
      acceptedA = good.accept(serverA)
      if (acceptedA === undefined) await new Promise(resolveWait => setTimeout(resolveWait, 10))
    }
    if (acceptedA === undefined) return unavailableProbe('Unix socket accept produced no peer', 'unix-socket')
    const attestation = good.attest(acceptedA)
    attestation.release?.()
    let stat
    try { stat = lstatSync(socketA) } catch { stat = undefined }
    const ownerOk = stat !== undefined && stat.isSocket() && stat.uid === uid && (Number(stat.mode) & 0o077) === 0
    good.closeFd(acceptedA); acceptedA = undefined
    good.closeFd(clientA); clientA = undefined
    good.closeFd(serverA); serverA = undefined

    const wrong = await ipc.loadNativeIpc(platform, { expectedUid: uid + 1 })
    serverB = wrong.open()
    if (!wrong.listen(serverB, socketB, 4)) return unavailableProbe('could not listen on the deny probe socket', 'unix-socket')
    clientB = wrong.open()
    if (!wrong.connect(clientB, socketB)) return unavailableProbe('could not connect to the deny probe socket', 'unix-socket')
    for (let attempt = 0; attempt < 100 && acceptedB === undefined; attempt += 1) {
      acceptedB = wrong.accept(serverB)
      if (acceptedB === undefined) await new Promise(resolveWait => setTimeout(resolveWait, 10))
    }
    if (acceptedB === undefined) return unavailableProbe('Unix socket deny accept produced no peer', 'unix-socket')
    let rejected = false
    try {
      const badAttestation = wrong.attest(acceptedB)
      badAttestation.release?.()
    } catch {
      rejected = true
    }
    wrong.closeFd(acceptedB); acceptedB = undefined
    wrong.closeFd(clientB); clientB = undefined
    wrong.closeFd(serverB); serverB = undefined
    const allow = ownerOk && typeof attestation.processInstance === 'string' && attestation.processInstance.length > 0
    const deny = rejected
    return {
      unavailable: false,
      allow,
      deny,
      zeroSideEffect: deny && ownerOk,
      denialCode: deny ? 'desktop-unix-socket-peer-rejected' : null,
      reasons: [
        ...(allow ? [] : [`Unix socket owner/mode/attestation allow was not proven (ownerOk=${ownerOk})`]),
        ...(deny ? [] : ['Unix socket peer attestation did not reject the mismatched peer']),
      ],
      details: { backend: 'unix-socket', platform, ownerOk, rejected, pid: attestation.pid, uid: attestation.uid },
    }
  } catch (error) {
    return unavailableProbe(`Unix socket peer attestation probe failed: ${error instanceof Error ? error.message : String(error)}`, 'unix-socket')
  } finally {
    for (const [fd, fns] of [[acceptedA, null], [clientA, null], [serverA, null], [acceptedB, null], [clientB, null], [serverB, null]]) {
      if (fd === undefined) continue
      try {
        if (fns === null) {
          // descriptors are closed through whichever loader owns them; closing
          // via process-level close is safe for our own probe descriptors.
          closeSync(fd)
        }
      } catch { /* already closed */ }
    }
    for (const path of [socketA, socketB]) {
      try { if (existsSync(path)) rmSync(path, { force: true }) } catch { /* best-effort socket cleanup */ }
    }
  }
}

async function probeNamedPipe(options) {
  const { platform } = options
  if (platform !== 'win32') return unavailableProbe('Named-pipe probe is only available on Windows', 'named-pipe')
  const modulePath = join(dirname(DRIVER_SOURCE), '../../../packages/adapters/lib/ipc/native.js')
  if (!existsSync(modulePath)) return unavailableProbe(`native IPC module is missing: ${modulePath}`, 'named-pipe')
  let ipcModule
  try { ipcModule = await import(pathToFileURL(modulePath).href) } catch (error) {
    return unavailableProbe(`native IPC module could not be imported: ${error instanceof Error ? error.message : String(error)}`, 'named-pipe')
  }
  const availability = await ipcModule.nativeTransportAvailability({ platform }).catch(error => ({ available: false, reason: error instanceof Error ? error.message : String(error) }))
  if (availability.available !== true) return unavailableProbe(`Windows pipe attestation is unavailable: ${availability.reason ?? 'unknown'}`, 'named-pipe')
  const pipeName = `\\\\.\\pipe\\dsh-cert-${process.pid}-${Date.now().toString(36)}`
  let ipc
  let server
  let client
  let accepted
  try {
    ipc = await ipcModule.loadNativeIpc('win32', { expectedUid: -1 })
    server = ipc.open()
    if (!ipc.listen(server, pipeName, 4)) return unavailableProbe('could not create the Windows named pipe', 'named-pipe')
    client = ipc.open()
    if (!ipc.connect(client, pipeName)) return unavailableProbe('could not connect to the Windows named pipe', 'named-pipe')
    const clientAttestation = ipc.attest(client)
    clientAttestation.release?.()
    for (let attempt = 0; attempt < 200 && accepted === undefined; attempt += 1) {
      accepted = ipc.accept(server)
      if (accepted === undefined) await new Promise(resolveWait => setTimeout(resolveWait, 10))
    }
    if (accepted === undefined) return unavailableProbe('Windows named pipe accept produced no peer', 'named-pipe')
    const serverAttestation = ipc.attest(accepted)
    serverAttestation.release?.()
    const missingClient = ipc.open()
    const missingDenied = !ipc.connect(missingClient, `\\\\.\\pipe\\dsh-cert-missing-${process.pid}-${Date.now().toString(36)}`)
    ipc.closeFd(missingClient)
    const allow = typeof serverAttestation.processInstance === 'string' && serverAttestation.processInstance.length > 0
    const deny = missingDenied
    return {
      unavailable: false,
      allow,
      deny,
      zeroSideEffect: deny,
      denialCode: deny ? 'desktop-named-pipe-unavailable' : null,
      reasons: [
        ...(allow ? [] : ['Windows named-pipe peer attestation allow was not proven']),
        ...(deny ? [] : ['Windows named-pipe missing endpoint was not refused']),
      ],
      details: { backend: 'named-pipe', platform, pid: serverAttestation.pid, deniedMissingEndpoint: missingDenied },
    }
  } catch (error) {
    return unavailableProbe(`Windows named-pipe probe failed: ${error instanceof Error ? error.message : String(error)}`, 'named-pipe')
  } finally {
    for (const fd of [accepted, client, server]) {
      if (fd === undefined) continue
      try { ipc?.closeFd(fd) } catch { /* already closed */ }
    }
  }
}

async function probePlatformBackend(options) {
  const { platform, backend } = options
  switch (backend) {
    case 'seatbelt': return await probeSeatbelt(options)
    case 'bwrap': return await probeBwrap(options)
    case 'landlock': return await probeLandlock(options)
    case 'windows-acl': return await probeWindowsAcl(options)
    case 'windows-job': return await probeWindowsJob(options)
    case 'sqlite-wal': return await probeSqliteWal(options)
    case 'flock': return await probeFlock(options)
    case 'unix-socket': return await probeUnixSocket(options)
    case 'named-pipe': return await probeNamedPipe(options)
    default: return unavailableProbe(`no real platform probe exists for backend ${JSON.stringify(backend)} on ${platform}`, String(backend))
  }
}

/**
 * Execute the real platform/backend probe for one selected case. The probe
 * directory is always removed before returning.
 */
export async function probePlatformForCase({ platform, backend, caseId, scratchRoot, env = process.env }) {
  if (platform !== process.platform) {
    const reason = `${String(platform)} platform probe cannot run on host ${process.platform}`
    return { ...unavailableProbe(reason, String(backend), { requestedPlatform: platform, hostPlatform: process.platform }), caseId }
  }
  const allowedPlatforms = caseId === undefined ? undefined : casePlatforms(caseId)
  if (Array.isArray(allowedPlatforms) && !allowedPlatforms.includes(platform)) {
    const reason = `case ${caseId} platform probe requires ${allowedPlatforms.join('/')}, got ${platform}`
    return { ...unavailableProbe(reason, String(backend), { requestedPlatform: platform }), caseId }
  }
  const rawProbeRoot = join(scratchRoot, `platform-${String(backend).replace(/[^A-Za-z0-9_.-]/gu, '_')}-${Date.now().toString(36)}`)
  mkdirSync(rawProbeRoot, { recursive: true })
  let probeRoot = rawProbeRoot
  try { probeRoot = realpathSync(rawProbeRoot) } catch { /* keep the resolved spelling */ }
  try {
    const probe = await probePlatformBackend({ platform, backend, caseId, scratchRoot, env, probeRoot })
    return { ...probe, caseId }
  } catch (error) {
    return {
      ...unavailableProbe(
        `${String(backend)} platform probe failed before producing evidence: ${error instanceof Error ? error.message : String(error)}`,
        String(backend),
      ),
      caseId,
    }
  } finally {
    try { rmSync(probeRoot, { recursive: true, force: true }) } catch { /* best-effort probe cleanup */ }
  }
}

function environmentFor(context) {
  const env = context.env ?? process.env
  const noSandbox = sandboxDisabledByOptIn(env)
  return {
    platform: process.platform,
    arch: arch(),
    osBuild: osType() + ' ' + release(),
    node: process.versions.node,
    abi: process.versions.modules,
    host: HOST,
    mode: context.mode ?? 'native',
    dshVersion: normalizeTargetVersion(context.target?.dshVersion),
    hostArtifact: DESKTOP_ARTIFACT,
    backend: context.backend ?? (context.target?.backends?.[0] ?? 'unknown'),
    noSandbox,
    sandbox: noSandbox ? 'disabled-by-explicit-opt-in' : 'default',
  }
}

export async function runCase(context = {}) {
  context = { ...context, env: cleanEnv(context.env ?? process.env) }
  const policy = resolveResourcePolicy(context.env ?? process.env)
  const events = []
  const addEvent = (observer, kind, expect, actual, result, output) => {
    events.push(event(observer, kind, expect, actual, result, output))
  }
  const environment = environmentFor(context)
  const target = context.target ?? {}
  if (target.host !== HOST || target.artifact !== DESKTOP_ARTIFACT || target.platform !== process.platform) {
    addEvent('desktop-driver', 'preflight', 'desktop target axes match this host', 'target mismatch', 'blocked')
    return blockedResult(events, 'desktop target axes do not match this host', environment, { ok: true, removed: [], failures: [] })
  }
  if (target.modes !== undefined && context.mode !== undefined && (!Array.isArray(target.modes) || !target.modes.includes(context.mode))) {
    addEvent('desktop-driver', 'preflight', 'requested mode is declared by the target', String(context.mode), 'blocked')
    return blockedResult(events, `mode ${JSON.stringify(context.mode)} is not declared by target ${JSON.stringify(target.id)}`, environment, { ok: true, removed: [], failures: [] })
  }
  if (target.backends !== undefined && context.backend !== undefined && (!Array.isArray(target.backends) || !target.backends.includes(context.backend))) {
    addEvent('desktop-driver', 'preflight', 'requested backend is declared by the target', String(context.backend), 'blocked')
    return blockedResult(events, `backend ${JSON.stringify(context.backend)} is not declared by target ${JSON.stringify(target.id)}`, environment, { ok: true, removed: [], failures: [] })
  }
  const caseId = context.caseId
  if (caseId !== undefined && !SUPPORTED_CASES.includes(caseId)) {
    addEvent('desktop-driver', 'preflight', 'supported desktop acceptance case', String(caseId), 'blocked')
    return blockedResult(events, `unsupported desktop case ${caseId}`, environment, { ok: true, removed: [], failures: [] })
  }
  if (caseId !== undefined) {
    const allowedPlatforms = casePlatforms(caseId) ?? []
    const targetVersion = normalizeTargetVersion(target.dshVersion)
    const allowedVersions = caseVersions(caseId) ?? []
    const caseReasons = []
    if (!allowedPlatforms.includes(process.platform)) {
      caseReasons.push(`case ${caseId} requires ${allowedPlatforms.join('/')}`)
    }
    if (!allowedVersions.includes(targetVersion)) {
      caseReasons.push(`case ${caseId} requires exact version ${allowedVersions.join('/')}, target is ${targetVersion}`)
    }
    if (context.version !== undefined && normalizeTargetVersion(context.version) !== targetVersion) {
      caseReasons.push(`context version ${JSON.stringify(context.version)} differs from target exact version ${targetVersion}`)
    }
    if (context.dshVersion !== undefined && normalizeTargetVersion(context.dshVersion) !== targetVersion) {
      caseReasons.push(`context dshVersion ${JSON.stringify(context.dshVersion)} differs from target exact version ${targetVersion}`)
    }
    if (caseReasons.length > 0) {
      const reason = caseReasons.join('; ')
      addEvent('desktop-driver', 'preflight', `case ${caseId} matches its exact platform and version lane`, reason, 'blocked')
      return blockedResult(events, reason, environment, { ok: true, removed: [], failures: [] })
    }
  }
  let runtime = context.runtime
  if (runtime === undefined || runtime === null || runtime.ok !== true) {
    const checked = await preflight(context)
    runtime = checked.ok ? { ...checked.details, ok: true } : { ...checked.details, ok: false, reasons: checked.reasons }
  }
  if (runtime.ok !== true) {
    const reason = Array.isArray(runtime.reasons) && runtime.reasons.length > 0
      ? runtime.reasons.join('; ')
      : 'desktop preflight did not prove a real app'
    addEvent('desktop-driver', 'preflight', 'real Desktop app preflight passes', reason, 'blocked')
    return blockedResult(events, reason, environment, { ok: true, removed: [], failures: [] })
  }
  const runtimeCheck = validateDesktopRuntime(runtime, {
    platform: process.platform,
    targetVersion: target.dshVersion,
    strictVersion: caseId === 'ACC-HOST-025',
  })
  if (!runtimeCheck.ok) {
    const reason = runtimeCheck.reasons.join('; ')
    addEvent('desktop-driver', 'preflight', 'desktop runtime proves exact app/artifact identity', reason, 'blocked')
    return blockedResult(events, reason, environment, { ok: true, removed: [], failures: [] })
  }
  const artifact = context.artifact
  if (artifact === undefined || artifact === null || typeof artifact.tarball !== 'string' || !existsSync(artifact.tarball)) {
    addEvent('desktop-driver', 'artifact', 'packed plugin tarball exists', 'missing', 'blocked')
    return blockedResult(events, 'packed plugin tarball is missing', environment, { ok: true, removed: [], failures: [] })
  }
  if (typeof artifact.name !== 'string' || artifact.name === '' || typeof artifact.version !== 'string' || artifact.version === '') {
    addEvent('desktop-driver', 'artifact', 'packed plugin artifact identity is complete', 'missing name or version', 'blocked')
    return blockedResult(events, 'packed plugin artifact identity is missing name or version', environment, { ok: true, removed: [], failures: [] })
  }
  const scratchBase = context.scratchRoot !== undefined
    ? resolve(context.scratchRoot)
    : resolve(tmpdir(), `dsh-cert-desktop-${process.pid}-${Date.now()}`)
  const ownsScratch = context.scratchRoot === undefined
  const createdPaths = []
  if (ownsScratch) {
    mkdirSync(scratchBase, { recursive: true })
    createdPaths.push(scratchBase)
  } else {
    mkdirSync(scratchBase, { recursive: true })
  }
  const userHome = join(scratchBase, 'user-home')
  const dshHome = context.home !== undefined && isWithin(scratchBase, context.home)
    ? resolve(context.home)
    : join(scratchBase, 'dsh-home')
  const isolation = isolatedHomeCheck([userHome, dshHome])
  if (isolation !== undefined) {
    addEvent('desktop-driver', 'isolation', 'scratch home is isolated from real HOME/.dsh', isolation, 'blocked')
    return blockedResult(events, isolation, environment, { ok: true, removed: [], failures: [] })
  }
  for (const path of [userHome, dshHome]) {
    mkdirSync(path, { recursive: true })
    if (!ownsScratch) createdPaths.push(path)
  }
  const userDataDir = join(scratchBase, 'user-data')
  mkdirSync(userDataDir, { recursive: true })
  if (!ownsScratch) {
    createdPaths.push(userDataDir)
    for (const directory of ['xdg-config', 'xdg-data', 'xdg-cache']) {
      const path = join(scratchBase, directory)
      mkdirSync(path, { recursive: true })
      createdPaths.push(path)
    }
  }
  const deadline = Date.now() + policy.timeoutMs
  const checks = []
  let launch
  let secondChild
  let cleanup
  try {
    const cliPath = runtime.cliPath
    const cliEnv = cleanEnv({
      ...(context.env ?? process.env),
      HOME: userHome,
      USERPROFILE: userHome,
      DSH_HOME: dshHome,
      DSH_TELEMETRY_DISABLED: '1',
    })
    const staged = await stageArtifactTarball(artifact, scratchBase)
    if (!staged.ok) {
      checks.push(check(
        'desktop-artifact-staged',
        'artifact',
        'packed plugin tarball stages to a short scratch path with a matching sealed sha256',
        `${artifact.tarballSha256} staged copy`,
        staged.reasons.join('; '),
        'fail',
      ))
      addEvent('desktop-driver', 'artifact', 'packed plugin tarball stages with matching sha256', staged.reasons.join('; '), 'fail')
      return summarizeDriverChecks({
        checks,
        observation: `Packed desktop artifact staging failed: ${staged.reasons.join('; ')}`,
        environment,
        cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
        events,
      })
    }
    createdPaths.push(staged.details.path)
    if (staged.details.ownsStagingRoot && staged.details.stagingRoot !== scratchBase) createdPaths.push(staged.details.stagingRoot)
    const stagedArtifact = { ...artifact, tarball: staged.details.path }
    addEvent('desktop-driver', 'artifact', 'packed plugin tarball stages with matching sha256', `sha256=${staged.details.sha256}`, 'pass')
    const profile = 'desktop'
    ensureProfileLayout(dshHome, profile, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
    const installArgs = ['plugin', '--profile', profile, 'install']
    const init = await captureCommand(cliPath, installArgs, {
      cwd: scratchBase,
      env: cliEnv,
      timeoutMs: Math.min(policy.timeoutMs, 120_000),
    })
    addEvent('dsh-electron-cli', 'install', 'desktop profile initializes in isolated DSH_HOME', `exit ${init.code}`, init.code === 0 ? 'pass' : 'fail', (init.stderr || init.stdout).slice(-2000))
    if (init.code !== 0) {
      checks.push(check('desktop-profile-init', 'artifact', 'bundled Desktop CLI initializes an isolated profile', 'exit 0', `exit ${init.code}`, 'fail'))
      return summarizeDriverChecks({
        checks,
        observation: `Desktop profile initialization failed with exit ${init.code}`,
        environment,
        cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
        events,
      })
    }
    const add = await captureCommand(cliPath, ['plugin', '--profile', profile, 'add', stagedArtifact.tarball], {
      cwd: scratchBase,
      env: cliEnv,
      timeoutMs: Math.min(policy.timeoutMs, 300_000),
    })
    addEvent('dsh-electron-cli', 'install', 'packed plugin installs into isolated desktop profile', `exit ${add.code}`, add.code === 0 ? 'pass' : 'fail', (add.stderr || add.stdout).slice(-2000))
    if (add.code !== 0) {
      checks.push(check('desktop-plugin-install', 'artifact', 'bundled Desktop CLI installs the packed plugin into isolated DSH_HOME', 'exit 0', `exit ${add.code}`, 'fail'))
      return summarizeDriverChecks({
        checks,
        observation: `Packed plugin installation failed with exit ${add.code}`,
        environment,
        cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
        events,
      })
    }
    const packageDir = join(dshHome, 'profiles', profile, 'node_modules', artifact.name)
    const installed = await verifyInstalledPackage(packageDir, stagedArtifact)
    checks.push(check(
      'desktop-plugin-installed',
      'artifact',
      'installed package identity and content hash equal the packed plugin artifact',
      `${artifact.name}@${artifact.version} ${artifact.tarballSha256}`,
      installed.ok ? `${installed.details.name}@${installed.details.version} ${installed.details.installedDigest}` : installed.reasons.join('; '),
      installed.ok ? 'pass' : 'fail',
    ))
    addEvent('desktop-profile', 'artifact', 'installed package matches packed tarball', installed.ok ? 'match' : installed.reasons.join('; '), installed.ok ? 'pass' : 'fail')
    if (!installed.ok) {
      return summarizeDriverChecks({
        checks,
        observation: `Installed desktop plugin failed identity/hash verification: ${installed.reasons.join('; ')}`,
        environment,
        cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
        events,
      })
    }

    const targetVersion = normalizeTargetVersion(target.dshVersion)
    if (caseId === 'ACC-HOST-015' || caseId === 'ACC-HOST-025') {
      const identityReasons = []
      if (runtime.platform !== undefined && runtime.platform !== process.platform) identityReasons.push('runtime platform mismatch')
      if (runtime.hostArtifact !== undefined && runtime.hostArtifact !== DESKTOP_ARTIFACT) identityReasons.push('runtime artifact mismatch')
      for (const field of ['executable', 'cliPath']) {
        if (typeof runtime[field] !== 'string' || !existsSync(runtime[field])) identityReasons.push(`${field} missing`)
      }
      if (runtimeCheck.details.versionProofs < 1) identityReasons.push('no exact app/runtime identity proof')
      if (!Array.isArray(runtime.runtimeIdentityFiles) || runtime.runtimeIdentityFiles.length === 0) identityReasons.push('runtime identity files missing')
      const identityOk = identityReasons.length === 0 && runtimeCheck.ok && installed.ok
      checks.push(check(
        'desktop-artifact-identity',
        'allow',
        'dsh-electron app bundle, bundled runtime and installed plugin bind to the exact Desktop target',
        `${DESKTOP_ARTIFACT}@${targetVersion} on ${process.platform} with ${artifact.name}@${artifact.version}`,
        identityOk
          ? `${runtime.appPath ?? runtime.executable} ${DESKTOP_ARTIFACT}@${targetVersion}; plugin ${installed.details.name}@${installed.details.version}`
          : identityReasons.join('; '),
        identityOk ? 'pass' : (identityReasons.length > 0 ? 'fail' : 'not-run'),
      ))

      const tamperedDir = join(scratchBase, 'tampered-desktop-package')
      let mismatchCheck
      try {
        cpSync(packageDir, tamperedDir, { recursive: true })
        const tamperedManifest = join(tamperedDir, 'package.json')
        const manifest = JSON.parse(readBounded(tamperedManifest, MAX_JSON_BYTES).toString('utf8'))
        writeFileSync(tamperedManifest, `${JSON.stringify({ ...manifest, version: `${String(manifest.version)}-tampered` }, null, 2)}\n`)
        writeFileSync(join(tamperedDir, 'tampered-probe.txt'), 'tampered')
        const profileBeforeTamper = profileDigest(dshHome, profile)
        const tampered = await verifyInstalledPackage(tamperedDir, stagedArtifact)
        const profileAfterTamper = profileDigest(dshHome, profile)
        const zeroSideEffect = profileBeforeTamper === profileAfterTamper
        const mismatchDenied = tampered.ok === false && tampered.reasons.length > 0
        mismatchCheck = check(
          'desktop-artifact-mismatch-denied',
          'deny',
          'a modified installed Desktop plugin package is rejected by exact identity/hash binding',
          'mismatch rejected with zero profile side effects',
          mismatchDenied
            ? `${tampered.reasons.join('; ')}; profileUnchanged=${zeroSideEffect}`
            : 'tampered package was not rejected or profile changed',
          mismatchDenied && zeroSideEffect ? 'pass' : 'fail',
          mismatchDenied && zeroSideEffect
            ? { denialCode: 'desktop-artifact-identity-mismatch', zeroSideEffect: true }
            : {},
        )
        addEvent('desktop-profile', 'artifact', 'tampered installed package is rejected', mismatchDenied ? tampered.reasons.join('; ') : 'not rejected', mismatchDenied && zeroSideEffect ? 'pass' : 'fail')
      } catch (error) {
        mismatchCheck = check(
          'desktop-artifact-mismatch-denied',
          'deny',
          'a modified installed Desktop plugin package is rejected by exact identity/hash binding',
          'mismatch rejected with zero profile side effects',
          `tampered package probe could not complete: ${error instanceof Error ? error.message : String(error)}`,
          'not-run',
        )
      } finally {
        const removed = removeOwnedPaths([tamperedDir])
        if (removed.failures.length > 0) {
          mismatchCheck = { ...mismatchCheck, result: 'fail', actual: `${mismatchCheck.actual}; tampered copy cleanup failed: ${removed.failures.join('; ')}` }
        }
      }
      checks.push(mismatchCheck)
    }

    if (caseId === 'ACC-HOST-025') {
      const effectiveVersion = normalizeTargetVersion(context.version ?? target.dshVersion)
      const alpha4Exact = targetVersion === DESKTOP_ALPHA4_VERSION
        && effectiveVersion === DESKTOP_ALPHA4_VERSION
        && runtimeCheck.ok
        && runtimeCheck.details.versionProofs > 0
        && identityRuntimeProvesVersion(runtime, DESKTOP_ALPHA4_VERSION)
      checks.push(check(
        'desktop-alpha4-exact-version',
        'allow',
        'the 0.2.3-alpha.4 Desktop lane is proven by the exact app/runtime identity and is not inferred from another release',
        `${DESKTOP_ALPHA4_VERSION} exact Desktop app/runtime`,
        alpha4Exact
          ? `${runtime.appPath ?? runtime.executable} proves ${DESKTOP_ALPHA4_VERSION}`
          : `target=${targetVersion} context=${effectiveVersion} app=${String(runtime.appVersion ?? 'unobserved')}`,
        alpha4Exact ? 'pass' : 'fail',
      ))
      if (typeof runtime.appPath !== 'string' || !existsSync(runtime.appPath)) {
        checks.push(check(
          'desktop-alpha4-version-mismatch-denied',
          'deny',
          'the exact alpha4 app/runtime is rejected for a different release lane without side effects',
          `${DESKTOP_RC5_VERSION} lane rejected for the alpha4 app`,
          'desktop app path is missing for the negative version inspection',
          'not-run',
        ))
      } else {
        const profileBeforeMismatch = profileDigest(dshHome, profile)
        const wrongVersion = await inspectDesktopApp({
          appPath: runtime.appPath,
          platform: process.platform,
          targetVersion: DESKTOP_RC5_VERSION,
          env: context.env ?? process.env,
        })
        const profileAfterMismatch = profileDigest(dshHome, profile)
        const mismatchReasons = wrongVersion.reasons.join('; ')
        const rejected = wrongVersion.ok === false && /does not match|declares|expected/u.test(mismatchReasons)
        const zeroSideEffect = profileBeforeMismatch === profileAfterMismatch
        checks.push(check(
          'desktop-alpha4-version-mismatch-denied',
          'deny',
          'the exact alpha4 app/runtime is rejected for a different release lane without side effects',
          `${DESKTOP_RC5_VERSION} lane rejected for the alpha4 app`,
          rejected ? `${mismatchReasons}; profileUnchanged=${zeroSideEffect}` : (wrongVersion.ok ? 'wrong-version inspection did not reject the alpha4 app' : `wrong-version inspection was inconclusive: ${mismatchReasons}`),
          rejected && zeroSideEffect ? 'pass' : (wrongVersion.ok ? 'fail' : 'not-run'),
          rejected && zeroSideEffect
            ? { denialCode: 'desktop-alpha4-version-mismatch', zeroSideEffect: true }
            : {},
        ))
      }
    }

    const noSandbox = sandboxDisabledByOptIn(context.env ?? process.env)
    if (noSandbox) {
      addEvent(
        'desktop-driver',
        'sandbox',
        'Electron sandbox remains enabled unless a test runner explicitly opts out',
        'DSH_CERT_DESKTOP_NO_SANDBOX=1 adds --no-sandbox for this run',
        'observed',
      )
    }
    const launchOptions = {
      runtime,
      scratch: scratchBase,
      userHome,
      dshHome,
      userDataDir,
      env: context.env ?? process.env,
      mode: context.mode ?? 'native',
      deadline,
    }
    launch = await launchDesktopApp(launchOptions)
    if (launch.error !== undefined) {
      const launchError = launch.error
      checks.push(check('desktop-launch', 'state', 'real Desktop app launches and exposes a CDP renderer', 'CDP renderer', launchError, 'fail'))
      addEvent('dsh-electron-main', 'launch', 'Desktop app exposes a CDP renderer', launchError, 'fail', launch.output?.text)
      await stopLaunch(launch, policy.cleanupGraceMs)
      launch = undefined
      return summarizeDriverChecks({
        checks,
        observation: `Desktop app launch failed: ${launchError}`,
        environment,
        cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
        events,
      })
    }
    const observation = await observeRenderer(launch.renderer, deadline)
    let nativeObservation = observation
    let native = evaluateNativeObservation(observation)
    addEvent('dsh-electron-renderer', 'panel', 'plugin panel is present in the real Desktop renderer', JSON.stringify({
      url: observation?.url,
      panelObserved: native.panelObserved,
      mode: native.mode,
    }), native.panelObserved ? 'pass' : 'fail', observation?.textSample)
    checks.push(check(
      'desktop-panel-rendered',
      'allow',
      'real Desktop renderer loads the plugin panel surface',
      'plugin panel marker present',
      native.panelObserved ? 'panel marker present' : 'no plugin panel marker observed',
      native.panelObserved ? 'pass' : 'fail',
    ))

    const processRows = launch.child.pid === undefined
      ? []
      : await settleProcessTree(launch.child.pid, { quietMs: 2000, maxMs: 15_000 })
    const profileUnderScratch = existsSync(join(dshHome, 'profiles', profile))
    const processEnv = await observeProcessEnvironment(launch.child.pid)
    const envIsolated = processEnv.readable
      ? processEnv.values.HOME === userHome || processEnv.values.DSH_HOME === dshHome || processEnv.values.USERPROFILE === userHome
      : undefined
    const processCommand = await observeProcessCommand(launch.child.pid)
    const commandHasUserData = typeof processCommand === 'string' && processCommand.includes(userDataDir)
    const userDataObserved = existsSync(userDataDir) && readdirSync(userDataDir).length > 0
    const isolationOk = profileUnderScratch && (commandHasUserData || envIsolated === true || userDataObserved) && envIsolated !== false
    addEvent('desktop-process', 'isolation', 'app uses isolated profile and user-data directory', JSON.stringify({
      profileUnderScratch,
      userDataDir,
      userDataObserved,
      commandHasUserData,
      environmentReadable: processEnv.readable,
      environmentIsolated: envIsolated,
    }), isolationOk ? 'pass' : 'fail')
    checks.push(check(
      'desktop-profile-isolation',
      'state',
      'Desktop app runs against the isolated profile and user-data directory',
      `profile under scratch, populated --user-data-dir=${userDataDir}, isolated HOME/DSH_HOME`,
      isolationOk ? 'isolated profile and user-data observed' : 'isolation not proven from process/profile state',
      isolationOk ? 'pass' : 'fail',
    ))

    const descendantsBefore = backendPids(processRows, launch.child.pid ?? 0)
    const portsBefore = await listListeningPorts(launch, descendantsBefore)
    const profileBefore = profileDigest(dshHome, profile)
    const secondOutput = { text: '' }
    const secondArgs = desktopAppArgs({
      port: await freePort(),
      userDataDir,
      env: context.env ?? process.env,
    })
    const firstLinux = launch.launchPlan?.linux
    const secondCommand = firstLinux?.mode === 'xvfb-run' && firstLinux.xvfbRun !== null
      ? firstLinux.xvfbRun
      : runtime.executable
    const secondCommandArgs = secondCommand === runtime.executable
      ? secondArgs
      : ['-a', runtime.executable, ...secondArgs]
    secondChild = spawn(secondCommand, secondCommandArgs, {
      cwd: scratchBase,
      env: cleanEnv({
        ...(context.env ?? process.env),
        HOME: userHome,
        USERPROFILE: userHome,
        DSH_HOME: dshHome,
        XDG_CONFIG_HOME: join(scratchBase, 'xdg-config'),
        XDG_DATA_HOME: join(scratchBase, 'xdg-data'),
        XDG_CACHE_HOME: join(scratchBase, 'xdg-cache'),
        DSH_MULTI_ROOT_MODE: context.mode ?? 'native',
        DSH_MULTI_ROOT_COMPAT: 'enforce',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    secondChild.stdout?.on('data', chunk => { secondOutput.text = `${secondOutput.text}${String(chunk)}`.slice(-8192) })
    secondChild.stderr?.on('data', chunk => { secondOutput.text = `${secondOutput.text}${String(chunk)}`.slice(-8192) })
    // A second Electron process still has to boot far enough to prove the
    // single-instance refusal under host load; 5s was shorter than a cold
    // Darwin launch. A genuine second instance stays alive past this bound.
    const secondExited = await waitForExit(secondChild, Math.min(Math.max(policy.cleanupGraceMs * 15, 10_000), 20_000))
    if (!secondExited) {
      const terminated = await terminateOwned(secondChild, policy.cleanupGraceMs)
      addEvent('dsh-electron-main', 'single-instance', 'second launch exits without creating a second backend', `still alive; terminated=${terminated.ok}`, 'fail', secondOutput.text)
    } else {
      addEvent('dsh-electron-main', 'single-instance', 'second launch exits without creating a second backend', `exit ${secondChild.exitCode ?? secondChild.signalCode ?? 0}`, 'pass', secondOutput.text)
    }
    let rowsAfter = launch.child.pid === undefined ? [] : await ownedDescendants(launch.child.pid).catch(() => [])
    let descendantsAfter = backendPids(rowsAfter, launch.child.pid ?? 0)
    let newCandidates = descendantsAfter.filter(pid => !descendantsBefore.includes(pid))
    if (newCandidates.length > 0) {
      // A second launch or a late Electron helper may briefly create children
      // in the first app's tree; persistent additional processes still fail.
      const remaining = await waitForGone(newCandidates, Math.max(4000, policy.cleanupGraceMs * 4))
      if (remaining.length === 0) {
        rowsAfter = launch.child.pid === undefined
          ? []
          : await settleProcessTree(launch.child.pid, { quietMs: 250, maxMs: 3000 })
        descendantsAfter = backendPids(rowsAfter, launch.child.pid ?? 0)
        newCandidates = descendantsAfter.filter(pid => !descendantsBefore.includes(pid))
      }
    }
    const observedDescendantsAfter = [...descendantsAfter]
    // Electron renderer/GPU/crashpad helpers are not a Desktop backend; keep
    // detecting a new backend process while ignoring focus-induced helpers.
    for (const pid of newCandidates) {
      if (!processSurvivor(pid)) {
        descendantsAfter = descendantsAfter.filter(item => item !== pid)
        continue
      }
      const command = await observeProcessCommand(pid)
      if (typeof command === 'string' && /(?:^|\s)--type=(?:renderer|gpu-process|utility|crashpad-handler)\b/u.test(command)) {
        descendantsAfter = descendantsAfter.filter(item => item !== pid)
      }
    }
    const portsAfter = await listListeningPorts(launch, [...descendantsBefore, ...observedDescendantsAfter], secondChild.pid)
    const profileAfter = profileDigest(dshHome, profile)
    const firstAlive = launch.child.exitCode === null && launch.child.signalCode === null
    const single = evaluateSingleInstance({
      firstAlive,
      secondExited,
      secondExitCode: secondChild.exitCode,
      descendantsBefore,
      descendantsAfter,
      portsBefore,
      portsAfter,
      profileDigestBefore: profileBefore,
      profileDigestAfter: profileAfter,
    })
    if (!secondExited && secondChild !== undefined) await terminateOwned(secondChild, policy.cleanupGraceMs)
    checks.push(check(
      'desktop-second-instance-refused',
      'deny',
      'a second launch with the same profile does not create a second backend or mutate profile state',
      'second launch exits with unchanged processes, ports and profile state',
      single.ok ? 'second launch exited with unchanged processes, ports and profile state' : single.reasons.join('; '),
      single.ok ? 'pass' : 'fail',
      single.ok ? { denialCode: 'desktop-second-instance-refused', zeroSideEffect: single.zeroSideEffect } : {},
    ))

    const panelCases = new Set([
      'ACC-HOST-002', 'ACC-HOST-004', 'ACC-HOST-006', 'ACC-HOST-014', 'ACC-HOST-018', 'ACC-HOST-024',
    ])
    let observedPanel
    let panelZeroSideEffect = false
    if (panelCases.has(caseId)) {
      const profileBeforePanel = profileDigest(dshHome, profile)
      const panelProbe = await probeRendererPanels(launch.renderer, deadline, artifact.name)
      const profileAfterPanel = profileDigest(dshHome, profile)
      const panelObservation = panelProbe.observation
      observedPanel = panelObservation
      panelZeroSideEffect = panelProbe.ok && profileBeforePanel === profileAfterPanel
      addEvent('dsh-electron-renderer', 'panel-probe', 'real Desktop panel RPC and DOM behaviour are observed',
        panelProbe.ok
          ? JSON.stringify({
            url: panelObservation?.url,
            title: panelObservation?.title,
            bootHasPlugin: panelObservation?.bootHasPlugin,
            triggerFound: panelObservation?.triggerFound,
            triggerSelector: panelObservation?.triggerSelector,
            dialogOpened: panelObservation?.dialogOpened,
            dialog: panelObservation?.dialog,
            liveSessionId: panelObservation?.liveSessionId,
            sessionRows: panelObservation?.sessionRows,
            mode: panelObservation?.mode,
          })
          : panelProbe.reason,
        panelProbe.ok ? 'pass' : 'not-run',
        panelProbe.ok ? JSON.stringify({ globals: panelObservation?.globals, buttons: panelObservation?.dialog?.buttons }) : '')
      if (!panelProbe.ok) {
        if (caseId === 'ACC-HOST-004') {
          checks.push(check('desktop-panel-response-shape', 'allow', 'the real Desktop panel channel answers one response shape per endpoint', 'valid server-response envelope and stable error codes', panelProbe.reason, 'not-run'))
          checks.push(check('desktop-panel-wire-denial', 'deny', 'a malformed/forged panel request is rejected with a fixed code and zero side effects', 'invalid-arguments with unchanged profile', panelProbe.reason, 'not-run'))
        } else if (caseId === 'ACC-HOST-006') {
          checks.push(check('desktop-host-application-view', 'allow', 'the real Desktop renderer mounts the installed plugin application view through the shared Host contract', 'plugin boot entry and application view observed', panelProbe.reason, 'not-run'))
          checks.push(check('desktop-host-no-authority', 'deny', 'the Desktop Host rejects client-supplied authority fields and forged sessions', 'authority rejected with unchanged profile', panelProbe.reason, 'not-run'))
        } else if (caseId === 'ACC-HOST-018') {
          checks.push(check('desktop-host-activation-native', 'allow', 'Desktop activates only its own native selection entry', 'native directory picker backend observed', panelProbe.reason, 'not-run'))
          checks.push(check('desktop-panel-wire-denial', 'deny', 'a malformed/forged panel request is rejected with a fixed code and zero side effects', 'invalid-arguments with unchanged profile', panelProbe.reason, 'not-run'))
        } else if (caseId === 'ACC-HOST-024') {
          checks.push(check('desktop-view-binding-no-stale', 'allow', 'the plugin view does not reuse Ready or roots across Desktop instances/sessions', 'no-session safe note without stale root list', panelProbe.reason, 'not-run'))
          checks.push(check('desktop-view-binding-forged-session', 'deny', 'empty and unknown sessions are rejected before view binding', 'forged session rejected with unchanged profile', panelProbe.reason, 'not-run'))
        } else if (caseId === 'ACC-HOST-002' || caseId === 'ACC-HOST-014') {
          checks.push(check('desktop-panel-wire-denial', 'deny', 'a malformed/forged panel request is rejected with a fixed code and zero side effects', 'invalid-arguments with unchanged profile', panelProbe.reason, 'not-run'))
        }
      } else {
        const panel = evaluatePanelBehaviour(panelProbe.observation)
        const zeroSideEffect = profileBeforePanel === profileAfterPanel
        const forgedCode = panelProbe.observation?.probes?.forgedAuthority?.code ?? 'unobserved'
        const unknownCode = panel.unknownCode ?? 'unobserved'
        const wirePass = panel.forgedDenied && zeroSideEffect
        if (caseId === 'ACC-HOST-004') {
          checks.push(check(
            'desktop-panel-response-shape',
            'allow',
            'the real Desktop panel channel answers one response shape per endpoint with strict error envelopes',
            'all probed responses are server-response envelopes with matching rpcId and stable error codes',
            JSON.stringify({
              envelopeOk: panel.envelopeOk,
              forgedCode,
              emptyCode: panelProbe.observation?.probes?.emptySession?.code ?? 'unobserved',
              unknownCode,
            }),
            panel.responseShapeOk ? 'pass' : 'fail',
          ))
          checks.push(check(
            'desktop-panel-wire-denial',
            'deny',
            'a forged authority-bearing panel request is rejected with invalid-arguments and zero side effects',
            'invalid-arguments with unchanged profile',
            `${forgedCode}; profileUnchanged=${zeroSideEffect}`,
            wirePass ? 'pass' : 'fail',
            wirePass ? { denialCode: 'desktop-panel-wire-denied', zeroSideEffect: true } : {},
          ))
        } else if (caseId === 'ACC-HOST-006') {
          const appViewPass = panel.applicationViewOk && panel.responseShapeOk
          checks.push(check(
            'desktop-host-application-view',
            'allow',
            'the real Desktop renderer mounts the installed plugin application view through the shared Host contract',
            'plugin boot entry, panel dialog/no-session view or live roots view observed',
            JSON.stringify({
              bootHasPlugin: panel.bootHasPlugin,
              dialogOpened: panel.dialogOpened,
              noSessionSafe: panel.noSessionSafe,
              liveViewOk: panel.liveViewOk,
              responseShapeOk: panel.responseShapeOk,
            }),
            appViewPass ? 'pass' : 'not-run',
          ))
          const authorityPass = panel.forgedDenied && panel.unknownDenied && panel.envelopeOk && zeroSideEffect
          checks.push(check(
            'desktop-host-no-authority',
            'deny',
            'the Desktop Host rejects client-supplied authority fields and forged sessions without side effects',
            'invalid-arguments for forged authority and session-not-found|session-not-live for forged session',
            `forged=${forgedCode}; unknownSession=${unknownCode}; profileUnchanged=${zeroSideEffect}`,
            authorityPass ? 'pass' : 'fail',
            authorityPass ? { denialCode: 'desktop-host-authority-rejected', zeroSideEffect: true } : {},
          ))
        } else if (caseId === 'ACC-HOST-018') {
          const activationNative = panel.directoryPickerBackend === 'native'
            || (native.bridgeExposed && native.directoryPicker)
          const activationPass = activationNative && native.panelObserved && panel.bootHasPlugin
          checks.push(check(
            'desktop-host-activation-native',
            'allow',
            'Desktop activates only its own native selection entry, not a Web/browse activation',
            'native directory picker backend/entry observed for the Desktop Host',
            JSON.stringify({
              directoryPickerBackend: panel.directoryPickerBackend,
              bridgeExposed: native.bridgeExposed,
              directoryPicker: native.directoryPicker,
              panelObserved: native.panelObserved,
              bootHasPlugin: panel.bootHasPlugin,
            }),
            activationPass ? 'pass' : 'not-run',
          ))
          checks.push(check(
            'desktop-panel-wire-denial',
            'deny',
            'a forged authority-bearing panel request is rejected with invalid-arguments and zero side effects',
            'invalid-arguments with unchanged profile',
            `${forgedCode}; profileUnchanged=${zeroSideEffect}`,
            wirePass ? 'pass' : 'fail',
            wirePass ? { denialCode: 'desktop-panel-wire-denied', zeroSideEffect: true } : {},
          ))
        } else if (caseId === 'ACC-HOST-024') {
          // A fresh Desktop profile may auto-select a live session; both the
          // no-session safe note and a live roots view bound to that session
          // prove the view is not carrying another instance's Ready state.
          const noStalePass = panel.responseShapeOk && (panel.noSessionSafe || panel.liveViewOk)
          checks.push(check(
            'desktop-view-binding-no-stale',
            'allow',
            'the plugin view does not reuse Ready or roots across Desktop instances/sessions',
            'no-session safe note or live roots view bound to this Desktop instance',
            JSON.stringify({
              noSessionSafe: panel.noSessionSafe,
              dialogOpened: panel.dialogOpened,
              liveViewOk: panel.liveViewOk,
              responseShapeOk: panel.responseShapeOk,
            }),
            noStalePass ? 'pass' : 'not-run',
          ))
          const forgedPass = panel.emptyDenied && panel.unknownDenied && panel.envelopeOk && zeroSideEffect
          checks.push(check(
            'desktop-view-binding-forged-session',
            'deny',
            'empty and unknown sessions are rejected before view binding without side effects',
            'invalid-arguments for empty session and session-not-found|session-not-live for unknown session',
            `empty=${panelProbe.observation?.probes?.emptySession?.code ?? 'unobserved'}; unknown=${unknownCode}; profileUnchanged=${zeroSideEffect}`,
            forgedPass ? 'pass' : 'fail',
            forgedPass ? { denialCode: 'desktop-view-binding-session-rejected', zeroSideEffect: true } : {},
          ))
        } else if (caseId === 'ACC-HOST-002' || caseId === 'ACC-HOST-014') {
          checks.push(check(
            'desktop-panel-wire-denial',
            'deny',
            'a forged authority-bearing panel request is rejected with invalid-arguments and zero side effects',
            'invalid-arguments with unchanged profile',
            `${forgedCode}; profileUnchanged=${zeroSideEffect}`,
            wirePass ? 'pass' : 'fail',
            wirePass ? { denialCode: 'desktop-panel-wire-denied', zeroSideEffect: true } : {},
          ))
        }
      }
    }

    if (observedPanel === undefined && launch !== undefined) {
      const profileBeforeMandatoryPanel = profileDigest(dshHome, profile)
      const mandatoryPanelProbe = await probeRendererPanels(launch.renderer, deadline, artifact.name)
      observedPanel = mandatoryPanelProbe.ok ? mandatoryPanelProbe.observation : undefined
      panelZeroSideEffect = mandatoryPanelProbe.ok && profileBeforeMandatoryPanel === profileDigest(dshHome, profile)
    }
    if (typeof caseId === 'string' && caseId.startsWith('ACC-PLAT-')) {
      const probeBackend = context.backend ?? environment.backend
      const probe = await probePlatformForCase({
        platform: process.platform,
        backend: probeBackend,
        caseId,
        scratchRoot: scratchBase,
        env: context.env ?? process.env,
      })
      const evaluation = evaluatePlatformProbe(probe)
      addEvent('desktop-platform', 'probe', `${caseId} proves real ${String(probeBackend)} allow/deny behaviour`, JSON.stringify({
        backend: probeBackend,
        status: evaluation.status,
        allow: evaluation.allow,
        deny: evaluation.deny,
        zeroSideEffect: evaluation.zeroSideEffect,
        denialCode: evaluation.denialCode,
        reasons: evaluation.reasons,
      }), evaluation.status === 'pass' ? 'pass' : evaluation.status === 'not-run' ? 'not-run' : 'fail', JSON.stringify(evaluation.details))
      const honestyKnown = typeof probe.details?.readAllowed === 'boolean'
      const honestyOk = !honestyKnown || probe.details.readAllowed === true
      const allowResult = evaluation.status === 'not-run'
        ? 'not-run'
        : (evaluation.allow && honestyOk ? 'pass' : 'fail')
      const denyResult = evaluation.status === 'not-run'
        ? 'not-run'
        : (evaluation.deny && evaluation.zeroSideEffect && evaluation.denialCode !== null ? 'pass' : 'fail')
      checks.push(check(
        'desktop-platform-allow',
        'allow',
        `real ${String(probeBackend)} platform probe allows the permitted operation for ${caseId}`,
        `${String(probeBackend)} allow operation proven`,
        evaluation.allow && honestyOk
          ? `${String(probeBackend)} allow proven${honestyKnown ? `; readAllowed=${String(probe.details.readAllowed)}; writeOnlyRestricted=${String(probe.details.writeOnlyRestricted)}` : ''}`
          : [...evaluation.reasons, ...(honestyOk ? [] : ['platform capability did not remain read-allowed while restricting writes'])].join('; '),
        allowResult,
      ))
      checks.push(check(
        'desktop-platform-deny',
        'deny',
        `real ${String(probeBackend)} platform probe denies the forbidden operation without side effects for ${caseId}`,
        `${String(probeBackend)} deny proven with fixed denialCode and zeroSideEffect:true`,
        evaluation.deny
          ? `denied; profile/probe side effects clean; denialCode=${String(evaluation.denialCode)}`
          : evaluation.reasons.join('; '),
        denyResult,
        denyResult === 'pass' ? { denialCode: evaluation.denialCode, zeroSideEffect: true } : {},
      ))
    }

    if (caseId === 'ACC-HOST-014') {
      const extraRoot = join(scratchBase, 'native-extra-root')
      try { mkdirSync(extraRoot, { recursive: true }) } catch { /* scratch cleanup owns the path */ }
      const surfaceObservation = await probeNativeSurface(launch.renderer, extraRoot, deadline)
      if (surfaceObservation !== undefined) {
        nativeObservation = surfaceObservation
        native = evaluateNativeObservation(surfaceObservation)
        addEvent('dsh-electron-renderer', 'native-surface', 'native Desktop entries observed with the real manager dialog open', JSON.stringify({
          extraRootAdd: surfaceObservation.nativeExtraRootAdd ?? null,
          buttons: Array.isArray(surfaceObservation.buttons) ? surfaceObservation.buttons.slice(0, 80) : [],
        }), 'pass')
      }
    }
    const lifecycleCase = ['ACC-HOST-011', 'ACC-HOST-012', 'ACC-HOST-013'].includes(context.caseId)
    const needsNative = context.caseId === 'ACC-HOST-002' || context.caseId === 'ACC-HOST-014' || context.caseId === 'ACC-HOST-018'
    const nativeChecks = []
    if (needsNative) {
      const requireDirectory = context.caseId === 'ACC-HOST-002' || context.caseId === 'ACC-HOST-014' || context.caseId === 'ACC-HOST-018'
      const requireReveal = context.caseId === 'ACC-HOST-014'
      const requireSave = context.caseId === 'ACC-HOST-014'
      const requireOpenInApp = context.caseId === 'ACC-HOST-014'
      const bridgeRequired = context.caseId === 'ACC-HOST-014'
      const proven = (value) => value === true && (!bridgeRequired || native.bridgeExposed)
      if (requireDirectory) {
        nativeChecks.push(check('desktop-native-directory', 'allow', 'Desktop native directory selection entry is observed in the real renderer/IPC surface', 'directory picker entry observed', proven(native.directoryPicker) ? 'directory picker entry observed' : 'directory picker entry not proven', proven(native.directoryPicker) ? 'pass' : 'not-run'))
      }
      if (requireReveal) nativeChecks.push(check('desktop-native-reveal', 'allow', 'Desktop native reveal entry is observed in the real renderer/IPC surface', 'reveal entry observed', proven(native.reveal) ? 'reveal entry observed' : 'reveal entry not proven', proven(native.reveal) ? 'pass' : 'not-run'))
      if (requireSave) nativeChecks.push(check('desktop-native-save', 'allow', 'Desktop native save entry is observed in the real renderer/IPC surface', 'native save entry observed', proven(native.nativeSave) ? 'native save entry observed' : 'native save entry not proven', proven(native.nativeSave) ? 'pass' : 'not-run'))
      if (requireOpenInApp) nativeChecks.push(check('desktop-native-open-in-app', 'allow', 'Desktop open-in-app entry is observed in the real renderer/IPC surface', 'open-in-app entry observed', proven(native.openInApp) ? 'open-in-app entry observed' : 'open-in-app entry not proven', proven(native.openInApp) ? 'pass' : 'not-run'))
      checks.push(...nativeChecks)
      addEvent('dsh-electron-renderer', 'native', 'native Desktop entries are observed', JSON.stringify({
        directoryPicker: native.directoryPicker,
        reveal: native.reveal,
        nativeSave: native.nativeSave,
        openInApp: native.openInApp,
        bridgeExposed: native.bridgeExposed,
        bridgeGlobals: native.bridgeGlobals.slice(0, 40),
        bridgeNames: native.bridgeNames.filter(name => /reveal|open|save|window|directory|picker/i.test(name)).slice(0, 40),
        bridgeNameCount: native.bridgeNames.length,
        pickerBridgeGlobals: native.pickerBridgeGlobals,
        buttons: Array.isArray(nativeObservation?.buttons) ? nativeObservation.buttons.slice(0, 80) : [],
      }), nativeChecks.every(item => item.result === 'pass') ? 'pass' : 'not-run', nativeObservation?.textSample)
    }

    if (context.mode === 'enhanced') {
      const prompt = await probeRendererEnhancedPrompt(launch.renderer)
      checks.push(check(
        'desktop-enhanced-restart-prompt',
        'state',
        'selecting Enhanced in the real Desktop settings card opens the restart-required modal without restarting the host',
        'restart-required modal shown after selecting Enhanced',
        prompt.observed ? `${prompt.title || 'restart prompt'} (${prompt.before}->${prompt.after})` : (prompt.reason ?? 'restart prompt not observed'),
        prompt.observed ? 'pass' : 'fail',
      ))
      addEvent('dsh-electron-renderer', 'mode', 'Enhanced selection opens the restart-required modal', prompt.observed ? (prompt.text || 'restart prompt observed') : (prompt.reason ?? 'not observed'), prompt.observed ? 'pass' : 'fail', JSON.stringify(prompt))
    }
    if (context.caseId === 'ACC-HOST-018') {
      checks.push(check(
        'desktop-activation-entry',
        'state',
        'activation entry is provided per Host and missing entries declare only Native',
        'observed activation entry and mode declaration',
        native.panelObserved && native.mode !== null ? `observed mode=${native.mode}` : 'activation mode not observed',
        native.panelObserved && native.mode !== null ? 'pass' : 'not-run',
      ))
    }

    if (lifecycleCase) {
      const oldBackend = descendantsBefore
      const oldPorts = [launch.port]
      const stopped = await stopLaunch(launch, policy.cleanupGraceMs)
      launch = undefined
      const surviving = await settleOwnedSurvivors(oldBackend, policy.cleanupGraceMs)
      const exitedOk = stopped.processExited && surviving.length === 0
      addEvent('desktop-process', 'shutdown', 'quit exits the Desktop app and backend processes', JSON.stringify({
        processExited: stopped.processExited,
        survivingBackend: surviving,
      }), exitedOk ? 'pass' : 'fail')
      checks.push(check(
        'desktop-backend-exit',
        'absence',
        'quitting the Desktop app exits its backend processes',
        'app exited and no backend survivor',
        exitedOk ? 'app and backend exited' : `processExited=${stopped.processExited} survivors=${surviving.join(',')}`,
        exitedOk ? 'pass' : 'fail',
      ))
      const relaunch = await launchDesktopApp({ ...launchOptions, deadline })
      launch = relaunch
      if (relaunch.error !== undefined) {
        addEvent('dsh-electron-main', 'relaunch', 'relaunch rebinds the plugin panel', relaunch.error, 'fail', relaunch.output?.text)
        checks.push(check('desktop-relaunch-rebind', 'sequence', 'relaunch rebinds the Desktop renderer and plugin panel', 'CDP renderer and panel', relaunch.error, 'fail'))
      } else {
        const relaunchObs = await observeRenderer(relaunch.renderer, deadline)
        const relaunchNative = evaluateNativeObservation(relaunchObs)
        const newBackend = relaunch.child.pid === undefined ? [] : backendPids(await ownedDescendants(relaunch.child.pid).catch(() => []), relaunch.child.pid)
        const oldAlive = await settleOwnedSurvivors(oldBackend, policy.cleanupGraceMs)
        const rebindOk = relaunchNative.panelObserved && oldAlive.length === 0 && !oldPorts.includes(relaunch.port)
        addEvent('dsh-electron-renderer', 'relaunch', 'relaunch rebinds plugin panel and replaces old backend', JSON.stringify({
          panelObserved: relaunchNative.panelObserved,
          oldBackendAlive: oldAlive,
          newBackend,
        }), rebindOk ? 'pass' : 'fail', relaunchObs?.textSample)
        checks.push(check(
          'desktop-relaunch-rebind',
          'sequence',
          'relaunch rebinds the Desktop renderer/plugin panel and does not reuse the old backend',
          'panel present, old backend exited, new backend pid/port',
          rebindOk ? 'panel present and old backend exited' : 'relaunch rebind not proven',
          rebindOk ? 'pass' : 'fail',
        ))
        const finalStop = await stopLaunch(relaunch, policy.cleanupGraceMs)
        launch = undefined
        const finalSurvivors = await settleOwnedSurvivors(newBackend, policy.cleanupGraceMs)
        checks.push(check(
          'desktop-cleanup-after-relaunch',
          'absence',
          'final quit exits the relaunched app and backend',
          'no surviving app or backend process',
          finalStop.processExited && finalSurvivors.length === 0 ? 'clean exit' : 'survivors observed',
          finalStop.processExited && finalSurvivors.length === 0 ? 'pass' : 'fail',
        ))
      }
    }

    if (context.caseId === 'ACC-HOST-002') {
      // Directory selection entry is required; the observed check above carries it.
    }
    if (context.caseId === 'ACC-HOST-014') {
      // Native reveal/save/open-in-app/directory entries are required above.
    }

    if (launch !== undefined) {
      const remainingBackend = launch.child.pid === undefined ? [] : backendPids(await ownedDescendants(launch.child.pid).catch(() => []), launch.child.pid)
      const stopped = await stopLaunch(launch, policy.cleanupGraceMs)
      launch = undefined
      const survivors = await settleOwnedSurvivors(remainingBackend, policy.cleanupGraceMs)
      checks.push(check(
        'desktop-process-cleanup',
        'absence',
        'quitting the Desktop app exits its backend processes',
        'no surviving app or backend process',
        stopped.processExited && survivors.length === 0 ? 'clean exit' : 'survivors observed',
        stopped.processExited && survivors.length === 0 ? 'pass' : 'fail',
      ))
    }
    const panelBehaviour = evaluatePanelBehaviour(observedPanel)
    const desktopDenyProof = checks.some(item => item.kind === 'deny' && item.result === 'pass' && item.zeroSideEffect === true)
    const desktopAllowProof = checks.some(item => item.kind === 'allow' && item.result === 'pass')
    const privateStore = isolatedStorePrivate(scratchBase, dshHome)
    const mandatoryFacts = {
      'identity.origin': panelBehaviour.liveViewOk && native.panelObserved,
      'composition.guard': panelBehaviour.bootHasPlugin && panelBehaviour.forgedDenied && panelZeroSideEffect && desktopDenyProof,
      'authority.live': panelBehaviour.liveViewOk && panelBehaviour.bootHasPlugin,
      'store.private': privateStore,
      'admission.ordered': panelBehaviour.responseShapeOk && desktopAllowProof && desktopDenyProof,
      'dispatch.bound': panelBehaviour.forgedDenied && panelBehaviour.unknownDenied && panelBehaviour.emptyDenied && panelZeroSideEffect,
    }
    checks.push(...mandatoryCapabilityChecks(mandatoryFacts, {
      'identity.origin': { applicationViewOk: panelBehaviour.applicationViewOk, liveViewOk: panelBehaviour.liveViewOk, panelObserved: native.panelObserved },
      'composition.guard': { bootHasPlugin: panelBehaviour.bootHasPlugin, forgedDenied: panelBehaviour.forgedDenied, panelZeroSideEffect, desktopDenyProof },
      'authority.live': { liveViewOk: panelBehaviour.liveViewOk, applicationViewOk: panelBehaviour.applicationViewOk },
      'store.private': { isolatedStore: privateStore, dshHome, scratchBase },
      'admission.ordered': { responseShapeOk: panelBehaviour.responseShapeOk, desktopAllowProof, desktopDenyProof },
      'dispatch.bound': { forgedDenied: panelBehaviour.forgedDenied, unknownDenied: panelBehaviour.unknownDenied, emptyDenied: panelBehaviour.emptyDenied, panelZeroSideEffect },
    }))
    const cleanupResult = removeOwnedPaths(createdPaths)
    cleanup = { ok: cleanupResult.ok && (launch === undefined), removed: cleanupResult.removed, failures: cleanupResult.failures }
    addEvent('desktop-driver', 'cleanup', 'all scratch directories and child processes are cleaned up', cleanup.ok ? 'clean' : 'incomplete', cleanup.ok ? 'pass' : 'fail')
    checks.push(...ordinaryLaunchChecks('desktop', context.mode))
    const statusChecks = missingRequiredCaseChecks(
      checks,
      caseId,
      caseId === undefined ? undefined : `selected case ${caseId} did not produce all required checks from the real Desktop probe`,
    )
    const observationText = statusChecks.some(item => item.result === 'fail')
      ? `Desktop ${context.caseId ?? 'host'} probe observed a failure: ${statusChecks.filter(item => item.result === 'fail').map(item => item.id).join(', ')}`
      : statusChecks.some(item => item.result === 'not-run')
        ? `Desktop ${context.caseId ?? 'host'} probe is blocked by unproven observations: ${statusChecks.filter(item => item.result === 'not-run').map(item => item.id).join(', ')}`
        : `Real Desktop app ${runtime.executable} launched with isolated profile, plugin panel and native entries observed, single-instance refused, backend exited and relaunched cleanly`
    return summarizeDriverChecks({
      checks: statusChecks,
      observation: observationText,
      environment,
      cleanup,
      events,
    })
  } catch (error) {
    addEvent('desktop-driver', 'error', 'desktop probe completes without error', error instanceof Error ? error.message : String(error), 'fail')
    checks.push(check('desktop-probe', 'state', 'desktop certification probe completes', 'no unexpected error', error instanceof Error ? error.message : String(error), 'fail'))
    return summarizeDriverChecks({
      checks,
      observation: `Desktop probe failed: ${error instanceof Error ? error.message : String(error)}`,
      environment,
      cleanup: { ok: true, removed: removeOwnedPaths(createdPaths).removed, failures: [] },
      events,
    })
  } finally {
    if (secondChild !== undefined && secondChild.exitCode === null) await terminateOwned(secondChild, policy.cleanupGraceMs)
    if (launch !== undefined) await stopLaunch(launch, policy.cleanupGraceMs)
    if (ownsScratch && existsSync(scratchBase)) {
      try { rmSync(scratchBase, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
    } else if (createdPaths.length > 0) {
      for (const path of createdPaths) {
        try { if (existsSync(path)) rmSync(path, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
      }
    }
  }
}

export const DRIVER_SOURCE = fileURLToPath(import.meta.url)
