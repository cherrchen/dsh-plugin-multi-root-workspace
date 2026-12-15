/**
 * Build-once / pack-once artifact store.
 *
 * Reuse is allowed only after the complete input digest, platform, architecture,
 * Node version and recorded `lib/` digest match, and (for packing) after the
 * tarball's SHA-256 and byte count have been verified. Concurrent consumers
 * share one in-flight build/pack and retain a verified input snapshot, so a
 * second consumer in the same flow does not hash all inputs again. Each new
 * top-level operation starts with a fresh input snapshot unless it can join an
 * in-flight snapshot.
 *
 * Artifacts are retained by recency within `artifactCacheBytes`; an artifact
 * with active consumers is never evicted. Explicit clean still removes all
 * derived state.
 *
 * @module scripts/lib/artifact-store
 */

import { createHash } from 'node:crypto'
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { policyEnvironment, resolveResourcePolicy } from './resource-policy.mjs'
import { ENGINEERING_ROOT, recordEngineeringEvent } from './engineering-ledger.mjs'
import { fileSha256, packTarball } from './pack.mjs'
import { runCommand } from './spawn-child.mjs'

/** Repository root (this file lives in `scripts/lib/`). */
export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const BUILD_STATE = join(ENGINEERING_ROOT, 'build.json')
const ARTIFACT_ROOT = join(ENGINEERING_ROOT, 'artifacts')
const TMP_ROOT = join(ENGINEERING_ROOT, 'tmp')

const INPUT_FILES = [
  'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'tsconfig.json',
  'tsconfig.host.json', 'tsconfig.client.json', 'tsconfig.auto-review-current.json',
  'tsconfig.auto-review-legacy.json', 'tsdown.config.ts', 'vitest.config.ts',
  'vitest.panel-browser.config.ts', 'vitest.remote-tree-browser.config.ts',
  'cordis.patch.yml', 'README.md', 'README.en.md', 'CHANGELOG.md', 'CHANGELOG.en.md',
  'LICENSE', 'THIRD_PARTY_LICENSE',
]
const INPUT_DIRECTORIES = ['src', 'scripts', 'public', 'locale', 'detail', 'runtime', 'packages']

/** Build stages, in dependency order (each is a separate Node process). */
export const BUILD_STAGES = Object.freeze([
  Object.freeze({ name: 'declarations', script: 'scripts/build-declarations.mjs' }),
  Object.freeze({ name: 'bundle', script: 'scripts/build-bundle.mjs' }),
  Object.freeze({ name: 'declaration-verify', script: 'scripts/verify-declarations.mjs' }),
])

function walk(root, directory = root, files = []) {
  if (!existsSync(directory)) return files
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) walk(root, path, files)
    else if (entry.isFile()) files.push(path)
  }
  return files
}

function relativePosix(root, file) {
  return relative(root, file).split(sep).join('/')
}

function inputFiles(repoRoot) {
  const files = []
  for (const file of INPUT_FILES) {
    if (existsSync(join(repoRoot, file))) files.push(join(repoRoot, file))
  }
  for (const directory of INPUT_DIRECTORIES) {
    for (const file of walk(repoRoot, join(repoRoot, directory))) {
      const rel = relativePosix(repoRoot, file)
      if (rel.startsWith('scripts/ssh-broker/')) continue
      if (rel.startsWith('packages/') && rel.split('/').some(part => part === 'lib' || part === 'node_modules')) continue
      files.push(file)
    }
  }
  return files
}

async function hashStream(hash, file) {
  const input = createReadStream(file)
  try {
    for await (const chunk of input) hash.update(chunk)
  } finally {
    input.destroy()
  }
}

async function hashFileListStreaming(hash, root, files) {
  for (const file of files.map(file => relativePosix(root, file)).sort()) {
    hash.update(file)
    hash.update('\0')
    await hashStream(hash, join(root, file))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/** Digest every input file without retaining file bodies. */
export async function computeInputDigest(repoRoot = REPO_ROOT) {
  return hashFileListStreaming(createHash('sha256'), repoRoot, inputFiles(repoRoot))
}

/** Digest a built directory; names and bytes both matter. */
export async function computeDirectoryDigest(directory) {
  if (!existsSync(directory)) return ''
  return hashFileListStreaming(createHash('sha256'), directory, walk(directory))
}

/** Stable key for one input/platform/Node combination. */
export function artifactKey(inputDigest, {
  platform = process.platform,
  arch = process.arch,
  node = process.versions.node.split('.').slice(0, 2).join('.'),
} = {}) {
  return createHash('sha256')
    .update(['artifact-v1', inputDigest, platform, arch, node].join('\0'))
    .digest('hex')
}

function readJson(file) {
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`)
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/** Read the current build manifest, if any. */
export function readBuildState() {
  return readJson(BUILD_STATE)
}

const inputPromises = new Map()
const buildPromises = new Map()
const packPromises = new Map()
const activeArtifacts = new Map()

async function verifiedInputDigest() {
  const existing = inputPromises.get(REPO_ROOT)
  if (existing !== undefined) {
    const pending = existing.promise
    return pending.then(digest => {
      if (inputPromises.get(REPO_ROOT)?.promise === pending) existing.completed = true
      return digest
    })
  }
  const snapshot = { completed: false, promise: undefined }
  snapshot.promise = computeInputDigest(REPO_ROOT)
  inputPromises.set(REPO_ROOT, snapshot)
  void snapshot.promise.catch(() => {
    if (inputPromises.get(REPO_ROOT) === snapshot) inputPromises.delete(REPO_ROOT)
  })
  return snapshot.promise.then(digest => {
    snapshot.completed = true
    return digest
  })
}

async function freshInputDigest() {
  if (inputPromises.get(REPO_ROOT)?.completed) inputPromises.delete(REPO_ROOT)
  return verifiedInputDigest()
}

function platformArchNode() {
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node.split('.').slice(0, 2).join('.'),
  }
}

function sameManifestRuntime(manifest, key, inputDigest, libDigest) {
  const identity = platformArchNode()
  return manifest?.key === key && manifest?.inputDigest === inputDigest
    && manifest?.platform === identity.platform && manifest?.arch === identity.arch
    && manifest?.node?.split('.')[0] === identity.node.split('.')[0]
    && manifest?.node?.split('.')[1] === identity.node.split('.')[1]
    && libDigest !== '' && manifest?.libDigest === libDigest
}

function stageEnvironment(policy) {
  return { ...process.env, ...policyEnvironment(policy) }
}

function artifactId(key) {
  return key.slice(0, 16)
}

function artifactDirectory(key) {
  // pnpm encodes the absolute source path into its store index filename. A
  // 64-character key here exceeds NAME_MAX on common filesystems; the full
  // key remains in pack.json and is checked before reuse.
  return join(ARTIFACT_ROOT, artifactId(key))
}

function artifactBytes(directory) {
  let total = 0
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    total += entry.isDirectory() ? artifactBytes(path) : statSync(path).size
  }
  return total
}

function enforceArtifactBudget(policy, protectedKey) {
  const budget = policy.artifactCacheBytes
  if (!Number.isSafeInteger(budget) || budget < 1) throw new Error('[artifact-store] artifactCacheBytes must be a positive integer')
  if (!existsSync(ARTIFACT_ROOT)) return
  let total = 0
  const rows = []
  for (const entry of readdirSync(ARTIFACT_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const directory = join(ARTIFACT_ROOT, entry.name)
    const stat = statSync(directory)
    const row = { key: entry.name, directory, bytes: artifactBytes(directory), mtime: stat.mtimeMs }
    rows.push(row)
    total += row.bytes
  }
  rows.sort((a, b) => b.mtime - a.mtime)
  for (const row of rows) {
    if (total <= budget) break
    if (row.key === artifactId(protectedKey) || activeArtifacts.has(row.key) || existsSync(lockPath('active', row.key))) continue
    rmSync(row.directory, { recursive: true, force: true })
    total -= row.bytes
  }
}

function lockPath(kind, key) {
  return join(TMP_ROOT, `${kind}-${key}.lock`)
}

async function acquireLock(kind, key) {
  mkdirSync(TMP_ROOT, { recursive: true })
  const file = lockPath(kind, key)
  while (true) {
    let descriptor
    let owner
    let descriptorClosed = false
    try {
      descriptor = openSync(file, 'wx')
      owner = `${process.pid}\n`
      writeFileSync(descriptor, owner)
      closeSync(descriptor)
      descriptorClosed = true
      return () => {
        try {
          if (readFileSync(file, 'utf8') === owner) rmSync(file, { force: true })
        } catch { /* another process may have recovered it */ }
      }
    } catch (error) {
      if (descriptor !== undefined && !descriptorClosed) {
        try { closeSync(descriptor) } catch { /* already closed */ }
        try { rmSync(file, { force: true }) } catch { /* best effort cleanup of an incomplete lock */ }
      }
      if (error?.code !== 'EEXIST') throw error
      try {
        owner = readFileSync(file, 'utf8')
      } catch (missing) {
        if (missing?.code === 'ENOENT') continue
        throw missing
      }
      if (!lockOwnerAlive(owner)) throw new Error(`[artifact-store] cache lock owner is not running or could not be verified: ${file}`)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }
}

function lockOwnerAlive(owner) {
  const pid = Number(owner.trim())
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'EPERM') return true
    if (error?.code === 'ESRCH') return false
    throw error
  }
}

/** Retain a tarball against disk-budget eviction until the returned release runs. */
export function retainArtifact(key) {
  const lock = lockPath('active', artifactId(key))
  mkdirSync(TMP_ROOT, { recursive: true })
  mkdirSync(lock)
  let released = false
  return () => {
    if (released) return
    released = true
    rmSync(lock, { recursive: true, force: true })
  }
}

export async function inspectArtifactSnapshot({ policy = resolveResourcePolicy(), inputDigest } = {}) {
  const digest = inputDigest ?? await freshInputDigest()
  const key = artifactKey(digest, platformArchNode())
  const manifest = readBuildState()
  const libDigest = await computeDirectoryDigest(join(REPO_ROOT, 'lib'))
  const reusable = policy.artifactReuse && sameManifestRuntime(manifest, key, digest, libDigest)
  return { key, inputDigest: digest, libDigest, reusable, manifest }
}

async function ensureBuildWithSnapshot({ fresh = false, policy, inputDigest }) {
  if (policy === undefined) throw new Error('[artifact-store] a resolved resource policy is required')
  const started = Date.now()
  const key = artifactKey(inputDigest, platformArchNode())
  const existing = readBuildState()
  const libDirectory = join(REPO_ROOT, 'lib')
  const existingLibDigest = await computeDirectoryDigest(libDirectory)

  if (!fresh && policy.artifactReuse && sameManifestRuntime(existing, key, inputDigest, existingLibDigest)) {
    const seconds = Math.round((Date.now() - started) / 1000)
    recordEngineeringEvent('build', { result: 'reused', key, libDigest: existingLibDigest, seconds })
    return { key, inputDigest, libDigest: existingLibDigest, manifest: existing, reused: true, seconds }
  }

  if (fresh) {
    rmSync(libDirectory, { recursive: true, force: true })
    rmSync(join(REPO_ROOT, 'node_modules', '.cache', 'types'), { recursive: true, force: true })
  }

  const stages = []
  for (const stage of BUILD_STAGES) {
    const stageStarted = Date.now()
    const result = await runCommand(process.execPath, [join(REPO_ROOT, stage.script)], {
      cwd: REPO_ROOT,
      env: stageEnvironment(policy),
    })
    const seconds = Math.round((Date.now() - stageStarted) / 1000)
    stages.push({ name: stage.name, status: result.code === 0 ? 'pass' : 'fail', seconds })
    recordEngineeringEvent('stage', { name: `build:${stage.name}`, status: result.code === 0 ? 'pass' : 'fail', seconds })
    if (result.code !== 0) throw new Error(`[artifact-store] build stage ${stage.name} exited ${result.code}`)
  }

  const libDigest = await computeDirectoryDigest(libDirectory)
  if (libDigest === '') throw new Error('[artifact-store] the build produced no lib/ artifacts')
  const seconds = Math.round((Date.now() - started) / 1000)
  const manifest = {
    key,
    inputDigest,
    libDigest,
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    createdAt: new Date().toISOString(),
    stages,
    seconds,
  }
  writeJson(BUILD_STATE, manifest)
  recordEngineeringEvent('build', { result: 'built', key, libDigest, seconds, stages })
  return { key, inputDigest, libDigest, manifest, reused: false, seconds }
}

export async function ensureBuild({ fresh = false, policy = resolveResourcePolicy() } = {}) {
  return ensureBuildSnapshot({ fresh, policy, inputDigest: await freshInputDigest() })
}

async function ensureBuildSnapshot({ fresh = false, policy, inputDigest }) {
  const cacheKey = fresh ? `${inputDigest}:fresh` : inputDigest
  const existing = buildPromises.get(cacheKey)
  if (existing !== undefined) return existing
  const pending = (async () => {
    const release = await acquireLock(fresh ? 'build-fresh' : 'build', cacheKey)
    try {
      return await ensureBuildWithSnapshot({ fresh, policy, inputDigest })
    } finally {
      release()
    }
  })()
  buildPromises.set(cacheKey, pending)
  try {
    return await pending
  } finally {
    buildPromises.delete(cacheKey)
  }
}

async function verifyTarballFile(tarball, existing) {
  const stat = statSync(tarball)
  const [sha256, actualBytes] = await Promise.all([fileSha256(tarball), stat.size])
  if (sha256 !== existing.sha256 || actualBytes !== existing.bytes) return undefined
  return { sha256, bytes: actualBytes }
}

async function ensureTarballWithSnapshot({ policy, build }) {
  const releaseArtifact = retainArtifact(build.key)
  try {
    return await packArtifactSnapshot({ policy, build })
  } finally {
    releaseArtifact()
  }
}

async function packArtifactSnapshot({ policy, build }) {
  const directory = artifactDirectory(build.key)
  const manifestFile = join(directory, 'pack.json')
  const tarball = join(directory, 'artifact.tgz')
  const existing = readJson(manifestFile)
  if (existing !== undefined && (existing.key !== build.key || existing.buildKey !== build.key
    || existing.inputDigest !== build.inputDigest || existing.libDigest !== build.libDigest
    || existing.platform !== build.manifest.platform || existing.arch !== build.manifest.arch
    || existing.node !== build.manifest.node || existing.tarball !== basename(tarball))) {
    throw new Error(`[artifact-store] artifact manifest identity mismatch at ${manifestFile}`)
  }
  const retain = () => activeArtifacts.set(artifactId(build.key), (activeArtifacts.get(artifactId(build.key)) ?? 0) + 1)
  const release = () => {
    const count = activeArtifacts.get(artifactId(build.key)) ?? 0
    if (count <= 1) activeArtifacts.delete(artifactId(build.key))
    else activeArtifacts.set(artifactId(build.key), count - 1)
  }

  if (policy.artifactReuse && existing?.sha256 !== undefined && existsSync(tarball)
    && existing.buildKey === build.key && existsSync(join(REPO_ROOT, 'lib', 'index.js'))) {
    const verified = await verifyTarballFile(tarball, existing)
    if (verified !== undefined) {
      const now = new Date()
      try { utimesSync(tarball, now, now) } catch { /* metadata refresh is best effort */ }
      recordEngineeringEvent('pack', { result: 'reused', key: build.key, sha256: verified.sha256, bytes: verified.bytes })
      retain()
      try {
        return { key: build.key, tarball, sha256: verified.sha256, bytes: verified.bytes, reused: true, build }
      } finally {
        release()
      }
    }
  }

  const started = Date.now()
  const scratch = join(TMP_ROOT, `pack-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`)
  mkdirSync(scratch, { recursive: true })
  try {
    const packed = packTarball(scratch)
    const sha256 = await fileSha256(packed.tarball)
    const bytes = statSync(packed.tarball).size
    mkdirSync(directory, { recursive: true })
    const replacement = join(directory, `artifact.${process.pid}.tmp`)
    renameSync(packed.tarball, replacement)
    try {
      renameSync(replacement, tarball)
    } finally {
      rmSync(replacement, { force: true })
    }
    const manifest = {
      key: build.key,
      buildKey: build.key,
      inputDigest: build.inputDigest,
      libDigest: build.libDigest,
      platform: build.manifest.platform,
      arch: build.manifest.arch,
      node: build.manifest.node,
      tarball: basename(tarball),
      sha256,
      bytes,
      packedAt: new Date().toISOString(),
      seconds: Math.round((Date.now() - started) / 1000),
    }
    writeJson(manifestFile, manifest)
    recordEngineeringEvent('pack', { result: 'packed', key: build.key, sha256, bytes, seconds: manifest.seconds })
    return { key: build.key, tarball, sha256, bytes, reused: false, build }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export async function ensureTarball({ policy = resolveResourcePolicy() } = {}) {
  const inputDigest = await freshInputDigest()
  const build = await ensureBuildSnapshot({ policy, inputDigest })
  enforceArtifactBudget(policy, build.key)
  const existing = packPromises.get(build.key)
  if (existing !== undefined) return existing
  const pending = (async () => {
    const release = await acquireLock('pack', build.key)
    try {
      return await ensureTarballWithSnapshot({ policy, build })
    } finally {
      release()
    }
  })()
  packPromises.set(build.key, pending)
  try {
    return await pending
  } finally {
    packPromises.delete(build.key)
  }
}

/** Remove build state, artifacts, temporary files and the TypeScript cache. */
export function cleanEngineeringState() {
  rmSync(join(REPO_ROOT, 'lib'), { recursive: true, force: true })
  rmSync(join(REPO_ROOT, 'node_modules', '.cache', 'types'), { recursive: true, force: true })
  rmSync(ENGINEERING_ROOT, { recursive: true, force: true })
  inputPromises.clear()
  buildPromises.clear()
  packPromises.clear()
  activeArtifacts.clear()
}
