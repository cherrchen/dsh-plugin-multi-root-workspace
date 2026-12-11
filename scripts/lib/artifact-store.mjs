/**
 * Build-once / pack-once artifact store.
 *
 * A full verification flow builds and packs exactly once. The build state lives
 * in `.engineering/build.json`; each packed artifact lives in
 * `.engineering/artifacts/<key>/artifact.tgz` with a manifest. Reuse is only
 * allowed when all of these still match:
 *
 * - the source/config input digest (everything that changes the artifact);
 * - platform, architecture and Node major/minor;
 * - the recorded `lib/` digest (a manually edited or partially built `lib/`
 *   never satisfies a stale manifest);
 * - the tarball's SHA-256 (pack reuse).
 *
 * `DSH_ARTIFACT_REUSE=0` or `--fresh` is the independent clean-build path: it
 * removes `lib/` and the TypeScript cache before building, and every pack
 * invocation packs again.
 *
 * @module scripts/lib/artifact-store
 */

import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ENGINEERING_ROOT, recordEngineeringEvent } from './engineering-ledger.mjs'
import { fileSha256, packTarball } from './pack.mjs'
import { runCommand } from './spawn-child.mjs'

/** Repository root (this file lives in `scripts/lib/`). */
export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const BUILD_STATE = join(ENGINEERING_ROOT, 'build.json')
const ARTIFACT_ROOT = join(ENGINEERING_ROOT, 'artifacts')
const TMP_ROOT = join(ENGINEERING_ROOT, 'tmp')

/** Files outside the source trees that affect the build or the packed archive. */
const INPUT_FILES = [
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'tsconfig.json',
  'tsconfig.host.json',
  'tsconfig.client.json',
  'tsconfig.auto-review-current.json',
  'tsconfig.auto-review-legacy.json',
  'tsdown.config.ts',
  'vitest.config.ts',
  'vitest.panel-browser.config.ts',
  'vitest.remote-tree-browser.config.ts',
  'cordis.patch.yml',
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'CHANGELOG.en.md',
  'LICENSE',
  'THIRD_PARTY_LICENSE',
]
const INPUT_DIRECTORIES = ['src', 'scripts', 'public', 'locale', 'detail', 'runtime']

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

function hashFileList(hash, root, files) {
  for (const file of files.map(file => relativePosix(root, file)).sort()) {
    hash.update(file)
    hash.update('\0')
    hash.update(readFileSync(join(root, file)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/**
 * Digest of every input that can change the built or packed artifact.
 * @param repoRoot - checkout root.
 * @returns lowercase hex digest.
 */
export function computeInputDigest(repoRoot = REPO_ROOT) {
  const files = []
  for (const file of INPUT_FILES) {
    if (existsSync(join(repoRoot, file))) files.push(join(repoRoot, file))
  }
  for (const directory of INPUT_DIRECTORIES) {
    for (const file of walk(repoRoot, join(repoRoot, directory))) {
      const rel = relativePosix(repoRoot, file)
      if (rel.startsWith('scripts/ssh-broker/')) continue
      files.push(file)
    }
  }
  return hashFileList(createHash('sha256'), repoRoot, files)
}

/**
 * Digest of a built directory; file names and bytes both matter.
 * @param directory - e.g. `lib/`.
 * @returns lowercase hex digest.
 */
export function computeDirectoryDigest(directory) {
  if (!existsSync(directory)) return ''
  return hashFileList(createHash('sha256'), directory, walk(directory))
}

/**
 * Stable key for one input/platform/Node combination.
 * @param inputDigest - `computeInputDigest()`.
 * @returns lowercase hex key.
 */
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
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(temporary, file)
}

/** Read the current build manifest, if any. */
export function readBuildState() {
  return readJson(BUILD_STATE)
}

/**
 * Metadata of the reusable artifact, without building.
 * @param policy - resolved resource policy.
 * @returns `{ key, inputDigest, reusable, manifest }`.
 */
export function inspectArtifact(policy) {
  const inputDigest = computeInputDigest()
  const key = artifactKey(inputDigest)
  const manifest = readBuildState()
  const libDigest = computeDirectoryDigest(join(REPO_ROOT, 'lib'))
  const reusable = policy.artifactReuse && manifest?.key === key
    && manifest?.inputDigest === inputDigest && libDigest !== '' && manifest?.libDigest === libDigest
  return { key, inputDigest, libDigest, reusable, manifest }
}

function stageEnvironment(policy) {
  return {
    ...process.env,
    DSH_ARTIFACT_REUSE: policy.artifactReuse ? '1' : '0',
    DSH_PROCESS_CLEANUP: policy.processCleanup ? '1' : '0',
  }
}

/**
 * Build once (or reuse the recorded build).
 *
 * Stages are separate Node processes, launched one after another: declarations,
 * JavaScript bundle, declaration-artifact verification. No stage shares the
 * previous stage's heap, so peak memory is the largest stage, not their sum.
 *
 * @param options - `{ fresh, policy }`.
 * @returns `{ key, inputDigest, libDigest, manifest, reused, seconds }`.
 */
export async function ensureBuild({ fresh = false, policy }) {
  if (policy === undefined) throw new Error('[artifact-store] a resolved resource policy is required')
  const started = Date.now()
  const inputDigest = computeInputDigest()
  const key = artifactKey(inputDigest)
  const existing = readBuildState()
  const libDirectory = join(REPO_ROOT, 'lib')
  const existingLibDigest = computeDirectoryDigest(libDirectory)

  if (!fresh && policy.artifactReuse && existing?.key === key && existing?.inputDigest === inputDigest
    && existingLibDigest !== '' && existing?.libDigest === existingLibDigest) {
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

  const libDigest = computeDirectoryDigest(libDirectory)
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

function artifactDirectory(key) {
  return join(ARTIFACT_ROOT, key)
}

/**
 * Pack once (or reuse the verified tarball for the same build key).
 *
 * A `fresh` build still packs once per verification flow: the first consumer
 * packs and the second reuses that tarball. `DSH_ARTIFACT_REUSE=0` is the
 * explicit "pack every time" mode. is intentionally not exposed: within one verification flow
 * a clean build still packs once, and the second consumer reuses that tarball.
 * Setting `DSH_ARTIFACT_REUSE=0` is the explicit "pack every time" mode.
 *
 * @param options - `{ policy }`.
 * @returns `{ key, tarball, sha256, bytes, reused, build }`.
 */
export async function ensureTarball({ policy }) {
  const build = await ensureBuild({ policy })
  const directory = artifactDirectory(build.key)
  const manifestFile = join(directory, 'pack.json')
  const tarball = join(directory, 'artifact.tgz')
  const existing = readJson(manifestFile)

  if (policy.artifactReuse && existing?.sha256 !== undefined && existsSync(tarball)
    && existing.buildKey === build.key && existsSync(join(REPO_ROOT, 'lib', 'index.js'))) {
    const digest = await fileSha256(tarball)
    if (digest === existing.sha256) {
      recordEngineeringEvent('pack', { result: 'reused', key: build.key, sha256: digest, bytes: existing.bytes })
      return { key: build.key, tarball, sha256: digest, bytes: existing.bytes, reused: true, build }
    }
  }

  const started = Date.now()
  const scratch = join(TMP_ROOT, `pack-${process.pid}-${Date.now()}`)
  mkdirSync(scratch, { recursive: true })
  try {
    const packed = packTarball(scratch)
    mkdirSync(directory, { recursive: true })
    renameSync(packed.tarball, tarball)
    const sha256 = await fileSha256(tarball)
    const bytes = statSync(tarball).size
    const manifest = {
      key: build.key,
      buildKey: build.key,
      inputDigest: build.inputDigest,
      libDigest: build.libDigest,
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

/**
 * Remove build state, artifacts, temporary files and the TypeScript cache.
 * Independent of the policy: this is the explicit clean path.
 */
export function cleanEngineeringState() {
  rmSync(join(REPO_ROOT, 'lib'), { recursive: true, force: true })
  rmSync(join(REPO_ROOT, 'node_modules', '.cache', 'types'), { recursive: true, force: true })
  rmSync(ENGINEERING_ROOT, { recursive: true, force: true })
}
