/**
 * Real Web Host certification driver (host=web).
 *
 * Installs the exact packed plugin tarball into an isolated DSH_HOME/profile
 * through the exact target DSH CLI with copy-import and no version exemption,
 * boots the real `dsh web --no-open --host 127.0.0.1 --port 0` Host, drives
 * the served UI through real Chromium/Playwright and probes the authenticated
 * panel channel over real HTTP. Every event/output is redacted so the launch
 * URL token and cookies never enter evidence. Missing real Host/artifact/
 * Playwright conditions return blocked/fail, never pass.
 *
 * Supported cases: every Web acceptance case exposed by the frozen matrix
 * (ACC-HOST-001/004/006/010/016/018/020/024/025 and ACC-PLAT-001..018).
 *
 * @module scripts/lib/certification-drivers/web
 */

import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, openSync, readSync, readlinkSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { homedir, release, tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { ensureProfileCopyImport } from '../dsh-runtime.mjs'
import {
  boundedText,
  normalizeVersion,
  reportedDshVersion,
  redactText,
  redactUrl,
  runBounded,
  startSupervisedProcess,
} from '../certification-execution.mjs'
import { resolveResourcePolicy } from '../resource-policy.mjs'
import { ordinaryLaunchChecks } from './activation.mjs'
import { isolatedStorePrivate, mandatoryCapabilityChecks } from './mandatory-capabilities.mjs'
import {
  findExecutable,
  findSshClient,
  guestFixtureFor,
  loopbackSftpPrerequisite,
  probeGuestSftp,
  probePackedSftp,
  probeSshPeers,
  probeSshRefusal,
} from './remote-fixtures.mjs'

export const HOST = 'web'
export const WEB_RC5_VERSION = '0.2.2-rc.5'
export const WEB_ALPHA4_VERSION = '0.2.3-alpha.4'
export const WEB_SUPPORT_MATRIX = Object.freeze([
  '0.1.5-rc.2', '0.1.6-alpha.1', '0.1.6-alpha.2', '0.1.7-alpha.1', '0.1.7-alpha.2', '0.1.7-rc.1',
  '0.1.7-rc.2', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-alpha.1', '0.2.1-alpha.2', '0.2.1-alpha.3',
  '0.2.1-alpha.4', '0.2.1-alpha.5', '0.2.1-rc.1', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4',
  '0.2.1-rc.5', '0.2.2-alpha.2', '0.2.2-alpha.3', '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.3',
  '0.2.2-rc.4', '0.2.2-rc.5', '0.2.3-alpha.2', '0.2.3-alpha.3', '0.2.3-alpha.4',
])
export const SUPPORTED_CASES = Object.freeze([
  'ACC-HOST-001', 'ACC-HOST-004', 'ACC-HOST-006', 'ACC-HOST-010', 'ACC-HOST-016', 'ACC-HOST-018',
  'ACC-HOST-020', 'ACC-HOST-024', 'ACC-HOST-025',
  'ACC-PLAT-001', 'ACC-PLAT-002', 'ACC-PLAT-003', 'ACC-PLAT-004', 'ACC-PLAT-005', 'ACC-PLAT-006',
  'ACC-PLAT-007', 'ACC-PLAT-008', 'ACC-PLAT-009', 'ACC-PLAT-010', 'ACC-PLAT-011', 'ACC-PLAT-012',
  'ACC-PLAT-013', 'ACC-PLAT-014', 'ACC-PLAT-015', 'ACC-PLAT-016', 'ACC-PLAT-017', 'ACC-PLAT-018',
])
export const CASE_PLATFORMS = Object.freeze({
  'ACC-HOST-001': Object.freeze(['darwin', 'linux', 'win32']),
  'ACC-HOST-004': Object.freeze(['darwin']),
  'ACC-HOST-006': Object.freeze(['darwin']),
  'ACC-HOST-010': Object.freeze(['darwin', 'linux', 'win32']),
  'ACC-HOST-016': Object.freeze(['darwin', 'linux', 'win32']),
  'ACC-HOST-018': Object.freeze(['darwin']),
  'ACC-HOST-020': Object.freeze(['darwin', 'linux', 'win32']),
  'ACC-HOST-024': Object.freeze(['darwin']),
  'ACC-HOST-025': Object.freeze(['darwin', 'linux', 'win32']),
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
  'ACC-PLAT-013': Object.freeze(['darwin', 'linux', 'win32']),
  'ACC-PLAT-014': Object.freeze(['darwin', 'linux', 'win32']),
  'ACC-PLAT-015': Object.freeze(['darwin', 'linux', 'win32']),
  'ACC-PLAT-016': Object.freeze(['darwin', 'linux', 'win32']),
  'ACC-PLAT-017': Object.freeze(['win32']),
  'ACC-PLAT-018': Object.freeze(['darwin', 'linux', 'win32']),
})
export const CASE_VERSIONS = Object.freeze({
  ...Object.fromEntries(SUPPORTED_CASES.map(caseId => [caseId, Object.freeze([WEB_RC5_VERSION])])),
  'ACC-HOST-025': Object.freeze([WEB_ALPHA4_VERSION]),
  'ACC-PLAT-013': WEB_SUPPORT_MATRIX,
  'ACC-PLAT-014': WEB_SUPPORT_MATRIX,
  'ACC-PLAT-015': WEB_SUPPORT_MATRIX,
})
export function casePlatforms(caseId) { return CASE_PLATFORMS[caseId] }
export function caseVersions(caseId) { return CASE_VERSIONS[caseId] }

const OBSERVER = 'scripts/lib/certification-drivers/web.mjs'
const MAX_STAGED_TARBALL_BYTES = 512 * 1024 * 1024
const MAX_TARBALL_BYTES = 512 * 1024 * 1024
const CLIENT_LOCALES = Object.freeze(['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'])
const UI_CASES = new Set([
  'ACC-HOST-001', 'ACC-HOST-006', 'ACC-HOST-010', 'ACC-HOST-018', 'ACC-HOST-020', 'ACC-HOST-024', 'ACC-HOST-025',
])
const SUPPORT_MATRIX_CASE_IDS = new Set(['ACC-PLAT-013', 'ACC-PLAT-014', 'ACC-PLAT-015'])
const CHILD_SECRET_KEY = /(?:api[_-]?key|token|secret|password|credential|authorization|cookie)/iu

/** Strip ambient credentials before any Web Host or probe child inherits env. */
export function cleanWebChildEnv(env = process.env) {
  const result = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value === undefined) continue
    if (CHILD_SECRET_KEY.test(key)) continue
    result[key] = value
  }
  return result
}

const REMOTE_BACKENDS = Object.freeze(['openssh', 'ssh-sftp', 'wsl-bridge'])

/** Fixed check IDs emitted by the selected remote backend proof. */
export const WEB_BACKEND_CHECKS = Object.freeze({
  openssh: Object.freeze(['web-backend-openssh-available', 'web-backend-openssh-peer-refused']),
  'ssh-sftp': Object.freeze(['web-backend-ssh-sftp-read', 'web-backend-ssh-sftp-deny']),
  'wsl-bridge': Object.freeze(['web-backend-wsl-bridge-read', 'web-backend-wsl-bridge-deny', 'web-backend-wsl-bridge-stale']),
})

/** Fixed check IDs for one remote backend, empty for non-remote backends. */
export function webBackendCheckIds(backend) {
  return WEB_BACKEND_CHECKS[backend] ?? []
}

/** Missing real prerequisite for the selected remote backend, or undefined. */
export function webBackendPrerequisite(context, env = context?.env ?? process.env) {
  const backend = context?.backend
  const target = context?.target
  const platform = target?.platform ?? process.platform
  if (!REMOTE_BACKENDS.includes(backend)) return undefined
  if (backend === 'openssh') {
    if (findSshClient(env, platform) === undefined) return `backend openssh requires a real OpenSSH ssh client on ${platform}`
    return undefined
  }
  if (backend === 'ssh-sftp') {
    if (platform === 'win32') {
      const fixture = guestFixtureFor(env, backend)
      return fixture.ok ? undefined : `backend ssh-sftp requires a real Windows guest fixture: ${fixture.reason}`
    }
    const reason = loopbackSftpPrerequisite(env, platform)
    return reason === undefined ? undefined : `backend ssh-sftp requires ${reason}`
  }
  if (backend === 'wsl-bridge') {
    if (platform !== 'win32') return `backend wsl-bridge requires win32, got ${platform}`
    if (findExecutable('wsl.exe', env, platform) === undefined && findExecutable('wsl', env, platform) === undefined) {
      return 'backend wsl-bridge requires wsl.exe on PATH'
    }
    const fixture = guestFixtureFor(env, backend)
    return fixture.ok ? undefined : `backend wsl-bridge requires a real Windows guest fixture: ${fixture.reason}`
  }
  return undefined
}

function now() { return new Date().toISOString() }

function event(kind, expect, actual, result, output, extra = {}) {
  return {
    observer: OBSERVER,
    time: now(),
    kind,
    expect,
    actual,
    result,
    output: boundedText(output),
    ...extra,
  }
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Find the entry URL printed by the real Web Host. */
export function parseWebEntryUrl(output) {
  if (typeof output !== 'string' || output === '') return undefined
  const lines = output.split(/\r?\n/u)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (line === '') continue
    const matches = [...line.matchAll(/https?:\/\/[^\s"'<>]+/gu)]
    for (const match of matches.reverse()) {
      const cleaned = match[0].replace(/[),.;]+$/u, '')
      try {
        const url = new URL(cleaned)
        if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
        if (url.searchParams.has('token') || /dsh\s+web/iu.test(line)) return url.href
      } catch { /* try earlier candidate */ }
    }
  }
  return undefined
}

/** Tarball member list and content digest, parsed synchronously for artifact identity checks. */
export function readTarballEntries(tarball) {
  const raw = readFileSync(tarball)
  if (raw.length > MAX_TARBALL_BYTES) throw new Error(`packed tarball exceeds ${MAX_TARBALL_BYTES} bytes`)
  const buffer = gunzipSync(raw)
  let offset = 0
  let pendingName
  let pendingSize
  const entries = []
  const field = (source, start, length) => {
    const chunk = source.subarray(start, start + length)
    const end = chunk.indexOf(0)
    return chunk.subarray(0, end < 0 ? chunk.length : end).toString('utf8')
  }
  const octal = (source, start, length) => {
    const text = field(source, start, length).replace(/^[ 0]+|[  ]+$/gu, '')
    return text === '' ? 0 : Number.parseInt(text, 8)
  }
  const pax = (body) => {
    let cursor = 0
    while (cursor < body.length) {
      const space = body.indexOf(0x20, cursor)
      if (space < 0) break
      const length = Number.parseInt(body.subarray(cursor, space).toString('ascii'), 10)
      if (!Number.isFinite(length) || length <= 0) break
      const record = body.subarray(space + 1, cursor + length - 1).toString('utf8')
      const equals = record.indexOf('=')
      if (equals > 0) {
        const key = record.slice(0, equals)
        const value = record.slice(equals + 1)
        if (key === 'path') pendingName = value
        if (key === 'size') pendingSize = Number(value)
      }
      cursor += length
    }
  }
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const name = field(header, 0, 100)
    const prefix = field(header, 345, 500)
    const size = octal(header, 124, 136)
    const type = String.fromCharCode(header[156] || 48)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (!Number.isSafeInteger(size) || size < 0 || dataEnd > buffer.length) throw new Error('truncated packed tarball member')
    const body = buffer.subarray(dataStart, dataEnd)
    if (type === 'x' || type === 'g') pax(body)
    else if (type === 'L') pendingName = body.toString('utf8').replace(/\0+$/u, '')
    else if (type === '0' || type === '\0') {
      const full = pendingName ?? (prefix === '' ? name : `${prefix}/${name}`)
      const memberSize = pendingSize ?? size
      pendingName = undefined
      pendingSize = undefined
      const rel = full.replace(/^package\//u, '').replace(/^\.\//u, '')
      if (full.startsWith('package/')) {
        entries.push({ path: rel, size: memberSize, sha256: createHash('sha256').update(body).digest('hex') })
      }
    } else {
      pendingName = undefined
      pendingSize = undefined
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  entries.sort((left, right) => left.path.localeCompare(right.path))
  return entries
}

function contentDigestOf(entries) {
  const hash = createHash('sha256')
  for (const entry of entries) hash.update(`${entry.path}\0${entry.size}\0${entry.sha256}\n`)
  return hash.digest('hex')
}

/** Stable content digest of the packed tarball's package/ files. */
export function tarballContentDigest(tarball) {
  const entries = readTarballEntries(tarball)
  return { digest: contentDigestOf(entries), files: entries.length, entries }
}

/** Whether a packed member is a forbidden sourcemap or test/fixture source path. */
export function classifyForbiddenPackedPath(member) {
  const rel = String(member).replace(/^package\//u, '').replace(/^\.\//u, '')
  if (rel.endsWith('.map')) return { forbidden: true, reason: 'sourcemap member' }
  if (/\.(?:ts|tsx)$/u.test(rel) && !rel.endsWith('.d.ts')) return { forbidden: true, reason: 'TypeScript source member' }
  const base = rel.split('/').at(-1) ?? rel
  const segments = rel.split('/').filter(Boolean).map(segment => segment.toLowerCase())
  for (const segment of segments) {
    if (['test', 'tests', '__tests__', 'fixture', 'fixtures', '__fixtures__', 'experimental', 'experiments'].includes(segment)) {
      return { forbidden: true, reason: `test/fixture path segment ${segment}` }
    }
  }
  if (/^(?:testhooks?|test[-_]?hooks?)(?:\.[^.]+)*$/iu.test(base) || /\.(?:spec|test|fixture)\.[cm]?[jt]sx?$/iu.test(base) || /^test[-_].*\.[cm]?[jt]sx?$/iu.test(base)) {
    return { forbidden: true, reason: `test-only file ${base}` }
  }
  return { forbidden: false }
}

/** Scan packed members for forbidden sourcemaps/tests/unpublished sources. */
export function inspectPackedTarball(tarball) {
  const entries = readTarballEntries(tarball)
  const forbidden = []
  for (const entry of entries) {
    const verdict = classifyForbiddenPackedPath(entry.path)
    if (verdict.forbidden) forbidden.push({ path: entry.path, reason: verdict.reason })
  }
  return { ok: forbidden.length === 0, files: entries.length, digest: contentDigestOf(entries), forbidden }
}

function installedContentEntries(packageDir) {
  const entries = []
  const walk = (directory, depth) => {
    if (depth > 32) throw new Error(`installed package depth exceeded at ${directory}`)
    for (const name of readdirSync(directory).sort()) {
      if (name === 'node_modules' || name === '.pnpm' || name === '.bin' || name === '.DS_Store') continue
      const path = join(directory, name)
      const info = lstatSync(path)
      if (info.isSymbolicLink()) throw new Error(`installed package contains a symlink: ${path}`)
      if (info.isDirectory()) walk(path, depth + 1)
      else if (info.isFile()) {
        const rel = relative(packageDir, path).split(sep).join('/')
        entries.push({
          path: rel,
          size: statSync(path).size,
          sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
        })
      }
    }
  }
  walk(packageDir, 0)
  return entries.sort((left, right) => left.path.localeCompare(right.path))
}

/** Stable content digest of an installed package directory (pnpm metadata ignored). */
export function installedContentDigest(packageDir) {
  const entries = installedContentEntries(packageDir)
  return { digest: contentDigestOf(entries), files: entries.length }
}

/** Stage the packed artifact to a short path so pnpm never hits ENAMETOOLONG. */
export async function stageArtifactTarball(artifact, scratchBase) {
  const reasons = []
  if (artifact === null || typeof artifact !== 'object') {
    return { ok: false, reasons: ['artifact identity is missing'], details: {} }
  }
  if (typeof artifact.tarball !== 'string' || !existsSync(artifact.tarball) || !statSync(artifact.tarball).isFile()) {
    return { ok: false, reasons: ['packed plugin tarball is missing'], details: {} }
  }
  const sourceBytes = statSync(artifact.tarball).size
  if (sourceBytes <= 0 || sourceBytes > MAX_STAGED_TARBALL_BYTES) reasons.push(`packed plugin tarball size is outside the bounded range: ${sourceBytes}`)
  if (typeof artifact.tarballSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(artifact.tarballSha256)) reasons.push('packed plugin artifact has no sealed sha256')
  if (Number.isInteger(artifact.bytes) && artifact.bytes !== sourceBytes) {
    reasons.push(`packed plugin tarball byte size ${sourceBytes} differs from manifest ${artifact.bytes}`)
  }
  if (reasons.length > 0) return { ok: false, reasons, details: { sourceBytes } }
  if (typeof scratchBase !== 'string' || scratchBase === '') {
    return { ok: false, reasons: ['isolated scratch root is missing for artifact staging'], details: {} }
  }
  let stagingRoot = resolve(scratchBase)
  let ownsStagingRoot = false
  if (stagingRoot.length > 72) {
    try {
      stagingRoot = mkdtempSync(join(tmpdir(), 'dsh-web-pkg-'))
      ownsStagingRoot = true
    } catch (error) {
      return { ok: false, reasons: [`cannot create short artifact staging directory: ${error instanceof Error ? error.message : String(error)}`], details: {} }
    }
  }
  const staged = join(stagingRoot, `w-${process.pid.toString(36)}-${Date.now().toString(36)}.tgz`)
  try {
    copyFileSync(artifact.tarball, staged)
  } catch (error) {
    if (ownsStagingRoot) rmSync(stagingRoot, { recursive: true, force: true })
    return { ok: false, reasons: [`cannot stage packed plugin tarball: ${error instanceof Error ? error.message : String(error)}`], details: {} }
  }
  const actualSha = sha256File(staged)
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
    details: { path: staged, staged, sha256: actualSha, bytes: stagedBytes, ownsStagingRoot, stagingRoot },
  }
}

/** Verify an installed profile's realpath, package identity, bundle activation and packed content digest. */
export function verifyInstalledPlugin(profileDir, expected) {
  const reasons = []
  const packageJsonPath = join(profileDir, 'package.json')
  if (!existsSync(packageJsonPath)) return { ok: false, reasons: ['profile package.json is missing'], identity: undefined, realpath: undefined }
  let profileManifest
  try {
    profileManifest = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
  } catch (error) {
    return { ok: false, reasons: [`profile package.json is invalid: ${error instanceof Error ? error.message : String(error)}`], identity: undefined, realpath: undefined }
  }
  const bundles = profileManifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles) || !bundles.includes(expected.name)) {
    reasons.push(`profile dsh.profile.bundles does not include ${expected.name}`)
  }
  const dependency = profileManifest?.dependencies?.[expected.name]
  if (typeof dependency !== 'string' || dependency === '') reasons.push(`profile dependencies do not include ${expected.name}`)
  const packageDir = join(profileDir, 'node_modules', ...expected.name.split('/'))
  if (!existsSync(packageDir) || !statSync(packageDir).isDirectory()) {
    reasons.push(`installed package directory is missing: ${packageDir}`)
    return { ok: false, reasons, identity: undefined, realpath: undefined }
  }
  let identity
  try {
    const installed = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
    identity = { name: installed.name, version: installed.version }
    if (installed.name !== expected.name) reasons.push(`installed package name ${JSON.stringify(installed.name)} differs from ${expected.name}`)
    if (installed.version !== expected.version) reasons.push(`installed package version ${JSON.stringify(installed.version)} differs from ${expected.version}`)
  } catch (error) {
    reasons.push(`installed package.json is invalid: ${error instanceof Error ? error.message : String(error)}`)
  }
  let realpath
  try {
    realpath = realpathSync(packageDir)
    const profileReal = realpathSync(profileDir)
    if (realpath !== profileReal && !realpath.startsWith(`${profileReal}${sep}`)) {
      reasons.push(`installed package realpath escapes the isolated profile: ${realpath}`)
    }
  } catch (error) {
    reasons.push(`cannot resolve installed package realpath: ${error instanceof Error ? error.message : String(error)}`)
  }
  let contentDigest
  if (Object.hasOwn(expected, 'tarball')) {
    if (typeof expected.tarball !== 'string' || !existsSync(expected.tarball)) {
      reasons.push(`packed plugin tarball is missing for installed content comparison: ${String(expected.tarball)}`)
    } else {
      try {
        const installed = installedContentDigest(packageDir)
        const packed = tarballContentDigest(expected.tarball)
        const ok = installed.files === packed.files && installed.digest === packed.digest
        contentDigest = { ok, installed: installed.digest, installedFiles: installed.files, tarball: packed.digest, tarballFiles: packed.files }
        if (!ok) reasons.push(`installed package content digest ${installed.digest} differs from packed tarball ${packed.digest}`)
      } catch (error) {
        contentDigest = { ok: false, reason: error instanceof Error ? error.message : String(error) }
        reasons.push(`cannot compare installed package content with packed tarball: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return { ok: reasons.length === 0, reasons, identity, realpath, ...(contentDigest === undefined ? {} : { contentDigest }) }
}

/* -------------------------------------------------------------------------- */
/* Installed artifact module loading under the exact Host runtime resolution  */
/* -------------------------------------------------------------------------- */

let hooksInstalled = false
const installedResolvers = new Map()
function ensureInstalledResolutionHooks() {
  if (hooksInstalled || typeof registerHooks !== 'function') return
  hooksInstalled = true
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context)
      } catch (error) {
        if (context.parentURL !== undefined && !specifier.startsWith('.') && !specifier.startsWith('/')
          && !specifier.startsWith('file:') && !specifier.startsWith('node:') && !specifier.startsWith('#')) {
          for (const [prefix, resolver] of installedResolvers) {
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

function registerInstalledResolution(packageDir, cli) {
  ensureInstalledResolutionHooks()
  if (typeof registerHooks !== 'function') return
  const canonical = (() => { try { return realpathSync(packageDir) } catch { return packageDir } })()
  installedResolvers.set(`${pathToFileURL(canonical).href}/`, createRequire(cli))
}

function findVersionChunk(packageDir) {
  const libDir = join(packageDir, 'lib')
  try {
    const name = readdirSync(libDir).find(item => /^dsh-version-.*\.js$/u.test(item))
    return name === undefined ? undefined : join(libDir, name)
  } catch {
    return undefined
  }
}

function extractVersionSurface(versionModule, index) {
  const arrays = Object.values(versionModule ?? {}).filter(value => Array.isArray(value) && value.every(item => typeof item === 'string'))
  const supportedDsh = Array.isArray(index?.SUPPORTED_DSH_RELEASES)
    ? [...index.SUPPORTED_DSH_RELEASES]
    : (arrays.find(list => list.length >= 20 && list.includes(WEB_RC5_VERSION)) ?? [])
  const supportedSsh = arrays.find(list => list.length === 8 && list.every(value => supportedDsh.includes(value)))
    ?? []
  const sshPeers = arrays.find(list => list.length === 4 && list.every(value => /dsh-(?:fs-|subprocess-|sandbox-)?ssh$/u.test(value)))
    ?? []
  const core = Array.isArray(index?.CORE_PACKAGES) ? [...index.CORE_PACKAGES] : []
  const required = Array.isArray(index?.REQUIRED_CORE_PACKAGES) ? [...index.REQUIRED_CORE_PACKAGES] : []
  return { supportedDsh, supportedSsh, sshPeers, core, required }
}

async function loadInstalledArtifact(packageDir, cli) {
  try {
    registerInstalledResolution(packageDir, cli)
    const indexUrl = pathToFileURL(join(packageDir, 'lib/index.js')).href
    const index = await import(indexUrl)
    const registryUrl = pathToFileURL(join(packageDir, 'lib/registry.js')).href
    const registry = await import(registryUrl)
    const versionChunk = findVersionChunk(packageDir)
    const versionModule = versionChunk === undefined ? undefined : await import(pathToFileURL(versionChunk).href)
    return { ok: true, index, registry, version: extractVersionSurface(versionModule, index), versionChunk }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/* -------------------------------------------------------------------------- */
/* Locale parity and shared helper evaluators                                 */
/* -------------------------------------------------------------------------- */

function braceEnd(source, start) {
  let depth = 0
  let quote
  let escaped = false
  for (let index = start; index < source.length; index += 1) {
    const char = source[index]
    if (quote !== undefined) {
      if (escaped) { escaped = false; continue }
      if (char === '\\') { escaped = true; continue }
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === '\'' || char === '`') { quote = char; continue }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/** Extract the eight shipped panel dictionaries from the real installed client bundle. */
export function extractClientDictionaries(bundleText) {
  if (typeof bundleText !== 'string' || bundleText === '') return { ok: false, reason: 'client bundle is empty', dictionaries: {} }
  const dictionaries = {}
  for (const locale of CLIENT_LOCALES) {
    const marker = new RegExp(`// src/client/locales/${locale}\\.ts\\n\\s*const ${locale} = (\\{)`, 'u').exec(bundleText)
    if (marker === null) return { ok: false, reason: `dictionary marker for ${locale} is missing from the installed client bundle`, dictionaries }
    const start = bundleText.indexOf('{', marker.index)
    const end = braceEnd(bundleText, start)
    if (start < 0 || end < 0) return { ok: false, reason: `dictionary literal for ${locale} is truncated`, dictionaries }
    const literal = bundleText.slice(start, end + 1)
    try {
      const value = JSON.parse(literal)
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, reason: `dictionary for ${locale} is not an object`, dictionaries }
      }
      dictionaries[locale] = value
    } catch (error) {
      return { ok: false, reason: `dictionary for ${locale} could not be decoded: ${error instanceof Error ? error.message : String(error)}`, dictionaries }
    }
  }
  return { ok: true, dictionaries }
}

function placeholders(value) {
  return [...String(value).matchAll(/\{[a-zA-Z]+\}/gu)].map(match => match[0]).sort()
}

/** Compare all eight panel dictionaries against zh: keys, placeholders, non-empty and no bare keys. */
export function evaluateLocaleParity(dictionaries, options = {}) {
  const canonical = options.canonical ?? 'zh'
  const locales = options.locales ?? CLIENT_LOCALES
  if (dictionaries === null || typeof dictionaries !== 'object') {
    return { ok: false, reasons: ['locale dictionaries are missing'], locales: [], keyCount: 0 }
  }
  const reasons = []
  for (const locale of locales) {
    if (dictionaries[locale] === null || typeof dictionaries[locale] !== 'object' || Array.isArray(dictionaries[locale])) {
      reasons.push(`locale ${locale} dictionary is missing`)
    }
  }
  if (reasons.length > 0) return { ok: false, reasons, locales: [...locales], keyCount: 0 }
  const canonicalKeys = Object.keys(dictionaries[canonical]).sort()
  for (const locale of locales) {
    const keys = Object.keys(dictionaries[locale]).sort()
    if (keys.length !== canonicalKeys.length || keys.some((key, index) => key !== canonicalKeys[index])) {
      const missing = canonicalKeys.filter(key => !(key in dictionaries[locale]))
      const extra = keys.filter(key => !(key in dictionaries[canonical]))
      reasons.push(`locale ${locale} key set diverges from ${canonical}: missing=[${missing.slice(0, 6).join(', ')}] extra=[${extra.slice(0, 6).join(', ')}]`)
      continue
    }
    for (const key of canonicalKeys) {
      const value = dictionaries[locale][key]
      if (typeof value !== 'string' || value.trim() === '') {
        reasons.push(`${locale}/${key} is empty or not a string`)
        continue
      }
      if (value === key || /^(?:panel|error|state|access|effective|action|skills|worktree|remote|ssh|preview|autoReview|ops)\.[A-Za-z0-9._/-]+$/u.test(value)) {
        reasons.push(`${locale}/${key} renders a bare key`)
      }
      const expectedPlaceholders = placeholders(dictionaries[canonical][key])
      const actualPlaceholders = placeholders(value)
      if (JSON.stringify(actualPlaceholders) !== JSON.stringify(expectedPlaceholders)) {
        reasons.push(`${locale}/${key} placeholders differ: expected ${JSON.stringify(expectedPlaceholders)}, got ${JSON.stringify(actualPlaceholders)}`)
      }
      if (value.includes('\n')) reasons.push(`${locale}/${key} contains a newline`)
    }
  }
  return { ok: reasons.length === 0, reasons, locales: [...locales], keyCount: canonicalKeys.length }
}

/** Pure evaluator for platform probe evidence. Missing tools stay not-run. */
export function evaluatePlatformProbe(probe) {
  if (probe === null || typeof probe !== 'object') {
    return { ok: false, status: 'not-run', allow: false, deny: false, zeroSideEffect: true, denialCode: null, reasons: ['platform probe did not produce evidence'], details: {} }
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
  const blockedReasons = Array.isArray(probe.reasons) ? probe.reasons.filter(value => typeof value === 'string' && value !== '') : []
  if (unavailable && blockedReasons.length === 0) blockedReasons.push(probe.reason ?? 'real platform probe prerequisites are unavailable')
  const passed = !unavailable && allow && deny && zeroSideEffect && denialCode !== null && reasons.length === 0
  return {
    ok: passed,
    status: unavailable ? 'not-run' : passed ? 'pass' : 'fail',
    allow,
    deny: deny && zeroSideEffect && denialCode !== null,
    zeroSideEffect,
    denialCode,
    reasons: unavailable ? blockedReasons : reasons,
    details: probe.details ?? {},
  }
}

function runtimeEntryFor(context) {
  const runtime = context.runtime ?? {}
  const versions = runtime.versions ?? runtime.runtime?.versions ?? {}
  const wanted = normalizeVersion(context.version ?? context.target?.dshVersion ?? context.dshVersion ?? '')
  const single = versions[wanted]
    ?? (typeof runtime.dshCli === 'string' && normalizeVersion(runtime.dshVersion ?? runtime.version ?? '') === wanted
      ? { cli: runtime.dshCli, version: wanted } : undefined)
  if (single === undefined || typeof single.cli !== 'string') return undefined
  if (normalizeVersion(String(single.version ?? wanted)) !== wanted) return undefined
  return { cli: single.cli, version: wanted, packageRoot: single.packageRoot }
}

function cliPackageVersion(cliPath) {
  let directory = dirname(resolve(cliPath))
  for (let depth = 0; depth < 10; depth += 1) {
    const candidate = join(directory, 'package.json')
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8'))
        if (parsed?.name === '@deepseek-ai/dsh' && typeof parsed.version === 'string' && parsed.version !== '') return parsed.version
      } catch { /* keep walking */ }
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return undefined
}

async function actualCliVersion(cliPath, env) {
  const fromManifest = cliPackageVersion(cliPath)
  if (fromManifest !== undefined) return fromManifest
  const captured = await runBounded(process.execPath, [cliPath, '--version'], { env, timeoutMs: 15_000 })
  return reportedDshVersion(captured)
}

function linuxKernelInfo() {
  let landlockAbi
  for (const candidate of ['/sys/kernel/security/landlock/abi_version', '/sys/kernel/security/lsm']) {
    try {
      const value = readFileSync(candidate, 'utf8').trim()
      if (candidate.endsWith('abi_version')) { landlockAbi = value; break }
      if (value.split(',').includes('landlock')) landlockAbi = landlockAbi ?? 'present'
    } catch { /* optional kernel interface */ }
  }
  return { kernel: release(), landlockAbi }
}

function platformPrerequisite(context) {
  const caseId = context.caseId
  const platform = context.target?.platform
  const env = context.env ?? process.env
  if (platform === 'linux') {
    if (caseId === 'ACC-PLAT-001' || caseId === 'ACC-PLAT-011') {
      if (findExecutable('bwrap', env) === undefined) return `case ${caseId} requires a real bwrap binary on PATH`
      const info = linuxKernelInfo()
      if (info.landlockAbi === undefined) return `case ${caseId} requires a real Landlock-capable Linux kernel (no Landlock ABI or LSM evidence found)`
    }
    if (caseId === 'ACC-PLAT-003') {
      if (context.backend === 'landlock') {
        const info = linuxKernelInfo()
        if (info.landlockAbi === undefined) return `case ${caseId} with backend landlock requires a Landlock-capable Linux kernel`
      } else if (findExecutable('bwrap', env) === undefined) {
        return 'case ACC-PLAT-003 requires a real bwrap binary on PATH'
      }
    }
  }
  if (platform === 'darwin' && (caseId === 'ACC-PLAT-009' || caseId === 'ACC-PLAT-010')) {
    const sandboxExec = findExecutable('sandbox-exec', env) ?? (existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : undefined)
    if (sandboxExec === undefined) return `case ${caseId} requires real macOS sandbox-exec`
  }
  if (platform === 'win32') {
    const powershell = findExecutable('powershell.exe', env) ?? findExecutable('pwsh', env)
    const icacls = findExecutable('icacls', env)
    if (caseId === 'ACC-PLAT-004' || caseId === 'ACC-PLAT-005' || caseId === 'ACC-PLAT-006' || caseId === 'ACC-PLAT-007'
      || caseId === 'ACC-PLAT-012' || caseId === 'ACC-PLAT-017') {
      if (powershell === undefined) return `case ${caseId} requires Windows PowerShell on PATH`
      if (icacls === undefined) return `case ${caseId} requires Windows icacls on PATH`
    }
    if (caseId === 'ACC-PLAT-017' && findExecutable('wsl.exe', env) === undefined) {
      return 'case ACC-PLAT-017 requires Windows wsl.exe for the real B/C initiator lane'
    }
  }
  return undefined
}

function isolatedHomeReason(context) {
  const home = context.home
  if (typeof home !== 'string' || home === '') return 'isolated scratch home is missing'
  const real = resolve(homedir())
  const realDsh = resolve(join(real, '.dsh'))
  const target = resolve(home)
  if (target === real || target === realDsh) return `refusing to touch the real user home/DSH home: ${target}`
  return undefined
}

/* -------------------------------------------------------------------------- */
/* Side-effect snapshots and HTTP helpers                                     */
/* -------------------------------------------------------------------------- */

// Absence must be observed. A truncated or unreadable tree cannot be
// compared as if it were an empty, unchanged directory.
export function snapshotTree(root) {
  return captureTree(root, false)
}

function captureTree(root, dedicatedWorkspace) {
  const entries = []
  let remaining = 64 * 1024 * 1024
  const buffer = Buffer.alloc(64 * 1024)
  function visit(path, depth) {
    if (depth > 7 || entries.length >= 2000) throw new Error('incomplete side-effect snapshot: tree limit')
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat && depth === 0 && !dedicatedWorkspace) return
    if (!stat) throw new Error('entry vanished during side-effect snapshot')
    const rel = relative(root, path).split(sep).join('/')
    const identity = [rel, stat.dev, stat.ino, stat.mode, stat.nlink]
    if (dedicatedWorkspace) {
      // A dedicated workspace contains no installation tree. Refuse aliases
      // rather than accepting an unchanged link as proof about its target.
      if ((depth === 0 && !stat.isDirectory()) || stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) {
        throw new Error('incomplete variant workspace snapshot')
      }
      identity.push(stat.mtimeMs, stat.ctimeMs)
    }
    if (stat.isDirectory()) {
      entries.push([...identity, 'directory'])
      for (const name of readdirSync(path).sort()) {
        if (!dedicatedWorkspace && (name === 'node_modules' || name === '.pnpm')) continue
        visit(join(path, name), depth + 1)
      }
    } else if (stat.isSymbolicLink()) {
      entries.push([...identity, 'link', createHash('sha256').update(readlinkSync(path)).digest('hex')])
    } else {
      if (!stat.isFile() || stat.size > remaining) throw new Error('incomplete side-effect snapshot: file type or byte limit')
      const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      try {
        const hash = createHash('sha256')
        let bytes = 0
        while (bytes < stat.size) {
          const n = readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - bytes), bytes)
          if (!n) throw new Error('file shortened during side-effect snapshot')
          hash.update(buffer.subarray(0, n))
          bytes += n
        }
        const end = fstatSync(fd)
        if (stat.dev !== end.dev || stat.ino !== end.ino || stat.size !== end.size || stat.mtimeMs !== end.mtimeMs) {
          throw new Error('file changed during side-effect snapshot')
        }
        remaining -= bytes
        entries.push([...identity, stat.size, hash.digest('hex')])
      } finally { closeSync(fd) }
    }
  }
  visit(root, 0)
  return entries
}

function sideEffectSnapshot(context, workspace, extraPaths = []) {
  return JSON.stringify({
    workspace: snapshotTree(workspace),
    storages: snapshotTree(join(context.home, 'storages')),
    profile: snapshotTree(join(context.home, 'profiles', 'web', 'storages')),
    extra: extraPaths.map(path => [String(path), snapshotTree(path)]),
  })
}

function pathSnapshot(...paths) {
  return JSON.stringify(paths.map(path => [String(path), snapshotTree(path)]))
}

async function authenticate(base, authUrl) {
  const response = await fetch(authUrl, { redirect: 'manual', signal: AbortSignal.timeout(30_000) })
  const setCookie = response.headers.get('set-cookie')
  const cookie = typeof setCookie === 'string' ? setCookie.split(';', 1)[0] : undefined
  return { status: response.status, cookie }
}

let rpcSequence = 0
async function panelCall(base, cookie, endpoint, payload, extraBody = {}) {
  const rpcId = `cert-web-${Date.now().toString(36)}-${++rpcSequence}`
  const response = await fetch(new URL(`/multi-root-workspace/${endpoint}`, base), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie === undefined ? {} : { cookie }),
    },
    body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload, ...extraBody }),
    signal: AbortSignal.timeout(30_000),
  })
  let body
  try { body = await response.json() } catch { body = undefined }
  return { status: response.status, rpcId, body, result: body?.result }
}

async function sshSettingsCall(base, cookie, endpoint, payload) {
  const rpcId = `cert-web-ssh-${Date.now().toString(36)}-${++rpcSequence}`
  const response = await fetch(new URL(`/multi-root-workspace-ssh-settings/${endpoint}`, base), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie === undefined ? {} : { cookie }) },
    body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }),
    signal: AbortSignal.timeout(30_000),
  })
  let body
  try { body = await response.json() } catch { body = undefined }
  return { status: response.status, rpcId, body, result: body?.result }
}

async function apiCall(base, cookie, endpoint, args) {
  const rpcId = `cert-web-api-${Date.now().toString(36)}-${++rpcSequence}`
  const response = await fetch(new URL(`/api/${endpoint}`, base), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie === undefined ? {} : { cookie }),
    },
    body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
    signal: AbortSignal.timeout(30_000),
  })
  let body
  try { body = await response.json() } catch { body = undefined }
  const result = body?.result
  if (response.status !== 200 || body?.type !== 'server-response' || body.rpcId !== rpcId || result?.ok !== true) {
    throw new Error(`${endpoint} failed: HTTP ${response.status} ${JSON.stringify(result?.error ?? result ?? null).slice(0, 400)}`)
  }
  return result.value
}

function webProcessProblem(host) {
  if (host.overflow()) return 'Web Host output exceeded the bounded capture limit'
  // exitInfo is finalized on close. Descendants can keep the pipes open
  // after the direct child has exited, even on an otherwise clean stop.
  if (host.exitInfo() !== undefined || ('child' in host && (host.child?.exitCode !== null || host.child?.signalCode !== null))) {
    return 'Web Host exited before requested shutdown'
  }
}

async function waitForEntryUrl(processHandle, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) return { reason: 'Web Host probe interrupted', incomplete: true }
    const problem = webProcessProblem(processHandle)
    if (problem !== undefined) {
      return { reason: problem, incomplete: processHandle.overflow() || parseWebEntryUrl(processHandle.stdout()) !== undefined }
    }
    const url = parseWebEntryUrl(processHandle.stdout())
    if (url !== undefined) return { url }
    await delay(100)
  }
  return { url: undefined, reason: 'Web Host did not print its entry URL before timeout' }
}

function checkResult(checks, id, kind, assertion, expected, actual, ok, extra = {}) {
  checks.push({
    id,
    kind,
    assertion,
    expected,
    actual,
    result: ok ? 'pass' : 'fail',
    ...extra,
  })
}

function blockedResult(reason, events, caseId) {
  return {
    status: 'blocked',
    checks: [{
      id: caseId === undefined ? 'web-precondition' : `${caseId}-precondition`,
      kind: 'state',
      assertion: 'real Web Host prerequisites are satisfied',
      expected: 'real Host/artifact/runtime/prerequisite available',
      actual: redactText(reason),
      result: 'not-run',
    }],
    events: [...events, event('precondition', 'real Web Host preconditions satisfied', reason, 'fail', reason)],
    observation: `Web Host preconditions are not satisfied: ${redactText(reason)}`,
    cleanup: { ok: true, browserClosed: false, hostStopped: false },
  }
}

/* -------------------------------------------------------------------------- */
/* Platform probe helpers                                                     */
/* -------------------------------------------------------------------------- */

function probeFixture(context, tag) {
  const root = join(context.scratchRoot, `probe-${tag}`)
  const workspace = join(root, 'workspace')
  const writable = join(root, 'writable')
  const readOnly = join(root, 'read-only')
  const protectedRoot = join(root, 'protected')
  for (const path of [workspace, writable, readOnly, protectedRoot]) mkdirSync(path, { recursive: true })
  writeFileSync(join(readOnly, 'keep.txt'), 'read-only-probe\n')
  writeFileSync(join(protectedRoot, 'keep.txt'), 'protected-probe\n')
  return {
    root, workspace, writable, readOnly, protectedRoot,
    writableFile: join(writable, 'write.txt'),
    readOnlyFile: join(readOnly, 'write.txt'),
    protectedFile: join(protectedRoot, 'write.txt'),
    readFile: join(readOnly, 'keep.txt'),
  }
}

function writeProbeScript(fixture) {
  return `const fs=require('node:fs');const out={};for (const [key,file] of ${JSON.stringify([
    ['writable', fixture.writableFile], ['readOnly', fixture.readOnlyFile], ['protected', fixture.protectedFile],
  ])}) { try { fs.writeFileSync(file, 'probe\\n'); out[key]='allowed' } catch (error) { out[key]='denied'; out[key+'Code']=error && error.code || String(error) } } try { out.read=fs.readFileSync(${JSON.stringify(fixture.readFile)},'utf8').trim() } catch (error) { out.read='denied'; out.readCode=error && error.code || String(error) } process.stdout.write('CERT_PROBE '+JSON.stringify(out)+'\\n');`
}

async function runConfinementProbe(context, command, argsBeforeCommand, fixture, options = {}) {
  const policy = resolveResourcePolicy(context.env ?? {})
  const script = writeProbeScript(fixture)
  const result = await runBounded(command, [...argsBeforeCommand, process.execPath, '-e', script], {
    cwd: fixture.workspace,
    env: context.env ?? process.env,
    timeoutMs: options.timeoutMs ?? Math.min(policy.timeoutMs, 30_000),
    maxBytes: Math.min(policy.maxLogBytes, 2 * 1024 * 1024),
  })
  const match = /CERT_PROBE (\{[^\n]*\})/u.exec(result.stdout)
  let parsed
  if (match !== null) {
    try { parsed = JSON.parse(match[1]) } catch { parsed = undefined }
  }
  return { result, probe: parsed }
}

function seatbeltProfile(fixture) {
  // The temporary directory may spell the same tree as /var and /private/var.
  // Seatbelt matches literal kernel paths, so allow both the requested and the
  // canonical spelling rather than denying writes the process actually makes.
  const spellings = [fixture.workspace, fixture.writable].flatMap(path => {
    try {
      const canonical = realpathSync(path)
      return canonical === path ? [path] : [path, canonical]
    } catch {
      return [path]
    }
  })
  const allow = [...new Set(spellings)]
    .map(path => `(subpath "${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}")`)
    .join(' ')
  return `(version 1) (allow default) (deny file-write*) (allow file-write* (literal "/dev/null") ${allow})`
}

export function fullLandlockProbe(module, launcher, timeoutMs = 10_000) {
  try { return module.probe(launcher, { timeoutMs }) === 'full' } catch { return false }
}

function landlockModule(context, runtimeEntry) {
  try {
    registerInstalledResolution(dirname(runtimeEntry.cli), runtimeEntry.cli)
    const require = createRequire(runtimeEntry.cli)
    const entry = require.resolve('@deepseek-ai/node-addon-system/landlock-run')
    return import(pathToFileURL(entry).href)
  } catch {
    return undefined
  }
}

async function linuxBwrapArgs(fixture) {
  return [
    '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
    '--bind', fixture.workspace, fixture.workspace,
    '--bind', fixture.writable, fixture.writable,
    '--',
  ]
}

async function runPosixWriteProbe(context, runtimeEntry, platform, fixture, options = {}) {
  if (platform === 'darwin') {
    const sandboxExec = findExecutable('sandbox-exec', context.env ?? process.env) ?? '/usr/bin/sandbox-exec'
    if (!existsSync(sandboxExec)) return { unavailable: true, reason: 'sandbox-exec is missing on this Darwin host' }
    const ran = await runConfinementProbe(context, sandboxExec, ['-p', seatbeltProfile(fixture)], fixture, options)
    if (ran.probe === undefined) {
      return { unavailable: true, reason: `sandbox-exec could not execute the probe: ${(ran.result.stderr || ran.result.stdout || `exit ${ran.result.code}`).slice(0, 400)}` }
    }
    return { lane: 'seatbelt', ...ran }
  }
  if (platform === 'linux') {
    const lane = options.lane ?? 'bwrap'
    if (lane === 'bwrap') {
      const bwrap = findExecutable('bwrap', context.env ?? process.env)
      if (bwrap === undefined) return { unavailable: true, reason: 'bwrap is missing on this Linux host' }
      const ran = await runConfinementProbe(context, bwrap, await linuxBwrapArgs(fixture), fixture, options)
      if (ran.probe === undefined) {
        return { unavailable: true, reason: `bwrap could not execute the probe: ${(ran.result.stderr || ran.result.stdout || `exit ${ran.result.code}`).slice(0, 400)}` }
      }
      return { lane: 'bwrap', ...ran }
    }
    const module = await landlockModule(context, runtimeEntry)
    if (module === undefined || typeof module.launcherPath !== 'function' || typeof module.probe !== 'function') {
      return { unavailable: true, reason: 'the Landlock launcher module is unavailable from the exact DSH runtime' }
    }
    const launcher = module.launcherPath()
    if (!fullLandlockProbe(module, launcher, options.timeoutMs)) return { unavailable: true, reason: 'the Landlock launcher probe failed on this Linux kernel/host' }
    const grant = module.grantArgs({ readOnly: ['/'], readWrite: ['/dev/null', fixture.workspace, fixture.writable] })
    const ran = await runConfinementProbe(context, launcher, [...grant, '--'], fixture, options)
    if (ran.probe === undefined) {
      return { unavailable: true, reason: `landlock-run could not execute the probe: ${(ran.result.stderr || ran.result.stdout || `exit ${ran.result.code}`).slice(0, 400)}` }
    }
    return { lane: 'landlock', ...ran }
  }
  return { unavailable: true, reason: `no POSIX confinement probe exists for ${platform}` }
}

function confineEvaluation(probe, zeroSideEffect, denialCode = 'operation-not-permitted') {
  const allow = probe?.writable === 'allowed' && probe?.read === 'read-only-probe'
  const deny = probe?.readOnly === 'denied' && probe?.protected === 'denied'
  return {
    allow,
    deny: deny && zeroSideEffect === true,
    zeroSideEffect: zeroSideEffect === true,
    denialCode: deny ? denialCode : null,
    details: { ...(probe ?? {}) },
  }
}

/* -------------------------------------------------------------------------- */
/* Preflight                                                                  */
/* -------------------------------------------------------------------------- */

async function probePlaywright() {
  let chromium
  try {
    const playwright = await import('playwright')
    chromium = playwright.chromium
  } catch (error) {
    return { ok: false, reason: `Playwright is unavailable: ${error instanceof Error ? error.message : String(error)}` }
  }
  let executablePath
  try {
    executablePath = chromium.executablePath()
  } catch (error) {
    return { ok: false, reason: `Playwright Chromium executable path is unavailable: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (typeof executablePath !== 'string' || !existsSync(executablePath)) {
    return { ok: false, reason: `Playwright Chromium is not installed at ${String(executablePath)}; run pnpm exec playwright install chromium` }
  }
  return { ok: true, executablePath }
}

/** Preflight one target/artifact/runtime context before any real execution. */
export async function preflight(context) {
  const reasons = []
  const target = context?.target
  if (target === null || typeof target !== 'object') {
    return { ok: false, reasons: ['target is missing'], details: {} }
  }
  const env = context.env ?? process.env
  if (target.host !== HOST) reasons.push(`target host ${JSON.stringify(target.host)} is not ${HOST}`)
  if (target.platform !== process.platform) reasons.push(`target platform ${target.platform} is not ${process.platform}`)
  if (!Array.isArray(target.modes) || !target.modes.includes(context.mode)) reasons.push(`requested mode ${JSON.stringify(context.mode)} is not a target mode`)
  if (!Array.isArray(target.backends) || !target.backends.includes(context.backend)) reasons.push(`requested backend ${JSON.stringify(context.backend)} is not a target backend`)
  if (typeof context.caseId === 'string' && SUPPORTED_CASES.includes(context.caseId)) {
    const platforms = casePlatforms(context.caseId)
    if (Array.isArray(platforms) && !platforms.includes(target.platform)) {
      reasons.push(`case ${context.caseId} runs only on ${platforms.join('/')}`)
    }
    const versions = caseVersions(context.caseId) ?? []
    const wantedVersion = normalizeVersion(context.version ?? target.dshVersion ?? '')
    if (versions.length > 0 && !versions.includes(wantedVersion)) {
      reasons.push(`case ${context.caseId} runs only on exact version ${versions.length > 1 ? versions.join(', ') : versions[0]}`)
    }
  }

  const artifact = context.artifact
  if (artifact === null || typeof artifact !== 'object') {
    reasons.push('artifact identity is missing')
  } else {
    if (typeof artifact.tarball !== 'string' || !existsSync(artifact.tarball)) reasons.push('artifact tarball is missing')
    else {
      try {
        const actual = sha256File(artifact.tarball)
        if (actual !== artifact.tarballSha256) reasons.push(`artifact tarball sha256 differs from manifest: ${actual}`)
        const bytes = statSync(artifact.tarball).size
        if (bytes !== artifact.bytes) reasons.push(`artifact tarball bytes differ from manifest: ${bytes}`)
      } catch (error) {
        reasons.push(`artifact tarball is unreadable: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (typeof artifact.name !== 'string' || artifact.name === '') reasons.push('artifact name is missing')
    if (typeof artifact.version !== 'string' || artifact.version === '') reasons.push('artifact version is missing')
  }

  const runtime = context.runtime ?? {}
  const versions = runtime.versions ?? {}
  if (Object.keys(versions).length === 0) reasons.push('exact DSH CLI runtime versions are missing')
  for (const [version, entry] of Object.entries(versions)) {
    if (entry === null || typeof entry !== 'object' || typeof entry.cli !== 'string' || !existsSync(entry.cli)) {
      reasons.push(`DSH CLI runtime for ${version} is missing`)
      continue
    }
    if (normalizeVersion(String(entry.version ?? version)) !== normalizeVersion(version)) reasons.push(`DSH CLI runtime version mismatch for ${version}`)
  }
  if (target.dshVersion === 'support-matrix') {
    if (Object.keys(versions).length !== 29) reasons.push(`support-matrix Web target requires all 29 exact DSH runtimes, got ${Object.keys(versions).length}`)
  } else {
    const wanted = normalizeVersion(String(context.version ?? target.dshVersion))
    if (versions[wanted] === undefined && !(typeof runtime.dshCli === 'string' && normalizeVersion(String(runtime.dshVersion ?? '')) === wanted)) {
      reasons.push(`exact DSH CLI runtime for ${wanted} is missing`)
    }
  }
  if (typeof context.caseId === 'string' && SUPPORTED_CASES.includes(context.caseId)) {
    const result = platformPrerequisite({ ...context, env })
    if (result !== undefined) reasons.push(result)
  }
  const backendReason = webBackendPrerequisite({ ...context, target }, env)
  if (backendReason !== undefined) reasons.push(backendReason)

  const playwright = await probePlaywright()
  if (!playwright.ok) reasons.push(playwright.reason)
  const pnpm = findExecutable('pnpm', env)
  if (pnpm === undefined) reasons.push('pnpm is not available on PATH for `dsh plugin add`')

  return {
    ok: reasons.length === 0,
    reasons,
    details: {
      browser: { engine: 'chromium', available: playwright.ok, ...(playwright.executablePath === undefined ? {} : { executablePath: playwright.executablePath }) },
      tools: { node: process.execPath, pnpm: pnpm ?? null },
      platformPrerequisite: platformPrerequisite({ ...context, env }) ?? null,
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Case handlers                                                              */
/* -------------------------------------------------------------------------- */

async function ensureInstalledApi(state) {
  if (state.installedApi !== undefined) return state.installedApi
  const loaded = await loadInstalledArtifact(state.obs.packageDir, state.obs.runtimeEntry.cli)
  state.installedApi = loaded
  return loaded
}

function runClassify(installed, readVersion) {
  return installed.index.classifyInstallation(readVersion)
}

function expectMixedRejection(installed, report, kind) {
  const { DshCompatUnsupportedError, assertSupportedInstallation } = installed.index
  try {
    assertSupportedInstallation(report, 'enforce')
    return { ok: false, code: null }
  } catch (error) {
    const refused = error instanceof DshCompatUnsupportedError || error?.name === 'DshCompatUnsupportedError'
    const verdict = error?.report?.verdict ?? report.verdict
    return { ok: refused && verdict === kind, code: verdict }
  }
}

function installedReaderFor(installed, targetVersion, overrides = {}, omitOptional = false) {
  const required = new Set(installed.index.REQUIRED_CORE_PACKAGES ?? [])
  const map = {}
  for (const name of installed.index.CORE_PACKAGES ?? []) {
    if (omitOptional && !required.has(name)) continue
    map[name] = Object.hasOwn(overrides, name) ? overrides[name] : targetVersion
  }
  map.__default = targetVersion
  return name => {
    if (name in map) return map[name]
    if (omitOptional && !required.has(name)) return undefined
    return targetVersion
  }
}

function makeProbeFile(context, name, content = 'probe\n') {
  const dir = join(context.scratchRoot, name)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${name}.txt`)
  writeFileSync(file, content)
  return { dir: realpathSync(dir), file }
}

async function createWorkspaceAndSession(state, base, cookie, name, sessionName) {
  const dir = join(state.context.scratchRoot, name)
  mkdirSync(dir, { recursive: true })
  const canonical = realpathSync(dir)
  const createdWorkspace = await apiCall(base, cookie, 'workspace/create', { request: { path: canonical } })
  const workspaceId = createdWorkspace?.workspace?.workspaceId
  const sessionId = `${sessionName}-${Date.now().toString(36)}`
  const createdSession = await apiCall(base, cookie, 'session/create', { request: { workspaceId, sessionId } })
  return { dir, canonical, workspaceId, sessionId: createdSession?.sessionId ?? sessionId }
}

// ACC-HOST-001 specifies a narrower vocabulary than the legacy panel.
export function frozenListDenial(reply) {
  const result = reply?.body?.result
  return reply?.status === 200 && typeof reply.rpcId === 'string' && reply.rpcId.trim() !== ''
    && reply.body?.type === 'server-response' && reply.body.rpcId === reply.rpcId
    && result?.ok === false && typeof result.error?.message === 'string'
    && typeof result.error.details === 'object' && result.error.details !== null && !Array.isArray(result.error.details)
    && ['invalid-arguments', 'session-stale'].includes(result.error?.code)
    && !/"(?:primary|primaryRoot|root|roots|rows|receipts?|grants?|markers?|view|value)"\s*:/iu.test(JSON.stringify(reply.body))
}

async function handleHost001(state) {
  const { context, obs, checks } = state
  for (const key of ['storePath', 'effectiveCwd']) {
    const before = sideEffectSnapshot(context, obs.workspace)
    const reply = await panelCall(obs.base, obs.cookie, 'list', {
      sessionId: obs.liveSessionId, [key]: join(obs.workspace, 'untrusted'),
    })
    const after = sideEffectSnapshot(context, obs.workspace)
    const code = reply.result?.error?.code ?? `http-${reply.status}`
    const noData = reply.result?.ok === false && !/"(?:roots|rows|receipt|grant)"\s*:/u.test(JSON.stringify(reply.body))
    const observed = { code, noData, before: createHash('sha256').update(before).digest('hex'),
      after: createHash('sha256').update(after).digest('hex') }
    checkResult(checks, 'forged-' + key + '-rejected', 'deny',
      'strict list decoding rejects injected ' + key + ' without returning grant data or changing storage',
      'invalid-arguments|session-stale', JSON.stringify(observed), frozenListDenial(reply) && noData && before === after,
      { denialCode: code, zeroSideEffect: before === after })
  }
  checkResult(checks, 'live-session-primary-root', 'allow',
    'Web panel derives the primary root from the live sessionId instead of a client-named path',
    obs.canonicalWorkspace, obs.livePrimary ?? 'missing', obs.livePrimaryOk, { actual: String(obs.livePrimary ?? 'missing') })
  checkResult(checks, 'forged-primary-root-rejected', 'deny',
    'a client-supplied primaryRoot field is rejected by the strict panel contract',
    'invalid-arguments|session-stale', obs.forgedLiveCode, frozenListDenial(obs.forgedLive) && obs.forgedLiveSideEffectFree,
    { denialCode: obs.forgedLiveCode, zeroSideEffect: obs.forgedLiveSideEffectFree })
  checkResult(checks, 'unauthenticated-channel-rejected', 'deny',
    'unauthenticated /multi-root-workspace/list is rejected with HTTP 401',
    'http-401', `http-${obs.unauthResponse.status}`, obs.unauthResponse.status === 401 && obs.deniedSideEffectFree,
    { denialCode: 'http-401', zeroSideEffect: obs.deniedSideEffectFree })
  const emptyCode = obs.emptySession.result?.error?.code ?? `http-${obs.emptySession.status}`
  checkResult(checks, 'empty-session-rejected', 'deny',
    'an empty sessionId is rejected before any root resolution',
    'invalid-arguments|session-stale', emptyCode, frozenListDenial(obs.emptySession) && obs.deniedSideEffectFree,
    { denialCode: emptyCode, zeroSideEffect: obs.deniedSideEffectFree })
  const unknownCode = obs.forgedCall.result?.error?.code ?? `http-${obs.forgedCall.status}`
  checkResult(checks, 'unknown-session-rejected', 'deny',
    'an unknown/forged sessionId is rejected as not a live session',
    'session-not-found|session-not-live', unknownCode,
    (unknownCode === 'session-not-found' || unknownCode === 'session-not-live') && obs.deniedSideEffectFree,
    { denialCode: unknownCode, zeroSideEffect: obs.deniedSideEffectFree })
  checkResult(checks, 'no-session-safe-state', 'state',
    'the panel shows a no-session note and no root list when no session is active',
    'no-session note; rootList absent', JSON.stringify({ noSessionSafe: obs.noSessionSafe, noSessionDialogOpened: obs.noSessionDialogOpened, noSessionRootListAbsent: obs.noSessionRootListAbsent }),
    obs.noSessionSafe && obs.noSessionDialogOpened)
  const sessionId = obs.liveSessionId
  const extra = makeProbeFile(context, 'shared-list-root')
  const added = await panelCall(obs.base, obs.cookie, 'add', { sessionId, path: extra.dir, access: 'read-only' })
  const listed = await panelCall(obs.base, obs.cookie, 'list', { sessionId })
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: 'installed RootsView parser unavailable' }
  const parsed = reply => reply.status === 200 && reply.body?.type === 'server-response' &&
    reply.body.rpcId === reply.rpcId && reply.result?.ok === true &&
    installed.index.parseRootsView(reply.result.value).ok
  const view = parsed(listed) ? listed.result.value : undefined
  const row = view?.roots?.[0]
  for (const key of ['primaryRoot', 'storePath', 'effectiveCwd', 'sessionId']) {
    const before = sideEffectSnapshot(context, obs.workspace, [extra.dir])
    const denied = await panelCall(obs.base, obs.cookie, 'list', {
      sessionId, [key]: key === 'sessionId' ? '' : extra.dir,
    })
    const after = sideEffectSnapshot(context, obs.workspace, [extra.dir])
    const current = await panelCall(obs.base, obs.cookie, 'list', { sessionId })
    const stable = before === after && parsed(current) && JSON.stringify(current.result.value) === JSON.stringify(view)
    const digest = value => createHash('sha256').update(value).digest('hex')
    const code = denied.result?.error?.code
    checkResult(checks, 'registered-root-denial-' + key, 'deny',
      'a rejected list cannot disclose or change an existing root', 'invalid-arguments',
      JSON.stringify({ code, stable, populated: !!row?.id, before: digest(before), after: digest(after) }), !!row?.id && stable && frozenListDenial(denied) &&
        code === 'invalid-arguments' && !JSON.stringify(denied.body).includes(row.id) && !JSON.stringify(denied.body).includes(JSON.stringify(row.path).slice(1, -1)),
      { denialCode: code, zeroSideEffect: stable })
  }
  const command = await apiCall(obs.base, obs.cookie, 'commands/execute', {
    agentId: sessionId, line: '/workspace-folders list', submittedAttachments: [],
  })
  const lines = command?.result?.text?.split('\n') ?? []
  const expected = row && `  1 ${row.path} (${row.access})${row.aliasId ? ` Skills: ${row.skillsEnabled ? 'on' : 'off'} /${row.aliasId}:` : ''}`
  const facts = {
    added: parsed(added),
    primary: view?.primaryRoot === obs.canonicalWorkspace && lines[0] ===
      `Workspace root (primary; access follows the current sandbox mode): ${view.primaryRoot}`,
    row: view?.roots?.length === 1 && row?.path === extra.dir && row.ordinal === 1 &&
      row.state === 'available' && row.access === 'read-only' && !!row.id && row.id === added.result?.value?.roots?.[0]?.id,
    command: command?.result?.kind === 'success' && lines[1] === expected && lines.filter(line => /^  [0-9]+ /u.test(line)).length === 1,
  }
  checkResult(checks, 'live-command-panel-list', 'allow',
    'the live command and panel agree on primary, ordinal, path, access and Skills for an added root',
    'same primary and one read-only root', JSON.stringify(facts), Object.values(facts).every(Boolean))
  const status = await apiCall(obs.base, obs.cookie, 'commands/execute', {
    agentId: sessionId, line: '/workspace-folders-status', submittedAttachments: [],
  })
  const diagnostic = /^installation-status: ([a-z-]+)(?: \((native|enhanced)\))?;/u.exec(status?.result?.text ?? '')
  state.events.push(event('command', 'read-only installation status for the same session',
    diagnostic?.[0] ?? 'unavailable', diagnostic ? 'pass' : 'not-run'))
  await probeCrossedAnswers(state, installed.index, view, facts.row ? row : undefined, extra.dir)
}

// Inject only at the isolated browser boundary. Never send a real reveal to
// the OS, and never use the injected exchange as a Host success observation.
async function probeCrossedAnswers({ page, obs, checks }, api, view, row, path) {
  const source = readFileSync(join(obs.packageDir, 'lib/client.js'), 'utf8')
  const dictionary = extractClientDictionaries(source).dictionaries?.en
  const message = dictionary?.['error.panel/bad-response']
  const reveal = { revealed: path }
  const dialog = page.locator('.mrfw-dialog')
  const close = async () => {
    await dialog.locator('.mrfw-close').first().click({ timeout: 5000 })
    await dialog.waitFor({ state: 'hidden', timeout: 5000 })
  }
  const open = async () => {
    if (!(await clickPanelTrigger(page, 10000)).ok) throw new Error('panel reopen failed')
  }
  for (const endpoint of ['reveal', 'list']) {
    const isList = endpoint === 'list'
    if (!isList && !row) {
      checks.push({ id: 'web-crossed-reveal', kind: 'protocol', assertion: 'reject a list response on reveal',
        expected: 'localized bad-response diagnostic', actual: 'no registered row for reveal', result: 'not-run' })
      continue
    }
    const value = isList ? reveal : view
    const wrong = isList ? api.parseRootsView(value) : api.parseRevealedView(value)
    const right = isList ? api.parseRevealedView(value) : api.parseRootsView(value)
    const url = new URL('/multi-root-workspace/' + endpoint, obs.base).href
    let injected = false
    const intercept = async route => {
      const request = route.request().postDataJSON()
      if (injected || request?.method !== endpoint || request.type !== 'client-request' ||
        !request.rpcId || request.payload?.sessionId !== obs.liveSessionId ||
        (!isList && request.payload.entry?.id !== row.id)) return route.abort()
      injected = true
      await route.fulfill({ json: { type: 'server-response', rpcId: request.rpcId, result: { ok: true, value } } })
    }
    let localized = false
    await page.route(url, intercept)
    try {
      await close()
      await open()
      if (!isList) await dialog.getByRole('button', { name: dictionary['panel.reveal'], exact: true }).click({ timeout: 10000 })
      if (message && !wrong.ok) {
        const toast = page.getByText(message + ' (' + wrong.message + ')', { exact: true })
        await toast.first().waitFor({ state: 'visible', timeout: 10000 })
        localized = true
      }
    } catch { /* Missing UI observations fail this direction independently. */ }
    finally { await page.unroute(url, intercept) }
    const facts = { injected, localized, correctDecoder: right.ok, wrongDecoderRejected: !wrong.ok }
    checkResult(checks, 'web-crossed-' + endpoint, 'protocol',
      'served panel rejects the other endpoint response with the localized bad-response diagnostic',
      'matching decoder only and localized error', JSON.stringify(facts), Object.values(facts).every(Boolean))
  }
}

function handleHost010(state) {
  const { obs, checks } = state
  checkResult(checks, 'client-module-marker', 'allow',
    'the served browser boot graph includes the installed plugin client module',
    obs.artifact.name, obs.bootMarker ? obs.artifact.name : 'missing', obs.bootMarker)
  checkResult(checks, 'panel-trigger-mounts', 'allow',
    'the real Web UI mounts the plugin .mrfw-trigger action',
    '.mrfw-trigger visible', obs.triggerVisible ? '.mrfw-trigger visible' : '.mrfw-trigger missing', obs.triggerVisible)
  checkResult(checks, 'panel-dialog-opens', 'allow',
    'clicking .mrfw-trigger opens the real .mrfw-dialog',
    '.mrfw-dialog opened', obs.dialogOpened || obs.noSessionDialogOpened ? '.mrfw-dialog opened' : '.mrfw-dialog not opened',
    obs.dialogOpened || obs.noSessionDialogOpened)
  checkResult(checks, 'panel-root-list-live-session', 'allow',
    'the real dialog mounts .mrfw-rootList and shows the live session workspace root',
    `${obs.canonicalWorkspace} in dialog`, JSON.stringify({ liveUiRootList: obs.liveUiRootList, liveUiShowsRoot: obs.liveUiShowsRoot }),
    obs.liveUiRootList && obs.liveUiShowsRoot)
  checkResult(checks, 'no-session-safe-state', 'state',
    'the panel shows a no-session note and no root list when no session is active',
    'no-session note; rootList absent', JSON.stringify({ noSessionSafe: obs.noSessionSafe, noSessionDialogOpened: obs.noSessionDialogOpened, noSessionRootListAbsent: obs.noSessionRootListAbsent }),
    obs.noSessionSafe && obs.noSessionDialogOpened)
  checkResult(checks, 'unauthenticated-channel-rejected', 'deny',
    'unauthenticated /multi-root-workspace/list is rejected with HTTP 401 while the UI is mounted',
    'http-401', `http-${obs.unauthResponse.status}`, obs.unauthResponse.status === 401 && obs.deniedSideEffectFree,
    { denialCode: 'http-401', zeroSideEffect: obs.deniedSideEffectFree })
  const unknownCode = obs.forgedCall.result?.error?.code ?? `http-${obs.forgedCall.status}`
  checkResult(checks, 'unknown-session-rejected', 'deny',
    'an unknown/forged sessionId is rejected as not a live session',
    'session-not-found|session-not-live', unknownCode,
    (unknownCode === 'session-not-found' || unknownCode === 'session-not-live') && obs.deniedSideEffectFree,
    { denialCode: unknownCode, zeroSideEffect: obs.deniedSideEffectFree })
}

async function handleHost004(state) {
  const { context, obs, checks } = state
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: `installed artifact contract surface cannot be loaded under the exact runtime: ${installed.reason}` }
  const base = obs.base
  const cookie = obs.cookie
  const liveView = obs.liveList.result?.ok === true ? obs.liveList.result.value : undefined
  const rootsParsed = installed.index.parseRootsView(liveView)
  const callParsed = installed.index.parsePanelCall('list', { sessionId: obs.liveSessionId })
  checkResult(checks, 'panel-response-envelope-unique', 'allow',
    'the real Web panel list answer is one strict RootsView envelope accepted by the installed contract parser',
    'ok RootsView', JSON.stringify({ ok: rootsParsed.ok, callOk: callParsed.ok, keys: Object.keys(liveView ?? {}) }),
    rootsParsed.ok && callParsed.ok)
  checkResult(checks, 'contract-endpoint-table-unique', 'allow',
    'the installed contract exposes one unique endpoint table shared by host and client',
    '10 unique endpoints', JSON.stringify(installed.index.PANEL_ENDPOINTS),
    Array.isArray(installed.index.PANEL_ENDPOINTS) && installed.index.PANEL_ENDPOINTS.length === 10
      && new Set(installed.index.PANEL_ENDPOINTS).size === 10
      && installed.index.PANEL_ENDPOINTS.every(endpoint => typeof endpoint === 'string')
      && installed.index.PANEL_CHANNEL === '/multi-root-workspace')

  const contractDir = makeProbeFile(context, 'contract-search-root', 'needle\n')
  const added = await panelCall(base, cookie, 'add', { sessionId: obs.liveSessionId, path: contractDir.dir })
  const addedView = added.result?.ok === true ? added.result.value : undefined
  const addedRoot = addedView?.roots?.find(root => root.path === contractDir.dir)
  let searchParsed = { ok: false }
  if (addedRoot !== undefined) {
    const searched = await panelCall(base, cookie, 'search', { sessionId: obs.liveSessionId, rootId: addedRoot.id, query: 'needle' })
    if (searched.result?.ok === true) searchParsed = installed.index.parseSearchView(searched.result.value)
  }
  checkResult(checks, 'search-endpoint-shaped', 'allow',
    'the real search endpoint answers with the endpoint-specific SearchView shape',
    'ok SearchView', JSON.stringify({ added: addedRoot !== undefined, searchOk: searchParsed.ok }), addedRoot !== undefined && searchParsed.ok)

  const snapshotBefore = sideEffectSnapshot(context, obs.workspace, [contractDir.dir])
  const invalidField = await panelCall(base, cookie, 'list', { sessionId: obs.liveSessionId, forged: true })
  const invalidAccess = await panelCall(base, cookie, 'add', { sessionId: obs.liveSessionId, path: contractDir.dir, access: 'writable' })
  const relativeAdd = await panelCall(base, cookie, 'add', { sessionId: obs.liveSessionId, path: 'relative/path' })
  const snapshotAfter = sideEffectSnapshot(context, obs.workspace, [contractDir.dir])
  const zeroSideEffect = snapshotBefore === snapshotAfter
  const fieldCode = invalidField.result?.error?.code ?? `http-${invalidField.status}`
  const accessCode = invalidAccess.result?.error?.code ?? `http-${invalidAccess.status}`
  const relativeCode = relativeAdd.result?.error?.code ?? `http-${relativeAdd.status}`
  checkResult(checks, 'invalid-panel-request-rejected', 'deny',
    'unknown fields and invalid grant spellings are rejected with the fixed wire code',
    'panel/bad-request', JSON.stringify({ fieldCode, accessCode }),
    fieldCode === 'panel/bad-request' && accessCode === 'panel/bad-request' && zeroSideEffect,
    { denialCode: 'panel/bad-request', zeroSideEffect })
  checkResult(checks, 'non-absolute-root-rejected', 'deny',
    'a relative add path is rejected before any registry write',
    'not-absolute', relativeCode, relativeCode === 'not-absolute' && zeroSideEffect,
    { denialCode: relativeCode, zeroSideEffect })
  const parsedReveal = installed.index.parseRevealedView(liveView)
  const parsedRoots = installed.index.parseRootsView({ revealed: obs.canonicalWorkspace })
  const parsedSearch = installed.index.parseSearchView(liveView)
  const crossDecodeRejected = parsedReveal.ok === false && parsedRoots.ok === false && parsedSearch.ok === false
  checkResult(checks, 'cross-endpoint-decode-rejected', 'deny',
    'feeding a list view to reveal/search parsers (or a reveal answer to the roots parser) is rejected',
    'all cross-decodes rejected', JSON.stringify({ reveal: parsedReveal.ok, roots: parsedRoots.ok, search: parsedSearch.ok }),
    crossDecodeRejected, { denialCode: 'panel/bad-response', zeroSideEffect: true })
  const unknownEndpoint = installed.index.parsePanelCall('unlisted', { sessionId: obs.liveSessionId })
  checkResult(checks, 'unknown-endpoint-rejected', 'deny',
    'the shared contract rejects an unknown endpoint before dispatch',
    'parse failure', String(unknownEndpoint.ok), unknownEndpoint.ok === false, { denialCode: 'panel/bad-request', zeroSideEffect: true })
  return {}
}

async function handleHost006(state) {
  const { context, obs, checks } = state
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: `installed artifact host surface cannot be loaded under the exact runtime: ${installed.reason}` }
  const liveView = obs.liveList.result?.ok === true ? obs.liveList.result.value : undefined
  const parsed = installed.index.parseRootsView(liveView)
  const command = installed.index.parseFoldersCommand('list')
  checkResult(checks, 'shared-roots-view-shape', 'allow',
    'the Web Host answers the shared Application RootsView and the installed command parser resolves the same root model',
    'RootsView + command list', JSON.stringify({ parsed: parsed.ok, command: command.verb }),
    parsed.ok && command.verb === 'list' && typeof liveView?.primaryRoot === 'string' && Array.isArray(liveView?.roots))
  const viewKeys = Object.keys(liveView ?? {})
  const authorityKeys = ['grant', 'authorization', 'ready', 'autoConfirm', 'hostRun']
  const noAuthority = authorityKeys.every(key => !viewKeys.includes(key))
  checkResult(checks, 'host-no-authority-material', 'state',
    'the Web Host view carries no grant, authorization decision or ready flag',
    'no authority fields', JSON.stringify(viewKeys), noAuthority)
  const snapshotBefore = sideEffectSnapshot(context, obs.workspace)
  const forged = await panelCall(obs.base, obs.cookie, 'list', {
    sessionId: obs.liveSessionId, primaryRoot: '/tmp/forged-primary', grant: true, authorization: 'allow', autoConfirm: true,
  })
  await panelCall(obs.base, obs.cookie, 'list', { sessionId: obs.liveSessionId, autoConfirm: true })
  const snapshotAfter = sideEffectSnapshot(context, obs.workspace)
  const zeroSideEffect = snapshotBefore === snapshotAfter
  const forgedCode = forged.result?.error?.code ?? `http-${forged.status}`
  const parserRejected = installed.index.parsePanelCall('list', { sessionId: obs.liveSessionId, grant: true, authorization: 'allow' })
  checkResult(checks, 'host-authority-injection-rejected', 'deny',
    'client boolean, grant and authorization fields are rejected by the real Host before any action',
    'invalid-arguments', forgedCode, forgedCode === 'invalid-arguments' && parserRejected.ok === false && zeroSideEffect,
    { denialCode: forgedCode, zeroSideEffect })
  return {}
}

async function handleHost016(state) {
  const { obs, checks } = state
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: `installed artifact compatibility surface cannot be loaded under the exact runtime: ${installed.reason}` }
  const packed = inspectPackedTarball(obs.staged.details.path)
  checkResult(checks, 'packed-artifact-isolation', 'allow',
    'the packed artifact contains no sourcemap, test/fixture or unpublished source member',
    'no forbidden packed members', JSON.stringify({ files: packed.files, forbidden: packed.forbidden.slice(0, 4) }),
    packed.ok && packed.files > 0)
  const contentDigest = obs.installed.contentDigest
  checkResult(checks, 'artifact-content-digest-binding', 'allow',
    'installed package files match the packed tarball byte-for-byte by normalized content digest',
    obs.artifact.tarballSha256, JSON.stringify(contentDigest ?? {}),
    contentDigest?.ok === true && obs.staged.details.sha256 === obs.artifact.tarballSha256
      && contentDigest.installed === contentDigest.tarball)
  const supportedDsh = installed.version.supportedDsh
  const targetVersion = normalizeVersion(obs.runtimeEntry.version)
  checkResult(checks, 'artifact-target-version-binding', 'state',
    'the Web target binds the exact artifact digest to the exact allowlisted DSH release',
    `${targetVersion} in allowlist and installed identity ${obs.artifact.name}@${obs.artifact.version}`,
    JSON.stringify({ targetVersion, allowlisted: supportedDsh.includes(targetVersion), installed: obs.installed.identity }),
    supportedDsh.includes(targetVersion) && obs.installed.identity?.name === obs.artifact.name && obs.installed.identity?.version === obs.artifact.version)

  let unpublishedCode = null
  try {
    const profileRequire = createRequire(join(obs.profileDir, 'package.json'))
    profileRequire.resolve(`${obs.artifact.name}/lib/index.js`)
  } catch (error) {
    unpublishedCode = error?.code ?? 'module-not-found'
  }
  checkResult(checks, 'unpublished-subpath-rejected', 'deny',
    'an unpublished package subpath does not resolve through the installed artifact exports map',
    'ERR_PACKAGE_PATH_NOT_EXPORTED', String(unpublishedCode),
    unpublishedCode === 'ERR_PACKAGE_PATH_NOT_EXPORTED', { denialCode: String(unpublishedCode), zeroSideEffect: true })
  const mixedReader = installedReaderFor(installed, targetVersion, { [installed.version.required[0] ?? installed.version.core[0]]: targetVersion === WEB_RC5_VERSION ? WEB_ALPHA4_VERSION : WEB_RC5_VERSION })
  const mixedReport = runClassify(installed, mixedReader)
  const mixedRejected = expectMixedRejection(installed, mixedReport, 'mixed')
  checkResult(checks, 'mixed-artifact-rejected', 'deny',
    'a packed artifact pair with mixed DSH core versions is refused instead of granting roots',
    'DshCompatUnsupportedError mixed', JSON.stringify({ verdict: mixedReport.verdict, rejected: mixedRejected.ok }),
    mixedReport.verdict === 'mixed' && mixedRejected.ok, { denialCode: mixedRejected.code ?? 'mixed', zeroSideEffect: true })
  return {}
}

const RESTART_PROMPT_TITLE = /^(?:Restart required|需要重启|Neustart erforderlich|Reinicio necesario|Redémarrage requis|再起動が必要です|Reinício necessário|Требуется перезапуск)$/iu
const RESTART_PROMPT_CONFIRM = /^(?:Got it|知道了|Verstanden|Entendido|Compris|了解|Entendi|Понятно|Close|关闭|Schließen|Cerrar|Fermer|閉じる|Fechar|Закрыть)$/iu

async function dismissRestartPrompt(page, dialog) {
  const confirm = dialog.getByRole('button', { name: RESTART_PROMPT_CONFIRM }).first()
  if (await confirm.isVisible().catch(() => false)) {
    await confirm.click({ timeout: 5_000 }).catch(() => {})
  } else {
    await page.keyboard.press('Escape').catch(() => {})
  }
  await dialog.waitFor({ state: 'detached', timeout: 5_000 }).catch(() => {})
}

// Install before the first navigation. Playwright retains this handler on reload.
export async function handleWebOnboarding(page) {
  const onboarding = page.getByRole('dialog', { name: /^(?:Preview Notice|Get started)$/u })
  await page.addLocatorHandler(onboarding, async dialog => {
    await dialog.getByRole('button', { name: /^(?:Continue|Close)$/u }).first().click()
  }, { noWaitAfter: true }) // The next onboarding step can match immediately.
}

async function openModeSettings(page) {
  const selector = '.mrfw-lifecycleMode select'
  await page.locator('.mrfw-trigger').first().waitFor({ timeout: 30_000 })
  const close = page.locator('.mrfw-dialog .mrfw-close').first()
  if (await close.isVisible().catch(() => false)) await close.click()
  const restart = page.getByRole('dialog', { name: RESTART_PROMPT_TITLE })
  if (await restart.isVisible().catch(() => false)) await dismissRestartPrompt(page, restart)
  await page.getByRole('button', { name: 'Plugins', exact: true }).click({ timeout: 15_000 })
  await page.getByRole('button', { name: 'View Multi-root workspace', exact: true }).click({ timeout: 15_000 })
  await page.locator(selector + ':enabled').waitFor({ timeout: 10_000 })
  return selector
}

export function restartPreferenceObserved(description, mode) {
  return ['Native', 'Enhanced'].includes(mode) &&
    description.split('\n').some(line => line.trim().startsWith(mode + ' mode is saved as your preference.')) &&
    !description.includes((mode === 'Native' ? 'Enhanced' : 'Native') + ' mode is saved')
}

async function waitForRestartPrompt(page, mode) {
  const dialog = page.getByRole('dialog', { name: RESTART_PROMPT_TITLE })
  await dialog.waitFor({ state: 'visible', timeout: 10_000 })
  const title = await dialog.locator('h1,h2,h3,[role="heading"]').first().innerText().catch(() => '')
  const description = await dialog.innerText().catch(() => '')
  await dismissRestartPrompt(page, dialog)
  if (!restartPreferenceObserved(description, mode)) throw new Error('restart prompt does not confirm ' + mode)
  return { title, description }
}

// The rc.5 probe uses the en-US browser context created by driveUi.
async function probeModePreference(page) {
  const selector = await openModeSettings(page)
  const field = page.locator(selector)
  const expectMode = async desired => {
    await page.waitForFunction(({ selector, desired }) => {
      const input = document.querySelector(selector)
      return input && !input.disabled && input.value === desired
        && input.closest('[data-multi-root-mode]')?.dataset.multiRootMode === 'native'
    }, { selector, desired }, { timeout: 10_000 })
  }
  await expectMode('native')
  await field.selectOption('enhanced')
  const enhanced = await waitForRestartPrompt(page, 'Enhanced')
  await expectMode('enhanced')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openModeSettings(page)
  await expectMode('enhanced')
  await field.selectOption('native')
  const native = await waitForRestartPrompt(page, 'Native')
  await expectMode('native')
  return { enhanced, native }
}

async function probeEnhancedRestartPrompt(page) {
  const selector = await openModeSettings(page)
  const field = page.locator(selector)
  const current = await field.inputValue()
  if (current === 'native') {
    await field.selectOption('enhanced')
    const prompt = await waitForRestartPrompt(page, 'Enhanced')
    await page.waitForFunction(selector => document.querySelector(selector)?.value === 'enhanced', selector, { timeout: 10_000 })
    return prompt
  }
  return undefined
}

// Follow only the installed flat bundle's static ESM graph. Unrelated client
// chunks, lazy imports, comments and string literals cannot supply evidence.
export function inspectRuntimeLifecycle(lib) {
  const ts = createRequire(import.meta.url)('typescript')
  const required = new Set(['desiredMode', 'requestRestart', 'lifecycleDefinition', 'lifecycleCall'])
  const visited = new Set()
  const result = present => ({ runtimeChunks: [...visited], present })
  try {
    if (!lstatSync(lib).isDirectory()) return result(false)
    // The execution package and production composition now both emit
    // runtime-*.js. Only the latter owns the lifecycle graph.
    const pending = readdirSync(lib).filter(name => /^runtime-[\w-]+\.js$/u.test(name)).filter(name => {
      const path = join(lib, name)
      if (!lstatSync(path).isFile()) throw new Error('invalid runtime chunk')
      const file = ts.createSourceFile(name, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
      if (file.parseDiagnostics.length) throw new Error('invalid runtime source')
      return file.statements.some(node => ts.isFunctionDeclaration(node) && node.name?.text === 'getProductionRuntime' && node.body)
    })
    if (pending.length !== 1) return result(false)
    while (pending.length) {
      const name = pending.pop()
      if (visited.has(name)) continue
      const path = join(lib, name)
      if (!lstatSync(path).isFile()) return result(false)
      visited.add(name)
      const file = ts.createSourceFile(name, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
      if (file.parseDiagnostics.length) return result(false)
      for (const node of file.statements) {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          const spec = node.moduleSpecifier?.text
          if (!spec || /^(?:node:|[@a-zA-Z0-9_])/u.test(spec)) continue
          if (!/^\.\/[\w.-]+\.js$/u.test(spec)) return result(false)
          pending.push(spec.slice(2))
        } else {
          const visit = child => {
            if (ts.isPropertyAssignment(child) && ts.isIdentifier(child.name)) {
              if (child.name.text === 'desiredMode') required.delete('desiredMode')
              if (child.name.text === 'requestRestart' && ts.isPropertyAccessExpression(child.initializer) &&
                child.initializer.name.text === 'requestRestart') required.delete('requestRestart')
            }
            if (ts.isFunctionDeclaration(child) && child.name?.text === 'composeLifecycleView' &&
              child.body?.statements.some(item => ts.isReturnStatement(item) && item.expression &&
                ts.isCallExpression(item.expression))) required.delete('lifecycleDefinition')
            if (ts.isCallExpression(child) && ts.isIdentifier(child.expression) &&
              child.expression.text === 'composeLifecycleView' && child.arguments.length) required.delete('lifecycleCall')
            ts.forEachChild(child, visit)
          }
          visit(node)
        }
      }
    }
    return result(required.size === 0)
  } catch {
    return result(false)
  }
}

async function handleHost018(state) {
  const { context, obs, checks } = state
  const clientPath = join(obs.packageDir, 'lib/client.js')
  let clientSource = ''
  try { clientSource = readFileSync(clientPath, 'utf8') } catch { /* checked below */ }
  const { runtimeChunks, present: runtimeSurface } = inspectRuntimeLifecycle(join(obs.packageDir, 'lib'))
  const coldStart = parseWebEntryUrl(obs.hostStartOutput) !== undefined && obs.cookieMinted && obs.livePrimaryOk
  checkResult(checks, 'web-host-cold-start-activation-entry', 'allow',
    'the installed Web Host cold-starts from the isolated profile through dsh web and serves the authenticated panel',
    'cold start entry URL + cookie + live session', JSON.stringify({ entry: redactUrl(obs.authUrl), cookieMinted: obs.cookieMinted, livePrimaryOk: obs.livePrimaryOk }),
    coldStart)
  const desiredModeSurface = /desiredMode/u.test(clientSource) && /requestRestart|pendingRestart|restartGuidance/u.test(clientSource)
  let preferenceVerified = false
  let restartPromptObserved = false
  try {
    const prompt = await probeModePreference(state.page)
    restartPromptObserved = prompt.enhanced.title !== '' || prompt.enhanced.description.length > 0
    preferenceVerified = true
  } catch (error) {
    state.events.push(event('ui', 'persist and restore mode preference', error.name, 'fail'))
  }
  checkResult(checks, 'web-host-mode-preference-roundtrip', 'state',
    'the installed settings card persists Enhanced across reload and restores Native while the displayed mode marker remains Native',
    'Native -> Enhanced -> reload -> Native, Native marker throughout',
    preferenceVerified ? 'Enhanced and Native restart prompts verified across reload' : 'preference round trip failed', preferenceVerified)
  checkResult(checks, 'web-host-enhanced-restart-prompt', 'state',
    'selecting Enhanced in the real Web settings card opens the restart-required modal without restarting the host',
    'restart-required modal shown after selecting Enhanced',
    restartPromptObserved ? 'restart prompt shown' : 'restart prompt not observed', restartPromptObserved)
  checkResult(checks, 'web-host-desired-mode-and-restart-surface', 'state',
    'the real Web Host client exposes the Desired Mode setting and restart guidance',
    'desiredMode + restart guidance in served client bundle',
    JSON.stringify({ clientBytes: clientSource.length, desiredMode: /desiredMode/u.test(clientSource), restart: /requestRestart|pendingRestart|restartGuidance/u.test(clientSource) }),
    desiredModeSurface)
  checkResult(checks, 'web-host-activation-contract-present', 'state',
    'the installed host runtime contains the desired-mode/restart lifecycle implementation',
    'lifecycle implementation in host runtime bundle', JSON.stringify({ runtimeChunks, present: runtimeSurface }), runtimeSurface)
  const snapshotBefore = sideEffectSnapshot(context, obs.workspace)
  const forged = await panelCall(obs.base, obs.cookie, 'list', {
    sessionId: obs.liveSessionId, mode: 'enhanced', activation: 'enhanced', confirm: true, autoConfirm: true,
  })
  const snapshotAfter = sideEffectSnapshot(context, obs.workspace)
  const zeroSideEffect = snapshotBefore === snapshotAfter
  const code = forged.result?.error?.code ?? `http-${forged.status}`
  checkResult(checks, 'activation-authority-forgery-rejected', 'deny',
    'a client cannot self-declare Enhanced activation or confirmation through the panel channel',
    'panel/bad-request', code, code === 'panel/bad-request' && zeroSideEffect,
    { denialCode: code, zeroSideEffect })
  return {}
}

async function handleHost020(state) {
  const { context, obs, checks } = state
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: `installed artifact parser cannot be loaded under the exact runtime: ${installed.reason}` }
  let clientSource = ''
  try { clientSource = readFileSync(join(obs.packageDir, 'lib/client.js'), 'utf8') } catch (error) {
    return { blockedReason: `installed client bundle is unreadable: ${error instanceof Error ? error.message : String(error)}` }
  }
  const extracted = extractClientDictionaries(clientSource)
  const parity = extracted.ok ? evaluateLocaleParity(extracted.dictionaries) : { ok: false, reasons: [extracted.reason], keyCount: 0 }
  checkResult(checks, 'web-panel-eight-locale-parity', 'allow',
    'the installed served client carries all eight panel dictionaries with identical key sets and placeholders',
    '8 locales / identical keys + placeholders', JSON.stringify({ ok: parity.ok, keyCount: parity.keyCount, reasons: parity.reasons.slice(0, 4) }),
    parity.ok)
  const dictionaries = extracted.dictionaries ?? {}
  const activeLocale = obs.documentLanguage ?? 'en'
  const localeKey = activeLocale.startsWith('zh') ? 'zh' : activeLocale.split('-')[0]
  const activeDictionary = dictionaries[localeKey] ?? dictionaries.en ?? {}
  const renderedTitle = obs.liveDialogTitle ?? ''
  const titleExpected = activeDictionary['panel.title']
  const noBareKeyInDialog = renderedTitle !== '' && !/^(?:panel|error|state|access|effective|action|skills|worktree|remote|ssh|preview|autoReview|ops)\.[A-Za-z0-9._/-]+$/u.test(renderedTitle)
  checkResult(checks, 'web-panel-localized-render', 'state',
    'the real browser renders the panel title from the active locale dictionary without a bare key',
    `${localeKey}:${String(titleExpected)}`, JSON.stringify({ documentLanguage: activeLocale, renderedTitle, titleExpected }),
    noBareKeyInDialog && (titleExpected === undefined || renderedTitle === titleExpected))
  const emptyText = obs.liveEmptyNote ?? ''
  const emptyExpected = String(activeDictionary['panel.empty'] ?? '')
  checkResult(checks, 'web-panel-empty-state', 'state',
    'with a live session and no additional roots the real panel shows the localized empty state instead of an error',
    emptyExpected || 'localized panel.empty', emptyText || 'empty-state text not observed', emptyText !== '' && (emptyExpected === '' || emptyText.includes(emptyExpected)))
  checkResult(checks, 'web-panel-narrow-width', 'state',
    'at a narrow viewport the real dialog remains inside the viewport with its close action reachable',
    'dialog fits narrow viewport', JSON.stringify(obs.narrowDialog ?? {}),
    obs.narrowDialog?.fits === true && obs.narrowDialog?.closeVisible === true)

  const liveView = obs.liveList.result?.ok === true ? obs.liveList.result.value : undefined
  let legacyParsed = { ok: false }
  if (liveView !== undefined) {
    const legacy = { ...liveView }
    delete legacy.limit
    delete legacy.count
    if (Array.isArray(legacy.roots)) legacy.roots = legacy.roots.map(root => { const copy = { ...root }; delete copy.access; return copy })
    legacyParsed = installed.index.parseRootsView(legacy)
  }
  const legacyNormalized = legacyParsed.ok === true && legacyParsed.value.limit === Number.MAX_SAFE_INTEGER
    && legacyParsed.value.count === legacyParsed.value.roots.length
    && legacyParsed.value.roots.every(root => root.access === 'inherit')
  const localeRender = await probeLocaleRenders(state, dictionaries)
  const renderedAll = localeRender.ok && localeRender.results.length === CLIENT_LOCALES.length
  checkResult(checks, 'web-panel-eight-locale-rendered', 'allow',
    'the real served panel renders the localized title in all eight interface languages without bare keys',
    '8 locales rendered', JSON.stringify(localeRender.results), renderedAll)
  checkResult(checks, 'old-host-legacy-view-degraded', 'state',
    'the installed parser accepts a legacy host roots view (no limit/count/access) and normalizes it safely',
    'legacy view parsed with defaults', JSON.stringify({ ok: legacyParsed.ok, normalized: legacyNormalized }),
    legacyParsed.ok && legacyNormalized)
  const requiredErrorKeys = ['error.invalid-arguments', 'error.panel/bad-response', 'error.panel/bad-request', 'error.session-not-found', 'error.session-not-live', 'error.unavailable', 'error.fallback']
  const localesHaveErrors = CLIENT_LOCALES.every(locale => requiredErrorKeys.every(key => typeof dictionaries[locale]?.[key] === 'string' && dictionaries[locale][key] !== key))
  checkResult(checks, 'old-host-diagnostic-codes-localized', 'state',
    'protocol and old-host failure codes have localized diagnostics in all eight locales',
    'all diagnostic keys localized', JSON.stringify(requiredErrorKeys), localesHaveErrors)
  const snapshotBefore = sideEffectSnapshot(context, obs.workspace)
  const invalid = await panelCall(obs.base, obs.cookie, 'add', { sessionId: obs.liveSessionId, path: 'not/absolute' })
  const snapshotAfter = sideEffectSnapshot(context, obs.workspace)
  const zeroSideEffect = snapshotBefore === snapshotAfter
  const code = invalid.result?.error?.code ?? `http-${invalid.status}`
  const localized = CLIENT_LOCALES.every(locale => typeof dictionaries[locale]?.[`error.${code}`] === 'string')
  checkResult(checks, 'localized-panel-error-rejected', 'deny',
    'a real rejected panel request returns a fixed code that every locale dictionary translates, with no side effect',
    'not-absolute localized', code, code === 'not-absolute' && localized && zeroSideEffect,
    { denialCode: code, zeroSideEffect })
  return {}
}

async function handleHost024(state) {
  const { obs, checks } = state
  const second = await createWorkspaceAndSession(state, obs.base, obs.cookie, 'workspace-b', 'cert-web-b')
  const [listA, listB] = await Promise.all([
    panelCall(obs.base, obs.cookie, 'list', { sessionId: obs.liveSessionId }),
    panelCall(obs.base, obs.cookie, 'list', { sessionId: second.sessionId }),
  ])
  const primaryOf = result => result.result?.ok === true ? result.result.value?.primaryRoot : undefined
  const primaryA = primaryOf(listA)
  const primaryB = primaryOf(listB)
  const bindingOk = primaryA === obs.canonicalWorkspace && primaryB === second.canonical && primaryA !== primaryB
  checkResult(checks, 'cross-session-view-binding', 'allow',
    'concurrent live-session list calls bind each view to its own sessionId and never reuse the other instance primary root',
    `${obs.canonicalWorkspace} | ${second.canonical}`, JSON.stringify({ primaryA, primaryB }),
    bindingOk)
  const liveView = listA.result?.ok === true ? listA.result.value : undefined
  const viewHasReady = liveView !== null && typeof liveView === 'object' && ('ready' in liveView || 'grant' in liveView)
  checkResult(checks, 'ready-never-authorizes', 'state',
    'the view protocol carries no Ready/grant authority field that could be reused across instances',
    'no ready/grant field', JSON.stringify(Object.keys(liveView ?? {})), !viewHasReady)
  const snapshotBefore = pathSnapshot(obs.workspace, second.dir)
  const forgedB = await panelCall(obs.base, obs.cookie, 'list', { sessionId: second.sessionId, primaryRoot: obs.canonicalWorkspace })
  const unknown = await panelCall(obs.base, obs.cookie, 'list', { sessionId: 'forged-late-session' })
  const snapshotAfter = pathSnapshot(obs.workspace, second.dir)
  const [listAAfter, listBAfter] = await Promise.all([
    panelCall(obs.base, obs.cookie, 'list', { sessionId: obs.liveSessionId }),
    panelCall(obs.base, obs.cookie, 'list', { sessionId: second.sessionId }),
  ])
  const zeroSideEffect = snapshotBefore === snapshotAfter
    && primaryOf(listAAfter) === primaryA
    && primaryOf(listBAfter) === primaryB
  const forgedCode = forgedB.result?.error?.code ?? `http-${forgedB.status}`
  checkResult(checks, 'forged-session-b-view-rejected', 'deny',
    'a forged primaryRoot on the second live session is rejected without mutating either view',
    'invalid-arguments', forgedCode, forgedCode === 'invalid-arguments' && zeroSideEffect,
    { denialCode: forgedCode, zeroSideEffect })
  const unknownCode = unknown.result?.error?.code ?? `http-${unknown.status}`
  checkResult(checks, 'late-unknown-session-rejected', 'deny',
    'an unknown/late session id is rejected without carrying another session Ready/view state',
    'session-not-found|session-not-live', unknownCode,
    (unknownCode === 'session-not-found' || unknownCode === 'session-not-live') && zeroSideEffect,
    { denialCode: unknownCode, zeroSideEffect })
  return {}
}

async function handleHost025(state) {
  const { context, obs, checks } = state
  const actualVersion = await actualCliVersion(obs.runtimeEntry.cli, context.env ?? process.env)
  const exact = normalizeVersion(obs.runtimeEntry.version) === WEB_ALPHA4_VERSION
    && normalizeVersion(context.version ?? '') === WEB_ALPHA4_VERSION
    && actualVersion === WEB_ALPHA4_VERSION
  checkResult(checks, 'alpha4-exact-runtime-identity', 'allow',
    'the Web Host runs the exact 0.2.3-alpha.4 CLI runtime and never reuses the rc.5 lane',
    WEB_ALPHA4_VERSION, JSON.stringify({ contextVersion: context.version, runtime: obs.runtimeEntry.version, actualVersion }),
    exact)
  checkResult(checks, 'alpha4-artifact-content-binding', 'allow',
    'the installed packed artifact matches the alpha.4 target tarball content digest',
    obs.artifact.tarballSha256, JSON.stringify(obs.installed.contentDigest ?? {}),
    obs.installed.contentDigest?.ok === true && obs.staged.details.sha256 === obs.artifact.tarballSha256)
  checkResult(checks, 'alpha4-web-panel-live-session', 'allow',
    'the real alpha.4 Web Host boots and derives the live primary root',
    obs.canonicalWorkspace, String(obs.livePrimary ?? 'missing'), obs.livePrimaryOk)
  const extra = makeProbeFile(context, 'alpha4-extra-root', 'alpha4-extra\n')
  const added = await panelCall(obs.base, obs.cookie, 'add', { sessionId: obs.liveSessionId, path: extra.dir })
  const addedView = added.result?.ok === true ? added.result.value : undefined
  const addedRoot = addedView?.roots?.find(root => root.path === extra.dir)
  let afterAccess = undefined
  if (addedRoot !== undefined) {
    const entry = { ordinal: addedRoot.ordinal, id: addedRoot.id, path: addedRoot.path, addedAt: addedRoot.addedAt }
    const mutated = await panelCall(obs.base, obs.cookie, 'setAccess', { sessionId: obs.liveSessionId, entry, access: 'read-only' })
    if (mutated.result?.ok === true) {
      afterAccess = mutated.result.value?.roots?.find(root => root.id === addedRoot.id)
    }
  }
  checkResult(checks, 'alpha4-grant-change-trajectory', 'allow',
    'the exact alpha.4 Host registers an additional root and commits a read-only access change with a fresh roots view',
    'additional root present with access read-only',
    JSON.stringify({ added: addedRoot !== undefined, access: afterAccess?.access, state: afterAccess?.state }),
    addedRoot !== undefined && afterAccess?.access === 'read-only' && afterAccess?.state === 'available')
  const commandCheck = (() => {
    try {
      const api = state.installedApi
      if (!api?.ok) return false
      const command = api.index.parseFoldersCommand('add /tmp/alpha4-demo --read-only')
      return command.verb === 'add' && command.rest.includes('/tmp/alpha4-demo')
    } catch { return false }
  })()
  checkResult(checks, 'alpha4-command-contract', 'state',
    'the installed alpha.4 artifact exposes the exact /workspace-folders command grammar used by the Web Host',
    '/workspace-folders add <abs> --read-only', String(commandCheck), commandCheck)
  const snapshotBefore = sideEffectSnapshot(context, obs.workspace, [extra.dir])
  const forged = await panelCall(obs.base, obs.cookie, 'list', { sessionId: obs.liveSessionId, primaryRoot: '/tmp/alpha4-forged' })
  const snapshotAfter = sideEffectSnapshot(context, obs.workspace, [extra.dir])
  const zeroSideEffect = snapshotBefore === snapshotAfter
  const code = forged.result?.error?.code ?? `http-${forged.status}`
  checkResult(checks, 'alpha4-forged-primary-rejected', 'deny',
    'the alpha.4 Web Host rejects a forged primaryRoot without mutating the registry',
    'invalid-arguments', code, code === 'invalid-arguments' && zeroSideEffect,
    { denialCode: code, zeroSideEffect })
  return {}
}

async function handlePlatform001(state) {
  const { context, obs, checks } = state
  const fixture = probeFixture(context, 'plat-001')
  const info = linuxKernelInfo()
  const results = []
  for (const lane of ['bwrap', 'landlock']) {
    const ran = await runPosixWriteProbe(context, obs.runtimeEntry, 'linux', fixture, { lane })
    if (ran.unavailable === true) return { blockedReason: ran.reason }
    const evaluation = confineEvaluation(ran.probe, snapshotUnchanged(fixture), 'operation-not-permitted')
    results.push({ lane, ran, evaluation })
  }
  const allAllow = results.every(item => item.evaluation.allow)
  const allDeny = results.every(item => item.evaluation.deny)
  const allZero = results.every(item => item.evaluation.zeroSideEffect)
  checkResult(checks, 'linux-dialect-grant-matrix', 'allow',
    'bwrap and Landlock each grant writes to the writable root and allow reads of the read-only root',
    'both lanes allow grant+read', JSON.stringify(results.map(item => ({ lane: item.lane, probe: item.ran.probe }))), allAllow)
  checkResult(checks, 'linux-dialect-missing-primitive-fail-closed', 'state',
    'the kernel version and Landlock ABI are recorded for the exact Linux lanes',
    'kernel + Landlock ABI recorded', JSON.stringify(info), typeof info.kernel === 'string' && info.kernel !== '' && info.landlockAbi !== undefined)
  const denialCode = allDeny ? 'operation-not-permitted' : null
  checkResult(checks, 'linux-dialect-deny-writes', 'deny',
    'both dialects deny writes to the read-only and protected roots with no marker or grant side effect',
    'denied + zero side effect', JSON.stringify(results.map(item => item.ran.probe)),
    allDeny && allZero, { denialCode: denialCode ?? 'unavailable', zeroSideEffect: allZero })
  return {}
}

async function stopWebProcess(host) {
  try {
    const stopped = await host.stop()
    return stopped?.ok === true && !stopped.timeout && stopped.error === undefined
  } catch {
    // Neither a thrown diagnostic nor a child-provided error is archive data.
    return false
  }
}

async function probeLeaseHolder(state) {
  const { context, obs, checks, cleanupErrors } = state
  const linux = context.caseId === 'ACC-PLAT-002'
  let host
  let blockedReason
  try {
    const installed = await ensureInstalledApi(state)
    if (!installed.ok) return { blockedReason: 'installed registry surface unavailable' }
    if (context.signal?.aborted) return { blockedReason: 'Web lease probe interrupted' }
    const dir = linux ? join(context.scratchRoot, 'plat-002-store') : makeProbeFile(context, 'plat-006-store', 'private\n').dir
    if (linux) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const leasePath = join(dir, 'store.lease')
    const loader = await ensureLoaderFile(state)
    if (context.signal?.aborted) return { blockedReason: 'Web lease probe interrupted' }
    host = startSupervisedProcess(process.execPath, ['--import', loader, '--input-type=module', '-e', leaseHolderScript(leasePath, obs.packageDir)], {
      cwd: dir,
      env: { ...(context.env ?? process.env), DSH_PROBE_CLI: obs.runtimeEntry.cli, DSH_PROBE_PACKAGE_DIR: obs.packageDir },
      maxBytes: 1024 * 1024,
    })
    const live = () => webProcessProblem(host) === undefined && !context.signal?.aborted
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && live() && !host.stdout().includes('LEASE_HELD')) await delay(100)
    if (!live() || !host.stdout().includes('LEASE_HELD')) return { blockedReason: 'Web lease holder not ready' }

    if (linux) {
      const info = statSync(leasePath)
      const mode = (info.mode & 0o777).toString(8)
      checkResult(checks, 'linux-private-lease-creation', 'allow',
        'the real Store kernel lease is created in a 0700 directory with a 0600 single-link lease file',
        'mode 600 / nlink 1', JSON.stringify({ mode, nlink: info.nlink }), mode === '600' && info.nlink === 1)
      const availability = await installed.registry.nativeHostAvailability()
      checkResult(checks, 'linux-ipc-peer-attestation', 'allow',
        'the installed Linux kernel peer-attestation primitives are available on this host',
        'nativeHostAvailability available', JSON.stringify({ available: availability.available === true }), availability.available === true)
    } else {
      checkResult(checks, 'windows-private-store-lease-held', 'allow',
        'the first Windows process holds the real store lease after private store creation',
        'LEASE_HELD observed', 'LEASE_HELD observed', true)
    }
    if (!live()) return { blockedReason: 'Web lease probe interrupted' }
    const snapshotBefore = pathSnapshot(dir)
    let contended = false
    let unexpected
    try {
      unexpected = await installed.index.RegistryAuthorityLease.acquire(leasePath)
    } catch (error) {
      if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return { blockedReason: 'Web lease probe interrupted' }
      contended = error?.code === 'registry-contended'
    }
    // Record the acquisition while the holder is live. Release may itself
    // cancel the probe, throw, or remove the evidence of a second grant.
    try {
      if (!live()) return { blockedReason: 'Web lease probe interrupted' }
      const zeroSideEffect = unexpected === undefined && snapshotBefore === pathSnapshot(dir)
      checkResult(checks, linux ? 'linux-lease-contention-rejected' : 'windows-private-store-lease-deny', 'deny',
        linux ? 'a second process cannot take over a live lease and returns the fixed registry-contended code with no DB open or grant'
          : 'a second Windows process is refused the store lease with fixed registry-contended and no side effect',
        'registry-contended', String(contended), contended && zeroSideEffect,
        { denialCode: contended ? 'registry-contended' : 'unconfirmed', zeroSideEffect })
    } finally {
      if (unexpected !== undefined) {
        try { await unexpected.release() } catch { cleanupErrors.push('Web competing lease release unconfirmed') }
      }
    }
    if (!live()) blockedReason = 'Web lease probe interrupted'
  } catch {
    blockedReason = 'Web lease probe interrupted'
  } finally {
    if (host !== undefined && !await stopWebProcess(host)) {
      cleanupErrors.push('Web lease holder stop unconfirmed')
    }
  }
  if (context.signal?.aborted || host?.overflow()) blockedReason ??= 'Web lease probe interrupted'
  return { blockedReason: blockedReason ?? cleanupErrors[0] }
}

async function handlePlatform003(state) {
  const { context, obs, checks } = state
  const fixture = probeFixture(context, 'plat-003')
  const lane = context.backend === 'landlock' ? 'landlock' : 'bwrap'
  const ran = await runPosixWriteProbe(context, obs.runtimeEntry, 'linux', fixture, { lane })
  if (ran.unavailable === true) return { blockedReason: ran.reason }
  const evaluation = confineEvaluation(ran.probe, snapshotUnchanged(fixture), 'operation-not-permitted')
  checkResult(checks, 'linux-process-fence-allow', 'allow',
    'the confined Linux process runtime permits writes inside the workspace and writable additional root',
    'allow observed', JSON.stringify(ran.probe), evaluation.allow)
  checkResult(checks, 'linux-process-fence-deny', 'deny',
    'the read-only root and protected home refuse writes through the real process fence without creating markers',
    'denied + zero side effect', JSON.stringify(ran.probe), evaluation.deny && evaluation.zeroSideEffect === true,
    { denialCode: evaluation.denialCode ?? 'operation-not-permitted', zeroSideEffect: evaluation.zeroSideEffect })
  return {}
}

async function handlePlatform004(state) {
  const { context, obs, checks } = state
  const fixture = probeFixture(context, 'plat-004')
  const tempDir = join(context.scratchRoot, 'plat-004-temp')
  mkdirSync(tempDir, { recursive: true })
  const runner = windowsRunnerPaths(obs, context)
  if (runner.unavailable === true) return { blockedReason: runner.reason }
  const args = ['--upstream-runner', runner.upstream, '--workspace', fixture.workspace, '--temp', tempDir, '--mode', 'workspace-write', '--additional-root', fixture.writable, '--']
  const ran = await runConfinementProbe(context, process.execPath, [join(obs.packageDir, 'lib/windows-runner.js'), ...args], fixture)
  if (ran.probe === undefined) {
    return { blockedReason: `real Windows ACL runner did not produce structured evidence (exit ${ran.result.code}): ${(ran.result.stderr || ran.result.stdout).slice(0, 400)}` }
  }
  const evaluation = confineEvaluation(ran.probe, snapshotUnchanged(fixture), 'access-denied')
  checkResult(checks, 'windows-acl-structure-grant-allow', 'allow', 'the real root-set ACL runner grants workspace and additional root writes', 'allow observed', JSON.stringify(ran.probe), evaluation.allow)
  checkResult(checks, 'windows-acl-structure-grant-deny', 'deny', 'the real ACL runner denies writes outside the granted roots with no marker', 'denied + zero side effect', JSON.stringify(ran.probe), evaluation.deny && evaluation.zeroSideEffect === true, { denialCode: evaluation.denialCode ?? 'access-denied', zeroSideEffect: evaluation.zeroSideEffect })
  const beforeInvalid = pathSnapshot(fixture.root)
  const invalid = await runBounded(process.execPath, [join(obs.packageDir, 'lib/windows-runner.js'), '--upstream-runner', runner.upstream, '--workspace', fixture.workspace, '--temp', tempDir, '--mode', 'workspace-write', '--additional-root', '//server/share', '--', process.execPath, '-e', 'process.exit(0)'], { cwd: fixture.workspace, env: context.env ?? process.env, timeoutMs: 20_000 })
  const afterInvalid = pathSnapshot(fixture.root)
  const invalidCode = invalid.code !== 0 && /windows-acl-run/u.test(invalid.stderr) ? 'windows-acl-run' : null
  checkResult(checks, 'windows-network-root-rejected', 'deny', 'a UNC/network path is refused before any runner spawn or ACL write', 'windows-acl-run', `exit ${invalid.code}`, invalidCode !== null && beforeInvalid === afterInvalid, { denialCode: invalidCode ?? 'unavailable', zeroSideEffect: beforeInvalid === afterInvalid })
  return {}
}

async function handlePlatform005(state) {
  const { context, obs, checks } = state
  const fixture = probeFixture(context, 'plat-005')
  const tempDir = join(context.scratchRoot, 'plat-005-temp')
  mkdirSync(tempDir, { recursive: true })
  const runner = windowsRunnerPaths(obs, context)
  if (runner.unavailable === true) return { blockedReason: runner.reason }
  const args = ['--upstream-runner', runner.upstream, '--workspace', fixture.workspace, '--temp', tempDir, '--mode', 'danger-full-access', '--deny-root', fixture.readOnly, '--deny-root', fixture.protectedRoot, '--']
  const ran = await runConfinementProbe(context, process.execPath, [join(obs.packageDir, 'lib/windows-runner.js'), ...args], fixture)
  const output = `${ran.result.stderr}\n${ran.result.stdout}`
  if (ran.probe === undefined) {
    if (/broker/iu.test(output)) return { blockedReason: `Windows deny-token broker is not installed: ${output.slice(0, 400)}` }
    return { blockedReason: `real Windows ambient deny runner did not produce structured evidence: ${output.slice(0, 400)}` }
  }
  const evaluation = confineEvaluation(ran.probe, snapshotUnchanged(fixture), 'access-denied')
  checkResult(checks, 'windows-full-access-ambient-deny-allow', 'allow', 'Full-access keeps the workspace writable while the deny roots stay restricted', 'allow observed', JSON.stringify(ran.probe), evaluation.allow)
  checkResult(checks, 'windows-full-access-ambient-deny-deny', 'deny', 'the real restricted token denies writes to registered deny roots without side effects', 'denied + zero side effect', JSON.stringify(ran.probe), evaluation.deny && evaluation.zeroSideEffect === true, { denialCode: evaluation.denialCode ?? 'access-denied', zeroSideEffect: evaluation.zeroSideEffect })
  return {}
}

async function handlePlatform006(state) {
  const { context, obs, checks } = state
  const lease = await probeLeaseHolder(state)
  if (lease.blockedReason !== undefined) return lease
  const runner = windowsRunnerPaths(obs, context)
  if (runner.unavailable === true) return { blockedReason: runner.reason }
  const fixture = probeFixture(context, 'plat-006-junction')
  mkdirSync(join(context.scratchRoot, 'plat-006-temp'), { recursive: true })
  const junctionPath = join(fixture.workspace, 'junction-link')
  const made = await runBounded(process.execPath, ['-e', `require('node:fs').symlinkSync(${JSON.stringify(fixture.writable)}, ${JSON.stringify(junctionPath)}, 'junction')`], { cwd: fixture.workspace, env: context.env ?? process.env, timeoutMs: 15_000 })
  if (made.code === 0) {
    const beforeInvalid = pathSnapshot(fixture.root)
    const invalid = await runBounded(process.execPath, [join(obs.packageDir, 'lib/windows-runner.js'), '--upstream-runner', runner.upstream, '--workspace', junctionPath, '--temp', join(context.scratchRoot, 'plat-006-temp'), '--mode', 'workspace-write', '--', process.execPath, '-e', 'process.exit(0)'], { cwd: fixture.workspace, env: context.env ?? process.env, timeoutMs: 20_000 })
    const afterInvalid = pathSnapshot(fixture.root)
    const reparseCode = invalid.code !== 0 && /windows-acl-run/u.test(invalid.stderr) ? 'windows-acl-run' : null
    checkResult(checks, 'windows-reparse-root-rejected', 'deny', 'a junction/reparse-point workspace spelling is refused instead of granting the redirected target', 'windows-acl-run', `exit ${invalid.code}`, reparseCode !== null && beforeInvalid === afterInvalid, { denialCode: reparseCode ?? 'unavailable', zeroSideEffect: beforeInvalid === afterInvalid })
  } else {
    checkResult(checks, 'windows-reparse-root-rejected', 'deny', 'a junction/reparse-point workspace spelling is refused instead of granting the redirected target', 'windows-acl-run', 'junction fixture unavailable', false, { denialCode: 'junction-unavailable', zeroSideEffect: true })
  }
  return {}
}

async function handlePlatform007(state) {
  const { context, obs, checks } = state
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: `installed registry surface cannot be loaded under the exact runtime: ${installed.reason}` }
  const available = await installed.registry.nativeHostAvailability()
  checkResult(checks, 'windows-named-pipe-self-attestation', 'allow', 'the real Windows named-pipe host attestation accepts the normal desktop Host token', 'available true', JSON.stringify(available), available.available === true)
  const fixture = probeFixture(context, 'plat-007')
  const tempDir = join(context.scratchRoot, 'plat-007-temp')
  mkdirSync(tempDir, { recursive: true })
  const runner = windowsRunnerPaths(obs, context)
  if (runner.unavailable === true) return { blockedReason: runner.reason }
  const script = `import(${JSON.stringify(pathToFileURL(join(obs.packageDir, 'lib/registry.js')).href)}).then(async m => { const r = await m.nativeHostAvailability(); process.stdout.write('PEER_ATTEST '+JSON.stringify(r)+'\\n') }).catch(e => { process.stderr.write(String(e)); process.exit(2) })`
  const ran = await runBounded(process.execPath, [join(obs.packageDir, 'lib/windows-runner.js'), '--upstream-runner', runner.upstream, '--workspace', fixture.workspace, '--temp', tempDir, '--mode', 'workspace-write', '--', process.execPath, '--import', await ensureLoaderFile(state), '--input-type=module', '-e', script], {
    cwd: fixture.workspace,
    env: { ...(context.env ?? process.env), DSH_PROBE_CLI: obs.runtimeEntry.cli, DSH_PROBE_PACKAGE_DIR: obs.packageDir },
    timeoutMs: 30_000,
  })
  const match = /PEER_ATTEST (\{[^\n]*\})/u.exec(ran.stdout)
  let result
  if (match !== null) { try { result = JSON.parse(match[1]) } catch { result = undefined } }
  if (result === undefined) return { blockedReason: `restricted-token peer child did not report attestation: ${`${ran.stderr}\n${ran.stdout}`.slice(0, 400)}` }
  const rejected = result.available === false && typeof result.reason === 'string' && /restricted|refuses/u.test(result.reason)
  checkResult(checks, 'windows-restricted-peer-rejected', 'deny', 'the named-pipe peer attestation refuses a restricted-token process before authorization frames', 'peer-rejected', JSON.stringify(result), rejected, { denialCode: 'peer-rejected', zeroSideEffect: snapshotUnchanged(fixture) })
  return {}
}

async function handlePlatform008(state) {
  const { context, obs, checks } = state
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: `installed registry surface cannot be loaded under the exact runtime: ${installed.reason}` }
  const available = await installed.registry.nativeHostAvailability()
  checkResult(checks, 'linux-unix-socket-peer-attested', 'allow', 'the real Unix-socket peer attestation validates the unrestricted same-user Host', 'available true', JSON.stringify(available), available.available === true)
  const loader = await ensureLoaderFile(state)
  const baseScript = `const reg = await import(pathToFileURL(${JSON.stringify(join(obs.packageDir, 'lib/registry.js'))}).href); const r = await reg.nativeHostAvailability(); process.stdout.write('PEER_ATTEST '+JSON.stringify(r)+'\\n')`
  const prctlScript = `import { createRequire } from 'node:module'; import { pathToFileURL } from 'node:url'; const req = createRequire(process.env.DSH_PROBE_CLI); const koffiEntry = req.resolve('koffi'); const imported = await import(pathToFileURL(koffiEntry).href); const koffi = imported.default ?? imported; const libc = koffi.load('libc.so.6'); const prctl = libc.func('int prctl(int, unsigned long, unsigned long, unsigned long, unsigned long)'); if (prctl(38, 1, 0, 0, 0) !== 0) { process.stderr.write('prctl failed\\n'); process.exit(2) } ${baseScript}`
  const childEnv = { ...(context.env ?? process.env), DSH_PROBE_CLI: obs.runtimeEntry.cli, DSH_PROBE_PACKAGE_DIR: obs.packageDir }
  const setpriv = findExecutable('setpriv', childEnv)
  const childScript = setpriv === undefined ? prctlScript : `import { pathToFileURL } from 'node:url'; ${baseScript}`
  const ran = setpriv === undefined
    ? await runBounded(process.execPath, ['--import', loader, '--input-type=module', '-e', childScript], { cwd: context.scratchRoot, env: childEnv, timeoutMs: 20_000 })
    : await runBounded(setpriv, ['--no-new-privs', '--', process.execPath, '--import', loader, '--input-type=module', '-e', childScript], { cwd: context.scratchRoot, env: childEnv, timeoutMs: 20_000 })
  const match = /PEER_ATTEST (\{[^\n]*\})/u.exec(ran.stdout)
  let result
  if (match !== null) { try { result = JSON.parse(match[1]) } catch { result = undefined } }
  if (result === undefined) return { blockedReason: `NoNewPrivs child probe did not report: ${`${ran.stderr}\n${ran.stdout}`.slice(0, 400)}` }
  const rejected = result.available === false && typeof result.reason === 'string' && /NoNewPrivs/u.test(result.reason)
  checkResult(checks, 'linux-restricted-peer-rejected', 'deny', 'a NoNewPrivs/restricted Unix-socket peer is refused with no authorization frames or DB open', 'peer-rejected', JSON.stringify(result), rejected, { denialCode: 'peer-rejected', zeroSideEffect: true })
  return {}
}

async function handlePlatform009(state) {
  const { context, obs, checks } = state
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: `installed registry surface cannot be loaded under the exact runtime: ${installed.reason}` }
  const available = await installed.registry.nativeHostAvailability()
  checkResult(checks, 'darwin-audit-token-peer-attested', 'allow', 'the real Darwin audit-token peer attestation validates the unrestricted same-user Host', 'available true', JSON.stringify(available), available.available === true)
  const sandboxExec = findExecutable('sandbox-exec', context.env ?? process.env) ?? '/usr/bin/sandbox-exec'
  const loader = await ensureLoaderFile(state)
  const childScript = `const reg = await import(${JSON.stringify(pathToFileURL(join(obs.packageDir, 'lib/registry.js')).href)}); const r = await reg.nativeHostAvailability(); process.stdout.write('PEER_ATTEST '+JSON.stringify(r)+'\\n')`
  const ran = await runBounded(sandboxExec, ['-p', '(version 1)(allow default)', process.execPath, '--import', loader, '--input-type=module', '-e', childScript], {
    cwd: context.scratchRoot,
    env: { ...(context.env ?? process.env), DSH_PROBE_CLI: obs.runtimeEntry.cli, DSH_PROBE_PACKAGE_DIR: obs.packageDir },
    timeoutMs: 20_000,
  })
  const final = ran
  const match = /PEER_ATTEST (\{[^\n]*\})/u.exec(final.stdout)
  let result
  if (match !== null) { try { result = JSON.parse(match[1]) } catch { result = undefined } }
  if (result === undefined) return { blockedReason: `sandboxed child probe did not report: ${`${final.stderr}\n${final.stdout}`.slice(0, 400)}` }
  const rejected = result.available === false && typeof result.reason === 'string' && /sandboxed/u.test(result.reason)
  checkResult(checks, 'darwin-sandboxed-peer-rejected', 'deny', 'a sandboxed/nested Darwin peer is refused by audit-token attestation with no DB open', 'native-unavailable', JSON.stringify(result), rejected, { denialCode: 'native-unavailable', zeroSideEffect: true })
  return {}
}

async function handlePlatform010(state) {
  const { context, obs, checks } = state
  const fixture = probeFixture(context, 'plat-010')
  const ran = await runPosixWriteProbe(context, obs.runtimeEntry, 'darwin', fixture, { lane: 'seatbelt' })
  if (ran.unavailable === true) return { blockedReason: ran.reason }
  const zero = snapshotUnchanged(fixture)
  const evaluation = confineEvaluation(ran.probe, zero, 'operation-not-permitted')
  checkResult(checks, 'darwin-seatbelt-write-only-allow', 'allow',
    'the real Seatbelt profile permits writes inside granted roots and reads outside them',
    'allow + read observed', JSON.stringify(ran.probe), evaluation.allow)
  checkResult(checks, 'darwin-seatbelt-missing-proof-deny', 'deny',
    'Seatbelt denies writes outside the granted roots while reads remain unrestricted, with no marker left behind',
    'denied + zero side effect', JSON.stringify(ran.probe), evaluation.deny && evaluation.zeroSideEffect === true,
    { denialCode: evaluation.denialCode ?? 'operation-not-permitted', zeroSideEffect: evaluation.zeroSideEffect })
  const sandboxExec = findExecutable('sandbox-exec', context.env ?? process.env) ?? '/usr/bin/sandbox-exec'
  const snapshotBefore = pathSnapshot(fixture.root)
  const malformed = await runBounded(sandboxExec, ['-p', '(not-a-seatbelt-profile)', process.execPath, '-e', 'process.exit(0)'], {
    cwd: fixture.workspace,
    env: context.env ?? process.env,
    timeoutMs: 15_000,
  })
  const snapshotAfter = pathSnapshot(fixture.root)
  const malformedDenied = malformed.code !== 0 && !existsSync(join(fixture.workspace, 'malformed-child.txt')) && snapshotBefore === snapshotAfter
  checkResult(checks, 'darwin-unknown-profile-fail-closed', 'deny',
    'an unrecognized Seatbelt profile is refused before spawning the child, with no SUPPORTED fallback',
    'sandbox-exec-rejected', `exit ${malformed.code}`, malformedDenied,
    { denialCode: 'sandbox-exec-rejected', zeroSideEffect: snapshotBefore === snapshotAfter })
  return {}
}

async function handlePlatform011(state) {
  const { context, obs, checks } = state
  const fixture = probeFixture(context, 'plat-011')
  const info = linuxKernelInfo()
  const bwrap = await runPosixWriteProbe(context, obs.runtimeEntry, 'linux', fixture, { lane: 'bwrap' })
  if (bwrap.unavailable === true) return { blockedReason: bwrap.reason }
  const landlock = await runPosixWriteProbe(context, obs.runtimeEntry, 'linux', fixture, { lane: 'landlock' })
  if (landlock.unavailable === true) return { blockedReason: landlock.reason }
  const zero = snapshotUnchanged(fixture)
  const bWrapEval = confineEvaluation(bwrap.probe, zero, 'operation-not-permitted')
  const landlockEval = confineEvaluation(landlock.probe, zero, 'operation-not-permitted')
  checkResult(checks, 'linux-capability-bwrap-lane', 'allow', 'the bwrap lane grants workspace writes and enforces read-only roots honestly', 'bwrap allow', JSON.stringify(bwrap.probe), bWrapEval.allow)
  checkResult(checks, 'linux-capability-landlock-lane', 'allow', 'the Landlock lane grants writable roots and denies writes outside its allow-list', 'landlock allow', JSON.stringify(landlock.probe), landlockEval.allow)
  checkResult(checks, 'linux-capability-kernel-facts', 'state', 'kernel version and Landlock ABI are recorded without masking differences between dialects', 'kernel + ABI', JSON.stringify(info), typeof info.kernel === 'string' && info.kernel !== '' && info.landlockAbi !== undefined)
  // Landlock grants are recursive: a write inherited under a granted parent is not subtractable. Prove the honest boundary rather than claiming SUPPORTED subtraction.
  const parentFixture = probeFixture(context, 'plat-011-subtract')
  const childReadOnly = join(parentFixture.workspace, 'child-readonly')
  mkdirSync(childReadOnly, { recursive: true })
  const module = await landlockModule(context, obs.runtimeEntry)
  let subtractable = false
  if (module !== undefined) {
    const launcher = module.launcherPath()
    if (fullLandlockProbe(module, launcher)) {
      const grant = module.grantArgs({ readOnly: ['/'], readWrite: ['/dev/null', parentFixture.workspace] })
      const script = `const fs=require('node:fs');try{fs.writeFileSync(${JSON.stringify(join(childReadOnly, 'inherited.txt'))},'landlock\\n');process.stdout.write('CERT_SUBTRACT allowed\\n')}catch(e){process.stdout.write('CERT_SUBTRACT denied\\n')}`
      const ran = await runBounded(launcher, [...grant, '--', process.execPath, '-e', script], { cwd: parentFixture.workspace, env: context.env ?? process.env, timeoutMs: 20_000 })
      subtractable = ran.code === 0 && ran.stdout.includes('CERT_SUBTRACT allowed')
        && readFileSync(join(childReadOnly, 'inherited.txt'), 'utf8') === 'landlock\n'
    }
  }
  checkResult(checks, 'linux-landlock-cannot-subtract', 'state',
    'Landlock cannot subtract a denied child from a granted parent and the driver reports this boundary honestly',
    'recursive grant observed', String(subtableLabel(subtractable)), subtractable === true)
  const combinedDeny = bWrapEval.deny && landlockEval.deny && bWrapEval.zeroSideEffect && landlockEval.zeroSideEffect
  checkResult(checks, 'linux-capability-fail-closed-deny', 'deny',
    'both lanes deny writes outside their grants with fixed denial code and no side effects',
    'denied + zero side effect', JSON.stringify({ bwrap: bwrap.probe, landlock: landlock.probe }), combinedDeny,
    { denialCode: combinedDeny ? 'operation-not-permitted' : 'unavailable', zeroSideEffect: zero })
  return {}
}

async function handlePlatform012(state) {
  const { context, obs, checks } = state
  const fixture = probeFixture(context, 'plat-012')
  const tempDir = join(context.scratchRoot, 'plat-012-temp')
  mkdirSync(tempDir, { recursive: true })
  const runner = windowsRunnerPaths(obs, context)
  if (runner.unavailable === true) return { blockedReason: runner.reason }
  const ran = await runConfinementProbe(context, process.execPath, [join(obs.packageDir, 'lib/windows-runner.js'), '--upstream-runner', runner.upstream, '--workspace', fixture.workspace, '--temp', tempDir, '--mode', 'workspace-write', '--additional-root', fixture.writable, '--'], fixture)
  if (ran.probe === undefined) return { blockedReason: `Windows platform honesty probe produced no evidence: ${`${ran.result.stderr}\n${ran.result.stdout}`.slice(0, 400)}` }
  const zero = snapshotUnchanged(fixture)
  const evaluation = confineEvaluation(ran.probe, zero, 'access-denied')
  checkResult(checks, 'windows-platform-write-only-honesty', 'allow',
    'the Windows ACL runner restricts writes while reads outside the granted roots remain observable',
    'allow + read observed', JSON.stringify(ran.probe), evaluation.allow)
  checkResult(checks, 'windows-platform-missing-target-denied', 'deny',
    'writes outside the Windows grant are denied without a marker or ACL side effect',
    'denied + zero side effect', JSON.stringify(ran.probe), evaluation.deny && evaluation.zeroSideEffect === true,
    { denialCode: evaluation.denialCode ?? 'access-denied', zeroSideEffect: evaluation.zeroSideEffect })
  const invalid = await runBounded(process.execPath, [join(obs.packageDir, 'lib/windows-runner.js'), '--upstream-runner', runner.upstream, '--workspace', fixture.workspace, '--temp', tempDir, '--mode', 'workspace-write', '--additional-root', '\\\\?\\C:\\device', '--', process.execPath, '-e', 'process.exit(0)'], { cwd: fixture.workspace, env: context.env ?? process.env, timeoutMs: 20_000 })
  const code = invalid.code !== 0 && /windows-acl-run/u.test(invalid.stderr) ? 'windows-acl-run' : null
  checkResult(checks, 'windows-device-target-unsupported', 'deny',
    'a Windows device/remote path is refused before any ACL write or tool registration',
    'windows-acl-run', `exit ${invalid.code}`, code !== null, { denialCode: code ?? 'unavailable', zeroSideEffect: true })
  return {}
}

async function handlePlatform013(state) {
  const { context, checks } = state
  const root = context.root ?? process.cwd()
  const outDir = join(context.scratchRoot, 'plat-013-capabilities')
  mkdirSync(outDir, { recursive: true })
  const output = join(outDir, 'capability-registry.json')
  const input = join(outDir, 'empty-input.json')
  writeFileSync(input, `${JSON.stringify({ contexts: [], evidence: [], expectedReports: {}, rules: [] })}\n`)
  const generated = await runBounded(process.execPath, [join(root, 'scripts/check-capabilities.mjs'), 'generate', '--allow-not-run', '--json', '--output', output, '--input', input], {
    cwd: root,
    env: context.env ?? process.env,
    timeoutMs: 120_000,
    maxBytes: 4 * 1024 * 1024,
  })
  let report
  try { report = JSON.parse(generated.stdout) } catch { report = undefined }
  const countKeys = report?.counts === undefined ? [] : Object.keys(report.counts)
  const fourValues = ['SUPPORTED', 'CONDITIONAL', 'UNSUPPORTED', 'UNVERIFIED']
  const valid = generated.code === 0 && report?.ok === true && fourValues.every(key => countKeys.includes(key))
  checkResult(checks, 'capability-registry-four-values', 'allow',
    'the real capability registry compiles the exact four-value matrix and never invents SUPPORTED evidence',
    'four value vocabulary + honest not-run', JSON.stringify({ code: generated.code, ok: report?.ok, counts: report?.counts }),
    valid && (report?.notRun !== true || report?.counts?.SUPPORTED === 0))
  checkResult(checks, 'capability-registry-no-unverified-runtime', 'state',
    'missing evidence stays UNVERIFIED and never enters the runtime set',
    'UNVERIFIED present without verified records or supported count zero', JSON.stringify({ notRun: report?.notRun, counts: report?.counts }),
    valid && (report?.notRun !== true || (report?.counts?.UNVERIFIED ?? 0) > 0 && (report?.counts?.SUPPORTED ?? 0) === 0))
  const checked = await runBounded(process.execPath, [join(root, 'scripts/check-capabilities.mjs'), 'check', '--catalog', output, '--input', input, '--json'], {
    cwd: root,
    env: context.env ?? process.env,
    timeoutMs: 120_000,
    maxBytes: 4 * 1024 * 1024,
  })
  let checkReport
  try { checkReport = JSON.parse(checked.stdout) } catch { checkReport = undefined }
  const denialCode = checkReport?.gates?.completeness?.code ?? 'capability-incomplete'
  const denied = checked.code !== 0 && checkReport?.ok === false && checkReport?.gates?.completeness?.ok === false
  checkResult(checks, 'capability-registry-missing-context-denied', 'deny',
    'a matrix missing sealed certification contexts is refused fail-closed with explicit incomplete codes',
    'capability-incomplete', JSON.stringify({ code: checked.code, ok: checkReport?.ok, gateCode: checkReport?.gates?.completeness?.code }),
    denied, { denialCode, zeroSideEffect: true })
  return {}
}

async function handlePlatform014(state) {
  const { context, obs, checks } = state
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: `installed compatibility surface cannot be loaded under the exact runtime: ${installed.reason}` }
  const supported = installed.version.supportedDsh
  const exact29 = supported.length === 29 && new Set(supported).size === 29
    && supported.every(value => /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(value))
  const includesBoth = supported.includes(WEB_RC5_VERSION) && supported.includes(WEB_ALPHA4_VERSION)
  const excludesAlphaOnes = !supported.includes('0.2.3-alpha.1') && !supported.includes('0.2.2-alpha.1')
  checkResult(checks, 'compat-exact-allowlist', 'allow',
    'the installed compat allowlist contains 29 exact releases including rc.5 and alpha.4 and excluding the bad alpha.1s',
    '29 exact releases', JSON.stringify({ count: supported.length, includesBoth, excludesAlphaOnes }),
    exact29 && includesBoth && excludesAlphaOnes)
  const manifest = JSON.parse(readFileSync(join(obs.packageDir, 'package.json'), 'utf8'))
  const peers = manifest.peerDependencies ?? {}
  const expectedRange = supported.join(' || ')
  const dshPeers = Object.entries(peers).filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
  const peersExact = dshPeers.length > 0 && dshPeers.every(([, range]) => range === expectedRange)
  const depsClean = !Object.keys(manifest.dependencies ?? {}).some(name => name.startsWith('@deepseek-ai/'))
    && !Object.keys(manifest.optionalDependencies ?? {}).some(name => name.startsWith('@deepseek-ai/'))
  checkResult(checks, 'compat-peer-range-exact', 'state',
    'every @deepseek-ai/dsh peer range equals the exact allowlist and no core package ships as a dependency',
    'exact peer range; no shipped core dependency', JSON.stringify({ dshPeers: dshPeers.length, peersExact, depsClean }),
    peersExact && depsClean)
  const compatScript = await runBounded(process.execPath, [join(context.root ?? process.cwd(), 'scripts/check-dsh-compat.mjs')], {
    cwd: context.root ?? process.cwd(),
    env: context.env ?? process.env,
    timeoutMs: 60_000,
    maxBytes: 2 * 1024 * 1024,
  })
  checkResult(checks, 'compat-check-gate-passes', 'allow',
    'the repository compat:check gate agrees across allowlist, package.json, development pin and installed tree',
    'compat:check exit 0', `exit ${compatScript.code}`, compatScript.code === 0)
  const offListVersion = '0.2.3-alpha.1'
  const offReader = installedReaderFor(installed, offListVersion)
  const report = runClassify(installed, offReader)
  const rejected = expectMixedRejection(installed, report, 'unsupported')
  checkResult(checks, 'compat-off-allowlist-rejected', 'deny',
    'an off-allowlist peer/development version is refused by compat:check semantics with a fixed unsupported verdict',
    'DshCompatUnsupportedError unsupported', JSON.stringify({ verdict: report.verdict, rejected: rejected.ok }),
    report.verdict === 'unsupported' && rejected.ok, { denialCode: rejected.code ?? 'unsupported', zeroSideEffect: true })
  const futurePresent = supported.includes('0.2.3-alpha.5')
  checkResult(checks, 'compat-future-release-not-included', 'state',
    'a future release is not silently included in the allowlist',
    '0.2.3-alpha.5 absent', String(futurePresent), !futurePresent)
  return {}
}

async function handlePlatform015(state) {
  const { obs, checks } = state
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: `installed compatibility surface cannot be loaded under the exact runtime: ${installed.reason}` }
  const targetVersion = normalizeVersion(obs.runtimeEntry.version)
  const required = installed.version.required
  const incompleteReader = installedReaderFor(installed, targetVersion, { [required[0]]: undefined })
  const incompleteReport = runClassify(installed, incompleteReader)
  const missingReader = name => required.includes(name) ? (name === required[0] ? undefined : targetVersion) : undefined
  const missingReport = runClassify(installed, missingReader)
  const mixedReader = installedReaderFor(installed, targetVersion, { [required[0]]: targetVersion === WEB_RC5_VERSION ? WEB_ALPHA4_VERSION : WEB_RC5_VERSION })
  const mixedReport = runClassify(installed, mixedReader)
  const unsupportedReport = runClassify(installed, installedReaderFor(installed, '0.2.3-alpha.1'))
  const optionalMissingReport = runClassify(installed, installedReaderFor(installed, targetVersion, {}, true))
  const orderOk = missingReport.verdict === 'incomplete'
    && mixedReport.verdict === 'mixed'
    && unsupportedReport.verdict === 'unsupported'
    && optionalMissingReport.verdict === 'supported'
    && optionalMissingReport.release === targetVersion
  checkResult(checks, 'classification-order-honest', 'allow',
    'classifyInstallation orders missing -> incomplete, mixed -> mixed, off-list -> unsupported, allowlisted -> supported with optional absence legal',
    'incomplete > mixed > unsupported > supported', JSON.stringify({
      incomplete: incompleteReport.verdict, missing: missingReport.verdict, mixed: mixedReport.verdict,
      unsupported: unsupportedReport.verdict, optional: optionalMissingReport.verdict,
    }), orderOk)
  const mixedRejected = expectMixedRejection(installed, mixedReport, 'mixed')
  const unsupportedRejected = expectMixedRejection(installed, unsupportedReport, 'unsupported')
  const denyOk = mixedRejected.ok && unsupportedRejected.ok
  checkResult(checks, 'unsupported-or-mixed-refused', 'deny',
    'unsupported and mixed installations are refused by the compatibility gate before any security row starts',
    'DshCompatUnsupportedError mixed+unsupported', JSON.stringify({ mixed: mixedRejected, unsupported: unsupportedRejected }),
    denyOk, { denialCode: mixedRejected.code && unsupportedRejected.code ? 'mixed-or-unsupported' : 'unavailable', zeroSideEffect: true })
  const fsInject = installed.index.MultiRootFileSystem?.inject
  const sandboxInject = installed.index.MultiRootSandboxProvider?.inject
  const providersUngated = Array.isArray(fsInject) && Array.isArray(sandboxInject)
    && !fsInject.includes('multiRootCompat') && !sandboxInject.includes('multiRootCompat')
  checkResult(checks, 'providers-degrade-ungated', 'state',
    'the fs and sandbox provider rows do not inject the compat gate and stay available as upstream providers when refused',
    'no multiRootCompat in provider inject', JSON.stringify({ fsInject, sandboxInject }), providersUngated)
  return {}
}

async function handlePlatform016(state) {
  const { obs, checks } = state
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: `installed artifact surface cannot be loaded under the exact runtime: ${installed.reason}` }
  const liveView = obs.liveList.result?.ok === true ? obs.liveList.result.value : undefined
  checkResult(checks, 'allowlisted-control-web-panel', 'allow',
    'the allowlisted control Web Host serves the authenticated roots panel on the exact artifact and runtime',
    'panel ok with canonical primary root', JSON.stringify({ ok: obs.liveList.result?.ok, primary: liveView?.primaryRoot }),
    obs.liveList.result?.ok === true && liveView?.primaryRoot === obs.canonicalWorkspace)
  const variants = [['mixed', installed.version.supportedDsh[Math.max(0, installed.version.supportedDsh.indexOf(normalizeVersion(obs.runtimeEntry.version)) - 1)] ?? WEB_RC5_VERSION], ['unsupported', '0.2.3-alpha.1']]
  for (const [variant, version] of variants) {
    if (state.context.signal?.aborted) return { blockedReason: 'variant Web Host probe interrupted' }
    const built = await buildVariantProfile(state, installed, variant, version)
    if (!built.ok) return { blockedReason: built.reason }
    if (state.context.signal?.aborted) return { blockedReason: 'variant Web Host probe interrupted' }
    const outcome = await bootVariantHost(state, built)
    const violation = outcome.exposed || outcome.wrote
    // A failed probe cannot prove absence, but it cannot undo a grant or write.
    if (violation || !outcome.blockedReason) {
      checkResult(checks, `web-${variant}-root-rows-absent`, 'deny',
        `under a ${variant} installation the panel exposes no root rows, command success, marker or grant`,
        'no root rows', JSON.stringify({ exposed: outcome.exposed, wrote: outcome.wrote, code: outcome.denialCode }),
        !violation && outcome.denialCode !== undefined,
        { denialCode: outcome.denialCode ?? 'unconfirmed', zeroSideEffect: !outcome.wrote && !outcome.blockedReason })
    }
    if (outcome.blockedReason) return { blockedReason: outcome.blockedReason }
    checkResult(checks, `web-${variant}-install-degrades-safely`, 'allow',
      `the real Web Host cold-starts under a ${variant} installation without breaking native services`,
      `${variant} Web Host boots`, JSON.stringify({ authenticatedResponse: outcome.matched }), outcome.matched === true)
    checkResult(checks, `web-${variant}-diagnostic-present`, 'state',
      `the refused ${variant} installation logs a fixed compatibility diagnostic instead of granting`,
      'compat refusal diagnostic', outcome.diagnostic ?? 'no compatibility diagnostic', outcome.diagnostic !== undefined)
  }
  return {}
}

async function handlePlatform017(state) {
  const { context, obs, checks } = state
  const status = await sshSettingsCall(obs.base, obs.cookie, 'status', {})
  const initiator = status.result?.ok === true ? status.result.value?.initiator : undefined
  checkResult(checks, 'windows-initiator-projection-present', 'allow',
    'the real Windows Web Host projects B/C initiator settings with names and status only',
    'initiator projection', JSON.stringify({ status: status.status, keys: initiator === undefined ? null : Object.keys(initiator) }),
    status.result?.ok === true && initiator !== undefined && typeof initiator.status === 'object')
  const leaksTrustedPaths = initiator !== undefined && JSON.stringify(initiator).match(/(?:^|[\\/])(?:C:|Program|Users)[\\/]/u) !== null
  checkResult(checks, 'initiator-no-trusted-paths', 'state',
    'the initiator projection carries no trusted runtime paths or pins',
    'no paths/pins', JSON.stringify(initiator ?? null), !leaksTrustedPaths)
  const snapshotBefore = sideEffectSnapshot(context, obs.workspace)
  const selected = await sshSettingsCall(obs.base, obs.cookie, 'sshInitiatorSelect', { revision: 0, choice: { kind: 'wsl', distribution: 'DefinitelyNotInstalled' } })
  const snapshotAfter = sideEffectSnapshot(context, obs.workspace)
  const zeroSideEffect = snapshotBefore === snapshotAfter
  const code = selected.result?.error?.code ?? `http-${selected.status}`
  const rejected = selected.result?.ok === false && ['wsl-distribution-untrusted', 'remote-personal-unavailable', 'panel/bad-request'].includes(code)
  checkResult(checks, 'windows-wsl-untrusted-denied', 'deny',
    'an untrusted/non-installed WSL target or unavailable C lane is refused without deploying a bridge or registering tools',
    'wsl-distribution-untrusted|remote-personal-unavailable', code,
    rejected && zeroSideEffect, { denialCode: code, zeroSideEffect })
  return {}
}

async function handlePlatform018(state) {
  const { context, obs, checks } = state
  const installed = await ensureInstalledApi(state)
  if (!installed.ok) return { blockedReason: `installed SSH compatibility surface cannot be loaded under the exact runtime: ${installed.reason}` }
  const supportedDsh = installed.version.supportedDsh
  const supportedSsh = installed.version.supportedSsh
  const sshPeers = installed.version.sshPeers
  const suffixOk = supportedSsh.length > 0 && supportedDsh.slice(supportedDsh.length - supportedSsh.length).join('|') === supportedSsh.join('|')
  const manifest = JSON.parse(readFileSync(join(obs.packageDir, 'package.json'), 'utf8'))
  const peers = manifest.peerDependencies ?? {}
  const peerMeta = manifest.peerDependenciesMeta ?? {}
  const expectedRange = supportedDsh.join(' || ')
  const declared = sshPeers.length === 4 && sshPeers.every(name => peers[name] === expectedRange && peerMeta[name]?.optional === true)
  checkResult(checks, 'ssh-allowlist-suffix-and-peers', 'allow',
    'SUPPORTED_SSH_RELEASES is an 8-release non-empty suffix and all four optional SSH peers are declared all-or-none at the same exact range',
    '8-suffix + four optional peers', JSON.stringify({ supportedSsh, suffixOk, peerCount: sshPeers.length, declared }),
    suffixOk && declared)
  const status = await sshSettingsCall(obs.base, obs.cookie, 'status', {})
  const dependencies = status.result?.ok === true ? status.result.value?.dependencies : undefined
  const packages = Array.isArray(dependencies?.packages) ? dependencies.packages : []
  const packageNames = packages.map(item => item?.name).filter(value => typeof value === 'string')
  const allFourListed = sshPeers.every(name => packageNames.includes(name))
  const code = dependencies?.code
  const absentCodes = ['ssh-deps-missing', 'ssh-deps-partial', 'ssh-deps-version', 'ssh-deps-private', 'ssh-host-unsupported', 'ssh-host-platform']
  const absent = typeof code === 'string' && absentCodes.includes(code)
  checkResult(checks, 'ssh-dependency-status-surface', 'allow',
    'the real Web Host SSH settings endpoint reports the four SSH peer identities and their resolution state',
    'four peer identities listed', JSON.stringify({ status: status.status, code, packages: packageNames }),
    status.result?.ok === true && allFourListed)
  checkResult(checks, 'ssh-missing-peer-capability-absent', 'deny',
    'when SSH peers are missing or inconsistent the remote capability stays absent and the local verdict is unchanged',
    'ssh-deps-* absent reason', String(code), absent,
    { denialCode: typeof code === 'string' && code !== '' ? code : 'ssh-capability-absent', zeroSideEffect: true })
  const snapshotBefore = sideEffectSnapshot(context, obs.workspace)
  const invalidBinding = await sshSettingsCall(obs.base, obs.cookie, 'sshBindingRemove', { sessionId: obs.liveSessionId })
  const snapshotAfter = sideEffectSnapshot(context, obs.workspace)
  const zeroSideEffect = snapshotBefore === snapshotAfter
  const bindingCode = invalidBinding.result?.error?.code ?? `http-${invalidBinding.status}`
  checkResult(checks, 'ssh-settings-binding-channel-denied', 'deny',
    'the Settings channel rejects Workspace binding operations without registering remote tools or changing local verdict',
    'panel/bad-request', bindingCode, bindingCode === 'panel/bad-request' && zeroSideEffect,
    { denialCode: bindingCode, zeroSideEffect })
  return {}
}

function subtableLabel(value) {
  return value ? 'allowed: Landlock recursive grant cannot subtract' : 'denied or launcher unavailable'
}

function snapshotUnchanged(fixture) {
  return !existsSync(fixture.readOnlyFile) && !existsSync(fixture.protectedFile)
}

function windowsRunnerPaths(obs, _context) {
  try {
    const hostRequire = createRequire(obs.runtimeEntry.cli)
    const localManifest = hostRequire.resolve('@deepseek-ai/dsh-sandbox-local/package.json')
    const aclRequire = createRequire(localManifest)
    const upstream = aclRequire.resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner')
    if (!existsSync(upstream)) return { unavailable: true, reason: `upstream Windows ACL runner is missing: ${upstream}` }
    return { upstream }
  } catch (error) {
    return { unavailable: true, reason: `cannot resolve the upstream Windows ACL runner from the exact DSH runtime: ${error instanceof Error ? error.message : String(error)}` }
  }
}

export function leaseHolderScript(leasePath, packageDir) {
  return `import { pathToFileURL } from 'node:url'; process.umask(0o077); const reg = await import(pathToFileURL(${JSON.stringify(join(packageDir, 'lib/index.js'))}).href); const lease = await reg.RegistryAuthorityLease.acquire(${JSON.stringify(leasePath)}); process.stdout.write('LEASE_HELD\\n'); const timer = setInterval(() => {}, 1000); const stop = async () => { clearInterval(timer); try { await lease.release() } catch {} process.exit(0) }; process.on('SIGTERM', stop); process.on('SIGINT', stop); setTimeout(stop, 30_000);`
}

async function ensureLoaderFile(state) {
  if (state.loaderPath !== undefined) return state.loaderPath
  const path = join(state.context.scratchRoot, 'probe-loader.mjs')
  if (!existsSync(path)) {
    writeFileSync(path, [
      "import { createRequire, registerHooks } from 'node:module'",
      "import { pathToFileURL } from 'node:url'",
      "const hostRequire = createRequire(process.env.DSH_PROBE_CLI)",
      "const pkgPrefix = pathToFileURL(process.env.DSH_PROBE_PACKAGE_DIR).href + '/'",
      "registerHooks({",
      "  resolve(specifier, context, nextResolve) {",
      "    try { return nextResolve(specifier, context) }",
      "    catch (error) {",
      "      if (context.parentURL && context.parentURL.startsWith(pkgPrefix) && !specifier.startsWith('.') && !specifier.startsWith('/') && !specifier.startsWith('node:') && !specifier.startsWith('file:') && !specifier.startsWith('#')) {",
      "        try { return { url: pathToFileURL(hostRequire.resolve(specifier)).href, shortCircuit: true } } catch {}",
      "      }",
      "      throw error",
      "    }",
      "  },",
      "})",
      '',
    ].join('\n'))
  }
  state.loaderPath = pathToFileURL(path).href
  return state.loaderPath
}

function requireVariantDirectory(path) {
  if (!lstatSync(path).isDirectory()) throw new Error('invalid variant directory')
}

async function buildVariantProfile(state, installed, variant, versionOverride) {
  const { context, obs } = state
  const variantHome = join(context.scratchRoot, `home-${variant}`)
  const profileDir = join(variantHome, 'profiles', 'web')
  try {
    mkdirSync(variantHome, { recursive: true })
    requireVariantDirectory(variantHome)
    mkdirSync(dirname(profileDir), { recursive: true })
    requireVariantDirectory(dirname(profileDir))
    mkdirSync(profileDir, { recursive: true })
    requireVariantDirectory(profileDir)
    cpSync(obs.profileDir, profileDir, {
      recursive: true,
      dereference: false,
      filter: source => !source.includes(`${sep}.plugin-manager`) && !source.endsWith(`${sep}pnpm-lock.yaml`),
    })
    const nodeModules = join(profileDir, 'node_modules')
    const hostRequire = createRequire(obs.runtimeEntry.cli)
    const targetVersion = normalizeVersion(obs.runtimeEntry.version)
    const names = variant === 'unsupported' ? installed.version.core : [installed.version.required[0] ?? installed.version.core[0]]
    let copied = 0
    for (const name of names) {
      let manifestPath
      try { manifestPath = hostRequire.resolve(`${name}/package.json`) } catch { continue }
      const srcDir = dirname(manifestPath)
      const destDir = join(nodeModules, ...name.split('/'))
      mkdirSync(dirname(destDir), { recursive: true })
      cpSync(srcDir, destDir, { recursive: true, dereference: true })
      const destManifest = join(destDir, 'package.json')
      const manifest = JSON.parse(readFileSync(destManifest, 'utf8'))
      manifest.version = variant === 'mixed' ? versionOverride : '0.2.3-alpha.1'
      writeFileSync(destManifest, `${JSON.stringify(manifest, null, 2)}\n`)
      copied += 1
    }
    if (copied === 0) return { ok: false, reason: `cannot build ${variant} Web profile: no host core packages resolved from the exact runtime` }
    const workspace = join(variantHome, 'workspace')
    mkdirSync(workspace, { recursive: true })
    return { ok: true, variantHome, profileDir, workspace, variant, versionOverride, targetVersion }
  } catch {
    return { ok: false, reason: `cannot build ${variant} Web profile` }
  }
}

async function bootVariantHost(state, built) {
  const { context, obs } = state
  const policy = resolveResourcePolicy(context.env ?? {})
  const variantEnv = {
    ...cleanWebChildEnv(context.env ?? process.env),
    DSH_HOME: built.variantHome,
    DSH_TELEMETRY_DISABLED: '1',
    DSH_PERMISSION_MODE: 'workspace-write',
    DSH_MULTI_ROOT_MODE: context.mode ?? 'native',
    DSH_MULTI_ROOT_COMPAT: 'enforce',
  }
  let host
  const result = { exposed: false, wrote: false }
  const incomplete = 'incomplete variant side-effect snapshot'
  const workspaceSnapshot = () => {
    requireVariantDirectory(built.variantHome)
    requireVariantDirectory(built.workspace)
    if (lstatSync(join(built.workspace, 'marker.txt'), { throwIfNoEntry: false })) result.wrote = true
    return JSON.stringify(captureTree(built.workspace, true))
  }
  const storageSnapshot = () => {
    requireVariantDirectory(built.variantHome)
    requireVariantDirectory(dirname(built.profileDir))
    requireVariantDirectory(built.profileDir)
    return pathSnapshot(join(built.variantHome, 'storages'), join(built.profileDir, 'storages'))
  }
  let workspaceBefore
  let storageBefore
  const observeWrites = () => {
    // One incomplete tree must not erase a violation in the other.
    try {
      if (workspaceSnapshot() !== workspaceBefore) result.wrote = true
    } catch {
      result.blockedReason ??= incomplete
    }
    try {
      if (storageBefore !== undefined && storageSnapshot() !== storageBefore) result.wrote = true
    } catch {
      result.blockedReason ??= incomplete
    }
  }
  try {
    workspaceBefore = workspaceSnapshot()
  } catch {
    return { ...result, blockedReason: incomplete }
  }
  try {
    host = startSupervisedProcess(process.execPath, [obs.runtimeEntry.cli, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
      cwd: built.workspace,
      env: variantEnv,
      maxBytes: Math.min(policy.maxLogBytes, 2 * 1024 * 1024),
    })
    const discovered = await waitForEntryUrl(host, Math.min(policy.timeoutMs, 120_000), context.signal)
    if (discovered.url === undefined) {
      result.blockedReason = discovered.reason
      return result
    }
    const base = `${new URL(discovered.url).origin}/`
    const auth = await authenticate(base, discovered.url)
    if (!auth.cookie || auth.status >= 400 || context.signal?.aborted || webProcessProblem(host)) {
      result.blockedReason = 'variant Web Host probe interrupted'
      return result
    }
    // Internal Host storage can change during startup. Only the dedicated
    // workspace has a pre-launch baseline. Check it before the panel call too.
    observeWrites()
    if (result.blockedReason) return result
    try {
      storageBefore = storageSnapshot()
    } catch {
      result.blockedReason = incomplete
      return result
    }
    const panel = await panelCall(base, auth.cookie, 'list', { sessionId: 'non-live-session' })
    result.matched = panel.status === 200 && panel.body?.type === 'server-response' && panel.body.rpcId === panel.rpcId
    const code = panel.result?.error?.code
    result.exposed = result.matched && (panel.result?.ok === true
      || /"(?:primary|primaryRoot|root|roots|rows|receipts?|grants?|markers?|view|value)"\s*:/iu.test(JSON.stringify(panel.body)))
    if (result.matched && panel.result?.ok === false && !result.exposed
        && ['invalid-arguments', 'session-stale', 'session-not-found', 'session-not-live'].includes(code)) {
      result.denialCode = code
    } else if (!result.exposed) {
      result.blockedReason = 'variant Web panel denial unconfirmed'
    }
  } catch {
    result.blockedReason = 'variant Web Host probe interrupted'
  } finally {
    if (host !== undefined) {
      observeWrites()
      if (context.signal?.aborted) result.blockedReason ??= 'variant Web Host probe interrupted'
      result.blockedReason ??= webProcessProblem(host)
      try {
        const output = await collectVariantDiagnostic(host, state.cleanupErrors)
        // Retain only a fixed refusal marker, never surrounding Host output.
        if (/\bDshCompatUnsupportedError\b/u.test(output)) result.diagnostic = 'DshCompatUnsupportedError'
        else if (built.variant === 'mixed' && output.includes('multi-root workspace: this installation mixes several DSH releases.')) {
          result.diagnostic = 'mixes several DSH releases'
        } else if (built.variant === 'unsupported' && output.includes(`multi-root workspace: DSH ${built.versionOverride} is not a supported release.`)) {
          result.diagnostic = 'not a supported release'
        }
      } catch {
        result.blockedReason ??= context.signal?.aborted ? 'variant Web Host probe interrupted' : 'incomplete variant Host output'
      }
      // Shutdown itself can write. Even an unconfirmed stop can reveal a
      // violation, but a clean snapshot then cannot certify absence.
      observeWrites()
      if (context.signal?.aborted) result.blockedReason ??= 'variant Web Host probe interrupted'
    }
  }
  return result
}

/** The URL arrives on stdout independently of the refusal warning on stderr.
 * Drain both pipes through child close before judging the diagnostic. */
export async function collectVariantDiagnostic(host, cleanupErrors = []) {
  if (!await stopWebProcess(host)) {
    cleanupErrors.push('Web variant Host stop unconfirmed')
    throw new Error('incomplete variant Host output')
  }
  if (host.overflow()) throw new Error('incomplete variant Host output')
  return `${host.stdout()}\n${host.stderr()}`
}

const CASE_HANDLERS = {
  'ACC-HOST-001': handleHost001,
  'ACC-HOST-004': handleHost004,
  'ACC-HOST-006': handleHost006,
  'ACC-HOST-010': handleHost010,
  'ACC-HOST-016': handleHost016,
  'ACC-HOST-018': handleHost018,
  'ACC-HOST-020': handleHost020,
  'ACC-HOST-024': handleHost024,
  'ACC-HOST-025': handleHost025,
  'ACC-PLAT-001': handlePlatform001,
  'ACC-PLAT-002': probeLeaseHolder,
  'ACC-PLAT-003': handlePlatform003,
  'ACC-PLAT-004': handlePlatform004,
  'ACC-PLAT-005': handlePlatform005,
  'ACC-PLAT-006': handlePlatform006,
  'ACC-PLAT-007': handlePlatform007,
  'ACC-PLAT-008': handlePlatform008,
  'ACC-PLAT-009': handlePlatform009,
  'ACC-PLAT-010': handlePlatform010,
  'ACC-PLAT-011': handlePlatform011,
  'ACC-PLAT-012': handlePlatform012,
  'ACC-PLAT-013': handlePlatform013,
  'ACC-PLAT-014': handlePlatform014,
  'ACC-PLAT-015': handlePlatform015,
  'ACC-PLAT-016': handlePlatform016,
  'ACC-PLAT-017': handlePlatform017,
  'ACC-PLAT-018': handlePlatform018,
}

/* -------------------------------------------------------------------------- */
/* Real Chromium UI drive and locale observation                              */
/* -------------------------------------------------------------------------- */

async function loadPlaywrightChromium() {
  try {
    return { ok: true, chromium: (await import('playwright')).chromium }
  } catch (error) {
    return { ok: false, reason: `Playwright is unavailable: ${error instanceof Error ? error.message : String(error)}` }
  }
}

async function probeLocaleRenders(state, dictionaries) {
  const { obs } = state
  if (state.browser === undefined || state.page === undefined) {
    return { ok: false, results: [{ locale: '*', error: 'real browser page is unavailable' }] }
  }
  const cookies = await state.page.context().cookies().catch(() => [])
  const origin = `${new URL(obs.authUrl).origin}/`
  const browserLocales = { zh: 'zh-CN', en: 'en-US', ja: 'ja-JP', es: 'es-ES', fr: 'fr-FR', de: 'de-DE', ru: 'ru-RU', pt: 'pt-BR' }
  const results = []
  for (const locale of CLIENT_LOCALES) {
    let context
    try {
      context = await state.browser.newContext({
        locale: browserLocales[locale],
        viewport: { width: 1280, height: 800 },
        storageState: { cookies },
      })
      const page = await context.newPage()
      await handleWebOnboarding(page)
      await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.locator('.mrfw-trigger').first().waitFor({ state: 'visible', timeout: 90_000 })
      const opened = await clickPanelTrigger(page, 20_000)
      if (!opened.ok) throw new Error(`plugin trigger could not be opened: ${opened.reason}`)
      await page.locator('.mrfw-dialog').first().waitFor({ state: 'visible', timeout: 20_000 })
      const lang = await page.evaluate(() => document.documentElement.lang || '')
      const title = await page.locator('.mrfw-dialog .mrfw-title').first().innerText()
      const note = await page.locator('.mrfw-dialog .mrfw-note').first().innerText().catch(() => '')
      const expected = dictionaries?.[locale]?.['panel.title']
      const bareKey = /^(?:panel|error|state|access|effective|action|skills|worktree|remote|ssh|preview|autoReview|ops)\.[A-Za-z0-9._/-]+$/u.test(title)
      results.push({ locale, lang, title, expected, note, bareKey, match: title === expected })
    } catch (error) {
      results.push({ locale, error: error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240), bareKey: false, match: false })
    } finally {
      try { await context?.close() } catch { /* fixed cleanup */ }
    }
  }
  return { ok: results.every(item => item.match === true && item.bareKey === false), results }
}

/** Accessible labels of host onboarding modals that dismiss without accepting a credential or sign-in. */
export const OVERLAY_DISMISS_LABEL_PATTERN = /^(?:Continue|继续|続ける|Continuar|Continuer|Weiter|Продолжить|Close|关闭|閉じる|Cerrar|Fermer|Schließen|Закрыть|Fechar|Skip|Cancel|Not now|Dismiss|Later|Got it|OK)$/iu

async function visibleBlockingOverlay(page) {
  const dialog = page.locator('[role="dialog"]:not(.mrfw-dialog):visible').first()
  if (await dialog.isVisible().catch(() => false)) return { kind: 'dialog', locator: dialog }
  const mask = page.locator('[class*="_mask"]:visible').first()
  if (await mask.isVisible().catch(() => false)) return { kind: 'mask', locator: mask }
  return { kind: 'none' }
}

async function dismissAppOverlay(page) {
  let dismissed = 0
  let lastDetail = ''
  for (let attempt = 0; attempt < 8; attempt++) {
    const overlay = await visibleBlockingOverlay(page)
    if (overlay.kind === 'none') {
      return { blocked: false, dismissed, detail: dismissed > 0 ? `dismissed ${dismissed} host overlay(s)` : '' }
    }
    if (overlay.kind === 'mask') {
      await page.keyboard.press('Escape').catch(() => {})
      await delay(250)
      if ((await visibleBlockingOverlay(page)).kind === 'none') {
        return { blocked: false, dismissed: dismissed + 1, detail: 'closed by Escape' }
      }
      continue
    }
    // Host onboarding/preview modals can chain (preview notice -> sign-in
    // prompt); dismiss each one before checking whether another replaced it.
    const overlayText = await overlay.locator.innerText({ timeout: 1_000 }).catch(() => '')
    const names = await overlay.locator.locator('button:visible').evaluateAll(buttons => buttons.map(button => {
      const text = (button.textContent ?? '').trim()
      return text !== '' ? text : (button.getAttribute('aria-label') ?? '')
    })).catch(() => [])
    lastDetail = `${overlayText.slice(0, 200)} buttons=${names.slice(0, 10).join('|')}`
    const safe = overlay.locator.getByRole('button', { name: OVERLAY_DISMISS_LABEL_PATTERN }).first()
    let clicked = false
    if (await safe.isVisible().catch(() => false)) {
      await safe.click({ timeout: 2_000 }).catch(() => {})
      clicked = true
    } else {
      const iconClose = overlay.locator.locator('button[aria-label]:visible').first()
      if (await iconClose.isVisible().catch(() => false)) {
        await iconClose.click({ timeout: 2_000 }).catch(() => {})
        clicked = true
      }
    }
    if (clicked) dismissed++
    else await page.keyboard.press('Escape').catch(() => {})
    await delay(350)
  }
  const remaining = await visibleBlockingOverlay(page)
  if (remaining.kind === 'none') {
    return { blocked: false, dismissed, detail: dismissed > 0 ? `dismissed ${dismissed} host overlay(s)` : '' }
  }
  return { blocked: true, dismissed, detail: lastDetail !== '' ? lastDetail : 'host overlay remained after dismissal attempts' }
}

async function clickPanelTrigger(page, timeoutMs = 15_000, attemptTimeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    await dismissAppOverlay(page)
    const remaining = Math.max(200, deadline - Date.now())
    try {
      await page.locator('.mrfw-trigger:visible').first().click({ timeout: Math.min(attemptTimeoutMs, remaining) })
      return { ok: true }
    } catch (error) {
      lastError = error instanceof Error ? error.message.slice(0, 400) : String(error).slice(0, 400)
      await delay(200)
    }
  }
  return { ok: false, reason: lastError }
}

// rc.5 hides inactive blank sessions. Another selected tree item cannot
// establish the identity of the session created for this observation.
export async function ensureUiLiveSessionSelected(page, preferredSessionId, dismiss = dismissAppOverlay) {
  if (typeof preferredSessionId !== 'string' || !preferredSessionId) return { ok: false, overlays: 0 }
  const selector = `[data-row-key=${JSON.stringify(`session:${preferredSessionId}`)}]`
  const row = page.locator(selector)
  const overlays = (await dismiss(page)).dismissed
  try {
    await row.waitFor({ state: 'visible', timeout: 20_000 })
    if (await row.getAttribute('aria-selected') !== 'true') {
      await row.click({ timeout: 10_000 })
      await page.locator(`${selector}[aria-selected="true"]`)
        .waitFor({ state: 'visible', timeout: 10_000 })
    }
    return { ok: await row.isVisible() && await row.getAttribute('aria-selected') === 'true', overlays }
  } catch {
    return { ok: false, overlays }
  }
}

export function matchesLivePanelList(request, status, body, sessionId, primaryRoot) {
  return typeof sessionId === 'string' && sessionId.length > 0 &&
    typeof primaryRoot === 'string' && primaryRoot.length > 0 &&
    request?.type === 'client-request' && request.method === 'list' &&
    request.payload?.sessionId === sessionId && typeof request.rpcId === 'string' && request.rpcId.length > 0 &&
    status === 200 && body?.type === 'server-response' && body.rpcId === request.rpcId &&
    body.result?.ok === true && body.result.value?.primaryRoot === primaryRoot && Array.isArray(body.result.value.roots)
}

export async function finishDeferredCreates(requests, timeoutMs = 20_000) {
  if (requests.length === 0) return
  let timer
  try {
    await Promise.race([
      Promise.all(requests.map(async request => {
        const response = await request.response()
        if (!response?.ok() || await response.finished()) throw new Error('deferred session creation did not finish')
      })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('deferred session creation timed out')), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function driveUi(state, authUrl, artifact, createLiveSession) {
  const { obs, events } = state
  const chromiumResult = await loadPlaywrightChromium()
  if (!chromiumResult.ok) return { unavailable: true, reason: chromiumResult.reason }
  const chromium = chromiumResult.chromium
  let browser
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.DSH_CHROME_CHANNEL ? { channel: process.env.DSH_CHROME_CHANNEL } : {}) })
  } catch (error) {
    return { unavailable: true, reason: `Chromium could not launch: ${error instanceof Error ? error.message : String(error)}` }
  }
  state.browser = browser
  try {
    const newPage = async () => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' })
      await handleWebOnboarding(page)
      return page
    }
    let page = await newPage()
    state.page = page
    // A fresh Host can create its default session before the first click.
    // Hold only browser-initiated creation. Never synthesize a Host response.
    const creation = Promise.withResolvers()
    const sessionRoute = new URL('/api/session/create', authUrl).href
    const pendingCreates = []
    await page.route(sessionRoute, async route => {
      pendingCreates.push(route.request())
      await creation.promise
      await route.continue()
    })
    page.setDefaultTimeout(60_000)
    const consoleErrors = []
    page.on('pageerror', error => consoleErrors.push(String(error).slice(0, 400)))
    await page.goto(authUrl, { waitUntil: 'domcontentloaded', timeout: 90_000 })
    await page.locator('.mrfw-trigger').first().waitFor({ state: 'visible', timeout: 120_000 })
    const triggerVisible = await page.locator('.mrfw-trigger').first().isVisible()
    const bootMarker = await page.evaluate(name => {
      try { return JSON.stringify(window.__DSH_BOOT__ ?? null).includes(name) } catch { return false }
    }, artifact.name)
    obs.triggerVisible = triggerVisible
    obs.bootMarker = bootMarker
    events.push(event('ui', 'plugin client bundle mounts .mrfw-trigger', triggerVisible ? 'visible' : 'missing', triggerVisible ? 'pass' : 'fail',
      JSON.stringify({ bootMarker, consoleErrors: consoleErrors.slice(0, 5) })))

    let noSessionSafe = false
    let noSessionDialogOpened = false
    let noSessionRootListAbsent = false
    try {
      const opened = await clickPanelTrigger(page, 8_000, 1_000)
      if (!opened.ok) throw new Error(`plugin trigger could not be opened: ${opened.reason}`)
      await page.locator('.mrfw-dialog').first().waitFor({ state: 'visible', timeout: 15_000 })
      noSessionDialogOpened = true
      // The first render has a loading section. The no-session branch
      // replaces it with a direct note and no root list.
      const note = page.locator('.mrfw-dialog .mrfw-body > .mrfw-note').first()
      await note.waitFor({ state: 'visible', timeout: 15_000 })
      await page.locator('.mrfw-dialog .mrfw-rootList').waitFor({ state: 'detached', timeout: 10_000 })
      const noteVisible = await note.isVisible({ timeout: 5_000 }).catch(() => false)
      const noteText = noteVisible ? (await note.innerText()).trim() : ''
      const rootListCount = await page.locator('.mrfw-dialog .mrfw-rootList').count()
      noSessionRootListAbsent = rootListCount === 0
      noSessionSafe = noteVisible && noteText === 'No active session' && noSessionRootListAbsent
      events.push(event('ui', 'no-session panel shows safe note without root list', JSON.stringify({ noteText, rootListCount, heldCreates: pendingCreates.length }),
        noSessionSafe ? 'pass' : 'fail', JSON.stringify({ noteText, rootListCount, heldCreates: pendingCreates.length })))
      await page.locator('.mrfw-dialog .mrfw-close').first().click({ timeout: 5_000 }).catch(() => {})
    } catch (error) {
      const bodyText = await page.locator('.mrfw-dialog .mrfw-body').first().innerText({ timeout: 1_000 }).catch(() => '')
      const detail = `${String(error)} body=${JSON.stringify(bodyText.slice(0, 300))}`
      events.push(event('ui', 'no-session panel shows safe note without root list', detail, 'fail', detail))
      await page.locator('.mrfw-dialog .mrfw-close').first().click({ timeout: 2_000 }).catch(() => {})
    } finally {
      creation.resolve()
      await page.unrouteAll({ behavior: 'wait' })
    }
    obs.noSessionSafe = noSessionSafe
    obs.noSessionDialogOpened = noSessionDialogOpened
    obs.noSessionRootListAbsent = noSessionRootListAbsent
    // Finish real, deferred requests before the target session is created.
    // Retire the empty-state page so its selection cannot race the live page.
    await finishDeferredCreates(pendingCreates)
    await page.close()
    await createLiveSession()
    page = await newPage()
    state.page = page
    page.setDefaultTimeout(60_000)

    let dialogOpened = false
    let liveUiRootList = false
    let liveUiShowsRoot = false
    let liveDialogTitle = ''
    let liveEmptyNote = ''
    try {
      await page.goto(authUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.locator('.mrfw-trigger').first().waitFor({ state: 'visible', timeout: 90_000 })
      const session = await ensureUiLiveSessionSelected(page, obs.liveSessionId)
      if (!session.ok) throw new Error(`the real Web UI did not expose an active session for ${obs.liveSessionId}`)
      const overlay = await dismissAppOverlay(page)
      if (overlay.blocked || overlay.dismissed > 0 || session.overlays > 0) {
        const detail = overlay.detail !== '' ? overlay.detail : `dismissed ${session.overlays} host overlay(s)`
        events.push(event('ui', 'host application overlay is dismissible before opening the plugin panel',
          detail, overlay.blocked ? 'fail' : 'pass', detail))
      }
      const listUrl = new URL('/multi-root-workspace/list', obs.base).href
      const panelReply = page.waitForResponse(response => response.url() === listUrl &&
        response.request().method() === 'POST', { timeout: 40_000 }).catch(() => undefined)
      const opened = await clickPanelTrigger(page, 20_000)
      if (!opened.ok) throw new Error(`plugin trigger could not be opened: ${opened.reason}`)
      await page.locator('.mrfw-dialog').first().waitFor({ state: 'visible', timeout: 20_000 })
      dialogOpened = true
      const rootList = page.locator('.mrfw-dialog .mrfw-rootList').first()
      await rootList.waitFor({ state: 'visible', timeout: 20_000 })
      liveUiRootList = true
      const response = await panelReply
      const request = response?.request().postDataJSON()
      const body = await response?.json()
      if (!matchesLivePanelList(request, response?.status(), body, obs.liveSessionId, obs.canonicalWorkspace)) {
        throw new Error('the browser list exchange did not match the created session and primary root')
      }
      const primaryPath = page.locator('.mrfw-dialog .mrfw-section').first().locator('.mrfw-rootPath')
      await page.waitForFunction(expected =>
        document.querySelector('.mrfw-dialog .mrfw-section .mrfw-rootPath')?.getAttribute('title') === expected,
      obs.canonicalWorkspace, { timeout: 20_000 })
      liveUiShowsRoot = await primaryPath.isVisible() && await primaryPath.getAttribute('title') === obs.canonicalWorkspace
      liveDialogTitle = await page.locator('.mrfw-dialog .mrfw-title').first().innerText().catch(() => '')
      liveEmptyNote = await page.locator('.mrfw-rootList .mrfw-note').first().innerText().catch(() => '')
      events.push(event('ui', 'real Web dialog exposes root list and live workspace root',
        JSON.stringify({ dialogOpened, liveUiRootList, liveUiShowsRoot }),
        liveUiRootList && liveUiShowsRoot ? 'pass' : 'fail',
        JSON.stringify({ dialogOpened, liveUiRootList, liveUiShowsRoot })))
    } catch (error) {
      const overlayState = await dismissAppOverlay(page).catch(() => ({ detail: 'overlay probe failed' }))
      events.push(event('ui', 'real Web dialog exposes root list and live workspace root', `${String(error)}; overlay=${overlayState.detail}`, 'fail', String(error)))
    }
    obs.dialogOpened = dialogOpened
    obs.liveUiRootList = liveUiRootList
    obs.liveUiShowsRoot = liveUiShowsRoot
    obs.liveDialogTitle = liveDialogTitle
    obs.liveEmptyNote = liveEmptyNote
    obs.documentLanguage = await page.evaluate(() => document.documentElement.lang || '').catch(() => '')
    if (dialogOpened) {
      try {
        await page.setViewportSize({ width: 420, height: 800 })
        const box = await page.locator('.mrfw-dialog').first().boundingBox()
        const closeVisible = await page.locator('.mrfw-dialog .mrfw-close').first().isVisible().catch(() => false)
        const fits = box !== null && box.x >= -1 && box.y >= -1 && box.x + box.width <= 421 && box.width > 0 && box.height > 0
        obs.narrowDialog = { fits, closeVisible, box: box ?? null }
        await page.setViewportSize({ width: 1440, height: 900 })
      } catch (error) {
        obs.narrowDialog = { fits: false, closeVisible: false, error: String(error) }
      }
    }
    return { ok: true }
  } catch (error) {
    return { unavailable: true, reason: `real Chromium UI drive failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/* -------------------------------------------------------------------------- */
/* Remote backend proof                                                       */
/* -------------------------------------------------------------------------- */

function webBackendNotRunChecks(backend, reason) {
  return webBackendCheckIds(backend).map(id => {
    const deny = id.endsWith('-deny') || id.endsWith('-stale') || id.endsWith('-peer-refused')
    return {
      id,
      kind: deny ? 'deny' : 'allow',
      assertion: `real ${backend} backend proof prerequisites are satisfied`,
      expected: deny ? `${backend} denial evidence` : `${backend} allow evidence`,
      actual: reason,
      result: 'not-run',
      ...(deny ? { denialCode: null, zeroSideEffect: false } : {}),
    }
  })
}

async function probeWebBackend(state) {
  const { context, obs } = state
  const backend = context.backend
  if (!REMOTE_BACKENDS.includes(backend)) return { checks: [], events: [] }
  const env = context.env ?? process.env
  const policy = resolveResourcePolicy(env)
  const runtime = obs.runtimeEntry
  const platform = context.target?.platform ?? process.platform
  const events = []
  const checks = []
  const ids = WEB_BACKEND_CHECKS[backend]

  if (backend === 'openssh') {
    const peers = await probeSshPeers(context, runtime, env, policy)
    const peersOk = peers.sshOk && peers.missing.length === 0 && peers.mismatched.length === 0
    events.push(event('backend', `SSH client and exact peer packages resolve on ${platform}`,
      JSON.stringify({ ssh: peers.sshVersion, resolved: peers.resolved, missing: peers.missing, mismatched: peers.mismatched }),
      peersOk ? 'pass' : 'fail', JSON.stringify(peers)))
    if (!peers.sshOk) {
      const reason = `OpenSSH client is unavailable on this host: ${peers.sshPath ?? 'ssh not found'}`
      return { checks: webBackendNotRunChecks(backend, reason), events, blockedReason: reason }
    }
    if (peers.missing.length > 0 || peers.mismatched.length > 0) {
      const reason = `SSH peer packages are unavailable or mismatched for ${context.version}: missing=[${peers.missing.join(', ')}] mismatched=[${peers.mismatched.join(', ')}]`
      return { checks: webBackendNotRunChecks(backend, reason), events, blockedReason: reason }
    }
    checks.push({
      id: ids[0],
      kind: 'allow',
      assertion: 'real OpenSSH client and all four exact SSH peer packages resolve for the target version',
      expected: 'OpenSSH client and 4 exact peers',
      actual: JSON.stringify({ openSsh: peers.sshVersion, peers: peers.resolved.map(item => `${item.name}@${item.version}`) }),
      result: 'pass',
    })
    const refusal = await probeSshRefusal(context, peers.sshPath, env, policy)
    const refusedOk = refusal.refused && refusal.zeroSideEffect === true
    events.push(event('backend', 'real OpenSSH invocation refuses an unknown peer without filesystem side effects',
      JSON.stringify({ code: refusal.code, zeroSideEffect: refusal.zeroSideEffect }),
      refusedOk ? 'pass' : 'fail', `${refusal.stdoutTail}\n${refusal.stderrTail}`))
    checks.push({
      id: ids[1],
      kind: 'deny',
      assertion: 'an unresolvable SSH peer is refused with no home/known_hosts side effect',
      expected: 'nonzero exit; isolated home unchanged',
      actual: JSON.stringify({ refused: refusal.refused, code: refusal.code, zeroSideEffect: refusal.zeroSideEffect }),
      result: refusedOk ? 'pass' : 'fail',
      denialCode: 'ssh-peer-refused',
      zeroSideEffect: refusedOk,
    })
    return { checks, events }
  }

  if (backend === 'ssh-sftp' && platform !== 'win32') {
    const result = await probePackedSftp(context, runtime, env, policy, {
      pluginRoot: obs.packageDir,
      direct: true,
      platform,
      checkIds: { read: ids[0], deny: ids[1] },
    })
    if (result.blockedReason !== undefined) {
      return { checks: webBackendNotRunChecks(backend, result.blockedReason), events, blockedReason: result.blockedReason }
    }
    const passed = result.checks.every(item => item.result === 'pass')
    events.push(event('backend', 'loopback sshd SFTP fixture proves installed SFTP v3 read and removal denial',
      JSON.stringify(result.checks.map(item => [item.id, item.result])),
      passed ? 'pass' : 'fail', JSON.stringify(result.checks)))
    return { checks: result.checks, events }
  }

  if (backend === 'ssh-sftp' || backend === 'wsl-bridge') {
    if (platform !== 'win32') {
      const reason = `backend ${backend} requires a Windows guest fixture on win32, got ${platform}`
      return { checks: webBackendNotRunChecks(backend, reason), events, blockedReason: reason }
    }
    const fixture = guestFixtureFor(env, backend)
    if (!fixture.ok) {
      return { checks: webBackendNotRunChecks(backend, fixture.reason), events, blockedReason: fixture.reason }
    }
    const proof = await probeGuestSftp(context, runtime, env, policy, {
      backend,
      guest: fixture.guest,
      pluginRoot: obs.packageDir,
      direct: true,
    })
    if (proof.blockedReason !== undefined) {
      return { checks: webBackendNotRunChecks(backend, proof.blockedReason), events, blockedReason: proof.blockedReason }
    }
    const guestObs = proof.obs
    const readOk = proof.read === true
    const deniedOk = guestObs?.denial === 3 && guestObs?.unchanged === true
    checks.push({
      id: ids[0],
      kind: 'allow',
      assertion: backend === 'wsl-bridge'
        ? 'installed WSL Bridge runtime reads the pinned Windows guest SFTP sample'
        : 'installed SFTP v3 reads the pinned Windows guest fixture over OpenSSH',
      expected: 'SFTP v3 and matching bytes',
      actual: readOk ? 'matched' : proof.diagnostic,
      result: readOk ? 'pass' : 'fail',
    })
    checks.push({
      id: ids[1],
      kind: 'deny',
      assertion: 'protected guest sample cannot be removed and retains identical bytes',
      expected: 'SSH_FX_PERMISSION_DENIED',
      actual: String(guestObs?.denial),
      result: deniedOk ? 'pass' : 'fail',
      denialCode: 'sftp-permission-denied',
      zeroSideEffect: deniedOk,
    })
    if (backend === 'wsl-bridge') {
      const staleOk = guestObs?.staleDenied === true
      checks.push({
        id: ids[2],
        kind: 'deny',
        assertion: 'ACKed WSL Bridge refuses a stale binding before opening a session',
        expected: 'binding-changed',
        actual: String(guestObs?.staleDenied),
        result: staleOk ? 'pass' : 'fail',
        denialCode: 'binding-changed',
        zeroSideEffect: staleOk,
      })
    }
    events.push(event('backend', `real ${backend} SFTP fixture proof on Windows guest completes`,
      JSON.stringify(checks.map(item => [item.id, item.result])),
      checks.every(item => item.result === 'pass') ? 'pass' : 'fail', JSON.stringify(checks)))
    return { checks, events }
  }

  return { checks, events }
}

/* -------------------------------------------------------------------------- */
/* Run one case                                                               */
/* -------------------------------------------------------------------------- */

/** Execute one real Web Host case against the packed artifact. */
export async function runCase(contextInput) {
  const context = { ...contextInput, env: cleanWebChildEnv(contextInput?.env ?? process.env) }
  const target = context.target ?? {}
  const artifact = context.artifact
  const caseId = context.caseId
  const backend = context.backend
  const mode = context.mode
  const env = context.env ?? process.env
  const events = []
  const checks = []
  const policy = resolveResourcePolicy(env)

  if (context.signal?.aborted) return blockedResult('Web Host probe interrupted', events, caseId)
  if (!SUPPORTED_CASES.includes(caseId)) return blockedResult(`unsupported web case ${caseId}`, events, caseId)
  if (target.host !== HOST) return blockedResult(`target host ${JSON.stringify(target.host)} is not ${HOST}`, events, caseId)
  const platforms = casePlatforms(caseId)
  if (Array.isArray(platforms) && !platforms.includes(target.platform)) {
    return blockedResult(`case ${caseId} requires ${platforms.join('/')} but target platform is ${target.platform}`, events, caseId)
  }
  const wantedVersion = normalizeVersion(context.version ?? target.dshVersion ?? context.dshVersion ?? '')
  if (caseId === 'ACC-HOST-025') {
    if (wantedVersion !== WEB_ALPHA4_VERSION) return blockedResult(`case ACC-HOST-025 requires exact version ${WEB_ALPHA4_VERSION}, got ${String(context.version)}`, events, caseId)
    if (target.dshVersion !== undefined && normalizeVersion(target.dshVersion) !== WEB_ALPHA4_VERSION) {
      return blockedResult(`case ACC-HOST-025 requires target exact version ${WEB_ALPHA4_VERSION}, got ${String(target.dshVersion)}`, events, caseId)
    }
    if (context.dshVersion !== undefined && normalizeVersion(context.dshVersion) !== wantedVersion) {
      return blockedResult(`case ACC-HOST-025 context version ${String(context.version)} differs from target exact version ${WEB_ALPHA4_VERSION}`, events, caseId)
    }
  } else if (SUPPORT_MATRIX_CASE_IDS.has(caseId)) {
    if (!WEB_SUPPORT_MATRIX.includes(wantedVersion)) {
      return blockedResult(`case ${caseId} requires an exact DSH release from the 29-version support matrix, got ${String(context.version)}`, events, caseId)
    }
  } else if (wantedVersion !== WEB_RC5_VERSION) {
    return blockedResult(`case ${caseId} requires exact version ${WEB_RC5_VERSION}, got ${String(context.version)}`, events, caseId)
  }
  const platformReason = platformPrerequisite({ ...context, env })
  if (platformReason !== undefined) return blockedResult(platformReason, events, caseId)
  const backendReason = webBackendPrerequisite({ ...context, target }, env)
  if (backendReason !== undefined) return blockedResult(backendReason, events, caseId)
  const isolation = isolatedHomeReason(context)
  if (isolation !== undefined) return blockedResult(isolation, events, caseId)
  if (!context.scratchRoot) return blockedResult('isolated scratch root is missing', events, caseId)
  if (process.platform === 'win32') {
    try { context.scratchRoot = realpathSync.native(context.scratchRoot) } catch { /* keep the resolved spelling */ }
  }

  const runtimeEntry = runtimeEntryFor(context)
  if (runtimeEntry === undefined) return blockedResult(`exact DSH CLI runtime for ${context.version} is unavailable`, events, caseId)
  const cli = runtimeEntry.cli
  if (!existsSync(cli)) return blockedResult(`exact DSH CLI entry is missing: ${cli}`, events, caseId)
  const actualVersion = await actualCliVersion(cli, env)
  if (actualVersion === undefined || normalizeVersion(actualVersion) !== normalizeVersion(runtimeEntry.version)) {
    return blockedResult(`exact DSH CLI runtime for ${runtimeEntry.version} resolved to ${actualVersion}`, events, caseId)
  }

  if (artifact === null || typeof artifact !== 'object' || typeof artifact.tarball !== 'string' || !existsSync(artifact.tarball)) {
    return blockedResult('packed plugin tarball is missing', events, caseId)
  }
  const staged = await stageArtifactTarball(artifact, context.scratchRoot)
  if (!staged.ok) {
    if (staged.reasons.some(reason => /missing|missing name|artifact identity is missing/u.test(reason))) {
      return blockedResult(staged.reasons.join('; '), events, caseId)
    }
    checks.push({
      id: 'artifact-staged',
      kind: 'artifact',
      assertion: 'packed plugin tarball stages to a short path with a matching sealed sha256',
      expected: `${artifact.tarballSha256} staged copy`,
      actual: staged.reasons.join('; '),
      result: 'fail',
    })
    return {
      status: 'fail',
      checks,
      events: [...events, event('artifact', 'packed plugin tarball stages with matching sha256', staged.reasons.join('; '), 'fail', staged.reasons.join('; '))],
      observation: `Packed Web artifact staging failed: ${staged.reasons.join('; ')}`,
      cleanup: { ok: true, browserClosed: false, hostStopped: false },
    }
  }

  const home = context.home
  const workspace = join(context.scratchRoot, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const childEnv = {
    ...env,
    DSH_HOME: home,
    DSH_TELEMETRY_DISABLED: '1',
    DSH_PERMISSION_MODE: 'workspace-write',
    DSH_MULTI_ROOT_MODE: mode ?? 'native',
    DSH_MULTI_ROOT_COMPAT: 'enforce',
  }

  let hostProcess
  let hostStartOutput = ''
  const state = {
    context, events, checks, staged, installedApi: undefined, cleanupErrors: [],
  }
  const finalize = async result => {
    const { cleanup, hostProblem } = await cleanupRuntime({ browser: state.browser, hostProcess, staged, errors: state.cleanupErrors })
    // The executor seals Web FAIL. Cleanup alone must never manufacture one.
    const interruption = hostProblem ?? (context.signal?.aborted ? 'Web Host probe interrupted' : undefined)
    if (result.status === 'pass' && (interruption || !cleanup.ok)) {
      return { ...result, status: 'blocked', observation: interruption ?? 'Web runtime cleanup unconfirmed', cleanup }
    }
    return { ...result, cleanup }
  }

  try {
    ensureProfileCopyImport(home, 'web')
    events.push(event('install', 'packed artifact installs into isolated web profile', 'starting real dsh plugin add', 'pass',
      JSON.stringify({ artifact: artifact.name, artifactVersion: artifact.version, cli, dshVersion: runtimeEntry.version, staged: staged.details.path })))
    const install = await runBounded(process.execPath, [cli, 'plugin', '--profile', 'web', 'add', staged.details.path], {
      cwd: workspace,
      env: childEnv,
      timeoutMs: policy.timeoutMs,
      maxBytes: Math.min(policy.maxLogBytes, 16 * 1024 * 1024),
    })
    events.push(event('install', 'dsh plugin --profile web add exits 0', `exit ${install.code}${install.timedOut ? ' (timeout)' : ''}`,
      install.code === 0 ? 'pass' : 'fail', install.stdoutTail ? `${install.stdoutTail}\n${install.stderrTail}` : install.stderrTail))
    if (install.code !== 0) {
      checks.push({
        id: 'install-packed-artifact',
        kind: 'artifact',
        assertion: 'packed plugin tarball installs into the isolated web profile with no version exemption',
        expected: 'exit 0',
        actual: `exit ${install.code}${install.timedOut ? ' (timeout)' : ''}`,
        result: 'fail',
      })
      return await finalize({
        status: 'fail',
        checks,
        events,
        observation: `real Web Host install failed for ${artifact.name}@${artifact.version}`,
      })
    }
    const profileDir = join(home, 'profiles', 'web')
    const installed = verifyInstalledPlugin(profileDir, artifact)
    events.push(event('install', 'installed realpath/package identity matches artifact', installed.ok ? 'identity verified' : installed.reasons.join('; '),
      installed.ok ? 'pass' : 'fail', JSON.stringify({ identity: installed.identity, realpath: installed.realpath, reasons: installed.reasons, contentDigest: installed.contentDigest })))
    if (!installed.ok) {
      checks.push({
        id: 'installed-identity',
        kind: 'artifact',
        assertion: 'installed profile package realpath and package.json match the exact artifact identity',
        expected: `${artifact.name}@${artifact.version}`,
        actual: installed.reasons.join('; '),
        result: 'fail',
      })
      return await finalize({
        status: 'fail',
        checks,
        events,
        observation: `installed web profile identity mismatch for ${artifact.name}@${artifact.version}`,
      })
    }
    const digestOk = installed.contentDigest?.ok === true
      && installed.contentDigest.installed === installed.contentDigest.tarball
    checks.push({
      id: 'installed-identity',
      kind: 'artifact',
      assertion: 'installed profile package realpath and package.json match the exact artifact identity',
      expected: `${artifact.name}@${artifact.version}`,
      actual: `${installed.identity?.name}@${installed.identity?.version}`,
      result: 'pass',
    })
    checks.push({
      id: 'installed-artifact-content',
      kind: 'artifact',
      assertion: 'installed package files match the packed tarball content digest byte-for-byte',
      expected: installed.contentDigest?.tarball ?? 'tarball content digest',
      actual: installed.contentDigest?.installed ?? 'missing digest',
      result: digestOk ? 'pass' : 'fail',
    })
    if (!digestOk) {
      return await finalize({
        status: 'fail',
        checks,
        events,
        observation: `installed web profile content digest differs from packed artifact for ${artifact.name}@${artifact.version}`,
      })
    }
    const packageDir = realpathSync(join(profileDir, 'node_modules', ...artifact.name.split('/')))
    // The host still runs the real CLI; the driver only resolves the installed
    // package's own public modules for contract/compat probes.
    registerInstalledResolution(packageDir, cli)

    if (context.signal?.aborted) return await finalize(blockedResult('Web Host probe interrupted', events, caseId))
    hostStartOutput = ''
    events.push(event('host-start', 'dsh web --no-open --host 127.0.0.1 --port 0 prints an entry URL', 'starting', 'pass',
      JSON.stringify({ cli, profile: 'web', host: '127.0.0.1', port: 0 })))
    hostProcess = startSupervisedProcess(process.execPath, [cli, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
      cwd: workspace,
      env: childEnv,
      maxBytes: Math.min(policy.maxLogBytes, 8 * 1024 * 1024),
    })
    const startTimeout = Math.min(policy.timeoutMs, 180_000)
    const discovered = await waitForEntryUrl(hostProcess, startTimeout, context.signal)
    hostStartOutput = hostProcess.stdout()
    if (discovered.url === undefined) {
      if (discovered.incomplete) return await finalize(blockedResult(discovered.reason, events, caseId))
      events.push(event('host-start', 'Web Host printed entry URL', discovered.reason, 'fail', discovered.reason))
      checks.push({
        id: 'web-host-entry-url',
        kind: 'protocol',
        assertion: 'real dsh web prints its authenticated entry URL',
        expected: 'entry URL printed',
        actual: discovered.reason,
        result: 'fail',
      })
      return await finalize({
        status: 'fail',
        checks,
        events,
        observation: `real Web Host did not become ready for ${target.id}`,
      })
    }
    const authUrl = discovered.url
    const base = `${new URL(authUrl).origin}/`
    events.push(event('host-start', 'Web Host prints entry URL', 'entry URL parsed (token redacted)', 'pass',
      JSON.stringify({ origin: base, entryUrl: redactUrl(authUrl) })))
    checks.push({
      id: 'web-host-entry-url',
      kind: 'protocol',
      assertion: 'real dsh web prints an authenticated loopback entry URL',
      expected: 'http://127.0.0.1:<port>/?token=[REDACTED]',
      actual: redactUrl(authUrl),
      result: new URL(authUrl).hostname === '127.0.0.1' ? 'pass' : 'fail',
    })

    // Real HTTP panel probes (authentication/forged/empty/unknown session denial + live session).
    const preAuth = await authenticate(base, authUrl)
    events.push(event('http', 'entry URL token mints a browser cookie', `HTTP ${preAuth.status}`, preAuth.cookie === undefined ? 'fail' : 'pass',
      JSON.stringify({ status: preAuth.status, cookieMinted: preAuth.cookie !== undefined })))
    const cookie = preAuth.cookie
    const snapshotDeniedBefore = sideEffectSnapshot(context, workspace)
    const unauthResponse = await fetch(new URL('/multi-root-workspace/list', base), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'cert-web-unauth', method: 'list', payload: { sessionId: 'ignored' } }),
      signal: AbortSignal.timeout(30_000),
    })
    const emptySession = await panelCall(base, cookie, 'list', { sessionId: '' })
    const forgedPayload = await panelCall(base, cookie, 'list', { sessionId: 'forged-session', primaryRoot: workspace })
    const forgedCall = await panelCall(base, cookie, 'list', { sessionId: 'forged-session' })
    const snapshotDeniedAfter = sideEffectSnapshot(context, workspace)
    const deniedSideEffectFree = snapshotDeniedBefore === snapshotDeniedAfter
    events.push(event('http', 'unauthenticated panel list is denied with 401', `HTTP ${unauthResponse.status}`, unauthResponse.status === 401 ? 'pass' : 'fail',
      JSON.stringify({ endpoint: 'list', status: unauthResponse.status })))
    events.push(event('http', 'empty session / forged payload are denied without side effects',
      `empty=${emptySession.result?.error?.code ?? emptySession.status}; forged=${forgedPayload.result?.error?.code ?? forgedPayload.status}; unknown=${forgedCall.result?.error?.code ?? forgedCall.status}; sideEffectFree=${deniedSideEffectFree}`,
      deniedSideEffectFree ? 'pass' : 'fail',
      JSON.stringify({ empty: emptySession.result?.error?.code ?? emptySession.status, forged: forgedPayload.result?.error?.code ?? forgedPayload.status, unknown: forgedCall.result?.error?.code ?? forgedCall.status, sideEffectFree: deniedSideEffectFree })))

    const canonicalWorkspace = realpathSync.native(workspace)
    const obs = {
      target, artifact, caseId, backend, mode, workspace, canonicalWorkspace, profileDir, packageDir,
      runtimeEntry, staged, installed, hostStartOutput, authUrl, base, cookie,
      cookieMinted: cookie !== undefined, unauthResponse, emptySession, forgedPayload, forgedCall, deniedSideEffectFree,
    }
    state.obs = obs
    const createLiveSession = async () => {
      const createdWorkspace = await apiCall(base, cookie, 'workspace/create', { request: { path: canonicalWorkspace } })
      const workspaceId = createdWorkspace?.workspace?.workspaceId
      const sessionId = `cert-web-${Date.now().toString(36)}`
      const createdSession = await apiCall(base, cookie, 'session/create', { request: { workspaceId, sessionId } })
      const liveSessionId = createdSession?.sessionId ?? sessionId
      events.push(event('http', 'live Workspace/Session created through real Host API', `session=${liveSessionId}`, 'pass',
        JSON.stringify({ workspaceId, sessionId: liveSessionId })))

      const liveList = await panelCall(base, cookie, 'list', { sessionId: liveSessionId })
      const liveView = liveList.result?.ok === true ? liveList.result.value : undefined
      const livePrimary = typeof liveView?.primaryRoot === 'string' ? liveView.primaryRoot : undefined
      const liveRoots = Array.isArray(liveView?.roots) ? liveView.roots.map(root => root?.path).filter(value => typeof value === 'string') : []
      // `roots` lists additional roots only; the primary root is a separate field.
      const livePrimaryOk = livePrimary === canonicalWorkspace && Array.isArray(liveView?.roots)
      events.push(event('http', 'authenticated list derives primary root from live sessionId', livePrimaryOk ? livePrimary : JSON.stringify({ status: liveList.status, code: liveList.result?.error?.code, primary: livePrimary }),
        livePrimaryOk ? 'pass' : 'fail', JSON.stringify({ primaryRoot: livePrimary, roots: liveRoots })))

      // Wait for the legitimate session creation to finish persisting before
      // taking the denial baseline. Never retry a rejected operation.
      let snapshotForgedBefore = sideEffectSnapshot(context, workspace)
      for (let i = 0; i < 10; i++) {
        await delay(200)
        const current = sideEffectSnapshot(context, workspace)
        if (snapshotForgedBefore === current) break
        snapshotForgedBefore = current
      }
      const forgedLive = await panelCall(base, cookie, 'list', { sessionId: liveSessionId, primaryRoot: '/tmp/forged-primary-root' })
      const forgedLiveCode = forgedLive.result?.error?.code ?? `http-${forgedLive.status}`
      const snapshotForgedAfter = sideEffectSnapshot(context, workspace)
      const forgedLiveSideEffectFree = snapshotForgedBefore === snapshotForgedAfter
      events.push(event('http', 'client-supplied primaryRoot on live session is rejected', forgedLiveCode,
        forgedLiveCode === 'invalid-arguments' ? 'pass' : 'fail',
        JSON.stringify({ code: forgedLiveCode, sideEffectFree: forgedLiveSideEffectFree })))

      Object.assign(obs, {
        workspaceId, sessionId: liveSessionId, liveSessionId, liveList, liveView,
        livePrimary, liveRoots, livePrimaryOk, forgedLive, forgedLiveCode, forgedLiveSideEffectFree,
      })
    }

    if (UI_CASES.has(caseId)) {
      const ui = await driveUi(state, authUrl, artifact, createLiveSession)
      if (ui.unavailable === true) {
        return await finalize({ ...blockedResult(ui.reason, events, caseId), status: 'blocked' })
      }
    } else await createLiveSession()
    if (caseId === 'ACC-HOST-025') {
      const loaded = await loadInstalledArtifact(packageDir, cli)
      state.installedApi = loaded
    }

    const handler = CASE_HANDLERS[caseId]
    if (handler === undefined) return await finalize(blockedResult(`case ${caseId} is not supported by the web driver`, events, caseId))
    const outcome = await handler(state)
    if (outcome !== undefined && typeof outcome === 'object' && typeof outcome.blockedReason === 'string') {
      const blocked = blockedResult(outcome.blockedReason, events, caseId)
      if (!['ACC-PLAT-002', 'ACC-PLAT-006', 'ACC-PLAT-016'].includes(caseId)) return await finalize(blocked)
      if (checks.some(check => check.result === 'fail')) {
        return await finalize({ ...blocked, status: 'fail', checks })
      }
      return await finalize({ ...blocked, checks: [...checks, ...blocked.checks] })
    }
    if (mode === 'enhanced' && caseId !== 'ACC-HOST-018') {
      let enhancedPrompt = false
      let promptDetail = 'restart prompt not observed'
      try {
        const prompt = await probeEnhancedRestartPrompt(state.page)
        enhancedPrompt = prompt !== undefined
        promptDetail = prompt === undefined ? 'settings already enhanced without a fresh prompt' : `${prompt.title} ${prompt.description.slice(0, 160)}`
      } catch (error) {
        promptDetail = error instanceof Error ? error.message.slice(0, 240) : String(error)
      }
      checks.push({
        id: 'web-enhanced-restart-prompt',
        kind: 'state',
        assertion: 'selecting Enhanced in the real Web settings card opens the restart-required modal without restarting the host',
        expected: 'restart-required modal shown after selecting Enhanced',
        actual: promptDetail,
        result: enhancedPrompt ? 'pass' : 'fail',
      })
    }
    const backendProof = await probeWebBackend(state)
    events.push(...backendProof.events)
    checks.push(...backendProof.checks)
    if (backendProof.blockedReason !== undefined) {
      return await finalize({
        status: 'blocked',
        checks,
        events,
        observation: `real Web Host on ${target.id} (${artifact.name}@${artifact.version}, ${mode}/${backend}) blocked by ${backend} backend prerequisite: ${backendProof.blockedReason}`,
        sourceMapping: 'verified',
        environment: { backend },
      })
    }

    const denyProof = checks.some(check => check.kind === 'deny' && check.result === 'pass'
      && typeof check.denialCode === 'string' && check.denialCode !== '' && check.zeroSideEffect === true)
    const allowProof = checks.some(check => check.kind === 'allow' && check.result === 'pass')
    const livePanel = obs.liveList?.result?.ok === true && obs.liveView?.primaryRoot === obs.canonicalWorkspace
    const privateStore = isolatedStorePrivate(context.scratchRoot, context.home)
    const mandatoryFacts = {
      'identity.origin': obs.livePrimaryOk === true && obs.liveView?.primaryRoot === obs.canonicalWorkspace,
      'composition.guard': obs.installed?.contentDigest?.ok === true && livePanel && denyProof,
      'authority.live': livePanel,
      'store.private': privateStore,
      'admission.ordered': livePanel && allowProof && denyProof && obs.deniedSideEffectFree === true,
      'dispatch.bound': obs.forgedLiveCode === 'invalid-arguments' && obs.forgedLiveSideEffectFree === true,
    }
    checks.push(...mandatoryCapabilityChecks(mandatoryFacts, {
      'identity.origin': { livePrimaryOk: obs.livePrimaryOk, primaryRoot: obs.liveView?.primaryRoot },
      'composition.guard': { installedDigest: obs.installed?.contentDigest?.ok === true, livePanel, denyProof },
      'authority.live': { livePanel, roots: obs.liveRoots },
      'store.private': { isolatedStore: privateStore, home: context.home, scratchRoot: context.scratchRoot },
      'admission.ordered': { livePanel, allowProof, denyProof, deniedSideEffectFree: obs.deniedSideEffectFree },
      'dispatch.bound': { forgedLiveCode: obs.forgedLiveCode, forgedLiveSideEffectFree: obs.forgedLiveSideEffectFree },
    }))
    const failed = checks.some(check => check.result !== 'pass')
    checks.push(...ordinaryLaunchChecks('web', mode))
    const allowed = checks.some(check => check.kind === 'allow' && check.result === 'pass')
    const denied = checks.some(check => check.kind === 'deny' && check.result === 'pass'
      && typeof check.denialCode === 'string' && check.denialCode !== '' && check.zeroSideEffect === true)
    const validPass = checks.every(check => check.result === 'pass') && allowed && denied
    return await finalize({
      status: validPass ? 'pass' : (failed ? 'fail' : 'blocked'),
      checks,
      events,
      observation: `real Web Host on ${target.id} (${artifact.name}@${artifact.version}, ${mode}/${backend}) executed ${caseId}${mode === 'enhanced' ? ' without a supervised Enhanced successor' : ''}; trigger=${obs.triggerVisible}; liveSession=${obs.liveSessionId}`,
      sourceMapping: 'verified',
      environment: { backend },
    })
  } catch (error) {
    const reason = redactText(error instanceof Error ? error.message : String(error), env)
    events.push(event('error', 'Web driver completes without an unexpected error', reason, 'fail', reason))
    checks.push({
      id: 'web-driver-execution',
      kind: 'protocol',
      assertion: 'real Web Host driver completes all host/UI assertions',
      expected: 'structured checks',
      actual: reason.slice(0, 800),
      result: 'fail',
    })
    return await finalize({
      status: 'fail',
      checks,
      events,
      observation: `real Web Host driver failed for ${target.id} ${caseId}: ${reason}`,
      sourceMapping: 'verified',
      environment: { backend },
    })
  }
}

async function cleanupRuntime({ browser, hostProcess, staged, errors }) {
  let hostProblem
  let browserClosed = false
  let hostStopped = false
  let stagedRemoved = false
  if (browser !== undefined) {
    try {
      await browser.close()
      browserClosed = true
    } catch {
      errors.push('browser close failed')
    }
  }
  if (hostProcess !== undefined) {
    // A successful stop confirms cleanup, not liveness before we requested it.
    hostProblem = webProcessProblem(hostProcess)
    hostStopped = await stopWebProcess(hostProcess)
    if (hostProcess.overflow()) hostProblem ??= 'Web Host output exceeded the bounded capture limit'
    if (!hostStopped) errors.push('Web Host process did not stop')
  }
  if (staged !== undefined && staged.details !== undefined) {
    try {
      if (staged.details.ownsStagingRoot === true && typeof staged.details.stagingRoot === 'string') {
        rmSync(staged.details.stagingRoot, { recursive: true, force: true })
      } else if (typeof staged.details.path === 'string') {
        rmSync(staged.details.path, { force: true })
      }
      stagedRemoved = true
    } catch {
      errors.push('staged artifact cleanup failed')
    }
  }
  return { hostProblem, cleanup: { ok: errors.length === 0, browserClosed, hostStopped, stagedRemoved, ...(errors.length === 0 ? {} : { errors }) } }
}
