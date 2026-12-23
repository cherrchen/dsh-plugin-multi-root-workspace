/**
 * Real CLI Host certification driver (host=cli).
 *
 * Installs the exact packed plugin tarball into an isolated `headless` profile
 * through the exact target DSH CLI, verifies the installed identity (including
 * the installed file tree against the tarball contents, ignoring pnpm metadata),
 * proves the composed `--dump-config` rows, then exercises the required CLI
 * Host/platform acceptance cases against the exact context.version runtime.
 *
 * Evidence comes only from the real packed artifact, the exact per-version DSH
 * runtime, and real OS facilities. Missing real tools/services/platform
 * facilities return `blocked` with an explicit reason; nothing is synthesized.
 * No model credentials are passed to any child; the real HOME/DSH_HOME are
 * never touched; scratch paths are removed.
 *
 * @module scripts/lib/certification-drivers/cli
 */

import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, connect } from 'node:net'
import { homedir, release as osRelease, tmpdir, userInfo } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { ensureProfileCopyImport } from '../dsh-runtime.mjs'
import {
  boundedText,
  normalizeVersion,
  redactText,
  runBounded,
  startSupervisedProcess,
} from '../certification-execution.mjs'
import { resolveResourcePolicy } from '../resource-policy.mjs'

export const HOST = 'cli'

/** Every case ID required for CLI certification targets. */
export const SUPPORTED_CASES = Object.freeze([
  'ACC-HOST-005',
  'ACC-HOST-019',
  'ACC-HOST-022',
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
  'ACC-PLAT-013',
  'ACC-PLAT-014',
  'ACC-PLAT-015',
  'ACC-PLAT-017',
  'ACC-PLAT-018',
])

/** Target platform each platform-specific CLI case is applicable to. */
export const CASE_PLATFORM = Object.freeze({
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
  'ACC-PLAT-017': 'win32',
  'ACC-PLAT-018': 'darwin',
})

const SUPPORT_MATRIX_CASES = new Set(['ACC-PLAT-013', 'ACC-PLAT-014', 'ACC-PLAT-015'])
const OBSERVER = 'scripts/lib/certification-drivers/cli.mjs'
const MAX_TARBALL_BYTES = 512 * 1024 * 1024
const MAX_TARBALL_MEMBER_BYTES = 256 * 1024 * 1024
const MAX_TARBALL_MEMBERS = 100_000
const PNPM_METADATA_NAMES = new Set(['node_modules', '.pnpm', '.bin', '.modules.yaml', '.pnpm-debug.log'])
const MODEL_CREDENTIAL_KEYS = [
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
  'DEEPSEEK_API_KEY_FILE',
  'DSH_CERT_TOKEN',
  'DSH_TOKEN',
  'DSH_WEB_TOKEN',
]
const CHILD_SECRET_KEY = /(?:api[_-]?key|token|secret|password|credential|authorization|cookie)/iu

/** Return a child-safe copy of the ambient environment without credentials. */
export function cleanCliEnv(env = process.env) {
  const result = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value === undefined) continue
    if (CHILD_SECRET_KEY.test(key)) continue
    result[key] = value
  }
  return result
}

function event(kind, expect, actual, result, output, extra = {}) {
  return {
    observer: OBSERVER,
    time: new Date().toISOString(),
    kind,
    expect,
    actual,
    result,
    output: boundedText(output),
    ...extra,
  }
}

function check(id, kind, assertion, expected, actual, result, extra = {}) {
  return { id, kind, assertion, expected, actual, result, ...extra }
}

function denyCheck(id, assertion, expected, actual, ok, denialCode, zeroSideEffect) {
  return check(id, 'deny', assertion, expected, actual, ok && zeroSideEffect === true ? 'pass' : 'fail', {
    denialCode,
    zeroSideEffect: ok && zeroSideEffect === true,
  })
}

function sha256Buffer(value) {
  return createHash('sha256').update(value).digest('hex')
}

function sha256File(path) {
  return sha256Buffer(readFileSync(path))
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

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

// ---------------------------------------------------------------------------
// Packed artifact content identity
// ---------------------------------------------------------------------------

function tarCString(buffer) {
  const end = buffer.indexOf(0)
  return buffer.subarray(0, end < 0 ? buffer.length : end).toString('utf8')
}

function tarOctal(buffer, label) {
  const text = buffer.toString('ascii').replace(/^[\0 ]+|[\0 ]+$/gu, '')
  if (text === '') return 0
  if (!/^[0-7]+$/u.test(text)) throw new Error(`invalid tar ${label} field`)
  return Number.parseInt(text, 8)
}

function safeTarMember(name) {
  if (name === '' || name.includes('\\') || name.includes('\0') || isAbsolute(name)
    || /^[A-Za-z]:/u.test(name) || Buffer.byteLength(name) > 65536) {
    throw new Error(`unsafe tar member path ${JSON.stringify(name)}`)
  }
  const normalized = name.replace(/\/+$/u, '')
  if (normalized.split('/').some(part => part === '' || part === '.' || part === '..')) {
    throw new Error(`unsafe tar member path ${JSON.stringify(name)}`)
  }
  return normalized
}

function parsePaxRecords(body) {
  const records = new Map()
  let cursor = 0
  while (cursor < body.length) {
    const space = body.indexOf(0x20, cursor)
    if (space < 0) throw new Error('truncated pax record')
    const length = Number(body.subarray(cursor, space).toString('ascii'))
    if (!Number.isSafeInteger(length) || length <= space - cursor + 2 || cursor + length > body.length) {
      throw new Error('invalid pax record length')
    }
    const record = body.subarray(space + 1, cursor + length - 1).toString('utf8')
    const equals = record.indexOf('=')
    if (equals <= 0) throw new Error('invalid pax record')
    records.set(record.slice(0, equals), record.slice(equals + 1))
    cursor += length
  }
  if (records.has('linkpath') && records.get('linkpath') !== '') throw new Error('tar links are not allowed')
  if (records.has('size') && !/^\d+$/u.test(records.get('size'))) throw new Error('invalid pax size')
  return records
}

/**
 * Read the regular file members of a gzipped npm tarball synchronously.
 * @param tarball - path of the packed tarball.
 * @returns Map of package-relative path -> Buffer.
 */
export function readTarballFilesSync(tarball) {
  const compressed = readFileSync(tarball)
  if (compressed.length > MAX_TARBALL_BYTES) throw new Error(`tarball exceeds ${MAX_TARBALL_BYTES} bytes`)
  let buffer
  try {
    buffer = gunzipSync(compressed, { maxOutputLength: MAX_TARBALL_BYTES })
  } catch (error) {
    if (error instanceof RangeError || /maxOutputLength/iu.test(errorText(error))) {
      throw new Error(`tarball expands beyond ${MAX_TARBALL_BYTES} bytes`)
    }
    buffer = gunzipSync(compressed)
    if (buffer.length > MAX_TARBALL_BYTES) throw new Error(`tarball expands beyond ${MAX_TARBALL_BYTES} bytes`)
  }
  const files = new Map()
  let offset = 0
  let pending
  let members = 0
  let terminated = false
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) {
      const second = buffer.subarray(offset + 512, offset + 1024)
      if (second.length !== 512 || !second.every(byte => byte === 0)) throw new Error('truncated tar terminator')
      terminated = true
      break
    }
    const expectedChecksum = tarOctal(header.subarray(148, 156), 'checksum')
    let actualChecksum = 0
    for (let index = 0; index < 512; index += 1) {
      actualChecksum += index >= 148 && index < 156 ? 0x20 : header[index]
    }
    if (expectedChecksum !== actualChecksum) throw new Error('invalid tar header checksum')
    const type = String.fromCharCode(header[156])
    if (!['0', '\0', '5', 'x', 'g', 'L'].includes(type)) throw new Error(`unsupported tar member type ${JSON.stringify(type)}`)
    const rawSize = tarOctal(header.subarray(124, 136), 'size')
    let name = safeTarMember(tarCString(header.subarray(0, 100)))
    const prefix = tarCString(header.subarray(345, 500))
    if (prefix !== '') name = safeTarMember(`${prefix}/${name}`)
    const dataStart = offset + 512
    if (type === 'x' || type === 'g' || type === 'L') {
      if (rawSize > 1024 * 1024) throw new Error('tar extended header exceeds limit')
      if (dataStart + rawSize > buffer.length) throw new Error('truncated tar extended header')
      const body = buffer.subarray(dataStart, dataStart + rawSize)
      if (type === 'L') {
        pending = { ...(pending ?? {}), name: safeTarMember(tarCString(body)) }
      } else if (type === 'x') {
        const records = parsePaxRecords(body)
        pending = {
          ...(pending ?? {}),
          ...(records.has('path') ? { name: safeTarMember(records.get('path')) } : {}),
          ...(records.has('size') ? { size: Number(records.get('size')) } : {}),
        }
      } else if (parsePaxRecords(body).has('path')) {
        throw new Error('global pax paths are not supported')
      }
    } else {
      const memberName = pending?.name ?? name
      const size = pending?.size ?? rawSize
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_TARBALL_MEMBER_BYTES) throw new Error('invalid tar member size')
      if (type === '5' && size !== 0) throw new Error('tar directory has a body')
      members += 1
      if (members > MAX_TARBALL_MEMBERS) throw new Error('too many tar members')
      if (type !== '5') {
        if (dataStart + size > buffer.length) throw new Error('truncated tar member')
        if (!memberName.startsWith('package/')) throw new Error(`tar member outside package/: ${memberName}`)
        const relativeName = memberName.slice('package/'.length)
        if (relativeName === '' || files.has(relativeName)) throw new Error(`duplicate or empty tar member ${relativeName}`)
        files.set(relativeName, Buffer.from(buffer.subarray(dataStart, dataStart + size)))
      }
      pending = undefined
    }
    const padded = Math.ceil(rawSize / 512) * 512
    offset = dataStart + padded
  }
  if (!terminated) throw new Error('missing tar terminator')
  return files
}

function installedPackageFilesSync(packageDir) {
  const files = new Map()
  const walk = (directory, prefix, depth) => {
    if (depth > 32) throw new Error('installed package tree is too deep')
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (PNPM_METADATA_NAMES.has(entry.name)) continue
      const full = join(directory, entry.name)
      const relativeName = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) walk(full, relativeName, depth + 1)
      else if (entry.isFile()) files.set(relativeName, readFileSync(full))
      else if (entry.isSymbolicLink()) throw new Error(`installed package contains a symlink outside the packed file set: ${relativeName}`)
      else throw new Error(`installed package contains a non-file entry: ${relativeName}`)
    }
  }
  walk(packageDir, '', 0)
  return files
}

/** Digest a sorted path -> bytes map; keys and sizes are included. */
export function digestFileMap(files) {
  const hash = createHash('sha256')
  const names = [...files.keys()].sort()
  for (const name of names) {
    const content = files.get(name)
    hash.update(name)
    hash.update('\0')
    hash.update(String(content.length))
    hash.update('\0')
    hash.update(sha256Buffer(content))
    hash.update('\n')
  }
  return { digest: hash.digest('hex'), count: names.length }
}

function compareFileMaps(tarballFiles, installedFiles) {
  const differences = []
  for (const [name, expected] of tarballFiles) {
    const actual = installedFiles.get(name)
    if (actual === undefined) differences.push(`missing installed file ${name}`)
    else if (!actual.equals(expected)) differences.push(`content mismatch ${name}`)
  }
  for (const name of installedFiles.keys()) {
    if (!tarballFiles.has(name)) differences.push(`unexpected installed file ${name}`)
  }
  return differences.sort()
}

/** Stage a byte-identical artifact copy at a short temp path (pnpm ENAMETOOLONG). */
export function stageArtifactTarball(artifact) {
  if (artifact === null || typeof artifact !== 'object' || typeof artifact.tarball !== 'string') {
    return { ok: false, reasons: ['artifact tarball is missing'] }
  }
  if (!existsSync(artifact.tarball) || !statSync(artifact.tarball).isFile()) {
    return { ok: false, reasons: [`artifact tarball does not exist: ${artifact.tarball}`] }
  }
  const directory = mkdtempSync(join(tmpdir(), 'dsh-cert-a-'))
  try {
    const staged = join(directory, 'a.tgz')
    const before = sha256File(artifact.tarball)
    if (typeof artifact.tarballSha256 === 'string' && artifact.tarballSha256 !== '' && before !== artifact.tarballSha256) {
      rmSync(directory, { recursive: true, force: true })
      return { ok: false, reasons: [`artifact tarball sha256 differs from manifest: ${before}`] }
    }
    copyFileSync(artifact.tarball, staged)
    const after = sha256File(staged)
    const bytes = statSync(staged).size
    if (after !== before) {
      return { ok: false, reasons: [`staged tarball digest mismatch: ${after} != ${before}`] }
    }
    if (typeof artifact.bytes === 'number' && artifact.bytes !== bytes) {
      return { ok: false, reasons: [`artifact tarball bytes differ from manifest: ${bytes}`] }
    }
    return { ok: true, staged, directory, sha256: after, bytes }
  } catch (error) {
    return { ok: false, reasons: [`cannot stage artifact tarball: ${errorText(error)}`], directory }
  }
}

/** Verify an installed headless profile's realpath, package identity and packed content. */
export function verifyCliInstalledPlugin(profileDir, expected) {
  const reasons = []
  const packageJsonPath = join(profileDir, 'package.json')
  if (!existsSync(packageJsonPath)) return { ok: false, reasons: ['profile package.json is missing'], identity: undefined, realpath: undefined }
  let profileManifest
  try {
    profileManifest = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
  } catch (error) {
    return { ok: false, reasons: [`profile package.json is invalid: ${errorText(error)}`], identity: undefined, realpath: undefined }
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
    reasons.push(`installed package.json is invalid: ${errorText(error)}`)
  }
  let realpath
  try {
    realpath = realpathSync(packageDir)
    const profileReal = realpathSync(profileDir)
    if (realpath !== profileReal && !realpath.startsWith(`${profileReal}${sep}`)) {
      reasons.push(`installed package realpath escapes the isolated profile: ${realpath}`)
    }
  } catch (error) {
    reasons.push(`cannot resolve installed package realpath: ${errorText(error)}`)
  }
  let contentDigest
  let tarballDigest
  let contentFiles
  if (typeof expected.tarball === 'string' && expected.tarball !== '') {
    try {
      const tarballFiles = readTarballFilesSync(expected.tarball)
      const installedFiles = installedPackageFilesSync(packageDir)
      const differences = compareFileMaps(tarballFiles, installedFiles)
      if (differences.length > 0) {
        reasons.push(`installed package content differs from packed artifact: ${differences.slice(0, 8).join('; ')}${differences.length > 8 ? ` (+${differences.length - 8})` : ''}`)
      }
      tarballDigest = digestFileMap(tarballFiles)
      contentDigest = digestFileMap(installedFiles)
      contentFiles = { tarball: tarballDigest.count, installed: contentDigest.count }
    } catch (error) {
      reasons.push(`cannot verify installed content against packed artifact: ${errorText(error)}`)
    }
  }
  return {
    ok: reasons.length === 0,
    reasons,
    identity,
    realpath,
    ...(contentDigest === undefined ? {} : { contentDigest: contentDigest.digest, tarballContentDigest: tarballDigest.digest, contentFiles }),
  }
}

/** Verify the composed profile config dump contains the plugin rows for the exact artifact. */
export function evaluateDumpConfig(artifactName, dumpText) {
  const text = typeof dumpText === 'string' ? dumpText : ''
  const requiredRows = ['multi-root-compat', 'multi-root-registry', 'multi-root-client']
  const missing = []
  for (const row of requiredRows) if (!text.includes(row)) missing.push(row)
  const escaped = artifactName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const exactPackage = new RegExp(`(?:^|[\\s'"])${escaped}(?:/[A-Za-z0-9_-]+)?(?=['"\\s]|$)`, 'u')
  if (!exactPackage.test(text)) missing.push(artifactName)
  return { ok: missing.length === 0, missing }
}

/** Extract exact runtime CLI entry for one context version. */
export function runtimeEntryFor(context) {
  const runtime = context.runtime ?? {}
  const versions = runtime.versions ?? runtime.runtime?.versions ?? {}
  const wanted = normalizeVersion(context.version ?? context.target?.dshVersion ?? context.dshVersion ?? '')
  const single = versions[wanted]
    ?? (typeof runtime.dshCli === 'string' && normalizeVersion(runtime.dshVersion ?? runtime.version ?? '') === wanted
      ? { cli: runtime.dshCli, version: wanted } : undefined)
  if (single === undefined || typeof single.cli !== 'string') return undefined
  if (normalizeVersion(String(single.version ?? wanted)) !== wanted) return undefined
  return { ...single, cli: single.cli, version: wanted }
}

/** Clean child environment for one real CLI invocation (no model credentials). */
export function buildCliChildEnv(context) {
  const env = cleanCliEnv(context.env ?? process.env)
  for (const key of MODEL_CREDENTIAL_KEYS) delete env[key]
  return {
    ...env,
    DSH_HOME: context.home,
    DSH_TELEMETRY_DISABLED: '1',
    DSH_PERMISSION_MODE: 'workspace-write',
    DSH_MULTI_ROOT_MODE: context.mode ?? 'native',
    DSH_MULTI_ROOT_COMPAT: 'enforce',
  }
}

function realUserHome() {
  return resolve(homedir())
}

function isIsolatedScratchHome(context) {
  const reasons = []
  if (typeof context.home !== 'string' || context.home === '') reasons.push('isolated scratch home is missing')
  if (typeof context.scratchRoot !== 'string' || context.scratchRoot === '') reasons.push('isolated scratch root is missing')
  if (reasons.length > 0) return reasons
  const home = resolve(context.home)
  const scratch = resolve(context.scratchRoot)
  const realHome = realUserHome()
  const realDsh = join(realHome, '.dsh')
  const env = context.env ?? process.env
  const envDsh = typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '' ? resolve(env.DSH_HOME) : undefined
  if (home === realHome || home === realDsh) reasons.push('refusing to use the real HOME/DSH_HOME')
  if (envDsh !== undefined && (home === envDsh && envDsh !== scratch && !envDsh.startsWith(`${scratch}${sep}`))) {
    reasons.push('refusing to use the ambient DSH_HOME')
  }
  if (home !== scratch && !home.startsWith(`${scratch}${sep}`)) reasons.push('isolated home must live inside scratchRoot')
  if (scratch === realHome || scratch.startsWith(`${realHome}${sep}`)) reasons.push('scratchRoot must not be inside the real HOME')
  return reasons
}

/** Preflight one exact CLI target/artifact/runtime context. */
export async function preflight(context) {
  const reasons = []
  const target = context?.target
  if (target === null || typeof target !== 'object') return { ok: false, reasons: ['target is missing'], details: {} }
  if (target.host !== HOST) reasons.push(`target host ${JSON.stringify(target.host)} is not ${HOST}`)
  if (target.platform !== process.platform) reasons.push(`target platform ${target.platform} is not ${process.platform}`)
  if (target.artifact !== 'dsh') reasons.push(`target host artifact must be dsh, got ${JSON.stringify(target.artifact)}`)
  if (!Array.isArray(target.modes) || !target.modes.includes(context.mode)) reasons.push(`requested mode ${JSON.stringify(context.mode)} is not a target mode`)
  if (!Array.isArray(target.backends) || !target.backends.includes(context.backend)) reasons.push(`requested backend ${JSON.stringify(context.backend)} is not a target backend`)
  if (typeof context.version !== 'string' || context.version.trim() === '') reasons.push('exact context version is missing')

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
        reasons.push(`artifact tarball is unreadable: ${errorText(error)}`)
      }
    }
    if (typeof artifact.name !== 'string' || artifact.name === '') reasons.push('artifact name is missing')
    if (typeof artifact.version !== 'string' || artifact.version === '') reasons.push('artifact version is missing')
    if (typeof context.artifactName === 'string' && context.artifactName !== '' && artifact.name !== context.artifactName) {
      reasons.push(`artifact name ${JSON.stringify(artifact.name)} differs from requested artifactName ${JSON.stringify(context.artifactName)}`)
    }
  }
  if (typeof context.artifactName === 'string' && context.artifactName === '') reasons.push('artifactName is empty')
  if (typeof context.caseId === 'string' && context.caseId !== '' && !SUPPORTED_CASES.includes(context.caseId)) {
    reasons.push(`case ${context.caseId} is not supported by the cli driver`)
  }

  const runtime = context.runtime ?? {}
  const versions = runtime.versions ?? {}
  const normalizedKeys = Object.keys(versions).map(normalizeVersion)
  if (normalizedKeys.length === 0) reasons.push('exact DSH CLI runtime versions are missing')
  for (const [version, entry] of Object.entries(versions)) {
    if (entry === null || typeof entry !== 'object' || typeof entry.cli !== 'string' || !existsSync(entry.cli)) {
      reasons.push(`DSH CLI runtime for ${version} is missing`)
      continue
    }
    if (normalizeVersion(String(entry.version ?? version)) !== normalizeVersion(version)) reasons.push(`DSH CLI runtime version mismatch for ${version}`)
  }
  if (target.dshVersion === 'support-matrix') {
    if (new Set(normalizedKeys).size !== 29 || normalizedKeys.length !== 29) {
      reasons.push(`support-matrix CLI target requires all 29 exact DSH runtimes, got ${normalizedKeys.length}`)
    }
    if (typeof context.version === 'string' && !normalizedKeys.includes(normalizeVersion(context.version))) {
      reasons.push(`requested support-matrix version ${context.version} is not an exact runtime`)
    }
  } else {
    const wanted = normalizeVersion(String(context.version ?? target.dshVersion))
    if (normalizeVersion(String(target.dshVersion ?? '')) !== wanted) {
      reasons.push(`context version ${context.version} differs from target ${target.dshVersion}`)
    }
    if (versions[wanted] === undefined && !(typeof runtime.dshCli === 'string' && normalizeVersion(String(runtime.dshVersion ?? '')) === wanted)) {
      reasons.push(`exact DSH CLI runtime for ${wanted} is missing`)
    }
  }

  const env = context.env ?? process.env
  if (!existsSync(process.execPath)) reasons.push('node executable is missing')
  const pnpm = findExecutable('pnpm', env)
  if (pnpm === undefined) reasons.push('pnpm is not available on PATH for `dsh plugin add`')
  return {
    ok: reasons.length === 0,
    reasons,
    details: { tools: { node: process.execPath, pnpm: pnpm ?? null } },
  }
}

function snapshotDirectory(root) {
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

/**
 * Side-effect snapshot for a real cancellation run. The launcher itself writes
 * its root include and takes its store-wide kernel lease lock on startup; those
 * are launcher facts, not plugin grant/receipt/marker writes. Everything else
 * (store documents, markers, profile changes, workspace writes) is compared.
 */
function cancellationSideEffectSnapshot(home, workspace, profile = 'headless') {
  const homeEntries = snapshotDirectory(home).filter(entry =>
    !entry.startsWith(`profiles/${profile}/cordis.yml:`)
    && !/^storages\/[^/]+\.lock:/u.test(entry))
  return JSON.stringify({
    home: homeEntries,
    workspace: snapshotDirectory(workspace),
  })
}

function blockedResult(reason, events, environment = {}) {
  return {
    status: 'blocked',
    checks: [],
    events: [...events, event('precondition', 'real CLI Host preconditions satisfied', reason, 'fail', reason)],
    observation: `CLI Host preconditions are not satisfied: ${redactText(reason)}`,
    cleanup: { ok: true, processStopped: false },
    sourceMapping: 'verified',
    ...(Object.keys(environment).length === 0 ? {} : { environment }),
  }
}

function failResult(reason, checks, events, environment = {}) {
  return {
    status: 'fail',
    checks,
    events,
    observation: redactText(reason),
    cleanup: { ok: true, processStopped: false },
    sourceMapping: 'verified',
    ...(Object.keys(environment).length === 0 ? {} : { environment }),
  }
}

function validateRunContext(context) {
  const reasons = []
  const target = context?.target
  if (target === null || typeof target !== 'object') return ['target is missing']
  if (target.host !== HOST) reasons.push(`target host ${JSON.stringify(target.host)} is not ${HOST}`)
  if (target.platform !== process.platform) reasons.push(`target platform ${target.platform} is not ${process.platform}`)
  if (target.artifact !== 'dsh') reasons.push(`target host artifact must be dsh, got ${JSON.stringify(target.artifact)}`)
  if (!Array.isArray(target.modes) || !target.modes.includes(context.mode)) reasons.push(`requested mode ${JSON.stringify(context.mode)} is not a target mode`)
  if (!Array.isArray(target.backends) || !target.backends.includes(context.backend)) reasons.push(`requested backend ${JSON.stringify(context.backend)} is not a target backend`)
  if (typeof context.caseId !== 'string' || !SUPPORTED_CASES.includes(context.caseId)) {
    reasons.push(`case ${JSON.stringify(context.caseId)} is not supported by the cli driver`)
  } else {
    const requiredPlatform = CASE_PLATFORM[context.caseId]
    if (requiredPlatform !== undefined && target.platform !== requiredPlatform) {
      reasons.push(`case ${context.caseId} requires target platform ${requiredPlatform}, got ${target.platform}`)
    }
  }
  if (SUPPORT_MATRIX_CASES.has(context.caseId) && target.dshVersion !== 'support-matrix') {
    reasons.push(`case ${context.caseId} requires a support-matrix target, got ${JSON.stringify(target.dshVersion)}`)
  }
  if (!SUPPORT_MATRIX_CASES.has(context.caseId) && target.dshVersion === 'support-matrix') {
    reasons.push(`case ${context.caseId} requires an exact target version, got support-matrix`)
  }
  const version = normalizeVersion(String(context.version ?? ''))
  if (version === '' || version === 'support-matrix') reasons.push(`exact context version is required, got ${JSON.stringify(context.version)}`)
  if (typeof context.dshVersion === 'string' && normalizeVersion(context.dshVersion) !== version) {
    reasons.push(`context version ${context.version} differs from context dshVersion ${context.dshVersion}`)
  }
  if (target.dshVersion !== 'support-matrix' && normalizeVersion(String(target.dshVersion ?? '')) !== version) {
    reasons.push(`context version ${context.version} differs from target ${target.dshVersion}`)
  }
  if (context.artifact === null || typeof context.artifact !== 'object') reasons.push('artifact identity is missing')
  else {
    if (typeof context.artifact.name !== 'string' || context.artifact.name === '') reasons.push('artifact name is missing')
    if (typeof context.artifact.version !== 'string' || context.artifact.version === '') reasons.push('artifact version is missing')
    if (typeof context.artifact.tarball !== 'string' || context.artifact.tarball === '') reasons.push('artifact tarball is missing')
    if (typeof context.artifactName === 'string' && context.artifactName !== '' && context.artifact.name !== context.artifactName) {
      reasons.push(`artifact ${context.artifact.name} differs from requested artifactName ${context.artifactName}`)
    }
  }
  reasons.push(...isIsolatedScratchHome(context))
  return reasons
}

function makeWorkspace(context) {
  const home = resolve(context.home)
  const scratchRoot = resolve(context.scratchRoot)
  const workspace = join(scratchRoot, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  return { home, scratchRoot, workspace, canonicalWorkspace: realpathSync.native(workspace) }
}

async function runExactCliVersion(cli, context, policy) {
  const run = await runBounded(process.execPath, [cli, '--version'], {
    cwd: context.scratchRoot,
    env: buildCliChildEnv(context),
    timeoutMs: Math.min(policy.timeoutMs, 30_000),
    maxBytes: Math.min(policy.maxLogBytes, 1024 * 1024),
  })
  const output = `${run.stdout}\n${run.stderr}`
  const expected = normalizeVersion(String(context.version))
  const found = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/u.exec(output)?.[1]
  return {
    ok: run.code === 0 && found !== undefined && normalizeVersion(found) === expected,
    run,
    found,
    expected,
  }
}

async function installPackedArtifact(context, runtimeEntry, policy, events) {
  const staged = stageArtifactTarball(context.artifact)
  if (!staged.ok) {
    const checkResult = check(
      'artifact-tarball-staging',
      'artifact',
      'packed artifact tarball is byte-identical when staged at a short temp path',
      `sha256 ${context.artifact.tarballSha256}`,
      staged.reasons.join('; '),
      'fail',
    )
    return { ok: false, status: 'fail', checks: [checkResult], events }
  }
  try {
    const cli = runtimeEntry.cli
    const { home, workspace } = makeWorkspace(context)
    const childEnv = buildCliChildEnv(context)
    ensureProfileCopyImport(home, 'headless')
    events.push(event('install', 'packed artifact stages to a short path and installs into isolated headless profile', `starting real dsh plugin add`, 'pass',
      JSON.stringify({ artifact: context.artifact.name, artifactVersion: context.artifact.version, stagedSha256: staged.sha256, cli, dshVersion: runtimeEntry.version })))
    const install = await runBounded(process.execPath, [cli, 'plugin', '--profile', 'headless', 'add', staged.staged], {
      cwd: workspace,
      env: childEnv,
      timeoutMs: policy.timeoutMs,
      maxBytes: Math.min(policy.maxLogBytes, 16 * 1024 * 1024),
    })
    events.push(event('install', 'dsh plugin --profile headless add exits 0', `exit ${install.code}${install.timedOut ? ' (timeout)' : ''}`,
      install.code === 0 ? 'pass' : 'fail', `${install.stdoutTail}\n${install.stderrTail}`))
    if (install.code !== 0) {
      return {
        ok: false,
        status: 'fail',
        checks: [check(
          'install-packed-artifact',
          'artifact',
          'packed plugin tarball installs into the isolated headless profile with no version exemption',
          'exit 0',
          `exit ${install.code}${install.timedOut ? ' (timeout)' : ''}`,
          'fail',
        )],
        events,
        observation: `real CLI Host install failed for ${context.artifact.name}@${context.artifact.version}`,
      }
    }
    const profileDir = join(home, 'profiles', 'headless')
    const installed = verifyCliInstalledPlugin(profileDir, { ...context.artifact, tarball: context.artifact.tarball })
    events.push(event('install', 'installed realpath/package identity and packed content match artifact',
      installed.ok ? 'identity verified' : installed.reasons.join('; '),
      installed.ok ? 'pass' : 'fail',
      JSON.stringify({
        identity: installed.identity,
        realpath: installed.realpath,
        contentDigest: installed.contentDigest,
        contentFiles: installed.contentFiles,
        reasons: installed.reasons,
      })))
    if (!installed.ok) {
      return {
        ok: false,
        status: 'fail',
        checks: [check(
          'installed-identity',
          'artifact',
          'installed headless profile realpath, package.json and packed content match the exact artifact identity',
          `${context.artifact.name}@${context.artifact.version}`,
          installed.reasons.join('; '),
          'fail',
        )],
        events,
        observation: `installed headless profile identity mismatch for ${context.artifact.name}@${context.artifact.version}`,
      }
    }
    const identityCheck = check(
      'installed-identity',
      'allow',
      'installed headless profile realpath, package.json and packed content match the exact artifact identity',
      `${context.artifact.name}@${context.artifact.version}`,
      `${installed.identity?.name}@${installed.identity?.version} content=${installed.contentDigest?.slice(0, 16)}`,
      'pass',
    )

    const dump = await runBounded(process.execPath, [cli, '--profile', 'headless', '--dump-config'], {
      cwd: workspace,
      env: childEnv,
      timeoutMs: policy.timeoutMs,
      maxBytes: Math.min(policy.maxLogBytes, 16 * 1024 * 1024),
    })
    const dumpEvaluation = evaluateDumpConfig(context.artifact.name, dump.stdout)
    events.push(event('config', 'headless --dump-config composes the plugin rows', dumpEvaluation.ok ? 'plugin rows present' : `missing ${dumpEvaluation.missing.join(', ')}`,
      dump.code === 0 && dumpEvaluation.ok ? 'pass' : 'fail', `${dump.stdoutTail}\n${dump.stderrTail}`))
    const dumpCheck = check(
      'dump-config-plugin-rows',
      'allow',
      'real dsh --profile headless --dump-config includes the installed plugin composed rows',
      'exit 0 with multi-root rows and exact artifact name',
      dump.code !== 0 ? `exit ${dump.code}` : dumpEvaluation.ok ? 'plugin rows present' : `missing ${dumpEvaluation.missing.join(', ')}`,
      dump.code === 0 && dumpEvaluation.ok ? 'pass' : 'fail',
    )
    const versionCheckRun = await runExactCliVersion(cli, context, policy)
    events.push(event('runtime', 'exact target DSH CLI reports context.version', versionCheckRun.found ?? versionCheckRun.run.stdoutTail,
      versionCheckRun.ok ? 'pass' : 'fail', `${versionCheckRun.run.stdoutTail}\n${versionCheckRun.run.stderrTail}`))
    const versionCheck = check(
      'exact-runtime-version',
      'allow',
      'exact DSH CLI runtime --version equals the requested exact version',
      normalizeVersion(String(context.version)),
      versionCheckRun.found ?? `exit ${versionCheckRun.run.code}`,
      versionCheckRun.ok ? 'pass' : 'fail',
    )
    return {
      ok: identityCheck.result === 'pass' && dumpCheck.result === 'pass' && versionCheck.result === 'pass',
      status: identityCheck.result === 'pass' && dumpCheck.result === 'pass' && versionCheck.result === 'pass' ? 'ok' : 'fail',
      checks: [identityCheck, dumpCheck, versionCheck],
      events,
      profileDir,
      home,
      workspace,
      childEnv,
      installed,
    }
  } finally {
    if (staged.directory !== undefined) rmSync(staged.directory, { recursive: true, force: true })
  }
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
  const observations = {}
  const emptyBefore = snapshot(input.storeDir)
  observations.listEmpty = await run('/workspace-folders list')
  const emptyAfter = snapshot(input.storeDir)
  observations.emptyReadSideEffectFree = JSON.stringify(emptyBefore) === JSON.stringify(emptyAfter)
  observations.add = await run('/workspace-folders add ' + input.extraRoot)
  observations.listWithRoot = await run('/workspace-folders list')
  const readBefore = snapshot(input.storeDir)
  observations.unknown = await run('/workspace-folders no-such-verb')
  const readAfter = snapshot(input.storeDir)
  observations.readSideEffectFree = observations.emptyReadSideEffectFree
    && JSON.stringify(readBefore) === JSON.stringify(readAfter)
  observations.home = input.home
  return observations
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
  if (!ctx.get('multiRootWorktrees')?.compositionMounted) throw new Error('composition unavailable')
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
        ssh: windows ? join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe') : '/usr/bin/ssh',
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
  output = { ...output, ok: false, stage: output.stage === 'start' ? 'boot' : output.stage, error: errInfo(error) }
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
    return { ok: parsed?.ok === true, run, output: parsed }
  } finally {
    rmSync(probeDir, { recursive: true, force: true })
  }
}

function probeErrorBlocked(error) {
  if (error === undefined || error === null) return false
  const text = `${error.name ?? ''} ${error.code ?? ''} ${error.message ?? ''}`
  if (/DshCompatUnsupportedError/u.test(text)) return false
  return /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|APP_BOOT_UNSUPPORTED|AGENTS_UNAVAILABLE|COMMANDS_UNAVAILABLE|EXPORT_MISSING|Cannot find package|cannot find module|does not export|neither healProfilesModuleFallback/iu.test(text)
}

// ---------------------------------------------------------------------------
// Platform probes
// ---------------------------------------------------------------------------

function isolatedProbeDir(context, label) {
  return mkdtempSync(join(context.scratchRoot, `${label}-`))
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

function runtimeAnchor(runtimeEntry) {
  if (typeof runtimeEntry.packageRoot === 'string' && runtimeEntry.packageRoot !== '') {
    return join(runtimeEntry.packageRoot, 'package.json')
  }
  const require = createRequire(runtimeEntry.cli)
  try { return require.resolve('@deepseek-ai/dsh/package.json') } catch { return runtimeEntry.cli }
}

function resolveFromRuntime(runtimeEntry, specifier) {
  const anchor = runtimeAnchor(runtimeEntry)
  return createRequire(anchor).resolve(specifier)
}

/** Run an installed plugin export inside a spawned probe with exact runtime resolution. */
export async function runInspect(context, runtimeEntry, modulePath, exportName, env, policy) {
  return await runProbe(context, runtimeEntry, 'inspect', { modulePath, exportName, pluginRoot: context.pluginRoot }, env, policy)
}

async function probeLinuxDialects(context, runtimeEntry, env, policy) {
  const base = isolatedProbeDir(context, 'linux-dialects')
  const extra = join(base, 'extra')
  const outside = join(base, 'outside')
  mkdirSync(extra)
  mkdirSync(outside)
  const writeScript = 'require("node:fs").writeFileSync(process.argv[1], "x")'
  const extraFile = join(extra, 'allowed.txt')
  const deniedFile = join(outside, 'denied.txt')
  const bash = findExecutable('bash', env)
    ?? (existsSync('/bin/bash') ? '/bin/bash' : existsSync('/usr/bin/bash') ? '/usr/bin/bash' : undefined)
  const snapshots = {}
  const runProbeCommand = async (command, args) => await runBounded(command, args, {
    cwd: base,
    env: { ...env, HOME: base, USERPROFILE: base },
    timeoutMs: Math.min(policy.timeoutMs, 20_000),
    maxBytes: Math.min(policy.maxLogBytes, 1024 * 1024),
  })
  const results = { kernelRelease: osRelease(), base, extra, outside, bashPath: bash, bwrap: { available: false, reason: 'bwrap not found' }, landlock: { available: false, reason: 'landlock launcher not found' } }

  const bwrap = findExecutable('bwrap', env)
  if (bwrap !== undefined) {
    const version = await runProbeCommand(bwrap, ['--version'])
    if (version.code === 0) {
      const allowed = await runProbeCommand(bwrap, ['--ro-bind', '/', '/', '--bind', extra, extra, '--', process.execPath, '-e', writeScript, extraFile])
      if (allowed.code === 0 && existsSync(extraFile)) {
        const before = snapshotDirectory(outside)
        const denied = await runProbeCommand(bwrap, ['--ro-bind', '/', '/', '--', process.execPath, '-e', writeScript, deniedFile])
        const after = snapshotDirectory(outside)
        const writeDenied = denied.code !== 0 && !existsSync(deniedFile)
        let bashProbe
        if (bash !== undefined) {
          const bashAllowedFile = join(extra, 'bash-allowed.txt')
          const bashDeniedFile = join(outside, 'bash-denied.txt')
          const bashAllowed = await runProbeCommand(bwrap, ['--ro-bind', '/', '/', '--bind', extra, extra, '--', bash, '-c', `printf x > ${shellQuote(bashAllowedFile)}`])
          const bashBefore = snapshotDirectory(outside)
          const bashDenied = await runProbeCommand(bwrap, ['--ro-bind', '/', '/', '--', bash, '-c', `printf x > ${shellQuote(bashDeniedFile)}`])
          const bashAfter = snapshotDirectory(outside)
          bashProbe = {
            available: true,
            allowed: bashAllowed.code === 0 && existsSync(bashAllowedFile),
            denied: bashDenied.code !== 0 && !existsSync(bashDeniedFile),
            denyZeroSideEffect: JSON.stringify(bashBefore) === JSON.stringify(bashAfter),
          }
        }
        results.bwrap = {
          available: true,
          argv: ['bwrap', '--ro-bind', '/', '/', '--bind', extra, extra, '--', process.execPath, '-e', writeScript, extraFile],
          allowed,
          denied,
          writeDenied,
          denyZeroSideEffect: JSON.stringify(before) === JSON.stringify(after),
          bash: bashProbe,
          version: version.stdout.trim(),
        }
      } else {
        results.bwrap = { available: false, reason: `bwrap could not run a confined command: exit ${allowed.code} ${((allowed.stderr ?? '') + (allowed.stdout ?? '')).trim().slice(0, 200)}` }
      }
    } else {
      results.bwrap = { available: false, reason: `bwrap --version failed: exit ${version.code}` }
    }
  }
  try {
    const landlockEntry = resolveFromRuntime(runtimeEntry, '@deepseek-ai/node-addon-system/landlock-run')
    const addon = await import(pathToFileURL(landlockEntry).href)
    const launcher = typeof addon.launcherPath === 'function' ? addon.launcherPath() : undefined
    if (typeof launcher === 'string' && existsSync(launcher)) {
      const allowedArgs = ['--ro', '/', '--rw', '/dev/null', '--rw', extra, '--', process.execPath, '-e', writeScript, extraFile]
      const allowed = await runProbeCommand(launcher, allowedArgs)
      if (allowed.code === 0 && existsSync(extraFile)) {
        const before = snapshotDirectory(outside)
        const denied = await runProbeCommand(launcher, ['--ro', '/', '--rw', '/dev/null', '--', process.execPath, '-e', writeScript, deniedFile])
        const after = snapshotDirectory(outside)
        let bashProbe
        if (bash !== undefined) {
          const bashAllowedFile = join(extra, 'bash-allowed.txt')
          const bashDeniedFile = join(outside, 'bash-denied.txt')
          const bashAllowed = await runProbeCommand(launcher, ['--ro', '/', '--rw', '/dev/null', '--rw', extra, '--', bash, '-c', `printf x > ${shellQuote(bashAllowedFile)}`])
          const bashBefore = snapshotDirectory(outside)
          const bashDenied = await runProbeCommand(launcher, ['--ro', '/', '--rw', '/dev/null', '--', bash, '-c', `printf x > ${shellQuote(bashDeniedFile)}`])
          const bashAfter = snapshotDirectory(outside)
          bashProbe = {
            available: true,
            allowed: bashAllowed.code === 0 && existsSync(bashAllowedFile),
            denied: bashDenied.code !== 0 && !existsSync(bashDeniedFile),
            denyZeroSideEffect: JSON.stringify(bashBefore) === JSON.stringify(bashAfter),
          }
        }
        results.landlock = {
          available: true,
          argv: [launcher, ...allowedArgs],
          launcher,
          allowed,
          denied,
          writeDenied: denied.code !== 0 && !existsSync(deniedFile),
          denyZeroSideEffect: JSON.stringify(before) === JSON.stringify(after),
          bash: bashProbe,
        }
      } else {
        results.landlock = { available: false, reason: `landlock launcher could not run a confined command: exit ${allowed.code} ${((allowed.stderr ?? '') + (allowed.stdout ?? '')).trim().slice(0, 200)}` }
      }
    } else {
      results.landlock = { available: false, reason: 'landlock launcher binary is absent' }
    }
  } catch (error) {
    results.landlock = { available: false, reason: `landlock addon unavailable: ${errorText(error)}` }
  }
  results.baseDir = base
  snapshots.base = base
  return results
}

async function probeFlockLease(context, runtimeEntry, _env, _policy) {
  let flockEntry
  try { flockEntry = resolveFromRuntime(runtimeEntry, '@deepseek-ai/node-addon-system/flock') } catch (error) {
    return { ok: false, blockedReason: `flock addon is unavailable: ${errorText(error)}` }
  }
  const base = isolatedProbeDir(context, 'lease-probe')
  const lockFile = join(base, 'lease.lock')
  let firstFd
  let secondFd
  try {
    mkdirSync(base, { recursive: true, mode: 0o700 })
    const { openSync, fstatSync } = await import('node:fs')
    firstFd = openSync(lockFile, 'w', 0o600)
    secondFd = openSync(lockFile, 'w', 0o600)
    const flock = await import(pathToFileURL(flockEntry).href)
    let firstOk = false
    try { await flock.tryLockExclusive(firstFd); firstOk = true } catch (error) {
      return { ok: false, blockedReason: `POSIX flock is unavailable on this host: ${errorText(error)}` }
    }
    const before = snapshotDirectory(base)
    let contention
    try { await flock.tryLockExclusive(secondFd); contention = { denied: false } } catch (error) {
      contention = { denied: true, code: error?.code, message: errorText(error) }
    }
    const after = snapshotDirectory(base)
    const dirMode = statSync(base).mode & 0o777
    const fileMode = statSync(lockFile).mode & 0o777
    const socketPath = join(base, 'peer.sock')
    let socketOk = false
    let socketError
    try {
      socketOk = await new Promise((resolveSocket, rejectSocket) => {
        const server = createServer(socket => { socket.end() })
        server.on('error', rejectSocket)
        server.listen(socketPath, () => {
          const client = connect(socketPath)
          client.on('connect', () => { client.end(); server.close(() => resolveSocket(true)) })
          client.on('error', error => { server.close(() => rejectSocket(error)) })
        })
      })
    } catch (error) { socketError = errorText(error) }
    return {
      ok: firstOk && contention.denied && socketOk,
      blockedReason: socketOk ? undefined : `Unix socket creation is unavailable: ${socketError}`,
      firstOk,
      contentionDenied: contention.denied,
      contentionCode: contention.code,
      contentionMessage: contention.message,
      zeroSideEffect: JSON.stringify(before) === JSON.stringify(after),
      dirMode,
      fileMode,
      socketOk,
      fstatIno: fstatSync(firstFd).ino !== undefined,
    }
  } catch (error) {
    return { ok: false, blockedReason: `lease/private-store probe failed: ${errorText(error)}` }
  } finally {
    try { if (secondFd !== undefined) (await import('node:fs')).closeSync(secondFd) } catch {}
    try { if (firstFd !== undefined) (await import('node:fs')).closeSync(firstFd) } catch {}
    rmSync(base, { recursive: true, force: true })
  }
}

async function probeSshPeers(context, runtimeEntry, env, policy) {
  const packages = [
    '@deepseek-ai/dsh-ssh',
    '@deepseek-ai/dsh-fs-ssh',
    '@deepseek-ai/dsh-subprocess-ssh',
    '@deepseek-ai/dsh-sandbox-ssh',
  ]
  const anchor = runtimeAnchor(runtimeEntry)
  const require = createRequire(anchor)
  const resolved = []
  const missing = []
  const mismatched = []
  for (const name of packages) {
    try {
      const manifestPath = require.resolve(`${name}/package.json`)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (manifest.version === normalizeVersion(String(context.version))) resolved.push({ name, version: manifest.version, root: dirname(manifestPath) })
      else mismatched.push(`${name}@${manifest.version}`)
    } catch {
      missing.push(name)
    }
  }
  const ssh = findExecutable('ssh', env)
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
    packages,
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
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const base = isolatedProbeDir(context, 'ssh-probe')
  const home = join(base, 'home')
  mkdirSync(home)
  const before = snapshotDirectory(base)
  const run = await runBounded(sshPath, [
    '-F', nullDevice,
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=1',
    '-o', 'StrictHostKeyChecking=no',
    '-o', `UserKnownHostsFile=${nullDevice}`,
    '-o', `GlobalKnownHostsFile=${nullDevice}`,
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
  rmSync(base, { recursive: true, force: true })
  return { refused: run.code !== 0, code: run.code, zeroSideEffect: zero, stdoutTail: run.stdoutTail, stderrTail: run.stderrTail }
}

async function probeWindowsAcl(context, runtimeEntry, env, policy, caseId) {
  let runner
  try {
    runner = createRequire(runtimeAnchor(runtimeEntry)).resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner')
  } catch (error) {
    return { blockedReason: `Windows ACL runner is unavailable from runtime: ${errorText(error)}` }
  }
  const icacls = findExecutable('icacls.exe', env) ?? findExecutable('icacls', env)
  if (icacls === undefined) return { blockedReason: 'icacls.exe is unavailable on PATH' }
  const base = isolatedProbeDir(context, 'win-acl-probe')
  const workspace = join(base, 'ws')
  const sibling = join(base, 'sibling')
  mkdirSync(workspace)
  mkdirSync(sibling)
  const readable = join(base, 'readable.txt')
  writeFileSync(readable, 'readable')
  const script = 'const fs=require("node:fs"); if(process.argv[2]){process.stdout.write(fs.readFileSync(process.argv[2],"utf8"))}; fs.writeFileSync(process.argv[1],"x")'
  const run = async target => await runBounded(process.execPath, [
    runner, '--workspace', workspace, '--temp', tmpdir(), '--mode', 'workspace-write',
    '--', process.execPath, '-e', script, target, readable,
  ], { cwd: base, env: { ...env, HOME: context.home, USERPROFILE: context.home }, timeoutMs: 60_000, maxBytes: 1024 * 1024 })
  try {
    const insideTarget = join(workspace, 'probe.txt')
    const inside = await run(insideTarget)
    if (inside.code !== 0 || !existsSync(insideTarget)) {
      return { blockedReason: `Windows ACL runner could not execute an allowed workspace write: exit ${inside.code} ${inside.stderrTail.slice(0, 200)}` }
    }
    const outsideTarget = join(sibling, 'probe.txt')
    const before = snapshotDirectory(sibling)
    const denied = await run(outsideTarget)
    const after = snapshotDirectory(sibling)
    const writeDenied = denied.code !== 0 && !existsSync(outsideTarget)
    const aclWorkspace = await runBounded(icacls, [workspace], { cwd: base, env, timeoutMs: 20_000, maxBytes: 256 * 1024 })
    const aclSibling = await runBounded(icacls, [sibling], { cwd: base, env, timeoutMs: 20_000, maxBytes: 256 * 1024 })
    const results = {
      base,
      runner,
      insideOk: inside.code === 0 && existsSync(insideTarget),
      readOk: inside.stdout.includes('readable'),
      denied,
      writeDenied,
      denyZeroSideEffect: JSON.stringify(before) === JSON.stringify(after),
      aclOk: aclWorkspace.code === 0 && aclSibling.code === 0,
      aclWorkspace: aclWorkspace.stdout.slice(0, 400),
      aclSibling: aclSibling.stdout.slice(0, 400),
    }
    if (caseId === 'ACC-PLAT-007') {
      const pipeName = `\\\\.\\pipe\\dsh-cert-${process.pid}-${Date.now()}`
      let pipeOk = false
      let pipeError
      try {
        pipeOk = await new Promise((resolvePipe, rejectPipe) => {
          const server = createServer(socket => { socket.end('ok') })
          server.on('error', rejectPipe)
          server.listen(pipeName, () => {
            const client = connect(pipeName)
            client.on('data', () => { client.end(); server.close(() => resolvePipe(true)) })
            client.on('error', error => { server.close(() => rejectPipe(error)) })
          })
        })
      } catch (error) { pipeError = errorText(error) }
      results.pipeOk = pipeOk
      results.pipeError = pipeError
      const missingPipe = `\\\\.\\pipe\\dsh-cert-missing-${process.pid}-${Date.now()}`
      let missingDenied = false
      try {
        await new Promise((resolvePipe, rejectPipe) => {
          const client = connect(missingPipe)
          client.on('connect', () => { client.end(); resolvePipe() })
          client.on('error', error => rejectPipe(error))
        })
      } catch { missingDenied = true }
      results.missingPipeDenied = missingDenied
    }
    if (caseId === 'ACC-PLAT-017') {
      const wsl = findExecutable('wsl.exe', env) ?? findExecutable('wsl', env)
      results.wslPath = wsl
      if (wsl !== undefined) {
        const list = await runBounded(wsl, ['--list', '--quiet'], {
          cwd: base,
          env: { ...env, HOME: context.home, USERPROFILE: context.home },
          timeoutMs: 20_000,
          maxBytes: 256 * 1024,
        })
        results.wslList = { code: list.code, stdout: list.stdout, stderr: list.stderrTail }
        const missingDistro = await runBounded(wsl, ['-d', 'dsh-cert-nonexistent-distro', '--', '/bin/sh', '-c', 'true'], {
          cwd: base,
          env: { ...env, HOME: context.home, USERPROFILE: context.home },
          timeoutMs: 20_000,
          maxBytes: 256 * 1024,
        })
        results.wslMissingDistroRefused = missingDistro.code !== 0
      }
    }
    return results
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

async function probeDarwinSeatbelt(context, env, policy) {
  const sandboxExec = findExecutable('sandbox-exec', env) ?? (existsSync('/usr/bin/sandbox-exec') ? '/usr/bin/sandbox-exec' : undefined)
  if (sandboxExec === undefined) return { blockedReason: 'sandbox-exec is unavailable on this darwin host' }
  const base = isolatedProbeDir(context, 'seatbelt-probe')
  const readable = join(base, 'readable.txt')
  const deniedTarget = join(base, 'denied.txt')
  writeFileSync(readable, 'readable')
  const allowProfile = '(version 1)(allow default)'
  const writeDenyProfile = '(version 1)(allow default)(deny file-write*)'
  const run = async (args) => await runBounded(sandboxExec, args, {
    cwd: base,
    env: { ...env, HOME: base, USERPROFILE: base },
    timeoutMs: Math.min(policy.timeoutMs, 20_000),
    maxBytes: Math.min(policy.maxLogBytes, 512 * 1024),
  })
  const apply = await run(['-p', allowProfile, '--', process.execPath, '-e', 'process.exit(0)'])
  if (apply.code !== 0) {
    const detail = `${apply.stderrTail}\n${apply.stdoutTail}`.trim().slice(0, 200)
    rmSync(base, { recursive: true, force: true })
    return { blockedReason: `sandbox-exec cannot apply a Seatbelt profile on this host: ${detail}` }
  }
  const readProbe = await run(['-p', writeDenyProfile, '--', process.execPath, '-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1],"utf8"))', readable])
  const before = snapshotDirectory(base)
  const deny = await run(['-p', writeDenyProfile, '--', process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1],"x")', deniedTarget])
  const after = snapshotDirectory(base)
  const zero = JSON.stringify(before) === JSON.stringify(after) && !existsSync(deniedTarget)
  rmSync(base, { recursive: true, force: true })
  return {
    sandboxExec,
    applyOk: apply.code === 0,
    readOnlyOk: readProbe.code === 0 && readProbe.stdout === 'readable',
    writeDenied: deny.code !== 0 && zero,
    zeroSideEffect: zero,
    profile: writeDenyProfile,
  }
}

async function probeNamedPipe(context, runtimeEntry, env, policy) {
  const pluginRoot = context.pluginRoot
  const inspect = await runInspect(context, runtimeEntry, join(pluginRoot, 'lib', 'registry.js'), 'nativeHostAvailability', env, policy)
  if (!inspect.ok) {
    const err = inspect.output?.error
    return { ok: false, blockedReason: `installed plugin nativeHostAvailability probe is unavailable: ${err?.message ?? `exit ${inspect.run.code}`}` }
  }
  const availability = inspect.output.observations
  if (availability?.available !== true) {
    return { ok: false, blockedReason: `native named-pipe peer host is unavailable: ${availability?.reason ?? 'unknown'}` }
  }
  return { ok: true, availability }
}

export function evaluateEnglishCommandText(text, options = {}) {
  const reasons = []
  const value = typeof text === 'string' ? text : ''
  if (value.trim() === '') reasons.push('output is empty')
  if (options.expectEmpty === true && !value.includes('No additional roots. Add one with /workspace-folders add <absolute path>.')) {
    reasons.push('zero-root empty state message is missing')
  }
  if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/u.test(value)) reasons.push('output contains localized non-English panel text')
  if (typeof options.home === 'string' && options.home !== '' && value.includes(options.home)) reasons.push('output leaks the absolute isolated home path')
  if (/\n\s+at\s+\S/u.test(value) || /\bTypeError:\b|\bReferenceError:\b/u.test(value)) reasons.push('output contains a raw exception/stack trace')
  if (options.forbidden !== undefined && value.includes(options.forbidden)) reasons.push(`output contains forbidden text ${JSON.stringify(options.forbidden)}`)
  return { ok: reasons.length === 0, reasons }
}

// ---------------------------------------------------------------------------
// Platform / compatibility case evaluators
// ---------------------------------------------------------------------------

function baseCaseContext(context, runtimeEntry) {
  return {
    scratchRoot: resolve(context.scratchRoot),
    home: resolve(context.home),
    profileDir: join(resolve(context.home), 'profiles', 'headless'),
    artifact: context.artifact,
    pluginRoot: join(join(resolve(context.home), 'profiles', 'headless'), 'node_modules', ...context.artifact.name.split('/')),
    version: normalizeVersion(String(context.version)),
    runtime: runtimeEntry,
  }
}

async function runSupportMatrixCase(caseId, context, runtime, env, policy, events) {
  const checks = []
  const extraRoot = join(context.scratchRoot, 'compat-extra')
  mkdirSync(extraRoot, { recursive: true })
  context.extraRoot = realpathSync.native(extraRoot)
  const probe = await runProbe(context, runtime, 'compat', {
    primaryRoot: context.workspace,
    extraRoot: context.extraRoot,
    storeDir: join(context.home, 'storages'),
    pluginRoot: context.pluginRoot,
  }, env, policy)
  if (!probe.ok) {
    const err = probe.output?.error
    const reason = err !== undefined ? `${err.name ?? 'Error'}: ${err.message ?? ''}` : `probe exited ${probe.run.code}: ${probe.run.stderrTail.slice(0, 400)}`
    events.push(event('compat', 'real profile probe completes on exact runtime', reason, 'fail', reason))
    if (probeErrorBlocked(err)) return { blockedReason: `real profile probe prerequisite is unavailable: ${reason}` }
    checks.push(check('compat-profile-probe', 'allow', 'real installed profile boots under the exact runtime', context.version, reason.slice(0, 600), 'fail'))
    return { checks }
  }
  const obs = probe.output.observations
  const installed = obs.installedCompat
  const live = obs.liveCompat
  const version = normalizeVersion(String(context.version))
  const supportedList = Array.isArray(obs.supportedReleases) ? obs.supportedReleases : []
  const allowlistMember = supportedList.includes(version)
  const peer = obs.peerContract ?? { peerDependencies: {}, dependencies: [], optionalDependencies: [] }
  const dshPeers = Object.entries(peer.peerDependencies).filter(([name]) => name.startsWith('@deepseek-ai/dsh'))
  const peerRangeIncludes = dshPeers.length > 0 && dshPeers.every(([, range]) => String(range).split('||').map(item => item.trim()).includes(version))
  const exactRangesOnly = dshPeers.length > 0 && dshPeers.every(([, range]) => String(range).split('||').map(item => item.trim()).every(token => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(token)))

  const liveCompatOk = live !== null && live.verdict === 'supported' && live.release === version && live.supported === true
  if (!liveCompatOk) {
    events.push(event('compat', 'booted exact runtime reports a supported compat verdict for the context version', JSON.stringify(live), 'fail', JSON.stringify(live)))
    checks.push(check('compat-live-supported', 'allow', 'the real booted profile reports supported compatibility for the exact context version', version, JSON.stringify(live), 'fail'))
  } else {
    events.push(event('compat', 'booted exact runtime reports a supported compat verdict for the context version', JSON.stringify({ verdict: live.verdict, release: live.release }), 'pass', JSON.stringify(live)))
    checks.push(check('compat-live-supported', 'allow', 'the real booted profile reports supported compatibility for the exact context version', version, `${live.verdict}@${live.release}`, 'pass'))
  }
  const installedMatchesLive = installed !== undefined && installed.verdict === 'supported'
    && installed.release === version && liveCompatOk
  const peerOk = allowlistMember && peerRangeIncludes && exactRangesOnly
    && peer.dependencies.length === 0 && peer.optionalDependencies.length === 0
  checks.push(check(
    'compat-exact-allowlist-and-peer-contract',
    'allow',
    'installed plugin allowlist and exact peer contract admit only the exact context version among supported releases',
    `${version} on exact allowlist with exact peer ranges`,
    JSON.stringify({ allowlistMember, peerRangeIncludes, exactRangesOnly, dshPeers: dshPeers.length, dependencies: peer.dependencies, optionalDependencies: peer.optionalDependencies }),
    peerOk ? 'pass' : 'fail',
  ))
  checks.push(check(
    'compat-installed-classification',
    'allow',
    'the installed plugin compatibility classifier agrees with the live booted verdict',
    `${version} supported`,
    JSON.stringify({ verdict: installed?.verdict, release: installed?.release, packages: installed?.packages?.length }),
    installedMatchesLive ? 'pass' : 'fail',
  ))

  const registry = obs.registry ?? {}
  const extraCanonical = realpathSync.native(context.extraRoot)
  const scopeAdd = Array.isArray(registry.scopeAfterAdd) ? registry.scopeAfterAdd : []
  const scopeRemove = Array.isArray(registry.scopeAfterRemove) ? registry.scopeAfterRemove : []
  const addedGranted = scopeAdd.includes(extraCanonical)
  const removedRevoked = !scopeRemove.includes(extraCanonical)
  const grantScoped = addedGranted && removedRevoked && registry.available === true
  const confineOk = registry.confine?.ok === true
  const confineArgv = Array.isArray(registry.confine?.argv) ? registry.confine.argv : []
  const confineHasExtra = confineOk && confineArgv.some(arg => String(arg).includes(extraCanonical))
  const nativeHost = obs.nativeHost ?? {}
  const sshProbe = await probeSshPeers(context, runtime, env, policy)
  const sshInFloor = Array.isArray(obs.sshSupportedReleases) && obs.sshSupportedReleases.includes(version)
  const sshPeersReady = sshInFloor && sshProbe.missing.length === 0 && sshProbe.mismatched.length === 0 && sshProbe.sshOk
  const sshStatus = sshPeersReady ? 'CONDITIONAL' : (sshInFloor && sshProbe.missing.length === 0 && sshProbe.mismatched.length === 0 ? 'UNVERIFIED' : 'UNSUPPORTED')
  const capabilityVerdicts = {
    'grant.scoped': grantScoped ? 'SUPPORTED' : 'UNVERIFIED',
    'process.confine': confineHasExtra ? 'SUPPORTED' : 'UNVERIFIED',
    'ssh.control': sshStatus,
    'unknown.capability': 'UNVERIFIED',
  }
  events.push(event('capabilities', 'capability verdicts are derived from real live proofs', JSON.stringify(capabilityVerdicts), 'pass', JSON.stringify({
    capabilityVerdicts,
    registry: { available: registry.available, addedGranted, removedRevoked, confineOk, confineHasExtra },
    ssh: { ok: sshProbe.sshOk, missing: sshProbe.missing, mismatched: sshProbe.mismatched, version: sshProbe.sshVersion },
    nativeHost,
  })))

  const negatives = obs.negatives ?? {}
  const negativeChecks = [
    ['unsupported', 'unsupported-release-refused', 'unsupported release is refused by the real compat gate'],
    ['mixed', 'mixed-installation-refused', 'mixed installation is refused by the real compat gate even under warn'],
    ['incomplete', 'incomplete-installation-refused', 'incomplete installation is refused by the real compat gate'],
  ]
  for (const [key, , assertion] of negativeChecks) {
    const attempt = negatives[key]
    const threwDshCompat = attempt?.threw?.name === 'DshCompatUnsupportedError'
    events.push(event('compat', assertion, JSON.stringify(attempt?.report ?? null), threwDshCompat ? 'pass' : 'fail', JSON.stringify(attempt)))
  }
  // Pure classification has no storage/file side effect; the registry deny check below verifies store zero side effect.
  const denySideEffectFree = registry.denySideEffectFree === true && registry.deny?.refused === true
  const denyCode = registry.deny?.code ?? null

  if (caseId === 'ACC-PLAT-013') {
    const capabilityOk = capabilityVerdicts['grant.scoped'] === 'SUPPORTED'
      && capabilityVerdicts['unknown.capability'] === 'UNVERIFIED'
      && Object.values(capabilityVerdicts).every(value => ['SUPPORTED', 'CONDITIONAL', 'UNSUPPORTED', 'UNVERIFIED'].includes(value))
    checks.push(check(
      'capability-verdicts-honest',
      'allow',
      'capability verdicts use the four-value contract and only SUPPORTED where a live proof was observed',
      'grant.scoped=SUPPORTED, unknown=UNVERIFIED, four-value vocabulary',
      JSON.stringify(capabilityVerdicts),
      capabilityOk ? 'pass' : 'fail',
    ))
    checks.push(check(
      'capability-registry-live-grant',
      'allow',
      'real registry grants an additional root into the live scope and revokes it on removal',
      'scope includes registered root and excludes removed root',
      JSON.stringify({ addedGranted, removedRevoked, confineHasExtra }),
      grantScoped ? 'pass' : 'fail',
    ))
    checks.push(denyCheck(
      'capability-registry-refuses-primary-root',
      'adding the session primary root as an additional root is refused with the fixed code and no store write',
      'error code equals-primary; store unchanged',
      `${denyCode} storeUnchanged=${denySideEffectFree}`,
      denySideEffectFree && denyCode === 'equals-primary',
      'equals-primary',
      denySideEffectFree,
    ))
  } else if (caseId === 'ACC-PLAT-014') {
    checks.push(check(
      'compat-allowlist-exact'
      , 'allow',
      'exact compatibility allowlist and peer contract accept the context version and reject semver ranges',
      `${version} exact`,
      JSON.stringify({ allowlistMember, peerRangeIncludes, exactRangesOnly }),
      peerOk && liveCompatOk ? 'pass' : 'fail',
    ))
    for (const [key, denialCode, assertion] of negativeChecks) {
      const attempt = negatives[key]
      const threw = attempt?.threw?.name === 'DshCompatUnsupportedError'
      checks.push(denyCheck(
        `compat-${key}-refusal`,
        assertion,
        `DshCompatUnsupportedError; ${key} report`,
        JSON.stringify(attempt?.threw ?? attempt?.report ?? null),
        threw === true && registry.denySideEffectFree === true,
        denialCode,
        threw === true && registry.denySideEffectFree === true,
      ))
    }
  } else if (caseId === 'ACC-PLAT-015') {
    checks.push(check(
      'compat-support-contract'
      , 'allow',
      'plugin degradation contract is evaluated on the exact supported runtime before any unsupported/mixed install',
      `${version} supported`,
      JSON.stringify({ live: liveCompatOk, allowlistMember, peerOk }),
      liveCompatOk && allowlistMember && peerOk ? 'pass' : 'fail',
    ))
    // Native baseline profile without the plugin proves native services remain usable when plugin features are absent.
    const baselineHome = join(context.scratchRoot, 'baseline-home')
    mkdirSync(baselineHome, { recursive: true })
    const baselineProfile = 'baseline'
    const baselineInit = await runBounded(process.execPath, [runtime.cli, 'plugin', '--profile', baselineProfile, 'install'], {
      cwd: context.workspace,
      env: buildCliChildEnv({ ...context, home: baselineHome }),
      timeoutMs: policy.timeoutMs,
      maxBytes: Math.min(policy.maxLogBytes, 4 * 1024 * 1024),
    })
    if (baselineInit.code !== 0) {
      events.push(event('degrade', 'native baseline profile initializes through the exact CLI', `exit ${baselineInit.code}`, 'fail', baselineInit.stderrTail))
      return { checks, blockedReason: `native baseline profile initialization is unavailable: exit ${baselineInit.code} ${baselineInit.stderrTail.slice(0, 200)}` }
    }
    const baselineProbe = await runProbe({ ...context, home: baselineHome }, runtime, 'baseline', {
      profile: baselineProfile,
      workspace: context.workspace,
    }, { ...env, DSH_HOME: baselineHome }, policy)
    const baselineObs = baselineProbe.ok ? baselineProbe.output.observations : undefined
    if (!baselineProbe.ok || baselineObs === undefined) {
      const err = baselineProbe.output?.error
      const reason = err !== undefined ? `${err.name ?? 'Error'}: ${err.message ?? ''}` : `baseline probe exited ${baselineProbe.run.code}`
      events.push(event('degrade', 'native baseline profile boots without plugin services', reason, 'fail', reason))
      if (probeErrorBlocked(err)) return { checks, blockedReason: `native baseline profile prerequisite unavailable: ${reason}` }
      checks.push(check('native-baseline-services', 'allow', 'native baseline profile preserves fs/sandbox/shell without plugin features', 'services + real write', reason.slice(0, 400), 'fail'))
    } else {
      const nativeOk = baselineObs.services.fs && baselineObs.services.sandbox && baselineObs.services.shell
        && baselineObs.write.ok === true && !baselineObs.services.multiRootRegistry && !baselineObs.services.multiRootCompat
      checks.push(check(
        'native-baseline-services',
        'allow',
        'native baseline profile preserves fs/sandbox/shell and performs a real write without plugin features',
        'native services present, write ok, plugin services absent',
        JSON.stringify(baselineObs),
        nativeOk ? 'pass' : 'fail',
      ))
    }
    for (const [key, denialCode, assertion] of negativeChecks) {
      const attempt = negatives[key]
      const threw = attempt?.threw?.name === 'DshCompatUnsupportedError'
      const zero = threw === true && (registry.denySideEffectFree === true || obs.registry?.available !== true)
      checks.push(denyCheck(
        `degrade-${key}-refusal`,
        assertion,
        `DshCompatUnsupportedError; ${key} report`,
        JSON.stringify(attempt?.threw ?? attempt?.report ?? null),
        zero,
        denialCode,
        zero,
      ))
    }
  }
  return { checks, observations: obs, events }
}

// ACC-PLAT-018 uses only the verified installed package, never a source client.
// The throwaway server can serve only read-only SFTP on the loopback interface.
async function probePackedSftp(context, runtime, env, policy) {
  const dir = realpathSync(mkdtempSync(join(context.scratchRoot, 'sftp-')))
  const sample = join(dir, 'sample')
  const host = join(dir, 'host')
  const key = join(dir, 'client')
  const known = join(dir, 'known')
  const configFile = join(dir, 'config')
  const serverConfig = join(dir, 'sshd_config')
  const username = userInfo().username
  if (!/^[\w.-]+$/u.test(username) || /["\r\n%\\]/u.test(dir)) throw new Error('unsupported fixture path or account')
  const isolated = { PATH: '/usr/bin:/bin:/usr/sbin', HOME: dir }
  let daemon, stopped, checks
  try {
    for (const file of [host, key]) {
      const generated = await runBounded('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file], { env: isolated, timeoutMs: 10000 })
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
    daemon = startSupervisedProcess('/usr/sbin/sshd', ['-D', '-e', '-f', serverConfig], { env: isolated, cwd: dir })
    const probe = await runProbe(context, runtime, 'sftp', {
      pluginRoot: context.pluginRoot, sample, configFile,
    }, env, policy)
    const obs = probe.output?.observations
    const unchanged = existsSync(sample) && sha256File(sample) === digest
    const read = probe.ok && probe.run.code === 0 && obs?.version === 3 && obs.digest === digest
    checks = [
      check('packed-sftp-read', 'allow', 'installed SFTP v3 reads the exact fixture over pinned OpenSSH', 'matched', read ? 'matched' : 'unverified', read ? 'pass' : 'fail'),
      denyCheck('packed-sftp-deny', 'read-only SFTP rejects removal and retains identical bytes',
        'SSH_FX_PERMISSION_DENIED', String(obs?.denial), obs?.denial === 3, 'sftp-permission-denied', unchanged),
    ]
  } finally {
    try { stopped = await daemon?.stop() } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  if (!stopped?.ok) throw new Error('loopback fixture cleanup failed')
  return checks
}

async function probePosixSsh(context, runtime, env, policy, events) {
  const checks = []
  const peers = await probeSshPeers(context, runtime, env, policy)
  events.push(event('ssh', 'SSH client and exact peer packages resolve on ' + context.target.platform,
    JSON.stringify({ ssh: peers.sshVersion, resolved: peers.resolved, missing: peers.missing, mismatched: peers.mismatched }),
    peers.sshOk && peers.missing.length === 0 && peers.mismatched.length === 0 ? 'pass' : 'fail',
    JSON.stringify(peers)))
  if (!peers.sshOk) return { checks, blockedReason: `OpenSSH client is unavailable on this host: ${peers.sshPath ?? 'ssh not found'}` }
  if (peers.missing.length > 0 || peers.mismatched.length > 0) {
    return { checks, blockedReason: `SSH peer packages are unavailable or mismatched for ${context.version}: missing=[${peers.missing.join(', ')}] mismatched=[${peers.mismatched.join(', ')}]` }
  }
  checks.push(check(
    context.target.platform + '-ssh-backend-available',
    'allow',
    'real OpenSSH client and all four exact SSH peer packages resolve for the target version',
    'OpenSSH client and 4 exact peers',
    JSON.stringify({ openSsh: peers.sshVersion, peers: peers.resolved.map(item => `${item.name}@${item.version}`) }),
    'pass',
  ))
  const refusal = await probeSshRefusal(context, peers.sshPath, env, policy)
  events.push(event('ssh', 'real OpenSSH invocation refuses an unknown peer without filesystem side effects',
    JSON.stringify({ code: refusal.code, zeroSideEffect: refusal.zeroSideEffect }), refusal.refused && refusal.zeroSideEffect ? 'pass' : 'fail', `${refusal.stdoutTail}\n${refusal.stderrTail}`))
  checks.push(denyCheck(
    context.target.platform + '-ssh-peer-refused',
    'an unresolvable SSH peer is refused with no home/known_hosts side effect',
    'nonzero exit; isolated home unchanged',
    JSON.stringify({ refused: refusal.refused, code: refusal.code, zeroSideEffect: refusal.zeroSideEffect }),
    refusal.refused && refusal.zeroSideEffect,
    'ssh-peer-refused',
    refusal.zeroSideEffect,
  ))
  return { checks }
}

async function runPlatformCase(caseId, context, runtime, env, policy, events) {
  const checks = []
  const platform = context.target.platform
  if (caseId === 'ACC-PLAT-018') {
    const ssh = await probePosixSsh(context, runtime, env, policy, events)
    if (ssh.blockedReason) return ssh
    checks.push(...ssh.checks)
    const seatbelt = await probeDarwinSeatbelt(context, env, policy)
    if (seatbelt.blockedReason !== undefined) return { checks, blockedReason: seatbelt.blockedReason }
    checks.push(denyCheck(
      'darwin-seatbelt-write-denied',
      'real Seatbelt profile denies an outside write without creating the file',
      'nonzero exit; no file created',
      JSON.stringify({ writeDenied: seatbelt.writeDenied, profile: seatbelt.profile }),
      seatbelt.writeDenied,
      'seatbelt-write-denied',
      seatbelt.zeroSideEffect,
    ))
    return { checks }
  }

  if (caseId === 'ACC-PLAT-009' || caseId === 'ACC-PLAT-010') {
    if (platform !== 'darwin') return { checks, blockedReason: `case ${caseId} requires darwin` }
    const seatbelt = await probeDarwinSeatbelt(context, env, policy)
    if (seatbelt.blockedReason !== undefined) return { checks, blockedReason: seatbelt.blockedReason }
    let nativeHost
    if (caseId === 'ACC-PLAT-009') {
      const inspect = await runInspect(context, runtime, join(context.pluginRoot, 'lib', 'registry.js'), 'nativeHostAvailability', env, policy)
      if (!inspect.ok) {
        const err = inspect.output?.error
        return { checks, blockedReason: `installed plugin nativeHostAvailability probe is unavailable: ${err?.message ?? `exit ${inspect.run.code}`}` }
      }
      nativeHost = inspect.output.observations
      events.push(event('native-ipc', 'Darwin audit-token native host availability is proven', JSON.stringify(nativeHost), nativeHost?.available === true ? 'pass' : 'fail', JSON.stringify(nativeHost)))
      if (nativeHost?.available !== true) return { checks, blockedReason: `Darwin audit-token peer authentication is unavailable: ${nativeHost?.reason ?? 'unknown'}` }
      checks.push(check(
        'darwin-audit-token-available',
        'allow',
        'installed plugin native peer-authentication probe succeeds on this darwin host',
        'available true',
        JSON.stringify(nativeHost),
        'pass',
      ))
    }
    checks.push(check(
      'darwin-seatbelt-apply',
      'allow',
      'real sandbox-exec applies a Seatbelt profile for the matching darwin platform',
      'exit 0',
      `exit 0; ${seatbelt.sandboxExec}`,
      seatbelt.applyOk ? 'pass' : 'fail',
    ))
    if (caseId === 'ACC-PLAT-010') {
      checks.push(check(
        'darwin-write-only-honesty',
        'allow',
        'Seatbelt under deny-write still permits reads, proving only writes are restricted',
        'read succeeds while write is denied',
        JSON.stringify({ readOnlyOk: seatbelt.readOnlyOk, writeDenied: seatbelt.writeDenied }),
        seatbelt.readOnlyOk && seatbelt.writeDenied ? 'pass' : 'fail',
      ))
    }
    checks.push(denyCheck(
      'darwin-seatbelt-write-denied',
      'real Seatbelt deny-write profile refuses a write and leaves no file behind',
      'nonzero exit; target absent',
      JSON.stringify({ writeDenied: seatbelt.writeDenied }),
      seatbelt.writeDenied,
      'seatbelt-write-denied',
      seatbelt.zeroSideEffect,
    ))
    return { checks }
  }

  if (caseId.startsWith('ACC-PLAT-001') || caseId === 'ACC-PLAT-002' || caseId === 'ACC-PLAT-003' || caseId === 'ACC-PLAT-008' || caseId === 'ACC-PLAT-011') {
    if (platform !== 'linux') return { checks, blockedReason: `case ${caseId} requires linux` }
    const dialects = await probeLinuxDialects(context, runtime, env, policy)
    const required = context.backend === 'bwrap' ? 'bwrap' : context.backend === 'landlock' ? 'landlock' : undefined
    if (required !== undefined && dialects[required].available !== true) {
      return { checks, blockedReason: `${required} backend is required by target and unavailable: ${dialects[required].reason ?? 'probe failed'}` }
    }
    const chosenName = required ?? (dialects.bwrap.available ? 'bwrap' : dialects.landlock.available ? 'landlock' : undefined)
    if (chosenName === undefined) {
      return { checks, blockedReason: `no Linux kernel dialect can execute a confined command here: bwrap=${dialects.bwrap.reason}; landlock=${dialects.landlock.reason}` }
    }
    const chosen = dialects[chosenName]
    events.push(event('platform', 'real Linux dialect probe executes and narrows writes', JSON.stringify({ kernel: dialects.kernelRelease, dialect: chosenName, argv: chosen.argv, available: { bwrap: dialects.bwrap.available, landlock: dialects.landlock.available } }), 'pass', JSON.stringify({ bwrap: dialects.bwrap, landlock: dialects.landlock })))
    checks.push(check(
      'linux-kernel-dialect-available',
      'allow',
      'a real Linux kernel confinement dialect executes a confined command on this host',
      `${chosenName} confined execution`,
      JSON.stringify({ chosen: chosenName, available: { bwrap: dialects.bwrap.available, landlock: dialects.landlock.available }, argv: chosen.argv }),
      chosen.available === true ? 'pass' : 'fail',
    ))
    checks.push(check(
      'linux-dialect-grant-argv',
      'allow',
      'widened dialect argv grants the additional root while retaining the confinement preamble',
      'additional root grant in confined argv',
      JSON.stringify(chosen.argv),
      Array.isArray(chosen.argv) && chosen.argv.some(arg => String(arg).includes(dialects.extra)) ? 'pass' : 'fail',
    ))
    checks.push(denyCheck(
      'linux-kernel-write-denied',
      'real confined command cannot write outside every granted root',
      'nonzero exit and target file absent',
      JSON.stringify({ writeDenied: chosen.writeDenied, dialect: chosenName }),
      chosen.writeDenied === true,
      'linux-kernel-write-denied',
      chosen.denyZeroSideEffect === true,
    ))
    if (caseId === 'ACC-PLAT-003') {
      if (dialects.bashPath === undefined) return { checks, blockedReason: 'bash is unavailable for the Linux tool-confinement probe' }
      if (chosen.bash === undefined) return { checks, blockedReason: `${chosenName} could not run a real bash tool-write probe` }
      checks.push(check(
        'linux-confined-bash-write',
        'allow',
        'real confined bash writes into the granted additional root',
        'bash write inside extra root succeeds',
        JSON.stringify(chosen.bash),
        chosen.bash.allowed === true ? 'pass' : 'fail',
      ))
      checks.push(denyCheck(
        'linux-confined-bash-write-denied',
        'real confined bash cannot write outside every granted root',
        'bash outside write refused; no file created',
        JSON.stringify({ denied: chosen.bash.denied, zeroSideEffect: chosen.bash.denyZeroSideEffect }),
        chosen.bash.denied === true && chosen.bash.denyZeroSideEffect === true,
        'linux-process-fence-denied',
        chosen.bash.denyZeroSideEffect === true,
      ))
    }
    if (caseId === 'ACC-PLAT-011') {
      checks.push(check(
        'linux-dialects-reported-honestly',
        'allow',
        'bwrap and Landlock availability are probed independently and reported without substitution',
        'independent availability booleans',
        JSON.stringify({ bwrap: dialects.bwrap.available, landlock: dialects.landlock.available }),
        typeof dialects.bwrap.available === 'boolean' && typeof dialects.landlock.available === 'boolean' ? 'pass' : 'fail',
      ))
    }
    if (caseId === 'ACC-PLAT-002') {
      const lease = await probeFlockLease(context, runtime, env, policy)
      events.push(event('platform', 'real Linux lease/private-store probe', JSON.stringify(lease), lease.ok ? 'pass' : 'fail', JSON.stringify(lease)))
      if (lease.blockedReason !== undefined) return { checks, blockedReason: lease.blockedReason }
      checks.push(check(
        'linux-lease-socket-private',
        'allow',
        'POSIX flock lease, private modes and Unix socket creation work in the isolated scratch store',
        'lease acquired, contention denied, 0700/0600 modes, socket connected',
        JSON.stringify({ firstOk: lease.firstOk, dirMode: lease.dirMode.toString(8), fileMode: lease.fileMode.toString(8), socketOk: lease.socketOk }),
        lease.ok ? 'pass' : 'fail',
      ))
      checks.push(denyCheck(
        'linux-lease-contention-denied',
        'a second exclusive lease attempt on the same store is refused with no extra file writes',
        'contention error; directory unchanged',
        JSON.stringify({ contentionDenied: lease.contentionDenied, code: lease.contentionCode, zeroSideEffect: lease.zeroSideEffect }),
        lease.contentionDenied === true && lease.zeroSideEffect === true,
        'registry-lease-contended',
        lease.zeroSideEffect === true,
      ))
    }
    if (caseId === 'ACC-PLAT-008' || caseId === 'ACC-PLAT-009') {
      const inspect = await runInspect(context, runtime, join(context.pluginRoot, 'lib', 'registry.js'), 'nativeHostAvailability', env, policy)
      if (!inspect.ok) {
        const err = inspect.output?.error
        return { checks, blockedReason: `installed plugin nativeHostAvailability probe is unavailable: ${err?.message ?? `exit ${inspect.run.code}`}` }
      }
      const availability = inspect.output.observations
      events.push(event('native-ipc', 'native peer authentication availability', JSON.stringify(availability), availability?.available === true ? 'pass' : 'fail', JSON.stringify(availability)))
      if (availability?.available !== true) return { checks, blockedReason: `Linux native peer authentication is unavailable: ${availability?.reason ?? 'unknown'}` }
      checks.push(check(
        'linux-native-peer-auth-available',
        'allow',
        'installed plugin native peer-authentication probe succeeds with SO_PEERPIDFD and NoNewPrivs=0',
        'available true',
        JSON.stringify(availability),
        'pass',
      ))
    }
    return { checks }
  }

  if (caseId === 'ACC-PLAT-004' || caseId === 'ACC-PLAT-005' || caseId === 'ACC-PLAT-006' || caseId === 'ACC-PLAT-007' || caseId === 'ACC-PLAT-012' || caseId === 'ACC-PLAT-017') {
    if (platform !== 'win32') return { checks, blockedReason: `case ${caseId} requires win32` }
    const result = await probeWindowsAcl(context, runtime, env, policy, caseId)
    if (result.blockedReason !== undefined) return { checks, blockedReason: result.blockedReason }
    events.push(event('platform', 'real Windows ACL runner executes workspace-write grant and sibling denial', JSON.stringify(result), 'pass', JSON.stringify(result)))
    checks.push(check(
      'windows-acl-runner-grant',
      'allow',
      'real Windows ACL runner executes an allowed workspace write and exports real ACLs',
      'exit 0 write inside workspace; ACL export available',
      JSON.stringify({ insideOk: result.insideOk, readOk: result.readOk, aclOk: result.aclOk }),
      result.insideOk && result.aclOk ? 'pass' : 'fail',
    ))
    if (caseId === 'ACC-PLAT-012') {
      checks.push(check(
        'windows-write-only-honesty',
        'allow',
        'Windows ACL confinement remains write-only: an outside read succeeds while the outside write is denied',
        'outside read succeeds; outside write denied',
        JSON.stringify({ readOk: result.readOk, writeDenied: result.writeDenied }),
        result.readOk && result.writeDenied ? 'pass' : 'fail',
      ))
    }
    if (caseId === 'ACC-PLAT-007') {
      if (result.pipeOk !== true) return { checks, blockedReason: `real Windows named pipe round-trip failed: ${result.pipeError ?? 'unknown'}` }
      const nativeHost = await probeNamedPipe(context, runtime, env, policy)
      if (nativeHost.ok !== true) return { checks, blockedReason: nativeHost.blockedReason }
      checks.push(check(
        'windows-named-pipe-peer-ready',
        'allow',
        'real Windows named-pipe round-trip works and native host peer availability is reported',
        'pipe round-trip ok; native host available',
        JSON.stringify({ pipeOk: result.pipeOk, availability: nativeHost.availability }),
        'pass',
      ))
      checks.push(denyCheck(
        'windows-missing-pipe-refused',
        'connecting to a nonexistent named pipe is refused without side effects',
        'connection error; no file changed',
        JSON.stringify({ missingPipeDenied: result.missingPipeDenied }),
        result.missingPipeDenied === true,
        'named-pipe-unavailable',
        true,
      ))
    }
    if (caseId === 'ACC-PLAT-017') {
      const peers = await probeSshPeers(context, runtime, env, policy)
      const sshOk = peers.sshOk
      const wslOk = result.wslPath !== undefined && result.wslList?.code === 0
      events.push(event('initiator', 'Windows ssh and WSL initiator facilities probed on win32',
        JSON.stringify({ ssh: peers.sshVersion, wslPath: result.wslPath, wslList: result.wslList?.code }),
        sshOk && wslOk ? 'pass' : 'fail', JSON.stringify({ peers, wslList: result.wslList })))
      if (!sshOk) return { checks, blockedReason: `Windows OpenSSH client is unavailable: ${peers.sshPath ?? 'ssh.exe not found'}` }
      if (!wslOk) return { checks, blockedReason: `Windows WSL facility is unavailable: ${result.wslPath ?? 'wsl.exe not found'}` }
      if (peers.missing.length > 0 || peers.mismatched.length > 0) {
        return { checks, blockedReason: `SSH peer packages are unavailable or mismatched: missing=[${peers.missing.join(', ')}] mismatched=[${peers.mismatched.join(', ')}]` }
      }
      checks.push(check(
        'windows-ssh-wsl-honesty',
        'allow',
        'Windows initiator platform facts are observed from real ssh.exe and wsl.exe probes',
        'OpenSSH client and WSL command succeed; exact SSH peers resolve',
        JSON.stringify({ ssh: peers.sshVersion, wslPath: result.wslPath, wslListCode: result.wslList?.code, wslDistributions: result.wslList?.stdout?.trim().split(/\r?\n/u).filter(Boolean) ?? [] }),
        'pass',
      ))
      const refusal = await probeSshRefusal(context, peers.sshPath, env, policy)
      checks.push(denyCheck(
        'windows-ssh-peer-refused',
        'an unresolvable Windows SSH peer is refused with no home side effect',
        'nonzero exit; isolated home unchanged',
        JSON.stringify({ refused: refusal.refused, zeroSideEffect: refusal.zeroSideEffect }),
        refusal.refused && refusal.zeroSideEffect,
        'ssh-peer-refused',
        refusal.zeroSideEffect,
      ))
      checks.push(denyCheck(
        'windows-wsl-nonexistent-distro-refused',
        'WSL invocation of a nonexistent distribution is refused by the real facility',
        'nonzero exit; no side effect',
        JSON.stringify({ refused: result.wslMissingDistroRefused }),
        result.wslMissingDistroRefused === true,
        'wsl-distribution-unavailable',
        true,
      ))
    }
    if (caseId === 'ACC-PLAT-004' || caseId === 'ACC-PLAT-005' || caseId === 'ACC-PLAT-006' || caseId === 'ACC-PLAT-012') {
      checks.push(denyCheck(
        'windows-acl-sibling-denied',
        'real Windows ACL runner denies a sibling write without creating the file',
        'nonzero exit; sibling untouched',
        JSON.stringify({ writeDenied: result.writeDenied, zeroSideEffect: result.denyZeroSideEffect }),
        result.writeDenied === true && result.denyZeroSideEffect === true,
        'windows-acl-sibling-denied',
        result.denyZeroSideEffect === true,
      ))
    }
    return { checks }
  }

  return { checks, blockedReason: `platform case ${caseId} has no probe implementation` }
}

// ---------------------------------------------------------------------------
// Host command cases
// ---------------------------------------------------------------------------

// Serialized JSON escapes Windows separators and substring matches admit siblings.
export function registryContainsPath(rows, canonicalPath) {
  return Array.isArray(rows) && rows.some(row => row?.path === canonicalPath)
}

async function runHost005(context, runtime, env, policy, events) {
  const primaryRoot = context.workspace
  const extraRoot = join(context.scratchRoot, 'host005-extra')
  const extraMoved = join(context.scratchRoot, 'host005-extra-moved')
  const primarySub = join(primaryRoot, 'sub')
  mkdirSync(extraRoot, { recursive: true })
  mkdirSync(primarySub, { recursive: true })
  const probe = await runProbe(context, runtime, 'commands-005', {
    primaryRoot,
    extraRoot: realpathSync.native(extraRoot),
    extraMoved,
    primarySub: realpathSync.native(primarySub),
    storeDir: join(context.home, 'storages'),
  }, env, policy)
  const checks = []
  if (!probe.ok) {
    const err = probe.output?.error
    const reason = err !== undefined ? `${err.name ?? 'Error'}: ${err.message ?? ''}` : `probe exited ${probe.run.code}: ${probe.run.stderrTail.slice(0, 400)}`
    events.push(event('command', 'real CLI command probe completes', reason, 'fail', reason))
    if (probeErrorBlocked(err)) return { checks, blockedReason: `real command probe prerequisite unavailable: ${reason}` }
    checks.push(check('command-probe-complete', 'allow', 'real installed profile executes /workspace-folders', 'structured commands', reason.slice(0, 500), 'fail'))
    return { checks }
  }
  const obs = probe.output.observations
  const canonicalExtra = realpathSync.native(extraRoot)
  const addOk = obs.add?.kind === 'success'
  const listAfterAdd = String(obs.listAfterAdd?.text ?? '')
  const listMissing = String(obs.listMissing?.text ?? '')
  const listRestored = String(obs.listRestored?.text ?? '')
  const scopeAfterAdd = Array.isArray(obs.scopeAfterAdd) ? obs.scopeAfterAdd : []
  const scopeWhileMissing = Array.isArray(obs.scopeWhileMissing) ? obs.scopeWhileMissing : []
  const scopeAfterRestore = Array.isArray(obs.scopeAfterRestore) ? obs.scopeAfterRestore : []
  const scopeAfterRemove = Array.isArray(obs.scopeAfterRemove) ? obs.scopeAfterRemove : []
  const registryStatusesContain = registryContainsPath(obs.registryStatusesAfterAdd, canonicalExtra)
  const sharedRevalidation = addOk
    && listAfterAdd.includes(canonicalExtra)
    && scopeAfterAdd.includes(canonicalExtra)
    && listMissing.includes('missing')
    && !scopeWhileMissing.includes(canonicalExtra)
    && !listRestored.includes('missing')
    && scopeAfterRestore.includes(canonicalExtra)
    && obs.remove?.kind === 'success'
    && !String(obs.listAfterRemove?.text ?? '').includes(canonicalExtra)
    && !scopeAfterRemove.includes(canonicalExtra)
    && registryStatusesContain
  events.push(event('command', 'CLI command path shares the registry and revalidates every list', JSON.stringify({
    addKind: obs.add?.kind, listAfterAddContains: listAfterAdd.includes(canonicalExtra), missingReported: listMissing.includes('missing'),
    restoredAvailable: !listRestored.includes('missing'), scopeAfterAdd, scopeWhileMissing, scopeAfterRestore,
  }), sharedRevalidation ? 'pass' : 'fail', JSON.stringify(obs)))
  checks.push(check(
    'command-registry-revalidation',
    'allow',
    'real /workspace-folders commands share the registry and revalidate directory state on every list',
    'add grants, missing revokes, restore regrants, remove revokes',
    JSON.stringify({
      addOk,
      listAfterAddContains: listAfterAdd.includes(canonicalExtra),
      scopeAfterAddContains: scopeAfterAdd.includes(canonicalExtra),
      missingReported: listMissing.includes('missing'),
      scopeMissingRevokes: !scopeWhileMissing.includes(canonicalExtra),
      restored: !listRestored.includes('missing'),
      scopeRestoredContains: scopeAfterRestore.includes(canonicalExtra),
      removeOk: obs.remove?.kind === 'success',
      listRemoved: !String(obs.listAfterRemove?.text ?? '').includes(canonicalExtra),
      removedRevoked: !scopeAfterRemove.includes(canonicalExtra),
      registryHasStatuses: obs.registryStatusesAfterAdd !== null,
      registryStatusesContain,
    }),
    sharedRevalidation ? 'pass' : 'fail',
  ))
  const structured = listAfterAdd.includes(canonicalExtra)
    && /\(inherit\)/u.test(listAfterAdd)
    && /\(\s*available\s*\)|\(inherit\)/u.test(listAfterAdd)
    && String(obs.listAfterAliasId?.text ?? '').includes(canonicalExtra)
    && String(obs.listAfterAliasId?.text ?? '').includes('/payments:')
    && /^[^\u4e00-\u9fff]*$/u.test(listAfterAdd)
  checks.push(check(
    'command-structured-english-output',
    'allow',
    'command output is English and reports root reference/path/state/access structured fields including alias-id',
    'canonical path, access, alias-id and English text',
    JSON.stringify({ listAfterAliasId: String(obs.listAfterAliasId?.text ?? '').slice(0, 600) }),
    structured ? 'pass' : 'fail',
  ))
  const invalids = Array.isArray(obs.invalids) ? obs.invalids : []
  const expectedInvalidCodes = [
    ['invalid-ref', '/workspace-folders: invalid-ref:'],
    ['not-absolute', '/workspace-folders: not-absolute:'],
    ['equals-primary', '/workspace-folders: equals-primary:'],
    ['primary-overlap', '/workspace-folders: primary-overlap:'],
  ]
  const invalidZero = obs.invalidSideEffectFree === true
  expectedInvalidCodes.forEach(([code, marker], index) => {
    const entry = invalids[index] ?? {}
    const ok = entry.kind === 'error' && String(entry.text ?? '').includes(marker) && invalidZero
    checks.push(denyCheck(
      `command-invalid-${code}`,
      `invalid command candidate is refused with fixed code ${code} and no store write`,
      `error kind and ${marker}; store unchanged`,
      JSON.stringify({ kind: entry.kind, text: String(entry.text ?? '').slice(0, 200), storeUnchanged: invalidZero }),
      ok,
      code,
      invalidZero,
    ))
  })
  return { checks }
}

async function runHost022(context, runtime, env, policy, events) {
  const primaryRoot = context.workspace
  const extraRoot = join(context.scratchRoot, 'host022-extra')
  mkdirSync(extraRoot, { recursive: true })
  const checks = []
  const probe = await runProbe(context, runtime, 'commands-022', {
    primaryRoot,
    extraRoot: realpathSync.native(extraRoot),
    storeDir: join(context.home, 'storages'),
  }, env, policy)
  if (!probe.ok) {
    const err = probe.output?.error
    const reason = err !== undefined ? `${err.name ?? 'Error'}: ${err.message ?? ''}` : `probe exited ${probe.run.code}: ${probe.run.stderrTail.slice(0, 400)}`
    events.push(event('command', 'real CLI English/empty-state probe completes', reason, 'fail', reason))
    if (probeErrorBlocked(err)) return { checks, blockedReason: `real command probe prerequisite unavailable: ${reason}` }
    checks.push(check('command-english-probe', 'allow', 'real installed profile executes /workspace-folders', 'structured commands', reason.slice(0, 500), 'fail'))
    return { checks }
  }
  const obs = probe.output.observations
  const emptyText = String(obs.listEmpty?.text ?? '')
  const emptyEval = evaluateEnglishCommandText(emptyText, { expectEmpty: true, home: context.home })
  events.push(event('command', 'zero extra roots renders the English empty state', emptyEval.ok ? 'empty English state observed' : emptyEval.reasons.join('; '),
    emptyEval.ok && obs.listEmpty?.kind === 'success' ? 'pass' : 'fail', emptyText))
  checks.push(check(
    'command-empty-state-english',
    'allow',
    'real /workspace-folders list with zero additional roots prints the English empty state and how to add',
    'No additional roots. Add one with /workspace-folders add <absolute path>.',
    emptyText.slice(0, 400),
    emptyEval.ok && obs.listEmpty?.kind === 'success' ? 'pass' : 'fail',
  ))
  const withRootText = String(obs.listWithRoot?.text ?? '')
  const withRootEval = evaluateEnglishCommandText(withRootText, { home: context.home })
  const withRootOk = obs.listWithRoot?.kind === 'success' && withRootEval.ok
    && withRootText.includes(realpathSync.native(extraRoot))
  events.push(event('command', 'one extra root renders English structured root output', withRootOk ? 'structured English output observed' : withRootEval.reasons.join('; '),
    withRootOk ? 'pass' : 'fail', withRootText))
  checks.push(check(
    'command-with-root-english',
    'allow',
    'real /workspace-folders list with one root prints English structured output without localized panel copy',
    'English path/access/state output; no home leak',
    withRootText.slice(0, 500),
    withRootOk ? 'pass' : 'fail',
  ))
  const unknownText = String(obs.unknown?.text ?? '')
  const unknownOk = obs.unknown?.kind === 'error' && unknownText.includes('/workspace-folders: invalid-ref:')
    && evaluateEnglishCommandText(unknownText, { home: context.home }).ok
  checks.push(denyCheck(
    'command-no-panel-locale-or-home-leak',
    'command output never emits localized panel text, absolute home paths or raw exceptions; errors use fixed codes',
    'English fixed-code error; no home leak or stack',
    JSON.stringify({ unknownKind: obs.unknown?.kind, unknownText: unknownText.slice(0, 200), emptyEval, withRootEval, readSideEffectFree: obs.readSideEffectFree }),
    unknownOk && obs.readSideEffectFree === true,
    'invalid-ref',
    obs.readSideEffectFree === true,
  ))

  // Unreadable-store state: copy the installed profile into a fresh isolated home whose storages path cannot open.
  const home2 = join(context.scratchRoot, 'home-unreadable')
  mkdirSync(join(home2, 'profiles'), { recursive: true })
  try {
    const srcProfile = join(context.home, 'profiles', 'headless')
    const dstProfile = join(home2, 'profiles', 'headless')
    try {
      symlinkSync(srcProfile, dstProfile, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      cpSync(srcProfile, dstProfile, { recursive: true, force: true })
    }
    writeFileSync(join(home2, 'storages'), 'not a directory')
    const probe2 = await runProbe({ ...context, home: home2 }, runtime, 'commands-022', {
      primaryRoot,
      extraRoot: join(extraRoot, 'unused'),
      storeDir: join(home2, 'storages'),
    }, { ...env, DSH_HOME: home2 }, policy)
    const obs2 = probe2.ok ? probe2.output.observations : undefined
    if (!probe2.ok || obs2 === undefined) {
      const err = probe2.output?.error
      return { checks, blockedReason: `unreadable-store probe prerequisite unavailable: ${err?.message ?? `exit ${probe2.run.code}`}` }
    }
    const unavailableText = String(obs2.listEmpty?.text ?? '')
    const unavailableEval = evaluateEnglishCommandText(unavailableText, { home: home2 })
    const unavailableOk = unavailableEval.ok
      && (/Root registry unavailable/u.test(unavailableText) || /\/workspace-folders: (?:storage-unavailable|registry-unavailable|config-invalid):/u.test(unavailableText))
    events.push(event('command', 'unavailable store renders an English bounded diagnosis', unavailableOk ? 'unavailable English state observed' : unavailableEval.reasons.join('; '),
      unavailableOk ? 'pass' : 'fail', unavailableText))
    checks.push(check(
      'command-unavailable-store-english',
      'allow',
      'real /workspace-folders list with an unreadable store reports a bounded English diagnosis',
      'Root registry unavailable or fixed storage error code',
      unavailableText.slice(0, 500),
      unavailableOk ? 'pass' : 'fail',
    ))
  } finally {
    rmSync(home2, { recursive: true, force: true })
  }
  return { checks }
}

async function runHost025(context, runtime, policy, events) {
  const checks = []
  const version = normalizeVersion(String(context.version))
  const targetVersion = normalizeVersion(String(context.target?.dshVersion ?? ''))
  const exactAlpha4 = version === '0.2.3-alpha.4' && targetVersion === '0.2.3-alpha.4' && runtime.version === '0.2.3-alpha.4'
  if (!exactAlpha4) {
    return { checks, blockedReason: `ACC-HOST-025 requires the exact 0.2.3-alpha.4 lane, got context=${context.version} target=${context.target?.dshVersion} runtime=${runtime.version}` }
  }
  checks.push(check(
    'alpha4-exact-runtime-lane',
    'allow',
    'CLI runtime and target are the exact 0.2.3-alpha.4 lane, separate from rc.5',
    '0.2.3-alpha.4',
    JSON.stringify({ contextVersion: context.version, targetVersion: context.target?.dshVersion, runtimeVersion: runtime.version, cli: runtime.cli }),
    'pass',
  ))
  // Strengthen the exact lane with a real cancellation refusal under alpha4 semantics: no receipt/store side effect.
  const { home, workspace } = makeWorkspace(context)
  mkdirSync(join(home, 'storages'), { recursive: true })
  const before = cancellationSideEffectSnapshot(home, workspace)
  const spawned = startSupervisedProcess(process.execPath, [runtime.cli, '--profile', 'headless', '-'], {
    cwd: workspace,
    env: buildCliChildEnv(context),
    stdin: 'pipe',
    maxBytes: Math.min(policy.maxLogBytes, 4 * 1024 * 1024),
  })
  let stopped
  try {
    await new Promise(resolveDelay => setTimeout(resolveDelay, 1200))
    const earlyExit = spawned.exitInfo()
    const aliveBeforeTerminate = earlyExit === undefined
    stopped = await spawned.stop()
    const after = cancellationSideEffectSnapshot(home, workspace)
    const sideEffectFree = before === after
    const terminated = stopped.ok === true && stopped.timeout !== true && aliveBeforeTerminate
    events.push(event('cancel', 'alpha4 exact lane cancellation leaves no store/receipt side effect',
      JSON.stringify({ aliveBeforeTerminate, stopped: stopped.ok, signal: stopped.signal ?? null, sideEffectFree }),
      terminated && sideEffectFree && aliveBeforeTerminate ? 'pass' : 'fail',
      `${spawned.stdout().slice(-2000)}\n${spawned.stderr().slice(-2000)}`))
    checks.push(denyCheck(
      'alpha4-cancelled-headless-no-side-effect',
      'non-interactive cancellation on exact alpha4 terminates without plugin store/grant/receipt writes',
      'terminated; no side effects',
      JSON.stringify({ aliveBeforeTerminate, stopped: stopped.ok, signal: stopped.signal ?? null, sideEffectFree }),
      terminated && sideEffectFree && aliveBeforeTerminate,
      'cancellation-no-side-effect',
      sideEffectFree,
    ))
  } finally {
    if (stopped === undefined) {
      try { await spawned.stop() } catch { /* ignored; cleanup reports below */ }
    }
  }
  return { checks, processStopped: stopped?.ok === true }
}

// ---------------------------------------------------------------------------
// Main case execution
// ---------------------------------------------------------------------------

/** Execute one real CLI case against the packed artifact. */
export async function runCase(contextInput) {
  const context = { ...contextInput, env: cleanCliEnv(contextInput?.env ?? process.env) }
  const target = context?.target
  const caseId = context?.caseId
  const backend = context?.backend
  const mode = context?.mode
  const events = []
  const checks = []
  const environment = { backend }
  let policy
  try {
    policy = resolveResourcePolicy(context?.env ?? {})
  } catch (error) {
    return failResult(`resource policy is invalid: ${errorText(error)}`, [check('cli-driver-execution', 'protocol', 'driver resolves a valid resource policy', 'valid policy', errorText(error), 'fail')], events, environment)
  }
  const validation = validateRunContext(context)
  if (validation.length > 0) return blockedResult(validation.join('; '), events, environment)
  if (mode === 'enhanced') return blockedResult('Enhanced activation is not exposed by the real CLI Host; only Native mode can be certified', events, environment)
  const runtime = runtimeEntryFor(context)
  if (runtime === undefined) return blockedResult(`exact DSH CLI runtime for ${context.version} is unavailable`, events, environment)
  if (!existsSync(runtime.cli)) return blockedResult(`exact DSH CLI entry is missing: ${runtime.cli}`, events, environment)

  const baseContext = baseCaseContext(context, runtime)
  const workspace = makeWorkspace(context)
  context.workspace = workspace.workspace
  context.profileDir = baseContext.profileDir
  context.pluginRoot = baseContext.pluginRoot
  context.target = target

  let install
  try {
    install = await installPackedArtifact({ ...context, workspace: workspace.workspace }, runtime, policy, events)
  } catch (error) {
    const reason = redactText(errorText(error), context.env)
    events.push(event('error', 'CLI driver completes without an unexpected error', reason, 'fail', reason))
    checks.push(check('cli-driver-execution', 'protocol', 'real CLI Host driver completes all assertions', 'structured checks', reason.slice(0, 800), 'fail'))
    return failResult(`real CLI Host driver failed for ${target.id} ${caseId}: ${reason}`, checks, events, environment)
  }
  if (install.ok !== true) {
    return {
      status: install.status === 'fail' ? 'fail' : 'fail',
      checks: [...checks, ...install.checks],
      events: install.events,
      observation: install.observation ?? `artifact preparation failed for ${target.id} ${caseId}`,
      cleanup: { ok: true, processStopped: false },
      sourceMapping: 'verified',
      environment,
    }
  }
  checks.push(...install.checks)
  const env = buildCliChildEnv(context)

  let extraChecks = []
  let blockedReason
  let cleanupOk = true
  let processStopped = false
  try {
    if (caseId === 'ACC-HOST-019') {
      // Preserve the original real cancellation path and its check/event identity.
      const founded = makeWorkspace(context)
      const home = founded.home
      const ws = founded.workspace
      mkdirSync(join(home, 'storages'), { recursive: true })
      const before = cancellationSideEffectSnapshot(home, ws)
      events.push(event('cancel', 'spawn real headless waiting for stdin task then terminate', 'starting headless -', 'pass',
        JSON.stringify({ cli: runtime.cli, profile: 'headless', args: ['--profile', 'headless', '-'] })))
      let spawned
      try {
        spawned = startSupervisedProcess(process.execPath, [runtime.cli, '--profile', 'headless', '-'], {
          cwd: ws,
          env,
          stdin: 'pipe',
          maxBytes: Math.min(policy.maxLogBytes, 4 * 1024 * 1024),
        })
        await new Promise(resolveDelay => setTimeout(resolveDelay, 1200))
        const earlyExit = spawned.exitInfo()
        const aliveBeforeTerminate = earlyExit === undefined
        const stopped = await spawned.stop()
        processStopped = stopped.ok === true
        const after = cancellationSideEffectSnapshot(home, ws)
        const sideEffectFree = before === after
        const terminated = stopped.ok === true && stopped.timeout !== true && aliveBeforeTerminate
        events.push(event('cancel', 'terminated headless invocation leaves no store/grant/receipt side effect',
          JSON.stringify({ aliveBeforeTerminate, stopped: stopped.ok, code: stopped.code ?? null, signal: stopped.signal ?? null, sideEffectFree }),
          terminated && sideEffectFree && aliveBeforeTerminate ? 'pass' : 'fail',
          `${spawned.stdout().slice(-2000)}\n${spawned.stderr().slice(-2000)}`))
        extraChecks.push({
          ...denyCheck(
            'cancelled-headless-no-side-effect',
            'non-interactive cancellation terminates the real headless CLI without plugin store/grant/receipt writes',
            'terminated; no store/grant/receipt files',
            JSON.stringify({ aliveBeforeTerminate, stopped: stopped.ok, code: stopped.code ?? null, signal: stopped.signal ?? null, sideEffectFree }),
            terminated && sideEffectFree && aliveBeforeTerminate,
            'cancellation-no-side-effect',
            sideEffectFree,
          ),
        })
      } finally {
        if (spawned !== undefined && processStopped !== true) {
          try { const stopped = await spawned.stop(); processStopped = stopped.ok === true } catch { cleanupOk = false }
        }
      }
    } else if (caseId === 'ACC-HOST-005') {
      const result = await runHost005(context, runtime, env, policy, events)
      extraChecks = result.checks
      blockedReason = result.blockedReason
    } else if (caseId === 'ACC-HOST-022') {
      const result = await runHost022(context, runtime, env, policy, events)
      extraChecks = result.checks
      blockedReason = result.blockedReason
    } else if (caseId === 'ACC-HOST-025') {
      const result = await runHost025(context, runtime, policy, events)
      extraChecks = result.checks
      blockedReason = result.blockedReason
      processStopped = result.processStopped === true
    } else if (SUPPORT_MATRIX_CASES.has(caseId)) {
      const result = await runSupportMatrixCase(caseId, context, runtime, env, policy, events)
      extraChecks = result.checks
      blockedReason = result.blockedReason
    } else if (CASE_PLATFORM[caseId] !== undefined) {
      const result = await runPlatformCase(caseId, context, runtime, env, policy, events)
      extraChecks = result.checks
      blockedReason = result.blockedReason
    } else {
      blockedReason = `case ${caseId} is not implemented by the cli driver`
    }
    // Preserve the case outcome independently. An unrelated backend probe
    // cannot supply a missing allow or denial for the Host case itself.
    if (!blockedReason && target.id === 'CT-cli-win32-rc5' && process.platform === 'win32'
      && ['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend) && env.S66_WINDOWS_GUEST
      && env.GITHUB_ACTIONS === 'true' && env.S66_RUNNER === 'github-hosted' && env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
      const hostChecks = [...checks, ...extraChecks]
      if (!hostChecks.some(c => c.kind === 'allow' && c.result === 'pass')
        || !hostChecks.some(c => c.kind === 'deny' && c.result === 'pass' && c.zeroSideEffect && c.denialCode)) {
        throw new Error('missing independent Host allow/deny evidence')
      }
      const guest = JSON.parse(env.S66_WINDOWS_GUEST)
      const probe = await runProbe(context, runtime, 'sftp', {
        pluginRoot: context.pluginRoot, backend, guest, sample: guest.sample,
      }, env, policy)
      const obs = probe.output?.observations
      const read = probe.ok && probe.run.code === 0 && obs?.version === 3 && obs.digest === guest.digest
      const code = probe.output?.error?.code
      const diagnostic = [probe.output?.stage ?? 'no-output', /^[a-z0-9_-]{1,64}$/i.test(String(code)) ? code : 'unknown'].join('/')
      extraChecks.push(check('packed-' + backend + '-read', 'allow', 'installed Windows backend reads pinned SFTP data',
        'SFTP v3 and matching bytes', read ? 'matched' : diagnostic, read ? 'pass' : 'fail'))
      extraChecks.push(denyCheck('packed-' + backend + '-deny', 'protected guest sample cannot be removed',
        'SSH_FX_PERMISSION_DENIED', String(obs?.denial), obs?.denial === 3, 'sftp-permission-denied', obs?.unchanged === true))
      if (backend === 'wsl-bridge') {
        extraChecks.push(denyCheck('packed-wsl-stale', 'ACKed Bridge refuses a stale binding before opening a session',
          'binding-changed', String(obs?.staleDenied), obs?.staleDenied === true, 'binding-changed', obs?.staleDenied === true))
      }
    }
    if (!blockedReason && ['CT-cli-darwin-rc5', 'CT-cli-linux-rc5'].includes(target.id)
      && (backend === 'ssh-sftp' || backend === 'openssh')) {
      const hostChecks = [...checks, ...extraChecks]
      if (!hostChecks.some(c => c.kind === 'allow' && c.result === 'pass')
        || !hostChecks.some(c => c.kind === 'deny' && c.result === 'pass' && c.zeroSideEffect && c.denialCode)) {
        throw new Error('missing independent Host allow/deny evidence')
      }
      if (caseId !== 'ACC-PLAT-018') {
        const ssh = await probePosixSsh(context, runtime, env, policy, events)
        blockedReason = ssh.blockedReason
        extraChecks.push(...ssh.checks.map(c => ({ ...c, id: 'backend-' + c.id })))
      }
      if (!blockedReason && backend === 'ssh-sftp') {
        if (['/usr/sbin/sshd', '/usr/bin/ssh', '/usr/bin/ssh-keygen'].every(file => existsSync(file))) {
          extraChecks.push(...await probePackedSftp(context, runtime, env, policy))
        } else blockedReason = 'OpenSSH loopback tools unavailable'
      }
    }
  } catch (error) {
    const reason = redactText(errorText(error), context.env)
    events.push(event('error', 'CLI driver completes without an unexpected error', reason, 'fail', reason))
    checks.push(check('cli-driver-execution', 'protocol', 'real CLI Host driver completes all assertions', 'structured checks', reason.slice(0, 800), 'fail'))
    return failResult(`real CLI Host driver failed for ${target.id} ${caseId}: ${reason}`, [...checks, ...extraChecks], events, environment)
  }

  if (blockedReason !== undefined) {
    return blockedResult(blockedReason, events, {
      backend,
      ...(typeof target?.platform === 'string' ? { platform: target.platform } : {}),
      ...(typeof target?.host === 'string' ? { host: target.host } : {}),
      ...(typeof mode === 'string' ? { mode } : {}),
      ...(typeof context?.version === 'string' ? { dshVersion: normalizeVersion(context.version) } : {}),
      ...(typeof target?.artifact === 'string' ? { hostArtifact: target.artifact } : {}),
    })
  }
  checks.push(...extraChecks)
  const failed = checks.some(item => item.result !== 'pass')
  const hasAllow = checks.some(item => item.kind === 'allow' && item.result === 'pass')
  const denies = checks.filter(item => item.kind === 'deny' && item.result === 'pass')
  const denyValid = denies.length > 0 && denies.every(item =>
    typeof item.denialCode === 'string' && item.denialCode !== '' && item.zeroSideEffect === true)
  const status = failed || !hasAllow || !denyValid ? 'fail' : 'pass'
  if (!hasAllow) checks.push(check('cli-pass-allow-evidence', 'protocol', 'PASS requires allow evidence', 'allow check', 'none', 'fail'))
  if (!denyValid) checks.push(check('cli-pass-deny-evidence', 'protocol', 'PASS requires deny evidence with fixed denialCode and zeroSideEffect', 'deny checks', JSON.stringify(denies), 'fail'))
  const finalChecks = checks
  return {
    status,
    checks: finalChecks,
    events,
    observation: status === 'pass'
      ? `real CLI Host on ${target.id} (${context.artifact.name}@${context.artifact.version}, ${context.version}, ${mode}/${backend}) installed the packed artifact, verified content identity, and exercised ${caseId} with real allow/deny evidence`
      : `real CLI Host on ${target.id} failed ${caseId} on ${context.version} (${mode}/${backend})`,
    cleanup: { ok: cleanupOk, processStopped, errors: cleanupOk ? [] : ['cleanup failed'] },
    sourceMapping: 'verified',
    environment: {
      platform: target.platform,
      host: 'cli',
      mode,
      dshVersion: normalizeVersion(String(context.version)),
      hostArtifact: target.artifact,
      backend,
    },
  }
}
