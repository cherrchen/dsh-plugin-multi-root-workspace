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

import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  opendirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, connect } from 'node:net'
import { homedir, release as osRelease, tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { parse } from 'yaml'
import { ALIAS_PACKAGE_NAME, SCOPED_PACKAGE_NAME } from '../artifact-parity.mjs'
import { readBounded } from '../bounded-read.mjs'
import { ensureProfileCopyImport } from '../dsh-runtime.mjs'
import {
  boundedText,
  normalizeVersion,
  reportedDshVersion,
  redactText,
  runBounded,
} from '../certification-execution.mjs'
import { resolveResourcePolicy } from '../resource-policy.mjs'
export { commandReadUnchanged, evaluateEnglishCommandText, invalidCommandObserved, unavailableCommandObserved } from './cli-command.mjs'
import { isolatedStorePrivate } from './mandatory-capabilities.mjs'
import {
  findExecutable,
  probeGuestSftp,
  probePackedSftp,
  probeSshPeers,
  probeSshRefusal,
  runProbe,
  runtimeAnchor,
  snapshotDirectory,
} from './remote-fixtures.mjs'

export { findExecutable, probeSshRefusal } from './remote-fixtures.mjs'
// Private deployment entry points. runCase has no authority to attach a
// deployment, and never interprets these diagnostics as managed evidence.
export { createCliPlanProbe, inspectRetiredCliStore } from './cli-plan.mjs'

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
    return { ok: false, reasons: ['artifact tarball does not exist'] }
  }
  const directory = mkdtempSync(join(tmpdir(), 'dsh-cert-a-'))
  function rejectStage(reason) {
    try {
      rmSync(directory, { recursive: true, force: true })
      return { ok: false, reasons: [reason] }
    } catch {
      return { ok: false, reasons: [reason], directory, cleanupError: 'staging directory removal failed' }
    }
  }
  try {
    const staged = join(directory, 'a.tgz')
    const before = sha256File(artifact.tarball)
    if (typeof artifact.tarballSha256 === 'string' && artifact.tarballSha256 !== '' && before !== artifact.tarballSha256) {
      return rejectStage(`artifact tarball sha256 differs from manifest: ${before}`)
    }
    copyFileSync(artifact.tarball, staged)
    const after = sha256File(staged)
    const bytes = statSync(staged).size
    if (after !== before) {
      return rejectStage(`staged tarball digest mismatch: ${after} != ${before}`)
    }
    if (typeof artifact.bytes === 'number' && artifact.bytes !== bytes) {
      return rejectStage(`artifact tarball bytes differ from manifest: ${bytes}`)
    }
    return { ok: true, staged, directory, sha256: after, bytes }
  } catch {
    return rejectStage('cannot stage artifact tarball')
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

/** Check the ordinary install only. This is not evidence of supervised activation. */
export function evaluateDumpConfig(artifactName, dumpText) {
  const invalid = reason => ({ ok: false, missing: [reason] })
  const names = [SCOPED_PACKAGE_NAME, ALIAS_PACKAGE_NAME]
  if (!names.includes(artifactName) || typeof dumpText !== 'string') return invalid('artifact or dump')
  let rows
  try { rows = parse(dumpText, { logLevel: 'silent' }) } catch { return invalid('valid YAML') }
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) return invalid('loader rows')
  const enabled = row => row.disabled === undefined || row.disabled === false
  for (const [id, name] of [['fs-sandbox', '@deepseek-ai/dsh-fs-sandbox'], ['sandbox', '@deepseek-ai/dsh-sandbox-local']]) {
    const providers = rows.filter(row => row.id === id || row.name === name)
    if (providers.length !== 1 || providers[0].id !== id || providers[0].name !== name || !enabled(providers[0])) return invalid(id)
  }
  const plugin = rows.filter(row => (typeof row.id === 'string' && row.id.startsWith('multi-root-')) ||
    (typeof row.name === 'string' && names.some(name => row.name === name || row.name.startsWith(`${name}/`))))
  const expected = [['multi-root-compat', '/compat'], ['multi-root-client', ''], ['multi-root-auto-review', '/auto-review']]
  if (plugin.length !== expected.length) return invalid('exact cold Native row set')
  for (const [index, [id, suffix]] of expected.entries()) {
    const row = plugin[index]
    if (row.id !== id || row.name !== artifactName + suffix ||
      (id === 'multi-root-auto-review' ? row.disabled !== true || row.required !== true : !enabled(row))) return invalid(id)
  }
  return { ok: true, missing: [] }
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
    // A requested lane is not an activation intent. The ordinary install always starts cold.
    DSH_MULTI_ROOT_MODE: 'native',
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

// Compare exact relative names, including the installed tree and pnpm store.
// A partial walk can reveal a change but cannot establish equality.
function coldSnapshot(home, workspace, artifact, staged, policy) {
  const entries = new Map()
  let complete = true
  const listed = new Set()
  let remaining = policy.temporaryBytes
  let budget = MAX_TARBALL_MEMBERS
  function visit(path, key, depth) {
    try {
      const stat = lstatSync(path, { bigint: true })
      const identity = { dev: stat.dev, ino: stat.ino, mode: stat.mode }
      entries.set(key, identity)
      if (stat.isDirectory()) {
        if (depth >= 32) { complete = false; return }
        const directory = opendirSync(path)
        try {
          for (let entry; (entry = directory.readSync());) {
            if (--budget < 0) { complete = false; return }
            if (entry.name.includes('\uFFFD')) { complete = false; continue }
            visit(join(path, entry.name), key + '/' + entry.name, depth + 1)
          }
          listed.add(key)
        } finally { directory.closeSync() }
      } else if (stat.isSymbolicLink()) {
        if (depth === 0) complete = false
        identity.link = readlinkSync(path, 'base64')
      } else if (stat.isFile()) {
        identity.ctime = stat.ctimeNs
        remaining -= Number(stat.size)
        if (remaining >= 0) identity.digest = sha256Buffer(readBounded(path, policy.maxFileReadBytes))
        else complete = false
      } else complete = false
    } catch (error) {
      complete = false
      if (!entries.has(key) && error.code !== 'ENOENT') entries.set(key, null)
    }
  }
  visit(workspace, 'workspace', 0)
  visit(home, 'home', 0)
  visit(artifact.tarball, 'artifact', 0)
  visit(staged.staged, 'staged', 0)
  // A partial sibling subtree does not hide a new or missing direct entry.
  const absent = key => !entries.has(key) && (!key.includes('/') || listed.has(key.slice(0, key.lastIndexOf('/'))))
  return { entries, complete, absent }
}

function coldEffects(before, after, cleanup) {
  const root = 'home/profiles/headless/cordis.yml'
  // Both pins generate precisely PROFILE_ROOT_CONFIG on first use.
  if (before.absent(root) &&
    after.entries.get(root)?.digest === 'c300dcf2ebc5f02062d6591268d29d3db6fe45e0cb138f5467276fe2ba06076e') {
    after.entries.delete(root)
  }
  let changed = false
  for (const [key, value] of after.entries) {
    const previous = before.entries.get(key)
    if (!previous || !value) {
      if (before.absent(key)) changed = true
      continue
    }
    // Missing digest means an incomplete read, not a content mismatch.
    if (previous.dev !== value.dev || previous.ino !== value.ino || previous.mode !== value.mode ||
      previous.ctime !== value.ctime || previous.link !== value.link ||
      (previous.digest && value.digest && previous.digest !== value.digest)) changed = true
  }
  for (const key of before.entries.keys()) {
    if (after.absent(key)) changed = true
  }
  const complete = before.complete && after.complete && cleanup.processStopped
  return {
    complete,
    check: check('cli-cold-config-effects', 'state', 'ordinary configuration read preserves profile, installed files and workspace',
      'unchanged', changed ? (complete ? 'changed' : 'changed, incomplete') : complete ? 'unchanged' : 'incomplete',
      changed ? 'fail' : complete ? 'pass' : 'not-run'),
  }
}

function exactCliCase(context) {
  return context.caseId === 'ACC-HOST-019' || context.caseId === 'ACC-HOST-025'
}

/** Only a routing decision. It conveys neither a desired mode nor approval. */
export function enhancedCliCase(context) {
  const { target, artifact, version } = context
  return exactCliCase(context) && context.mode === 'enhanced' && target.id === 'CT-cli-linux-alpha4'
    && target.platform === 'linux' && target.host === 'cli' && target.artifact === 'dsh'
    && normalizeVersion(target.dshVersion) === '0.2.3-alpha.4' && normalizeVersion(version) === '0.2.3-alpha.4'
    && [SCOPED_PACKAGE_NAME, ALIAS_PACKAGE_NAME].includes(artifact.name)
}

function blockedResult(reason, events, environment = {}) {
  return {
    status: 'blocked',
    checks: [],
    events: [...events, event('precondition', 'real CLI Host preconditions satisfied', reason, 'not-run', reason)],
    observation: `CLI Host preconditions are not satisfied: ${redactText(reason)}`,
    cleanup: { ok: true, processStopped: false },
    sourceMapping: 'verified',
    ...(Object.keys(environment).length === 0 ? {} : { environment }),
  }
}

function failResult(reason, checks, events, environment = {}, cleanup = { ok: true, processStopped: false }) {
  return {
    status: 'fail',
    checks,
    events,
    observation: redactText(reason),
    cleanup,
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
  if (context.caseId === 'ACC-HOST-019' && !['0.2.2-rc.5', '0.2.3-alpha.4'].includes(version)) {
    reasons.push('ACC-HOST-019 requires a separate exact rc.5 or alpha.4 run')
  }
  if (context.caseId === 'ACC-HOST-025' && version !== '0.2.3-alpha.4') {
    reasons.push('ACC-HOST-025 requires the exact 0.2.3-alpha.4 lane')
  }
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
  return cliRuntimeEvent(run, context.version)
}

// Retain the outcome and fingerprints, never the raw YAML, process tails or
// unexpected version string. runBounded computes these over its captured bytes.
function processEvidence(run) {
  return JSON.stringify({
    stdoutSha256: run.stdoutSha256, stderrSha256: run.stderrSha256,
    stdoutBytes: run.stdoutBytes, stderrBytes: run.stderrBytes,
  })
}

export function cliRuntimeEvent(run, version) {
  const expected = normalizeVersion(String(version))
  const found = reportedDshVersion(run)
  const ok = run.code === 0 && found !== undefined && normalizeVersion(found) === expected
  const actual = ok ? expected : run.timedOut ? 'timeout' : run.overflow ? 'output limit exceeded' :
    run.signal || run.interrupted ? 'version read interrupted' : run.code !== 0 ? `exit ${run.code}` :
      found === undefined ? 'invalid version response' : 'version mismatch'
  return event('runtime', 'exact target DSH CLI reports context.version', actual, ok ? 'pass' : 'fail', processEvidence(run))
}

export function cliConfigEvent(dump, name) {
  const evaluation = evaluateDumpConfig(name, dump.stdout)
  const composed = dump.code === 0 && !dump.timedOut && evaluation.ok
  const actual = dump.interruption ?? (dump.timedOut ? 'timeout' : dump.code !== 0 ? `exit ${dump.code}` :
    evaluation.ok ? 'cold Native composition' : `invalid: ${evaluation.missing.join(', ')}`)
  return event('config', 'headless --dump-config composes the cold Native rows', actual,
    dump.interruption ? 'not-run' : composed ? 'pass' : 'fail', processEvidence(dump))
}

async function installPackedArtifact(context, runtimeEntry, policy, events, cleanup) {
  const staged = stageArtifactTarball(context.artifact)
  if (!staged.ok) {
    if (staged.cleanupError !== undefined) {
      cleanup.ok = false
      cleanup.errors.push(redactText(staged.cleanupError, context.env))
    }
    const checkResult = check(
      'artifact-tarball-staging',
      'artifact',
      'packed artifact tarball is byte-identical when staged at a short temp path',
      `sha256 ${context.artifact.tarballSha256}`,
      staged.reasons.join('; '),
      'fail',
    )
    return { ok: false, status: 'fail', infrastructureFailure: true, checks: [checkResult], events, observation: staged.reasons.join('; ') }
  }
  try {
    const cli = runtimeEntry.cli
    const { home, workspace } = makeWorkspace(context)
    const childEnv = buildCliChildEnv(context)
    ensureProfileCopyImport(home, 'headless')
    events.push(event('install', 'packed artifact stages to a short path and installs into isolated headless profile', `starting real dsh plugin add`, 'pass',
      JSON.stringify({ artifact: context.artifact.name, artifactVersion: context.artifact.version, stagedSha256: staged.sha256, cliPathSha256: sha256Buffer(cli), dshVersion: runtimeEntry.version })))
    const install = await runBounded(process.execPath, [cli, 'plugin', '--profile', 'headless', 'add', staged.staged], {
      cwd: workspace,
      env: childEnv,
      timeoutMs: policy.timeoutMs,
      maxBytes: Math.min(policy.maxLogBytes, 16 * 1024 * 1024),
    })
    events.push(event('install', 'dsh plugin --profile headless add exits 0', `exit ${install.code}${install.timedOut ? ' (timeout)' : ''}`,
      install.code === 0 ? 'pass' : 'fail', processEvidence(install)))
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
    // The installer and the installed manifest may echo private paths or
    // arbitrary content. Keep verification results and digests only.
    const mismatch = 'installed identity verification failed (' + installed.reasons.length + ' reasons)'
    events.push(event('install', 'installed realpath/package identity and packed content match artifact',
      installed.ok ? 'identity verified' : mismatch,
      installed.ok ? 'pass' : 'fail',
      JSON.stringify({
        identity: installed.ok ? installed.identity : undefined,
        realpathSha256: installed.realpath && sha256Buffer(installed.realpath),
        contentDigest: installed.contentDigest,
        contentFiles: installed.contentFiles,
        reasonSha256: installed.reasons.map(sha256Buffer),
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
          mismatch,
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

    const args = [cli, '--profile', 'headless', '--dump-config']
    const options = {
      cwd: workspace,
      env: childEnv,
      timeoutMs: policy.timeoutMs,
      maxBytes: Math.min(policy.maxLogBytes, 16 * 1024 * 1024),
    }
    const snapshot = () => coldSnapshot(home, workspace, context.artifact, staged, policy)
    const before = exactCliCase(context) ? snapshot() : undefined
    const dump = before ? await supervisedDump(args, options, cleanup) : await runBounded(process.execPath, args, options)
    const effects = before && coldEffects(before, snapshot(), cleanup)
    const configEvent = cliConfigEvent(dump, context.artifact.name)
    events.push(configEvent)
    const dumpCheck = check(
      'dump-config-plugin-rows',
      'allow',
      'real dsh --profile headless --dump-config includes the installed plugin composed rows',
      'exit 0 with both native providers and exactly the three cold rows of this artifact',
      configEvent.actual, configEvent.result,
    )
    if (effects && (dump.interruption || !effects.complete)) {
      const checks = [identityCheck, dumpCheck, effects.check]
      const failures = checks.filter(item => item.result === 'fail').map(item => item.id)
      const reasons = [...failures, dump.interruption, ...cleanup.errors]
      if (!effects.complete) reasons.push('incomplete CLI configuration snapshot')
      return {
        ok: false, checks, events, observation: 'CLI preparation failed: ' + reasons.filter(Boolean).join(', '),
        ...(failures.length === 0 && { infrastructureFailure: true }),
      }
    }
    const runtimeEvent = await runExactCliVersion(cli, context, policy)
    events.push(runtimeEvent)
    const versionCheck = check(
      'exact-runtime-version',
      'allow',
      'exact DSH CLI runtime --version equals the requested exact version',
      normalizeVersion(String(context.version)),
      runtimeEvent.actual, runtimeEvent.result,
    )
    const checks = [identityCheck, dumpCheck, versionCheck]
    if (effects) checks.push(effects.check)
    const failures = checks.filter(item => item.result === 'fail')
    return {
      ok: failures.length === 0,
      status: failures.length === 0 ? 'ok' : 'fail',
      ...(failures.length > 0 && { observation: 'CLI preparation failed: ' + failures.map(item => item.id).join(', ') }),
      checks,
      events,
      profileDir,
      home,
      workspace,
      childEnv,
      installed,
    }
  } finally {
    try {
      if (staged.directory !== undefined) rmSync(staged.directory, { recursive: true, force: true })
    } catch {
      cleanup.ok = false
      cleanup.errors.push('staging directory removal failed')
    }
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

// Cold headless boot has no independently bound managed database or unreadable
// Store witness. Ordinary observations can disprove assertions, never certify them.
export function evaluateHost022(observations, events) {
  const checks = []
  const labels = ['empty', 'add', 'populated', 'unknown', 'unknown-reread', 'long', 'long-reread', 'unicode', 'unicode-reread', 'legacy-control']
  const diagnostic = typeof observations?.status === 'string' ? observations.status : ''
  events.push(event('command', 'ordinary installation status (diagnostic only)',
    /^(?:managed-connected \((?:native|enhanced)\)|managed-unavailable|activation-required|initialization-required|migration-required|migration-pending|verification-required|legacy-present|installation-unknown)$/u.test(diagnostic)
      ? diagnostic : 'unavailable', 'not-run', ''))
  const snapshot = state => ({
    kind: ['absent', 'directory', 'file'].includes(state?.kind) ? state.kind : 'incomplete',
    count: Number.isSafeInteger(state?.count) ? state.count : undefined,
    digest: typeof state?.digest === 'string' && /^[a-f0-9]{64}$/u.test(state.digest) ? state.digest : undefined,
  })
  for (const label of labels) {
    const read = observations?.reads?.find(row => row.label === label)
    if (!read) continue
    const before = snapshot(read.legacy?.before)
    const after = snapshot(read.legacy?.after)
    const changed = label !== 'add' && (read.legacyResult === 'changed' ||
      (before.digest && after.digest && (before.digest !== after.digest || before.kind !== after.kind)))
    const failed = read.outcome === 'fail' || changed || read.kind === 'throw'
    const directoryObserved = before.kind === 'directory' && after.kind === 'directory' && before.digest && after.digest
    const summary = JSON.stringify({
      kind: ['success', 'error', 'throw', 'absent'].includes(read.kind) ? read.kind : 'invalid',
      outputSha256: typeof read.outputSha256 === 'string' && /^[a-f0-9]{64}$/u.test(read.outputSha256) ? read.outputSha256 : undefined,
      unavailableText: label === 'legacy-control' ? read.unavailableText === true : undefined,
      textResult: ['pass', 'fail'].includes(read.outcome) ? read.outcome : 'not-run',
      legacy: { before, after },
    })
    events.push(event('command', 'ordinary CLI ' + label + ' output and legacy storages only', summary,
      failed ? 'fail' : directoryObserved && read.outcome === 'pass' ? 'pass' : 'not-run', ''))
    if (failed) checks.push(check('command-ordinary-' + label, 'state',
      'ordinary command response and legacy directory observation', 'bounded English output and stable reads', summary, 'fail'))
  }
  const blockedReason = 'HOST-022 requires independent managed SQLite read and denial observations and a command reply with a proven unreadable Store'
  events.push(event('precondition', 'managed SQLite before and after list and denial', 'unobserved', 'not-run', ''))
  events.push(event('precondition', 'unreadable managed Store and same-run list reply', 'unobserved', 'not-run', ''))
  return { checks, blockedReason }
}

async function runHost022(context, runtime, env, policy, events) {
  const extra = join(context.scratchRoot, 'host022-extra')
  mkdirSync(extra, { recursive: true })
  const probe = await runProbe(context, runtime, 'commands-022', { extraRoot: realpathSync.native(extra) }, env, policy)
  const observations = { reads: [] }
  const exits = []
  function collect(child, phase) {
    const data = child.output?.stage === 'commands-022' ? child.output.observations : undefined
    const rows = Array.isArray(data?.reads) ? data.reads : []
    for (const row of rows) {
      if (!row || (row.label === 'legacy-control') !== (phase === 'control')) continue
      // A failed exit cannot confirm a success or erase an observed failure.
      observations.reads.push(!child.ok && row.outcome === 'pass' ? { ...row, outcome: 'not-run' } : row)
    }
    if (phase === 'initial' && child.ok) observations.status = data?.status
    const missing = probeErrorBlocked(child.output?.error) && !rows.length
    const actual = child.run.timedOut ? 'timeout' : child.run.overflow ? 'output limit exceeded' :
      child.run.interrupted || child.run.signal ? 'interrupted' :
        Number.isInteger(child.run.code) ? 'exit ' + child.run.code : 'exit unconfirmed'
    const result = child.ok ? 'pass' : missing ? 'not-run' : 'fail'
    events.push(event('command', 'ordinary CLI ' + phase + ' probe exit', actual, result, ''))
    if (result === 'fail') exits.push(check('command-' + phase + '-exit', 'protocol',
      'ordinary CLI probe completed with structured output', 'exit 0', actual, 'fail'))
  }
  function finish() {
    const result = evaluateHost022(observations, events)
    // B3 does not seal an infrastructure fault alone as a product failure.
    const infrastructureFailure = exits.length > 0 && result.checks.length === 0
    result.checks.push(...exits)
    return { ...result, infrastructureFailure }
  }
  collect(probe, 'initial')
  if (!probe.ok || !observations.reads.some(row => row.label === 'empty' && row.outcome === 'pass')) return finish()

  // Preserve the ordinary legacy-file control. No Store path or unreadability
  // flag is accepted from the caller. This does not target a managed database.
  const home = mkdtempSync(join(context.scratchRoot, 'legacy-control-'))
  try {
    mkdirSync(join(home, 'profiles'))
    const source = join(context.home, 'profiles', 'headless')
    const copy = join(home, 'profiles', 'headless')
    try { symlinkSync(source, copy, process.platform === 'win32' ? 'junction' : 'dir') }
    catch { cpSync(source, copy, { recursive: true, force: false }) }
    writeFileSync(join(home, 'storages'), 'ordinary file', { flag: 'wx' })
    const control = await runProbe({ ...context, home }, runtime, 'commands-022', {}, env, policy)
    collect(control, 'control')
  } finally { rmSync(home, { recursive: true, force: true }) }
  return finish()
}

// A finite dump needs the same owned group/Job teardown as installation,
// including on a normal exit with descendants still alive. Keep an observed
// POSIX exit distinct from a later cleanup failure in runBounded.
async function supervisedDump(args, options, cleanup) {
  let exit
  const dump = await runBounded(process.execPath, args, {
    ...options, cleanup: true,
    onSpawn(child) {
      child.once('close', (code, signal) => { exit = { code, signal } })
    },
  }).catch(error => ({ error: errorText(error), stdout: '', stdoutTail: '', stderrTail: '' }))
  // The supervisor delivers the first interruption and teardown verdict as
  // structured fields, so neither is inferred from diagnostic text. A bare
  // interruption-shaped message can still name the reason, but it can only
  // attest a stop when an independent receipt already confirmed teardown.
  const suffix = / (?:timed out after \d+ ms|interrupted by (?:SIGINT|SIGTERM|cancelled|overflow))$/u.exec(dump.error ?? '')?.[0]
  const textKind = suffix === undefined ? undefined : suffix.startsWith(' timed out') ? 'timeout' : suffix.endsWith('overflow') ? 'overflow' : 'interrupted'
  const kind = dump.timedOut === true || dump.interrupted === 'timeout' ? 'timeout'
    : dump.interrupted === 'overflow' ? 'overflow'
    : dump.interrupted !== undefined ? 'interrupted'
    : dump.cleanupVerified === true ? textKind
    : undefined
  const closed = Number.isInteger(exit?.code) || !!exit?.signal
  const completed = Number.isInteger(dump.code) && dump.error === undefined && !dump.timedOut && !dump.overflow
  cleanup.processStopped = closed && (completed || (kind !== undefined && dump.cleanupVerified === true))
  if (!cleanup.processStopped) {
    cleanup.ok = false
    // Fixed categories only: raw diagnostics embed private executable and
    // fixture paths that must not reach errors, observation or sealing.
    if (dump.error === undefined) cleanup.errors.push('process exit unconfirmed')
    else if (dump.error.startsWith('Command cleanup failed after: ')) cleanup.errors.push('CLI configuration cleanup failed')
    else if (kind !== undefined || textKind !== undefined) cleanup.errors.push('CLI configuration cleanup unconfirmed')
    else cleanup.errors.push('CLI configuration cleanup failed')
  }
  // The first recorded cause keeps its classification; a later overflow or
  // signal cannot rewrite it.
  if (kind === 'timeout') dump.interruption = 'timeout'
  else if (kind === 'overflow' || (kind === undefined && dump.overflow)) dump.interruption = 'output limit exceeded'
  else if (kind === 'interrupted' || dump.signal || exit?.signal) dump.interruption = 'CLI configuration read interrupted'
  else if (!cleanup.processStopped) {
    if (process.platform !== 'win32' && Number.isInteger(exit?.code) && (exit.code > 0 || dump.code !== undefined)) dump.code = exit.code
    else dump.interruption = 'CLI configuration read unconfirmed'
  }
  return dump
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
    return { infrastructureFailure: true, ...failResult(`resource policy is invalid: ${errorText(error)}`, [check('cli-driver-execution', 'protocol', 'driver resolves a valid resource policy', 'valid policy', errorText(error), 'fail')], events, environment) }
  }
  const validation = validateRunContext(context)
  if (validation.length > 0) return blockedResult(validation.join('; '), events, environment)
  if (mode === 'enhanced' && !enhancedCliCase(context)) {
    return blockedResult('Enhanced CLI requires the exact Linux alpha.4 Host lane and a known package', events, environment)
  }
  const runtime = runtimeEntryFor(context)
  if (runtime === undefined) return blockedResult(`exact DSH CLI runtime for ${context.version} is unavailable`, events, environment)
  if (!existsSync(runtime.cli)) return blockedResult(`exact DSH CLI entry is missing: ${runtime.cli}`, events, environment)

  const baseContext = baseCaseContext(context, runtime)
  let workspace
  try {
    workspace = makeWorkspace(context)
  } catch {
    return { ...blockedResult('cannot prepare isolated CLI workspace', events, environment), infrastructureFailure: true }
  }
  context.workspace = workspace.workspace
  context.profileDir = baseContext.profileDir
  context.pluginRoot = baseContext.pluginRoot
  context.target = target

  const cleanup = { ok: true, processStopped: false, errors: [] }
  let install
  try {
    install = await installPackedArtifact({ ...context, workspace: workspace.workspace }, runtime, policy, events, cleanup)
  } catch (error) {
    const reason = redactText(errorText(error), context.env)
    events.push(event('error', 'CLI driver completes without an unexpected error', reason, 'fail', reason))
    checks.push(check('cli-driver-execution', 'protocol', 'real CLI Host driver completes all assertions', 'structured checks', reason.slice(0, 800), 'fail'))
    return { infrastructureFailure: true, ...failResult(`real CLI Host driver failed for ${target.id} ${caseId}: ${reason}`, checks, events, environment, cleanup) }
  }
  if (install.ok !== true) {
    return {
      status: 'fail',
      ...(install.infrastructureFailure ? { infrastructureFailure: true } : {}),
      checks: [...checks, ...install.checks],
      events: install.events,
      observation: install.observation ?? `artifact preparation failed for ${target.id} ${caseId}`,
      cleanup,
      sourceMapping: 'verified',
      environment,
    }
  }
  checks.push(...install.checks)
  const env = buildCliChildEnv(context)

  let extraChecks = []
  let commandInfrastructureFailure = false
  let blockedReason
  try {
    if (exactCliCase(context)) {
      if (caseId === 'ACC-HOST-025') {
        extraChecks.push(check('alpha4-exact-runtime-lane', 'state', 'independent exact alpha.4 runtime',
          '0.2.3-alpha.4', runtime.version, runtime.version === '0.2.3-alpha.4' ? 'pass' : 'fail'))
      }
      // manageCertifiedProfile selects rc.5 only. No management process,
      // restart confirmation or inherited Host is attached to this entry.
      // Never read a replacement from context, the environment or a dump.
      blockedReason = mode === 'enhanced'
        ? 'Linux alpha.4 Enhanced requires independently approved dual-mode pins, desired version and supervised restart'
        : caseId === 'ACC-HOST-019'
          ? 'pending plan requires the supervised CLI command and receipt ports'
          : 'alpha.4 requires an independently managed CLI command and tool trace'
    } else if (caseId === 'ACC-HOST-005') {
      const result = await runHost005(context, runtime, env, policy, events)
      extraChecks = result.checks
      blockedReason = result.blockedReason
    } else if (caseId === 'ACC-HOST-022') {
      const result = await runHost022(context, runtime, env, policy, events)
      commandInfrastructureFailure = result.infrastructureFailure
      extraChecks = result.checks
      blockedReason = result.blockedReason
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
    const hostReady = extraChecks.every(c => c.result === 'pass')
      && extraChecks.some(c => c.kind === 'allow')
      && extraChecks.some(c => c.kind === 'deny' && c.zeroSideEffect === true && c.denialCode)
    if (!blockedReason && hostReady && target.id === 'CT-cli-win32-rc5' && process.platform === 'win32'
      && ['openssh', 'ssh-sftp', 'wsl-bridge'].includes(backend) && env.S66_WINDOWS_GUEST
      && env.GITHUB_ACTIONS === 'true' && env.S66_RUNNER === 'github-hosted' && env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
      const guest = JSON.parse(env.S66_WINDOWS_GUEST)
      const proof = await probeGuestSftp(context, runtime, env, policy, {
        backend, guest, pluginRoot: context.pluginRoot,
      })
      if (proof.blockedReason !== undefined) blockedReason = proof.blockedReason
      else {
        const obs = proof.obs
        const read = proof.read === true
        const diagnostic = proof.diagnostic
        extraChecks.push(check('packed-' + backend + '-read', 'allow', 'installed Windows backend reads pinned SFTP data',
          'SFTP v3 and matching bytes', read ? 'matched' : diagnostic, read ? 'pass' : 'fail'))
        extraChecks.push(denyCheck('packed-' + backend + '-deny', 'protected guest sample cannot be removed',
          'SSH_FX_PERMISSION_DENIED', String(obs?.denial), obs?.denial === 3, 'sftp-permission-denied', obs?.unchanged === true))
        if (backend === 'wsl-bridge') {
          extraChecks.push(denyCheck('packed-wsl-stale', 'ACKed Bridge refuses a stale binding before opening a session',
            'binding-changed', String(obs?.staleDenied), obs?.staleDenied === true, 'binding-changed', obs?.staleDenied === true))
        }
      }
    }
    if (!blockedReason && hostReady && ['CT-cli-darwin-rc5', 'CT-cli-linux-rc5'].includes(target.id)
      && (backend === 'ssh-sftp' || backend === 'openssh')) {
      if (caseId !== 'ACC-PLAT-018') {
        const ssh = await probePosixSsh(context, runtime, env, policy, events)
        blockedReason = ssh.blockedReason
        extraChecks.push(...ssh.checks.map(c => ({ ...c, id: 'backend-' + c.id })))
      }
      if (!blockedReason && backend === 'ssh-sftp') {
        const sftp = await probePackedSftp(context, runtime, env, policy)
        if (sftp.blockedReason !== undefined) blockedReason = sftp.blockedReason
        else extraChecks.push(...sftp.checks)
      }
    }
  } catch (error) {
    const reason = redactText(errorText(error), context.env)
    events.push(event('error', 'CLI driver completes without an unexpected error', reason, 'fail', reason))
    const observed = [...checks, ...extraChecks]
    const measuredFailure = observed.some(item => item.result === 'fail')
    observed.push(check('cli-driver-execution', 'protocol', 'real CLI Host driver completes all assertions', 'structured checks', reason.slice(0, 800), 'fail'))
    return {
      ...failResult(`real CLI Host driver failed for ${target.id} ${caseId}: ${reason}`, observed, events, environment, cleanup),
      ...(!measuredFailure ? { infrastructureFailure: true } : {}),
    }
  }

  checks.push(...extraChecks)
  // Cold installation exercises the ordinary CLI only. The
  // deployment's read-only index refers to sealed records and cannot supply
  // pre-seal observations. Never take a substitute from the driver context.
  const isolated = isolatedStorePrivate(context.scratchRoot, context.home)
  const workspaceExists = typeof context.workspace === 'string' && existsSync(context.workspace)
  checks.push(check('cli-scratch-isolation', 'state', 'CLI workspace exists and storage stays in scratch',
    'existing workspace and isolated storage', JSON.stringify({ workspaceExists, isolated }),
    workspaceExists && isolated ? 'pass' : 'fail'))
  const failures = checks.filter(item => item.result === 'fail').map(item => item.id)
  const failed = failures.length > 0
  const missing = blockedReason ?? 'independent managed CLI observations unavailable'
  if (!failed) events.push(event('precondition', 'independent CLI case observations', missing, 'not-run', missing))
  return {
    status: failed ? 'fail' : 'blocked',
    ...(commandInfrastructureFailure ? { infrastructureFailure: true } : {}),
    checks,
    events,
    observation: failed
      ? `real CLI Host on ${target.id} failed ${caseId} on ${context.version} (${mode}/${backend}): ${failures.join(', ')}`
      : redactText(missing, context.env),
    cleanup,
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
