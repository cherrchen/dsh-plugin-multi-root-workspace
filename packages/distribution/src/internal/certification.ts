/**
 * S6-6 certification identity and evidence verification core.
 *
 * A certification record is an immutable, digest-sealed statement about one
 * exact combination of Git tree, production artifact, Host, platform, version
 * and backend. It never generalizes to another target or artifact, and a PASS
 * record is only sealable when every assertion and negative-path proof is
 * present and passing.
 */

import { createHash } from 'node:crypto'

export const CERTIFICATION_SCHEMA = 1 as const

export const CERTIFICATION_ARTIFACTS = Object.freeze([
  '@dsh-electron/dsh-plugin-multi-root-workspace',
  'dsh-plugin-multi-root-workspace',
] as const)

export type CertificationArtifactName = typeof CERTIFICATION_ARTIFACTS[number]
export type CertificationStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_RUN' | 'UNVERIFIED'
export type CertificationHost = 'web' | 'desktop' | 'tui' | 'cli'
export type CertificationPlatform = 'darwin' | 'linux' | 'win32'
export type CertificationMode = 'native' | 'enhanced'

export type CertificationArtifact = Readonly<{
  name: CertificationArtifactName
  version: string
  tarballSha256: string
  bytes: number
  sourceCommit: string
  sourceTree: string
  coreDigest: string
  packageDigest: string
}>

export type CertificationEnvironment = Readonly<{
  platform: CertificationPlatform
  arch: string
  osBuild: string
  node: string
  abi: string
  host: CertificationHost
  mode: CertificationMode
  dshVersion: string
  hostArtifact: string
  backend: string
  tui?: Readonly<{
    name: string
    version: string
    tarballSha256: string
    integrity: string
    sourcePin: string
    source: 'verified' | 'SOURCE_MAPPING_UNVERIFIED'
  }>
}>

export type CertificationBuild = Readonly<{
  lockfileSha256: string
  compiler: string
  flagsDigest: string
  libDigest: string
  inputDigest: string
}>

export type CertificationCheckKind =
  | 'allow'
  | 'deny'
  | 'state'
  | 'artifact'
  | 'protocol'
  | 'side-effect'
  | 'absence'
  | 'sequence'

export type CertificationCheck = Readonly<{
  id: string
  kind: CertificationCheckKind
  assertion: string
  expected: string
  actual: string
  result: 'pass' | 'fail' | 'not-run'
  denialCode?: string
  zeroSideEffect?: boolean
}>

export type CertificationArchive = Readonly<{
  path: string
  sha256: string
  bytes: number
}>

export type CertificationRecordInput = Readonly<{
  schema: typeof CERTIFICATION_SCHEMA
  runId: string
  targetId: string
  caseId: string
  obligations?: readonly string[]
  status: CertificationStatus
  specCommit: string
  testedCommit: string
  testedTree: string
  artifact: CertificationArtifact
  environment: CertificationEnvironment
  build: CertificationBuild
  checks: readonly CertificationCheck[]
  observation: string
  archive: CertificationArchive
  time: string
  sourceMapping: 'verified' | 'SOURCE_MAPPING_UNVERIFIED'
  fixture?: false
}>

export type CertificationRecord = CertificationRecordInput & Readonly<{
  digest: string
}>

export type CertificationVerdict = Readonly<{
  targetId: string
  status: CertificationStatus
  certified: boolean
  recordRunId?: string
  reason?: string
}>

export class CertificationError extends Error {
  readonly pointer: string

  constructor(pointer: string, message: string) {
    super(`${pointer}: ${message}`)
    this.name = 'CertificationError'
    this.pointer = pointer
  }
}

const SHA = /^[0-9a-f]{40}$/u
const DIGEST = /^[0-9a-f]{64}$/u
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const TARGET = /^CT-[a-z0-9-]+$/u
const CASE_ID = /^ACC-[A-Z]+-\d{3}$/u
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/u
const ARTIFACT_NAMES = new Set<string>(CERTIFICATION_ARTIFACTS)
const HOSTS = new Set<string>(['web', 'desktop', 'tui', 'cli'])
const PLATFORMS = new Set<string>(['darwin', 'linux', 'win32'])
const MODES = new Set<string>(['native', 'enhanced'])
const STATUSES = new Set<string>(['PASS', 'FAIL', 'BLOCKED', 'NOT_RUN', 'UNVERIFIED'])
const KINDS = new Set<string>(['allow', 'deny', 'state', 'artifact', 'protocol', 'side-effect', 'absence', 'sequence'])
const RESULTS = new Set<string>(['pass', 'fail', 'not-run'])
const SOURCE_MAPPINGS = new Set<string>(['verified', 'SOURCE_MAPPING_UNVERIFIED'])

const RECORD_KEYS = [
  'schema', 'runId', 'targetId', 'caseId', 'obligations', 'status', 'specCommit', 'testedCommit',
  'testedTree', 'artifact', 'environment', 'build', 'checks', 'observation', 'archive', 'time',
  'sourceMapping', 'fixture', 'digest',
]
const INPUT_REQUIRED_KEYS = RECORD_KEYS.filter(key => key !== 'digest' && key !== 'obligations' && key !== 'fixture')
const ARTIFACT_KEYS = ['name', 'version', 'tarballSha256', 'bytes', 'sourceCommit', 'sourceTree', 'coreDigest', 'packageDigest']
const ENVIRONMENT_KEYS = ['platform', 'arch', 'osBuild', 'node', 'abi', 'host', 'mode', 'dshVersion', 'hostArtifact', 'backend']
const TUI_KEYS = ['name', 'version', 'tarballSha256', 'integrity', 'sourcePin', 'source']
const BUILD_KEYS = ['lockfileSha256', 'compiler', 'flagsDigest', 'libDigest', 'inputDigest']
const ARCHIVE_KEYS = ['path', 'sha256', 'bytes']

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireExactKeys(value: unknown, pointer: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!plainRecord(value)) throw new CertificationError(pointer, 'must be an object')
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new CertificationError(`${pointer}/${key}`, 'unknown field')
  for (const key of required) if (!Object.hasOwn(value, key)) throw new CertificationError(`${pointer}/${key}`, 'missing field')
  return value
}

function requireString(value: unknown, pointer: string): string {
  if (!text(value)) throw new CertificationError(pointer, 'must be a non-empty string')
  return value
}

function requireDigest(value: unknown, pointer: string): string {
  if (typeof value !== 'string' || !DIGEST.test(value)) throw new CertificationError(pointer, 'must be a lowercase 64-hex sha256')
  return value
}

function requireCommit(value: unknown, pointer: string): string {
  if (typeof value !== 'string' || !SHA.test(value)) throw new CertificationError(pointer, 'must be a full lowercase 40-hex Git object id')
  return value
}

function requirePositiveInteger(value: unknown, pointer: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new CertificationError(pointer, 'must be a positive integer')
  return value as number
}

function stableJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (!plainRecord(value)) throw new CertificationError('/', 'value is not JSON-serializable')
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
}

/** Deterministic SHA-256 over canonical JSON. */
export function certificationDigest(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex')
}

function validateArtifact(value: unknown, testedCommit: string, testedTree: string): void {
  const artifact = requireExactKeys(value, '/artifact', ARTIFACT_KEYS)
  if (!ARTIFACT_NAMES.has(String(artifact.name))) throw new CertificationError('/artifact/name', 'must be one of the two frozen artifact names')
  if (typeof artifact.version !== 'string' || !VERSION.test(artifact.version)) throw new CertificationError('/artifact/version', 'must be an exact package version')
  requireDigest(artifact.tarballSha256, '/artifact/tarballSha256')
  requirePositiveInteger(artifact.bytes, '/artifact/bytes')
  requireCommit(artifact.sourceCommit, '/artifact/sourceCommit')
  requireCommit(artifact.sourceTree, '/artifact/sourceTree')
  requireDigest(artifact.coreDigest, '/artifact/coreDigest')
  requireDigest(artifact.packageDigest, '/artifact/packageDigest')
  if (artifact.sourceCommit !== testedCommit) throw new CertificationError('/artifact/sourceCommit', 'must equal testedCommit')
  if (artifact.sourceTree !== testedTree) throw new CertificationError('/artifact/sourceTree', 'must equal testedTree')
}

function validateEnvironment(value: unknown): void {
  const env = requireExactKeys(value, '/environment', ENVIRONMENT_KEYS, ['tui'])
  if (!PLATFORMS.has(String(env.platform))) throw new CertificationError('/environment/platform', 'must be darwin, linux or win32')
  if (!HOSTS.has(String(env.host))) throw new CertificationError('/environment/host', 'must be web, desktop, tui or cli')
  if (!MODES.has(String(env.mode))) throw new CertificationError('/environment/mode', 'must be native or enhanced')
  for (const key of ['arch', 'osBuild', 'node', 'abi', 'dshVersion', 'hostArtifact', 'backend']) requireString(env[key], `/environment/${key}`)
  if (env.host === 'tui') {
    if (!plainRecord(env.tui)) throw new CertificationError('/environment/tui', 'TUI records require exact npm artifact identity')
    const tui = requireExactKeys(env.tui, '/environment/tui', TUI_KEYS)
    for (const key of ['name', 'version', 'integrity', 'sourcePin']) requireString(tui[key], `/environment/tui/${key}`)
    requireDigest(tui.tarballSha256, '/environment/tui/tarballSha256')
    if (tui.name !== '@deepseek-harness-tui/dsh-tui') throw new CertificationError('/environment/tui/name', 'must be the exact TUI npm package')
    if (tui.version !== '0.20.2') throw new CertificationError('/environment/tui/version', 'must be exact 0.20.2')
    if (!SOURCE_MAPPINGS.has(String(tui.source))) throw new CertificationError('/environment/tui/source', 'must be verified or SOURCE_MAPPING_UNVERIFIED')
  } else if (Object.hasOwn(env, 'tui')) {
    throw new CertificationError('/environment/tui', 'only a TUI record may carry TUI identity')
  }
}

function validateBuild(value: unknown): void {
  const build = requireExactKeys(value, '/build', BUILD_KEYS)
  requireDigest(build.lockfileSha256, '/build/lockfileSha256')
  requireString(build.compiler, '/build/compiler')
  requireDigest(build.flagsDigest, '/build/flagsDigest')
  requireDigest(build.libDigest, '/build/libDigest')
  requireDigest(build.inputDigest, '/build/inputDigest')
}

function validateChecks(value: unknown): readonly CertificationCheck[] {
  if (!Array.isArray(value) || value.length === 0) throw new CertificationError('/checks', 'must be a non-empty array')
  const seen = new Set<string>()
  for (const [index, raw] of value.entries()) {
    const pointer = `/checks/${index}`
    const check = requireExactKeys(raw, pointer, ['id', 'kind', 'assertion', 'expected', 'actual', 'result'], ['denialCode', 'zeroSideEffect'])
    const id = requireString(check.id, `${pointer}/id`)
    if (seen.has(id)) throw new CertificationError(`${pointer}/id`, `duplicate check id ${id}`)
    seen.add(id)
    if (!KINDS.has(String(check.kind))) throw new CertificationError(`${pointer}/kind`, 'invalid check kind')
    requireString(check.assertion, `${pointer}/assertion`)
    if (typeof check.expected !== 'string' || typeof check.actual !== 'string') {
      throw new CertificationError(pointer, 'expected and actual must be strings')
    }
    if (!RESULTS.has(String(check.result))) throw new CertificationError(`${pointer}/result`, 'result must be pass, fail or not-run')
    if (check.denialCode !== undefined) requireString(check.denialCode, `${pointer}/denialCode`)
    if (check.zeroSideEffect !== undefined && typeof check.zeroSideEffect !== 'boolean') {
      throw new CertificationError(`${pointer}/zeroSideEffect`, 'must be a boolean')
    }
    if (check.kind === 'deny' && check.result === 'pass') {
      if (!text(check.denialCode)) throw new CertificationError(`${pointer}/denialCode`, 'passing deny checks require a fixed denial code')
      if (check.zeroSideEffect !== true) throw new CertificationError(`${pointer}/zeroSideEffect`, 'passing deny checks require zero-side-effect proof')
    }
  }
  return value as readonly CertificationCheck[]
}

function validateArchive(value: unknown): void {
  const archive = requireExactKeys(value, '/archive', ARCHIVE_KEYS)
  const path = requireString(archive.path, '/archive/path')
  if (path.startsWith('/') || path.includes('\\') || path.split('/').includes('..')) throw new CertificationError('/archive/path', 'must be a repository-relative safe path')
  if (!path.startsWith('.engineering/certification/runs/')) throw new CertificationError('/archive/path', 'must stay inside .engineering/certification/runs/')
  requireDigest(archive.sha256, '/archive/sha256')
  requirePositiveInteger(archive.bytes, '/archive/bytes')
}

function validateInputShape(input: unknown): CertificationRecordInput {
  if (!plainRecord(input)) throw new CertificationError('/', 'certification record must be an object')
  if (input.fixture !== undefined && input.fixture !== false) throw new CertificationError('/fixture', 'fixtures never count as certification evidence')
  const record = requireExactKeys(input, '/', INPUT_REQUIRED_KEYS, ['obligations', 'fixture'])
  if (record.schema !== CERTIFICATION_SCHEMA) throw new CertificationError('/schema', 'must be 1')
  if (typeof record.runId !== 'string' || !UUID_V4.test(record.runId)) throw new CertificationError('/runId', 'must be a UUID v4')
  if (typeof record.targetId !== 'string' || !TARGET.test(record.targetId)) throw new CertificationError('/targetId', 'must name a certification target')
  if (typeof record.caseId !== 'string' || !CASE_ID.test(record.caseId)) throw new CertificationError('/caseId', 'must name an acceptance case')
  if (Object.hasOwn(record, 'obligations') && (!Array.isArray(record.obligations) || !record.obligations.every(value => text(value)))) {
    throw new CertificationError('/obligations', 'must be an array of obligation ids')
  }
  if (!STATUSES.has(String(record.status))) throw new CertificationError('/status', 'must be PASS, FAIL, BLOCKED, NOT_RUN or UNVERIFIED')
  requireCommit(record.specCommit, '/specCommit')
  requireCommit(record.testedCommit, '/testedCommit')
  requireCommit(record.testedTree, '/testedTree')
  validateArtifact(record.artifact, record.testedCommit as string, record.testedTree as string)
  validateEnvironment(record.environment)
  validateBuild(record.build)
  const checks = validateChecks(record.checks)
  requireString(record.observation, '/observation')
  validateArchive(record.archive)
  if (typeof record.time !== 'string' || !Number.isFinite(Date.parse(record.time))) throw new CertificationError('/time', 'must be an ISO timestamp')
  if (!SOURCE_MAPPINGS.has(String(record.sourceMapping))) throw new CertificationError('/sourceMapping', 'must be verified or SOURCE_MAPPING_UNVERIFIED')
  if (record.sourceMapping === 'SOURCE_MAPPING_UNVERIFIED' && (record.environment as CertificationEnvironment).host !== 'tui') {
    throw new CertificationError('/sourceMapping', 'only TUI may carry an unverified source mapping')
  }
  const env = record.environment as CertificationEnvironment
  if (env.host === 'tui' && env.tui !== undefined && record.sourceMapping !== env.tui.source) {
    throw new CertificationError('/sourceMapping', 'must match the TUI identity source state')
  }
  if (record.status === 'PASS') {
    if (checks.some(check => check.result !== 'pass')) throw new CertificationError('/status', 'PASS requires every check to pass')
    const kinds = new Set(checks.map(check => check.kind))
    for (const required of ['allow', 'deny'] as const) {
      if (!kinds.has(required)) throw new CertificationError('/checks', `PASS requires at least one ${required} check`)
    }
  }
  if (record.status === 'NOT_RUN' || record.status === 'UNVERIFIED' || record.status === 'BLOCKED') {
    if (checks.some(check => check.result === 'pass')) throw new CertificationError('/status', `${record.status} cannot contain passing checks`)
  }
  return record as unknown as CertificationRecordInput
}

/** Validate and seal one immutable certification record. */
export function createCertificationRecord(input: unknown): CertificationRecord {
  const record = validateInputShape(input)
  const digest = certificationDigest(record)
  return Object.freeze({ ...record, digest }) as CertificationRecord
}

/** Recompute and compare the record digest without trusting the stored value. */
export function sealCertificationRecord(input: Omit<CertificationRecord, 'digest'> | CertificationRecord): CertificationRecord {
  if (!plainRecord(input)) throw new CertificationError('/', 'certification record must be an object')
  const { digest: _drop, ...unsigned } = input as CertificationRecord
  return createCertificationRecord(unsigned)
}

export type CertificationVerificationOptions = Readonly<{
  specCommit?: string
  testedCommit?: string
  testedTree?: string
  artifactName?: CertificationArtifactName
  artifactSha256?: string
  targetId?: string
  environment?: Partial<CertificationEnvironment>
}>

/** Verify shape, internal consistency and optional exact identity expectations. */
export function verifyCertificationRecord(record: unknown, options: CertificationVerificationOptions = {}): CertificationRecord {
  if (!plainRecord(record)) throw new CertificationError('/', 'certification record must be an object')
  if (!Object.hasOwn(record, 'digest')) throw new CertificationError('/digest', 'missing digest')
  const expectedDigest = requireDigest(record.digest, '/digest')
  const { digest: _drop, ...rest } = record
  const validated = createCertificationRecord(rest)
  if (certificationDigest(rest) !== expectedDigest || validated.digest !== expectedDigest) {
    throw new CertificationError('/digest', 'digest does not match the immutable record')
  }
  if (options.specCommit !== undefined && validated.specCommit !== options.specCommit) throw new CertificationError('/specCommit', 'does not match the expected spec commit')
  if (options.testedCommit !== undefined && validated.testedCommit !== options.testedCommit) throw new CertificationError('/testedCommit', 'does not match the expected tested commit')
  if (options.testedTree !== undefined && validated.testedTree !== options.testedTree) throw new CertificationError('/testedTree', 'does not match the expected tested tree')
  if (options.artifactName !== undefined && validated.artifact.name !== options.artifactName) throw new CertificationError('/artifact/name', 'does not match the expected artifact')
  if (options.artifactSha256 !== undefined && validated.artifact.tarballSha256 !== options.artifactSha256) throw new CertificationError('/artifact/tarballSha256', 'does not match the expected artifact digest')
  if (options.targetId !== undefined && validated.targetId !== options.targetId) throw new CertificationError('/targetId', 'does not match the expected target')
  if (options.environment !== undefined) {
    for (const [key, value] of Object.entries(options.environment)) {
      if (value !== undefined && (validated.environment as unknown as Record<string, unknown>)[key] !== value) {
        throw new CertificationError(`/environment/${key}`, 'does not match the expected environment')
      }
    }
  }
  return validated
}

export type CertificationTarget = Readonly<{
  id: string
  host: CertificationHost
  platform: CertificationPlatform
  dshVersion: string
  artifact: string
  modes: readonly CertificationMode[]
  backends: readonly string[]
}>

function recordMatchesTarget(record: CertificationRecord, target: CertificationTarget): boolean {
  if (record.targetId !== target.id) return false
  if (record.environment.host !== target.host) return false
  if (record.environment.platform !== target.platform) return false
  if (!target.modes.includes(record.environment.mode)) return false
  if (!target.backends.includes(record.environment.backend)) return false
  const normalized = target.dshVersion.startsWith('tui-') ? target.dshVersion.slice(4) : target.dshVersion.slice(4)
  if (record.environment.dshVersion !== normalized) return false
  return target.dshVersion.startsWith('tui-') ? record.environment.host === 'tui' : record.environment.host !== 'tui'
}

/**
 * Assess exact target coverage. Only an intact PASS record for the exact
 * target axes counts; partial, unverified, source-unmapped or failing records
 * never produce a sealed support claim.
 */
export function assessCertificationCoverage(
  records: readonly unknown[],
  targets: readonly CertificationTarget[],
): readonly CertificationVerdict[] {
  const verified: CertificationRecord[] = []
  for (const record of records) verified.push(verifyCertificationRecord(record))
  const seen = new Set<string>()
  for (const record of verified) {
    if (seen.has(record.runId)) throw new CertificationError('/runId', `duplicate certification run ${record.runId}`)
    seen.add(record.runId)
  }
  return targets.map(target => {
    const candidates = verified.filter(record => recordMatchesTarget(record, target))
    const pass = candidates.find(record => record.status === 'PASS'
      && record.sourceMapping === 'verified')
    if (pass !== undefined) {
      return {
        targetId: target.id,
        status: 'PASS',
        certified: true,
        recordRunId: pass.runId,
      }
    }
    const best = candidates.find(record => record.status === 'PASS' && record.sourceMapping === 'SOURCE_MAPPING_UNVERIFIED')
    if (best !== undefined) {
      return {
        targetId: target.id,
        status: 'PASS',
        certified: false,
        recordRunId: best.runId,
        reason: 'SOURCE_MAPPING_UNVERIFIED',
      }
    }
    const blocked = candidates.find(record => record.status === 'BLOCKED' || record.status === 'UNVERIFIED')
    if (blocked !== undefined) {
      return {
        targetId: target.id,
        status: blocked.status,
        certified: false,
        recordRunId: blocked.runId,
        reason: 'explicitly not certified',
      }
    }
    const failed = candidates.find(record => record.status === 'FAIL')
    if (failed !== undefined) {
      return { targetId: target.id, status: 'FAIL', certified: false, recordRunId: failed.runId }
    }
    return { targetId: target.id, status: 'NOT_RUN', certified: false, reason: 'no exact certification evidence' }
  })
}
