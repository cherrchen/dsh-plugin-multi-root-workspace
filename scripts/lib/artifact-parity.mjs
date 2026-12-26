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
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parse as parseYaml } from 'yaml'
import { ensureTarball, retainArtifact } from './artifact-store.mjs'
import { ENGINEERING_ROOT, recordEngineeringEvent } from './engineering-ledger.mjs'
import { fileSha256, packTarball } from './pack.mjs'
import { resolveResourcePolicy } from './resource-policy.mjs'
import { removeScratchTree } from './smoke-cleanup.mjs'
import { sourceIdentity as readSourceIdentity, toolchainIdentity } from './source-identity.mjs'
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

/** Public export subpaths allowed in a distribution manifest. */
export const ALLOWED_EXPORT_SUBPATHS = Object.freeze([
  '.', './compat', './fs', './sandbox', './scope', './registry', './providers',
  './instructions', './command', './client', './package.json', './locale/*.json',
  './lsp', './workspace-files', './process-fence', './windows-runner',
  './review-context', './auto-review', './skills', './worktrees',
  './ops-compatibility', './remote-tools',
])

/** Conditional export keys allowed in a distribution manifest. */
export const ALLOWED_EXPORT_CONDITIONS = Object.freeze(['types', 'default', 'import'])

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024

/** Members every bundle must ship — mirrors `scripts/check-pack.mjs` REQUIRED. */
export const REQUIRED_MEMBERS = Object.freeze([
  'package/package.json', 'package/cordis.patch.yml', 'package/README.md',
  'package/README.en.md', 'package/CHANGELOG.md', 'package/CHANGELOG.en.md',
  'package/LICENSE', 'package/THIRD_PARTY_LICENSE', 'package/public/multi-root-mark.svg',
  'package/lib/index.js', 'package/lib/client.js', 'package/lib/windows-runner.js',
  'package/lib/authority-launcher.js',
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

/** Validate a packed package name before it is used as an installation path. */
export function validatePackedPackageName(name, label = 'package name') {
  if (typeof name !== 'string' || name.length === 0 || name.length > 214
    || !PACKAGE_NAME_PATTERN.test(name)) {
    throw new Error(`[artifact-parity] invalid ${label}: ${JSON.stringify(name)}`)
  }
  const parts = name.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new Error(`[artifact-parity] invalid ${label}: ${JSON.stringify(name)}`)
  }
  return name
}

function canonicalPublicJsTarget(subpath) {
  return subpath === '.' ? './lib/index.js' : `./lib/${subpath.slice(2)}.js`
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

/** Sorted copy of a manifest `exports` map for deterministic reporting. */
export function sortedExportConditions(pkg) {
  const exportsField = pkg?.exports
  if (exportsField === null || typeof exportsField !== 'object' || Array.isArray(exportsField)) {
    return {}
  }
  const result = {}
  for (const subpath of Object.keys(exportsField).sort()) {
    const entry = exportsField[subpath]
    if (typeof entry === 'string') {
      result[subpath] = entry
    } else if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      const conditions = {}
      for (const condition of Object.keys(entry).sort()) conditions[condition] = entry[condition]
      result[subpath] = conditions
    } else {
      result[subpath] = entry
    }
  }
  return result
}

function validateExportsPolicy({ label, pkg, relNames, failures }) {
  const exportsField = pkg.exports
  if (exportsField === undefined || exportsField === null || typeof exportsField !== 'object'
    || Array.isArray(exportsField)) {
    failures.push(`${label}: package.json exports must be an object of public subpaths`)
    return
  }
  const allowedSubpaths = new Set(ALLOWED_EXPORT_SUBPATHS)
  const allowedConditions = new Set(ALLOWED_EXPORT_CONDITIONS)
  for (const [subpath, entry] of Object.entries(exportsField)) {
    if (!subpath.startsWith('.')) {
      failures.push(`${label}: exports key ${JSON.stringify(subpath)} must be a package subpath`)
      continue
    }
    if (!allowedSubpaths.has(subpath)) {
      failures.push(`${label}: exports subpath ${JSON.stringify(subpath)} is not in the public export allowlist`)
      continue
    }
    if (subpath === './package.json') {
      if (entry !== './package.json') {
        failures.push(`${label}: exports["./package.json"] must target "./package.json"`)
      }
      if (!relNames.includes('package.json')) {
        failures.push(`${label}: exports target ./package.json is not in the tarball`)
      }
      continue
    }
    if (subpath === './locale/*.json') {
      if (entry !== './locale/*.json') {
        failures.push(`${label}: exports["./locale/*.json"] must target "./locale/*.json"`)
      } else if (!exportTargetExists(entry, relNames)) {
        failures.push(`${label}: exports target ${entry} matches no packed member`)
      }
      continue
    }
    if (typeof entry === 'string') {
      failures.push(`${label}: exports[${JSON.stringify(subpath)}] must declare types and default conditions, found ${JSON.stringify(entry)}`)
      if (!entry.startsWith('./') || !exportTargetExists(entry, relNames)) {
        failures.push(`${label}: exports target ${entry} is not in the tarball`)
      }
      continue
    }
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      failures.push(`${label}: exports[${JSON.stringify(subpath)}] must be a condition map`)
      continue
    }
    for (const condition of Object.keys(entry)) {
      if (!allowedConditions.has(condition)) {
        failures.push(`${label}: exports[${JSON.stringify(subpath)}] condition ${JSON.stringify(condition)} is not allowed`)
      }
    }
    const typesTarget = entry.types
    if (typeof typesTarget !== 'string') {
      failures.push(`${label}: exports[${JSON.stringify(subpath)}].types is missing`)
    } else {
      if (!typesTarget.startsWith('./lib/types/') || !typesTarget.endsWith('.d.ts')) {
        failures.push(`${label}: exports[${JSON.stringify(subpath)}].types target ${typesTarget} must be a lib/types declaration`)
      }
      if (!exportTargetExists(typesTarget, relNames)) {
        failures.push(`${label}: exports target ${typesTarget} is not in the tarball`)
      }
    }
    const canonical = canonicalPublicJsTarget(subpath)
    for (const condition of ['default', 'import']) {
      if (condition === 'default' && entry.default === undefined) {
        failures.push(`${label}: exports[${JSON.stringify(subpath)}].default is missing`)
        continue
      }
      const target = entry[condition]
      if (target === undefined) continue
      if (typeof target !== 'string') {
        failures.push(`${label}: exports[${JSON.stringify(subpath)}].${condition} must target a file`)
        continue
      }
      if (!target.startsWith('./') || !exportTargetExists(target, relNames)) {
        failures.push(`${label}: exports target ${target} is not in the tarball`)
      }
      if (target !== canonical) {
        failures.push(`${label}: exports[${JSON.stringify(subpath)}].${condition} target ${target} is not the canonical public entry ${canonical}`)
      }
    }
  }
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
    validateExportsPolicy({ label, pkg, relNames, failures })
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
    if (!isDeepStrictEqual(scopedValidation.pkg.exports, aliasValidation.pkg.exports)) {
      failures.push('package.json exports condition map differs between scoped and alias')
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
    conditionMaps: {
      scoped: sortedExportConditions(scopedValidation.pkg),
      alias: sortedExportConditions(aliasValidation.pkg),
    },
    allowedDifferences: comparison.differences,
  }
}

async function readTarballEntries(tarball, { contentPaths = ALLOWED_DIFF_MEMBERS } = {}) {
  const reader = await openTarGz(tarball, { maxArchiveBytes: MAX_ARCHIVE_BYTES })
  const wantedContent = new Set(contentPaths)
  const entries = new Map()
  for await (const { entry, content } of reader.contents({ maxBytes: MAX_ARCHIVE_BYTES })) {
    const record = {
      type: entry.type === '5' ? 'directory' : 'file',
      mode: entry.mode ?? (entry.type === '5' ? 0o755 : 0o644),
      size: entry.size,
      sha256: sha256Hex(content),
    }
    if (wantedContent.has(entry.name)) record.content = content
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
export async function verifyArtifactPair(scopedTarball, aliasTarball, {
  root = REPO_ROOT,
  manifest,
  requireManifest = false,
  requireMetafiles = false,
  sourceIdentity: sourceIdentityOverride,
} = {}) {
  const scopedPath = resolve(root, scopedTarball)
  const aliasPath = resolve(root, aliasTarball)
  const scopedEntries = await readTarballEntries(scopedPath)
  const aliasEntries = await readTarballEntries(aliasPath)
  const summary = verifyArtifactPairFromMaps(scopedEntries, aliasEntries)
  let manifestValue = manifest
  if (manifestValue === undefined && dirname(scopedPath) === dirname(aliasPath)) {
    manifestValue = readJsonSafe(join(dirname(scopedPath), 'manifest.json'))
  }
  let provenance
  if (manifestValue !== undefined) {
    provenance = await verifyArtifactProvenance(manifestValue, {
      root,
      scopedTarball: scopedPath,
      aliasTarball: aliasPath,
      verification: summary,
      requireMetafiles,
      sourceIdentity: sourceIdentityOverride,
    })
  } else if (requireManifest || requireMetafiles) {
    throw failureError('[artifact-parity] artifact provenance verification failed', [
      requireManifest
        ? 'provenance manifest is required to verify artifact freshness; run build:artifacts'
        : 'provenance manifest is required when build metafiles are enforced',
    ])
  }
  return {
    ...summary,
    scopedTarball: scopedPath,
    aliasTarball: aliasPath,
    ...(provenance === undefined ? {} : { provenance }),
  }
}

// ---------------------------------------------------------------------------
// Build provenance
// ---------------------------------------------------------------------------

const METAFILE_DIRECTORY_REL = '.engineering/metafile'
const HEX64_PATTERN = /^[0-9a-f]{64}$/u
const GIT_HEX_PATTERN = /^[0-9a-f]{40}$/u

function normalizeExplicitSourceIdentity(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('[artifact-parity] sourceIdentity must be an object or return an object')
  }
  const commit = typeof value.commit === 'string' ? value.commit : ''
  const tree = typeof value.tree === 'string' ? value.tree : ''
  const dirty = typeof value.dirty === 'boolean' ? value.dirty : false
  const valid = GIT_HEX_PATTERN.test(commit) && GIT_HEX_PATTERN.test(tree)
  const complete = typeof value.complete === 'boolean' ? value.complete : valid
  const providedDigest = typeof value.sourceDigest === 'string' && HEX64_PATTERN.test(value.sourceDigest)
    ? value.sourceDigest
    : null
  return {
    version: 1,
    commit,
    tree,
    dirty,
    complete,
    sourceDigest: complete && valid ? providedDigest ?? sha256Hex(`source-identity\0${commit}\0${tree}`) : providedDigest,
  }
}

function resolveSourceIdentity(root, override) {
  if (typeof override === 'function') return normalizeExplicitSourceIdentity(override(root))
  if (override !== undefined && override !== null) return normalizeExplicitSourceIdentity(override)
  return readSourceIdentity(root)
}

/**
 * Return why a retained manifest's provenance does not bind the current
 * checkout, if any. Missing or incomplete provenance fails closed.
 * @param manifest - parsed dual-artifact manifest.
 * @param currentIdentity - current checkout source identity.
 * @returns an explicit stale/incomplete message or `undefined` when fresh.
 */
export function artifactFreshnessIssue(manifest, currentIdentity) {
  const source = manifest?.provenance?.source
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    return 'stale dual artifacts: manifest provenance source is missing; run build:artifacts'
  }
  const commit = typeof source.commit === 'string' ? source.commit : ''
  const tree = typeof source.tree === 'string' ? source.tree : ''
  if (source.dirty !== false) {
    return `stale dual artifacts: built from dirty checkout ${commit}/${tree}; run build:artifacts`
  }
  if (!GIT_HEX_PATTERN.test(commit) || !GIT_HEX_PATTERN.test(tree)) {
    return `stale dual artifacts: built from incomplete source identity ${commit}/${tree}; run build:artifacts`
  }
  if (currentIdentity === null || typeof currentIdentity !== 'object' || Array.isArray(currentIdentity)) {
    return 'stale dual artifacts: current checkout identity is unavailable; run build:artifacts'
  }
  const currentCommit = typeof currentIdentity.commit === 'string' ? currentIdentity.commit : ''
  const currentTree = typeof currentIdentity.tree === 'string' ? currentIdentity.tree : ''
  if (!GIT_HEX_PATTERN.test(currentCommit) || !GIT_HEX_PATTERN.test(currentTree)) {
    return `stale dual artifacts: current checkout identity is incomplete (${currentCommit}/${currentTree}); run build:artifacts`
  }
  if (commit !== currentCommit || tree !== currentTree) {
    return `stale dual artifacts: built from ${commit}/${tree} but checkout is ${currentCommit}/${currentTree}; run build:artifacts`
  }
  return undefined
}

function metafileDigest(files) {
  const rows = files.map(entry => ({
    file: entry.file,
    bytes: entry.bytes,
    sha256: entry.sha256,
  })).sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0))
  return sha256Hex(JSON.stringify(rows))
}

 const TEST_MODULE_PATTERN = /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|testhooks?|test[-_]?hooks?|experimental)(?:\/|\.|$)|\.(?:spec|test|fixture)\.[cm]?[jt]sx?$/iu

function metafileModuleIds(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const ids = new Set()
  if (Array.isArray(parsed.modules)) {
    for (const module of parsed.modules) {
      if (typeof module?.id === 'string' && module.id.length > 0) ids.add(module.id)
    }
  }
  if (parsed.chunks !== null && typeof parsed.chunks === 'object' && !Array.isArray(parsed.chunks)) {
    for (const chunk of Object.values(parsed.chunks)) {
      if (!Array.isArray(chunk?.moduleIds)) continue
      for (const id of chunk.moduleIds) if (typeof id === 'string' && id.length > 0) ids.add(id)
    }
  }
  return [...ids].sort()
}

function summarizeMetafile(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { topLevelKeys: [], entries: [] }
  }
  const topLevelKeys = Object.keys(parsed).sort()
  const entries = []
  const outputs = parsed.outputs !== null && typeof parsed.outputs === 'object'
    ? parsed.outputs : undefined
  if (outputs !== undefined) {
    const keys = Array.isArray(outputs)
      ? outputs.map((item, index) => [typeof item?.path === 'string' ? item.path : String(index), item])
      : Object.entries(outputs)
    for (const [key, info] of keys.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
      const path = typeof info === 'string' ? info : key
      const row = { path }
      if (info !== null && typeof info === 'object') {
        if (typeof info.bytes === 'number' && Number.isFinite(info.bytes)) row.bytes = info.bytes
        if (info.isEntry === true) row.isEntry = true
        if (typeof info.entry === 'string') row.entry = info.entry
      }
      entries.push(row)
    }
  } else if (Array.isArray(parsed.entries)) {
    for (const item of parsed.entries) {
      if (typeof item === 'string') entries.push({ path: item })
      else if (item !== null && typeof item === 'object') {
        const row = {}
        if (typeof item.path === 'string') row.path = item.path
        else if (typeof item.name === 'string') row.path = item.name
        if (typeof item.bytes === 'number' && Number.isFinite(item.bytes)) row.bytes = item.bytes
        if (item.isEntry === true) row.isEntry = true
        if (typeof item.entry === 'string') row.entry = item.entry
        entries.push(row)
      }
    }
    entries.sort((left, right) => {
      const a = left.path ?? ''
      const b = right.path ?? ''
      return a < b ? -1 : a > b ? 1 : 0
    })
  }
  return { topLevelKeys, entries }
}

function collectMetafiles(rootAbs, requireMetafiles) {
  const directory = join(rootAbs, ...METAFILE_DIRECTORY_REL.split('/'))
  const files = []
  if (existsSync(directory)) {
    const entries = readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const file = join(directory, entry.name)
      const raw = readFileSync(file)
      let parsed
      try {
        parsed = JSON.parse(raw.toString('utf8'))
      } catch (error) {
        throw new Error(`[artifact-parity] invalid build metafile ${METAFILE_DIRECTORY_REL}/${entry.name}: ${error instanceof Error ? error.message : String(error)}`)
      }
      const moduleIds = metafileModuleIds(parsed)
      files.push({
        file: `${METAFILE_DIRECTORY_REL}/${entry.name}`,
        bytes: raw.length,
        sha256: sha256Hex(raw),
        ...summarizeMetafile(parsed),
        moduleIds,
        moduleCount: moduleIds.length,
        testModuleIds: moduleIds.filter(id => TEST_MODULE_PATTERN.test(id)),
      })
    }
  }
  if (requireMetafiles && files.length === 0) {
    throw new Error(`[artifact-parity] build metafiles are required but ${METAFILE_DIRECTORY_REL} contains no *.json files`)
  }
  return {
    present: files.length > 0,
    directory: METAFILE_DIRECTORY_REL,
    digest: files.length === 0 ? null : metafileDigest(files),
    files,
  }
}

function dependencyGraphSummary(rootAbs) {
  const manifest = readJsonSafe(join(rootAbs, 'package.json')) ?? {}
  const normalizeVersionMap = field => {
    const value = manifest[field]
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
    const result = {}
    for (const name of Object.keys(value).sort()) result[name] = value[name]
    return result
  }
  const dependencies = normalizeVersionMap('dependencies')
  const peerDependencies = normalizeVersionMap('peerDependencies')
  const optionalDependencies = normalizeVersionMap('optionalDependencies')
  const rawMeta = manifest.peerDependenciesMeta !== null && typeof manifest.peerDependenciesMeta === 'object'
    && !Array.isArray(manifest.peerDependenciesMeta) ? manifest.peerDependenciesMeta : {}
  const peerDependenciesMeta = {}
  for (const name of Object.keys(rawMeta).sort()) {
    const meta = rawMeta[name]
    peerDependenciesMeta[name] = meta !== null && typeof meta === 'object'
      ? Object.fromEntries(Object.keys(meta).sort().map(key => [key, meta[key]]))
      : meta
  }
  const names = new Set([
    ...Object.keys(dependencies),
    ...Object.keys(peerDependencies),
    ...Object.keys(optionalDependencies),
  ])
  const optionalPeers = Object.keys(peerDependencies)
    .filter(name => peerDependenciesMeta[name]?.optional === true)
    .sort()
  const optionalPeerSet = new Set(optionalPeers)
  const requiredPeers = Object.keys(peerDependencies)
    .filter(name => !optionalPeerSet.has(name))
    .sort()
  const digest = sha256Hex(JSON.stringify({
    dependencies,
    peerDependencies,
    optionalDependencies,
    peerDependenciesMeta,
  }))
  return {
    count: names.size,
    digest,
    runtime: Object.keys(dependencies).sort(),
    requiredPeers,
    optionalPeers,
  }
}

function normalizeProvenanceArtifacts(artifacts) {
  const entries = Array.isArray(artifacts)
    ? artifacts
    : artifacts !== null && typeof artifacts === 'object' ? Object.values(artifacts) : []
  const pick = name => {
    const found = entries.find(entry => entry?.name === name)
    if (found === undefined) throw new Error(`[artifact-parity] provenance requires artifact ${name}`)
    return {
      name: found.name,
      version: found.version,
      sha256: found.sha256,
      bytes: found.bytes,
    }
  }
  return {
    scoped: pick(SCOPED_PACKAGE_NAME),
    alias: pick(ALIAS_PACKAGE_NAME),
  }
}

/**
 * Build deterministic provenance for a dual-artifact manifest.
 *
 * Timestamps are intentionally excluded; the top-level manifest `createdAt`
 * remains outside this object. Build metafiles under `.engineering/metafile`
 * are hashed and summarized when present; `requireMetafiles` fails when absent.
 * @param options - `{ root, build, artifacts, normalized, requireMetafiles }`.
 * @returns deterministic provenance metadata.
 */
export function buildArtifactProvenance({
  root = REPO_ROOT,
  build,
  artifacts,
  normalized,
  requireMetafiles = false,
  sourceIdentity: sourceIdentityOverride,
} = {}) {
  if (build === null || typeof build !== 'object') {
    throw new Error('[artifact-parity] provenance requires build metadata')
  }
  const rootAbs = resolve(root)
  const source = resolveSourceIdentity(rootAbs, sourceIdentityOverride)
  const toolchainBase = toolchainIdentity(rootAbs)
  const normalizedInput = normalized ?? {}
  const coreDigest = normalizedInput.comparisonDigest ?? normalizedInput.normalizedDigest ?? null
  const normalizedDigest = normalizedInput.normalizedDigest ?? normalizedInput.comparisonDigest ?? null
  const allowedDifferences = Array.isArray(normalizedInput.allowedDifferences)
    ? normalizedInput.allowedDifferences.map(item => (typeof item === 'string' ? item : item.path)).sort()
    : []
  const metafilesRaw = collectMetafiles(rootAbs, requireMetafiles)
  const moduleIds = new Set(metafilesRaw.files.flatMap(file => file.moduleIds ?? []))
  const testModuleIds = metafilesRaw.files.flatMap(file => file.testModuleIds ?? [])
  const metafiles = {
    present: metafilesRaw.present,
    directory: metafilesRaw.directory,
    digest: metafilesRaw.digest,
    files: metafilesRaw.files.map(({ moduleIds: _moduleIds, testModuleIds: _testModuleIds, ...file }) => file),
  }
  const dependencyGraph = dependencyGraphSummary(rootAbs)
  dependencyGraph.moduleCount = moduleIds.size > 0 ? moduleIds.size : dependencyGraph.count
  dependencyGraph.testModules = new Set(testModuleIds).size
  const flagsDigest = sha256Hex(JSON.stringify({
    node: process.versions.node,
    abi: process.versions.modules,
    platform: process.platform,
    arch: process.arch,
    buildKey: build.key,
  }))
  return {
    schema: 1,
    source: {
      version: source.version,
      commit: source.commit,
      tree: source.tree,
      dirty: source.dirty,
      complete: source.complete,
      sourceDigest: source.sourceDigest,
    },
    toolchain: {
      lockfileSha256: toolchainBase.lockfileSha256,
      compiler: toolchainBase.compiler,
      node: process.versions.node,
      abi: process.versions.modules,
      platform: process.platform,
      arch: process.arch,
      inputDigest: build.inputDigest,
      libDigest: build.libDigest,
      flagsDigest,
    },
    build: {
      key: build.key,
      inputDigest: build.inputDigest,
      libDigest: build.libDigest,
      platform: build.platform,
      arch: build.arch,
      node: build.node,
    },
    metafiles,
    dependencyGraph,
    artifacts: normalizeProvenanceArtifacts(artifacts),
    normalized: {
      memberCount: normalizedInput.memberCount ?? 0,
      scopedDigest: normalizedInput.scopedDigest ?? null,
      aliasDigest: normalizedInput.aliasDigest ?? null,
      comparisonDigest: normalizedInput.comparisonDigest ?? normalizedInput.normalizedDigest ?? null,
      normalizedDigest,
      coreDigest,
      allowedDifferencePaths: allowedDifferences,
    },
    normalizedDigest,
  }
 }

function requireProvenanceField(condition, failures, message) {
  if (!condition) failures.push(message)
  return condition
}

function validateProvenanceObject({ manifest, provenance, verification, failures }) {
  if (provenance === null || typeof provenance !== 'object' || Array.isArray(provenance)) {
    failures.push('provenance must be an object')
    return
  }
  if (provenance.schema !== 1) failures.push(`provenance.schema ${JSON.stringify(provenance.schema)} is not 1`)

  const source = provenance.source
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    failures.push('provenance.source is missing')
  } else {
    requireProvenanceField(typeof source.commit === 'string', failures, 'provenance.source.commit must be a string')
    requireProvenanceField(typeof source.tree === 'string', failures, 'provenance.source.tree must be a string')
    requireProvenanceField(typeof source.dirty === 'boolean', failures, 'provenance.source.dirty must be a boolean')
    requireProvenanceField(typeof source.complete === 'boolean', failures, 'provenance.source.complete must be a boolean')
    if (source.complete === true) {
      requireProvenanceField(/^[0-9a-f]{40}$/u.test(source.commit), failures, 'provenance.source.commit is not a git commit')
      requireProvenanceField(/^[0-9a-f]{40}$/u.test(source.tree), failures, 'provenance.source.tree is not a git tree')
      requireProvenanceField(typeof source.sourceDigest === 'string' && HEX64_PATTERN.test(source.sourceDigest),
        failures, 'provenance.source.sourceDigest must be a sha256 digest for a complete snapshot')
    } else {
      requireProvenanceField(source.sourceDigest === null || (typeof source.sourceDigest === 'string' && HEX64_PATTERN.test(source.sourceDigest)),
        failures, 'provenance.source.sourceDigest must be null or a sha256 digest')
    }
  }

  const toolchain = provenance.toolchain
  if (toolchain === null || typeof toolchain !== 'object' || Array.isArray(toolchain)) {
    failures.push('provenance.toolchain is missing')
  } else {
    requireProvenanceField(toolchain.lockfileSha256 === null
      || (typeof toolchain.lockfileSha256 === 'string' && HEX64_PATTERN.test(toolchain.lockfileSha256)),
    failures, 'provenance.toolchain.lockfileSha256 must be a sha256 digest or null')
    requireProvenanceField(toolchain.compiler === null || typeof toolchain.compiler === 'string',
      failures, 'provenance.toolchain.compiler must be a string or null')
    for (const field of ['node', 'abi', 'platform', 'arch']) {
      requireProvenanceField(typeof toolchain[field] === 'string' && toolchain[field] !== '',
        failures, `provenance.toolchain.${field} must be a non-empty string`)
    }
  }

  const build = provenance.build
  const manifestBuild = manifest.build ?? {}
  if (build === null || typeof build !== 'object' || Array.isArray(build)) {
    failures.push('provenance.build is missing')
  } else {
    for (const field of ['key', 'inputDigest', 'libDigest']) {
      requireProvenanceField(typeof build[field] === 'string' && HEX64_PATTERN.test(build[field]),
        failures, `provenance.build.${field} must be a sha256 digest`)
      if (build[field] !== manifestBuild[field]) {
        failures.push(`provenance.build.${field} ${JSON.stringify(build[field])} != manifest.build.${field} ${JSON.stringify(manifestBuild[field])}`)
      }
    }
    for (const field of ['platform', 'arch', 'node']) {
      if (build[field] !== manifestBuild[field]) {
        failures.push(`provenance.build.${field} ${JSON.stringify(build[field])} != manifest.build.${field} ${JSON.stringify(manifestBuild[field])}`)
      }
    }
  }

  const metafiles = provenance.metafiles
  if (metafiles === null || typeof metafiles !== 'object' || Array.isArray(metafiles)
    || typeof metafiles.present !== 'boolean' || !Array.isArray(metafiles.files)) {
    failures.push('provenance.metafiles must record present and files')
  } else {
    if (metafiles.directory !== METAFILE_DIRECTORY_REL) {
      failures.push(`provenance.metafiles.directory must be ${METAFILE_DIRECTORY_REL}`)
    }
    if (metafiles.present === true && metafiles.files.length === 0) {
      failures.push('provenance.metafiles.present is true but files is empty')
    }
    if (metafiles.present === false && metafiles.files.length !== 0) {
      failures.push('provenance.metafiles.present is false but files is not empty')
    }
    let validRows = true
    for (const file of metafiles.files) {
      if (file === null || typeof file !== 'object'
        || typeof file.file !== 'string' || !Number.isSafeInteger(file.bytes) || file.bytes < 0
        || typeof file.sha256 !== 'string' || !HEX64_PATTERN.test(file.sha256)) {
        failures.push('provenance.metafiles.files contains an invalid entry')
        validRows = false
        break
      }
    }
    if (validRows) {
      const expectedDigest = metafiles.files.length === 0 ? null : metafileDigest(metafiles.files)
      if (metafiles.digest !== expectedDigest) {
        failures.push('provenance.metafiles.digest does not match its file rows')
      }
    }
  }

  const dependencies = provenance.dependencyGraph
  if (dependencies === null || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
    failures.push('provenance.dependencyGraph is missing')
  } else {
    requireProvenanceField(Number.isSafeInteger(dependencies.count) && dependencies.count >= 0,
      failures, 'provenance.dependencyGraph.count must be a non-negative integer')
    requireProvenanceField(typeof dependencies.digest === 'string' && HEX64_PATTERN.test(dependencies.digest),
      failures, 'provenance.dependencyGraph.digest must be a sha256 digest')
  }

  const artifacts = provenance.artifacts
  labelLoop: for (const [label, packageName] of [['scoped', SCOPED_PACKAGE_NAME], ['alias', ALIAS_PACKAGE_NAME]]) {
    const recorded = artifacts?.[label]
    if (recorded === null || typeof recorded !== 'object') {
      failures.push(`provenance.artifacts.${label} is missing`)
      continue
    }
    if (recorded.name !== packageName) {
      failures.push(`provenance.artifacts.${label}.name ${JSON.stringify(recorded.name)} != ${JSON.stringify(packageName)}`)
    }
    if (typeof recorded.version !== 'string') {
      failures.push(`provenance.artifacts.${label}.version must be a string`)
    }
    if (!Number.isSafeInteger(recorded.bytes) || recorded.bytes < 0) {
      failures.push(`provenance.artifacts.${label}.bytes must be a non-negative integer`)
    }
    if (typeof recorded.sha256 !== 'string' || !HEX64_PATTERN.test(recorded.sha256)) {
      failures.push(`provenance.artifacts.${label}.sha256 must be a sha256 digest`)
    }
    const manifestEntry = packageEntryFromManifest(manifest, packageName)
    if (manifestEntry === undefined) {
      failures.push(`provenance.artifacts.${label} has no manifest package entry`)
      continue labelLoop
    }
    for (const field of ['name', 'version', 'sha256', 'bytes']) {
      if (recorded[field] !== manifestEntry[field]) {
        failures.push(`provenance.artifacts.${label}.${field} ${JSON.stringify(recorded[field])} != manifest package ${field} ${JSON.stringify(manifestEntry[field])}`)
      }
    }
    if (verification !== undefined) {
      const verified = verification[label]
      if (verified !== undefined) {
        if (verified.name !== recorded.name) {
          failures.push(`provenance.artifacts.${label}.name ${JSON.stringify(recorded.name)} != verified package name ${JSON.stringify(verified.name)}`)
        }
        if (verified.version !== undefined && verified.version !== recorded.version) {
          failures.push(`provenance.artifacts.${label}.version ${JSON.stringify(recorded.version)} != verified version ${JSON.stringify(verified.version)}`)
        }
      }
    }
  }

  const normalized = provenance.normalized
  const manifestNormalized = manifest.normalized ?? {}
  if (normalized === null || typeof normalized !== 'object' || Array.isArray(normalized)) {
    failures.push('provenance.normalized is missing')
  } else {
    if (!Number.isSafeInteger(normalized.memberCount) || normalized.memberCount < 0) {
      failures.push('provenance.normalized.memberCount must be a non-negative integer')
    }
    for (const field of ['scopedDigest', 'aliasDigest', 'comparisonDigest', 'normalizedDigest', 'coreDigest']) {
      if (typeof normalized[field] !== 'string' || !HEX64_PATTERN.test(normalized[field])) {
        failures.push(`provenance.normalized.${field} must be a sha256 digest`)
      }
    }
    if (normalized.comparisonDigest !== normalized.coreDigest
      || normalized.normalizedDigest !== normalized.coreDigest) {
      failures.push('provenance.normalized core digest fields disagree')
    }
    if (!Array.isArray(normalized.allowedDifferencePaths)) {
      failures.push('provenance.normalized.allowedDifferencePaths must be an array')
    } else {
      const expected = [...ALLOWED_DIFF_MEMBERS].sort()
      if (!isDeepStrictEqual([...normalized.allowedDifferencePaths].sort(), expected)) {
        failures.push('provenance.normalized.allowedDifferencePaths differs from the allowed transform set')
      }
    }
    for (const field of ['memberCount', 'scopedDigest', 'aliasDigest', 'comparisonDigest', 'normalizedDigest']) {
      if (manifestNormalized[field] !== undefined && normalized[field] !== manifestNormalized[field]) {
        failures.push(`provenance.normalized.${field} ${JSON.stringify(normalized[field])} != manifest.normalized.${field} ${JSON.stringify(manifestNormalized[field])}`)
      }
    }
    if (verification !== undefined) {
      if (normalized.memberCount !== verification.memberCount) {
        failures.push(`provenance.normalized.memberCount ${normalized.memberCount} != verified memberCount ${verification.memberCount}`)
      }
      for (const field of ['scopedDigest', 'aliasDigest', 'comparisonDigest', 'normalizedDigest']) {
        if (normalized[field] !== verification[field]) {
          failures.push(`provenance.normalized.${field} ${JSON.stringify(normalized[field])} != verified ${field} ${JSON.stringify(verification[field])}`)
        }
      }
      const verifiedDifferences = Array.isArray(verification.allowedDifferences)
        ? verification.allowedDifferences.map(item => item.path).sort() : []
      if (Array.isArray(normalized.allowedDifferencePaths)
        && !isDeepStrictEqual([...normalized.allowedDifferencePaths].sort(), verifiedDifferences)) {
        failures.push('provenance.normalized.allowedDifferencePaths differs from verified differences')
      }
    }
  }
}

/**
 * Validate a dual-artifact manifest's provenance and sealed artifact hashes.
 * @param manifest - parsed manifest.json.
 * @param options - `{ root, scopedTarball, aliasTarball, verification, requireMetafiles }`.
 * @returns `{ ok, provenance }`; throws with every violation.
 */
export async function verifyArtifactProvenance(manifest, {
  root = REPO_ROOT,
  scopedTarball,
  aliasTarball,
  verification,
  requireMetafiles = false,
  sourceIdentity: sourceIdentityOverride,
} = {}) {
  const failures = []
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    failures.push('artifact manifest must be an object')
  } else {
    const packages = Array.isArray(manifest.packages) ? manifest.packages : []
    if (packages.length === 0) failures.push('artifact manifest packages are missing')
    for (const [label, name, tarball] of [
      ['scoped', SCOPED_PACKAGE_NAME, scopedTarball],
      ['alias', ALIAS_PACKAGE_NAME, aliasTarball],
    ]) {
      const entry = packageEntryFromManifest(manifest, name)
      if (entry === undefined) {
        failures.push(`manifest is missing package ${name}`)
        continue
      }
      if (typeof entry.sha256 !== 'string' || !HEX64_PATTERN.test(entry.sha256)) {
        failures.push(`manifest ${label} artifact sha256 is invalid`)
      }
      if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
        failures.push(`manifest ${label} artifact bytes is invalid`)
      }
      if (tarball !== undefined) {
        const file = resolve(root, tarball)
        if (!existsSync(file)) {
          failures.push(`manifest ${label} tarball is missing at ${file}`)
        } else {
          const bytes = statSync(file).size
          const actualSha256 = await fileSha256(file)
          if (bytes !== entry.bytes) {
            failures.push(`manifest ${label} artifact bytes ${entry.bytes} != actual ${bytes}`)
          }
          if (actualSha256 !== entry.sha256) {
            failures.push(`manifest ${label} artifact sha256 ${entry.sha256} != actual ${actualSha256}`)
          }
        }
      }
    }
    if (manifest.provenance === undefined) {
      failures.push('manifest provenance is required to verify artifact freshness; run build:artifacts')
      if (requireMetafiles) {
        failures.push('build metafiles are required but manifest provenance records none')
      }
    } else {
      validateProvenanceObject({ manifest, provenance: manifest.provenance, verification, failures })
      const freshnessIssue = artifactFreshnessIssue(manifest, resolveSourceIdentity(root, sourceIdentityOverride))
      if (freshnessIssue !== undefined) failures.push(freshnessIssue)
      if (requireMetafiles && manifest.provenance?.metafiles?.present !== true) {
        failures.push('build metafiles are required but manifest provenance records none')
      }
    }
  }
  if (failures.length > 0) {
    throw failureError('[artifact-parity] artifact provenance verification failed', failures)
  }
  return { ok: true, provenance: manifest.provenance ?? null, metafilesRequired: requireMetafiles }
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
 * Find the most recent retained dual-artifact directory and require its
 * provenance to match the current checkout. The newest retained manifest is
 * authoritative: stale or dirty provenance is rejected instead of silently
 * falling back to an older directory.
 * @param options - `{ root, sourceIdentity }`.
 * @returns resolved artifact metadata or undefined.
 */
export function findLatestDualArtifacts({ root = REPO_ROOT, sourceIdentity: sourceIdentityOverride } = {}) {
  const rootAbs = resolve(root)
  const dualRoot = join(rootAbs, '.engineering', 'artifacts', 'dual')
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
  const freshnessIssue = artifactFreshnessIssue(latest.manifest, resolveSourceIdentity(rootAbs, sourceIdentityOverride))
  if (freshnessIssue !== undefined) throw new Error(`[artifact-parity] ${freshnessIssue}`)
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
 * @param options - `{ root, policy, fresh, keep, requireMetafiles }`.
 * @returns build summary with `dir`, `manifestFile`, tarball paths and packages.
 */
export async function createDualArtifacts({
  root = REPO_ROOT,
  policy = resolveResourcePolicy(),
  fresh = false,
  keep = process.env.DSH_ENGINEERING_KEEP === '1',
  requireMetafiles = false,
  sourceIdentity: sourceIdentityOverride,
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
      && existing.provenance !== undefined
      && artifactFreshnessIssue(existing, resolveSourceIdentity(rootAbs, sourceIdentityOverride)) === undefined
      && await artifactFilesMatch(existing, outputDir)) {
      const scopedEntry = packageEntryFromManifest(existing, SCOPED_PACKAGE_NAME)
      const aliasEntry = packageEntryFromManifest(existing, ALIAS_PACKAGE_NAME)
      const scopedTarball = scopedEntry.path ?? join(outputDir, scopedEntry.tarball)
      const aliasTarball = aliasEntry.path ?? join(outputDir, aliasEntry.tarball)
      const verification = await verifyArtifactPair(scopedTarball, aliasTarball, {
        root: rootAbs,
        requireMetafiles,
        ...(sourceIdentityOverride === undefined ? {} : { sourceIdentity: sourceIdentityOverride }),
      })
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
        provenance: buildArtifactProvenance({
          root: rootAbs,
          build: {
            key: artifact.key,
            inputDigest: build.inputDigest,
            libDigest: build.libDigest,
            platform: build.manifest?.platform,
            arch: build.manifest?.arch,
            node: build.manifest?.node,
          },
          artifacts: [
            {
              name: scopedPkg.name, version: scopedPkg.version, sha256: scopedSha256, bytes: scopedBytes,
            },
            {
              name: aliasPkg.name, version: aliasPkg.version, sha256: aliasSha256, bytes: aliasBytes,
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
          requireMetafiles,
          ...(sourceIdentityOverride === undefined ? {} : { sourceIdentity: sourceIdentityOverride }),
        }),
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

function optionalPeerNames(packageManifest) {
  const meta = packageManifest?.peerDependenciesMeta
  const peers = Object.keys(packageManifest?.peerDependencies ?? {})
  if (meta === null || typeof meta !== 'object') return []
  return peers.filter(name => meta[name]?.optional === true).sort()
}

function requiredPeerNames(packageManifest) {
  const optional = new Set(optionalPeerNames(packageManifest))
  return Object.keys(packageManifest?.peerDependencies ?? {})
    .filter(name => !optional.has(name))
    .filter(name => name !== SCOPED_PACKAGE_NAME && name !== ALIAS_PACKAGE_NAME)
    .sort()
}

function linkHostPeers({ root, consumerRoot, packageManifest, minimal = false }) {
  const nodeModules = join(consumerRoot, 'node_modules')
  mkdirSync(nodeModules, { recursive: true })
  const declared = new Set()
  if (minimal) {
    for (const name of Object.keys(packageManifest?.dependencies ?? {})) {
      if (name !== SCOPED_PACKAGE_NAME && name !== ALIAS_PACKAGE_NAME) declared.add(name)
    }
    for (const name of requiredPeerNames(packageManifest)) declared.add(name)
  } else {
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const name of Object.keys(packageManifest?.[field] ?? {})) {
        if (name !== SCOPED_PACKAGE_NAME && name !== ALIAS_PACKAGE_NAME) declared.add(name)
      }
    }
  }
  const linked = []
  const missing = []
  const link = name => {
    if (name === SCOPED_PACKAGE_NAME || name === ALIAS_PACKAGE_NAME) return
    if (linked.includes(name)) return
    const source = join(root, 'node_modules', ...name.split('/'))
    if (!existsSync(source)) {
      if (minimal) missing.push(name)
      return
    }
    const target = join(nodeModules, ...name.split('/'))
    if (existsSync(target)) return
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir')
    linked.push(name)
  }
  if (!minimal) {
    const isDistributionPackage = packageManifest?.name === SCOPED_PACKAGE_NAME || packageManifest?.name === ALIAS_PACKAGE_NAME
    const usesHostScope = isDistributionPackage || [...declared].some(name => name.startsWith('@deepseek-ai/'))
    if (usesHostScope) {
      const scopeRoot = join(root, 'node_modules', '@deepseek-ai')
      if (existsSync(scopeRoot)) {
        for (const entry of readdirSync(scopeRoot)) link(`@deepseek-ai/${entry}`)
      }
    }
  }
  for (const name of declared) link(name)
  if (minimal && missing.length > 0) {
    throw new Error(`[artifact-parity] required runtime dependencies/peers are missing from checkout: ${missing.sort().join(', ')}`)
  }
  return linked.sort()
}

function listPackageFiles(packageDir, relativeDir = '') {
  const directory = relativeDir === '' ? packageDir : join(packageDir, ...relativeDir.split('/'))
  if (!existsSync(directory)) return []
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const rel = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...listPackageFiles(packageDir, rel))
    } else if (entry.isFile()) {
      files.push(rel)
    }
  }
  return files.sort()
}

function resolveRuntimeExportTarget(entry) {
  if (typeof entry === 'string') return entry
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  for (const condition of Object.keys(entry)) {
    if (condition !== 'node' && condition !== 'import' && condition !== 'default') continue
    const target = resolveRuntimeExportTarget(entry[condition])
    if (target !== undefined) return target
  }
  return undefined
}

function declaredRuntimeExportTargets(entry) {
  const targets = []
  if (typeof entry === 'string') {
    targets.push(entry)
  } else if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
    for (const condition of ['default', 'import']) {
      const target = entry[condition]
      if (typeof target === 'string') targets.push(target)
    }
  }
  return [...new Set(targets)]
}

function buildExportChecks({ packageName, packageManifest, packageDir }) {
  const checks = []
  const files = listPackageFiles(packageDir)
  const exportsField = packageManifest?.exports
  if (exportsField === null || typeof exportsField !== 'object' || Array.isArray(exportsField)) {
    return checks
  }
  for (const [subpath, entry] of Object.entries(exportsField)) {
    if (!subpath.startsWith('.')) continue
    if (subpath === './package.json') {
      checks.push({
        subpath,
        kind: 'package.json',
        specifier: `${packageName}/package.json`,
        runtimeTarget: 'package.json',
        targets: ['package.json'],
      })
      continue
    }
    if (subpath.includes('*')) {
      const target = resolveRuntimeExportTarget(entry)
      let concrete
      if (typeof target === 'string' && target.startsWith('./') && target.includes('*')) {
        const pattern = new RegExp(`^${target.slice(2).split('*').map(part => escapeRegExp(part)).join('(.+)')}$`, 'u')
        for (const file of files) {
          const match = pattern.exec(file)
          if (match !== null) {
            const capture = match[1]
            concrete = { file, capture }
            break
          }
        }
      }
      if (concrete === undefined) {
        checks.push({
          subpath,
          kind: 'wildcard',
          specifier: `${packageName}/${subpath.slice(2).replace('*', 'missing')}`,
          runtimeTarget: null,
          targets: [],
        })
        continue
      }
      const requestSubpath = subpath.replace('*', concrete.capture)
      checks.push({
        subpath,
        kind: 'wildcard',
        specifier: `${packageName}/${requestSubpath.slice(2)}`,
        runtimeTarget: concrete.file,
        targets: [concrete.file],
      })
      continue
    }
    const runtimeTarget = resolveRuntimeExportTarget(entry)
    const targets = declaredRuntimeExportTargets(entry)
      .map(target => (target.startsWith('./') ? target.slice(2) : target))
    checks.push({
      subpath,
      kind: 'subpath',
      specifier: specifierForSubpath(packageName, subpath),
      runtimeTarget: typeof runtimeTarget === 'string' && runtimeTarget.startsWith('./')
        ? runtimeTarget.slice(2) : null,
      targets,
    })
  }
  return checks
}

async function optionalPeerReport({ packageDir, packageManifest }) {
  const declared = optionalPeerNames(packageManifest)
  if (declared.length === 0) {
    return { declared: [], staticallyRequired: [], notStaticallyRequired: [] }
  }
  const { importSpecifiers } = await import('./static-ssh-imports.mjs')
  const declaredSet = new Set(declared)
  const packageFiles = listPackageFiles(packageDir)
  const fileSet = new Set(packageFiles)
  const roots = new Set()
  for (const entry of Object.values(packageManifest.exports ?? {})) {
    const target = resolveRuntimeExportTarget(entry)
    if (typeof target === 'string' && target.startsWith('./') && /\.(?:cjs|mjs|js)$/u.test(target)) {
      roots.add(target.slice(2))
    }
  }
  if (typeof packageManifest.main === 'string') {
    const main = packageManifest.main.replace(/^\.\//u, '')
    if (/\.(?:cjs|mjs|js)$/u.test(main)) roots.add(main)
  }
  const resolveRelative = (fromRel, specifier) => {
    if (!specifier.startsWith('.')) return undefined
    const base = posix.normalize(posix.join(posix.dirname(fromRel), specifier))
    const candidates = [
      base,
      `${base}.js`,
      `${base}.mjs`,
      `${base}.cjs`,
      `${base}.json`,
      posix.join(base, 'index.js'),
    ]
    return candidates.find(candidate => fileSet.has(candidate))
  }
  const queue = [...roots]
  const visited = new Set()
  const staticallyRequired = new Set()
  while (queue.length > 0) {
    const rel = queue.pop()
    if (visited.has(rel) || !fileSet.has(rel)) continue
    visited.add(rel)
    const source = readFileSync(join(packageDir, ...rel.split('/')), 'utf8')
    for (const specifier of importSpecifiers(source, false)) {
      if (specifier.startsWith('.')) {
        const resolved = resolveRelative(rel, specifier)
        if (resolved !== undefined && /\.(?:cjs|mjs|js)$/u.test(resolved)) queue.push(resolved)
        continue
      }
      const parts = specifier.split('/')
      const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
      if (declaredSet.has(name)) staticallyRequired.add(name)
    }
  }
  const requiredList = declared.filter(name => staticallyRequired.has(name))
  return {
    declared: [...declared].sort(),
    staticallyRequired: requiredList,
    notStaticallyRequired: declared.filter(name => !staticallyRequired.has(name)),
  }
}

function exportSubpaths(pkg) {
  return Object.keys(pkg.exports ?? {})
    .filter(key => key === '.' || key.startsWith('./'))
    .filter(key => !key.includes('*') && key !== './package.json')
}

function specifierForSubpath(packageName, subpath) {
  return subpath === '.' ? packageName : `${packageName}/${subpath.slice(2)}`
}

async function verifyIndependentPackageInstall({ tarball, packageName, version, keep = false }) {
  const installRoot = mkdtempSync(join(tmpdir(), 'dsh-packed-install-'))
  const stagedTarball = join(installRoot, 'plugin.tgz')
  const consumerRoot = join(installRoot, 'consumer')
  const env = {}
  const secretKey = /(?:api[_-]?key|token|secret|password|credential|authorization|cookie)/iu
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !secretKey.test(key)) env[key] = value
  }
  env.HOME = join(installRoot, 'home')
  env.USERPROFILE = env.HOME
  env.npm_config_cache = join(installRoot, 'npm-cache')
  env.npm_config_userconfig = join(installRoot, 'npmrc')
  env.npm_config_audit = 'false'
  env.npm_config_fund = 'false'
  env.npm_config_update_notifier = 'false'
  try {
    mkdirSync(env.HOME, { recursive: true })
    mkdirSync(consumerRoot, { recursive: true })
    copyFileSync(resolve(tarball), stagedTarball)
    writeFileSync(join(consumerRoot, 'package.json'), '{"private":true}\n')
    writeFileSync(env.npm_config_userconfig, '')
    const npmArgs = [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--no-package-lock',
      '--legacy-peer-deps',
      '--prefer-offline',
      stagedTarball,
    ]
    const npmOptions = {
      cwd: consumerRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeoutMs: 120 * 1000,
    }
    const windowsNpmCli = process.platform === 'win32'
      ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
      : undefined
    const result = windowsNpmCli !== undefined && existsSync(windowsNpmCli)
      ? await runCommand(process.execPath, [windowsNpmCli, ...npmArgs], npmOptions)
      : await runCommand(process.platform === 'win32' ? 'npm.cmd' : 'npm', npmArgs, npmOptions)
    const installedPackageDir = join(consumerRoot, 'node_modules', ...packageName.split('/'))
    const installedManifestPath = join(installedPackageDir, 'package.json')
    let installedManifest
    if (existsSync(installedManifestPath)) {
      try {
        installedManifest = JSON.parse(readFileSync(installedManifestPath, 'utf8'))
      } catch {
        installedManifest = undefined
      }
    }
    const realConsumer = realpathSync.native(consumerRoot)
    const realInstalled = existsSync(installedPackageDir) ? realpathSync.native(installedPackageDir) : undefined
    const installedInsideConsumer = realInstalled !== undefined
      && (realInstalled === realConsumer || realInstalled.startsWith(`${realConsumer}${sep}`))
    const ok = result.code === 0
      && installedManifest?.name === packageName
      && installedManifest?.version === version
      && installedInsideConsumer === true
      && existsSync(join(installedPackageDir, 'lib', 'index.js'))
    return {
      ok,
      manager: 'npm',
      packageName,
      version,
      exitCode: result.code,
      stagedTarball,
      consumerRoot,
      installedPackageDir,
      installedInsideConsumer,
      installedManifest: installedManifest === undefined
        ? null
        : { name: installedManifest.name, version: installedManifest.version },
      stdoutTail: String(result.stdout ?? '').slice(-1024),
      stderrTail: String(result.stderr ?? '').slice(-1024),
      ...(keep ? { kept: true } : {}),
    }
  } finally {
    if (!keep) rmSync(installRoot, { recursive: true, force: true })
  }
}

async function installTarForConsumer({ tarball, consumerRoot, packageName, scratch, slug, root, minimal = false }) {
  validatePackedPackageName(packageName, 'expected package name')
  const extractRoot = join(scratch, `${slug}-extract`)
  const reader = await openTarGz(tarball, { maxArchiveBytes: MAX_ARCHIVE_BYTES })
  await reader.extractTo(extractRoot, { maxBytes: MAX_ARCHIVE_BYTES })
  const extracted = join(extractRoot, 'package')
  if (!existsSync(join(extracted, 'package.json'))) {
    throw new Error(`[artifact-parity] ${tarball} did not extract package/`)
  }
  const packageManifest = JSON.parse(readFileSync(join(extracted, 'package.json'), 'utf8'))
  validatePackedPackageName(packageManifest.name, `${slug} tarball package name`)
  if (packageManifest.name !== packageName) {
    throw new Error(`[artifact-parity] tarball package name ${JSON.stringify(packageManifest.name)} != ${JSON.stringify(packageName)}`)
  }
  const nodeModules = join(consumerRoot, 'node_modules')
  const packageDir = join(nodeModules, ...packageName.split('/'))
  mkdirSync(dirname(packageDir), { recursive: true })
  renameSync(extracted, packageDir)
  writeFileSync(join(consumerRoot, 'package.json'), '{"private":true}\n')
  const hostPeers = linkHostPeers({ root, consumerRoot, packageManifest, minimal })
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
    const target = resolveRuntimeExportTarget(entry)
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

const CONSUMER_CHECKER_SOURCE = `import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const resultPath = process.env.DSH_CONSUMER_CHECK_RESULT
const result = {
  ok: false,
  failures: [],
  imported: [],
  exportResolved: [],
  rowResolved: [],
  clientLoaderIds: [],
  resolvedRoot: null,
  unexportedRejected: false,
  unexportedCode: null,
  unexportedChecks: [],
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
  const privateEntry = realpathSync(joinPath(packageDir, 'lib/authority-launcher.js'))
  if (!inside(packageDir, privateEntry)) throw new Error('private launcher escapes installation')
  if (config.inspectLauncher) {
    const api = await import(pathToFileURL(privateEntry).href)
    for (const name of ['inspectHostProgram', 'verifyInstalledModes', 'installProfile',
      'openInstalledSupervisor', 'serveInheritedHost', 'confirmInstalledMigration']) {
      if (typeof api[name] !== 'function') throw new Error('private launcher lacks ' + name)
    }
    let loaded = false
    let refused = false
    try {
      await api.serveInheritedHost(() => { loaded = true })
    } catch (error) {
      refused = error instanceof Error && error.message === 'private-launch-required'
    }
    if (!refused || loaded) throw new Error('private launcher admitted a consumer without supervised IPC')
    result.privateLauncherRejected = true
  }
  for (const check of config.exportChecks || []) {
    const label = 'export ' + check.subpath
    try {
      for (const target of check.targets || []) {
        const expected = resolve(packageDir, ...String(target).split('/'))
        if (!inside(packageDir, expected)) {
          fail(label + ' target escapes package: ' + target)
        } else if (!existsSync(expected)) {
          fail(label + ' target ' + target + ' is missing')
        }
      }
      if (typeof check.runtimeTarget !== 'string' || check.runtimeTarget === '') {
        fail(label + ' has no runtime import/default target')
        continue
      }
      const expectedRuntime = resolve(packageDir, ...check.runtimeTarget.split('/'))
      if (!inside(packageDir, expectedRuntime)) {
        fail(label + ' runtime target escapes package: ' + check.runtimeTarget)
        continue
      }
      if (!existsSync(expectedRuntime)) {
        fail(label + ' runtime target ' + check.runtimeTarget + ' is missing')
        continue
      }
      const resolvedUrl = import.meta.resolve(check.specifier)
      const resolvedFile = realpathSync(fileURLToPath(resolvedUrl))
      const expectedFile = realpathSync(expectedRuntime)
      if (resolvedFile === privateEntry) fail(label + ' exposes the private launcher')
      if (resolvedFile !== expectedFile) {
        fail(label + ' resolved to ' + resolvedFile + ' instead of ' + expectedFile)
      } else {
        result.exportResolved.push(check.subpath)
      }
    } catch (error) {
      fail(label + ' (' + check.specifier + ') did not resolve: ' + String(error && error.message ? error.message : error))
    }
  }
  for (const specifier of config.importSpecifiers) {
    try {
      await import(specifier)
      result.imported.push(specifier)
    } catch (error) {
      fail('import ' + specifier + ' failed: ' + String(error && error.stack ? error.stack : error))
    }
  }
  const unexportedSpecifiers = config.unexportedSpecifiers || [config.unexportedSpecifier]
  const unexportedCodes = []
  for (const specifier of unexportedSpecifiers) {
    try {
      await import(specifier)
      fail('unexported subpath ' + specifier + ' imported successfully')
      result.unexportedChecks.push({ specifier, rejected: false, code: null })
    } catch (error) {
      const code = error && error.code ? error.code : null
      const rejected = code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
      if (!rejected) {
        fail('unexported subpath ' + specifier + ' rejected with ' + String(code || error) + ' instead of ERR_PACKAGE_PATH_NOT_EXPORTED')
      }
      unexportedCodes.push(code)
      result.unexportedChecks.push({ specifier, rejected, code })
    }
  }
  result.unexportedRejected = result.unexportedChecks.length > 0
    && result.unexportedChecks.every(check => check.rejected === true)
  result.unexportedCode = result.unexportedRejected
    ? 'ERR_PACKAGE_PATH_NOT_EXPORTED'
    : (unexportedCodes.find(code => code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') || unexportedCodes[0] || null)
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
  if (config.checkClientLoader !== false
    && (ids.length !== 1 || ids[0] !== config.packageName)) {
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

async function validateTarballArtifact(tarball, { packageName, label }) {
  const entries = await readTarballEntries(tarball)
  const manifestEntry = entries.get('package/package.json')
  let pkg
  if (manifestEntry?.content !== undefined) {
    try {
      pkg = JSON.parse(manifestEntry.content.toString('utf8'))
    } catch {
      pkg = undefined
    }
  }
  const rows = [...entries.entries()].map(([path, entry]) => ({
    path,
    type: entry.type,
    mode: entry.mode,
    size: entry.size,
    sha256: entry.sha256,
  }))
  const contents = new Map()
  for (const path of ALLOWED_DIFF_MEMBERS) {
    const entry = entries.get(path)
    if (entry?.content !== undefined) contents.set(path, entry.content)
  }
  const validation = validateArtifact({ label, packageName, rows, contents })
  return { entries, pkg: validation.pkg ?? pkg, failures: validation.failures }
}

async function repackTamperedCopy({ installedPackageDir, scratch, slug, mutate }) {
  const sourceRoot = join(scratch, `tamper-pack-${slug}-src`)
  const packageDir = join(sourceRoot, 'package')
  copyStagingTree(installedPackageDir, packageDir)
  await mutate(packageDir)
  const destination = join(scratch, `tamper-pack-${slug}-out`)
  mkdirSync(destination, { recursive: true })
  const { tarball } = packTarball(destination, packageDir)
  return tarball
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
    optionalPeersNotStaticallyRequired: {},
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
    for (const item of packages) {
      const artifact = await validateTarballArtifact(item.tarball, {
        packageName: item.name,
        label: item.slug,
      })
      if (artifact.pkg === undefined) {
        throw new Error(`[artifact-parity] ${item.slug} tarball has no readable package/package.json`)
      }
      validatePackedPackageName(artifact.pkg.name, `${item.slug} tarball package name`)
      if (artifact.pkg.name !== item.name) {
        throw new Error(`[artifact-parity] ${item.slug} tarball package name ${JSON.stringify(artifact.pkg.name)} != expected ${JSON.stringify(item.name)}`)
      }
      for (const failure of artifact.failures) failures.push(`${item.name}: ${failure}`)
    }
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
      const exportChecks = buildExportChecks({
        packageName: item.name,
        packageManifest,
        packageDir,
      })
      const primaryUnexported = `${item.name}/lib/index.js`
      const unexportedSpecifiers = [...new Set([
        primaryUnexported,
        `${item.name}/lib/authority-launcher.js`,
        `${item.name}/lib/client.js`,
        `${item.name}/lib/compat.js`,
        `${item.name}/lib/types/index.d.ts`,
        `${item.name}/internal/not-exported.js`,
      ])]
      const checkerFile = join(item.consumerRoot, '.dsh-consumer-check.mjs')
      writeConsumerChecker(checkerFile)
      const configFile = join(scratch, `check-${item.slug}.json`)
      const resultFile = join(scratch, `result-${item.slug}.json`)
      writeFileSync(configFile, `${JSON.stringify({
        packageName: item.name,
        consumerRoot: item.consumerRoot,
        packageDir,
        inspectLauncher: true,
        importSpecifiers,
        exportChecks,
        unexportedSpecifier: primaryUnexported,
        unexportedSpecifiers,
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

      const minimalConsumerRoot = join(scratch, `${item.slug}-minimal-consumer`)
      const minimalInstall = await installTarForConsumer({
        tarball: item.tarball,
        consumerRoot: minimalConsumerRoot,
        packageName: item.name,
        scratch,
        slug: `${item.slug}-minimal`,
        root: rootAbs,
        minimal: true,
      })
      const minimalCheckerFile = join(minimalConsumerRoot, '.dsh-consumer-check.mjs')
      writeConsumerChecker(minimalCheckerFile)
      const minimalConfigFile = join(scratch, `check-${item.slug}-minimal.json`)
      const minimalResultFile = join(scratch, `result-${item.slug}-minimal.json`)
      writeFileSync(minimalConfigFile, `${JSON.stringify({
        packageName: item.name,
        consumerRoot: minimalConsumerRoot,
        packageDir: minimalInstall.packageDir,
        importSpecifiers,
        exportChecks,
        unexportedSpecifier: primaryUnexported,
        unexportedSpecifiers: [primaryUnexported, `${item.name}/lib/authority-launcher.js`],
        rowSpecifiers: [],
        checkClientLoader: importSpecifiers.some(specifier =>
          specifier === item.name || specifier === `${item.name}/client`),
      }, null, 2)}\n`)
      const minimalChildResult = await runConsumerCheck({
        checkerFile: minimalCheckerFile,
        configFile: minimalConfigFile,
        resultFile: minimalResultFile,
        packageName: item.name,
        consumerRoot: minimalConsumerRoot,
      })
      if (!minimalChildResult.ok || minimalChildResult.failures.length > 0) {
        for (const failure of minimalChildResult.failures) {
          failures.push(`${item.name}: minimal-peer consumer: ${failure}`)
        }
      }
      const optionalPeers = await optionalPeerReport({ packageDir, packageManifest })
      summary.optionalPeersNotStaticallyRequired[item.name] = optionalPeers.notStaticallyRequired
      const independentInstall = await verifyIndependentPackageInstall({
        tarball: item.tarball,
        packageName: item.name,
        version: packageManifest.version,
        keep,
      })
      if (!independentInstall.ok) {
        const tail = [independentInstall.stderrTail, independentInstall.stdoutTail].filter(Boolean).join(' | ')
        failures.push(`${item.name}: independent npm install verification failed (exit ${independentInstall.exitCode ?? 'null'})${tail ? `: ${tail}` : ''}`)
      }
      installed.set(item.name, { item, packageDir, packageManifest })
      summary.packages.push({
        name: item.name,
        version: packageManifest.version,
        independentInstall,
        packageDir,
        hostPeers,
        imported: childResult.imported,
        exportsResolved: childResult.exportResolved ?? [],
        conditionMap: sortedExportConditions(packageManifest),
        unexportedSpecifier: primaryUnexported,
        unexportedSpecifiers,
        privateLauncherRejected: childResult.privateLauncherRejected === true,
        unexportedRejected: childResult.unexportedRejected === true,
        unexportedCode: childResult.unexportedCode,
        unexportedChecks: childResult.unexportedChecks ?? [],
        rowSpecifiers: childResult.rowResolved,
        clientLoaderIds: childResult.clientLoaderIds,
        resolvedRoot: childResult.resolvedRoot,
        installationClean: detection.ok,
        minimalPeers: {
          hostPeers: minimalInstall.hostPeers,
          imported: minimalChildResult.imported,
          exportsResolved: minimalChildResult.exportResolved ?? [],
          optionalPeers,
          optionalPeersNotStaticallyRequired: optionalPeers.notStaticallyRequired,
        },
      })
      if (childResult.unexportedRejected !== true) failures.push(`${item.name}: unexported subpath was not rejected`)
      const expectedExportCount = exportChecks.length
      if ((childResult.exportResolved ?? []).length !== expectedExportCount) {
        failures.push(`${item.name}: only ${(childResult.exportResolved ?? []).length}/${expectedExportCount} public export condition(s) resolved`)
      }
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

    // Negative 3: tampered installation missing lib/index.js must fail to import.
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
      summary.negatives.tamper.push({
        name: item.name, kind: 'missing-member', removed: 'lib/index.js', ...probe,
      })
    }

    // Negative 4: repacked tarball with a mutated non-allowed member byte,
    // and a hidden hook chunk reachable through an added conditional export.
    const cleanAlias = installed.get(ALIAS_PACKAGE_NAME)
    if (cleanAlias === undefined) {
      failures.push('cannot run repacked tamper negatives without the alias consumer')
    } else {
      let mutatedTarball
      try {
        mutatedTarball = await repackTamperedCopy({
          installedPackageDir: cleanAlias.packageDir,
          scratch,
          slug: 'alias-mutated',
          mutate: packageDir => {
            const file = join(packageDir, 'lib', 'compat.js')
            const original = readFileSync(file, 'utf8')
            writeFileSync(file, `${original}\n// tampered non-allowed member byte\n`)
          },
        })
      } catch (error) {
        failures.push(`could not repack mutated tamper copy: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (mutatedTarball !== undefined) {
        let rejected = false
        let message
        try {
          await verifyArtifactPair(scopedPath, mutatedTarball, { root: rootAbs })
        } catch (error) {
          rejected = true
          message = error instanceof Error ? error.message : String(error)
        }
        if (!rejected) failures.push('mutated tarball copy was not rejected by artifact parity')
        summary.negatives.tamper.push({
          name: ALIAS_PACKAGE_NAME,
          kind: 'mutated-member',
          member: 'lib/compat.js',
          rejected,
          message,
        })
      }

      let hiddenHookTarball
      try {
        hiddenHookTarball = await repackTamperedCopy({
          installedPackageDir: cleanAlias.packageDir,
          scratch,
          slug: 'alias-hidden-hook',
          mutate: packageDir => {
            writeFileSync(join(packageDir, 'lib', 'hidden-hook-chunk.js'), 'export const hiddenTestHook = true\n')
            const manifestFile = join(packageDir, 'package.json')
            const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
            manifest.exports['.'] = {
              ...manifest.exports['.'],
              test: './lib/hidden-hook-chunk.js',
            }
            writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
          },
        })
      } catch (error) {
        failures.push(`could not repack hidden-hook tamper copy: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (hiddenHookTarball !== undefined) {
        const validation = await validateTarballArtifact(hiddenHookTarball, {
          packageName: ALIAS_PACKAGE_NAME,
          label: ALIAS_PACKAGE_NAME,
        })
        const structuralRejected = validation.failures.some(failure =>
          /condition "test" is not allowed|not the canonical public entry/u.test(failure))
        let parityRejected = false
        try {
          await verifyArtifactPair(scopedPath, hiddenHookTarball, { root: rootAbs })
        } catch {
          parityRejected = true
        }
        if (!structuralRejected) {
          failures.push('hidden hook chunk added through conditional export was not rejected by structural manifest policy')
        }
        if (!parityRejected) {
          failures.push('hidden hook tarball was not rejected by artifact parity')
        }
        summary.negatives.tamper.push({
          name: ALIAS_PACKAGE_NAME,
          kind: 'hidden-hook-conditional-export',
          member: 'lib/hidden-hook-chunk.js',
          rejected: structuralRejected && parityRejected,
          structuralRejected,
          parityRejected,
          failures: validation.failures.slice(0, 3),
        })
      }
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
