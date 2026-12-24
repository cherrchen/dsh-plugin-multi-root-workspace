import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aggregateSealedEvidence } from '../../scripts/ci/verify-s66-evidence.mjs'
import { normalizeDualManifest } from '../../scripts/lib/certification.mjs'
import { buildCertificationRequirements } from '../../scripts/lib/certification-requirements.mjs'
import { describe, expect, it } from 'vitest'
import {
  assessCertificationCoverage,
  CertificationError,
  createCertificationRecord,
  sealCertificationRecord,
  verifyCertificationRecord,
  type CertificationCheck,
  type CertificationRecordInput,
  type CertificationTarget,
} from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'

const COMMIT = '1'.repeat(40)
const TREE = '2'.repeat(40)
const HASH = (char: string) => char.repeat(64)
const RUN_ID = '00000000-0000-4000-8000-000000000001'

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
      name: '@dsh-electron/dsh-plugin-multi-root-workspace',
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
    time: '2026-12-21T00:00:00.000Z',
    sourceMapping: 'verified',
    ...overrides,
  }
}

const target: CertificationTarget = {
  id: 'CT-web-darwin-rc5',
  host: 'web',
  platform: 'darwin',
  dshVersion: 'dsh-0.2.2-rc.5',
  artifact: 'dsh',
  modes: ['native', 'enhanced'],
  backends: ['seatbelt', 'sqlite-wal'],
}

describe('certification records', () => {
  it('recomputes cross-platform coverage and rejects changed archives and unsupported claims', () => {
    const root = mkdtempSync(join(tmpdir(), 'shards-'))
    const dirs = new Map<string, string>()
    const plan = buildCertificationRequirements(undefined, { profile: 'full' })
    const digest = (text: string) => createHash('sha256').update(text).digest('hex')
    const row = input()
    const packages = [row.artifact.name, 'dsh-plugin-multi-root-workspace' as const].map((name, i) => ({
      name, version: row.artifact.version, tarball: i ? 'alias.tgz' : 'scoped.tgz', sha256: digest(name), bytes: name.length,
    }))
    try {
      let archive = ''
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const dir = join(root, platform)
        dirs.set(platform, dir)
        const runs = join(dir, 'certification/runs')
        mkdirSync(runs, { recursive: true })
        const save = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value))
        const pair = { build: { key: HASH('1'), libDigest: row.build.libDigest, inputDigest: row.build.inputDigest }, packages }
        save('dual-manifest.json', pair)
        const records = [false, true].flatMap(registry => packages.map(pkg => {
          writeFileSync(join(dir, pkg.tarball), pkg.name)
          const runId = randomUUID()
          const record = createCertificationRecord(input({
            runId, targetId: 'CT-cli-' + platform + '-rc5',
            obligations: registry || platform === 'darwin' ? [] : [platform === 'linux' ? 'VOR-06' : 'VOR-07'],
            caseId: registry ? 'ACC-HOST-005' : { darwin: 'ACC-PLAT-010', linux: 'ACC-PLAT-001', win32: 'ACC-PLAT-004' }[platform],
            environment: { ...row.environment, host: 'cli', platform, backend: { darwin: 'seatbelt', linux: 'bwrap', win32: 'windows-acl' }[platform] },
            artifact: { ...row.artifact, name: pkg.name, bytes: pkg.bytes, tarballSha256: pkg.sha256 },
            archive: { path: `.engineering/certification/runs/${runId}.jsonl`, sha256: digest('{}\n'), bytes: 3 },
          }))
          archive = join(runs, runId + '.jsonl')
          writeFileSync(archive, '{}\n')
          writeFileSync(join(runs, runId + '.json'), JSON.stringify(record))
          return record
        }))
        save('certification-lanes.json', { results: [{ targetId: 'CT-cli-' + platform + '-rc5', records: records.slice(2) }] })
        save('certification/index.json', { schema: 1, records })
        save('cli-rc5.json', { records: records.slice(0, 2) })
        save('certification-check.json', {
          currentRecords: 4, records: 4,
          verdicts: assessCertificationCoverage(records, plan.targets, { ...plan, artifactManifest: normalizeDualManifest(dir, pair) }),
        })
      }
      const aggregate = aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full' })
      expect(aggregate).toMatchObject({ records: 12, certified: 0, targets: 19, covered: 18 })
      expect(aggregate.formal).toMatchObject({ ok: false, certified: 0, targets: 19 })
      expect(aggregate.capability.ok).toBe(false)
      const lane = join(root, 'linux', 'certification-lanes.json')
      const original = readFileSync(lane)
      writeFileSync(lane, JSON.stringify({ results: [] }))
      expect(() => aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full' })).toThrow('missing sealed Registry lane')
      writeFileSync(lane, original)
      writeFileSync(archive, '[]\n')
      expect(() => aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full' })).toThrow('archive sha256 mismatch')
      writeFileSync(archive, '{}\n')
      const file = join(root, 'linux', 'certification-check.json')
      const forged = JSON.parse(readFileSync(file, 'utf8'))
      forged.verdicts[0].certified = true
      writeFileSync(file, JSON.stringify(forged))
      expect(() => aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full' })).toThrow('Invalid shard verdict')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('creates and verifies an immutable sealed record only for an exact identity', () => {
    const record = createCertificationRecord(input())
    expect(record.digest).toMatch(/^[0-9a-f]{64}$/u)
    expect(Object.isFrozen(record)).toBe(true)
    expect(verifyCertificationRecord(record, {
      specCommit: COMMIT,
      testedCommit: COMMIT,
      testedTree: TREE,
      artifactName: '@dsh-electron/dsh-plugin-multi-root-workspace',
      artifactSha256: HASH('a'),
      targetId: 'CT-web-darwin-rc5',
      environment: { platform: 'darwin', host: 'web', mode: 'native', backend: 'seatbelt' },
    })).toEqual(record)
    expect(sealCertificationRecord({ ...record, digest: undefined } as never)).toEqual(record)
    expect(() => verifyCertificationRecord(record, { environment: { platform: 'linux' } }))
      .toThrowError(CertificationError)
  })

  it('rejects missing fields, unknown fields, bad digests, fixture flags and cross-tree artifacts', () => {
    const cases: Array<[Partial<CertificationRecordInput> & Record<string, unknown>, RegExp]> = [
      [{ ...input(), extra: true }, /unknown field/u],
      [{ ...input(), fixture: true }, /fixtures never count/u],
      [{ ...input(), testedTree: 'xyz' }, /40-hex Git object id/u],
      [{ ...input(), artifact: { ...input().artifact, tarballSha256: 'short' } }, /lowercase 64-hex sha256/u],
      [{ ...input(), artifact: { ...input().artifact, sourceTree: '3'.repeat(40) } }, /must equal testedTree/u],
      [{ ...input(), archive: { ...input().archive, path: '/tmp/run.jsonl' } }, /repository-relative safe path/u],
      [{ ...input(), archive: { ...input().archive, path: '.engineering/other/run.jsonl' } }, /inside \.engineering\/certification\/runs/u],
    ]
    for (const [bad, pattern] of cases) expect(() => createCertificationRecord(bad)).toThrowError(pattern)
  })

  it('rejects PASS with failed, missing negative-path or unproven zero-side-effect checks', () => {
    expect(() => createCertificationRecord(input({ checks: [{ ...checks[0]!, result: 'fail' }] })))
      .toThrowError(/PASS requires every check to pass/u)
    expect(() => createCertificationRecord(input({ checks: [checks[0]!] })))
      .toThrowError(/PASS requires at least one deny check/u)
    expect(() => createCertificationRecord(input({
      checks: [checks[0]!, { ...checks[1]!, zeroSideEffect: false }],
    }))).toThrowError(/zero-side-effect proof/u)
    expect(() => createCertificationRecord(input({
      checks: [checks[0]!, { ...checks[1]!, denialCode: undefined }],
    }))).toThrowError(/fixed denial code/u)
  })

  it('keeps TUI source mapping unverified and never promotes it to certified capability evidence', () => {
    const tui = createCertificationRecord(input({
      targetId: 'CT-tui-darwin-0202',
      environment: {
        ...input().environment,
        host: 'tui',
        arch: 'arm64',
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
    const verdicts = assessCertificationCoverage([tui], [{
      id: 'CT-tui-darwin-0202',
      host: 'tui',
      platform: 'darwin',
      dshVersion: 'tui-0.20.2',
      artifact: 'tui-npm',
      modes: ['native', 'enhanced'],
      backends: ['seatbelt'],
    }])
    expect(verdicts).toEqual([{
      targetId: 'CT-tui-darwin-0202',
      status: 'PASS',
      certified: false,
      recordRunId: RUN_ID,
      reason: 'SOURCE_MAPPING_UNVERIFIED',
    }])
  })

  it('assesses coverage only for exact target axes and never extrapolates across versions, artifacts, platforms or modes', () => {
    const record = createCertificationRecord(input())
    const verdicts = assessCertificationCoverage([record], [
      target,
      { ...target, id: 'CT-web-linux-rc5', platform: 'linux' },
      { ...target, id: 'CT-web-darwin-alpha4', dshVersion: 'dsh-0.2.3-alpha.4' },
      { ...target, id: 'CT-desktop-darwin-rc5', host: 'desktop', artifact: 'dsh-electron' },
    ])
    expect(verdicts.map(verdict => verdict.status)).toEqual(['PASS', 'NOT_RUN', 'NOT_RUN', 'NOT_RUN'])
    expect(verdicts[0]?.certified).toBe(true)
  })

  it('detects digest tampering and duplicate runs', () => {
    const record = createCertificationRecord(input())
    const tampered = { ...record, observation: 'rewritten' }
    expect(() => verifyCertificationRecord(tampered)).toThrowError(/digest does not match/u)
    expect(() => assessCertificationCoverage([record, record], [target])).toThrowError(/duplicate certification run/u)
  })
})
