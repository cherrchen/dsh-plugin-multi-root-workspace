import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aggregateSealedEvidence } from '../../scripts/ci/verify-s66-evidence.mjs'
import { normalizeTarball, rowsDigest } from '../../scripts/lib/certification-artifact.mjs'
import { archiveFixture, dualFixture } from '../support/certification-artifact.ts'
import { certificationFlagsDigest, normalizeDualManifest } from '../../scripts/lib/certification.mjs'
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
  it('recomputes cross-platform coverage and rejects changed archives and unsupported claims', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shards-'))
    const dirs = new Map<string, string>()
    const plan = buildCertificationRequirements(undefined, { profile: 'full' })
    const digest = (text: string) => createHash('sha256').update(text).digest('hex')
    const row = input()
    const workflow = { runId: '123456', attempt: 3 }
    const packages = [row.artifact.name, 'dsh-plugin-multi-root-workspace' as const].map((name, i) => {
      const tarball = i ? 'alias.tgz' : 'scoped.tgz'
      const version = row.artifact.version
      const bytes = archiveFixture({
        'package/package.json': JSON.stringify({ name, version }),
        'package/cordis.patch.yml': '- name: ' + name,
        'package/lib/client.js': 'const plugin = ' + JSON.stringify(name),
        'package/lib/core.js': 'export const value = 1',
      })
      writeFileSync(join(root, tarball), bytes)
      return { name, version, tarball, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length }
    })
    try {
      const scopedRows = await normalizeTarball(join(root, 'scoped.tgz'))
      const aliasRows = await normalizeTarball(join(root, 'alias.tgz'))
      const core = rowsDigest(scopedRows.filter(entry => entry.path === 'package/lib/core.js'))
      let archive = ''
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const dir = join(root, platform)
        dirs.set(platform, dir)
        const runs = join(dir, 'certification/runs')
        mkdirSync(runs, { recursive: true })
        const save = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value))
        const pair = dualFixture(COMMIT, TREE, packages, {
          core, scoped: rowsDigest(scopedRows), alias: rowsDigest(aliasRows),
          libDigest: row.build.libDigest, inputDigest: row.build.inputDigest, lockfileSha256: row.build.lockfileSha256,
        })
        save('dual-manifest.json', pair)
        const { arch, osBuild, node, abi } = row.environment
        const records = [false, true].flatMap(registry => packages.map(pkg => {
          writeFileSync(join(dir, pkg.tarball), readFileSync(join(root, pkg.tarball)))
          const runId = randomUUID()
          const record = createCertificationRecord(input({
            runId, targetId: 'CT-cli-' + platform + '-rc5',
            obligations: registry || platform === 'darwin' ? [] : [platform === 'linux' ? 'VOR-06' : 'VOR-07'],
            caseId: registry ? 'ACC-HOST-005' : { darwin: 'ACC-PLAT-010', linux: 'ACC-PLAT-001', win32: 'ACC-PLAT-004' }[platform],
            environment: { ...row.environment, host: 'cli', platform, backend: { darwin: 'seatbelt', linux: 'bwrap', win32: 'windows-acl' }[platform] },
            build: { ...row.build, flagsDigest: certificationFlagsDigest(pair.build, { ...row.environment, platform }) },
            artifact: { ...row.artifact, coreDigest: core, name: pkg.name, bytes: pkg.bytes, tarballSha256: pkg.sha256,
              packageDigest: pkg.name === row.artifact.name ? pair.normalized.scopedDigest : pair.normalized.aliasDigest },
            archive: { path: `.engineering/certification/runs/${runId}.jsonl`, sha256: digest('{}\n'), bytes: 3 },
          }))
          archive = join(runs, runId + '.jsonl')
          writeFileSync(archive, '{}\n')
          writeFileSync(join(runs, runId + '.json'), JSON.stringify(record))
          return record
        }))
        save('certification-lanes.json', { results: [{ targetId: 'CT-cli-' + platform + '-rc5', records: records.slice(2) }] })
        save('certification/index.json', { schema: 1, records })
        save('s66-meta.json', {
          schema: 1, sha: COMMIT, tree: TREE, platform, arch, osBuild, node, abi, ...workflow,
          manifestSha256: digest(JSON.stringify(pair)), registrySha256: digest(JSON.stringify({ schema: 1, records })),
        })
        save('cli-rc5.json', { records: records.slice(0, 2) })
        save('certification-check.json', {
          currentRecords: 4, records: 4,
          verdicts: assessCertificationCoverage(records, plan.targets, { ...plan, artifactManifest: normalizeDualManifest(dir, pair) }),
        })
      }
      const aggregate = await aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow })
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow, attempt: 1 }))
        .rejects.toThrow('meta attempt mismatch')
      const runnerFile = join(root, 'darwin', 's66-meta.json')
      const runner = readFileSync(runnerFile, 'utf8')
      writeFileSync(runnerFile, JSON.stringify({ ...JSON.parse(runner), abi: '140' }))
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow }))
        .rejects.toThrow('sealed record identity mismatch')
      writeFileSync(runnerFile, runner)
      expect(aggregate).toMatchObject({ ...workflow, profile: 'full', records: 12, certified: 0, targets: 19, covered: 18 })
      expect(aggregate.formal).toMatchObject({ ok: false, certified: 0, targets: 19 })
      expect(aggregate.capability.ok).toBe(false)
      for (const shard of aggregate.shards) {
        const manifest = readFileSync(join(root, shard.platform, 'dual-manifest.json'), 'utf8')
        expect(shard.manifestSha256).toBe(digest(manifest))
        expect(shard.artifacts.map(entry => entry.coreDigest)).toEqual([core, core])
        expect(shard.artifacts.map(entry => entry.packageDigest)).toEqual([rowsDigest(scopedRows), rowsDigest(aliasRows)])
        expect(shard.artifacts.some(entry => 'tarball' in entry)).toBe(false)
      }
      const firstManifest = join(root, 'darwin', 'dual-manifest.json')
      const originalManifest = readFileSync(firstManifest, 'utf8')
      const changed = JSON.parse(originalManifest)
      changed.provenance.normalized.scopedDigest = changed.normalized.scopedDigest = HASH('5')
      writeFileSync(firstManifest, JSON.stringify(changed))
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow }))
        .rejects.toThrow('conflicts with this workflow attempt')
      writeFileSync(runnerFile, JSON.stringify({ ...JSON.parse(runner), manifestSha256: digest(JSON.stringify(changed)) }))
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow }))
        .rejects.toThrow('package fingerprint mismatch')
      writeFileSync(firstManifest, originalManifest)
      writeFileSync(runnerFile, runner)
      const index = join(root, 'darwin', 'certification/index.json')
      const retained = readFileSync(index, 'utf8')
      writeFileSync(index, retained + '\n')
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow }))
        .rejects.toThrow('conflicts with this workflow attempt')
      writeFileSync(index, retained)
      const lane = join(root, 'linux', 'certification-lanes.json')
      const original = readFileSync(lane)
      writeFileSync(lane, JSON.stringify({ results: [] }))
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow })).rejects.toThrow('missing sealed Registry lane')
      writeFileSync(lane, original)
      writeFileSync(archive, '[]\n')
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow })).rejects.toThrow('archive sha256 mismatch')
      writeFileSync(archive, '{}\n')
      const file = join(root, 'linux', 'certification-check.json')
      const forged = JSON.parse(readFileSync(file, 'utf8'))
      forged.verdicts[0].certified = true
      writeFileSync(file, JSON.stringify(forged))
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow })).rejects.toThrow('Invalid shard verdict')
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
