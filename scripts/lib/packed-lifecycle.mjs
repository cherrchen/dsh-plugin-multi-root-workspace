/**
 * Packed lifecycle verification helpers: real tarball install, derived patch
 * upgrade, rollback, uninstall, reinstall, corrupt-install failure recovery and
 * residue scanning.
 *
 * The pure manifest/derivation/residue helpers are unit-testable without a
 * runtime. `runPackedPackageLifecycle` drives the real `dsh plugin` CLI inside
 * an isolated scratch home and returns a structured report; it never touches
 * retained artifacts or an operator's harness home.
 *
 * @module scripts/lib/packed-lifecycle
 */

import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, readSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  assertIsolatedHome, captureCommand, captureDsh, ensureProfileCopyImport,
  resolveDshCliPath, resolvePluginIdentity,
} from './dsh-runtime.mjs'
import { fileSha256, packTarball } from './pack.mjs'
import { removeScratchTree } from './smoke-cleanup.mjs'
import { openTarGz } from './tar.mjs'

export const LIFECYCLE_PROFILES = Object.freeze({ main: 'packed', recovery: 'packed-recovery' })
const TAIL_CHARS = 4096
const PERSISTENT_FILES = Object.freeze([
  {
    relative: 'storages/multi_root_workspace.json',
    content: `${JSON.stringify({
      schema: 1,
      roots: [{ id: 'lifecycle-fixture', path: '/workspace/lifecycle-fixture', alias: 'fixture' }],
      revision: 1,
    }, null, 2)}\n`,
  },
  {
    relative: 'persistent-marker.txt',
    content: 'packed-lifecycle-continuity-v1\n',
  },
])

/** Hash text or bytes with SHA-256. */
function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function toPosix(value) {
  return value.split(sep).join('/')
}

function tailText(value, limit = TAIL_CHARS) {
  const text = String(value ?? '')
  return text.length <= limit ? text : text.slice(-limit)
}

function comparePaths(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function digestFiles(files) {
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(`${file.path}\0${file.mode.toString(8)}\0${file.size}\0${file.sha256}\n`)
  }
  return hash.digest('hex')
}

function stripVersion(manifest) {
  const { version: _version, ...rest } = manifest
  return rest
}

/**
 * Increment a package's patch version deterministically, preserving a
 * prerelease suffix when present. Build metadata is rejected.
 * @param version - `major.minor.patch` with optional `-prerelease`.
 * @returns the next patch version.
 */
export function bumpPatchVersion(version) {
  if (typeof version !== 'string') throw new Error('[packed-lifecycle] version must be a string')
  const match = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/u.exec(version)
  if (match === null) throw new Error(`[packed-lifecycle] unsupported package version ${JSON.stringify(version)}`)
  const [, major, minor, patch, prerelease = ''] = match
  const nextPatch = Number(patch) + 1
  if (!Number.isSafeInteger(nextPatch)) throw new Error(`[packed-lifecycle] patch overflow for ${version}`)
  return `${Number(major)}.${Number(minor)}.${nextPatch}${prerelease}`
}

/**
 * Rewrite only the top-level `version` field of a package manifest to the next
 * patch version. Every other parsed field must remain deeply equal.
 * @param text - original package.json text.
 * @param expectedNextVersion - optional assertion of the derived version.
 * @returns previous/next versions and updated text.
 */
export function rewritePackageVersion(text, expectedNextVersion) {
  let manifest
  try {
    manifest = JSON.parse(text)
  } catch (error) {
    throw new Error(`[packed-lifecycle] invalid package.json: ${errorMessage(error)}`)
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('[packed-lifecycle] package.json must be a JSON object')
  }
  if (typeof manifest.version !== 'string' || manifest.version === '') {
    throw new Error('[packed-lifecycle] package.json has no string version')
  }
  const previousVersion = manifest.version
  const nextVersion = bumpPatchVersion(previousVersion)
  if (expectedNextVersion !== undefined && expectedNextVersion !== nextVersion) {
    throw new Error(`[packed-lifecycle] expected next version ${expectedNextVersion}, derived ${nextVersion}`)
  }
  const indentMatch = /\n([ \t]+)"/u.exec(text)
  const indent = indentMatch === null ? undefined : indentMatch[1]
  const eol = text.endsWith('\n') ? '\n' : ''
  const updated = `${JSON.stringify({ ...manifest, version: nextVersion }, null, indent)}${eol}`
  const reparsed = JSON.parse(updated)
  if (reparsed.version !== nextVersion
    || !isDeepStrictEqual(stripVersion(reparsed), stripVersion(manifest))) {
    throw new Error('[packed-lifecycle] version rewrite changed fields other than version')
  }
  return { previousVersion, nextVersion, text: updated }
}

/**
 * Summarize a tarball's regular-file members (paths relative to `package/`),
 * with content hashes and modes. Bodies are streamed one member at a time.
 * @param file - tarball path.
 * @returns manifest summary including deterministic digest.
 */
function effectiveMode(mode) {
  const bits = mode & 0o777
  if (process.platform !== 'win32') return bits
  // Windows has no POSIX execute bits; retain the meaningful read-only bit so
  // tarball and installed-tree comparisons remain meaningful.
  return (bits & 0o200) === 0 ? 0o444 : 0o644
}

export async function inspectTarball(file) {
  const resolved = resolve(file)
  const stat = statSync(resolved)
  if (!stat.isFile()) throw new Error(`[packed-lifecycle] tarball is not a file: ${resolved}`)
  const reader = await openTarGz(resolved)
  const files = []
  for await (const { entry, content } of reader.contents()) {
    if (entry.type !== '0') continue
    const path = entry.name.startsWith('package/') ? entry.name.slice('package/'.length) : entry.name
    files.push({
      path,
      mode: effectiveMode(entry.mode),
      size: entry.size,
      sha256: sha256(content),
    })
  }
  files.sort((left, right) => comparePaths(left.path, right.path))
  return {
    file: resolved,
    sha256: await fileSha256(resolved),
    bytes: stat.size,
    memberCount: reader.size,
    fileCount: files.length,
    files,
    digest: digestFiles(files),
  }
}

/**
 * Summarize an installed package directory's regular files, with content
 * hashes and modes. Symlinks are recorded separately and never followed.
 * @param directory - installed package root.
 * @param options - `{ ignore: string[] }` package-relative path prefixes.
 * @returns installed manifest summary.
 */
export async function inspectInstalledPackage(directory, options = {}) {
  const root = resolve(directory)
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`[packed-lifecycle] installed package directory is missing: ${root}`)
  }
  const ignore = (options.ignore ?? ['node_modules']).map(prefix => toPosix(prefix).replace(/\/+$/u, ''))
  const isIgnored = rel => ignore.some(prefix => rel === prefix || rel.startsWith(`${prefix}/`))
  const files = []
  const links = []
  async function walk(current, relDirectory) {
    const entries = readdirSync(current, { withFileTypes: true })
      .sort((left, right) => comparePaths(left.name, right.name))
    for (const entry of entries) {
      const rel = relDirectory === '' ? entry.name : `${relDirectory}/${entry.name}`
      if (isIgnored(rel)) continue
      const full = join(current, entry.name)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) {
        links.push({ path: rel, target: readlinkSync(full) })
      } else if (stat.isDirectory()) {
        await walk(full, rel)
      } else if (stat.isFile()) {
        files.push({
          path: rel,
          mode: effectiveMode(stat.mode),
          size: stat.size,
          sha256: await fileSha256(full),
        })
      }
    }
  }
  await walk(root, '')
  files.sort((left, right) => comparePaths(left.path, right.path))
  links.sort((left, right) => comparePaths(left.path, right.path))
  return {
    directory: root,
    fileCount: files.length,
    files,
    links,
    digest: digestFiles(files),
  }
}

/**
 * Compare an expected package manifest (usually from a tarball) against an
 * installed manifest by file set, bytes, and modes.
 * @param expected - manifest with `files`.
 * @param actual - manifest with `files` and optional `links`.
 * @param options - `{ ignoreActual: string[] }` actual path prefixes to ignore.
 * @returns comparison result; `ok` only when nothing is missing, changed, extra, or linked.
 */
export function comparePackageManifests(expected, actual, options = {}) {
  if (!Array.isArray(expected?.files) || !Array.isArray(actual?.files)) {
    throw new Error('[packed-lifecycle] manifest comparison requires files arrays')
  }
  const ignoreActual = (options.ignoreActual ?? []).map(prefix => toPosix(prefix).replace(/\/+$/u, ''))
  const ignoredActual = path => ignoreActual.some(prefix => path === prefix || path.startsWith(`${prefix}/`))
  const expectedByPath = new Map(expected.files.map(file => [file.path, file]))
  const actualByPath = new Map(actual.files.map(file => [file.path, file]))
  const missing = []
  const changed = []
  const modeMismatches = []
  const extra = []
  const ignored = []
  for (const file of expected.files) {
    const installed = actualByPath.get(file.path)
    if (installed === undefined) {
      missing.push(file.path)
      continue
    }
    if (installed.size !== file.size || installed.sha256 !== file.sha256) {
      changed.push({
        path: file.path,
        expectedSize: file.size,
        actualSize: installed.size,
        expectedSha256: file.sha256,
        actualSha256: installed.sha256,
      })
    }
    if ((installed.mode & 0o777) !== (file.mode & 0o777)) {
      modeMismatches.push({
        path: file.path,
        expectedMode: file.mode & 0o777,
        actualMode: installed.mode & 0o777,
      })
    }
  }
  for (const file of actual.files) {
    if (expectedByPath.has(file.path)) continue
    if (ignoredActual(file.path)) {
      ignored.push(file.path)
      continue
    }
    extra.push(file.path)
  }
  extra.sort(comparePaths)
  missing.sort(comparePaths)
  ignored.sort(comparePaths)
  const links = Array.isArray(actual.links) ? actual.links : []
  return {
    ok: missing.length === 0 && changed.length === 0 && modeMismatches.length === 0
      && extra.length === 0 && links.length === 0,
    checked: expected.files.length,
    missing,
    changed,
    modeMismatches,
    extra,
    links,
    ignored,
  }
}

async function readTarballManifestText(file) {
  const reader = await openTarGz(file)
  const manifestPath = reader.has('package/package.json')
    ? 'package/package.json'
    : reader.has('package.json') ? 'package.json' : undefined
  if (manifestPath === undefined) throw new Error(`[packed-lifecycle] tarball has no package.json: ${file}`)
  return (await reader.read(manifestPath, { maxBytes: 1024 * 1024 })).toString('utf8')
}

function packageRootFromExtract(extractRoot) {
  const nested = join(extractRoot, 'package')
  if (existsSync(join(nested, 'package.json'))) return nested
  if (existsSync(join(extractRoot, 'package.json'))) return extractRoot
  throw new Error(`[packed-lifecycle] extracted tarball has no package.json under ${extractRoot}`)
}

/**
 * Derive a next-version tarball from a real tarball: extract it, bump ONLY the
 * top-level package.json patch version, preserve file modes, and repack with
 * `packTarball` (injectable for pure tests).
 * @param options - `{ tarball, destinationDir, workDir?, pack? }`.
 * @returns derived tarball metadata; throws if any member beyond package.json differs.
 */
export async function deriveNextTarball({
  tarball,
  destinationDir,
  workDir = tmpdir(),
  pack = packTarball,
} = {}) {
  if (typeof tarball !== 'string' || tarball === '') throw new Error('[packed-lifecycle] tarball is required')
  if (typeof destinationDir !== 'string' || destinationDir === '') throw new Error('[packed-lifecycle] destinationDir is required')
  const sourceTarball = resolve(tarball)
  const destination = resolve(destinationDir)
  mkdirSync(destination, { recursive: true })
  if (readdirSync(destination).length > 0) {
    throw new Error(`[packed-lifecycle] destination directory must be empty: ${destination}`)
  }
  const sourceManifest = await inspectTarball(sourceTarball)
  const sourceManifestText = await readTarballManifestText(sourceTarball)
  const sourcePackage = JSON.parse(sourceManifestText)
  const workParent = resolve(workDir)
  mkdirSync(workParent, { recursive: true })
  const extractRoot = mkdtempSync(join(workParent, 'derive-'))
  try {
    const reader = await openTarGz(sourceTarball)
    await reader.extractTo(extractRoot)
    const packageRoot = packageRootFromExtract(extractRoot)
    for (const file of sourceManifest.files) {
      const target = join(packageRoot, ...file.path.split('/'))
      if (existsSync(target)) chmodSync(target, file.mode)
    }
    const manifestPath = join(packageRoot, 'package.json')
    const { previousVersion, nextVersion, text: nextManifestText } = rewritePackageVersion(readFileSync(manifestPath, 'utf8'))
    writeFileSync(manifestPath, nextManifestText)
    chmodSync(manifestPath, sourceManifest.files.find(file => file.path === 'package.json')?.mode ?? 0o644)

    const packed = await pack(destination, packageRoot)
    if (packed === null || typeof packed !== 'object' || typeof packed.tarball !== 'string') {
      throw new Error('[packed-lifecycle] pack helper did not return a tarball path')
    }
    const derivedTarball = resolve(packed.tarball)
    if (!existsSync(derivedTarball)) throw new Error(`[packed-lifecycle] derived tarball is missing: ${derivedTarball}`)
    const nextManifest = await inspectTarball(derivedTarball)
    const sourceFiles = new Map(sourceManifest.files.map(file => [file.path, file]))
    const nextFiles = new Map(nextManifest.files.map(file => [file.path, file]))
    const added = [...nextFiles.keys()].filter(path => !sourceFiles.has(path)).sort(comparePaths)
    const removed = [...sourceFiles.keys()].filter(path => !nextFiles.has(path)).sort(comparePaths)
    if (added.length > 0 || removed.length > 0) {
      throw new Error(`[packed-lifecycle] derived tarball member set differs (added: ${added.join(', ') || 'none'}; removed: ${removed.join(', ') || 'none'})`)
    }
    const changedMembers = []
    for (const path of [...sourceFiles.keys()].sort(comparePaths)) {
      const before = sourceFiles.get(path)
      const after = nextFiles.get(path)
      if (before.sha256 !== after.sha256 || before.mode !== after.mode || before.size !== after.size) {
        changedMembers.push(path)
      }
    }
    if (changedMembers.length !== 1 || changedMembers[0] !== 'package.json') {
      throw new Error(`[packed-lifecycle] derived tarball changed unexpected members: ${changedMembers.join(', ') || 'none'}`)
    }
    const nextPackageText = await readTarballManifestText(derivedTarball)
    const nextPackage = JSON.parse(nextPackageText)
    if (nextPackage.name !== sourcePackage.name) {
      throw new Error(`[packed-lifecycle] derived tarball changed package name ${JSON.stringify(sourcePackage.name)} -> ${JSON.stringify(nextPackage.name)}`)
    }
    if (nextPackage.version !== nextVersion || !isDeepStrictEqual(stripVersion(nextPackage), stripVersion(sourcePackage))) {
      throw new Error('[packed-lifecycle] derived package.json differs beyond version')
    }
    return {
      tarball: derivedTarball,
      sourceTarball,
      sourceSha256: sourceManifest.sha256,
      sourceBytes: sourceManifest.bytes,
      previousVersion,
      nextVersion,
      name: nextPackage.name,
      sha256: nextManifest.sha256,
      bytes: nextManifest.bytes,
      changedMembers,
      manifest: nextManifest,
      sourceManifest,
    }
  } finally {
    rmSync(extractRoot, { recursive: true, force: true })
  }
}

function isSameOrInside(candidate, parent) {
  return candidate === parent || candidate.startsWith(`${parent}${sep}`)
}

/**
 * Refuse a scratch root inside the repository, the operator's home, or the
 * operator's real harness home (`~/.dsh`).
 * @param root - scratch directory to validate.
 * @param options - `{ repoRoot, homeDir }` overrides for tests.
 * @returns the resolved root.
 */
export function assertIsolatedLifecycleRoot(root, { repoRoot = process.cwd(), homeDir = homedir() } = {}) {
  const resolvedRoot = resolve(root)
  const realRoot = existsSync(resolvedRoot) ? realpathSync.native(resolvedRoot) : resolvedRoot
  const candidates = [resolvedRoot, realRoot]
  const repo = resolve(repoRoot)
  const realRepo = existsSync(repo) ? realpathSync.native(repo) : repo
  const operatorHome = resolve(homeDir)
  const operatorHarnessHome = resolve(homeDir, '.dsh')
  const realOperatorHarnessHome = existsSync(operatorHarnessHome)
    ? realpathSync.native(operatorHarnessHome)
    : operatorHarnessHome
  for (const candidate of candidates) {
    if (isSameOrInside(candidate, repo) || isSameOrInside(candidate, realRepo)) {
      throw new Error(`[packed-lifecycle] scratch root must be outside the repository: ${resolvedRoot}`)
    }
    if (isSameOrInside(candidate, operatorHarnessHome) || isSameOrInside(candidate, realOperatorHarnessHome)) {
      throw new Error(`[packed-lifecycle] scratch root must not be the operator harness home: ${resolvedRoot}`)
    }
    if (isSameOrInside(candidate, operatorHome)) {
      throw new Error(`[packed-lifecycle] scratch root must not be inside the operator home directory: ${resolvedRoot}`)
    }
  }
  return resolvedRoot
}

/**
 * Pick a temporary base outside the repository, the operator's home and the
 * operator's real harness home. On Windows `os.tmpdir()` is commonly inside the
 * operator profile; the CI runner temp directory is still outside it.
 */
function isolatedScratchBase(repoRoot) {
  const candidates = [process.env.DSH_LIFECYCLE_TMP, tmpdir(), process.env.RUNNER_TEMP]
    .filter((value, index, all) => typeof value === 'string' && value.length > 0 && all.indexOf(value) === index)
  for (const candidate of candidates) {
    let probe
    try {
      mkdirSync(candidate, { recursive: true })
      probe = mkdtempSync(join(candidate, 'dsh-plc-probe-'))
      assertIsolatedLifecycleRoot(probe, { repoRoot })
      return candidate
    } catch {
      // Try the next candidate.
    } finally {
      if (probe !== undefined) rmSync(probe, { recursive: true, force: true })
    }
  }
  return tmpdir()
}

function walkTree(root, visit) {
  const rootAbs = resolve(root)
  let scanned = 0
  if (!existsSync(rootAbs)) return scanned
  const pending = [{ directory: rootAbs, relative: '' }]
  while (pending.length > 0) {
    const current = pending.pop()
    let entries
    try {
      entries = readdirSync(current.directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const rel = current.relative === '' ? entry.name : `${current.relative}/${entry.name}`
      const full = join(current.directory, entry.name)
      scanned += 1
      visit({ entry, full, relative: rel })
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        pending.push({ directory: full, relative: rel })
      }
    }
  }
  return scanned
}

function packageDirectoryMatches(relativePath, packageName) {
  const expected = packageName.split('/')
  const parts = relativePath.split('/')
  if (parts.length < expected.length) return false
  const tail = parts.slice(-expected.length)
  return tail.every((part, index) => part === expected[index])
}

function isTemporaryEntryName(name) {
  return /\.(?:tmp|temp|part|partial)$/iu.test(name)
    || /^(?:\.?tmp|\.?temp|\.?staging|\.?partial)(?:[._-]|$)/iu.test(name)
}

/**
 * List every `package.json` under `root` whose manifest name equals `packageName`.
 * Used to detect duplicate/stale installed copies and profile state.
 * @param root - directory to scan.
 * @param packageName - exact package name to match.
 * @returns sorted manifest paths and versions.
 */
export function findPackageManifests(root, packageName) {
  const manifests = []
  walkTree(root, ({ entry, full, relative: rel }) => {
    if (entry.name !== 'package.json' || (!entry.isFile() && !entry.isSymbolicLink())) return
    let text
    try {
      const stat = statSync(full)
      if (!stat.isFile() || stat.size > 1024 * 1024) return
      text = readFileSync(full, 'utf8')
    } catch {
      return
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return
    }
    if (parsed?.name !== packageName) return
    manifests.push({
      path: full,
      relative: rel,
      version: typeof parsed.version === 'string' ? parsed.version : undefined,
    })
  })
  manifests.sort((left, right) => comparePaths(left.relative, right.relative))
  return manifests
}

/**
 * Scan a scratch home for package leftovers after a final remove: installed
 * package manifests/directories, dangling package directories, temporary or
 * staging entries, and tarball archives. Intentional seeded state is left to
 * the caller's persistent-state check.
 * @param root - scratch home (or profile directory).
 * @param packageName - package name to scan for.
 * @returns structured residue lists and `ok` when all lists are empty.
 */
export function scanScratchResidues(root, packageName) {
  const rootAbs = resolve(root)
  const packageManifests = []
  const packageDirectories = []
  const tempEntries = []
  const archives = []
  const scannedEntries = walkTree(rootAbs, ({ entry, full, relative: rel }) => {
    const isDirectoryOrLink = entry.isDirectory() || entry.isSymbolicLink()
    if (isDirectoryOrLink && packageDirectoryMatches(rel, packageName)) {
      packageDirectories.push({ path: rel, type: entry.isSymbolicLink() ? 'symlink' : 'directory' })
    }
    if (entry.name === 'package.json' && (entry.isFile() || entry.isSymbolicLink())) {
      try {
        const stat = statSync(full)
        if (stat.isFile() && stat.size <= 1024 * 1024) {
          const parsed = JSON.parse(readFileSync(full, 'utf8'))
          if (parsed?.name === packageName) {
            packageManifests.push({
              path: rel,
              version: typeof parsed.version === 'string' ? parsed.version : undefined,
            })
          }
        }
      } catch {
        // An unreadable/invalid manifest is not this package's manifest.
      }
    }
    if (isTemporaryEntryName(entry.name)) tempEntries.push(rel)
    if (/\.[cm]?tgz$|\.tar(?:\.gz)?$/iu.test(entry.name)) archives.push(rel)
  })
  const byPath = (left, right) => comparePaths(left.path, right.path)
  packageManifests.sort(byPath)
  packageDirectories.sort(byPath)
  tempEntries.sort(comparePaths)
  archives.sort(comparePaths)
  return {
    root: rootAbs,
    packageName,
    scannedEntries,
    packageManifests,
    packageDirectories,
    tempEntries,
    archives,
    ok: packageManifests.length === 0 && packageDirectories.length === 0
      && tempEntries.length === 0 && archives.length === 0,
  }
}

/**
 * Atomically write a JSON report (temporary file in the same directory, then
 * rename). Parent directories are created.
 * @param file - destination path.
 * @param value - JSON-serializable payload.
 */
export function writeJsonAtomic(file, value) {
  const target = resolve(file)
  mkdirSync(dirname(target), { recursive: true })
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`)
    renameSync(temporary, target)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function seedPersistentState(home) {
  return PERSISTENT_FILES.map(file => {
    const absolute = join(home, ...file.relative.split('/'))
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, file.content)
    return {
      path: absolute,
      relative: file.relative,
      sha256: sha256(file.content),
      bytes: Buffer.byteLength(file.content),
    }
  })
}

function verifyPersistentState(home, seeded) {
  const files = seeded.map(file => {
    const absolute = join(home, ...file.relative.split('/'))
    let actualSha256 = null
    let actualBytes = null
    if (existsSync(absolute)) {
      const content = readFileSync(absolute)
      actualSha256 = sha256(content)
      actualBytes = content.length
    }
    return {
      relative: file.relative,
      expectedSha256: file.sha256,
      actualSha256,
      expectedBytes: file.bytes,
      actualBytes,
      identical: actualSha256 === file.sha256 && actualBytes === file.bytes,
    }
  })
  return { ok: files.every(file => file.identical), files }
}

function profileDirectory(home, profile) {
  return join(home, 'profiles', profile)
}

function installedPackagePath(home, profile, packageName) {
  return join(profileDirectory(home, profile), 'node_modules', ...packageName.split('/'))
}

function readProfileManifest(home, profile) {
  const manifestPath = join(profileDirectory(home, profile), 'package.json')
  if (!existsSync(manifestPath)) return { manifestPath, exists: false, manifest: undefined }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return { manifestPath, exists: true, manifest: undefined, parseError: errorMessage(error) }
  }
  return { manifestPath, exists: true, manifest }
}

function samePath(left, right) {
  const leftAbs = resolve(left)
  const rightAbs = resolve(right)
  try {
    return realpathSync.native(leftAbs) === realpathSync.native(rightAbs)
  } catch {
    return leftAbs === rightAbs
  }
}

function observeProfileState(home, profile, packageName) {
  const directory = profileDirectory(home, profile)
  const manifestState = readProfileManifest(home, profile)
  const manifest = manifestState.manifest
  const dependencies = manifest !== null && typeof manifest === 'object'
    ? (manifest.dependencies ?? {}) : {}
  const bundles = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const packagePath = installedPackagePath(home, profile, packageName)
  const manifests = findPackageManifests(directory, packageName)
  return {
    profile: profile,
    profileDirectory: directory,
    profileDirectoryExists: existsSync(directory),
    manifestPath: manifestState.manifestPath,
    manifestExists: manifestState.exists,
    manifestParseError: manifestState.parseError,
    profileName: manifest?.name,
    dependencies,
    dependencyPresent: Object.hasOwn(dependencies, packageName),
    bundleList: bundles,
    bundlePresent: bundles.includes(packageName),
    installedPackageDirectory: packagePath,
    installedPackageDirectoryExists: existsSync(packagePath),
    packageManifests: manifests.map(item => ({
      path: item.relative,
      version: item.version,
    })),
    packageManifestCount: manifests.length,
  }
}

function assertNoKoffiApprovalStop(output) {
  const ignored = [...output.matchAll(/Ignored build scripts: ([^\n]+)/g)]
    .flatMap(match => match[1].split(',').map(entry => entry.trim()))
  const koffiIgnored = ignored.some(entry => /^koffi@/u.test(entry))
  const koffiPending = /^\s*['"]?koffi['"]?\s*:\s*set this to true or false\s*$/mu.test(output)
  if (koffiIgnored || koffiPending) {
    throw new Error('dsh plugin add asked for koffi build approval')
  }
}

function boundedPrefix(file, length = 1024) {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const read = readSync(fd, buffer, 0, length, 0)
    return buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

class StepFailure extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'StepFailure'
    this.details = details
  }
}

class LifecycleStop extends Error {}

/**
 * Run the complete real packed lifecycle for one distribution tarball in an
 * isolated scratch home, then remove the scratch tree unless
 * `DSH_ENGINEERING_KEEP=1` (or `keep: true`).
 *
 * @param options - `{ kind, tarball, entry?, root?, keep?, profile?, recoveryProfile? }`.
 * @returns structured per-package report; never throws for step failures.
 */
export async function runPackedPackageLifecycle({
  kind,
  tarball,
  entry,
  root = process.cwd(),
  keep = process.env.DSH_ENGINEERING_KEEP === '1',
  profile = LIFECYCLE_PROFILES.main,
  recoveryProfile = LIFECYCLE_PROFILES.recovery,
} = {}) {
  if (typeof kind !== 'string' || kind === '') throw new Error('[packed-lifecycle] kind is required')
  if (typeof tarball !== 'string' || tarball === '') throw new Error('[packed-lifecycle] tarball is required')
  const sourceTarball = resolve(tarball)
  const repoRoot = resolve(root)
  const result = {
    kind,
    name: entry?.name,
    version: entry?.version,
    tarball: sourceTarball,
    sha256: null,
    bytes: null,
    ok: false,
    steps: {},
    failures: [],
    persistentState: undefined,
    failureRecovery: undefined,
    residue: undefined,
    cleanup: undefined,
    lifecycleScope: {
      continuity: 'Seeded persistent store files must remain byte-identical across real plugin upgrade, rollback, reinstall and remove.',
      note: 'This verifies install-lifecycle continuity only. Authority, storage schema, tombstone and recovery semantics are covered by existing real integration suites: tests/authority-boundaries.spec.ts, tests/authority-native.spec.ts, tests/recovery.spec.ts, tests/registry-recovery-soak.e2e.ts, tests/compat.spec.ts, tests/profile-isolation.spec.ts.',
      citedSuites: [
        'tests/authority-boundaries.spec.ts',
        'tests/authority-native.spec.ts',
        'tests/recovery.spec.ts',
        'tests/registry-recovery-soak.e2e.ts',
        'tests/compat.spec.ts',
        'tests/profile-isolation.spec.ts',
      ],
    },
  }
  let scratchRoot
  let home
  let seeded = []
  let activeStep = 'setup'

  const fail = (message, details) => {
    throw new StepFailure(message, details)
  }

  const checkPersistent = label => {
    if (result.persistentState === undefined) return
    const check = verifyPersistentState(home, seeded)
    result.persistentState.checks[label] = check
    if (!check.ok) {
      fail(`seeded persistent state changed during ${label}`, { persistentState: check })
    }
  }

  const recordCommand = async (record, {
    label, kind: commandKind, args, runner,
  }) => {
    const started = process.hrtime.bigint()
    let captured
    let failure
    try {
      captured = await runner()
    } catch (error) {
      failure = error
    }
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6
    const seconds = Number((elapsedMs / 1000).toFixed(3))
    const stdout = captured?.stdout ?? ''
    const stderr = captured?.stderr ?? ''
    const commandRecord = {
      label,
      kind: commandKind,
      args,
      exit: captured?.code ?? null,
      seconds,
      stdoutSha256: captured === undefined ? null : sha256(stdout),
      stderrSha256: captured === undefined ? null : sha256(stderr),
      stdoutBytes: Buffer.byteLength(stdout),
      stderrBytes: Buffer.byteLength(stderr),
      stdoutTail: tailText(stdout),
      stderrTail: tailText(stderr),
    }
    if (failure !== undefined) {
      commandRecord.error = errorMessage(failure)
      record.commands.push(commandRecord)
      throw failure
    }
    record.commands.push(commandRecord)
    return { ...captured, stdout, stderr, seconds }
  }

  const dshEnv = () => ({
    DSH_HOME: home,
    npm_config_store_dir: join(scratchRoot, 's'),
    npm_config_cache: join(scratchRoot, 'c'),
    pnpm_config_store_dir: join(scratchRoot, 's'),
  })

  const runDshRecord = (record, label, args) => recordCommand(record, {
    label,
    kind: 'dsh',
    args,
    runner: () => captureDsh(args, dshEnv()),
  })

  const assertProfileInstalled = async (record, {
    profileName, expectedTarball, expectedManifest, expectedVersion,
  }) => {
    const manifestState = readProfileManifest(home, profileName)
    if (!manifestState.exists || manifestState.manifest === undefined) {
      fail(`profile ${profileName} has no readable package.json after install`, {
        manifestPath: manifestState.manifestPath,
        parseError: manifestState.parseError,
      })
    }
    const manifest = manifestState.manifest
    const dependency = manifest.dependencies?.[result.name]
    if (typeof dependency !== 'string' || !dependency.startsWith('file:')) {
      fail(`profile ${profileName} dependency ${result.name} is missing a file: spec`, {
        dependency: dependency ?? null,
        dependencies: manifest.dependencies ?? {},
      })
    }
    const recordedPath = dependency.slice('file:'.length)
    if (!samePath(recordedPath, expectedTarball)) {
      fail(`profile ${profileName} dependency spec does not point at expected tarball`, {
        expected: expectedTarball,
        recorded: recordedPath,
        spec: dependency,
      })
    }
    const bundles = manifest.dsh?.profile?.bundles
    if (!Array.isArray(bundles) || bundles.filter(name => name === result.name).length !== 1) {
      fail(`profile ${profileName} dsh.profile.bundles must contain ${result.name} once`, { bundles })
    }
    const packagePath = installedPackagePath(home, profileName, result.name)
    if (!existsSync(packagePath)) fail(`installed package directory is missing: ${packagePath}`)
    const realPackagePath = realpathSync.native(packagePath)
    const realHome = realpathSync.native(home)
    const realRepo = realpathSync.native(repoRoot)
    if (!isSameOrInside(realPackagePath, realHome)) {
      fail(`installed package realpath is outside scratch home: ${realPackagePath}`, {
        home: realHome, realPackagePath,
      })
    }
    if (isSameOrInside(realPackagePath, realRepo)) {
      fail(`installed package realpath is inside the repository: ${realPackagePath}`, {
        repo: realRepo, realPackagePath,
      })
    }
    const installedManifest = JSON.parse(readFileSync(join(realPackagePath, 'package.json'), 'utf8'))
    if (installedManifest.name !== result.name) {
      fail(`installed package name mismatch: expected ${result.name}, got ${JSON.stringify(installedManifest.name)}`)
    }
    if (installedManifest.version !== expectedVersion) {
      fail(`installed package version mismatch: expected ${expectedVersion}, got ${JSON.stringify(installedManifest.version)}`, {
        expectedVersion,
        installedVersion: installedManifest.version,
      })
    }
    const installedFiles = await inspectInstalledPackage(realPackagePath)
    const comparison = comparePackageManifests(expectedManifest, installedFiles)
    if (!comparison.ok) {
      fail(`installed files do not match ${expectedVersion} tarball manifest`, { comparison })
    }
    const profileManifests = findPackageManifests(profileDirectory(home, profileName), result.name)
    if (profileManifests.length !== 1) {
      fail(`profile ${profileName} has ${profileManifests.length} installed package manifests for ${result.name}`, {
        manifests: profileManifests.map(item => ({ path: item.relative, version: item.version })),
      })
    }
    const homeManifests = findPackageManifests(home, result.name)
    const staleManifests = homeManifests.filter(item => item.version !== expectedVersion)
    if (staleManifests.length > 0) {
      fail(`stale ${result.name} versions remain in scratch home`, {
        expectedVersion,
        stale: staleManifests.map(item => ({ path: item.relative, version: item.version })),
      })
    }
    const observation = {
      profile: profileName,
      manifestPath: manifestState.manifestPath,
      dependencySpec: dependency,
      dependencyPath: recordedPath,
      bundles: [...bundles],
      installedPath: realPackagePath,
      installedVersion: installedManifest.version,
      packageManifest: installedManifest.name,
      tarballSha256: expectedManifest.sha256,
      tarballFileDigest: expectedManifest.digest,
      installedFileCount: installedFiles.fileCount,
      installedFilesDigest: installedFiles.digest,
      manifestComparison: {
        ok: comparison.ok,
        checked: comparison.checked,
        missing: comparison.missing,
        changed: comparison.changed,
        modeMismatches: comparison.modeMismatches,
        extra: comparison.extra,
        links: comparison.links,
      },
      profileManifestCount: profileManifests.length,
      homeManifestCounts: homeManifests.map(item => ({
        path: item.relative,
        version: item.version,
      })),
    }
    record.checks = { ...record.checks, ...observation }
    return observation
  }

  const probeRootImport = async (record, {
    profileName, expectedVersion, installedPath,
  }) => {
    const profileDir = profileDirectory(home, profileName)
    const script = [
      "import { registerHooks, createRequire } from 'node:module'",
      "import { readFileSync } from 'node:fs'",
      "import { join } from 'node:path'",
      "import { pathToFileURL } from 'node:url'",
      "const runtimeRequire = createRequire(process.env.DSH_RUNTIME_ANCHOR)",
      "const missingCodes = new Set(['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'])",
      'registerHooks({',
      '  resolve(specifier, context, nextResolve) {',
      '    try { return nextResolve(specifier, context) }',
      '    catch (error) {',
      "      if (!missingCodes.has(error?.code) || !specifier.startsWith('@deepseek-ai/')) throw error",
      '      const resolved = runtimeRequire.resolve(specifier)',
      '      return { url: pathToFileURL(resolved).href, shortCircuit: true }',
      '    }',
      '  }',
      '})',
      'const name = process.env.DSH_PROBE_PACKAGE',
      "const profileRequire = createRequire(join(process.cwd(), 'package.json'))",
      'const resolved = profileRequire.resolve(name)',
      "const manifest = JSON.parse(readFileSync(profileRequire.resolve(name + '/package.json'), 'utf8'))",
      'const mod = await import(pathToFileURL(resolved).href)',
      "console.log('DSH_ROOT_IMPORT_RESULT=' + JSON.stringify({ name: manifest.name, version: manifest.version, resolved, exports: Object.keys(mod) }))",
    ].join('\n')
    const stdout = await recordCommand(record, {
      label: `import public root export from installed profile ${profileName}`,
      kind: 'node',
      args: ['--input-type=module', '-e', '<public-root-import-probe>'],
      runner: () => captureCommand(process.execPath, ['--input-type=module', '-e', script], {
        cwd: profileDir,
        env: {
          ...process.env,
          DSH_PROBE_PACKAGE: result.name,
          DSH_RUNTIME_ANCHOR: resolveDshCliPath(),
        },
        timeoutMs: 60_000,
      }),
    })
    if (stdout.code !== 0) {
      fail(`public root import failed (exit ${stdout.code})`, {
        stdoutTail: tailText(stdout.stdout),
        stderrTail: tailText(stdout.stderr),
      })
    }
    const marker = stdout.stdout.split('\n').find(line => line.startsWith('DSH_ROOT_IMPORT_RESULT='))
    if (marker === undefined) fail('public root import emitted no result marker', { stdoutTail: tailText(stdout.stdout) })
    let parsed
    try {
      parsed = JSON.parse(marker.slice('DSH_ROOT_IMPORT_RESULT='.length))
    } catch (error) {
      fail(`public root import emitted invalid JSON: ${errorMessage(error)}`, { marker })
    }
    if (parsed.name !== result.name) fail(`imported package name mismatch: ${JSON.stringify(parsed.name)}`)
    if (parsed.version !== expectedVersion) {
      fail(`imported package version mismatch: expected ${expectedVersion}, got ${JSON.stringify(parsed.version)}`)
    }
    if (!Array.isArray(parsed.exports) || parsed.exports.length === 0) {
      fail('public root import exported no symbols', { parsed })
    }
    const realResolved = realpathSync.native(parsed.resolved)
    if (!isSameOrInside(realResolved, installedPath)) {
      fail(`public root import resolved outside installed package: ${realResolved}`, {
        installedPath, resolved: parsed.resolved,
      })
    }
    const realHome = realpathSync.native(home)
    const realRepo = realpathSync.native(repoRoot)
    if (!isSameOrInside(realResolved, realHome) || isSameOrInside(realResolved, realRepo)) {
      fail(`public root import resolved to a non-isolated path: ${realResolved}`, {
        home: realHome, repo: realRepo,
      })
    }
    record.checks = {
      ...record.checks,
      importProbe: {
        name: parsed.name,
        version: parsed.version,
        resolved: parsed.resolved,
        exportCount: parsed.exports.length,
        sampleExports: parsed.exports.slice(0, 8),
      },
    }
  }

  async function step(name, body) {
    activeStep = name
    const record = { ok: false, commands: [], checks: {} }
    result.steps[name] = record
    const started = process.hrtime.bigint()
    try {
      await body(record)
      record.ok = true
    } catch (error) {
      record.ok = false
      record.error = errorMessage(error)
      if (error?.details !== undefined) record.details = error.details
      result.failures.push({
        step: name,
        message: record.error,
        ...(error?.details === undefined ? {} : { details: error.details }),
      })
      result.failedStep = name
      throw new LifecycleStop()
    } finally {
      record.seconds = Number((Number(process.hrtime.bigint() - started) / 1e9).toFixed(3))
    }
  }

  try {
    const sourceStat = statSync(sourceTarball)
    if (!sourceStat.isFile()) fail(`source tarball is not a file: ${sourceTarball}`)
    const sourceSha256 = await fileSha256(sourceTarball)
    result.sha256 = sourceSha256
    result.bytes = sourceStat.size
    const identity = await resolvePluginIdentity(sourceTarball)
    result.name = identity.name
    result.version = identity.version
    if (entry !== undefined && entry !== null) {
      if (typeof entry.name === 'string' && entry.name !== identity.name) {
        fail(`manifest package name ${entry.name} != tarball package name ${identity.name}`)
      }
      if (typeof entry.version === 'string' && entry.version !== identity.version) {
        fail(`manifest package version ${entry.version} != tarball package version ${identity.version}`)
      }
      if (typeof entry.sha256 === 'string' && entry.sha256 !== sourceSha256) {
        fail(`manifest sha256 ${entry.sha256} != tarball sha256 ${sourceSha256}`)
      }
      if (Number.isFinite(entry.bytes) && entry.bytes !== sourceStat.size) {
        fail(`manifest bytes ${entry.bytes} != tarball bytes ${sourceStat.size}`)
      }
    }

    scratchRoot = mkdtempSync(join(isolatedScratchBase(repoRoot), 'dsh-plc-'))
    assertIsolatedLifecycleRoot(scratchRoot, { repoRoot })
    home = join(scratchRoot, 'h')
    mkdirSync(home, { recursive: true })
    assertIsolatedHome(home)
    const homeReal = realpathSync.native(home)
    if (isSameOrInside(homeReal, repoRoot) || isSameOrInside(homeReal, realpathSync.native(repoRoot))) {
      fail(`scratch home resolved inside repository: ${homeReal}`)
    }

    seeded = seedPersistentState(home)
    result.persistentState = {
      files: seeded.map(file => ({ relative: file.relative, sha256: file.sha256, bytes: file.bytes })),
      checks: {},
      scope: 'lifecycle-continuity',
    }

    const stagedReal = join(scratchRoot, 'r.tgz')
    copyFileSync(sourceTarball, stagedReal)
    const stagedRealSha256 = await fileSha256(stagedReal)
    if (stagedRealSha256 !== sourceSha256) fail('staged tarball copy digest mismatch')
    result.stagedSource = { path: stagedReal, sha256: stagedRealSha256, bytes: statSync(stagedReal).size }

    const realManifest = await inspectTarball(stagedReal)
    const corruptTarball = join(scratchRoot, 'c.tgz')
    const truncated = boundedPrefix(sourceTarball, 1024)
    writeFileSync(corruptTarball, truncated)
    result.corruptTarball = {
      path: corruptTarball,
      bytes: truncated.length,
      sha256: sha256(truncated),
      sourceBytes: sourceStat.size,
      sourceSha256,
    }

    await step('install', async record => {
      ensureProfileCopyImport(home, profile)
      const add = await runDshRecord(record, `add real ${kind} tarball`, [
        'plugin', '--profile', profile, 'add', stagedReal,
      ])
      if (add.code !== 0) {
        fail(`dsh plugin add real tarball exited ${add.code}`, {
          stdoutTail: tailText(add.stdout),
          stderrTail: tailText(add.stderr),
        })
      }
      try {
        assertNoKoffiApprovalStop(`${add.stdout}\n${add.stderr}`)
      } catch (error) {
        fail(errorMessage(error), {
          stdoutTail: tailText(add.stdout),
          stderrTail: tailText(add.stderr),
        })
      }
      const installed = await assertProfileInstalled(record, {
        profileName: profile,
        expectedTarball: stagedReal,
        expectedManifest: realManifest,
        expectedVersion: result.version,
      })
      await probeRootImport(record, {
        profileName: profile,
        expectedVersion: result.version,
        installedPath: installed.installedPath,
      })
      checkPersistent('install')
    })

    let derived
    let stagedNext
    await step('upgrade', async record => {
      const deriveStarted = process.hrtime.bigint()
      derived = await deriveNextTarball({
        tarball: stagedReal,
        destinationDir: join(scratchRoot, 'd'),
        workDir: join(scratchRoot, 'w'),
      })
      const deriveSeconds = Number((Number(process.hrtime.bigint() - deriveStarted) / 1e9).toFixed(3))
      stagedNext = join(scratchRoot, 'n.tgz')
      copyFileSync(derived.tarball, stagedNext)
      const stagedNextSha256 = await fileSha256(stagedNext)
      if (stagedNextSha256 !== derived.sha256) fail('staged derived tarball digest mismatch')
      result.derived = {
        sourceTarball: sourceTarball,
        sourceSha256: derived.sourceSha256,
        sourceBytes: derived.sourceBytes,
        derivedTarball: derived.tarball,
        stagedTarball: stagedNext,
        previousVersion: derived.previousVersion,
        nextVersion: derived.nextVersion,
        sha256: derived.sha256,
        bytes: derived.bytes,
        changedMembers: derived.changedMembers,
        derivationSeconds: deriveSeconds,
      }
      record.checks.derived = { ...result.derived }
      const add = await runDshRecord(record, `add derived ${result.version}->${derived.nextVersion} tarball`, [
        'plugin', '--profile', profile, 'add', stagedNext,
      ])
      if (add.code !== 0) {
        fail(`dsh plugin add derived tarball exited ${add.code}`, {
          stdoutTail: tailText(add.stdout),
          stderrTail: tailText(add.stderr),
        })
      }
      try {
        assertNoKoffiApprovalStop(`${add.stdout}\n${add.stderr}`)
      } catch (error) {
        fail(errorMessage(error), {
          stdoutTail: tailText(add.stdout),
          stderrTail: tailText(add.stderr),
        })
      }
      const installed = await assertProfileInstalled(record, {
        profileName: profile,
        expectedTarball: stagedNext,
        expectedManifest: derived.manifest,
        expectedVersion: derived.nextVersion,
      })
      await probeRootImport(record, {
        profileName: profile,
        expectedVersion: derived.nextVersion,
        installedPath: installed.installedPath,
      })
      checkPersistent('upgrade')
    })

    await step('rollback', async record => {
      const add = await runDshRecord(record, `rollback by adding real ${result.version} tarball`, [
        'plugin', '--profile', profile, 'add', stagedReal,
      ])
      if (add.code !== 0) {
        fail(`dsh plugin add rollback tarball exited ${add.code}`, {
          stdoutTail: tailText(add.stdout),
          stderrTail: tailText(add.stderr),
        })
      }
      try {
        assertNoKoffiApprovalStop(`${add.stdout}\n${add.stderr}`)
      } catch (error) {
        fail(errorMessage(error), {
          stdoutTail: tailText(add.stdout),
          stderrTail: tailText(add.stderr),
        })
      }
      const installed = await assertProfileInstalled(record, {
        profileName: profile,
        expectedTarball: stagedReal,
        expectedManifest: realManifest,
        expectedVersion: result.version,
      })
      await probeRootImport(record, {
        profileName: profile,
        expectedVersion: result.version,
        installedPath: installed.installedPath,
      })
      checkPersistent('rollback')
    })

    await step('uninstall', async record => {
      const remove = await runDshRecord(record, `remove ${result.name}`, [
        'plugin', '--profile', profile, 'remove', result.name,
      ])
      if (remove.code !== 0) {
        fail(`dsh plugin remove exited ${remove.code}`, {
          stdoutTail: tailText(remove.stdout),
          stderrTail: tailText(remove.stderr),
        })
      }
      const state = observeProfileState(home, profile, result.name)
      record.checks.profileState = state
      if (!state.profileDirectoryExists || !state.manifestExists || state.manifestParseError !== undefined) {
        fail('profile directory/manifest is not valid after remove', state)
      }
      if (state.dependencyPresent || state.bundlePresent) {
        fail('profile still contains the plugin after remove', state)
      }
      if (state.installedPackageDirectoryExists || state.packageManifestCount !== 0) {
        fail('installed package directory or manifest remains after remove', state)
      }
      const remaining = findPackageManifests(home, result.name)
      if (remaining.length !== 0) {
        fail('stale installed package manifests remain after remove', {
          manifests: remaining.map(item => ({ path: item.relative, version: item.version })),
        })
      }
      checkPersistent('uninstall')
    })

    await step('reinstall', async record => {
      const add = await runDshRecord(record, `reinstall real ${result.version} tarball`, [
        'plugin', '--profile', profile, 'add', stagedReal,
      ])
      if (add.code !== 0) {
        fail(`dsh plugin add reinstall exited ${add.code}`, {
          stdoutTail: tailText(add.stdout),
          stderrTail: tailText(add.stderr),
        })
      }
      try {
        assertNoKoffiApprovalStop(`${add.stdout}\n${add.stderr}`)
      } catch (error) {
        fail(errorMessage(error), {
          stdoutTail: tailText(add.stdout),
          stderrTail: tailText(add.stderr),
        })
      }
      const installed = await assertProfileInstalled(record, {
        profileName: profile,
        expectedTarball: stagedReal,
        expectedManifest: realManifest,
        expectedVersion: result.version,
      })
      await probeRootImport(record, {
        profileName: profile,
        expectedVersion: result.version,
        installedPath: installed.installedPath,
      })
      checkPersistent('reinstall')
    })

    await step('failedInstall', async record => {
      ensureProfileCopyImport(home, recoveryProfile)
      const corrupt = await runDshRecord(record, `attempt corrupted ${kind} tarball install on clean profile`, [
        'plugin', '--profile', recoveryProfile, 'add', corruptTarball,
      ])
      if (corrupt.code === 0) {
        fail('corrupted tarball install unexpectedly exited 0', {
          corruptTarball: result.corruptTarball,
          stdoutTail: tailText(corrupt.stdout),
          stderrTail: tailText(corrupt.stderr),
        })
      }
      const observedAfterFailure = observeProfileState(home, recoveryProfile, result.name)
      record.checks.observedAfterFailure = observedAfterFailure
      const recoveryProfileDir = profileDirectory(home, recoveryProfile)
      const cleanupScan = scanScratchResidues(recoveryProfileDir, result.name)
      record.checks.observedResiduesAfterFailure = cleanupScan

      const recovery = await runDshRecord(record, `recover profile ${recoveryProfile} with real ${kind} tarball`, [
        'plugin', '--profile', recoveryProfile, 'add', stagedReal,
      ])
      if (recovery.code !== 0) {
        fail(`recovery dsh plugin add exited ${recovery.code}`, {
          stdoutTail: tailText(recovery.stdout),
          stderrTail: tailText(recovery.stderr),
        })
      }
      try {
        assertNoKoffiApprovalStop(`${recovery.stdout}\n${recovery.stderr}`)
      } catch (error) {
        fail(errorMessage(error), {
          stdoutTail: tailText(recovery.stdout),
          stderrTail: tailText(recovery.stderr),
        })
      }
      const recovered = await assertProfileInstalled(record, {
        profileName: recoveryProfile,
        expectedTarball: stagedReal,
        expectedManifest: realManifest,
        expectedVersion: result.version,
      })
      await probeRootImport(record, {
        profileName: recoveryProfile,
        expectedVersion: result.version,
        installedPath: recovered.installedPath,
      })

      const failedAddLeftPluginState = observedAfterFailure.dependencyPresent
        || observedAfterFailure.bundlePresent
        || observedAfterFailure.installedPackageDirectoryExists
        || observedAfterFailure.packageManifestCount > 0
      const controlledInterrupted = {
        performed: false,
        reason: failedAddLeftPluginState
          ? 'failed add left an interrupted profile state; recovery add repaired it'
          : 'failed add was cleaned up by the CLI; proving controlled interrupted-state recovery separately',
      }
      if (!failedAddLeftPluginState) {
        const installedPath = installedPackagePath(home, recoveryProfile, result.name)
        rmSync(installedPath, { recursive: true, force: true })
        const interruptedState = observeProfileState(home, recoveryProfile, result.name)
        if (existsSync(installedPath) || !interruptedState.dependencyPresent || !interruptedState.bundlePresent) {
          fail('could not create a controlled interrupted profile state', {
            installedPath, interruptedState,
          })
        }
        const repair = await runDshRecord(record, `repair controlled interrupted profile ${recoveryProfile} with real tarball`, [
          'plugin', '--profile', recoveryProfile, 'add', stagedReal,
        ])
        if (repair.code !== 0) {
          fail(`controlled interrupted-state repair exited ${repair.code}`, {
            stdoutTail: tailText(repair.stdout),
            stderrTail: tailText(repair.stderr),
          })
        }
        try {
          assertNoKoffiApprovalStop(`${repair.stdout}\n${repair.stderr}`)
        } catch (error) {
          fail(errorMessage(error), {
            stdoutTail: tailText(repair.stdout),
            stderrTail: tailText(repair.stderr),
          })
        }
        const repaired = await assertProfileInstalled(record, {
          profileName: recoveryProfile,
          expectedTarball: stagedReal,
          expectedManifest: realManifest,
          expectedVersion: result.version,
        })
        await probeRootImport(record, {
          profileName: recoveryProfile,
          expectedVersion: result.version,
          installedPath: repaired.installedPath,
        })
        record.checks.controlledInterrupted = {
          performed: true,
          removedInstalledPath: installedPath,
          manifestBeforeRepair: {
            dependencyPresent: interruptedState.dependencyPresent,
            bundlePresent: interruptedState.bundlePresent,
            installedPackageDirectoryExists: interruptedState.installedPackageDirectoryExists,
          },
          repaired,
        }
        Object.assign(controlledInterrupted, {
          performed: true,
          removedPath: installedPath,
          beforeRepair: {
            dependencyPresent: interruptedState.dependencyPresent,
            bundlePresent: interruptedState.bundlePresent,
            bundleList: interruptedState.bundleList,
            installedPackageDirectoryExists: interruptedState.installedPackageDirectoryExists,
          },
        })
      } else {
        record.checks.controlledInterrupted = controlledInterrupted
      }
      result.failureRecovery = {
        corruptTarball: result.corruptTarball,
        failedInstallExit: corrupt.code,
        observedAfterFailure: {
          profile: recoveryProfile,
          manifest: {
            dependencies: observedAfterFailure.dependencies,
            bundles: observedAfterFailure.bundleList,
          },
          installedPackageDirectoryExists: observedAfterFailure.installedPackageDirectoryExists,
          packageManifests: observedAfterFailure.packageManifests,
          profileResidues: cleanupScan,
        },
        recoveryInstalled: recovered,
        controlledInterrupted,
      }
      checkPersistent('failedInstallRecovery')
    })

    await step('finalRemove', async record => {
      for (const profileName of [profile, recoveryProfile]) {
        const remove = await runDshRecord(record, `final remove ${result.name} from ${profileName}`, [
          'plugin', '--profile', profileName, 'remove', result.name,
        ])
        if (remove.code !== 0) {
          fail(`final dsh plugin remove from ${profileName} exited ${remove.code}`, {
            stdoutTail: tailText(remove.stdout),
            stderrTail: tailText(remove.stderr),
          })
        }
        const state = observeProfileState(home, profileName, result.name)
        record.checks[`profileState:${profileName}`] = state
        if (!state.profileDirectoryExists || !state.manifestExists || state.manifestParseError !== undefined) {
          fail(`profile ${profileName} directory/manifest invalid after final remove`, state)
        }
        if (state.dependencyPresent || state.bundlePresent) {
          fail(`profile ${profileName} still contains plugin after final remove`, state)
        }
        if (state.installedPackageDirectoryExists || state.packageManifestCount !== 0) {
          fail(`installed package remains after final remove from ${profileName}`, state)
        }
      }
      const remaining = findPackageManifests(home, result.name)
      if (remaining.length !== 0) {
        fail('package manifests remain after final remove', {
          manifests: remaining.map(item => ({ path: item.relative, version: item.version })),
        })
      }
      checkPersistent('finalRemove')
    })

    await step('residue', async record => {
      const scan = scanScratchResidues(home, result.name)
      const items = [
        ...scan.packageManifests.map(item => ({ category: 'package-manifest', path: item.path, version: item.version })),
        ...scan.packageDirectories.map(item => ({ category: 'package-directory', path: item.path, type: item.type })),
        ...scan.tempEntries.map(path => ({ category: 'temporary-entry', path })),
        ...scan.archives.map(path => ({ category: 'archive', path })),
      ]
      result.residue = {
        ok: scan.ok,
        scannedEntries: scan.scannedEntries,
        items,
        ...scan,
      }
      record.checks.scan = {
        ok: scan.ok,
        scannedEntries: scan.scannedEntries,
        packageManifests: scan.packageManifests,
        packageDirectories: scan.packageDirectories,
        tempEntries: scan.tempEntries,
        archives: scan.archives,
      }
      if (!scan.ok) {
        fail('scratch home still contains package residue after final remove', { items })
      }
    })

    result.ok = true
    result.failedStep = undefined
  } catch (error) {
    if (!(error instanceof LifecycleStop)) {
      result.failures.push({
        step: activeStep,
        message: errorMessage(error),
        ...(error?.details === undefined ? {} : { details: error.details }),
      })
      result.failedStep = result.failedStep ?? activeStep
      if (result.steps[activeStep] === undefined) {
        result.steps[activeStep] = { ok: false, commands: [], checks: {}, error: errorMessage(error) }
        if (error?.details !== undefined) result.steps[activeStep].details = error.details
      }
    }
  } finally {
    const cleanup = {
      scratchRoot,
      kept: keep,
      removed: false,
    }
    const cleanupMessages = []
    if (scratchRoot !== undefined) {
      if (keep) {
        cleanup.note = 'DSH_ENGINEERING_KEEP=1; scratch tree retained'
      } else {
        try {
          await removeScratchTree(scratchRoot)
          cleanup.removed = !existsSync(scratchRoot)
          if (!cleanup.removed) cleanupMessages.push(`scratch tree still exists after cleanup: ${scratchRoot}`)
        } catch (error) {
          cleanup.error = errorMessage(error)
          cleanupMessages.push(`scratch cleanup failed: ${cleanup.error}`)
        }
      }
    } else {
      cleanup.note = 'scratch tree was not created'
    }
    if (cleanupMessages.length > 0) {
      for (const message of cleanupMessages) result.failures.push({ step: 'cleanup', message })
      result.failedStep = result.failedStep ?? 'cleanup'
      result.steps.cleanup = {
        ok: false,
        seconds: undefined,
        commands: [],
        checks: cleanup,
        error: cleanupMessages.join('; '),
      }
    }
    result.cleanup = cleanup
    if (result.failures.length > 0) result.ok = false
  }
  return result
}
