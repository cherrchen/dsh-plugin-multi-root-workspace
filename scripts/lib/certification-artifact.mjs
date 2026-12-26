// This module also runs in the CI gate's dependency-free clean checkout.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openTarGz } from './tar.mjs'
import { artifactKey, REPO_ROOT } from './artifact-store.mjs'

const HEX64_PATTERN = /^[0-9a-f]{64}$/u
const GIT_HEX_PATTERN = /^[0-9a-f]{40}$/u

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function readJsonSafe(file) {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

// Shared artifacts retain their builder identity. A sealed Host run uses
// the same key but its own observed Node/ABI/platform/arch.
export function artifactFlagsDigest(buildKey, { node, abi, platform, arch }) {
  return sha256Hex(JSON.stringify({ node, abi, platform, arch, buildKey: buildKey ?? null }))
}

export function artifactBuildIssue(build, toolchain) {
  if (!['key', 'inputDigest', 'libDigest'].every(field => typeof build?.[field] === 'string' && HEX64_PATTERN.test(build[field])) ||
    !['platform', 'arch', 'node'].every(field => typeof build[field] === 'string' && build[field].trim()) ||
    !/^\d+\.\d+\.\d+$/u.test(build.node)) return 'incomplete dual build identity'
  const node = build.node.split('.').slice(0, 2).join('.')
  if (artifactKey(build.inputDigest, { platform: build.platform, arch: build.arch, node }) !== build.key) {
    return 'dual artifact buildKey disagrees with the input, platform, architecture or Node version'
  }
  if (!['platform', 'arch', 'node', 'inputDigest', 'libDigest'].every(field => toolchain?.[field] === build[field]) ||
    typeof toolchain?.abi !== 'string' || !/^\d+$/u.test(toolchain.abi) ||
    artifactFlagsDigest(build.key, toolchain) !== toolchain.flagsDigest) {
    return 'dual artifact builder toolchain or flagsDigest mismatch'
  }
  return undefined
}

/** Scope a CI relocation to this job and attempt. Local builds never read it. */
export function sharedStageFile(root, env = process.env) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_JOB !== 's66') return undefined
  if (![env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT].every(value => typeof value === 'string' && /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value))) ||
    typeof env.GITHUB_SHA !== 'string' || !GIT_HEX_PATTERN.test(env.GITHUB_SHA)) throw new Error('invalid s66 attempt identity')
  return join(root, '.engineering', 'artifacts', 'dual', `s66-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}.json`)
}

/** Select the exact local build or the shared build staged for this CI attempt. */
export function currentDualManifest(root = REPO_ROOT, env = process.env, read = readFileSync) {
  const dualRoot = join(root, '.engineering', 'artifacts', 'dual')
  const stage = sharedStageFile(root, env)
  const active = stage ?? join(root, '.engineering', 'build.json')
  const fail = reason => { throw new Error(`[artifact-parity] stale dual artifacts: ${reason}; run build:artifacts`) }
  if (!existsSync(active)) return stage ? fail('missing shared pair for this attempt') : undefined
  if (!lstatSync(active).isFile()) fail('invalid active build record')
  const input = read(active)
  let build
  try {
    build = JSON.parse(input.toString('utf8'))
  } catch {
    fail('invalid active build record')
  }
  if (typeof build?.key !== 'string' || !HEX64_PATTERN.test(build.key)) fail('invalid active build key')
  const dir = join(dualRoot, build.key)
  const manifestFile = join(dir, 'manifest.json')
  if (!existsSync(manifestFile)) return stage ? fail('staged manifest is missing') : undefined
  if (!lstatSync(dir).isDirectory() || !lstatSync(manifestFile).isFile()) fail('invalid retained artifact path')
  const bytes = read(manifestFile)
  if (stage && sha256Hex(bytes) !== build.manifestSha256) fail('staged manifest changed')
  const manifest = JSON.parse(bytes.toString('utf8'))
  if (!['key', 'inputDigest', 'libDigest', 'platform', 'arch', 'node'].every(field => manifest?.build?.[field] === build[field])) {
    fail('manifest does not match the active build')
  }
  if (stage && (build.platform !== 'linux' || manifest.provenance?.source?.commit !== env.GITHUB_SHA)) {
    fail('shared pair does not match the staged Linux commit')
  }
  const issue = artifactBuildIssue(manifest.build, manifest.provenance?.toolchain)
  if (issue) fail(issue)
  return { dir, manifest, manifestFile }
}

export const ALLOWED_DIFF_MEMBERS = Object.freeze([
  'package/package.json',
  'package/cordis.patch.yml',
  'package/lib/client.js',
])

export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024

export function failureError(prefix, failures) {
  const error = new Error(`${prefix}:\n${failures.map(failure => `  - ${failure}`).join('\n')}`)
  error.failures = failures
  return error
}

/**
 * Normalize a tarball into sorted rows with header-derived mode/type/size/sha.
 * @param tarball - path to the `.tgz`.
 * @returns sorted `{ path, type, mode, size, sha256 }` rows.
 */
export async function normalizeTarball(tarball, expectedPackage = undefined) {
  const reader = await openTarGz(tarball, { maxArchiveBytes: MAX_ARCHIVE_BYTES })
  const rows = []
  let found = false
  for await (const { entry, content } of reader.contents({ maxBytes: MAX_ARCHIVE_BYTES })) {
    if (expectedPackage && entry.name === 'package/package.json') {
      const pkg = JSON.parse(content.toString('utf8'))
      if (pkg.name !== expectedPackage.name || pkg.version !== expectedPackage.version) {
        throw new Error('archive package identity mismatch')
      }
      found = true
    }
    rows.push({
      path: entry.name,
      type: entry.type === '5' ? 'directory' : 'file',
      mode: entry.mode ?? (entry.type === '5' ? 0o755 : 0o644),
      size: entry.size,
      sha256: sha256Hex(content),
    })
  }
  if (expectedPackage && !found) throw new Error('archive lacks package identity')
  rows.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  return rows
}

export function rowsDigest(rows) {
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

/** Recompute the same member fingerprints as the full platform parity check. */
export async function verifyArchiveFingerprints(pair) {
  const [scoped, alias] = pair.artifacts
  const left = await normalizeTarball(scoped.tarball, scoped)
  const right = await normalizeTarball(alias.tarball, alias)
  const { checked, differences } = compareNormalizedMembers(left, right)
  const core = rowsDigest(left.filter(row => !ALLOWED_DIFF_MEMBERS.includes(row.path)))
  if (checked !== pair.provenance.normalized.memberCount || differences.length !== ALLOWED_DIFF_MEMBERS.length ||
    core !== scoped.coreDigest || core !== alias.coreDigest ||
    rowsDigest(left) !== scoped.packageDigest || rowsDigest(right) !== alias.packageDigest) {
    throw new Error('archive member count, Core or package fingerprint mismatch')
  }
}
