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
    sourceCommit?: string
    sourceRef?: string
    repository?: string
    provenanceDigest?: string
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
  /** Capability ids this exact host check proves, when it is a capability attestation. */
  capabilities?: readonly string[]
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
  required?: number
  covered?: number
  missing?: readonly string[]
  conflicts?: readonly string[]
}>

export type CertificationCoverageRequirement = Readonly<{
  targetId: string
  caseId?: string
  version?: string
  obligations?: readonly string[]
  mode?: CertificationMode
  artifactName?: CertificationArtifactName
  backend?: string
}>

export type CertificationCoverageOptions = Readonly<{
  requirements?: readonly CertificationCoverageRequirement[]
  supportMatrix?: readonly string[]
  artifactManifest?: unknown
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
const EXACT_VERSION = /^[0-9]+(?:\.[0-9]+)*(?:[-+][0-9A-Za-z.+-]+)?$/u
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
const TUI_PROVENANCE_KEYS = ['sourceCommit', 'sourceRef', 'repository', 'provenanceDigest']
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
    const tui = requireExactKeys(env.tui, '/environment/tui', TUI_KEYS, TUI_PROVENANCE_KEYS)
    for (const key of ['name', 'version', 'integrity', 'sourcePin']) requireString(tui[key], `/environment/tui/${key}`)
    requireDigest(tui.tarballSha256, '/environment/tui/tarballSha256')
    if (tui.name !== '@deepseek-harness-tui/dsh-tui') throw new CertificationError('/environment/tui/name', 'must be the exact TUI npm package')
    if (tui.version !== '0.20.2') throw new CertificationError('/environment/tui/version', 'must be exact 0.20.2')
    if (tui.source !== 'SOURCE_MAPPING_UNVERIFIED' && tui.source !== 'verified') {
      throw new CertificationError('/environment/tui/source', 'must be SOURCE_MAPPING_UNVERIFIED or verified')
    }
    if (tui.source === 'verified') {
      if (tui.sourceCommit !== '55b33aea793f34e3cab48a5579f3e7595031e72e') {
        throw new CertificationError('/environment/tui/sourceCommit', 'must be the exact npm-published release commit')
      }
      if (tui.sourceRef !== 'refs/tags/v0.20.2') {
        throw new CertificationError('/environment/tui/sourceRef', 'must be refs/tags/v0.20.2')
      }
      if (tui.repository !== 'https://github.com/ccch1mneyyy/dsh-TUI') {
        throw new CertificationError('/environment/tui/repository', 'must be the exact npm provenance repository')
      }
      if (typeof tui.provenanceDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(tui.provenanceDigest)) {
        throw new CertificationError('/environment/tui/provenanceDigest', 'must be a sha256 digest')
      }
    } else {
      for (const key of TUI_PROVENANCE_KEYS) {
        if (Object.hasOwn(tui, key)) throw new CertificationError(`/environment/tui/${key}`, 'provenance fields require verified source')
      }
    }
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
    const check = requireExactKeys(raw, pointer, ['id', 'kind', 'assertion', 'expected', 'actual', 'result'], ['denialCode', 'zeroSideEffect', 'capabilities'])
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
    if (check.capabilities !== undefined) {
      if (!Array.isArray(check.capabilities) || check.capabilities.length === 0
        || check.capabilities.some(value => typeof value !== 'string' || !/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/u.test(value))) {
        throw new CertificationError(`${pointer}/capabilities`, 'must be a non-empty array of capability ids')
      }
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
  if (env.host === 'tui') {
    if (record.sourceMapping !== env.tui?.source) {
      throw new CertificationError('/sourceMapping', 'must match the TUI identity source state')
    }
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

/** Normalize DSH/TUI version tokens for exact comparison; never slices support-matrix. */
export function normalizeCertificationVersion(value: string): string {
  if (typeof value !== 'string') return ''
  let normalized = value.trim()
  if (normalized === 'support-matrix') return normalized
  while (normalized.startsWith('tui:')) normalized = normalized.slice(4)
  if (normalized.startsWith('tui-')) return normalized.slice(4)
  if (normalized.startsWith('dsh-')) return normalized.slice(4)
  return normalized
}

export function certificationRequirementKey(requirement: CertificationCoverageRequirement): string {
  const obligations = [...new Set(requirement.obligations ?? [])].sort()
  return JSON.stringify({
    targetId: requirement.targetId,
    caseId: requirement.caseId ?? null,
    version: requirement.version === undefined ? null : normalizeCertificationVersion(requirement.version),
    obligations,
    mode: requirement.mode ?? null,
    artifactName: requirement.artifactName ?? null,
    backend: requirement.backend ?? null,
  })
}

function isExactVersion(value: string): boolean {
  return value !== 'support-matrix' && EXACT_VERSION.test(value)
}

function artifactManifestEntries(artifactManifest: unknown): readonly Record<string, unknown>[] | undefined {
  const raw = Array.isArray(artifactManifest)
    ? artifactManifest
    : plainRecord(artifactManifest)
      ? artifactManifest.artifacts ?? artifactManifest.packages ?? artifactManifest.outputs
      : undefined
  if (raw === undefined) return undefined
  const candidates = Array.isArray(raw)
    ? raw
    : plainRecord(raw)
      ? Object.entries(raw).map(([name, item]) => plainRecord(item) && typeof item.name !== 'string' ? { ...item, name } : item)
      : undefined
  if (!Array.isArray(candidates)) return undefined
  return candidates.filter(plainRecord)
}

function recordMatchesArtifactManifest(record: CertificationRecord, artifactManifest: unknown): boolean {
  if (artifactManifest === undefined) return true
  const entries = artifactManifestEntries(artifactManifest)
  if (entries === undefined) return false
  const entry = entries.find(item => item.name === record.artifact.name)
  if (entry === undefined) return false
  const version = entry.version
  if (typeof version !== 'string' || version.trim() === '' || version === 'undefined' || version !== record.artifact.version) return false
  const digest = entry.tarballSha256 ?? entry.sha256
  if (typeof digest !== 'string' || digest !== record.artifact.tarballSha256) return false
  const rawBytes = entry.bytes ?? entry.size
  if (rawBytes !== undefined) {
    const bytes = Number(rawBytes)
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes !== record.artifact.bytes) return false
  }
  return true
}

function targetVersionMatches(record: CertificationRecord, target: CertificationTarget, supportMatrix: readonly string[] | undefined): boolean {
  const envVersion = normalizeCertificationVersion(record.environment.dshVersion)
  if (target.dshVersion === 'support-matrix') {
    if (!isExactVersion(envVersion)) return false
    if (supportMatrix !== undefined) {
      return supportMatrix.some(value => normalizeCertificationVersion(value) === envVersion)
    }
    return true
  }
  if (target.dshVersion.startsWith('tui-')) {
    const expected = normalizeCertificationVersion(target.dshVersion)
    if (record.environment.host !== 'tui') return false
    if (record.environment.tui === undefined) return false
    if (record.environment.tui.name !== '@deepseek-harness-tui/dsh-tui') return false
    if (normalizeCertificationVersion(record.environment.tui.version) !== expected) return false
    return envVersion === expected
  }
  return envVersion === normalizeCertificationVersion(target.dshVersion)
}

function recordMatchesTarget(
  record: CertificationRecord,
  target: CertificationTarget,
  options: Readonly<{ supportMatrix?: readonly string[]; artifactManifest?: unknown }> = {},
): boolean {
  if (record.targetId !== target.id) return false
  if (record.environment.host !== target.host) return false
  if (record.environment.platform !== target.platform) return false
  if (record.environment.hostArtifact !== target.artifact) return false
  if (!target.modes.includes(record.environment.mode)) return false
  if (!target.backends.includes(record.environment.backend)) return false
  if (!targetVersionMatches(record, target, options.supportMatrix)) return false
  if (!recordMatchesArtifactManifest(record, options.artifactManifest)) return false
  return true
}

type NormalizedRequirement = Readonly<{
  requirement: CertificationCoverageRequirement
  key: string
}>

function normalizeRequirement(raw: unknown, index: number): NormalizedRequirement {
  const pointer = `/requirements/${index}`
  if (!plainRecord(raw)) throw new CertificationError(pointer, 'must be an object')
  const allowed = new Set(['targetId', 'caseId', 'version', 'obligations', 'mode', 'artifactName', 'backend'])
  for (const key of Object.keys(raw)) if (!allowed.has(key)) throw new CertificationError(`${pointer}/${key}`, 'unknown field')
  const targetId = requireString(raw.targetId, `${pointer}/targetId`)
  let caseId: string | undefined
  if (raw.caseId !== undefined) {
    if (typeof raw.caseId !== 'string' || !CASE_ID.test(raw.caseId)) throw new CertificationError(`${pointer}/caseId`, 'must name an acceptance case')
    caseId = raw.caseId
  }
  let version: string | undefined
  if (raw.version !== undefined) version = requireString(raw.version, `${pointer}/version`)
  let obligations: readonly string[] | undefined
  if (raw.obligations !== undefined) {
    if (!Array.isArray(raw.obligations) || !raw.obligations.every(value => text(value))) {
      throw new CertificationError(`${pointer}/obligations`, 'must be an array of obligation ids')
    }
    obligations = [...new Set(raw.obligations as string[])].sort()
  }
  let mode: CertificationMode | undefined
  if (raw.mode !== undefined) {
    if (!MODES.has(String(raw.mode))) throw new CertificationError(`${pointer}/mode`, 'must be native or enhanced')
    mode = raw.mode as CertificationMode
  }
  let artifactName: CertificationArtifactName | undefined
  if (raw.artifactName !== undefined) {
    if (!ARTIFACT_NAMES.has(String(raw.artifactName))) throw new CertificationError(`${pointer}/artifactName`, 'must be one of the two frozen artifact names')
    artifactName = raw.artifactName as CertificationArtifactName
  }
  let backend: string | undefined
  if (raw.backend !== undefined) backend = requireString(raw.backend, `${pointer}/backend`)
  const requirement: CertificationCoverageRequirement = {
    targetId,
    ...(caseId === undefined ? {} : { caseId }),
    ...(version === undefined ? {} : { version }),
    ...(obligations === undefined ? {} : { obligations }),
    ...(mode === undefined ? {} : { mode }),
    ...(artifactName === undefined ? {} : { artifactName }),
    ...(backend === undefined ? {} : { backend }),
  }
  return { requirement, key: certificationRequirementKey(requirement) }
}

function normalizeRequirements(requirements: readonly unknown[]): readonly NormalizedRequirement[] {
  const byKey = new Map<string, NormalizedRequirement>()
  let index = 0
  for (const raw of requirements) {
    const normalized = normalizeRequirement(raw, index)
    index += 1
    if (!byKey.has(normalized.key)) byKey.set(normalized.key, normalized)
  }
  return [...byKey.values()].sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
}

function recordMatchesRequirement(
  record: CertificationRecord,
  normalized: NormalizedRequirement,
  target: CertificationTarget,
  supportMatrix: readonly string[] | undefined,
): boolean {
  const requirement = normalized.requirement
  if (requirement.caseId !== undefined && record.caseId !== requirement.caseId) return false
  if (requirement.mode !== undefined && record.environment.mode !== requirement.mode) return false
  if (requirement.artifactName !== undefined && record.artifact.name !== requirement.artifactName) return false
  if (requirement.backend !== undefined && record.environment.backend !== requirement.backend) return false
  if (requirement.obligations !== undefined && requirement.obligations.length > 0) {
    const present = new Set(record.obligations ?? [])
    if (!requirement.obligations.every(obligation => present.has(obligation))) return false
  }
  if (requirement.version !== undefined) {
    const expected = normalizeCertificationVersion(requirement.version)
    if (expected === 'support-matrix' || !isExactVersion(expected)) return false
    const actual = normalizeCertificationVersion(record.environment.dshVersion)
    if (expected !== actual) return false
    if (target.dshVersion === 'support-matrix' && supportMatrix !== undefined
      && !supportMatrix.some(value => normalizeCertificationVersion(value) === actual)) return false
  }
  return true
}

function artifactIdentityKey(record: CertificationRecord): string {
  const artifact = record.artifact
  return [artifact.name, artifact.version, artifact.tarballSha256, String(artifact.bytes), artifact.coreDigest, artifact.packageDigest].join('|')
}

function hasArtifactIdentityConflict(passes: readonly CertificationRecord[]): boolean {
  const byName = new Map<string, string>()
  for (const record of passes) {
    const identity = artifactIdentityKey(record)
    const previous = byName.get(record.artifact.name)
    if (previous !== undefined && previous !== identity) return true
    byName.set(record.artifact.name, identity)
  }
  return false
}

function legacyVerdict(
  target: CertificationTarget,
  candidates: readonly CertificationRecord[],
): CertificationVerdict {
  const pass = candidates.find(record => record.status === 'PASS' && record.sourceMapping === 'verified')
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
}

function strictVerdict(
  target: CertificationTarget,
  input: Readonly<{
    status: CertificationStatus
    certified: boolean
    recordRunId?: string
    reason?: string
    required: number
    covered: number
    missing: readonly string[]
    conflicts: readonly string[]
  }>,
): CertificationVerdict {
  return {
    targetId: target.id,
    status: input.status,
    certified: input.certified,
    ...(input.recordRunId === undefined ? {} : { recordRunId: input.recordRunId }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    required: input.required,
    covered: input.covered,
    missing: input.missing,
    conflicts: input.conflicts,
  }
}

/**
 * Assess exact target coverage. Without requirements this preserves the legacy
 * per-target verdict shape. With requirements every slot must be covered by a
 * verified PASS record for the exact target axes; conflicting, stale-artifact,
 * failing, missing or source-unmapped evidence never seals a claim.
 */
export function assessCertificationCoverage(
  records: readonly unknown[],
  targets: readonly CertificationTarget[],
  options: CertificationCoverageOptions = {},
): readonly CertificationVerdict[] {
  const verified: CertificationRecord[] = []
  for (const record of records) verified.push(verifyCertificationRecord(record))
  const seen = new Set<string>()
  for (const record of verified) {
    if (seen.has(record.runId)) throw new CertificationError('/runId', `duplicate certification run ${record.runId}`)
    seen.add(record.runId)
  }
  const supportMatrix = options.supportMatrix?.map(value => normalizeCertificationVersion(value))
  const matchOptions = {
    ...(supportMatrix === undefined ? {} : { supportMatrix }),
    ...(options.artifactManifest === undefined ? {} : { artifactManifest: options.artifactManifest }),
  }
  if (options.requirements === undefined) {
    return targets.map(target => legacyVerdict(
      target,
      verified.filter(record => recordMatchesTarget(record, target, matchOptions)),
    ))
  }
  const requirements = normalizeRequirements(options.requirements)
  return targets.map(target => {
    const slots = requirements.filter(slot => slot.requirement.targetId === target.id)
    if (slots.length === 0) {
      return strictVerdict(target, {
        status: 'NOT_RUN',
        certified: false,
        reason: 'no certification requirements defined for target',
        required: 0,
        covered: 0,
        missing: [],
        conflicts: [],
      })
    }
    const missing: string[] = []
    const conflicts: string[] = []
    let covered = 0
    let verifiedCovered = 0
    let hasFail = false
    let hasBlocked = false
    let hasUnverified = false
    let recordRunId: string | undefined
    for (const slot of slots) {
      const matched = verified.filter(record => recordMatchesTarget(record, target, matchOptions)
        && recordMatchesRequirement(record, slot, target, supportMatrix))
      const passes = matched.filter(record => record.status === 'PASS')
      const fails = matched.filter(record => record.status === 'FAIL')
      if (passes.length > 0 && fails.length > 0) conflicts.push(slot.key)
      if (hasArtifactIdentityConflict(passes)) conflicts.push(`${slot.key}:artifact-identity`)
      if (passes.length === 0) {
        missing.push(slot.key)
        if (fails.length > 0) hasFail = true
        if (matched.some(record => record.status === 'BLOCKED')) hasBlocked = true
        if (matched.some(record => record.status === 'UNVERIFIED')) hasUnverified = true
        continue
      }
      covered += 1
      const verifiedPass = passes.find(record => record.sourceMapping === 'verified')
      const unverifiedPass = passes.find(record => record.sourceMapping === 'SOURCE_MAPPING_UNVERIFIED')
      if (verifiedPass !== undefined) {
        verifiedCovered += 1
        if (recordRunId === undefined) recordRunId = verifiedPass.runId
      } else if (unverifiedPass !== undefined) {
        if (recordRunId === undefined) recordRunId = unverifiedPass.runId
      }
    }
    if (conflicts.length > 0) {
      return strictVerdict(target, {
        status: 'FAIL',
        certified: false,
        ...(recordRunId === undefined ? {} : { recordRunId }),
        reason: 'conflicting certification evidence',
        required: slots.length,
        covered,
        missing,
        conflicts,
      })
    }
    if (missing.length > 0) {
      if (hasFail) {
        return strictVerdict(target, {
          status: 'FAIL',
          certified: false,
          ...(recordRunId === undefined ? {} : { recordRunId }),
          reason: 'incomplete or failing certification evidence',
          required: slots.length,
          covered,
          missing,
          conflicts,
        })
      }
      if (hasBlocked || hasUnverified) {
        return strictVerdict(target, {
          status: hasBlocked ? 'BLOCKED' : 'UNVERIFIED',
          certified: false,
          ...(recordRunId === undefined ? {} : { recordRunId }),
          reason: 'explicitly not certified',
          required: slots.length,
          covered,
          missing,
          conflicts,
        })
      }
      return strictVerdict(target, {
        status: 'NOT_RUN',
        certified: false,
        ...(recordRunId === undefined ? {} : { recordRunId }),
        reason: 'missing certification requirements',
        required: slots.length,
        covered,
        missing,
        conflicts,
      })
    }
    if (verifiedCovered === slots.length) {
      return strictVerdict(target, {
        status: 'PASS',
        certified: true,
        ...(recordRunId === undefined ? {} : { recordRunId }),
        required: slots.length,
        covered,
        missing: [],
        conflicts: [],
      })
    }
    return strictVerdict(target, {
      status: 'PASS',
      certified: false,
      ...(recordRunId === undefined ? {} : { recordRunId }),
      reason: 'SOURCE_MAPPING_UNVERIFIED',
      required: slots.length,
      covered,
      missing: [],
      conflicts: [],
    })
  })
}
