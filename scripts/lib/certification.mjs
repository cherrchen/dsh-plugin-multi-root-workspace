/**
 * S6-6 certification evidence collection, sealing, and coverage verification.
 *
 * Every record is sealed by the shared certification core and bound to the
 * exact Git tree, production tarball digest, build inputs, platform, Host,
 * mode, version, backend and archived observation. Nothing here derives one
 * target's result from another target's run.
 */

import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CERTIFICATION_ARTIFACTS,
  CERTIFICATION_SCHEMA,
  assessCertificationCoverage,
  certificationDigest,
  createCertificationRecord,
  verifyCertificationRecord,
} from '../../packages/distribution/src/internal/certification.ts'
import { matchesTuiBackend } from './capability-catalog.mjs'
import { resolveResourcePolicy } from './resource-policy.mjs'
import { buildCertificationRequirements } from './certification-requirements.mjs'
import {
  profileMetadata,
  resolveCertificationProfile,
  targetsForProfile,
} from './certification-profile.mjs'

export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
export const CERTIFICATION_ROOT = '.engineering/certification'
export const CERTIFICATION_INDEX = `${CERTIFICATION_ROOT}/index.json`
export const CERTIFICATION_RUNS = `${CERTIFICATION_ROOT}/runs`
const MAX_LOG_BYTES = 16 * 1024 * 1024
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function fileSha256(path) {
  return sha256(readFileSync(path, { maxBuffer: MAX_LOG_BYTES }))
}

function atomicWrite(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, text, { flag: 'wx' })
    renameSync(temp, path)
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true })
  }
}

function canonicalJson(value) {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('archive line contains a non-finite number')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .filter(key => value[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`
  }
  throw new Error('archive line is not JSON-serializable')
}

export function readTargets(root = REPO_ROOT, options = {}) {
  const profile = resolveCertificationProfile(root, options)
  return targetsForProfile(root, profile)
}

function git(root, args) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: MAX_LOG_BYTES })
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.error?.message ?? result.stderr?.trim() ?? String(result.status)}`)
  }
  return result.stdout.trim()
}

export function gitIdentity(root = REPO_ROOT, commit = 'HEAD') {
  const testedCommit = git(root, ['rev-parse', '--verify', `${commit}^{commit}`])
  const testedTree = git(root, ['rev-parse', '--verify', `${commit}^{tree}`])
  const dirty = git(root, ['status', '--porcelain']).length > 0
  return { testedCommit, testedTree, dirty }
}

export function readBuildManifest(root = REPO_ROOT) {
  const file = join(root, '.engineering/build.json')
  if (!existsSync(file)) throw new Error('missing build manifest: run pnpm build first')
  return JSON.parse(readFileSync(file, 'utf8'))
}

function readJsonIfPresent(path) {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** Locate the latest dual-artifact build manifest and normalize its identities. */
export function readDualArtifactManifest(root = REPO_ROOT) {
  const directory = join(root, '.engineering/artifacts/dual')
  if (!existsSync(directory)) return undefined
  const entries = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => {
      const manifestPath = join(directory, entry.name, 'manifest.json')
      const stat = existsSync(manifestPath) ? statSync(manifestPath) : undefined
      return { dir: join(directory, entry.name), manifestPath, mtime: stat?.mtimeMs ?? 0 }
    })
    .filter(entry => entry.mtime > 0)
    .sort((left, right) => right.mtime - left.mtime)
  if (entries.length === 0) return undefined
  const latest = entries[0]
  const raw = JSON.parse(readFileSync(latest.manifestPath, 'utf8'))
  return normalizeDualManifest(latest.dir, raw)
}

export function normalizeDualManifest(directory, raw) {
  const candidates = raw.artifacts ?? raw.packages ?? raw.outputs ?? []
  const byName = new Map()
  if (Array.isArray(candidates)) {
    for (const item of candidates) {
      if (item !== null && typeof item === 'object' && typeof item.name === 'string') byName.set(item.name, item)
    }
  } else if (candidates !== null && typeof candidates === 'object') {
    for (const [key, item] of Object.entries(candidates)) {
      if (item !== null && typeof item === 'object') {
        const name = typeof item.name === 'string' ? item.name : key
        byName.set(name, item)
      }
    }
  }
  const artifacts = CERTIFICATION_ARTIFACTS.map(name => {
    const found = byName.get(name)
    if (found === undefined) {
      throw new Error(`dual artifact manifest is missing ${name}`)
    }
    const digest = found.sha256 ?? found.tarballSha256
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/u.test(digest)) {
      throw new Error(`dual artifact ${name} has no sealed tarball sha256`)
    }
    const tarball = found.tarball ?? found.path ?? found.file
    const core = raw.provenance?.normalized?.coreDigest
    if (core !== undefined && (!/^[0-9a-f]{64}$/u.test(core) ||
      [found.coreDigest, raw.coreDigest, raw.normalized?.comparisonDigest, raw.provenance.normalized.comparisonDigest,
        raw.provenance.normalized.normalizedDigest].some(value => value !== undefined && value !== core))) {
      throw new Error('conflicting dual artifact Core fingerprint')
    }
    return {
      name,
      version: String(found.version ?? ''),
      tarballSha256: digest,
      bytes: Number(found.bytes ?? found.size ?? 0),
      tarball: tarball === undefined ? undefined : resolve(directory, tarball),
      coreDigest: core ?? found.coreDigest ?? raw.coreDigest,
      packageDigest: found.packageDigest ?? raw.packageDigest,
    }
  })
  return {
    directory,
    buildKey: raw.buildKey ?? raw.key ?? raw.build?.key,
    inputDigest: raw.inputDigest ?? raw.build?.inputDigest,
    libDigest: raw.libDigest ?? raw.build?.libDigest,
    artifacts,
    ...(raw.provenance === undefined ? {} : { provenance: raw.provenance }),
  }
}

/** Return why a manifest provenance source cannot bind the current identity, if any. */
export function manifestProvenanceIssue(manifest, identity, options = {}) {
  const provenance = manifest?.provenance
  if (provenance === undefined || provenance === null) {
    return options.require === true ? 'manifest has no provenance source identity' : undefined
  }
  const source = provenance.source
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return 'manifest provenance source is missing'
  if (source.dirty !== false) return 'manifest provenance source dirty must be false'
  if (identity === undefined || identity === null) return 'current Git identity is unavailable for manifest provenance comparison'
  if (source.commit !== identity.testedCommit || source.tree !== identity.testedTree) {
    return `manifest source ${String(source.commit)}/${String(source.tree)} does not match current commit/tree ${String(identity.testedCommit)}/${String(identity.testedTree)}`
  }
  return undefined
}

export function certificationFlagsDigest(build) {
  return sha256(JSON.stringify({
    node: process.versions.node,
    abi: process.versions.modules,
    platform: process.platform,
    arch: process.arch,
    buildKey: build.key ?? build.buildKey ?? null,
  }))
}

function buildIdentity(root, gitInfo, manifest, artifact) {
  const build = manifest ?? readBuildManifest(root)
  const lockfile = join(root, 'pnpm-lock.yaml')
  const lockDigest = existsSync(lockfile) ? fileSha256(lockfile) : sha256('missing-lockfile')
  const compiler = `typescript@${readJsonIfPresent(join(root, 'node_modules/typescript/package.json'))?.version ?? 'unknown'}`
  const flagsDigest = certificationFlagsDigest(build)
  const libDigest = build.libDigest ?? manifest?.libDigest
  const inputDigest = build.inputDigest ?? manifest?.inputDigest
  if (typeof libDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(libDigest)) throw new Error('build manifest has no valid libDigest')
  if (typeof inputDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(inputDigest)) throw new Error('build manifest has no valid inputDigest')
  return {
    lockfileSha256: lockDigest,
    compiler,
    flagsDigest,
    libDigest,
    inputDigest,
    coreDigest: artifact?.coreDigest ?? libDigest,
    packageDigest: artifact?.packageDigest ?? inputDigest,
  }
}

/**
 * Capture one bounded child command. Output is retained only as digests; the
 * caller explicitly decides what small excerpt to archive.
 */
export function captureCommand(command, args, options = {}) {
  const started = Date.now()
  const policy = resolveResourcePolicy(options.env)
  const timeoutMs = options.timeoutMs ?? policy.timeoutMs
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: MAX_LOG_BYTES,
    shell: false,
  })
  const stdout = result.stdout ?? ''
  const stderr = result.stderr ?? ''
  const seconds = Math.round((Date.now() - started) / 100) / 10
  return {
    command: [command, ...args].join(' '),
    code: result.status ?? 1,
    signal: result.signal ?? null,
    timedOut: result.error?.code === 'ETIMEDOUT',
    error: result.error?.message,
    seconds,
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: Buffer.byteLength(stderr),
    stdoutSha256: sha256(stdout),
    stderrSha256: sha256(stderr),
    stdoutTail: stdout.slice(-4000),
    stderrTail: stderr.slice(-4000),
  }
}

export function runArtifactChecks(root = REPO_ROOT, options = {}) {
  const checks = []
  const commands = []
  const runners = [
    ['scripts/check-artifact-parity.mjs', ['--json']],
    ['scripts/check-production-isolation.mjs', ['--json']],
    ['scripts/smoke-packed-dual.mjs', ['--json']],
    ['scripts/smoke-packed-dual-behavior.mjs', ['--json']],
    ['scripts/verify-packed-lifecycle.mjs', ['--json']],
  ]
  for (const [script, args] of runners) {
    const path = join(root, script)
    if (!existsSync(path)) {
      checks.push({
        id: script,
        kind: 'artifact',
        assertion: `${script} executes for both complete artifacts`,
        expected: 'available and passing',
        actual: 'script missing',
        result: 'not-run',
      })
      continue
    }
    const captured = captureCommand(process.execPath, [path, ...args], { cwd: root, timeoutMs: options.timeoutMs })
    commands.push(captured)
    checks.push({
      id: script,
      kind: 'artifact',
      assertion: `${script} executes against both real tgz artifacts and rejects invalid fixtures`,
      expected: 'exit 0 with sealed pair summary',
      actual: captured.code === 0 ? 'exit 0' : `exit ${captured.code}${captured.timedOut ? ' (timeout)' : ''}`,
      result: captured.code === 0 ? 'pass' : 'fail',
    })
  }
  return { checks, commands, ok: checks.every(check => check.result !== 'fail') }
}

export function runCapabilityCheck(root = REPO_ROOT, options = {}) {
  const script = join(root, 'scripts/check-capabilities.mjs')
  if (!existsSync(script)) return { available: false, result: { code: 1, stdoutTail: '', stderrTail: 'scripts/check-capabilities.mjs is missing' } }
  const captured = captureCommand(process.execPath, [script, 'check', '--json'], {
    cwd: root,
    timeoutMs: options.timeoutMs,
    ...(options.env === undefined ? {} : { env: options.env }),
  })
  return { available: true, result: captured }
}

function artifactFor(manifest, name, gitInfo, build, root = REPO_ROOT) {
  const found = manifest.artifacts.find(item => item.name === name)
  if (found === undefined) throw new Error(`missing dual artifact ${name}`)
  return {
    name,
    version: found.version && found.version !== 'undefined' ? found.version : readJsonIfPresent(join(root, 'package.json'))?.version ?? '0.0.0',
    tarballSha256: found.tarballSha256,
    bytes: found.bytes,
    sourceCommit: gitInfo.testedCommit,
    sourceTree: gitInfo.testedTree,
    coreDigest: build.coreDigest,
    packageDigest: build.packageDigest,
  }
}

function artifactEntries(manifest) {
  const candidates = manifest?.artifacts ?? manifest?.packages ?? manifest?.outputs
  if (Array.isArray(candidates)) return candidates.filter(item => item !== null && typeof item === 'object' && !Array.isArray(item))
  if (candidates !== null && typeof candidates === 'object') {
    return Object.entries(candidates).map(([name, item]) =>
      item !== null && typeof item === 'object' && !Array.isArray(item) && typeof item.name !== 'string'
        ? { ...item, name }
        : item,
    ).filter(item => item !== null && typeof item === 'object' && !Array.isArray(item))
  }
  return []
}

export function recordArtifactMatchesManifest(record, manifest) {
  if (manifest === undefined || manifest === null) return true
  const entry = artifactEntries(manifest).find(item => item.name === record.artifact.name)
  if (entry === undefined) return false
  if (typeof entry.version !== 'string' || entry.version.trim() === '' || entry.version === 'undefined' || entry.version !== record.artifact.version) return false
  const digest = entry.tarballSha256 ?? entry.sha256
  if (typeof digest !== 'string' || digest !== record.artifact.tarballSha256) return false
  if ((entry.coreDigest !== undefined && entry.coreDigest !== record.artifact.coreDigest) ||
    (entry.packageDigest !== undefined && entry.packageDigest !== record.artifact.packageDigest) ||
    (manifest.libDigest !== undefined && manifest.libDigest !== record.build.libDigest) ||
    (manifest.inputDigest !== undefined && manifest.inputDigest !== record.build.inputDigest)) return false
  const rawBytes = entry.bytes ?? entry.size
  if (rawBytes !== undefined) {
    const bytes = Number(rawBytes)
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes !== record.artifact.bytes) return false
  }
  return true
}

export function readRegistry(root = REPO_ROOT) {
  return readIndex(join(root, CERTIFICATION_INDEX))
}

function readIndex(path) {
  if (!existsSync(path)) return { schema: CERTIFICATION_SCHEMA, records: [] }
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  if (parsed?.schema !== CERTIFICATION_SCHEMA || !Array.isArray(parsed.records)) throw new Error('invalid certification index')
  return parsed
}

/** Validate the registry, immutable run files and archives, returning verified records. */
export function readValidatedCertificationRecords(root = REPO_ROOT) {
  return readSealedDirectory(join(root, CERTIFICATION_ROOT))
}

/** Read an extracted CI shard with the same immutable-file checks as the local registry. */
export function readSealedDirectory(directory) {
  const registry = readIndex(join(directory, 'index.json'))
  const records = []
  const seen = new Set()
  for (const raw of registry.records) {
    const record = verifyCertificationRecord(raw)
    if (seen.has(record.runId)) throw new Error(`duplicate certification run ${record.runId}`)
    seen.add(record.runId)
    if (record.archive.path !== `${CERTIFICATION_RUNS}/${record.runId}.jsonl`) {
      throw new Error(`certification archive path does not match runId ${record.runId}`)
    }
    const runFile = join(directory, 'runs', `${record.runId}.json`)
    if (!existsSync(runFile)) throw new Error(`missing immutable certification run file for ${record.runId}`)
    const stored = verifyCertificationRecord(JSON.parse(readFileSync(runFile, 'utf8')))
    if (stored.digest !== record.digest) throw new Error(`indexed record differs from immutable run file for ${record.runId}`)
    const archive = join(directory, 'runs', `${record.runId}.jsonl`)
    if (!existsSync(archive)) throw new Error(`missing certification archive for ${record.runId}`)
    if (fileSha256(archive) !== record.archive.sha256) throw new Error(`certification archive sha256 mismatch for ${record.runId}`)
    if (statSync(archive).size !== record.archive.bytes) throw new Error(`certification archive size mismatch for ${record.runId}`)
    records.push(record)
  }
  return records
}

/** Validate the complete registry and compute exact current-identity strict coverage. */
export function checkCertificationRegistry(root = REPO_ROOT, options = {}) {
  let targets
  let requirements
  let supportMatrix
  let profile
  if (Object.hasOwn(options, 'requirements') || Object.hasOwn(options, 'targets') || Object.hasOwn(options, 'supportMatrix')) {
    const fallbackTargets = Array.isArray(options.targets) ? options.targets : undefined
    profile = resolveCertificationProfile(root, {
      profile: options.profile,
      env: options.env,
      ...(fallbackTargets === undefined ? {} : { fallbackTargets }),
    })
    targets = options.targets ?? targetsForProfile(root, profile)
    requirements = options.requirements ?? []
    supportMatrix = options.supportMatrix ?? []
    profile = profileMetadata(profile, profile.source === 'file' ? profile.expectedSlots : requirements.length)
  } else {
    const requirementsOptions = { ...(options.requirementsOptions ?? {}) }
    if (options.profile !== undefined) requirementsOptions.profile = options.profile
    if (options.env !== undefined) requirementsOptions.env = options.env
    const built = buildCertificationRequirements(root, requirementsOptions)
    if (built.errors.length > 0) throw new Error(`invalid certification requirements: ${built.errors.join('; ')}`)
    targets = built.targets
    requirements = built.requirements
    supportMatrix = built.supportMatrix
    profile = built.profile
  }
  const records = readValidatedCertificationRecords(root)
  const identity = options.identity ?? gitIdentity(root, options.commit ?? 'HEAD')
  const current = records.filter(record => record.testedCommit === identity.testedCommit
    && record.testedTree === identity.testedTree
    && (options.specCommit === undefined || record.specCommit === options.specCommit))
  const stale = records.length - current.length
  // Explicit null means the candidate verifier could not attest a pair.
  const manifest = options.manifest === undefined ? readDualArtifactManifest(root) : options.manifest
  const manifestPresent = manifest !== undefined && manifest !== null
  const manifestIssue = manifestPresent
    ? manifestProvenanceIssue(manifest, identity)
    : 'dual artifact manifest is missing'
  const { dshBaseline } = resolveCertificationProfile(root, { profile: profile.id, fallbackTargets: targets })
  const mismatchedBackends = []
  const staleArtifactRunIds = []
  const eligible = current.filter(record => {
    if (record.environment.host === 'tui' && record.status === 'PASS' &&
      !matchesTuiBackend(record, supportMatrix, dshBaseline)) {
      mismatchedBackends.push(record.runId)
      return false
    }
    if (!manifestPresent || manifestIssue !== undefined || !recordArtifactMatchesManifest(record, manifest)) {
      staleArtifactRunIds.push(record.runId)
      return false
    }
    return true
  })
  const verdicts = assessCertificationCoverage(eligible, targets, {
    requirements,
    supportMatrix,
    ...(manifest === undefined || manifest === null ? {} : { artifactManifest: manifest }),
  })
  const certified = verdicts.filter(verdict => verdict.certified).length
  const distributions = Object.fromEntries(['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN', 'UNVERIFIED'].map(status => [status, verdicts.filter(verdict => verdict.status === status).length]))
  const missingRequirements = verdicts.flatMap(verdict => verdict.missing ?? [])
  const conflictRequirements = verdicts.flatMap(verdict => verdict.conflicts ?? [])
  const missing = [...new Set(verdicts
    .filter(verdict => (verdict.missing?.length ?? 0) > 0)
    .map(verdict => verdict.targetId))].sort()
  const conflicts = [...new Set(verdicts
    .filter(verdict => (verdict.conflicts?.length ?? 0) > 0)
    .map(verdict => verdict.targetId))].sort()
  const required = verdicts.reduce((sum, verdict) => sum + (verdict.required ?? 0), 0)
  const covered = verdicts.reduce((sum, verdict) => sum + (verdict.covered ?? 0), 0)
  const artifactManifest = manifestPresent
    ? {
        buildKey: manifest.buildKey ?? null,
        directory: typeof manifest.directory === 'string' ? relativePosix(root, manifest.directory) : null,
        inputDigest: manifest.inputDigest ?? null,
        libDigest: manifest.libDigest ?? null,
        artifacts: artifactEntries(manifest).map(item => ({
          name: item.name,
          version: item.version,
          tarballSha256: item.tarballSha256 ?? item.sha256,
          bytes: item.bytes ?? item.size,
        })),
      }
    : null
  const complete = targets.length > 0
    && certified === targets.length
    && missing.length === 0
    && conflicts.length === 0
    && staleArtifactRunIds.length === 0
    && mismatchedBackends.length === 0
    && manifestPresent
    && manifestIssue === undefined
  return {
    schema: CERTIFICATION_SCHEMA,
    status: complete ? 'PASS' : 'NOT_RUN',
    certification: complete,
    testedCommit: identity.testedCommit,
    testedTree: identity.testedTree,
    records: records.length,
    currentRecords: current.length,
    staleRecords: stale,
    staleArtifactRecords: staleArtifactRunIds.length,
    staleArtifacts: staleArtifactRunIds,
    ...(mismatchedBackends.length ? { mismatchedBackends } : {}),
    ...(manifestIssue === undefined ? {} : { manifestIssue }),
    targets: targets.length,
    certified,
    requirements: required,
    covered,
    missing,
    conflicts,
    profile,
    missingRequirements,
    conflictRequirements,
    frozen: {
      targets: targets.length,
      requirements: required,
      supportMatrix: supportMatrix.length,
      artifacts: CERTIFICATION_ARTIFACTS.length,
    },
    counts: {
      records: records.length,
      currentRecords: current.length,
      staleRecords: stale,
      staleArtifactRecords: staleArtifactRunIds.length,
      targets: targets.length,
      requirements: required,
      covered,
      missing: missing.length,
      conflicts: conflicts.length,
      missingTargets: missing.length,
      conflictTargets: conflicts.length,
      missingRequirements: missingRequirements.length,
      conflictRequirements: conflictRequirements.length,
      certified,
    },
    distributions,
    artifactManifest,
    verdicts,
  }
}

/**
 * Persist one sealed certification record plus its immutable archive/run file
 * and append-only index entry. The caller must construct the checks from real
 * observed output; this function only seals and archives.
 */
export function persistCertificationRecord({ root = REPO_ROOT, input, archiveLines, checks, status, targetId, caseId, obligations, environment, artifactName = CERTIFICATION_ARTIFACTS[0], manifest, observation, sourceMapping = 'verified', tui }) {
  const runId = input?.runId ?? randomUUID()
  if (typeof runId !== 'string' || !UUID_V4.test(runId)) {
    throw new Error('invalid certification runId: must be a UUID v4')
  }
  if (!Array.isArray(checks) || checks.length === 0) throw new Error('certification record requires at least one check')
  if (!Array.isArray(archiveLines) || archiveLines.length === 0) throw new Error('certification archive requires at least one event line')
  const gitInfo = gitIdentity(root)
  if (gitInfo.dirty) throw new Error('refusing to seal certification evidence from a dirty working tree')
  const archivePath = `${CERTIFICATION_RUNS}/${runId}.jsonl`
  const archiveAbs = join(root, archivePath)
  const runFile = join(root, `${CERTIFICATION_RUNS}/${runId}.json`)
  const registry = readRegistry(root)
  if (registry.records.some(item => item?.runId === runId)) throw new Error(`immutable certification run already exists: ${runId}`)
  if (existsSync(archiveAbs)) throw new Error(`immutable certification archive already exists: ${runId}`)
  if (existsSync(runFile)) throw new Error(`immutable certification run already exists: ${runId}`)
  const manifestData = manifest ?? readDualArtifactManifest(root)
  if (manifestData === undefined) throw new Error('dual artifact manifest is missing; run node scripts/build-artifacts.mjs')
  const provenanceIssue = manifestProvenanceIssue(manifestData, gitInfo)
  if (provenanceIssue !== undefined) throw new Error(`refusing to seal certification evidence: ${provenanceIssue}`)
  const build = buildIdentity(root, gitInfo, manifestData, manifestData.artifacts.find(item => item.name === artifactName))
  const artifact = artifactFor(manifestData, artifactName, gitInfo, build, root)
  const time = input?.time ?? new Date().toISOString()
  const archiveText = archiveLines.map(line => canonicalJson(line)).join('\n') + '\n'
  if (Buffer.byteLength(archiveText) > MAX_LOG_BYTES) throw new Error('certification archive exceeds the bounded log limit')
  const archiveSha256 = sha256(archiveText)
  const payload = {
    schema: CERTIFICATION_SCHEMA,
    runId,
    targetId,
    caseId,
    ...(obligations === undefined ? {} : { obligations }),
    status,
    specCommit: input?.specCommit ?? gitInfo.testedCommit,
    testedCommit: gitInfo.testedCommit,
    testedTree: gitInfo.testedTree,
    artifact,
    environment: { ...environment, ...(tui === undefined ? {} : { tui }) },
    build: {
      lockfileSha256: build.lockfileSha256,
      compiler: build.compiler,
      flagsDigest: build.flagsDigest,
      libDigest: build.libDigest,
      inputDigest: build.inputDigest,
    },
    checks: checks.map(check => ({ ...check })),
    observation,
    archive: { path: archivePath, sha256: archiveSha256, bytes: Buffer.byteLength(archiveText) },
    time,
    sourceMapping,
  }
  const record = createCertificationRecord(payload)
  verifyCertificationRecord(record)
  let wroteArchive = false
  let wroteRun = false
  try {
    mkdirSync(dirname(archiveAbs), { recursive: true })
    writeFileSync(archiveAbs, archiveText, { flag: 'wx' })
    wroteArchive = true
    if (fileSha256(archiveAbs) !== archiveSha256 || statSync(archiveAbs).size !== Buffer.byteLength(archiveText)) {
      throw new Error(`certification archive write verification failed for ${runId}`)
    }
    writeFileSync(runFile, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' })
    wroteRun = true
    const stored = verifyCertificationRecord(JSON.parse(readFileSync(runFile, 'utf8')))
    if (stored.digest !== record.digest) throw new Error(`sealed certification record differs after write for ${runId}`)
    const latest = readRegistry(root)
    if (latest.records.some(item => item?.runId === runId)) throw new Error(`immutable certification run already exists: ${runId}`)
    atomicWrite(join(root, CERTIFICATION_INDEX), `${JSON.stringify({ schema: CERTIFICATION_SCHEMA, records: [...latest.records, record] }, null, 2)}\n`)
  } catch (error) {
    if (wroteRun) rmSync(runFile, { force: true })
    if (wroteArchive) rmSync(archiveAbs, { force: true })
    throw error
  }
  return record
}

export function createStatusArchive({ root = REPO_ROOT, target, reason, artifactChecks }) {
  const gitInfo = gitIdentity(root)
  const lines = [{
    observer: 'scripts/lib/certification.mjs',
    time: new Date().toISOString(),
    targetId: target.id,
    testedCommit: gitInfo.testedCommit,
    testedTree: gitInfo.testedTree,
    status: 'NOT_RUN',
    reason,
    artifactChecks: (artifactChecks ?? []).map(check => ({ id: check.id, result: check.result, actual: check.actual })),
  }]
  return lines
}

export function relativePosix(root, path) {
  return relative(root, path).split(sep).join('/')
}

export { CERTIFICATION_SCHEMA, CERTIFICATION_ARTIFACTS, certificationDigest }
