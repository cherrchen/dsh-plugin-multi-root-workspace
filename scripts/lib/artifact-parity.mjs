/**
 * Dual-artifact parity and packed-consumer verification (S6-6B / S6-6C).
 *
 * One immutable production build is packed once under the scoped name, then
 * re-packed from a clean staging copy whose only changes are the package name,
 * the patch loader row names and the browser module-loader id. Everything else
 * must stay byte-identical in type, mode, size and SHA-256.
 *
 * @module scripts/lib/artifact-parity
 */

import { createHash } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parse as parseYaml } from 'yaml'
import { ensureTarball, retainArtifact } from './artifact-store.mjs'
import { ENGINEERING_ROOT, recordEngineeringEvent } from './engineering-ledger.mjs'
import { fileSha256, packTarball } from './pack.mjs'
import { resolveResourcePolicy } from './resource-policy.mjs'
import { removeScratchTree } from './smoke-cleanup.mjs'
import { runCommand } from './spawn-child.mjs'
import { openTarGz } from './tar.mjs'

/** Repository root (this file lives in `scripts/lib/`). */
export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

export const SCOPED_PACKAGE_NAME = '@dsh-electron/dsh-plugin-multi-root-workspace'
export const ALIAS_PACKAGE_NAME = 'dsh-plugin-multi-root-workspace'

const PACKAGE_NAMES = Object.freeze([SCOPED_PACKAGE_NAME, ALIAS_PACKAGE_NAME])
export const DUAL_ARTIFACT_ROOT = join(ENGINEERING_ROOT, 'artifacts', 'dual')
export const ALLOWED_DIFF_MEMBERS = Object.freeze([
  'package/package.json',
  'package/cordis.patch.yml',
  'package/lib/client.js',
])

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024

/** Members every bundle must ship — mirrors `scripts/check-pack.mjs` REQUIRED. */
export const REQUIRED_MEMBERS = Object.freeze([
  'package/package.json', 'package/cordis.patch.yml', 'package/README.md',
  'package/README.en.md', 'package/CHANGELOG.md', 'package/CHANGELOG.en.md',
  'package/LICENSE', 'package/THIRD_PARTY_LICENSE', 'package/public/multi-root-mark.svg',
  'package/lib/index.js', 'package/lib/client.js', 'package/lib/windows-runner.js',
  'package/lib/install-ssh-deps.js', 'package/lib/wsl-deployment.js', 'package/lib/wsl-bridge.js',
  'package/scripts/install-ssh-deps.mjs', 'package/scripts/initialize-wsl-bridge.mjs',
  'package/runtime/wsl-bridge/bootstrap.cjs', 'package/runtime/wsl-bridge/package.json',
  'package/runtime/wsl-bridge/package-lock.json', 'package/runtime/windows-askpass/Askpass.cs',
  'package/runtime/windows-askpass/askpass.exe', 'package/scripts/windows-broker/install.ps1',
  'package/scripts/windows-broker/service.cs', 'package/scripts/windows-broker/rights.cs',
])

const ALLOWED_EXTENSIONS = Object.freeze([
  '.js', '.d.ts', '.json', '.md', '.svg', '.yml', '.cjs', '.exe', '.cs', '.ps1', '.mjs', '.lock',
])

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (typeof value === 'string') return Buffer.from(value, 'utf8')
  if (value instanceof Uint8Array) return Buffer.from(value)
  throw new Error('[artifact-parity] file content must be a Buffer or string')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function failureError(prefix, failures) {
  const error = new Error(`${prefix}:\n${failures.map(failure => `  - ${failure}`).join('\n')}`)
  error.failures = failures
  return error
}

function relativeMember(name) {
  return name.startsWith('package/') ? name.slice('package/'.length) : name
}

function memberPath(rel) {
  return `package/${rel}`
}

function looksLikePluginName(name) {
  return PACKAGE_NAMES.some(packageName => name === packageName || name.startsWith(`${packageName}/`))
}

function validateSafeRelativePath(rel) {
  if (rel === '' || rel.includes('\\') || rel.includes('\0') || rel.startsWith('/')
    || /^[A-Za-z]:/u.test(rel)) {
    throw new Error(`[artifact-parity] unsafe member path ${JSON.stringify(rel)}`)
  }
  if (rel.split('/').some(part => part === '' || part === '.' || part === '..')) {
    throw new Error(`[artifact-parity] unsafe member path ${JSON.stringify(rel)}`)
  }
  return rel
}

// ---------------------------------------------------------------------------
// Pure alias transforms
// ---------------------------------------------------------------------------

/**
 * Rewrite only the top-level `name` in a packed package manifest.
 * @param source - manifest text or bytes.
 * @returns the exact manifest with only `name` replaced.
 */
export function transformAliasPackageJson(source) {
  const text = toBuffer(source).toString('utf8')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`[artifact-parity] invalid package.json: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('[artifact-parity] package.json must be a JSON object')
  }
  if (parsed.name !== SCOPED_PACKAGE_NAME) {
    throw new Error(`[artifact-parity] package.json name must be ${SCOPED_PACKAGE_NAME}, got ${JSON.stringify(parsed.name)}`)
  }
  const scopedLiteral = JSON.stringify(SCOPED_PACKAGE_NAME)
  const aliasLiteral = JSON.stringify(ALIAS_PACKAGE_NAME)
  const pattern = new RegExp(`("name"\\s*:\\s*)${escapeRegExp(scopedLiteral)}`, 'gu')
  const matches = text.match(pattern)
  if (matches === null || matches.length !== 1) {
    throw new Error(`[artifact-parity] expected one top-level name field in package.json, found ${matches?.length ?? 0}`)
  }
  const transformed = text.replace(pattern, (_match, prefix) => `${prefix}${aliasLiteral}`)
  const next = JSON.parse(transformed)
  if (next.name !== ALIAS_PACKAGE_NAME || !isDeepStrictEqual({ ...next, name: SCOPED_PACKAGE_NAME }, parsed)) {
    throw new Error('[artifact-parity] package.json transform changed fields other than name')
  }
  return transformed
}

function transformPatchRowName(name) {
  if (typeof name !== 'string') return name
  if (name === SCOPED_PACKAGE_NAME) return ALIAS_PACKAGE_NAME
  if (name.startsWith(`${SCOPED_PACKAGE_NAME}/`)) return `${ALIAS_PACKAGE_NAME}${name.slice(SCOPED_PACKAGE_NAME.length)}`
  return name
}

/** Collect every row of a Cordis patch document (array or object form). */
export function patchRowsFromDocument(document) {
  const rows = []
  const push = value => {
    if (Array.isArray(value)) {
      for (const row of value) if (row !== null && typeof row === 'object') rows.push(row)
    }
  }
  if (Array.isArray(document)) {
    for (const item of document) {
      if (item === null || typeof item !== 'object') continue
      // Operation wrappers: `{ insert: [...] }`, `{ prepend: [...] }`, `{ append: [...] }`.
      push(item.insert)
      push(item.append)
      push(item.prepend)
      if (typeof item.name === 'string') rows.push(item)
    }
  } else if (document !== null && typeof document === 'object') {
    push(document.insert)
    push(document.append)
    push(document.prepend)
    if (typeof document.name === 'string') rows.push(document)
  }
  return rows
}

function parsePatchDocument(source) {
  return parseYaml(source, { logLevel: 'error' })
}

/**
 * Prefix-rewrite every Cordis patch row name; all other bytes stay identical.
 * @param source - cordis.patch.yml text or bytes.
 * @returns the exact patch with only row-name prefixes rewritten.
 */
export function transformAliasCordisPatch(source) {
  const text = toBuffer(source).toString('utf8')
  const pattern = new RegExp(
    `(^[ \\t]*(?:-[ \\t]+)?name:[ \\t]*)(['"]?)${escapeRegExp(SCOPED_PACKAGE_NAME)}(?=/|['"]|[ \\t]|$)`,
    'gmu',
  )
  const rows = patchRowsFromDocument(parsePatchDocument(text))
  const expectedNames = rows.filter(row => typeof row.name === 'string').map(row => row.name)
  const transformed = text.replace(pattern, (_match, prefix, quote) => `${prefix}${quote}${ALIAS_PACKAGE_NAME}`)
  const nextRows = patchRowsFromDocument(parsePatchDocument(transformed))
  const actualNames = nextRows.filter(row => typeof row.name === 'string').map(row => row.name)
  if (expectedNames.length !== actualNames.length) {
    throw new Error('[artifact-parity] cordis.patch.yml transform changed the row count')
  }
  for (let index = 0; index < expectedNames.length; index += 1) {
    if (actualNames[index] !== transformPatchRowName(expectedNames[index])) {
      throw new Error(`[artifact-parity] cordis.patch.yml row ${index} did not transform as expected: ${String(actualNames[index])}`)
    }
  }
  return transformed
}

/**
 * Replace only the browser module-loader id in `lib/client.js`.
 * @param source - client bundle text or bytes.
 * @returns the exact bundle with only the loader id rewritten.
 */
export function transformAliasClient(source) {
  const text = toBuffer(source).toString('utf8')
  const pattern = new RegExp(
    `(\\bid[ \\t]*:[ \\t]*)(['"])${escapeRegExp(SCOPED_PACKAGE_NAME)}\\2`,
    'gu',
  )
  let count = 0
  const transformed = text.replace(pattern, (_match, prefix, quote) => {
    count += 1
    return `${prefix}${quote}${ALIAS_PACKAGE_NAME}${quote}`
  })
  if (count !== 1) {
    throw new Error(`[artifact-parity] expected exactly one browser module-loader id in lib/client.js, found ${count}`)
  }
  return transformed
}

/**
 * Apply the alias transforms to an in-memory package map.
 *
 * Keys are package-relative (`package.json`, `cordis.patch.yml`, `lib/client.js`);
 * `package/`-prefixed keys are accepted and preserved. Every other entry is
 * returned byte-identical.
 * @param files - Map or plain object of path to Buffer/string.
 * @returns a new Map with the same keys.
 */
export function transformAliasFiles(files) {
  const asMap = files instanceof Map
  const input = asMap ? files : new Map(Object.entries(files))
  const prefix = input.has('package/package.json') || input.has('package/cordis.patch.yml') ? 'package/' : ''
  const packageJsonKey = `${prefix}package.json`
  const patchKey = `${prefix}cordis.patch.yml`
  const clientKey = `${prefix}lib/client.js`
  for (const required of [packageJsonKey, patchKey, clientKey]) {
    if (!input.has(required)) throw new Error(`[artifact-parity] alias transform requires ${required}`)
  }
  const output = new Map()
  for (const [path, raw] of input) {
    const content = toBuffer(raw)
    if (path === packageJsonKey) {
      output.set(path, Buffer.from(transformAliasPackageJson(content), 'utf8'))
    } else if (path === patchKey) {
      output.set(path, Buffer.from(transformAliasCordisPatch(content), 'utf8'))
    } else if (path === clientKey) {
      output.set(path, Buffer.from(transformAliasClient(content), 'utf8'))
    } else {
      output.set(path, content)
    }
  }
  return asMap ? output : Object.fromEntries(output)
}

// ---------------------------------------------------------------------------
// Normalization and comparison
// ---------------------------------------------------------------------------

function memberRowFromEntry(path, entry) {
  const content = entry.content === undefined ? undefined : toBuffer(entry.content)
  const size = content === undefined ? entry.size : content.length
  const sha256 = content === undefined ? entry.sha256 : sha256Hex(content)
  if (!Number.isSafeInteger(size) || size < 0) throw new Error(`[artifact-parity] invalid size for ${path}`)
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) {
    throw new Error(`[artifact-parity] missing sha256 for ${path}`)
  }
  const mode = entry.mode ?? 0o644
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw new Error(`[artifact-parity] invalid mode for ${path}`)
  return {
    row: {
      path,
      type: entry.type ?? 'file',
      mode: mode & 0o777,
      size,
      sha256,
    },
    content,
  }
}

function normalizeMapEntry(path, raw) {
  if (Buffer.isBuffer(raw) || typeof raw === 'string' || raw instanceof Uint8Array) {
    return memberRowFromEntry(path, { content: raw })
  }
  if (raw === null || typeof raw !== 'object') throw new Error(`[artifact-parity] invalid entry for ${path}`)
  return memberRowFromEntry(path, raw)
}

/**
 * Normalize a tarball into sorted rows with header-derived mode/type/size/sha.
 * @param tarball - path to the `.tgz`.
 * @returns sorted `{ path, type, mode, size, sha256 }` rows.
 */
export async function normalizeTarball(tarball) {
  const reader = await openTarGz(tarball, { maxArchiveBytes: MAX_ARCHIVE_BYTES })
  const rows = []
  for await (const { entry, content } of reader.contents({ maxBytes: MAX_ARCHIVE_BYTES })) {
    rows.push({
      path: entry.name,
      type: entry.type === '5' ? 'directory' : 'file',
      mode: entry.mode ?? (entry.type === '5' ? 0o755 : 0o644),
      size: entry.size,
      sha256: sha256Hex(content),
    })
  }
  rows.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return rows
}

function rowsDigest(rows) {
  const hash = createHash('sha256')
  for (const row of rows) {
    hash.update(`${row.path}\0${row.type}\0${row.mode}\0${row.size}\0${row.sha256}\n`)
  }
  return hash.digest('hex')
}

/**
 * Compare two normalized member maps.
 *
 * Member sets must match; every member outside `allowedDiffMembers` must have
 * identical type, mode, size and SHA-256; allowed members may differ in
 * size/SHA-256 only (type and mode must still match).
 * @param scopedRows - normalized scoped rows.
 * @param aliasRows - normalized alias rows.
 * @param options - `{ allowedDiffMembers }`.
 * @returns `{ differences, checked }`; throws with every violation.
 */
export function compareNormalizedMembers(scopedRows, aliasRows, {
  allowedDiffMembers = ALLOWED_DIFF_MEMBERS,
} = {}) {
  const allowed = new Set(allowedDiffMembers)
  const scoped = new Map()
  const alias = new Map()
  for (const row of scopedRows) {
    if (scoped.has(row.path)) throw new Error(`[artifact-parity] duplicate scoped member ${row.path}`)
    scoped.set(row.path, row)
  }
  for (const row of aliasRows) {
    if (alias.has(row.path)) throw new Error(`[artifact-parity] duplicate alias member ${row.path}`)
    alias.set(row.path, row)
  }
  const failures = []
  const missingInAlias = [...scoped.keys()].filter(path => !alias.has(path)).sort()
  const extraInAlias = [...alias.keys()].filter(path => !scoped.has(path)).sort()
  if (missingInAlias.length > 0) failures.push(`missing from alias: ${missingInAlias.join(', ')}`)
  if (extraInAlias.length > 0) failures.push(`extra in alias: ${extraInAlias.join(', ')}`)

  const differences = []
  const common = [...scoped.keys()].filter(path => alias.has(path)).sort()
  for (const path of common) {
    const left = scoped.get(path)
    const right = alias.get(path)
    if (left.type !== right.type) failures.push(`${path} type differs (${left.type} != ${right.type})`)
    if (left.mode !== right.mode) failures.push(`${path} mode differs (${left.mode.toString(8)} != ${right.mode.toString(8)})`)
    if (!allowed.has(path)) {
      if (left.size !== right.size) failures.push(`${path} size differs (${left.size} != ${right.size})`)
      if (left.sha256 !== right.sha256) failures.push(`${path} sha256 differs (${left.sha256} != ${right.sha256})`)
    } else if (left.size !== right.size || left.sha256 !== right.sha256) {
      differences.push({
        path,
        scoped: { type: left.type, mode: left.mode, size: left.size, sha256: left.sha256 },
        alias: { type: right.type, mode: right.mode, size: right.size, sha256: right.sha256 },
      })
    }
  }
  if (failures.length > 0) throw failureError('[artifact-parity] normalized member comparison failed', failures)
  return { differences, checked: common.length }
}

// ---------------------------------------------------------------------------
// Artifact policy checks
// ---------------------------------------------------------------------------

function forbiddenMemberReason(rel) {
  if (rel.endsWith('.map')) return 'sourcemap files are not allowed'
  if (rel.startsWith('tests/') || rel.split('/').includes('tests')) return 'test directories are not allowed'
  if (/(^|\/)[^/]+\.(?:spec|test)\.[^/]+$/u.test(rel)) return 'test source is not allowed'
  if (rel === 'lib/remote-broker.js' || rel.startsWith('scripts/ssh-broker/')
    || rel.startsWith('lib/types/remote/broker/')
    || rel === 'lib/types/remote/profile-guard.d.ts'
    || rel === 'lib/types/client/remote-custody.d.ts') {
    return 'personal-only bundle must not ship SSH broker code'
  }
  if (rel.split('/').includes('node_modules')) return 'nested node_modules is not allowed'
  if (rel.split('/').includes('package') || rel === 'package') return 'nested package directories are not allowed'
  if (rel.endsWith('/package.json') && rel !== 'runtime/wsl-bridge/package.json') {
    return 'nested package.json is not allowed'
  }
  return undefined
}

function allowedMemberPath(rel) {
  const base = posix.basename(rel)
  if (base === 'LICENSE' || base === 'THIRD_PARTY_LICENSE') return rel === base || rel === 'src/auto-review/LICENSE'
  if (!ALLOWED_EXTENSIONS.some(extension => rel.endsWith(extension))) return false
  if (rel.endsWith('.ts') && !rel.endsWith('.d.ts')) return false
  if (!rel.includes('/')) {
    return rel === 'package.json' || rel === 'cordis.patch.yml'
      || /^README(?:\.[a-z]{2})?\.md$/u.test(rel)
      || /^CHANGELOG(?:\.[a-z]{2})?\.md$/u.test(rel)
  }
  if (rel.startsWith('src/auto-review/')) return /^README(?:\.[a-z]{2})?\.md$/u.test(base) || base === 'FORK.md'
  if (rel.startsWith('public/')) return rel.endsWith('.svg')
  if (rel.startsWith('locale/')) return rel.endsWith('.json')
  if (rel.startsWith('lib/')) {
    if (rel.startsWith('lib/types/')) return rel.endsWith('.d.ts')
    return rel.endsWith('.js')
  }
  return rel.startsWith('detail/') || rel.startsWith('runtime/') || rel.startsWith('scripts/')
}

function exportTargets(value, targets = []) {
  if (typeof value === 'string') {
    targets.push(value)
  } else if (Array.isArray(value)) {
    for (const nested of value) exportTargets(nested, targets)
  } else if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value)) exportTargets(nested, targets)
  }
  return targets
}

function exportTargetExists(target, relNames) {
  if (!target.startsWith('./')) return false
  if (target.includes('*')) {
    const pattern = new RegExp(`^${target.slice(2).split('*').map(part => escapeRegExp(part)).join('.+')}$`, 'u')
    return relNames.some(name => pattern.test(name))
  }
  return relNames.includes(target.slice(2))
}

function rowTargetForPackage(rowName, packageName, pkg) {
  if (rowName !== packageName && !rowName.startsWith(`${packageName}/`)) return undefined
  const subpath = rowName === packageName ? '.' : `.${rowName.slice(packageName.length)}`
  const entry = subpath === '.' ? (pkg.exports?.['.'] ?? pkg.main) : pkg.exports?.[subpath]
  const file = typeof entry === 'string' ? entry : entry?.default ?? entry?.import
  if (typeof file !== 'string' || !file.startsWith('./')) return undefined
  return memberPath(file.slice(2))
}

function validateArtifact({
  label, packageName, rows, contents,
}) {
  const failures = []
  const names = rows.map(row => row.path)
  const nameSet = new Set(names)
  const relNames = []
  for (const name of names) {
    if (!name.startsWith('package/')) {
      failures.push(`${label}: member ${name} is outside the package root`)
      continue
    }
    const rel = name.slice('package/'.length)
    try {
      validateSafeRelativePath(rel)
    } catch (error) {
      failures.push(`${label}: ${error.message}`)
      continue
    }
    relNames.push(rel)
    const forbidden = forbiddenMemberReason(rel)
    if (forbidden !== undefined) failures.push(`${label}: ${name} rejected (${forbidden})`)
    else if (!allowedMemberPath(rel)) failures.push(`${label}: ${name} is not in the allowed production file set`)
  }
  for (const required of REQUIRED_MEMBERS) {
    if (!nameSet.has(required)) failures.push(`${label}: missing required member ${required}`)
  }
  if (rows.some(row => row.type !== 'file')) {
    failures.push(`${label}: directory members are not expected in a packed artifact`)
  }

  const manifestBuffer = contents.get('package/package.json')
  if (manifestBuffer === undefined) {
    failures.push(`${label}: package/package.json content is unavailable`)
  }
  let pkg
  if (manifestBuffer !== undefined) {
    try {
      pkg = JSON.parse(manifestBuffer.toString('utf8'))
    } catch (error) {
      failures.push(`${label}: invalid package/package.json (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  if (pkg !== undefined) {
    if (pkg.name !== packageName) failures.push(`${label}: package.json name ${JSON.stringify(pkg.name)} != ${JSON.stringify(packageName)}`)
    if (pkg.dsh?.client === undefined || pkg.dsh?.client === null) failures.push(`${label}: package.json dsh.client is missing`)
    if (typeof pkg.dsh?.bundle?.patch === 'string') {
      const target = memberPath(pkg.dsh.bundle.patch.replace(/^\.\//u, ''))
      if (!nameSet.has(target)) failures.push(`${label}: dsh.bundle.patch target ${target} is missing`)
    }
    if (typeof pkg.icon === 'string') {
      if (!pkg.icon.startsWith('./') || pkg.icon.split('/').includes('..')) {
        failures.push(`${label}: package.json icon ${JSON.stringify(pkg.icon)} must be a relative in-package path`)
      } else if (!nameSet.has(memberPath(pkg.icon.slice(2)))) {
        failures.push(`${label}: package.json icon ${pkg.icon} is not in the tarball`)
      }
    }
    for (const target of exportTargets(pkg.exports)) {
      if (!target.startsWith('./')) {
        failures.push(`${label}: exports target ${JSON.stringify(target)} must be relative`)
        continue
      }
      if (!exportTargetExists(target, relNames)) failures.push(`${label}: exports target ${target} is not in the tarball`)
    }
    if (typeof pkg.main === 'string' && !nameSet.has(memberPath(pkg.main.replace(/^\.\//u, '')))) {
      failures.push(`${label}: main target ${pkg.main} is not in the tarball`)
    }
    if (typeof pkg.types === 'string' && !nameSet.has(memberPath(pkg.types.replace(/^\.\//u, '')))) {
      failures.push(`${label}: types target ${pkg.types} is not in the tarball`)
    }
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
      const entries = pkg[field]
      if (entries === null || typeof entries !== 'object') continue
      for (const [name, spec] of Object.entries(entries)) {
        if (typeof spec === 'string' && /^(?:workspace|file|link):/u.test(spec)) {
          failures.push(`${label}: ${field}.${name} uses an external locator ${JSON.stringify(spec)}`)
        }
        if (name.startsWith('@dsh-plugin-multi-root-workspace/')) {
          failures.push(`${label}: ${field} depends on private workspace package ${name}`)
        }
      }
    }
  }

  const patchBuffer = contents.get('package/cordis.patch.yml')
  if (patchBuffer === undefined) {
    failures.push(`${label}: package/cordis.patch.yml content is unavailable`)
  } else {
    try {
      const rowsFromPatch = patchRowsFromDocument(parsePatchDocument(patchBuffer.toString('utf8')))
      let bareAnchor = false
      for (const row of rowsFromPatch) {
        if (typeof row?.name !== 'string') continue
        if (row.name === packageName) bareAnchor = true
        if (!looksLikePluginName(row.name)) continue
        const target = rowTargetForPackage(row.name, packageName, pkg ?? {})
        if (target === undefined) {
          failures.push(`${label}: cordis.patch.yml row ${row.id ?? row.name} names ${row.name}, which has no resolvable exports entry`)
        } else if (!nameSet.has(target)) {
          failures.push(`${label}: cordis.patch.yml row ${row.id ?? row.name} resolves to missing ${target}`)
        }
      }
      if (!bareAnchor) failures.push(`${label}: cordis.patch.yml has no bare package anchor row for ${packageName}`)
    } catch (error) {
      failures.push(`${label}: invalid cordis.patch.yml (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  return { failures, pkg }
}

function normalizeArtifactEntries(entries) {
  const normalized = new Map()
  const source = entries instanceof Map ? entries : new Map(Object.entries(entries))
  for (const [rawPath, rawEntry] of source) {
    const rel = relativeMember(rawPath)
    validateSafeRelativePath(rel)
    const path = memberPath(rel)
    if (normalized.has(path)) throw new Error(`[artifact-parity] duplicate member ${path}`)
    const { row, content } = normalizeMapEntry(path, rawEntry)
    normalized.set(path, { row, content })
  }
  return normalized
}

/**
 * Verify a scoped/alias pair from in-memory member maps.
 *
 * Each map entry may be raw content (Buffer/string) or `{ content?, type?, mode?,
 * size?, sha256? }`; keys may be `package/...` or package-relative.
 * @param scopedFiles - scoped package map.
 * @param aliasFiles - alias package map.
 * @returns the verification summary; throws on any failure.
 */
export function verifyArtifactPairFromMaps(scopedFiles, aliasFiles) {
  const scoped = normalizeArtifactEntries(scopedFiles)
  const alias = normalizeArtifactEntries(aliasFiles)
  const scopedRows = [...scoped.values()].map(entry => entry.row)
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const aliasRows = [...alias.values()].map(entry => entry.row)
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  const comparison = compareNormalizedMembers(scopedRows, aliasRows)

  const scopedContents = new Map()
  const aliasContents = new Map()
  for (const [path, entry] of scoped) if (entry.content !== undefined) scopedContents.set(path, entry.content)
  for (const [path, entry] of alias) if (entry.content !== undefined) aliasContents.set(path, entry.content)
  for (const path of ALLOWED_DIFF_MEMBERS) {
    if (!scopedContents.has(path)) throw new Error(`[artifact-parity] missing content for ${path} in scoped map`)
    if (!aliasContents.has(path)) throw new Error(`[artifact-parity] missing content for ${path} in alias map`)
  }

  const scopedValidation = validateArtifact({
    label: 'scoped', packageName: SCOPED_PACKAGE_NAME, rows: scopedRows, contents: scopedContents,
  })
  const aliasValidation = validateArtifact({
    label: 'alias', packageName: ALIAS_PACKAGE_NAME, rows: aliasRows, contents: aliasContents,
  })
  const failures = [...scopedValidation.failures, ...aliasValidation.failures]

  if (scopedValidation.pkg !== undefined && aliasValidation.pkg !== undefined) {
    const scopedManifest = { ...scopedValidation.pkg, name: SCOPED_PACKAGE_NAME }
    const aliasManifest = { ...aliasValidation.pkg, name: SCOPED_PACKAGE_NAME }
    if (!isDeepStrictEqual(scopedManifest, aliasManifest)) {
      failures.push('package.json fields differ beyond name')
    }
  }

  const manifestScoped = scopedContents.get('package/package.json')
  const manifestAlias = aliasContents.get('package/package.json')
  const patchScoped = scopedContents.get('package/cordis.patch.yml')
  const patchAlias = aliasContents.get('package/cordis.patch.yml')
  const clientScoped = scopedContents.get('package/lib/client.js')
  const clientAlias = aliasContents.get('package/lib/client.js')
  const expectTransform = (label, transform, left, right) => {
    try {
      const transformed = Buffer.from(transform(left), 'utf8')
      if (!transformed.equals(right)) failures.push(`${label}: alias member is not the exact allowed transform of the scoped member`)
    } catch (error) {
      failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  expectTransform('package/package.json', transformAliasPackageJson, manifestScoped, manifestAlias)
  expectTransform('package/cordis.patch.yml', transformAliasCordisPatch, patchScoped, patchAlias)
  expectTransform('package/lib/client.js', transformAliasClient, clientScoped, clientAlias)

  const coreRows = scopedRows.filter(row => !ALLOWED_DIFF_MEMBERS.includes(row.path))
  const scopedDigest = rowsDigest(scopedRows)
  const aliasDigest = rowsDigest(aliasRows)
  const comparisonDigest = rowsDigest(coreRows)

  if (failures.length > 0) throw failureError('[artifact-parity] artifact pair verification failed', failures)
  return {
    ok: true,
    memberCount: scopedRows.length,
    comparisonDigest,
    normalizedDigest: comparisonDigest,
    scopedDigest,
    aliasDigest,
    scoped: {
      name: SCOPED_PACKAGE_NAME,
      version: scopedValidation.pkg?.version,
      memberCount: scopedRows.length,
    },
    alias: {
      name: ALIAS_PACKAGE_NAME,
      version: aliasValidation.pkg?.version,
      memberCount: aliasRows.length,
    },
    allowedDifferences: comparison.differences,
  }
}

async function readTarballEntries(tarball) {
  const reader = await openTarGz(tarball, { maxArchiveBytes: MAX_ARCHIVE_BYTES })
  const contentPaths = new Set(ALLOWED_DIFF_MEMBERS)
  const entries = new Map()
  for await (const { entry, content } of reader.contents({ maxBytes: MAX_ARCHIVE_BYTES })) {
    const record = {
      type: entry.type === '5' ? 'directory' : 'file',
      mode: entry.mode ?? (entry.type === '5' ? 0o755 : 0o644),
      size: entry.size,
      sha256: sha256Hex(content),
    }
    if (contentPaths.has(entry.name)) record.content = content
    entries.set(entry.name, record)
  }
  return entries
}

/**
 * Verify a real scoped/alias tarball pair.
 * @param scopedTarball - scoped tarball path (relative to `root` allowed).
 * @param aliasTarball - alias tarball path.
 * @param options - `{ root }`.
 * @returns the verification summary; throws on any failure.
 */
export async function verifyArtifactPair(scopedTarball, aliasTarball, { root = REPO_ROOT } = {}) {
  const scopedPath = resolve(root, scopedTarball)
  const aliasPath = resolve(root, aliasTarball)
  const scopedEntries = await readTarballEntries(scopedPath)
  const aliasEntries = await readTarballEntries(aliasPath)
  const summary = verifyArtifactPairFromMaps(scopedEntries, aliasEntries)
  return { ...summary, scopedTarball: scopedPath, aliasTarball: aliasPath }
}

// ---------------------------------------------------------------------------
// Installation conflict detection
// ---------------------------------------------------------------------------

function pathInside(parent, child) {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/**
 * Inspect one `node_modules` tree for duplicate, mixed, symlinked or escaping
 * installations of the two distribution package names.
 * @param options - `{ consumerRoot, expectedPackageName, packageNames, maxScanEntries }`.
 * @returns `{ ok, failures, installs }`.
 */
export function detectInstallationConflicts({
  consumerRoot,
  expectedPackageName,
  packageNames = PACKAGE_NAMES,
  maxScanEntries = 20000,
} = {}) {
  const failures = []
  const installs = []
  if (typeof consumerRoot !== 'string' || consumerRoot === '') {
    return { ok: false, failures: ['consumerRoot is required'], installs }
  }
  const root = resolve(consumerRoot)
  if (!existsSync(root)) return { ok: false, failures: [`consumer root does not exist: ${root}`], installs }
  const rootReal = realpathSync(root)
  const watch = [...new Set(packageNames)]
  const candidates = []
  const queue = [{ dir: join(root, 'node_modules'), depth: 0 }]
  const seen = new Set()
  let scanned = 0
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()
    const normalized = resolve(dir)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    let stat
    try {
      stat = lstatSync(normalized)
    } catch {
      continue
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue
    let entries
    try {
      entries = readdirSync(normalized, { withFileTypes: true })
    } catch {
      continue
    }
    scanned += entries.length
    if (scanned > maxScanEntries) {
      failures.push(`installation scan exceeded ${maxScanEntries} entries`)
      break
    }
    for (const entry of entries) {
      if (entry.name === '.bin' || entry.name === '.pnpm' || entry.name === '.cache') continue
      const entryPath = join(normalized, entry.name)
      if (entry.name.startsWith('@')) {
        let scopeStat
        try {
          scopeStat = lstatSync(entryPath)
        } catch {
          continue
        }
        if (!scopeStat.isDirectory()) continue
        let scopedEntries
        try {
          scopedEntries = readdirSync(entryPath, { withFileTypes: true })
        } catch {
          continue
        }
        for (const child of scopedEntries) {
          const fullName = `${entry.name}/${child.name}`
          const childPath = join(entryPath, child.name)
          if (watch.includes(fullName)) candidates.push({ path: childPath, pathName: fullName })
          if (child.isDirectory() && !child.isSymbolicLink() && depth < 8) {
            queue.push({ dir: join(childPath, 'node_modules'), depth: depth + 1 })
          }
        }
      } else {
        if (watch.includes(entry.name)) candidates.push({ path: entryPath, pathName: entry.name })
        if (entry.isDirectory() && depth < 8) {
          queue.push({ dir: join(entryPath, 'node_modules'), depth: depth + 1 })
        }
      }
    }
  }

  const seenPaths = new Set()
  for (const candidate of candidates) {
    const candidateResolved = resolve(candidate.path)
    if (seenPaths.has(candidateResolved)) continue
    seenPaths.add(candidateResolved)
    let lstat
    try {
      lstat = lstatSync(candidateResolved)
    } catch (error) {
      failures.push(`cannot stat installation ${candidate.pathName}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const symlink = lstat.isSymbolicLink()
    let real = candidateResolved
    try {
      real = realpathSync(candidateResolved)
    } catch (error) {
      failures.push(`cannot resolve installation ${candidate.pathName}: ${error instanceof Error ? error.message : String(error)}`)
    }
    let declaredName
    let manifestReadable = false
    const manifestPath = join(candidateResolved, 'package.json')
    if (!existsSync(manifestPath)) {
      failures.push(`missing package.json for installation ${candidate.pathName} at ${candidateResolved}`)
    } else {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
        declaredName = typeof parsed?.name === 'string' ? parsed.name : undefined
        manifestReadable = true
      } catch (error) {
        failures.push(`invalid package.json for installation ${candidate.pathName}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (symlink) failures.push(`installation ${candidate.pathName} at ${candidateResolved} is a symbolic link`)
    if (real !== candidateResolved) failures.push(`realpath drift for installation ${candidate.pathName}: ${candidateResolved} -> ${real}`)
    if (!pathInside(rootReal, real)) failures.push(`installation ${candidate.pathName} realpath escapes consumer: ${real}`)
    if (manifestReadable && declaredName !== candidate.pathName) {
      failures.push(`package.json name ${JSON.stringify(declaredName)} at ${candidateResolved} does not match installation path ${candidate.pathName}`)
    }
    installs.push({
      name: candidate.pathName,
      path: candidateResolved,
      realpath: real,
      symlink,
      declaredName,
    })
  }

  const byName = new Map()
  for (const install of installs) {
    const list = byName.get(install.name) ?? []
    list.push(install.path)
    byName.set(install.name, list)
  }
  for (const [name, paths] of byName) {
    if (paths.length > 1) failures.push(`duplicate installation of ${name}: ${paths.join(', ')}`)
  }
  const present = new Set()
  for (const install of installs) {
    if (watch.includes(install.name)) present.add(install.name)
    if (typeof install.declaredName === 'string' && watch.includes(install.declaredName)) present.add(install.declaredName)
  }
  if (present.size > 1) failures.push(`mixed installation of ${[...present].sort().join(' and ')} in one node_modules tree`)
  if (installs.length === 0) failures.push(`no installation of ${watch.join(' or ')} found under ${root}`)
  if (expectedPackageName !== undefined) {
    const topLevel = resolve(root, 'node_modules', ...expectedPackageName.split('/'))
    if (!installs.some(install => install.path === topLevel)) {
      failures.push(`expected installation ${expectedPackageName} is missing at node_modules/${expectedPackageName}`)
    }
  }
  return { ok: failures.length === 0, failures, installs }
}

/** Alias kept for callers that use the singular helper name. */
export const detectInstallationConflict = detectInstallationConflicts

// ---------------------------------------------------------------------------
// Dual build
// ---------------------------------------------------------------------------

function copyStagingTree(source, destination) {
  mkdirSync(destination, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(destination, entry.name)
    const stat = lstatSync(from)
    if (stat.isSymbolicLink()) throw new Error(`[artifact-parity] staging must not contain symlinks: ${from}`)
    if (stat.isDirectory()) copyStagingTree(from, to)
    else if (stat.isFile()) {
      copyFileSync(from, to)
      chmodSync(to, stat.mode & 0o777)
    } else throw new Error(`[artifact-parity] staging contains unsupported file type: ${from}`)
  }
}

function transformAliasStaging(packageDir) {
  const files = new Map([
    ['package.json', readFileSync(join(packageDir, 'package.json'))],
    ['cordis.patch.yml', readFileSync(join(packageDir, 'cordis.patch.yml'))],
    ['lib/client.js', readFileSync(join(packageDir, 'lib', 'client.js'))],
  ])
  const transformed = transformAliasFiles(files)
  for (const [rel, content] of transformed) writeFileSync(join(packageDir, ...rel.split('/')), content)
}

function replaceFile(source, destination) {
  mkdirSync(dirname(destination), { recursive: true })
  const temporary = `${destination}.${process.pid}.${Date.now()}.tmp`
  try {
    copyFileSync(source, temporary)
    renameSync(temporary, destination)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`)
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function readJsonSafe(file) {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function packageEntryFromManifest(manifest, name) {
  const packages = Array.isArray(manifest?.packages) ? manifest.packages : []
  return packages.find(entry => entry?.name === name)
}

/**
 * Find the most recent retained dual-artifact directory.
 * @param options - `{ root }`.
 * @returns resolved artifact metadata or undefined.
 */
export function findLatestDualArtifacts({ root = REPO_ROOT } = {}) {
  const dualRoot = join(resolve(root), '.engineering', 'artifacts', 'dual')
  if (!existsSync(dualRoot)) return undefined
  let entries
  try {
    entries = readdirSync(dualRoot, { withFileTypes: true })
  } catch {
    return undefined
  }
  const rows = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(dualRoot, entry.name)
    const manifestFile = join(dir, 'manifest.json')
    if (!existsSync(manifestFile)) continue
    let mtime = 0
    try {
      mtime = statSync(manifestFile).mtimeMs
    } catch {
      continue
    }
    const manifest = readJsonSafe(manifestFile)
    if (manifest === undefined) continue
    rows.push({ dir, manifestFile, manifest, mtime })
  }
  rows.sort((left, right) => right.mtime - left.mtime)
  const latest = rows[0]
  if (latest === undefined) return undefined
  const scopedEntry = packageEntryFromManifest(latest.manifest, SCOPED_PACKAGE_NAME)
  const aliasEntry = packageEntryFromManifest(latest.manifest, ALIAS_PACKAGE_NAME)
  if (scopedEntry === undefined || aliasEntry === undefined) return undefined
  const resolveEntryPath = entry => entry.path ?? join(latest.dir, entry.tarball ?? `${entry.name === SCOPED_PACKAGE_NAME ? 'scoped' : 'alias'}.tgz`)
  return {
    dir: latest.dir,
    manifestFile: latest.manifestFile,
    manifest: latest.manifest,
    scopedTarball: resolveEntryPath(scopedEntry),
    aliasTarball: resolveEntryPath(aliasEntry),
    scoped: scopedEntry,
    alias: aliasEntry,
    build: latest.manifest.build,
    normalized: latest.manifest.normalized,
    reused: true,
  }
}

async function artifactFilesMatch(manifest, dir) {
  if (manifest === undefined) return false
  const scopedEntry = packageEntryFromManifest(manifest, SCOPED_PACKAGE_NAME)
  const aliasEntry = packageEntryFromManifest(manifest, ALIAS_PACKAGE_NAME)
  if (scopedEntry === undefined || aliasEntry === undefined) return false
  for (const entry of [scopedEntry, aliasEntry]) {
    const file = entry.path ?? join(dir, entry.tarball ?? '')
    if (!existsSync(file)) return false
    const stat = statSync(file)
    if (stat.size !== entry.bytes) return false
    if (await fileSha256(file) !== entry.sha256) return false
  }
  return true
}

/**
 * Produce both complete npm artifacts from one immutable build.
 *
 * @param options - `{ root, policy, fresh, keep }`.
 * @returns build summary with `dir`, `manifestFile`, tarball paths and packages.
 */
export async function createDualArtifacts({
  root = REPO_ROOT,
  policy = resolveResourcePolicy(),
  fresh = false,
  keep = process.env.DSH_ENGINEERING_KEEP === '1',
} = {}) {
  if (policy === undefined) throw new Error('[artifact-parity] a resolved resource policy is required')
  const rootAbs = resolve(root)
  const dualRoot = join(rootAbs, '.engineering', 'artifacts', 'dual')
  const scratchParent = join(rootAbs, '.engineering', 'tmp')
  const artifact = await ensureTarball({ policy })
  let release = () => {}
  try {
    release = retainArtifact(artifact.key)
  } catch (error) {
    // Another verifier already holds the retention lock for this immutable key.
    if (error?.code !== 'EEXIST') throw error
  }
  try {
    const build = artifact.build
    if (build === undefined) throw new Error('[artifact-parity] artifact store did not return build metadata')
    const outputDir = join(dualRoot, artifact.key)
    const manifestFile = join(outputDir, 'manifest.json')
    const existing = readJsonSafe(manifestFile)
    if (!fresh && policy.artifactReuse && existing?.build?.key === artifact.key
      && existing.build.inputDigest === build.inputDigest
      && existing.build.libDigest === build.libDigest
      && await artifactFilesMatch(existing, outputDir)) {
      const scopedEntry = packageEntryFromManifest(existing, SCOPED_PACKAGE_NAME)
      const aliasEntry = packageEntryFromManifest(existing, ALIAS_PACKAGE_NAME)
      const scopedTarball = scopedEntry.path ?? join(outputDir, scopedEntry.tarball)
      const aliasTarball = aliasEntry.path ?? join(outputDir, aliasEntry.tarball)
      const verification = await verifyArtifactPair(scopedTarball, aliasTarball, { root: rootAbs })
      recordEngineeringEvent('dual-artifact', {
        result: 'reused', key: artifact.key, inputDigest: build.inputDigest, libDigest: build.libDigest,
      })
      return {
        ok: true,
        dir: outputDir,
        manifestFile,
        manifest: existing,
        scopedTarball,
        aliasTarball,
        scoped: { ...scopedEntry, path: scopedTarball },
        alias: { ...aliasEntry, path: aliasTarball },
        build: existing.build,
        normalized: existing.normalized,
        verification,
        reused: true,
      }
    }

    const scratch = join(scratchParent, `dual-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
    mkdirSync(scratch, { recursive: true })
    try {
      const scopedStagingRoot = join(scratch, 'scoped')
      const scopedReader = await openTarGz(artifact.tarball, { maxArchiveBytes: MAX_ARCHIVE_BYTES })
      await scopedReader.extractTo(scopedStagingRoot, { maxBytes: MAX_ARCHIVE_BYTES })
      const scopedPackageDir = join(scopedStagingRoot, 'package')
      if (!existsSync(join(scopedPackageDir, 'package.json'))) {
        throw new Error('[artifact-parity] scoped tarball did not extract a package/ directory')
      }
      const aliasStagingRoot = join(scratch, 'alias')
      const aliasPackageDir = join(aliasStagingRoot, 'package')
      copyStagingTree(scopedPackageDir, aliasPackageDir)
      transformAliasStaging(aliasPackageDir)

      const scopedPackDir = join(scratch, 'pack-scoped')
      const aliasPackDir = join(scratch, 'pack-alias')
      mkdirSync(scopedPackDir, { recursive: true })
      mkdirSync(aliasPackDir, { recursive: true })
      const packedScoped = packTarball(scopedPackDir, scopedPackageDir)
      const packedAlias = packTarball(aliasPackDir, aliasPackageDir)
      const verification = await verifyArtifactPair(packedScoped.tarball, packedAlias.tarball, { root: rootAbs })
      const scopedSha256 = await fileSha256(packedScoped.tarball)
      const aliasSha256 = await fileSha256(packedAlias.tarball)
      const scopedBytes = statSync(packedScoped.tarball).size
      const aliasBytes = statSync(packedAlias.tarball).size
      const scopedPkg = JSON.parse(readFileSync(join(scopedPackageDir, 'package.json'), 'utf8'))
      const aliasPkg = JSON.parse(readFileSync(join(aliasPackageDir, 'package.json'), 'utf8'))

      mkdirSync(outputDir, { recursive: true })
      const scopedOut = join(outputDir, 'scoped.tgz')
      const aliasOut = join(outputDir, 'alias.tgz')
      replaceFile(packedScoped.tarball, scopedOut)
      replaceFile(packedAlias.tarball, aliasOut)
      const manifest = {
        schema: 1,
        build: {
          key: artifact.key,
          inputDigest: build.inputDigest,
          libDigest: build.libDigest,
          platform: build.manifest?.platform,
          arch: build.manifest?.arch,
          node: build.manifest?.node,
        },
        source: {
          tarball: artifact.tarball,
          sha256: artifact.sha256,
          bytes: artifact.bytes,
          reused: artifact.reused,
        },
        packages: [
          {
            name: scopedPkg.name, version: scopedPkg.version, sha256: scopedSha256, bytes: scopedBytes,
            tarball: 'scoped.tgz', path: scopedOut,
          },
          {
            name: aliasPkg.name, version: aliasPkg.version, sha256: aliasSha256, bytes: aliasBytes,
            tarball: 'alias.tgz', path: aliasOut,
          },
        ],
        normalized: {
          memberCount: verification.memberCount,
          comparisonDigest: verification.comparisonDigest,
          normalizedDigest: verification.normalizedDigest,
          scopedDigest: verification.scopedDigest,
          aliasDigest: verification.aliasDigest,
          allowedDifferences: verification.allowedDifferences,
        },
        createdAt: new Date().toISOString(),
      }
      writeJsonAtomic(manifestFile, manifest)
      recordEngineeringEvent('dual-artifact', {
        result: 'packed',
        key: artifact.key,
        inputDigest: build.inputDigest,
        libDigest: build.libDigest,
        scopedSha256,
        aliasSha256,
      })
      return {
        ok: true,
        dir: outputDir,
        manifestFile,
        manifest,
        scopedTarball: scopedOut,
        aliasTarball: aliasOut,
        scoped: { ...manifest.packages[0] },
        alias: { ...manifest.packages[1] },
        build: manifest.build,
        normalized: manifest.normalized,
        verification,
        reused: false,
      }
    } finally {
      if (keep) console.error(`[artifact-parity] kept staging at ${scratch}`)
      else rmSync(scratch, { recursive: true, force: true })
    }
  } finally {
    release()
  }
}

/** Alias exported for callers that prefer the `build*` name. */
export const buildDualArtifacts = createDualArtifacts

// ---------------------------------------------------------------------------
// Packed consumer verification
// ---------------------------------------------------------------------------

function linkHostPeers({ root, consumerRoot, packageManifest }) {
  const nodeModules = join(consumerRoot, 'node_modules')
  mkdirSync(nodeModules, { recursive: true })
  const declared = new Set()
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const name of Object.keys(packageManifest?.[field] ?? {})) {
      if (name !== SCOPED_PACKAGE_NAME && name !== ALIAS_PACKAGE_NAME) declared.add(name)
    }
  }
  const linked = []
  const link = name => {
    if (name === SCOPED_PACKAGE_NAME || name === ALIAS_PACKAGE_NAME) return
    if (linked.includes(name)) return
    const source = join(root, 'node_modules', ...name.split('/'))
    if (!existsSync(source)) return
    const target = join(nodeModules, ...name.split('/'))
    if (existsSync(target)) return
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir')
    linked.push(name)
  }
  const isDistributionPackage = packageManifest?.name === SCOPED_PACKAGE_NAME || packageManifest?.name === ALIAS_PACKAGE_NAME
  const usesHostScope = isDistributionPackage || [...declared].some(name => name.startsWith('@deepseek-ai/'))
  if (usesHostScope) {
    const scopeRoot = join(root, 'node_modules', '@deepseek-ai')
    if (existsSync(scopeRoot)) {
      for (const entry of readdirSync(scopeRoot)) link(`@deepseek-ai/${entry}`)
    }
  }
  for (const name of declared) link(name)
  return linked.sort()
}

function exportSubpaths(pkg) {
  return Object.keys(pkg.exports ?? {})
    .filter(key => key === '.' || key.startsWith('./'))
    .filter(key => !key.includes('*') && key !== './package.json')
}

function specifierForSubpath(packageName, subpath) {
  return subpath === '.' ? packageName : `${packageName}/${subpath.slice(2)}`
}

async function installTarForConsumer({ tarball, consumerRoot, packageName, scratch, slug, root }) {
  const extractRoot = join(scratch, `${slug}-extract`)
  const reader = await openTarGz(tarball, { maxArchiveBytes: MAX_ARCHIVE_BYTES })
  await reader.extractTo(extractRoot, { maxBytes: MAX_ARCHIVE_BYTES })
  const extracted = join(extractRoot, 'package')
  if (!existsSync(join(extracted, 'package.json'))) {
    throw new Error(`[artifact-parity] ${tarball} did not extract package/`)
  }
  const packageManifest = JSON.parse(readFileSync(join(extracted, 'package.json'), 'utf8'))
  if (packageManifest.name !== packageName) {
    throw new Error(`[artifact-parity] tarball package name ${JSON.stringify(packageManifest.name)} != ${JSON.stringify(packageName)}`)
  }
  const nodeModules = join(consumerRoot, 'node_modules')
  const packageDir = join(nodeModules, ...packageName.split('/'))
  mkdirSync(dirname(packageDir), { recursive: true })
  renameSync(extracted, packageDir)
  writeFileSync(join(consumerRoot, 'package.json'), '{"private":true}\n')
  const hostPeers = linkHostPeers({ root, consumerRoot, packageManifest })
  return { packageDir, packageManifest, hostPeers }
}

function patchRowSpecifiers({ packageDir, packageManifest, packageName, failures }) {
  const patchFile = join(packageDir, 'cordis.patch.yml')
  if (!existsSync(patchFile)) {
    failures.push(`${packageName}: missing cordis.patch.yml`)
    return []
  }
  let rows
  try {
    rows = patchRowsFromDocument(parsePatchDocument(readFileSync(patchFile, 'utf8')))
  } catch (error) {
    failures.push(`${packageName}: invalid cordis.patch.yml (${error instanceof Error ? error.message : String(error)})`)
    return []
  }
  const specifiers = []
  let bareAnchor = false
  for (const row of rows) {
    if (typeof row?.name !== 'string') continue
    if (row.name === packageName) bareAnchor = true
    if (!looksLikePluginName(row.name)) continue
    if (row.name !== packageName && !row.name.startsWith(`${packageName}/`)) {
      failures.push(`${packageName}: cordis.patch.yml row ${row.id ?? row.name} names ${row.name}, which belongs to the other package name`)
      continue
    }
    const subpath = row.name === packageName ? '.' : `.${row.name.slice(packageName.length)}`
    const entry = subpath === '.' ? (packageManifest.exports?.['.'] ?? packageManifest.main) : packageManifest.exports?.[subpath]
    const target = typeof entry === 'string' ? entry : entry?.default ?? entry?.import
    if (typeof target !== 'string' || !target.startsWith('./')) {
      failures.push(`${packageName}: cordis.patch.yml row ${row.id ?? row.name} has no exported target`)
      continue
    }
    const targetRel = target.slice(2)
    if (!existsSync(join(packageDir, ...targetRel.split('/')))) {
      failures.push(`${packageName}: cordis.patch.yml row ${row.id ?? row.name} target ${target} is missing`)
      continue
    }
    specifiers.push({ specifier: row.name, target: targetRel })
  }
  if (!bareAnchor) failures.push(`${packageName}: cordis.patch.yml has no bare package anchor row`)
  if (packageManifest.dsh?.client === undefined || packageManifest.dsh?.client === null) {
    failures.push(`${packageName}: package.json dsh.client is missing`)
  }
  return specifiers
}

const CONSUMER_CHECKER_SOURCE = `import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const resultPath = process.env.DSH_CONSUMER_CHECK_RESULT
const result = {
  ok: false,
  failures: [],
  imported: [],
  rowResolved: [],
  clientLoaderIds: [],
  resolvedRoot: null,
  unexportedRejected: false,
  unexportedCode: null,
}
const fail = message => result.failures.push(message)
const inside = (parent, child) => {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}
try {
  const config = JSON.parse(readFileSync(process.env.DSH_CONSUMER_CHECK_CONFIG, 'utf8'))
  const consumerRoot = realpathSync(resolve(config.consumerRoot))
  const packageDir = realpathSync(resolve(config.packageDir))
  if (!inside(consumerRoot, packageDir)) fail('package directory escapes consumer root')
  const nodeModules = joinPath(consumerRoot, 'node_modules')
  if (relative(nodeModules, packageDir) !== config.packageName.split('/').join(sep)) {
    fail('package.json name does not match its installation directory')
  }
  const pkg = JSON.parse(readFileSync(joinPath(packageDir, 'package.json'), 'utf8'))
  if (pkg.name !== config.packageName) fail('package.json name ' + JSON.stringify(pkg.name) + ' != ' + JSON.stringify(config.packageName))
  const ids = []
  globalThis.window = globalThis.window ?? {}
  globalThis.window.__ModuleLoader__ = {
    load(entry) {
      ids.push(entry && entry.id)
      return entry
    },
  }
  const rootUrl = import.meta.resolve(config.packageName)
  const rootFile = realpathSync(fileURLToPath(rootUrl))
  result.resolvedRoot = rootFile
  if (!inside(consumerRoot, rootFile)) fail('package root realpath escapes consumer')
  if (!inside(packageDir, rootFile)) fail('package root realpath escapes installed package')
  for (const specifier of config.importSpecifiers) {
    try {
      await import(specifier)
      result.imported.push(specifier)
    } catch (error) {
      fail('import ' + specifier + ' failed: ' + String(error && error.stack ? error.stack : error))
    }
  }
  try {
    await import(config.unexportedSpecifier)
    fail('unexported subpath ' + config.unexportedSpecifier + ' imported successfully')
  } catch (error) {
    if (error && error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      result.unexportedRejected = true
      result.unexportedCode = error.code
    } else {
      fail('unexported subpath rejected with ' + String(error && error.code ? error.code : error) + ' instead of ERR_PACKAGE_PATH_NOT_EXPORTED')
    }
  }
  for (const row of config.rowSpecifiers) {
    try {
      const resolvedUrl = import.meta.resolve(row.specifier)
      const targetFile = realpathSync(fileURLToPath(resolvedUrl))
      const expectedFile = realpathSync(resolve(packageDir, ...row.target.split('/')))
      if (targetFile !== expectedFile) {
        fail('cordis row ' + row.specifier + ' resolved to ' + targetFile + ' instead of ' + expectedFile)
      } else {
        result.rowResolved.push(row.specifier)
      }
    } catch (error) {
      fail('cordis row ' + row.specifier + ' did not resolve: ' + String(error && error.message ? error.message : error))
    }
  }
  result.clientLoaderIds = ids
  if (ids.length !== 1 || ids[0] !== config.packageName) {
    fail('browser module-loader id ' + JSON.stringify(ids) + ' did not equal ' + JSON.stringify(config.packageName))
  }
  result.ok = result.failures.length === 0
} catch (error) {
  result.failures.push(String(error && error.stack ? error.stack : error))
} finally {
  writeFileSync(resultPath, JSON.stringify(result, null, 2))
}
if (!result.ok) process.exit(1)

function joinPath(...parts) {
  return parts.join(sep)
}
`

function writeConsumerChecker(file) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, CONSUMER_CHECKER_SOURCE)
}

async function runConsumerCheck({ checkerFile, configFile, resultFile, packageName, consumerRoot }) {
  const result = await runCommand(process.execPath, [checkerFile], {
    cwd: consumerRoot,
    env: {
      ...process.env,
      DSH_CONSUMER_CHECK_CONFIG: configFile,
      DSH_CONSUMER_CHECK_RESULT: resultFile,
    },
    stdio: 'ignore',
    timeoutMs: 5 * 60 * 1000,
  })
  const parsed = readJsonSafe(resultFile)
  if (parsed === undefined) {
    throw new Error(`[artifact-parity] consumer checker for ${packageName} exited ${result.code} without a result file`)
  }
  return parsed
}

function writeOnlyPackageJson(rootDir, packageName, relativePath) {
  const dir = join(rootDir, ...relativePath.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: packageName, version: '0.0.0' }, null, 2)}\n`)
}

async function runTamperProbe({ packageName, tamperedRoot, scratch, slug }) {
  writeFileSync(join(tamperedRoot, 'package.json'), '{"private":true}\n')
  const probeFile = join(tamperedRoot, '.dsh-tamper-probe.mjs')
  const probeResult = join(scratch, `probe-${slug}.json`)
  writeFileSync(probeFile, `import { writeFileSync } from 'node:fs'
try {
  await import(${JSON.stringify(packageName)})
  writeFileSync(process.env.DSH_TAMPER_RESULT, JSON.stringify({ ok: true }))
  process.exit(0)
} catch (error) {
  writeFileSync(process.env.DSH_TAMPER_RESULT, JSON.stringify({ ok: false, code: error && error.code, message: String(error && error.message ? error.message : error) }))
  process.exit(42)
}
`)
  const result = await runCommand(process.execPath, [probeFile], {
    cwd: tamperedRoot,
    env: { ...process.env, DSH_TAMPER_RESULT: probeResult },
    stdio: 'ignore',
    timeoutMs: 2 * 60 * 1000,
  })
  const parsed = readJsonSafe(probeResult)
  return {
    rejected: result.code === 42 && parsed?.ok === false,
    code: parsed?.code,
    message: parsed?.message,
  }
}

/**
 * Extract both artifacts into isolated consumer trees and verify real ESM
 * consumption, export boundaries, row resolution, install conflicts and tamper
 * rejection. Host peers are symlinked from the checkout's `node_modules`.
 *
 * @param scopedTarball - scoped tarball path.
 * @param aliasTarball - alias tarball path.
 * @param options - `{ root, keep }`.
 * @returns the consumption summary; throws on any failure.
 */
export async function verifyPackedConsumption(scopedTarball, aliasTarball, {
  root = REPO_ROOT,
  keep = process.env.DSH_ENGINEERING_KEEP === '1',
} = {}) {
  const rootAbs = resolve(root)
  const scopedPath = resolve(rootAbs, scopedTarball)
  const aliasPath = resolve(rootAbs, aliasTarball)
  const scratch = join(rootAbs, '.engineering', 'tmp', `dual-consume-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(scratch, { recursive: true })
  const failures = []
  const summary = {
    ok: false,
    packages: [],
    negatives: {
      mixedInstall: undefined,
      symlinkDrift: undefined,
      tamper: [],
    },
  }
  let result
  let cleanupFailure
  try {
    const packages = [
      { name: SCOPED_PACKAGE_NAME, tarball: scopedPath, slug: 'scoped', consumerRoot: join(scratch, 'scoped-consumer') },
      { name: ALIAS_PACKAGE_NAME, tarball: aliasPath, slug: 'alias', consumerRoot: join(scratch, 'alias-consumer') },
    ]
    const installed = new Map()
    for (const item of packages) {
      const { packageDir, packageManifest, hostPeers } = await installTarForConsumer({
        tarball: item.tarball,
        consumerRoot: item.consumerRoot,
        packageName: item.name,
        scratch,
        slug: item.slug,
        root: rootAbs,
      })
      const detection = detectInstallationConflicts({
        consumerRoot: item.consumerRoot,
        expectedPackageName: item.name,
      })
      if (!detection.ok) failures.push(...detection.failures.map(failure => `${item.name}: ${failure}`))
      const rowSpecifiers = patchRowSpecifiers({
        packageDir,
        packageManifest,
        packageName: item.name,
        failures,
      })
      const importSpecifiers = [...new Set([
        item.name,
        ...exportSubpaths(packageManifest).map(subpath => specifierForSubpath(item.name, subpath)),
      ])]
      const checkerFile = join(item.consumerRoot, '.dsh-consumer-check.mjs')
      writeConsumerChecker(checkerFile)
      const configFile = join(scratch, `check-${item.slug}.json`)
      const resultFile = join(scratch, `result-${item.slug}.json`)
      writeFileSync(configFile, `${JSON.stringify({
        packageName: item.name,
        consumerRoot: item.consumerRoot,
        packageDir,
        importSpecifiers,
        unexportedSpecifier: `${item.name}/lib/index.js`,
        rowSpecifiers,
      }, null, 2)}\n`)
      const childResult = await runConsumerCheck({
        checkerFile,
        configFile,
        resultFile,
        packageName: item.name,
        consumerRoot: item.consumerRoot,
      })
      if (!childResult.ok || childResult.failures.length > 0) {
        for (const failure of childResult.failures) failures.push(`${item.name}: ${failure}`)
      }
      installed.set(item.name, { item, packageDir, packageManifest })
      summary.packages.push({
        name: item.name,
        version: packageManifest.version,
        packageDir,
        hostPeers,
        imported: childResult.imported,
        unexportedSpecifier: `${item.name}/lib/index.js`,
        unexportedRejected: childResult.unexportedRejected === true,
        unexportedCode: childResult.unexportedCode,
        rowSpecifiers: childResult.rowResolved,
        clientLoaderIds: childResult.clientLoaderIds,
        resolvedRoot: childResult.resolvedRoot,
        installationClean: detection.ok,
      })
      if (childResult.unexportedRejected !== true) failures.push(`${item.name}: unexported subpath was not rejected`)
    }

    // Negative 1: mixed alias + scoped install in one node_modules tree.
    const mixedRoot = join(scratch, 'negative-mixed')
    writeOnlyPackageJson(mixedRoot, SCOPED_PACKAGE_NAME, `node_modules/${SCOPED_PACKAGE_NAME}`)
    writeOnlyPackageJson(mixedRoot, ALIAS_PACKAGE_NAME, `node_modules/${ALIAS_PACKAGE_NAME}`)
    const mixed = detectInstallationConflicts({ consumerRoot: mixedRoot, expectedPackageName: SCOPED_PACKAGE_NAME })
    if (mixed.ok) failures.push('mixed alias/scoped installation was not rejected')
    summary.negatives.mixedInstall = { rejected: !mixed.ok, failures: mixed.failures }

    // Negative 2: alias symlinked to the scoped installation (symlink/realpath drift).
    const driftRoot = join(scratch, 'negative-drift')
    const driftTarget = installed.get(SCOPED_PACKAGE_NAME)?.packageDir
    if (driftTarget === undefined) {
      failures.push('cannot run symlink drift negative check without the scoped consumer')
    } else {
      mkdirSync(join(driftRoot, 'node_modules'), { recursive: true })
      symlinkSync(driftTarget, join(driftRoot, 'node_modules', ALIAS_PACKAGE_NAME), process.platform === 'win32' ? 'junction' : 'dir')
      const drift = detectInstallationConflicts({ consumerRoot: driftRoot, expectedPackageName: ALIAS_PACKAGE_NAME })
      if (drift.ok) failures.push('symlinked alias installation was not rejected')
      summary.negatives.symlinkDrift = { rejected: !drift.ok, failures: drift.failures }
    }

    // Negative 3: tampered copy missing lib/index.js must fail to import.
    for (const item of packages) {
      const clean = installed.get(item.name)
      if (clean === undefined) continue
      const tamperRoot = join(scratch, `tamper-${item.slug}`)
      const tamperPackageDir = join(tamperRoot, 'node_modules', ...item.name.split('/'))
      mkdirSync(dirname(tamperPackageDir), { recursive: true })
      copyStagingTree(clean.packageDir, tamperPackageDir)
      rmSync(join(tamperPackageDir, 'lib', 'index.js'), { force: true })
      const probe = await runTamperProbe({
        packageName: item.name,
        tamperedRoot: tamperRoot,
        scratch,
        slug: item.slug,
      })
      if (!probe.rejected) failures.push(`${item.name}: tampered installation missing lib/index.js was not rejected`)
      summary.negatives.tamper.push({ name: item.name, removed: 'lib/index.js', ...probe })
    }

    if (failures.length > 0) throw failureError('[artifact-parity] packed consumption failed', failures)
    summary.ok = true
    if (keep) {
      summary.scratch = scratch
      console.error(`[artifact-parity] kept consumption scratch at ${scratch}`)
    }
    result = summary
  } finally {
    if (!keep) {
      try {
        await removeScratchTree(scratch)
      } catch (error) {
        if (failures.length === 0) cleanupFailure = error
      }
    }
  }
  if (cleanupFailure !== undefined) throw cleanupFailure
  return result
}
