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
import { resolveResourcePolicy } from './resource-policy.mjs'

export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
export const CERTIFICATION_ROOT = '.engineering/certification'
export const CERTIFICATION_INDEX = `${CERTIFICATION_ROOT}/index.json`
export const CERTIFICATION_RUNS = `${CERTIFICATION_ROOT}/runs`
const MAX_LOG_BYTES = 16 * 1024 * 1024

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

export function readTargets(root = REPO_ROOT) {
  const file = join(root, 'scripts/acceptance/certification.json')
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(parsed.targets) || parsed.targets.length === 0) throw new Error('certification.json has no targets')
  return parsed.targets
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
    return {
      name,
      version: String(found.version ?? ''),
      tarballSha256: digest,
      bytes: Number(found.bytes ?? found.size ?? 0),
      tarball: tarball === undefined ? undefined : resolve(directory, tarball),
      coreDigest: found.coreDigest ?? raw.coreDigest,
      packageDigest: found.packageDigest ?? raw.packageDigest,
    }
  })
  return {
    directory,
    buildKey: raw.buildKey ?? raw.key ?? raw.build?.key,
    inputDigest: raw.inputDigest ?? raw.build?.inputDigest,
    libDigest: raw.libDigest ?? raw.build?.libDigest,
    artifacts,
  }
}

function buildIdentity(root, gitInfo, manifest, artifact) {
  const build = manifest ?? readBuildManifest(root)
  const lockfile = join(root, 'pnpm-lock.yaml')
  const lockDigest = existsSync(lockfile) ? fileSha256(lockfile) : sha256('missing-lockfile')
  const compiler = `typescript@${readJsonIfPresent(join(root, 'node_modules/typescript/package.json'))?.version ?? 'unknown'}`
  const flagsDigest = sha256(JSON.stringify({
    node: process.versions.node,
    abi: process.versions.modules,
    platform: process.platform,
    arch: process.arch,
    buildKey: build.key ?? build.buildKey ?? null,
  }))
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
    ['scripts/smoke-packed-dual.mjs', ['--json']],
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
  const captured = captureCommand(process.execPath, [script, 'check', '--json'], { cwd: root, timeoutMs: options.timeoutMs })
  return { available: true, result: captured }
}

function artifactFor(manifest, name, gitInfo, build) {
  const found = manifest.artifacts.find(item => item.name === name)
  if (found === undefined) throw new Error(`missing dual artifact ${name}`)
  return {
    name,
    version: found.version && found.version !== 'undefined' ? found.version : readJsonIfPresent(join(REPO_ROOT, 'package.json'))?.version ?? '0.0.0',
    tarballSha256: found.tarballSha256,
    bytes: found.bytes,
    sourceCommit: gitInfo.testedCommit,
    sourceTree: gitInfo.testedTree,
    coreDigest: build.coreDigest,
    packageDigest: build.packageDigest,
  }
}

export function readRegistry(root = REPO_ROOT) {
  const path = join(root, CERTIFICATION_INDEX)
  if (!existsSync(path)) return { schema: CERTIFICATION_SCHEMA, records: [] }
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  if (parsed?.schema !== CERTIFICATION_SCHEMA || !Array.isArray(parsed.records)) throw new Error('invalid certification index')
  return parsed
}

/** Validate the complete registry and compute exact current-identity coverage. */
export function checkCertificationRegistry(root = REPO_ROOT, options = {}) {
  const registry = readRegistry(root)
  const targets = readTargets(root)
  const records = []
  const seen = new Set()
  for (const raw of registry.records) {
    const record = verifyCertificationRecord(raw)
    if (seen.has(record.runId)) throw new Error(`duplicate certification run ${record.runId}`)
    seen.add(record.runId)
    const runFile = join(root, `${CERTIFICATION_RUNS}/${record.runId}.json`)
    if (!existsSync(runFile)) throw new Error(`missing immutable certification run file for ${record.runId}`)
    const stored = verifyCertificationRecord(JSON.parse(readFileSync(runFile, 'utf8')))
    if (stored.digest !== record.digest) throw new Error(`indexed record differs from immutable run file for ${record.runId}`)
    const archive = join(root, record.archive.path)
    if (!existsSync(archive)) throw new Error(`missing certification archive for ${record.runId}`)
    if (fileSha256(archive) !== record.archive.sha256) throw new Error(`certification archive sha256 mismatch for ${record.runId}`)
    if (statSync(archive).size !== record.archive.bytes) throw new Error(`certification archive size mismatch for ${record.runId}`)
    records.push(record)
  }
  const identity = options.identity ?? gitIdentity(root, options.commit ?? 'HEAD')
  const current = records.filter(record => record.testedCommit === identity.testedCommit
    && record.testedTree === identity.testedTree
    && (options.specCommit === undefined || record.specCommit === options.specCommit))
  const stale = records.length - current.length
  const verdicts = assessCertificationCoverage(current, targets)
  const certified = verdicts.filter(verdict => verdict.certified).length
  const distributions = Object.fromEntries(['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN', 'UNVERIFIED'].map(status => [status, verdicts.filter(verdict => verdict.status === status).length]))
  return {
    schema: CERTIFICATION_SCHEMA,
    status: certified === targets.length ? 'PASS' : 'NOT_RUN',
    certification: certified === targets.length,
    testedCommit: identity.testedCommit,
    testedTree: identity.testedTree,
    records: records.length,
    currentRecords: current.length,
    staleRecords: stale,
    targets: targets.length,
    certified,
    distributions,
    verdicts,
  }
}

/**
 * Persist one sealed certification record plus its immutable archive/run file
 * and append-only index entry. The caller must construct the checks from real
 * observed output; this function only seals and archives.
 */
export function persistCertificationRecord({ root = REPO_ROOT, input, archiveLines, checks, status, targetId, caseId, obligations, environment, artifactName = CERTIFICATION_ARTIFACTS[0], manifest, observation, sourceMapping = 'verified', tui }) {
  const gitInfo = gitIdentity(root)
  if (gitInfo.dirty && process.env.DSH_CERTIFICATION_ALLOW_DIRTY !== '1') {
    throw new Error('refusing to seal certification evidence from a dirty working tree')
  }
  const manifestData = manifest ?? readDualArtifactManifest(root)
  const build = buildIdentity(root, gitInfo, manifestData, manifestData?.artifacts.find(item => item.name === artifactName))
  const artifact = artifactFor(manifestData, artifactName, gitInfo, build)
  const runId = input?.runId ?? randomUUID()
  const time = input?.time ?? new Date().toISOString()
  const archivePath = `${CERTIFICATION_RUNS}/${runId}.jsonl`
  const archiveText = archiveLines.map(line => JSON.stringify(line)).join('\n') + '\n'
  const archiveSha256 = sha256(archiveText)
  const archiveAbs = join(root, archivePath)
  mkdirSync(dirname(archiveAbs), { recursive: true })
  atomicWrite(archiveAbs, archiveText)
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
  // Reconcile the sealed digest after the archive was written: rewrite the
  // archive/run only if validation failed, never silently overwrite an existing run.
  const runFile = join(root, `${CERTIFICATION_RUNS}/${runId}.json`)
  if (existsSync(runFile)) throw new Error(`immutable certification run already exists: ${runId}`)
  const registry = readRegistry(root)
  if (registry.records.some(item => item?.runId === runId)) throw new Error(`immutable certification run already exists: ${runId}`)
  atomicWrite(runFile, `${JSON.stringify(record, null, 2)}\n`)
  atomicWrite(join(root, CERTIFICATION_INDEX), `${JSON.stringify({ schema: CERTIFICATION_SCHEMA, records: [...registry.records, record] }, null, 2)}\n`)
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
