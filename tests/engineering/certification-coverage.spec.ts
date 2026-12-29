import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { release, tmpdir, type as osType } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CERTIFICATION_ARTIFACTS,
  assessCertificationCoverage,
  createCertificationRecord,
  normalizeCertificationVersion,
  type CertificationCheck,
  type CertificationCoverageRequirement,
  type CertificationRecordInput,
  type CertificationTarget,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { installFixtureToolchain, stageFixture } from '../support/certification-artifact.ts'
import { buildCertificationRequirements } from '../../scripts/lib/certification-requirements.mjs'
import {
  certificationFlagsDigest,
  checkCertificationRegistry,
  recordArtifactMatchesManifest,
  normalizeDualManifest,
  persistCertificationRecord,
  readValidatedCertificationRecords,
} from '../../scripts/lib/certification.mjs'

const COMMIT = '1'.repeat(40)
const TREE = '2'.repeat(40)
const HASH = (char: string) => char.repeat(64)
const RUN_ID = '00000000-0000-4000-8000-000000000001'
const RUN_ID_2 = '00000000-0000-4000-8000-000000000002'
const RUN_ID_3 = '00000000-0000-4000-8000-000000000003'
const RUN_ID_4 = '00000000-0000-4000-8000-000000000004'
const REPO_ROOT = resolve(import.meta.dirname, '../..')
const EVENT_TIME = '2026-12-21T00:00:00.000Z'
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const checks: CertificationCheck[] = [
  {
    id: 'allow-write',
    kind: 'allow',
    assertion: 'writes inside the granted root succeed',
    expected: 'allowed',
    actual: 'allowed',
    result: 'pass',
  },
  {
    id: 'deny-outside',
    kind: 'deny',
    assertion: 'writes outside every root fail with the fixed code',
    expected: 'sandbox-denied',
    actual: 'sandbox-denied',
    result: 'pass',
    denialCode: 'sandbox-denied',
    zeroSideEffect: true,
  },
]

const target: CertificationTarget = {
  id: 'CT-web-darwin-rc5',
  host: 'web',
  platform: 'darwin',
  dshVersion: 'dsh-0.2.2-rc.5',
  artifact: 'dsh',
  modes: ['native', 'enhanced'],
  backends: ['seatbelt', 'sqlite-wal'],
}

function input(overrides: Partial<CertificationRecordInput> = {}): CertificationRecordInput {
  return {
    schema: 1,
    runId: RUN_ID,
    targetId: 'CT-web-darwin-rc5',
    caseId: 'ACC-HOST-010',
    status: 'PASS',
    specCommit: COMMIT,
    testedCommit: COMMIT,
    testedTree: TREE,
    artifact: {
      name: CERTIFICATION_ARTIFACTS[0],
      version: '0.1.26',
      tarballSha256: HASH('a'),
      bytes: 4096,
      sourceCommit: COMMIT,
      sourceTree: TREE,
      coreDigest: HASH('b'),
      packageDigest: HASH('c'),
    },
    environment: {
      platform: 'darwin',
      arch: 'arm64',
      osBuild: '24.6.0',
      node: '24.22.3',
      abi: '137',
      host: 'web',
      mode: 'native',
      dshVersion: '0.2.2-rc.5',
      hostArtifact: 'dsh',
      backend: 'seatbelt',
    },
    build: {
      lockfileSha256: HASH('d'),
      compiler: 'typescript@6.0.3',
      flagsDigest: HASH('e'),
      libDigest: HASH('f'),
      inputDigest: HASH('0'),
    },
    checks,
    observation: 'real Web Host served the injected client bundle and wrote only inside the granted root',
    archive: {
      path: `.engineering/certification/runs/${RUN_ID}.jsonl`,
      sha256: HASH('9'),
      bytes: 512,
    },
    time: EVENT_TIME,
    sourceMapping: 'verified',
    ...overrides,
  }
}

function strictRequirements(overrides: Partial<CertificationCoverageRequirement> = {}): CertificationCoverageRequirement[] {
  return [
    { targetId: target.id, caseId: 'ACC-HOST-010', version: '0.2.2-rc.5', obligations: ['VOR-08'], ...overrides },
    { targetId: target.id, mode: 'native' },
    { targetId: target.id, artifactName: CERTIFICATION_ARTIFACTS[0] },
    { targetId: target.id, backend: 'seatbelt' },
  ]
}

function git(root: string, args: string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

function scratchRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'certification-core-'))
  roots.push(root)
  writeFileSync(join(root, '.gitignore'), '/.engineering/\n/node_modules/\n')
  installFixtureToolchain(root)
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '0.1.26' })}\n`)
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'fixture@example.invalid'])
  git(root, ['config', 'user.name', 'Fixture'])
  git(root, ['add', '-A'])
  git(root, ['commit', '-q', '-m', 'initial'])
  return root
}

const localTarget = { ...target, id: `CT-web-${process.platform}-rc5`, platform: process.platform }
const localRequirements = () => strictRequirements().map(item => ({ ...item, targetId: localTarget.id }))
const localEnvironment = () => ({
  ...input().environment, platform: process.platform, arch: process.arch, osBuild: osType() + ' ' + release(),
  node: process.versions.node, abi: process.versions.modules,
})

function manifestFixture(root: string) {
  const archives = CERTIFICATION_ARTIFACTS.map(name => Buffer.from(name))
  const { raw, directory } = stageFixture(root, CERTIFICATION_ARTIFACTS.map((name, i) => ({
    name, version: '0.1.26', tarball: i ? 'alias.tgz' : 'scoped.tgz',
    bytes: archives[i]!.length, sha256: createHash('sha256').update(archives[i]!).digest('hex'),
  })), archives)
  return normalizeDualManifest(directory, raw)
}

type ManifestFixture = ReturnType<typeof manifestFixture>

function persistFixture(root: string, manifest: ManifestFixture, overrides: Record<string, unknown> = {}) {
  return persistCertificationRecord({
    root,
    manifest,
    input: { runId: RUN_ID, time: EVENT_TIME },
    status: 'PASS',
    targetId: localTarget.id,
    caseId: 'ACC-HOST-010',
    obligations: ['VOR-08'],
    environment: localEnvironment(),
    checks,
    observation: input().observation,
    archiveLines: [{
      observer: 'test-observer',
      time: EVENT_TIME,
      kind: 'allow',
      expect: 'allowed',
      actual: 'allowed',
      result: 'pass',
      output: 'redacted',
    }],
    ...overrides,
  })
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`
}

describe('certification strict coverage', () => {
  it('matches support-matrix only through exact versions and never the literal marker', () => {
    const supportTarget: CertificationTarget = {
      id: 'CT-web-linux-supportmatrix',
      host: 'web',
      platform: 'linux',
      dshVersion: 'support-matrix',
      artifact: 'dsh',
      modes: ['native'],
      backends: ['bwrap'],
    }
    const supportInput = (version: string) => createCertificationRecord(input({
      targetId: supportTarget.id,
      environment: {
        ...input().environment,
        platform: 'linux',
        host: 'web',
        hostArtifact: 'dsh',
        backend: 'bwrap',
        mode: 'native',
        dshVersion: version,
      },
    }))
    expect(normalizeCertificationVersion('dsh-0.2.2-rc.5')).toBe('0.2.2-rc.5')
    expect(normalizeCertificationVersion('tui-0.20.2')).toBe('0.20.2')
    expect(normalizeCertificationVersion('tui:tui-0.20.2')).toBe('0.20.2')
    expect(normalizeCertificationVersion('support-matrix')).toBe('support-matrix')
    const inMatrix = assessCertificationCoverage([supportInput('0.2.2-rc.5')], [supportTarget], {
      supportMatrix: ['0.2.2-rc.5', '0.1.5-rc.2'],
    })
    expect(inMatrix).toEqual([{
      targetId: supportTarget.id,
      status: 'PASS',
      certified: true,
      recordRunId: RUN_ID,
    }])
    expect(assessCertificationCoverage([supportInput('0.2.2-rc.5')], [supportTarget], {
      supportMatrix: ['0.1.5-rc.2'],
    })[0]?.status).toBe('NOT_RUN')
    expect(assessCertificationCoverage([supportInput('0.2.2-rc.5')], [supportTarget])[0]?.status).toBe('PASS')
    expect(assessCertificationCoverage([supportInput('support-matrix')], [supportTarget])[0]?.status).toBe('NOT_RUN')
    expect(assessCertificationCoverage([supportInput('rt-matrix')], [supportTarget])[0]?.status).toBe('NOT_RUN')
    const literalRequirement = assessCertificationCoverage([supportInput('0.2.2-rc.5')], [supportTarget], {
      requirements: [{ targetId: supportTarget.id, version: 'support-matrix' }],
      supportMatrix: ['0.2.2-rc.5'],
    })[0]
    expect(literalRequirement?.status).toBe('NOT_RUN')
    expect(literalRequirement?.missing).toHaveLength(1)
  })

  it('keeps TUI exact-version identity unverified under strict requirements', () => {
    const tuiTarget: CertificationTarget = {
      id: 'CT-tui-darwin-0202',
      host: 'tui',
      platform: 'darwin',
      dshVersion: 'tui-0.20.2',
      artifact: 'tui-npm',
      modes: ['native'],
      backends: ['seatbelt'],
    }
    const tuiRecord = createCertificationRecord(input({
      runId: '00000000-0000-4000-8000-000000000020',
      targetId: tuiTarget.id,
      caseId: 'ACC-HOST-007',
      obligations: ['VOR-09'],
      environment: {
        ...input().environment,
        host: 'tui',
        dshVersion: '0.20.2',
        hostArtifact: 'tui-npm',
        backend: 'seatbelt',
        tui: {
          name: '@deepseek-harness-tui/dsh-tui',
          version: '0.20.2',
          tarballSha256: HASH('8'),
          integrity: 'sha512-exact',
          sourcePin: 'cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0',
          source: 'SOURCE_MAPPING_UNVERIFIED',
        },
      },
      sourceMapping: 'SOURCE_MAPPING_UNVERIFIED',
    }))
    const requirements: CertificationCoverageRequirement[] = [
      { targetId: tuiTarget.id, caseId: 'ACC-HOST-007', version: 'tui-0.20.2', obligations: ['VOR-09'] },
      { targetId: tuiTarget.id, mode: 'native' },
      { targetId: tuiTarget.id, artifactName: CERTIFICATION_ARTIFACTS[0] },
      { targetId: tuiTarget.id, backend: 'seatbelt' },
    ]
    const verdicts = assessCertificationCoverage([tuiRecord], [tuiTarget], { requirements })
    expect(verdicts).toEqual([{
      targetId: tuiTarget.id,
      status: 'PASS',
      certified: false,
      recordRunId: tuiRecord.runId,
      reason: 'SOURCE_MAPPING_UNVERIFIED',
      required: 4,
      covered: 4,
      missing: [],
      conflicts: [],
    }])
    expect(assessCertificationCoverage([tuiRecord], [{ ...tuiTarget, dshVersion: 'tui-0.20.1' }])[0]?.status).toBe('NOT_RUN')
  })

  it('checks plugin artifact identity against the supplied manifest and rejects mismatches', () => {
    const record = createCertificationRecord(input())
    const matching = {
      artifacts: [{
        name: CERTIFICATION_ARTIFACTS[0],
        version: '0.1.26',
        tarballSha256: HASH('a'),
        bytes: 4096,
      }],
    }
    expect(assessCertificationCoverage([record], [target], { artifactManifest: matching })[0]?.certified).toBe(true)
    const wrongHash = {
      artifacts: [{ ...matching.artifacts[0], tarballSha256: HASH('e') }],
    }
    expect(assessCertificationCoverage([record], [target], { artifactManifest: wrongHash })[0]?.status).toBe('NOT_RUN')
    const wrongVersion = {
      artifacts: [{ ...matching.artifacts[0], version: '0.1.27' }],
    }
    expect(assessCertificationCoverage([record], [target], { artifactManifest: wrongVersion })[0]?.status).toBe('NOT_RUN')
  })

  it('requires exact case, version, obligations, mode, artifact name and backend slots', () => {
    const record = createCertificationRecord(input({ obligations: ['VOR-08'] }))
    const covered = assessCertificationCoverage([record], [target], { requirements: strictRequirements() })
    expect(covered).toEqual([{
      targetId: target.id,
      status: 'PASS',
      certified: true,
      recordRunId: RUN_ID,
      required: 4,
      covered: 4,
      missing: [],
      conflicts: [],
    }])
    const checkMissing = (
      requirements: CertificationCoverageRequirement[],
      recordOverrides: Partial<CertificationRecordInput> = { obligations: ['VOR-08'] },
      fragment: string,
    ) => {
      const verdict = assessCertificationCoverage(
        [createCertificationRecord(input(recordOverrides))],
        [target],
        { requirements },
      )[0]
      expect(verdict?.status).toBe('NOT_RUN')
      expect(verdict?.certified).toBe(false)
      expect(verdict?.covered).toBe(3)
      expect(verdict?.missing).toHaveLength(1)
      expect(verdict?.missing?.[0]).toContain(fragment)
    }
    checkMissing(strictRequirements(), {}, 'ACC-HOST-010')
    checkMissing([
      { ...strictRequirements()[0]!, caseId: 'ACC-HOST-011' },
      ...strictRequirements().slice(1),
    ], { obligations: ['VOR-08'] }, 'ACC-HOST-011')
    checkMissing([
      strictRequirements()[0]!,
      { targetId: target.id, mode: 'enhanced' },
      ...strictRequirements().slice(2),
    ], { obligations: ['VOR-08'] }, '"mode":"enhanced"')
    checkMissing([
      ...strictRequirements().slice(0, 2),
      { targetId: target.id, artifactName: CERTIFICATION_ARTIFACTS[1] },
      strictRequirements()[3]!,
    ], { obligations: ['VOR-08'] }, CERTIFICATION_ARTIFACTS[1])
    checkMissing([
      ...strictRequirements().slice(0, 3),
      { targetId: target.id, backend: 'sqlite-wal' },
    ], { obligations: ['VOR-08'] }, '"backend":"sqlite-wal"')
    const wrongHostArtifact = createCertificationRecord(input({
      obligations: ['VOR-08'],
      environment: { ...input().environment, hostArtifact: 'dsh-electron' },
    }))
    const wrong = assessCertificationCoverage([wrongHostArtifact], [target], { requirements: strictRequirements() })[0]
    expect(wrong?.status).toBe('NOT_RUN')
    expect(wrong?.covered).toBe(0)
  })

  it('reports PASS plus FAIL evidence as a conflict and never certifies it', () => {
    const pass = createCertificationRecord(input())
    const fail = createCertificationRecord(input({
      runId: RUN_ID_2,
      status: 'FAIL',
      checks: [{ ...checks[0]!, result: 'fail' }],
    }))
    const verdict = assessCertificationCoverage([pass, fail], [target], {
      requirements: [{ targetId: target.id, mode: 'native' }],
    })[0]
    expect(verdict).toMatchObject({
      targetId: target.id,
      status: 'FAIL',
      certified: false,
      required: 1,
      covered: 1,
      missing: [],
    })
    expect(verdict?.conflicts?.length).toBe(1)
  })

  it('reports different artifact hashes for the same slot as a conflict', () => {
    const first = createCertificationRecord(input({ runId: RUN_ID_3 }))
    const second = createCertificationRecord(input({
      runId: RUN_ID_4,
      artifact: { ...input().artifact, tarballSha256: HASH('e') },
    }))
    const verdict = assessCertificationCoverage([first, second], [target], {
      requirements: [{ targetId: target.id, mode: 'native' }],
    })[0]
    expect(verdict?.status).toBe('FAIL')
    expect(verdict?.certified).toBe(false)
    expect(verdict?.conflicts?.some(conflict => conflict.endsWith(':artifact-identity'))).toBe(true)
  })
})

describe('certification requirements builder', () => {
  it('expands exact target, version, obligation, mode, artifact and backend slots deterministically', () => {
    const built = buildCertificationRequirements(REPO_ROOT)
    expect(built.errors).toEqual([])
    expect(built.targets).toHaveLength(19)
    expect(built.supportMatrix).toHaveLength(29)
    expect(built.requirements.length).toBeGreaterThan(0)
    const tuiRequirements = built.requirements.filter((requirement: CertificationCoverageRequirement) =>
      requirement.targetId.startsWith('CT-tui-'))
    expect(tuiRequirements.length).toBeGreaterThan(0)
    expect(tuiRequirements.every((requirement: CertificationCoverageRequirement) =>
      requirement.version === undefined || requirement.version === 'tui-0.20.2')).toBe(true)
    expect(built.requirements.some((requirement: CertificationCoverageRequirement) =>
      typeof requirement.version === 'string' && (requirement.version.includes('tui:') || requirement.version === 'support-matrix'))).toBe(false)
    const supportTargetId = 'CT-web-linux-supportmatrix'
    const supportVersions = new Set(built.requirements
      .filter((requirement: CertificationCoverageRequirement) =>
        requirement.targetId === supportTargetId && requirement.caseId !== undefined)
      .map((requirement: CertificationCoverageRequirement) => requirement.version))
    expect([...supportVersions].sort()).toEqual([...built.supportMatrix].sort())
    expect(built.requirements).toContainEqual({
      targetId: 'CT-web-linux-rc5',
      caseId: 'ACC-HOST-010',
      version: '0.2.2-rc.5',
      obligations: ['VOR-08'],
    })
    expect(built.requirements).toContainEqual({ targetId: 'CT-web-darwin-rc5', mode: 'native' })
    expect(built.requirements).toContainEqual({ targetId: 'CT-web-darwin-rc5', artifactName: CERTIFICATION_ARTIFACTS[0] })
    expect(built.requirements).toContainEqual({ targetId: 'CT-web-darwin-rc5', artifactName: CERTIFICATION_ARTIFACTS[1] })
    expect(built.requirements).toContainEqual({ targetId: 'CT-web-darwin-rc5', backend: 'seatbelt' })
  })

  it('returns matrix errors and no requirements so callers fail closed', () => {
    const stage = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts/acceptance/stage-6.json'), 'utf8'))
    const broken = buildCertificationRequirements(REPO_ROOT, {
      stage: { ...stage, frozenDenominators: { ...stage.frozenDenominators, cases: 1 } },
    })
    expect(broken.requirements).toEqual([])
    expect(broken.errors.some((error: string) => error.includes('case denominator drift'))).toBe(true)
  })
})

describe('certification persistence and registry validation', () => {
  it.each(['0.2.2-rc.5', '0.2.3-alpha.4', 'missing'])('rechecks TUI backend %s when reopening a shard', backend => {
    const root = scratchRepo()
    const manifest = manifestFixture(root)
    const tuiTarget = { ...localTarget, id: `CT-tui-${process.platform}-0202`, host: 'tui', dshVersion: 'tui-0.20.2', artifact: 'tui-npm' }
    const record = persistFixture(root, manifest, {
      targetId: tuiTarget.id, sourceMapping: 'SOURCE_MAPPING_UNVERIFIED',
      environment: { ...localEnvironment(), host: 'tui', dshVersion: '0.20.2', hostArtifact: 'tui-npm',
        tui: { name: '@deepseek-harness-tui/dsh-tui', version: '0.20.2', tarballSha256: HASH('8'),
          integrity: 'sha512-exact', sourcePin: 'cf77b3ee4737cfa5cd69bef9b780337a6de2f7f0', source: 'SOURCE_MAPPING_UNVERIFIED' } },
      checks: backend === 'missing' ? checks : [...checks, { id: 'tui-dsh-backend', kind: 'artifact',
        assertion: 'DSH CLI', expected: 'measured', actual: backend, result: 'pass' }],
    })
    const result = checkCertificationRegistry(root, { targets: [tuiTarget], supportMatrix: ['0.2.2-rc.5'], manifest })
    expect(result.mismatchedBackends ?? []).toEqual(backend === '0.2.2-rc.5' ? [] : [record.runId])
    expect(result.certification).toBe(false)
  })

  it('binds the sealed Core to normalized provenance separately from the build lib digest', () => {
    const root = scratchRepo()
    const base = manifestFixture(root)
    const raw = JSON.parse(readFileSync(join(base.directory, 'manifest.json'), 'utf8'))
    const pair = normalizeDualManifest(base.directory, raw)
    const coreDigest = raw.provenance.normalized.coreDigest
    expect(pair.artifacts.map(row => row.coreDigest)).toEqual([coreDigest, coreDigest])
    expect(() => normalizeDualManifest(root, { ...raw, coreDigest: base.libDigest })).toThrow(/Core fingerprint/u)
    expect(() => normalizeDualManifest(root, { ...raw, outputs: [] })).toThrow(/ambiguous/u)
    expect(() => normalizeDualManifest(root, { ...raw, packages: [raw.packages[0], raw.packages[0]] })).toThrow(/ambiguous/u)
    const manifest = pair
    const record = persistFixture(root, manifest)
    expect(record.artifact.coreDigest).toBe(coreDigest)
    expect(record.build.libDigest).toBe(base.libDigest)
    expect(record.artifact.packageDigest).toBe(raw.provenance.normalized.scopedDigest)
    expect(pair.artifacts[1]?.packageDigest).toBe(raw.provenance.normalized.aliasDigest)
    expect(recordArtifactMatchesManifest(record, undefined)).toBe(false)
    for (const entry of pair.artifacts) {
      const { name, version, tarballSha256, bytes, coreDigest, packageDigest } = entry
      const artifact = { ...record.artifact, name, version, tarballSha256, bytes, coreDigest, packageDigest }
      const candidate = { ...record, artifact }
      expect(recordArtifactMatchesManifest(candidate, pair)).toBe(true)
      const shadow = { ...pair, key: HASH('7') }
      const flagsDigest = certificationFlagsDigest({ key: shadow.key }, record.environment)
      expect(recordArtifactMatchesManifest({ ...candidate, build: { ...record.build, flagsDigest } }, shadow)).toBe(false)
      expect(recordArtifactMatchesManifest(candidate, shadow)).toBe(false)
      for (const field of ['coreDigest', 'packageDigest', 'tarballSha256']) {
        expect(recordArtifactMatchesManifest({ ...candidate, artifact: { ...artifact, [field]: undefined } }, pair)).toBe(false)
      }
    }
    for (const change of [{ flagsDigest: HASH('a') }, { lockfileSha256: HASH('e') }, { compiler: 'typescript@unknown' }]) {
      expect(recordArtifactMatchesManifest({ ...record, build: { ...record.build, ...change } }, pair)).toBe(false)
    }
    const other = { ...record.environment, abi: '999' }
    expect(recordArtifactMatchesManifest({ ...record, environment: other }, pair)).toBe(false)
    expect(recordArtifactMatchesManifest({ ...record, environment: other,
      build: { ...record.build, flagsDigest: certificationFlagsDigest(pair, other) } }, pair)).toBe(true)
    expect(recordArtifactMatchesManifest({ ...record, artifact: {
      ...record.artifact, packageDigest: raw.provenance.normalized.aliasDigest,
    } }, pair)).toBe(false)
    for (const change of [{ libDigest: coreDigest }, { inputDigest: coreDigest },
      { artifacts: pair.artifacts.map(row => ({ ...row, coreDigest: base.libDigest })) }]) {
      const result = checkCertificationRegistry(root, { targets: [localTarget], requirements: localRequirements(),
        supportMatrix: ['0.2.2-rc.5'], manifest: { ...manifest, ...change } })
      expect(result.certification).toBe(false)
      expect(result.staleArtifacts).toEqual([record.runId])
    }
  })

  it('seals a clean record, validates immutable evidence and certifies only exact coverage', () => {
    const root = scratchRepo()
    const manifest = manifestFixture(root)
    const record = persistFixture(root, manifest)
    expect(record.targetId).toBe(localTarget.id)
    const validated = readValidatedCertificationRecords(root)
    expect(validated).toHaveLength(1)
    expect(validated[0].digest).toBe(record.digest)
    const result = checkCertificationRegistry(root, {
      targets: [localTarget],
      requirements: localRequirements(),
      supportMatrix: ['0.2.2-rc.5'],
      manifest,
    })
    expect(result.certification).toBe(true)
    expect(result.certified).toBe(1)
    expect(result.missing).toEqual([])
    expect(result.conflicts).toEqual([])
    expect(result.staleArtifactRecords).toBe(0)
    expect(result.verdicts).toEqual([{
      targetId: localTarget.id,
      status: 'PASS',
      certified: true,
      recordRunId: record.runId,
      required: 4,
      covered: 4,
      missing: [],
      conflicts: [],
    }])
    const newer = join(root, '.engineering/artifacts/dual', HASH('9'))
    mkdirSync(newer, { recursive: true })
    writeFileSync(join(newer, 'manifest.json'), JSON.stringify(manifest))
    const unavailable = checkCertificationRegistry(root, {
      targets: [localTarget], requirements: localRequirements(), supportMatrix: ['0.2.2-rc.5'], manifest: null,
    })
    expect(unavailable.certification).toBe(false)
    expect(unavailable.artifactManifest).toBeNull()
    expect(unavailable.staleArtifactRecords).toBe(1)
    const stale = checkCertificationRegistry(root, {
      targets: [localTarget],
      requirements: localRequirements(),
      supportMatrix: ['0.2.2-rc.5'],
      manifest: { ...manifest, artifacts: manifest.artifacts.map(item => ({ ...item, tarballSha256: HASH('e') })) },
    })
    expect(stale.certification).toBe(false)
    expect(stale.certified).toBe(0)
    expect(stale.staleArtifactRecords).toBe(1)
    expect(stale.staleArtifacts).toEqual([RUN_ID])
    expect(stale.verdicts[0]).toMatchObject({ status: 'NOT_RUN', certified: false, covered: 0 })
    expect(stale.missing).toEqual([localTarget.id])
    expect(stale.missingRequirements).toHaveLength(4)
    writeFileSync(manifest.artifacts[1]!.tarball, Buffer.alloc(manifest.artifacts[1]!.bytes))
    const changed = checkCertificationRegistry(root, {
      targets: [localTarget], requirements: localRequirements(), supportMatrix: ['0.2.2-rc.5'], manifest,
    })
    expect(changed.certification).toBe(false)
    expect(changed.manifestIssue).toMatch(/sha256 mismatch/u)
    expect(changed.staleArtifacts).toEqual([record.runId])
  })

  it('rejects changes to either retained file, its toolchain or the observed runner before sealing', () => {
    const root = scratchRepo()
    const manifest = manifestFixture(root)
    expect(() => persistFixture(root, manifest, { environment: { ...localEnvironment(), arch: 'other' } })).toThrow(/runner/u)
    const compiler = join(root, 'node_modules/typescript/package.json')
    writeFileSync(compiler, '{}')
    expect(() => persistFixture(root, manifest)).toThrow(/compiler/u)
    installFixtureToolchain(root)
    writeFileSync(manifest.artifacts[1]!.tarball, 'other bytes')
    expect(() => persistFixture(root, manifest)).toThrow(/tarball bytes/u)
    expect(existsSync(join(root, '.engineering/certification'))).toBe(false)
  })

  it('rejects tampered immutable archives during registry validation', () => {
    const root = scratchRepo()
    const record = persistFixture(root, manifestFixture(root))
    writeFileSync(join(root, record.archive.path), 'tampered\n')
    expect(() => readValidatedCertificationRecords(root)).toThrowError(/sha256 mismatch/u)
  })

  it('writes canonical immutable run, archive and append-only index entries', () => {
    const root = scratchRepo()
    const manifest = manifestFixture(root)
    const record = persistFixture(root, manifest)
    const archivePath = join(root, record.archive.path)
    const runFile = join(root, `.engineering/certification/runs/${RUN_ID}.json`)
    const indexFile = join(root, '.engineering/certification/index.json')
    const archiveBefore = readFileSync(archivePath, 'utf8')
    const runBefore = readFileSync(runFile, 'utf8')
    const indexBefore = readFileSync(indexFile, 'utf8')
    const event = {
      observer: 'test-observer',
      time: EVENT_TIME,
      kind: 'allow',
      expect: 'allowed',
      actual: 'allowed',
      result: 'pass',
      output: 'redacted',
    }
    expect(archiveBefore).toBe(`${stableJson(event)}\n`)
    expect(() => persistFixture(root, manifest, {
      observation: 'attempted overwrite',
      checks: [{ ...checks[0]!, result: 'fail' }],
      archiveLines: [{ ...event, actual: 'tampered' }],
    })).toThrowError(/already exists/u)
    expect(readFileSync(archivePath, 'utf8')).toBe(archiveBefore)
    expect(readFileSync(runFile, 'utf8')).toBe(runBefore)
    expect(readFileSync(indexFile, 'utf8')).toBe(indexBefore)
  })

  it('rejects dirty trees even with the removed bypass variable and rejects runId traversal', () => {
    const root = scratchRepo()
    const manifest = manifestFixture(root)
    expect(() => persistFixture(root, manifest, { input: { runId: '../../escape', time: EVENT_TIME } }))
      .toThrowError(/UUID v4/u)
    expect(() => persistFixture(root, manifest, { input: { runId: '00000000-0000-1000-8000-000000000001', time: EVENT_TIME } }))
      .toThrowError(/UUID v4/u)
    expect(() => persistFixture(root, manifest, { checks: [] })).toThrowError(/at least one check/u)
    expect(() => persistFixture(root, manifest, { archiveLines: [] })).toThrowError(/at least one event line/u)
    expect(existsSync(join(root, '.engineering/certification'))).toBe(false)
    writeFileSync(join(root, 'dirty.txt'), 'dirty\n')
    const previous = process.env.DSH_CERTIFICATION_ALLOW_DIRTY
    process.env.DSH_CERTIFICATION_ALLOW_DIRTY = '1'
    try {
      expect(() => persistFixture(root, manifest)).toThrowError(/dirty working tree/u)
    } finally {
      if (previous === undefined) delete process.env.DSH_CERTIFICATION_ALLOW_DIRTY
      else process.env.DSH_CERTIFICATION_ALLOW_DIRTY = previous
    }
    expect(existsSync(join(root, '.engineering/certification'))).toBe(false)
  })
})
