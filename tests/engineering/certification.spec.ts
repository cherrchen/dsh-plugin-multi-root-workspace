import { spawnSync } from 'node:child_process'
import { parse } from 'yaml'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { release, tmpdir, type as osType } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { aggregateSealedEvidence, assertCliProbe, CLI_PROBE_MISSING_OBSERVATIONS, currentRunnerEnvironment, verifyS66Evidence as verifyWorkflow, writeAggregateReport } from '../../scripts/ci/verify-s66-evidence.mjs'
import { normalizeTarball, rowsDigest } from '../../scripts/lib/certification-artifact.mjs'
import { archiveFixture, dualFixture } from '../support/certification-artifact.ts'
import { certificationFlagsDigest, checkCertificationRegistry, gitIdentity, normalizeDualManifest, REPO_ROOT as CERTIFICATION_REPO_ROOT } from '../../scripts/lib/certification.mjs'
import { buildCertificationRequirements } from '../../scripts/lib/certification-requirements.mjs'
import { afterAll, describe, expect, it } from 'vitest'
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

const probeAxes = {
  darwin: { caseId: 'ACC-PLAT-010', backend: 'seatbelt', arch: 'arm64', osBuild: 'Darwin 24.6.0' },
  linux: { caseId: 'ACC-PLAT-001', backend: 'bwrap', arch: 'x64', osBuild: 'Linux 6.8.0' },
  win32: { caseId: 'ACC-PLAT-004', backend: 'windows-acl', arch: 'x64', osBuild: 'Windows_NT 10.0.26100' },
} as const

const fixtureRoots: string[] = []
afterAll(() => {
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const fixtureSha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

async function zeroRecordProbeFixture({ platform = 'linux', profile, testedCommit = COMMIT, testedTree = TREE }: {
  platform?: keyof typeof probeAxes
  profile: 'full' | 'dsh-0.2.2-rc.5'
  testedCommit?: string
  testedTree?: string
}) {
  const version = '0.2.2-rc.5'
  const { caseId, backend, arch, osBuild } = probeAxes[platform]
  const runner = { platform, arch, node: '24.22.3', abi: '137', osBuild }
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 's66-probe-checkout-')))
  fixtureRoots.push(root)
  mkdirSync(join(root, 'scripts', 'ci'), { recursive: true })
  for (const file of ['ci/verify-s66-evidence.mjs', 'ci/plan.mjs', 'ci/platform-lanes.mjs', 'check-formal-certification.mjs']) {
    copyFileSync(join(CERTIFICATION_REPO_ROOT, 'scripts', file), join(root, 'scripts', file))
  }
  cpSync(join(CERTIFICATION_REPO_ROOT, 'scripts', 'lib'), join(root, 'scripts', 'lib'), { recursive: true })
  symlinkSync(join(CERTIFICATION_REPO_ROOT, 'scripts', 'acceptance'), join(root, 'scripts', 'acceptance'), 'junction')
  symlinkSync(join(CERTIFICATION_REPO_ROOT, 'packages'), join(root, 'packages'), 'junction')
  mkdirSync(join(root, 'src', 'compat'), { recursive: true })
  for (const file of ['dsh-version.ts', 'auto-review-contract.ts']) {
    copyFileSync(join(CERTIFICATION_REPO_ROOT, 'src', 'compat', file), join(root, 'src', 'compat', file))
  }
  const lockfile = readFileSync(join(CERTIFICATION_REPO_ROOT, 'pnpm-lock.yaml'))
  writeFileSync(join(root, 'pnpm-lock.yaml'), lockfile)
  const installed = JSON.parse(readFileSync(join(CERTIFICATION_REPO_ROOT, 'node_modules', 'typescript', 'package.json'), 'utf8'))
  if (typeof installed?.version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(installed.version)) {
    throw new Error('probe fixture requires an independently installed TypeScript compiler')
  }
  mkdirSync(join(root, 'node_modules', 'typescript'), { recursive: true })
  copyFileSync(join(CERTIFICATION_REPO_ROOT, 'node_modules', 'typescript', 'package.json'),
    join(root, 'node_modules', 'typescript', 'package.json'))
  const pack = (name: string) => archiveFixture({
    'package/package.json': JSON.stringify({ name, version: '0.1.26' }),
    'package/cordis.patch.yml': '- name: ' + name,
    'package/lib/client.js': 'const plugin = ' + JSON.stringify(name),
    'package/lib/core.js': 'export const value = 1',
  })
  const scopedName = '@dsh-electron/dsh-plugin-multi-root-workspace'
  const aliasName = 'dsh-plugin-multi-root-workspace'
  const scopedBytes = pack(scopedName)
  const aliasBytes = pack(aliasName)
  writeFileSync(join(root, 'scoped.tgz'), scopedBytes)
  writeFileSync(join(root, 'alias.tgz'), aliasBytes)
  const scopedRows = await normalizeTarball(join(root, 'scoped.tgz'))
  const aliasRows = await normalizeTarball(join(root, 'alias.tgz'))
  const packages = [
    { name: scopedName, version: '0.1.26', tarball: 'scoped.tgz', sha256: fixtureSha256(scopedBytes), bytes: scopedBytes.length },
    { name: aliasName, version: '0.1.26', tarball: 'alias.tgz', sha256: fixtureSha256(aliasBytes), bytes: aliasBytes.length },
  ]
  const raw = dualFixture(testedCommit, testedTree, packages, {
    core: rowsDigest(scopedRows.filter(entry => entry.path === 'package/lib/core.js')),
    scoped: rowsDigest(scopedRows),
    alias: rowsDigest(aliasRows),
    libDigest: 'e'.repeat(64),
    lockfileSha256: fixtureSha256(lockfile),
  })
  raw.provenance.toolchain.compiler = installed.version
  const directory = join(root, '.engineering/artifacts/dual', raw.build.key)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'scoped.tgz'), scopedBytes)
  writeFileSync(join(directory, 'alias.tgz'), aliasBytes)
  writeFileSync(join(directory, 'manifest.json'), JSON.stringify(raw))
  writeFileSync(join(root, '.engineering/build.json'), JSON.stringify(raw.build))
  const archiveDirectory = join(root, 's66-evidence-' + platform)
  mkdirSync(archiveDirectory, { recursive: true })
  writeFileSync(join(archiveDirectory, 'manifest.json'), JSON.stringify(raw))
  writeFileSync(join(archiveDirectory, 'scoped.tgz'), scopedBytes)
  writeFileSync(join(archiveDirectory, 'alias.tgz'), aliasBytes)
  const pair = normalizeDualManifest(directory, raw)
  const archivePair = normalizeDualManifest(archiveDirectory, raw)
  const coverage = checkCertificationRegistry(root, {
    profile,
    identity: { testedCommit, testedTree, dirty: false },
    manifest: pair,
  })
  if (coverage.manifestIssue !== undefined || coverage.mismatchedBackends !== undefined || coverage.records !== 0) {
    throw new Error('invalid zero-record probe fixture: ' + String(coverage.manifestIssue ?? coverage.mismatchedBackends ?? coverage.records))
  }
  const targetId = `CT-cli-${platform}-rc5`
  const targetVerdict = coverage.verdicts.find(verdict => verdict.targetId === targetId)
  if (!targetVerdict) throw new Error('fixture target verdict missing')
  const summary = `missing certification requirements ${targetVerdict.covered}/${targetVerdict.required}; missing=${targetVerdict.missing.slice(0, 8).join(', ')}${targetVerdict.missing.length > 8 ? ` (+${targetVerdict.missing.length - 8})` : ''}`
  const probe = {
    schema: 1, targetId, host: 'cli', platform, status: 'BLOCKED', certified: false,
    reasons: [
      `case ${caseId} blocked: independent managed CLI observations unavailable`,
      summary,
    ],
    coverage,
    preflight: { ok: true, reasons: [], details: {
      testedCommit, testedTree, dirty: false,
      runtime: structuredClone({
        platform, arch, nodeVersion: runner.node, matrix: false,
        dshVersion: version, versions: { [version]: { version } },
      }),
      baseRuntime: structuredClone({
        platform, arch, nodeVersion: runner.node, matrix: false,
        dshVersion: version, versions: { [version]: { version } },
      }),
      artifacts: pair.artifacts.map(({ name, version: pkgVersion, bytes, tarballSha256 }) => ({
        name, version: pkgVersion, bytes, tarballSha256,
      })),
    } },
    records: [],
    executions: pair.artifacts.map(({ name }, index) => ({
      caseId, version, envVersion: version, mode: 'native', backend, artifactName: name,
      status: 'blocked', sealed: false, observation: 'independent managed CLI observations unavailable',
      missingManagedCapabilities: platform !== 'darwin' && index === 0 ? ['grant.scoped', 'process.confine'] : [],
    })),
  }
  return { version, runner, pair, archivePair, probe, targetId, summary, root, directory, archiveDirectory, raw }
}

// Each fixture is its own candidate checkout, so the verifier module is loaded
// from that checkout instead of the test runner's repository root.
async function probeVerifier(root: string) {
  const file = join(root, 'scripts', 'ci', 'verify-s66-evidence.mjs')
  return await import(/* @vite-ignore */ pathToFileURL(file).href) as {
    assertCliProbe: typeof assertCliProbe
  }
}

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

function checkAtomicPublication(parent: string, rejected: string) {
  const root = join(parent, 'atomic')
  mkdirSync(root)
  const file = join(root, 'report.json')
  // Fault injection is confined to a child process and a rejected report.
  const script = [
    "import fs from 'node:fs'",
    "import { syncBuiltinESMExports } from 'node:module'",
    "import { writeAggregateReport } from './scripts/ci/verify-s66-evidence.mjs'",
    "const [file, mode, rejected] = process.argv.slice(1)",
    "const write = fs.writeFileSync",
    "fs.writeFileSync = (fd, bytes) => {",
    "  if (mode === 'compete') write(file, 'competitor', {flag: 'wx'})",
    "  write(fd, mode === 'short' ? bytes.subarray(0, 1) : bytes)",
    "}",
    "syncBuiltinESMExports()",
    "try { writeAggregateReport(file, JSON.parse(fs.readFileSync(rejected, 'utf8'))) }",
    "catch (error) { if (mode === 'short' ? error.message === 'incomplete aggregate write' : error.code === 'EEXIST') process.exit(0) }",
    "process.exit(1)",
  ].join('\n')
  for (const mode of ['short', 'compete']) {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script, file, mode, rejected])
    expect(run.status).toBe(0)
    expect(readdirSync(root)).toEqual(mode === 'short' ? [] : ['report.json'])
  }
  expect(readFileSync(file, 'utf8')).toBe('competitor')
}

function checkFailurePublication(root: string, rejected: string, sha: string, workflow: { runId: string; attempt: number },
  aggregate: Awaited<ReturnType<typeof aggregateSealedEvidence>>) {
  const { steps } = parse(readFileSync('.github/workflows/ci.yml', 'utf8')).jobs.gate
  const step = steps.find((item: { id?: string }) => item.id === 's66-aggregate')
  if (!existsSync(join(root, 'scripts'))) symlinkSync(resolve('scripts'), join(root, 'scripts'), 'junction')
  // Run the literal YAML in isolation. Only the first command is a stub
  // writer. The second command uses the real verifier and all three originals.
  const output = join(root, 'workflow-output')
  function publish(data: unknown, env: Record<string, string> = {}, status = 17) {
    const stub = `function node() { cat sample.json > "$4"; return ${status}; }\n`
    rmSync(output, { force: true })
    writeFileSync(join(root, 'sample.json'), JSON.stringify(data, null, 2) + '\n')
    const run = spawnSync('bash', ['-c', stub + step.run], { cwd: root, env: {
      PATH: process.env.PATH, GITHUB_OUTPUT: 'workflow-output', RUNNER_TEMP: '.', S66_RESULT: 'success',
      GITHUB_SHA: sha, GITHUB_RUN_ID: workflow.runId, GITHUB_RUN_ATTEMPT: String(workflow.attempt),
      DSH_CERT_MATRIX_PROFILE: aggregate.profile, ...env,
    } })
    expect(run.status).toBe(env.S66_RESULT === 'failure' && status === 0 ? 1 : status)
    return existsSync(output) ? readFileSync(output, 'utf8').trim() : ''
  }
  const first = aggregate.shards[0]!
  const report = publish(aggregate)
  expect(report).toMatch(/^report=.*s66-coverage\.json$/u)
  expect(readFileSync(join(root, report.slice(7)))).toEqual(readFileSync(rejected))
  // A failed s66 job still aggregates and publishes the complete failure
  // report, while keeping the gate failed on both writer and s66 statuses.
  for (const status of [17, 0]) {
    const failed = publish(aggregate, { S66_RESULT: 'failure' }, status)
    expect(failed).toMatch(/^report=.*s66-coverage\.json$/u)
    expect(readFileSync(join(root, failed.slice(7)))).toEqual(readFileSync(rejected))
  }
  // The same failed diagnostic can be retained by ordinary CI, but a
  // management process must never fall back to that path on a missing port.
  const replay = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { verifyAggregateUpload } from './scripts/ci/verify-s66-evidence.mjs'
    const file = process.argv[1]
    const directory = 's66-evidence'
    if (!await verifyAggregateUpload(file, directory)) process.exit(1)
    for (const management of [{}, { managedSource: null }, { managedSource: {} }]) {
      if (await verifyAggregateUpload(file, directory, management)) process.exit(2)
    }
  `, rejected], { cwd: root, env: {
    PATH: process.env.PATH, GITHUB_SHA: sha, GITHUB_RUN_ID: workflow.runId,
    GITHUB_RUN_ATTEMPT: String(workflow.attempt), DSH_CERT_MATRIX_PROFILE: aggregate.profile,
  } })
  expect(replay.status).toBe(0)
  if (aggregate.profile !== 'full') return
  for (const patch of [{ GITHUB_SHA: 'a'.repeat(40) }, { GITHUB_RUN_ID: '123457' }, { GITHUB_RUN_ATTEMPT: '4' },
    { DSH_CERT_MATRIX_PROFILE: 'dsh-0.2.2-rc.5' }]) expect(publish(aggregate, patch)).toBe('')
  const swapped = { ...first, registrySha256: HASH('a') }
  expect(publish({ ...aggregate, shards: [swapped, ...aggregate.shards.slice(1)] })).toBe('')
  const meta = join(root, 's66-evidence', 's66-evidence-darwin', 's66-meta.json')
  const original = readFileSync(meta)
  writeFileSync(meta, original.toString() + '\n')
  expect(publish(aggregate)).toBe('')
  writeFileSync(meta, original)
}

describe('certification records', () => {
  it('measures the CLI runner using the Node version and platform metadata fields', () => {
    expect(currentRunnerEnvironment()).toEqual({
      platform: process.platform, arch: process.arch, osBuild: osType() + ' ' + release(),
      node: process.versions.node, abi: process.versions.modules,
    })
  })

  it('continues verified missing-observation probes only for the trusted branch profile', async () => {
    const rc5 = await zeroRecordProbeFixture({ profile: 'dsh-0.2.2-rc.5' })
    const full = await zeroRecordProbeFixture({ profile: 'full' })
    expect(rc5.probe.coverage.profile).toEqual({ id: 'dsh-0.2.2-rc.5', expectedTargets: 11, expectedSlots: 215 })
    expect(full.probe.coverage.profile).toEqual({ id: 'full', expectedTargets: 19, expectedSlots: 559 })
    for (const fixture of [rc5, full]) {
      expect(fixture.probe.coverage).not.toHaveProperty('manifestIssue')
      expect(fixture.probe.coverage).not.toHaveProperty('mismatchedBackends')
      expect(fixture.probe.coverage.records).toBe(0)
      expect(fixture.probe.coverage.artifactManifest.directory).toBe(
        '.engineering/artifacts/dual/' + fixture.probe.coverage.artifactManifest.buildKey,
      )
      expect(fixture.pair.directory).toBe(
        join(fixture.root, '.engineering/artifacts/dual', fixture.probe.coverage.artifactManifest.buildKey),
      )
      expect(fixture.archivePair.directory).toBe(join(fixture.root, 's66-evidence-linux'))
    }
    for (const [profile, fixture] of [['dsh-0.2.2-rc.5', rc5], ['full', full]] as const) {
      const verifier = await probeVerifier(fixture.root)
      const branchEnv = profile === 'full'
        ? { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' }
        : { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/develop' }
      const reasonOnly = structuredClone(fixture.probe)
      reasonOnly.executions = reasonOnly.executions.map(({ observation: _observation, ...execution }) => ({
        ...execution,
        reason: 'independent managed CLI observations unavailable',
      }))
      const both = structuredClone(fixture.probe)
      both.executions = both.executions.map(execution => ({
        ...execution,
        reason: 'independent managed CLI observations unavailable',
      }))
      for (const candidate of [fixture.probe, reasonOnly, both]) {
        for (const options of [
          { profile, activeProbe: true },
          { env: branchEnv, activeProbe: true },
          { env: { DSH_CERT_MATRIX_PROFILE: profile }, activeProbe: true },
        ]) {
          let code: unknown
          try {
            verifier.assertCliProbe('linux', candidate, [], fixture.pair, fixture.runner, options)
          } catch (error) {
            code = error instanceof Error && 'code' in error ? error.code : undefined
          }
          expect(code, `${profile} ${JSON.stringify(options)}`).toBe(CLI_PROBE_MISSING_OBSERVATIONS)
        }
      }
      const other = profile === 'full' ? 'dsh-0.2.2-rc.5' : 'full'
      let mismatchCode: unknown
      try {
        verifier.assertCliProbe('linux', fixture.probe, [], fixture.pair, fixture.runner, { profile: other, activeProbe: true })
      } catch (error) {
        mismatchCode = error instanceof Error && 'code' in error ? error.code : undefined
      }
      expect(mismatchCode).toBeUndefined()
    }
    const { version, runner, pair, probe, root } = rc5
    const verifier = await probeVerifier(root)
    let missingMessage = ''
    let missingCode: unknown
    try {
      verifier.assertCliProbe('linux', probe, [], pair, runner, { profile: 'dsh-0.2.2-rc.5', activeProbe: true })
    } catch (error) {
      missingMessage = error instanceof Error ? error.message : String(error)
      missingCode = error instanceof Error && 'code' in error ? error.code : undefined
    }
    expect(missingMessage).toContain('incomplete rc.5 CLI probe: independent managed CLI observations unavailable')
    expect(missingCode).toBe(CLI_PROBE_MISSING_OBSERVATIONS)
    const mutations: ((target: typeof probe, sourcePair: typeof pair, sourceRunner: typeof runner) => void)[] = [
      (_target, sourcePair) => { sourcePair.provenance.source.commit = 'c'.repeat(40) },
      (_target, sourcePair) => { sourcePair.provenance.source.tree = 'c'.repeat(40) },
      (_target, sourcePair) => { sourcePair.provenance.source.dirty = true },
      (_target, sourcePair) => { sourcePair.provenance.toolchain.lockfileSha256 = '0'.repeat(64) },
      (_target, sourcePair) => { sourcePair.provenance.toolchain.compiler = 'not-a-version' },
      (_target, sourcePair) => {
        sourcePair.provenance.toolchain.compiler = sourcePair.provenance.toolchain.compiler === '6.0.2' ? '6.0.3' : '6.0.2'
      },
      (_target, sourcePair) => { sourcePair.buildKey = '0'.repeat(64) },
      (_target, sourcePair) => { sourcePair.inputDigest = '0'.repeat(64) },
      (_target, sourcePair) => { sourcePair.libDigest = '0'.repeat(64) },
      (_target, sourcePair) => { sourcePair.artifacts[0]!.tarball = sourcePair.artifacts[1]!.tarball },
      (_target, sourcePair) => { sourcePair.artifacts[1]!.bytes++ },
      (_target, sourcePair) => { sourcePair.artifacts[1]!.tarballSha256 = HASH('c') },
      (_target, sourcePair) => { sourcePair.artifacts[1]!.version = '0.0.0' },
      target => { target.preflight.details.dirty = true },
      target => { target.preflight.details.testedCommit = 'c'.repeat(40) },
      target => { target.preflight.details.testedTree = 'c'.repeat(40) },
      target => { target.preflight.details.runtime.arch = 'arm64' },
      target => { target.preflight.details.baseRuntime.nodeVersion = '24.22.2' },
      target => { target.preflight.details.runtime.dshVersion = '0.2.3-alpha.4' },
      target => { target.preflight.details.baseRuntime.versions[version]!.version = '0.2.3-alpha.4' },
      target => { target.preflight.details.artifacts[1] = { ...target.preflight.details.artifacts[0]! } },
      target => { target.preflight.details.artifacts[0]!.bytes++ },
      target => { target.reasons = ['case ACC-PLAT-001 blocked: backend unavailable'] },
      target => { target.reasons = [target.reasons[0]!] },
      target => { target.reasons = [target.reasons[0]!, target.reasons[1]!, 'coverage recomputation failed: unexpected failure'] },
      target => { target.reasons = [target.reasons[0]!, 'coverage recomputation failed: unexpected failure'] },
      target => { target.reasons = [target.reasons[0]!, 'conflicts: CT-cli-linux-rc5'] },
      target => { target.reasons = [target.reasons[0]!, 'unexecuted cases: ACC-PLAT-001@0.2.2-rc.5'] },
      target => { target.reasons = [target.reasons[0]!, 'required case/version/mode/artifact/backend combinations were not all executed and sealed; partial combinations cannot certify a target'] },
      target => { target.reasons = [target.reasons[0]!, 'missing certification requirements 0/1; missing=wrong'] },
      target => { target.reasons = [...target.reasons, 'case ACC-PLAT-001 failed: exit 1'] },
      target => { target.reasons = [...target.reasons, target.reasons[1]!] },
      target => { target.reasons = [target.reasons[0]!, 7 as unknown as string] },
      target => { Reflect.deleteProperty(target, 'coverage') },
      target => { target.coverage = null as unknown as typeof target.coverage },
      target => { target.coverage = [] as unknown as typeof target.coverage },
      target => { Object.assign(target.coverage, { manifestIssue: 'unexpected manifest issue' }) },
      target => { Object.assign(target.coverage, { manifestIssue: undefined }) },
      target => { Object.assign(target.coverage, { mismatchedBackends: ['run'] }) },
      target => { target.coverage.artifactManifest.inputDigest = '0'.repeat(64) },
      target => { target.coverage.artifactManifest.buildKey = '0'.repeat(64) },
      target => { target.coverage.artifactManifest.libDigest = '0'.repeat(64) },
      target => { target.coverage.artifactManifest.artifacts[0]!.coreDigest = '0'.repeat(64) },
      target => { target.coverage.artifactManifest.artifacts[0]!.packageDigest = '0'.repeat(64) },
      target => { target.coverage.artifactManifest.directory = 'other-directory' },
      target => { target.coverage.schema = 2 },
      target => { target.coverage.status = 'FAIL' },
      target => { target.coverage.status = 'PASS' },
      target => { target.coverage.certification = true },
      target => { target.coverage.testedCommit = '0'.repeat(40) },
      target => { target.coverage.testedTree = '0'.repeat(40) },
      target => { target.coverage.testedTree = null as unknown as string },
      target => { target.coverage.records = 1 },
      target => { target.coverage.currentRecords = 1 },
      target => { target.coverage.staleRecords = 1 },
      target => { target.coverage.staleArtifactRecords = 1 },
      target => { target.coverage.staleArtifacts = ['stale'] },
      target => { target.coverage.covered = 1 },
      target => { target.coverage.certified = 1 },
      target => { target.coverage.targets = 2 },
      target => { target.coverage.requirements = 2 },
      target => { target.coverage.missing = [] },
      target => { target.coverage.missingRequirements = [] },
      target => { target.coverage.missingRequirements = [7 as unknown as string] },
      target => { target.coverage.missingRequirements[0] = 'other-requirement' },
      target => { target.coverage.conflicts = 1 as unknown as string[] },
      target => { target.coverage.conflicts = ['CT-cli-linux-rc5'] },
      target => { target.coverage.conflictRequirements = ['CT-cli-linux-rc5'] },
      target => { target.coverage.profile.id = 'dsh-other' },
      target => { target.coverage.profile.id = 'full' },
      target => { target.coverage.profile.expectedTargets = 2 },
      target => { target.coverage.frozen.artifacts = 1 },
      target => { target.coverage.frozen.supportMatrix = 0 },
      target => { target.coverage.distributions.NOT_RUN = 0 },
      target => { target.coverage.distributions.PASS = 1 },
      target => { target.coverage.counts.records = 1 },
      target => { target.coverage.counts.missing = 0 },
      target => { target.coverage.counts.targets = 2 },
      target => { target.coverage.artifactManifest.artifacts[0]!.bytes++ },
      target => { target.coverage.artifactManifest.artifacts.pop() },
      target => { target.coverage.artifactManifest = null as unknown as typeof target.coverage.artifactManifest },
      target => { target.coverage.verdicts = [] },
      target => { target.coverage.verdicts[0]!.status = 'PASS' },
      target => { target.coverage.verdicts[0]!.reason = 'conflicts' },
      target => { target.coverage.verdicts[0]!.certified = true },
      target => { target.coverage.verdicts[0]!.covered = 1 },
      target => { target.coverage.verdicts[0]!.required = 2 },
      target => { target.coverage.verdicts[0]!.missing = [] },
      target => { target.coverage.verdicts[0]!.conflicts = 1 as unknown as string[] },
      target => { target.coverage.verdicts[0]!.targetId = 'CT-cli-linux-rc5-other' },
      target => { target.status = 'PASS' },
      target => { target.certified = true },
      target => { Reflect.deleteProperty(target, 'certified') },
      target => { target.records = [{}] },
      target => { target.executions = [] },
      target => { Reflect.deleteProperty(target, 'executions') },
      target => { target.executions = [target.executions[0]!] },
      target => { target.executions = [...target.executions, target.executions[0]!] },
      target => { target.executions[1]!.artifactName = target.executions[0]!.artifactName },
      target => { target.executions[1]!.artifactName = 'unknown-package' },
      target => { target.executions[0]!.caseId = 'ACC-HOST-005' },
      target => { target.executions[0]!.version = '0.2.3-alpha.4' },
      target => { target.executions[0]!.envVersion = '0.2.3-alpha.4' },
      target => { target.executions[0]!.mode = 'enhanced' },
      target => { target.executions[0]!.backend = 'seatbelt' },
      target => { target.executions[0]!.sealed = true },
      target => { target.executions[0]!.status = 'pass' },
      target => { target.executions[1]!.status = 'fail' },
      target => { target.executions[0]!.infrastructureFailure = true },
      target => { target.executions[0]!.diagnostics = { failureCount: 1 } },
      target => { target.executions[0]!.observation = 'real CLI Host passed' },
      target => { target.executions[0]!.reason = 'backend unavailable' },
      target => { target.executions[0] = null as unknown as typeof target.executions[0] },
      (_target, _sourcePair, sourceRunner) => { sourceRunner.arch = 'arm64' },
      (_target, _sourcePair, sourceRunner) => { sourceRunner.node = '24.22.2' },
      (_target, _sourcePair, sourceRunner) => { sourceRunner.platform = 'darwin' },
    ]
    for (const mutate of mutations) {
      const alteredProbe = structuredClone(probe)
      const alteredPair = structuredClone(pair)
      const alteredRunner = { ...runner }
      mutate(alteredProbe, alteredPair, alteredRunner)
      let message = ''
      let code: unknown
      try {
        verifier.assertCliProbe('linux', alteredProbe, [], alteredPair, alteredRunner, { profile: 'dsh-0.2.2-rc.5', activeProbe: true })
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
        code = error instanceof Error && 'code' in error ? error.code : undefined
      }
      expect(message).toMatch(/CLI probe/u)
      expect(message).not.toContain('independent managed CLI observations unavailable')
      expect(code).toBeUndefined()
    }
  })

  it('rejects contradictory observation and reason combinations for missing observations', async () => {
    const fixture = await zeroRecordProbeFixture({ profile: 'dsh-0.2.2-rc.5' })
    const verifier = await probeVerifier(fixture.root)
    const missingReason = 'independent managed CLI observations unavailable'
    const missingCode = CLI_PROBE_MISSING_OBSERVATIONS
    const base = structuredClone(fixture.probe)
    base.executions = base.executions.map(({ observation: _observation, ...execution }) => ({
      ...execution,
      reason: missingReason,
    }))
    let baseCode: unknown
    try {
      verifier.assertCliProbe('linux', base, [], fixture.pair, fixture.runner, {
        profile: 'dsh-0.2.2-rc.5', activeProbe: true,
      })
    } catch (error) {
      baseCode = error instanceof Error && 'code' in error ? error.code : undefined
    }
    expect(baseCode).toBe(missingCode)
    const cases: [string, (probe: typeof base) => void][] = [
      ['lost process ownership', probe => { for (const execution of probe.executions) execution.observation = 'lost process ownership' }],
      ['first stop failed', probe => { for (const execution of probe.executions) execution.observation = 'first stop failed' }],
      ['non-public pass observation', probe => { for (const execution of probe.executions) execution.observation = 'real CLI Host passed' }],
      ['pending plan precondition', probe => {
        for (const execution of probe.executions) {
          execution.observation = 'pending plan requires the supervised CLI command and receipt ports'
        }
      }],
      ['enhanced precondition', probe => {
        for (const execution of probe.executions) {
          execution.observation = 'CLI Host preconditions are not satisfied: Enhanced activation is not exposed by the real CLI Host; only Native mode can be certified'
        }
      }],
      ['cleanup error', probe => {
        for (const execution of probe.executions) {
          execution.observation = missingReason
          execution.cleanup = { residue: false, cleanupError: 'scratch root removal failed' }
        }
      }],
      ['explicit infrastructure flag', probe => {
        for (const execution of probe.executions) {
          execution.observation = missingReason
          execution.infrastructureFailure = true
        }
      }],
      ['one package lost ownership', probe => { probe.executions[0]!.observation = 'lost process ownership' }],
    ]
    for (const [label, mutate] of cases) {
      const altered = structuredClone(base)
      mutate(altered)
      let message = ''
      let code: unknown
      try {
        verifier.assertCliProbe('linux', altered, [], fixture.pair, fixture.runner, {
          profile: 'dsh-0.2.2-rc.5', activeProbe: true,
        })
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
        code = error instanceof Error && 'code' in error ? error.code : undefined
      }
      expect(message, label).toMatch(/CLI probe/u)
      expect(message, label).not.toContain('independent managed CLI observations unavailable')
      expect(code, label).toBeUndefined()
    }
  })

  it('rejects branch-profile mismatches and reduced denominators in zero-record coverage', async () => {
    const rc5 = await zeroRecordProbeFixture({ profile: 'dsh-0.2.2-rc.5' })
    const full = await zeroRecordProbeFixture({ profile: 'full' })
    const rc5Verifier = await probeVerifier(rc5.root)
    const fullVerifier = await probeVerifier(full.root)
    const branchCases = [
      [rc5, rc5Verifier, { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' }],
      [full, fullVerifier, { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/develop' }],
    ] as const
    for (const [fixture, verifier, env] of branchCases) {
      let code: unknown
      try {
        verifier.assertCliProbe('linux', fixture.probe, [], fixture.pair, fixture.runner, { env, activeProbe: true })
      } catch (error) {
        code = error instanceof Error && 'code' in error ? error.code : undefined
      }
      expect(code).toBeUndefined()
    }
    const selfReported = structuredClone(rc5.probe)
    selfReported.coverage.profile.id = 'full'
    let selfCode: unknown
    try {
      rc5Verifier.assertCliProbe('linux', selfReported, [], rc5.pair, rc5.runner, { profile: 'dsh-0.2.2-rc.5', activeProbe: true })
    } catch (error) {
      selfCode = error instanceof Error && 'code' in error ? error.code : undefined
    }
    expect(selfCode).toBeUndefined()
    const reduced = structuredClone(rc5.probe)
    const target = reduced.coverage.verdicts.find(verdict => verdict.targetId === rc5.targetId)
    if (!target) throw new Error('fixture target verdict missing')
    reduced.coverage.verdicts = [target]
    reduced.coverage.targets = 1
    reduced.coverage.requirements = target.required
    reduced.coverage.missing = [rc5.targetId]
    reduced.coverage.missingRequirements = [...target.missing]
    reduced.coverage.profile = { ...reduced.coverage.profile, expectedTargets: 1, expectedSlots: target.required }
    reduced.coverage.frozen = { ...reduced.coverage.frozen, targets: 1, requirements: target.required }
    reduced.coverage.counts = {
      ...reduced.coverage.counts,
      targets: 1, requirements: target.required, missing: 1, missingTargets: 1,
      missingRequirements: target.missing.length,
    }
    reduced.coverage.distributions = { ...reduced.coverage.distributions, NOT_RUN: 1 }
    let reducedCode: unknown
    try {
      rc5Verifier.assertCliProbe('linux', reduced, [], rc5.pair, rc5.runner, { profile: 'dsh-0.2.2-rc.5', activeProbe: true })
    } catch (error) {
      reducedCode = error instanceof Error && 'code' in error ? error.code : undefined
    }
    expect(reducedCode).toBeUndefined()
  })

  it('rejects compiler tampering, missing active originals, and archived probes', async () => {
    const profile = 'dsh-0.2.2-rc.5'
    const compilerFixture = await zeroRecordProbeFixture({ profile })
    const compilerVerifier = await probeVerifier(compilerFixture.root)
    let baselineCode: unknown
    try {
      compilerVerifier.assertCliProbe('linux', compilerFixture.probe, [], compilerFixture.pair, compilerFixture.runner, { profile })
    } catch (error) {
      baselineCode = error instanceof Error && 'code' in error ? error.code : undefined
    }
    expect(baselineCode).toBeUndefined()
    try {
      compilerVerifier.assertCliProbe('linux', compilerFixture.probe, [], compilerFixture.pair, compilerFixture.runner, { profile, activeProbe: true })
    } catch (error) {
      baselineCode = error instanceof Error && 'code' in error ? error.code : undefined
    }
    expect(baselineCode).toBe(CLI_PROBE_MISSING_OBSERVATIONS)

    // Single-field compiler tamper: the active manifest and probe pair agree on
    // the altered version, but the independently installed TypeScript does not.
    const actualCompiler = compilerFixture.raw.provenance.toolchain.compiler
    const tamperedCompiler = actualCompiler === '6.0.2' ? '6.0.3' : '6.0.2'
    const compilerRaw = structuredClone(compilerFixture.raw)
    compilerRaw.provenance.toolchain.compiler = tamperedCompiler
    writeFileSync(join(compilerFixture.directory, 'manifest.json'), JSON.stringify(compilerRaw))
    const compilerPair = normalizeDualManifest(compilerFixture.directory, compilerRaw)

    const lockFixture = await zeroRecordProbeFixture({ profile })
    const lockVerifier = await probeVerifier(lockFixture.root)
    const lockRaw = structuredClone(lockFixture.raw)
    lockRaw.provenance.toolchain.lockfileSha256 = '0'.repeat(64)
    writeFileSync(join(lockFixture.directory, 'manifest.json'), JSON.stringify(lockRaw))
    const lockPair = normalizeDualManifest(lockFixture.directory, lockRaw)

    const missing = await zeroRecordProbeFixture({ profile })
    const missingVerifier = await probeVerifier(missing.root)
    rmSync(join(missing.directory, 'scoped.tgz'))
    const tampered = await zeroRecordProbeFixture({ profile })
    const tamperedVerifier = await probeVerifier(tampered.root)
    const tamperedBytes = readFileSync(join(tampered.directory, 'alias.tgz'))
    tamperedBytes[0] = tamperedBytes[0]! ^ 1
    writeFileSync(join(tampered.directory, 'alias.tgz'), tamperedBytes)

    const archived = await zeroRecordProbeFixture({ profile })
    const archivedVerifier = await probeVerifier(archived.root)
    expect(archived.archivePair.directory).not.toBe(archived.pair.directory)
    const cases = [
      { fixture: missing, verifier: missingVerifier, pair: missing.pair, options: { profile, activeProbe: true } },
      { fixture: tampered, verifier: tamperedVerifier, pair: tampered.pair, options: { profile, activeProbe: true } },
      { fixture: compilerFixture, verifier: compilerVerifier, pair: compilerPair, options: { profile, activeProbe: true } },
      { fixture: lockFixture, verifier: lockVerifier, pair: lockPair, options: { profile, activeProbe: true } },
      // Real archived manifest/tarballs do not satisfy the active original
      // path even when a caller requests active-probe continuation.
      { fixture: archived, verifier: archivedVerifier, pair: archived.archivePair, options: { profile, activeProbe: true } },
      // The aggregation call shape omits activeProbe, so missing CLI evidence
      // is rejected without continuation classification.
      { fixture: archived, verifier: archivedVerifier, pair: archived.pair, options: { profile } },
    ]
    for (const { fixture, verifier, pair, options } of cases) {
      let message = ''
      let code: unknown
      try {
        verifier.assertCliProbe('linux', fixture.probe, [], pair, fixture.runner, options)
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
        code = error instanceof Error && 'code' in error ? error.code : undefined
      }
      expect(message).toMatch(/CLI probe/u)
      expect(message).not.toContain('independent managed CLI observations unavailable')
      expect(code).toBeUndefined()
    }
  })

  it('classifies the three-platform missing-observation shape with isolated active checkouts', async () => {
    const checkedCommit = 'd0e90bcf5fc90d2a2d2df7e18440e0cc2f5aebca'
    const checkedTree = '5d8cb15032d240d4feb9ea4b4c7e29a95e6f7621'
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const fixture = await zeroRecordProbeFixture({
        platform, profile: 'dsh-0.2.2-rc.5', testedCommit: checkedCommit, testedTree: checkedTree,
      })
      const verifier = await probeVerifier(fixture.root)
      let code: unknown
      try {
        verifier.assertCliProbe(platform, fixture.probe, [], fixture.pair, fixture.runner, {
          profile: 'dsh-0.2.2-rc.5', activeProbe: true,
        })
      } catch (error) {
        code = error instanceof Error && 'code' in error ? error.code : undefined
      }
      expect(code, platform).toBe(CLI_PROBE_MISSING_OBSERVATIONS)
    }
  })

  it('diagnoses a missing aggregate shard and preserves the original evidence', async () => {
    const { testedCommit: commit, testedTree: tree } = gitIdentity()
    const workflow = { runId: '123456', attempt: 3 }
    const root = mkdtempSync(join(tmpdir(), 'shards-missing-'))
    try {
      const evidence = join(root, 's66-evidence')
      const darwin = join(evidence, 's66-evidence-darwin')
      const linux = join(evidence, 's66-evidence-linux')
      mkdirSync(darwin, { recursive: true })
      mkdirSync(linux, { recursive: true })
      const original = join(linux, 'original.json')
      writeFileSync(original, '{"kept":true}\n')
      const output = join(root, 'coverage.json')
      const request = { ...workflow, sha: commit, tree, aggregate: output, requireCertified: true }
      await expect(verifyWorkflow(evidence, request)).rejects.toThrow('missing platform artifact for win32')
      expect(existsSync(output)).toBe(false)
      expect(readFileSync(original, 'utf8')).toBe('{"kept":true}\n')
      expect(existsSync(darwin)).toBe(true)
      const win32 = join(evidence, 's66-evidence-win32')
      mkdirSync(win32, { recursive: true })
      writeFileSync(join(darwin, 's66-meta.json'), '{}\n')
      writeFileSync(join(linux, 's66-meta.json'), '{}\n')
      await expect(verifyWorkflow(evidence, request)).rejects.toThrow('missing platform artifact for win32')
      expect(existsSync(output)).toBe(false)
      const cli = spawnSync(process.execPath, ['scripts/ci/verify-s66-evidence.mjs', evidence, '--aggregate', output, '--require-certified'], {
        encoding: 'utf8',
        env: { ...process.env, GITHUB_SHA: commit, GITHUB_RUN_ID: workflow.runId, GITHUB_RUN_ATTEMPT: String(workflow.attempt) },
      })
      expect(cli.status).toBe(1)
      expect(cli.stderr).toContain('[ci:s66-evidence] missing platform artifact for win32')
      expect(existsSync(output)).toBe(false)
      expect(readFileSync(original, 'utf8')).toBe('{"kept":true}\n')
      rmSync(evidence, { recursive: true, force: true })
      await expect(verifyWorkflow(evidence, request)).rejects.toThrow('missing platform artifact for darwin, linux, win32')
      expect(existsSync(output)).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('recomputes cross-platform coverage and rejects changed archives and unsupported claims', async () => {
    const root = mkdtempSync(join(tmpdir(), 'shards-'))
    // A real checkout identity anchors the upload comparison. These isolated
    // test archives lack any management proof and can only yield a rejection.
    const { testedCommit: COMMIT, testedTree: TREE } = gitIdentity()
    const dirs = new Map<string, string>()
    const plan = buildCertificationRequirements(undefined, { profile: 'full' })
    const digest = (text: string) => createHash('sha256').update(text).digest('hex')
    const row = input()
    const runnerChanges = [{ arch: 'x64' }, { node: '24.22.2' }, { abi: '140' }, { osBuild: 'Darwin 24.5.0' }]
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
      // Write Darwin last so every probe mutation sees all three original shards.
      for (const platform of ['linux', 'win32', 'darwin'] as const) {
        const dir = join(root, 's66-evidence', 's66-evidence-' + platform)
        dirs.set(platform, dir)
        const runs = join(dir, 'certification/runs')
        mkdirSync(runs, { recursive: true })
        const save = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value))
        const pair = dualFixture(COMMIT, TREE, packages, {
          core, scoped: rowsDigest(scopedRows), alias: rowsDigest(aliasRows),
          libDigest: row.build.libDigest, inputDigest: row.build.inputDigest, lockfileSha256: row.build.lockfileSha256,
        })
        save('dual-manifest.json', pair)
        // The aggregator cannot use its own CPU or Node version for any shard.
        const runner = {
          platform, arch: platform === 'darwin' ? 'arm64' : 'x64',
          osBuild: { darwin: 'Darwin 24.6.0', linux: 'Linux 6.8.0-101-azure', win32: 'Windows_NT 10.0.26100' }[platform],
          node: platform === 'linux' ? '24.22.2' : '24.22.3', abi: '137',
        }
        const records = [false, true].flatMap(registry => packages.map(pkg => {
          writeFileSync(join(dir, pkg.tarball), readFileSync(join(root, pkg.tarball)))
          const runId = randomUUID()
          const record = createCertificationRecord(input({
            runId, specCommit: COMMIT, testedCommit: COMMIT, testedTree: TREE, targetId: 'CT-cli-' + platform + '-rc5',
            obligations: registry || platform === 'darwin' ? [] : [platform === 'linux' ? 'VOR-06' : 'VOR-07'],
            caseId: registry ? 'ACC-HOST-005' : { darwin: 'ACC-PLAT-010', linux: 'ACC-PLAT-001', win32: 'ACC-PLAT-004' }[platform],
            environment: { ...row.environment, ...runner, host: 'cli', backend: { darwin: 'seatbelt', linux: 'bwrap', win32: 'windows-acl' }[platform] },
            build: { ...row.build, flagsDigest: certificationFlagsDigest(pair.build, runner) },
            artifact: { ...row.artifact, sourceCommit: COMMIT, sourceTree: TREE, coreDigest: core, name: pkg.name, bytes: pkg.bytes, tarballSha256: pkg.sha256,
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
          schema: 1, sha: COMMIT, tree: TREE, ...runner, ...workflow,
          manifestSha256: digest(JSON.stringify(pair)), registrySha256: digest(JSON.stringify({ schema: 1, records })),
        })
        const references = records.slice(0, 2).map(record => ({
          runId: record.runId, targetId: record.targetId, caseId: record.caseId, digest: record.digest, status: record.status,
          artifactName: record.artifact.name, artifactVersion: record.artifact.version, archive: record.archive.path,
          dshVersion: record.environment.dshVersion, mode: record.environment.mode, backend: record.environment.backend,
          sourceMapping: record.sourceMapping,
        }))
        const version = '0.2.2-rc.5'
        const runtime = {
          platform, arch: runner.arch, nodeVersion: runner.node,
          matrix: false, dshVersion: version, versions: { [version]: { version } },
        }
        const manifest = normalizeDualManifest(dir, pair)
        const probe = {
          schema: 1, targetId: 'CT-cli-' + platform + '-rc5', host: 'cli', platform, status: 'BLOCKED',
          preflight: { ok: true, reasons: [], details: {
            testedCommit: COMMIT, testedTree: TREE, dirty: false, runtime, baseRuntime: structuredClone(runtime),
            artifacts: packages.map(({ name, version, sha256, bytes }) => ({ name, version, tarballSha256: sha256, bytes })),
          } },
          records: references, executions: references.map(({ caseId, artifactName, mode, backend, runId }) =>
            ({ caseId, artifactName, mode, backend, runId, version, envVersion: version, sealed: true, status: 'pass' })),
        }
        save('cli-rc5.json', probe)
        expect(() => assertCliProbe(platform, probe, records, manifest, runner)).not.toThrow()
        for (const field of ['records', 'executions'] as const) {
          for (const change of [{ backend: 'other' }, { caseId: 'ACC-HOST-005' }, { runId: records[2]!.runId },
            { artifactName: references[1]!.artifactName }, { mode: 'enhanced' }]) {
            const altered = structuredClone(probe)
            Object.assign(altered[field][0]!, change)
            expect(() => assertCliProbe(platform, altered, records, manifest, runner)).toThrow('missing sealed CLI probe')
          }
        }
        expect(() => assertCliProbe(platform, probe, records.map(record => ({
          ...record, environment: { ...record.environment, backend: 'other' },
        })), manifest, runner)).toThrow('missing sealed CLI probe')
        const verdicts = assessCertificationCoverage(records, plan.targets, { ...plan, artifactManifest: manifest })
        const check = {
          schema: 1, status: 'NOT_RUN', staleRecords: 0, currentRecords: 4, records: 4, testedCommit: COMMIT, testedTree: TREE,
          profile: plan.profile, targets: verdicts.length, requirements: plan.requirements.length,
          covered: verdicts.reduce((sum, row) => sum + row.covered, 0), certified: 0, certification: false, verdicts,
        }
        save('certification-check.json', check)
        const gates = Object.fromEntries(['schema', 'completeness', 'evidence', 'condition', 'consistency', 'regression']
          .map(id => [id, { ok: false }]))
        save('formal-certification.json', {
          ok: false, errors: ['formal certification failed'], testedCommit: COMMIT, testedTree: TREE, certification: check,
          capability: { ok: false, gates, managedIndexSha256: null, errors: ['missing independent management approval and observations'] },
        })
        if (platform === 'darwin') {
          for (const change of runnerChanges) {
            const altered = structuredClone(probe)
            for (const view of [altered.preflight.details.baseRuntime, altered.preflight.details.runtime]) {
              view.arch = change.arch ?? runner.arch
              view.nodeVersion = change.node ?? runner.node
            }
            // Even matching runtime views and metadata cannot replace the sealed environment.
            expect(() => assertCliProbe(platform, altered, records, manifest, { ...runner, ...change }))
              .toThrow('missing sealed CLI probe')
          }
          const alpha = '0.2.3-alpha.4'
          const mutations: ((report: typeof probe) => void)[] = [
            report => { report.executions[1]!.version = alpha },
            report => { report.executions[1]!.envVersion = alpha },
            report => { report.preflight.details.dirty = true },
            report => { report.preflight.details.testedCommit = 'a'.repeat(40) },
            report => { report.preflight.details.testedTree = 'b'.repeat(40) },
            report => { report.preflight.details.runtime.arch = 'x64' },
            report => { report.preflight.details.baseRuntime.arch = 'x64' },
            report => { report.preflight.details.runtime.nodeVersion = '24.22.2' },
            report => { report.preflight.details.baseRuntime.nodeVersion = '24.22.2' },
            report => { Reflect.deleteProperty(report.preflight.details.runtime, 'arch') },
            report => { Reflect.deleteProperty(report.preflight.details.baseRuntime, 'nodeVersion') },
            report => {
              for (const view of [report.preflight.details.baseRuntime, report.preflight.details.runtime]) {
                view.arch = 'x64'
                view.nodeVersion = '24.22.2'
              }
            },
            report => { report.preflight.details.runtime.dshVersion = alpha },
            report => { report.preflight.details.baseRuntime.versions[version]!.version = alpha },
            report => { report.preflight.details.artifacts = [] },
            report => { report.preflight.details.artifacts[1] = report.preflight.details.artifacts[0]! },
            report => { report.preflight.details.artifacts[1]!.bytes++ },
            report => { report.preflight.details.artifacts[1]!.version = '0.0.0' },
            report => { report.preflight.details.artifacts[1]!.tarballSha256 = HASH('a') },
          ]
          for (const mutate of mutations) {
            const altered = structuredClone(probe)
            mutate(altered)
            expect(() => assertCliProbe(platform, altered, records, manifest, runner)).toThrow(/CLI probe/u)
            save('cli-rc5.json', altered)
            await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow }))
              .rejects.toThrow(/CLI probe/u)
          }
          save('cli-rc5.json', probe)
        }
      }
      const aggregate = await aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow })
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow, attempt: 1 }))
        .rejects.toThrow('meta attempt mismatch')
      const runnerFile = join(dirs.get('darwin')!, 's66-meta.json')
      const runner = readFileSync(runnerFile, 'utf8')
      for (const change of runnerChanges) {
        writeFileSync(runnerFile, JSON.stringify({ ...JSON.parse(runner), ...change }))
        await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow }))
          .rejects.toThrow('sealed record identity mismatch')
      }
      writeFileSync(runnerFile, runner)
      expect(aggregate).toMatchObject({ ...workflow, profile: 'full', records: 12, certified: 0, targets: 19, covered: 18 })
      expect(aggregate.formal).toMatchObject({ ok: false, certified: 0, targets: 19 })
      expect(aggregate.capability.ok).toBe(false)
      expect(aggregate.capability.errors).toContain('missing independent management approval and observations')
      expect(aggregate.capability.managedIndexSha256).toBeNull()
      const rejected = join(root, 's66-coverage.json')
      for (const fields of [{ unknown: 'diagnostic' }, { errors: ['free text'] }, { gates: { schema: { issues: ['private'] } } }]) {
        expect(() => writeAggregateReport(rejected, { ...aggregate, capability: { ...aggregate.capability, ...fields } }))
          .toThrow('unsafe aggregate diagnostics withheld')
      }
      for (const change of [{ sha: undefined }, { tree: null }, { runId: undefined }, { attempt: 0 }, { capability: {} },
        { shards: [null, null, null] }, { shards: Array(3).fill(aggregate.shards[0]) },
        { shards: aggregate.shards.map(row => ({ ...row, manifestSha256: undefined })) }]) {
        expect(() => writeAggregateReport(rejected, { ...aggregate, ...change })).toThrow('unsafe aggregate diagnostics withheld')
      }
      writeAggregateReport(rejected, aggregate)
      checkFailurePublication(root, rejected, COMMIT, workflow, aggregate)
      checkAtomicPublication(root, rejected)
      // The strict profile also retains an intact failure. Only the coverage
      // projections differ, the input records and missing approval are unchanged.
      const rc5 = buildCertificationRequirements(undefined, { profile: 'dsh-0.2.2-rc.5' })
      const originals = new Map<string, Buffer>()
      for (const dir of dirs.values()) {
        for (const name of ['certification-check.json', 'formal-certification.json']) {
          const file = join(dir, name)
          const original = readFileSync(file)
          originals.set(file, original)
          const report = JSON.parse(original.toString())
          const check = name === 'certification-check.json' ? report : report.certification
          const records = JSON.parse(readFileSync(join(dir, 'certification/index.json'), 'utf8')).records
          const artifactManifest = normalizeDualManifest(dir, JSON.parse(readFileSync(join(dir, 'dual-manifest.json'), 'utf8')))
          const verdicts = assessCertificationCoverage(records, rc5.targets, { ...rc5, artifactManifest })
          Object.assign(check, { profile: rc5.profile, targets: verdicts.length, requirements: rc5.requirements.length,
            covered: verdicts.reduce((sum, row) => sum + row.covered, 0), verdicts })
          writeFileSync(file, JSON.stringify(report))
        }
      }
      const strict = await aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'dsh-0.2.2-rc.5', ...workflow })
      expect(strict.formal.ok).toBe(false)
      expect(strict.capability.managedIndexSha256).toBeNull()
      const strictRejected = join(root, 'rc5-coverage.json')
      writeAggregateReport(strictRejected, strict)
      checkFailurePublication(root, strictRejected, COMMIT, workflow, strict)
      for (const [file, original] of originals) writeFileSync(file, original)
      expect(() => writeAggregateReport(rejected, aggregate)).toThrow(/EEXIST/u)
      expect(readFileSync(rejected, 'utf8')).toBe(JSON.stringify(aggregate, null, 2) + '\n')
      // Reject reuse of the original shard as its own authorization before
      // opening any management index. No independent approval is available.
      const first = aggregate.shards[0]!
      for (const authorizationSha256 of [first.metaSha256, first.registrySha256, first.manifestSha256]) {
        const managedSource = {
          inspectManagedEvidence: () => ({ authorizationSha256 }),
          readManagedEvidence: () => { throw new Error('unexpected index read') },
        }
        await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow, managedSource }))
          .rejects.toThrow('shard evidence cannot authorize its own use')
      }
      for (const shard of aggregate.shards) {
        const manifest = readFileSync(join(dirs.get(shard.platform)!, 'dual-manifest.json'), 'utf8')
        expect(shard.manifestSha256).toBe(digest(manifest))
        expect(shard.artifacts.map(entry => entry.coreDigest)).toEqual([core, core])
        expect(shard.artifacts.map(entry => entry.packageDigest)).toEqual([rowsDigest(scopedRows), rowsDigest(aliasRows)])
        expect(shard.artifacts.some(entry => 'tarball' in entry)).toBe(false)
      }
      const firstManifest = join(dirs.get('darwin')!, 'dual-manifest.json')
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
      const index = join(dirs.get('darwin')!, 'certification/index.json')
      const retained = readFileSync(index, 'utf8')
      writeFileSync(index, retained + '\n')
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow }))
        .rejects.toThrow('conflicts with this workflow attempt')
      writeFileSync(index, retained)
      const lane = join(dirs.get('linux')!, 'certification-lanes.json')
      const original = readFileSync(lane)
      writeFileSync(lane, JSON.stringify({ results: [] }))
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow })).rejects.toThrow('missing sealed Registry lane')
      writeFileSync(lane, original)
      writeFileSync(archive, '[]\n')
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow })).rejects.toThrow('archive sha256 mismatch')
      writeFileSync(archive, '{}\n')
      const file = join(dirs.get('linux')!, 'certification-check.json')
      const forged = JSON.parse(readFileSync(file, 'utf8'))
      const formalFile = join(dirs.get('linux')!, 'formal-certification.json')
      const formalBytes = readFileSync(formalFile)
      const different = JSON.parse(formalBytes.toString())
      const rows = different.certification.verdicts
      const partial = rows.find((row: { covered: number }) => row.covered > 0)
      partial.covered--
      rows.find((row: { covered: number }) => row !== partial && row.covered === 0).covered++
      writeFileSync(formalFile, JSON.stringify(different))
      await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow }))
        .rejects.toThrow('formal and registry coverage mismatch')
      writeFileSync(formalFile, formalBytes)
      for (const fields of [{ covered: 0 }, { requirements: 558 }, { profile: undefined }]) {
        writeFileSync(file, JSON.stringify({ ...forged, ...fields }))
        await expect(aggregateSealedEvidence(dirs, COMMIT, TREE, { profile: 'full', ...workflow }))
          .rejects.toThrow('invalid shard certification totals or profile')
      }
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
