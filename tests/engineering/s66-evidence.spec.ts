import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { artifactFlagsDigest, currentDualManifest } from '../../scripts/lib/artifact-parity.mjs'
import { buildCertificationRequirements } from '../../scripts/lib/certification-requirements.mjs'
import { certificationFlagsDigest, normalizeDualManifest } from '../../scripts/lib/certification.mjs'
import { artifactKey } from '../../scripts/lib/artifact-store.mjs'
import { dualFixture } from '../support/certification-artifact.ts'
import { stagePair } from '../../scripts/ci/shared-pair.mjs'
import { checkFormalCertification } from '../../scripts/check-formal-certification.mjs'
import { assertRestoredPair, certifyManagedStage6, reconcile } from '../../scripts/check-stage6-product.mjs'
import { aggregateSealedEvidence, assertManagedCandidate, completeAggregateFile, verifyS66Evidence as verifyWorkflow, writeAggregateReport } from '../../scripts/ci/verify-s66-evidence.mjs'

const workflow = { runId: '123456', attempt: 3 }
const runner = { node: '24.22.3', abi: '137', osBuild: '24.6.0', arch: 'x64' }
const verifyS66Evidence = (root: string, options: { sha: string; tree: string; profile?: string }) =>
  verifyWorkflow(root, { ...workflow, ...options })
const SHA = 'a'.repeat(40)
const TREE = 'b'.repeat(40)
const SCOPED = '@dsh-electron/dsh-plugin-multi-root-workspace'
const ALIAS = 'dsh-plugin-multi-root-workspace'
const TARGETS: { id: string; host: string }[] = JSON.parse(
  readFileSync(new URL('../../scripts/acceptance/certification.json', import.meta.url), 'utf8'),
).targets
const TARGET_IDS = TARGETS.map(target => target.id)
const full = buildCertificationRequirements(undefined, { profile: 'full' })
const rc5 = buildCertificationRequirements(undefined, { profile: 'dsh-0.2.2-rc.5' })
const FORMAL_GATES = ['schema', 'completeness', 'evidence', 'condition', 'consistency', 'regression']
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 's66-evidence-'))
  roots.push(root)
  return root
}

function hash(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

interface FixtureOptions {
  tamperTarball?: boolean
  capabilitySupportedOnFailure?: boolean
  certificationWithoutTargets?: boolean
  divergentWindowsLib?: boolean
  divergentBytes?: boolean
  divergentWindowsInput?: boolean
  divergentWindowsDependencyGraph?: boolean
  divergentIsolation?: boolean
  missingProvenance?: boolean
  missingIsolation?: boolean
  dirtySource?: boolean
  testModulesPositive?: boolean
  isolationFailures?: boolean
  tamperParity?: boolean
  tamperPackedDual?: boolean
  missingArtifactParity?: boolean
  missingPackedDual?: boolean
  aliasDigestMismatch?: boolean
  missingCertificationLanes?: boolean
  missingCertificationCheck?: boolean
  missingCapabilityGenerate?: boolean
  missingFormalCertification?: boolean
  tamperLanesCommit?: boolean
  tamperLanesTree?: boolean
  lanesMissingTarget?: boolean
  lanesDuplicateTarget?: boolean
  lanesBlockedCertified?: boolean
  lanesForgedCertified?: boolean
  lanesAllPassClaim?: boolean
  lanesForgedPass?: boolean
  lanesPartialCertified?: boolean
  lanesUnbackedCertified?: boolean
  lanesTuiSourceUnverifiedPass?: boolean
  lanesTuiPassWithoutReason?: boolean
  certificationCheckCertificationWithoutTargets?: boolean
  certificationCheckTargetMismatch?: boolean
  certificationCheckMissingVerdict?: boolean
  certificationCheckCommitMismatch?: boolean
  capabilityGenerateNotOk?: boolean
  forgedFormalOk?: boolean
  forgedFormalCapabilityOk?: boolean
  formalSupportedOnFailure?: boolean
  formalTuiSupported?: boolean
  formalCommitMismatch?: boolean
  formalTreeMismatch?: boolean
  capabilitySupportedWhileFormalFails?: boolean
}

function capabilityGate(name: string, ok: boolean) {
  return {
    gate: name,
    ok,
    code: ok ? 'ok' : 'capability-incomplete',
    issues: ok ? [] : [{ pointer: '/', reason: `missing verified evidence for ${name}` }],
    positive: ok ? 1 : 0,
    negative: ok ? 0 : 1,
  }
}

function fixture(options: FixtureOptions & { targets?: typeof TARGETS } = {}): string {
  const root = scratch()
  const fixtureTargets = options.targets ?? TARGETS
  const fixtureTargetIds = fixtureTargets.map(target => target.id)
  const plan = fixtureTargets.length === 11 ? rc5 : full
  const totals = { profile: plan.profile, requirements: plan.requirements.length, covered: 0 }
  const required = (id: string) => plan.requirements.filter(row => row.targetId === id).length
  for (const platform of ['darwin', 'linux', 'win32']) {
    const directory = join(root, `s66-evidence-${platform}`)
    mkdirSync(directory, { recursive: true })
    const scoped = Buffer.from(options.divergentBytes && platform === 'linux' ? 'other' : 'scoped')
    const alias = Buffer.from('alias')
    const scopedSha = hash(scoped)
    const aliasSha = hash(alias)
    const inputDigest = options.divergentWindowsInput === true && platform === 'win32' ? '0'.repeat(64) : 'd'.repeat(64)
    const libDigest = options.divergentWindowsLib === true && platform === 'win32' ? '0'.repeat(64) : 'e'.repeat(64)
    const normalizedDigest = 'f'.repeat(64)
    const dependencyGraphDigest = options.divergentWindowsDependencyGraph === true && platform === 'win32' ? '0'.repeat(64) : '4'.repeat(64)
    writeFileSync(join(directory, 'scoped.tgz'), options.tamperTarball === true && platform === 'linux' ? Buffer.from('tampered') : scoped)
    writeFileSync(join(directory, 'alias.tgz'), alias)
    const pair = dualFixture(SHA, TREE, [
      { name: SCOPED, version: '1.0.0', tarball: 'scoped.tgz', sha256: scopedSha, bytes: scoped.length },
      { name: ALIAS, version: '1.0.0', tarball: 'alias.tgz', sha256: aliasSha, bytes: alias.length },
    ], { inputDigest, libDigest, core: normalizedDigest, scoped: '1'.repeat(64), alias: '2'.repeat(64), memberCount: 416 })
    const manifest = {
      schema: 1, build: pair.build, packages: pair.packages,
      source: { tarball: 'build.tar.gz', sha256: '5'.repeat(64), bytes: 12, reused: true },
      normalized: { ...pair.normalized, allowedDifferences: [] },
      ...(options.missingProvenance === true ? {} : {
        provenance: {
          ...pair.provenance,
          source: { ...pair.provenance.source, dirty: options.dirtySource === true },
          dependencyGraph: {
            digest: dependencyGraphDigest,
            moduleCount: 120,
            testModules: options.testModulesPositive === true && platform === 'win32' ? 1 : 0,
          },
        },
      }),
      ...(options.missingIsolation === true ? {} : {
        isolation: {
          ok: true,
          failures: options.isolationFailures === true ? ['isolation failure'] : [],
          checks: [
            { id: 'scoped-no-test-files', ok: true },
            { id: 'alias-no-test-files', ok: true },
            ...(options.divergentIsolation === true && platform === 'linux' ? [{ id: 'linux-only-check', ok: true }] : []),
          ],
          packages: [
            { name: SCOPED, ok: true },
            { name: ALIAS, ok: true },
          ],
        },
      }),
    }
    writeFileSync(join(directory, 'dual-manifest.json'), JSON.stringify(manifest))
    const verification = {
      ok: true,
      memberCount: 416,
      comparisonDigest: normalizedDigest,
      normalizedDigest,
      scopedDigest: manifest.normalized.scopedDigest,
      aliasDigest: manifest.normalized.aliasDigest,
      scoped: { name: SCOPED, version: '1.0.0', memberCount: 416 },
      alias: { name: ALIAS, version: '1.0.0', memberCount: 416 },
      allowedDifferences: [],
    }
    const parity = {
      ok: true,
      command: 'check-artifact-parity',
      source: 'latest',
      directory: join(root, 'dual'),
      manifest: join(root, 'dual', 'manifest.json'),
      scoped: {
        name: SCOPED,
        version: '1.0.0',
        tarball: join(directory, 'scoped.tgz'),
        sha256: scopedSha,
        bytes: scoped.length,
      },
      alias: {
        name: ALIAS,
        version: '1.0.0',
        tarball: join(directory, 'alias.tgz'),
        sha256: options.aliasDigestMismatch === true && platform === 'linux' ? '9'.repeat(64) : aliasSha,
        bytes: alias.length,
      },
      build: manifest.build,
      normalized: {
        ...manifest.normalized,
        normalizedDigest: options.tamperParity === true && platform === 'linux' ? '0'.repeat(64) : normalizedDigest,
      },
      verification,
      types: { scoped: 'pass', alias: 'pass' },
    }
    if (options.missingArtifactParity !== true) {
      writeFileSync(join(directory, 'artifact-parity.json'), JSON.stringify(parity))
    }
    const packedDual = {
      ok: true,
      command: 'smoke-packed-dual',
      source: 'latest',
      directory: join(root, 'dual'),
      manifest: join(root, 'dual', 'manifest.json'),
      scoped: { name: SCOPED, version: '1.0.0', tarball: join(directory, 'scoped.tgz') },
      alias: { name: ALIAS, version: '1.0.0', tarball: join(directory, 'alias.tgz') },
      verification,
      consumption: {
        ok: true,
        packages: [
          {
            name: SCOPED,
            version: '1.0.0',
            packageDir: '/tmp/scoped',
            hostPeers: [],
            imported: [SCOPED],
            unexportedSpecifier: `${SCOPED}/lib/index.js`,
            unexportedRejected: true,
            unexportedCode: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
            rowSpecifiers: ['.'],
            clientLoaderIds: ['default'],
            resolvedRoot: '/tmp/scoped',
            installationClean: true,
          },
          {
            name: ALIAS,
            version: '1.0.0',
            packageDir: '/tmp/alias',
            hostPeers: [],
            imported: [ALIAS],
            unexportedSpecifier: `${ALIAS}/lib/index.js`,
            unexportedRejected: true,
            unexportedCode: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
            rowSpecifiers: ['.'],
            clientLoaderIds: ['default'],
            resolvedRoot: '/tmp/alias',
            installationClean: true,
          },
        ],
        negatives: {
          mixedInstall: {
            rejected: options.tamperPackedDual === true && platform === 'linux' ? false : true,
            failures: ['mixed installation'],
          },
          symlinkDrift: { rejected: true, failures: ['symlink drift'] },
          tamper: [
            { name: SCOPED, removed: 'lib/index.js', rejected: true, code: 'ERR_MODULE_NOT_FOUND', message: 'missing' },
            {
              name: ALIAS,
              removed: 'lib/index.js',
              rejected: options.tamperPackedDual === true && platform === 'linux' ? false : true,
              code: 'ERR_MODULE_NOT_FOUND',
              message: 'missing',
            },
          ],
        },
      },
    }
    if (options.missingPackedDual !== true) {
      writeFileSync(join(directory, 'packed-dual.json'), JSON.stringify(packedDual))
    }
    writeFileSync(join(directory, 'production-isolation.json'), JSON.stringify({
      ok: true,
      metafiles: { ok: true },
      packages: {
        scoped: { ok: true, packageName: SCOPED, chunks: { reachable: ['lib/index.js'], unreachable: [] }, failures: [] },
        alias: { ok: true, packageName: ALIAS, chunks: { reachable: ['lib/index.js'], unreachable: [] }, failures: [] },
      },
      failures: [],
    }))
    writeFileSync(join(directory, 'packed-dual-behavior.json'), JSON.stringify({
      ok: true,
      packages: [
        { kind: 'scoped', name: SCOPED, ok: true, exit: 0 },
        { kind: 'alias', name: ALIAS, ok: true, exit: 0 },
      ],
      failures: [],
    }))
    const lifecycleSteps = Object.fromEntries(['install', 'upgrade', 'rollback', 'uninstall', 'reinstall', 'failedInstall', 'finalRemove', 'residue'].map(name => [name, { ok: true }]))
    writeFileSync(join(directory, 'packed-lifecycle.json'), JSON.stringify({
      ok: true,
      packages: [
        { kind: 'scoped', name: SCOPED, ok: true, steps: lifecycleSteps, residue: { ok: true }, cleanup: { removed: true, kept: false } },
        { kind: 'alias', name: ALIAS, ok: true, steps: lifecycleSteps, residue: { ok: true }, cleanup: { removed: true, kept: false } },
      ],
      failures: [],
    }))
    writeFileSync(join(directory, 's66-meta.json'), JSON.stringify({ schema: 1, sha: SHA, tree: TREE, platform, ...workflow, ...runner,
      manifestSha256: hash(JSON.stringify(manifest)), registrySha256: hash('registry'),
    }))
    writeFileSync(join(directory, 'stage-exit.json'), JSON.stringify({
      gate: 'acceptance:stage-exit',
      mode: 'explicit-stage-exit',
      stage: 'S6-6',
      current: 'S6-6',
      status: 'PASS',
      certification: false,
      errors: [],
      due: { mappings: { total: 41, resolved: 41, pending: 0 } },
      sharedLogic: { executed: true, assertions: 3, passed: 3, failed: 0 },
      runtimeObligations: { executed: true, obligations: 3, passed: 3, failed: 0, tests: 4, passedTests: 4, failedTests: 0 },
      nativeRegistration: { required: { darwin: 1, linux: 1, win32: 1 } },
      acceptanceEvidence: { certification: false },
    }))
    writeFileSync(join(directory, 'certification-report.json'), JSON.stringify({
      schema: 1,
      testedCommit: SHA,
      testedTree: TREE,
      dirty: false,
      artifacts: [
        { name: SCOPED, tarballSha256: scopedSha, bytes: scoped.length },
        { name: ALIAS, tarballSha256: aliasSha, bytes: alias.length },
      ],
      artifactChecks: [
        { id: 'scripts/check-artifact-parity.mjs', result: 'pass' },
        { id: 'scripts/check-production-isolation.mjs', result: 'pass' },
        { id: 'scripts/smoke-packed-dual.mjs', result: 'pass' },
        { id: 'scripts/smoke-packed-dual-behavior.mjs', result: 'pass' },
        { id: 'scripts/verify-packed-lifecycle.mjs', result: 'pass' },
      ],
      certification: options.certificationWithoutTargets === true,
      certified: 0,
      targets: fixtureTargetIds.length,
      status: options.certificationWithoutTargets === true ? 'FAIL' : 'NOT_RUN',
    }))
    let capability
    if (options.capabilitySupportedWhileFormalFails === true) {
      capability = {
        ok: true,
        gates: { schema: { ok: true } },
        counts: { SUPPORTED: 1, UNVERIFIED: 54 },
        verdicts: { SUPPORTED: 1, UNVERIFIED: 54 },
        supported: 1,
      }
    } else if (options.capabilitySupportedOnFailure === true) {
      capability = { ok: false, gates: {}, counts: { SUPPORTED: 1 } }
    } else {
      capability = { ok: false, gates: {}, counts: { SUPPORTED: 0, UNVERIFIED: 55 } }
    }
    writeFileSync(join(directory, 'capability-check.json'), JSON.stringify(capability))

    let lanesResults: Array<Record<string, unknown>> = fixtureTargets.map(target => ({
      lane: `lane-${target.id.toLowerCase()}`,
      targetId: target.id,
      status: 'BLOCKED',
      reasons: [`no executable real-Host certification lane is implemented for ${target.host} target ${target.id}`],
      seconds: 0,
    }))
    let lanesCertification = false
    let lanesCertifiedTargets: number | undefined
    let lanesCertifiedCount: number | undefined
    let lanesCoverage: Record<string, unknown> | undefined
    let lanesStatus = 'NOT_RUN'
    if (options.lanesMissingTarget === true) lanesResults = lanesResults.slice(0, -1)
    if (options.lanesDuplicateTarget === true) {
      lanesResults[1] = { ...lanesResults[1]!, targetId: lanesResults[0]!.targetId }
    }
    if (options.lanesBlockedCertified === true) {
      lanesResults[0] = { ...lanesResults[0]!, certified: true }
    }
    if (options.lanesForgedCertified === true) {
      lanesCertification = true
      lanesCertifiedTargets = fixtureTargetIds.length - 1
      lanesResults[0] = { ...lanesResults[0]!, status: 'PASS', certified: true, reasons: ['fabricated lane pass'] }
    }
    if (options.lanesAllPassClaim === true) {
      lanesResults = lanesResults.map(result => ({
        ...result,
        status: 'PASS',
        certified: true,
        reasons: ['fabricated lane pass'],
      }))
      lanesCertifiedTargets = 0
    }
    if (options.lanesForgedPass === true) {
      lanesResults[0] = { ...lanesResults[0]!, status: 'PASS', certified: true, reasons: ['fabricated lane pass'] }
    }
    if (options.lanesPartialCertified === true) {
      const runId = '11111111-1111-4111-8111-111111111111'
      lanesCertifiedTargets = 1
      lanesCertifiedCount = 1
      lanesCoverage = { certification: false, certified: 1, targets: fixtureTargetIds.length }
      lanesResults[0] = {
        ...lanesResults[0]!,
        status: 'PASS',
        certified: true,
        reasons: ['real Host lane executed'],
        recordRunId: runId,
        recordRunIds: [runId],
        records: [{ runId, digest: '1'.repeat(64) }],
        coverage: {
          certification: false,
          certified: 1,
          targets: fixtureTargetIds.length,
          verdict: { targetId: fixtureTargetIds[0], status: 'PASS', certified: true, runId },
        },
      }
    }
    if (options.lanesUnbackedCertified === true) {
      const runId = '22222222-2222-4222-8222-222222222222'
      lanesCertifiedTargets = 1
      lanesCertifiedCount = 1
      lanesResults[0] = {
        ...lanesResults[0]!,
        status: 'PASS',
        certified: true,
        reasons: ['lane pass without sealed backing'],
        recordRunId: runId,
        records: [],
        coverage: {
          certification: false,
          certified: 1,
          targets: fixtureTargetIds.length,
          verdict: { targetId: fixtureTargetIds[0], status: 'PASS', certified: true, runId: '33333333-3333-4333-8333-333333333333' },
        },
      }
    }
    if (options.lanesTuiSourceUnverifiedPass === true) {
      const index = fixtureTargets.findIndex(target => target.host === 'tui')
      lanesResults[index] = {
        ...lanesResults[index]!,
        status: 'PASS',
        certified: false,
        reasons: ['SOURCE_MAPPING_UNVERIFIED'],
      }
    }
    if (options.lanesTuiPassWithoutReason === true) {
      const index = fixtureTargets.findIndex(target => target.host === 'tui')
      lanesResults[index] = {
        ...lanesResults[index]!,
        status: 'PASS',
        certified: false,
        reasons: ['checked by hand'],
      }
    }
    if (options.tamperLanesCommit === true || options.tamperLanesTree === true) lanesStatus = 'NOT_RUN'
    const lanesReport = {
      schema: 1,
      lane: 'lanes',
      testedCommit: options.tamperLanesCommit === true ? 'c'.repeat(40) : SHA,
      testedTree: options.tamperLanesTree === true ? 'd'.repeat(40) : TREE,
      results: lanesResults,
      ...(lanesCertifiedTargets === undefined ? {} : { certifiedTargets: lanesCertifiedTargets }),
      ...(lanesCertifiedCount === undefined ? {} : { certified: lanesCertifiedCount }),
      ...(lanesCoverage === undefined ? {} : { coverage: lanesCoverage }),
      certification: lanesCertification,
      status: lanesStatus,
      executed: lanesResults.length,
      generatedAt: '2026-12-22T00:00:00.000Z',
    }
    if (options.missingCertificationLanes !== true) {
      writeFileSync(join(directory, 'certification-lanes.json'), JSON.stringify(lanesReport))
    }

    let checkCertification = false
    let checkCertified = 0
    let checkTargets = fixtureTargetIds.length
    let checkVerdicts: { targetId: string; status: string; certified: boolean; reason?: string }[] = fixtureTargetIds.map(targetId => ({
      targetId,
      status: 'NOT_RUN',
      certified: false,
      reason: 'no exact certification evidence',
    }))
    if (options.certificationCheckCertificationWithoutTargets === true) {
      checkCertification = true
      checkCertified = fixtureTargetIds.length - 1
      checkVerdicts = checkVerdicts.map((verdict, index) => index < fixtureTargetIds.length - 1
        ? { ...verdict, status: 'PASS', certified: true }
        : verdict)
    }
    if (options.certificationCheckTargetMismatch === true) {
      checkTargets = fixtureTargetIds.length - 1
      checkVerdicts = checkVerdicts.slice(0, -1)
    }
    if (options.certificationCheckMissingVerdict === true) {
      checkVerdicts = checkVerdicts.slice(0, -1)
    }
    const certificationCheck = {
      ...totals,
      schema: 1,
      status: 'NOT_RUN',
      certification: checkCertification,
      testedCommit: options.certificationCheckCommitMismatch === true ? 'c'.repeat(40) : SHA,
      testedTree: TREE,
      records: 0,
      currentRecords: 0,
      staleRecords: 0,
      staleArtifacts: [],
      targets: checkTargets,
      certified: checkCertified,
      distributions: { PASS: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: checkTargets, UNVERIFIED: 0 },
      missing: [...fixtureTargetIds],
      conflicts: [],
      verdicts: checkVerdicts.map(row => ({ ...row, required: required(row.targetId), covered: row.certified ? required(row.targetId) : 0 })),
    }
    if (options.missingCertificationCheck !== true) {
      writeFileSync(join(directory, 'certification-check.json'), JSON.stringify(certificationCheck))
    }

    const capabilityGenerate = {
      ok: options.capabilityGenerateNotOk !== true,
      output: '.engineering/certification/capability-registry.json',
      notRun: true,
      contexts: 0,
      rules: 0,
      evidence: 0,
      missingTargets: fixtureTargetIds.length,
      completeness: {
        gate: 'completeness',
        ok: false,
        code: 'capability-incomplete',
        issues: [],
        positive: 0,
        negative: fixtureTargetIds.length,
      },
    }
    if (options.missingCapabilityGenerate !== true) {
      writeFileSync(join(directory, 'capability-generate.json'), JSON.stringify(capabilityGenerate))
    }

    const formalComplete = options.forgedFormalCapabilityOk === true
    const formalCapabilityOk = options.forgedFormalCapabilityOk === true
    const supportedCount = options.formalSupportedOnFailure === true ? 1 : 0
    const coverageVerdicts = fixtureTargetIds.map(targetId => formalComplete
      ? { targetId, status: 'PASS', certified: true, required: 1, covered: 1 }
      : { targetId, status: 'NOT_RUN', certified: false, reason: 'no exact certification evidence' })
    const formalCertification = {
      ...totals,
      manifest: 'dual-manifest.json',
      manifestPresent: true,
      certification: formalComplete,
      status: formalComplete ? 'PASS' : 'NOT_RUN',
      testedCommit: options.formalCommitMismatch === true ? 'c'.repeat(40) : SHA,
      testedTree: options.formalTreeMismatch === true ? 'd'.repeat(40) : TREE,
      targets: fixtureTargetIds.length,
      certified: formalComplete ? fixtureTargetIds.length : 0,
      records: formalComplete ? fixtureTargetIds.length : 0,
      currentRecords: formalComplete ? fixtureTargetIds.length : 0,
      staleRecords: 0,
      missing: formalComplete ? [] : [...fixtureTargetIds],
      conflicts: [],
      distributions: formalComplete
        ? { PASS: fixtureTargetIds.length, FAIL: 0, BLOCKED: 0, NOT_RUN: 0, UNVERIFIED: 0 }
        : { PASS: 0, FAIL: 0, BLOCKED: 0, NOT_RUN: fixtureTargetIds.length, UNVERIFIED: 0 },
      verdicts: coverageVerdicts.map(row => ({ ...row, required: required(row.targetId), covered: row.certified ? required(row.targetId) : 0 })),
    }
    const formalGates = Object.fromEntries(FORMAL_GATES.map(name => [
      name,
      capabilityGate(name, name !== 'completeness'),
    ]))
    const formalCapability = {
      ok: formalCapabilityOk,
      catalogPath: '.engineering/certification/capability-registry.json',
      catalogPresent: true,
      gates: formalGates,
      counts: { SUPPORTED: supportedCount, CONDITIONAL: 0, UNSUPPORTED: 0, UNVERIFIED: 55 - supportedCount },
      verdicts: { SUPPORTED: supportedCount, CONDITIONAL: 0, UNSUPPORTED: 0, UNVERIFIED: 55 - supportedCount },
      contexts: supportedCount > 0 ? 1 : 0,
      evidence: supportedCount > 0 ? 1 : 0,
      supported: supportedCount,
      conditional: 0,
      unverifiedSourceSupported: options.formalTuiSupported === true ? 1 : 0,
      errors: [],
    }
    const formalOk = options.forgedFormalOk === true || options.forgedFormalCapabilityOk === true
    const formalReport = {
      ok: formalOk,
      errors: formalOk ? [] : [`certification incomplete: 0/${fixtureTargetIds.length} targets certified`, 'capability gates failed: completeness'],
      testedCommit: options.formalCommitMismatch === true ? 'c'.repeat(40) : SHA,
      testedTree: options.formalTreeMismatch === true ? 'd'.repeat(40) : TREE,
      supported: supportedCount,
      conditional: 0,
      certification: formalCertification,
      capability: formalCapability,
    }
    if (options.missingFormalCertification !== true) {
      writeFileSync(join(directory, 'formal-certification.json'), JSON.stringify(formalReport))
    }
  }
  return root
}

describe('S6-6 same-commit evidence gate', () => {
  it('accepts three platforms only when commit, tree, stage exit, artifacts and reports agree', async () => {
    const result = await verifyS66Evidence(fixture(), { sha: SHA, tree: TREE })
    expect(result.ok).toBe(true)
    expect(result.platforms).toEqual(['darwin', 'linux', 'win32'])
    expect(result.errors).toEqual([])
  })

  it('checks each shard against the expected run, attempt and runner metadata', async () => {
    const root = fixture()
    const file = join(root, 's66-evidence-win32', 's66-meta.json')
    const meta = JSON.parse(readFileSync(file, 'utf8'))
    const options = { sha: SHA, tree: TREE }
    await expect(verifyWorkflow(root, { ...options, env: {} })).rejects.toThrow(/runId or attempt/u)
    for (const attempt of [0, '3', Number.MAX_SAFE_INTEGER + 1]) {
      await expect(verifyWorkflow(root, { ...options, ...workflow, attempt })).rejects.toThrow(/runId or attempt/u)
    }
    expect((await verifyWorkflow(root, { ...options, ...workflow, attempt: 4 })).ok).toBe(false)
    expect((await verifyWorkflow(root, { ...options, ...workflow, requireCertified: true })).errors)
      .toContain('--require-certified requires --aggregate')
    for (const change of [{ runId: '123457' }, { attempt: 1 }, { attempt: '3' }, { osBuild: '' }, { abi: 137 }, { arch: null }, { node: '24' }]) {
      writeFileSync(file, JSON.stringify({ ...meta, ...change }))
      const result = await verifyS66Evidence(root, options)
      expect(result.ok).toBe(false)
      expect(result.errors.join(' ')).toContain('win32 meta')
    }
  })

  it('rejects a different checkout before using its inputs or calling the administrator', async () => {
    const other = scratch()
    const request = { ...workflow, root: other, sha: SHA, tree: TREE }
    const forbidden = () => { throw new Error('unexpected administrator access') }
    const managedSource = { inspectManagedEvidence: forbidden, readManagedEvidence: forbidden }
    expect((await verifyWorkflow(other, request)).errors).toEqual(['candidate checkout mismatch'])
    await expect(aggregateSealedEvidence(new Map(), SHA, TREE, { ...request, managedSource })).rejects.toThrow('candidate checkout mismatch')
    await expect(certifyManagedStage6(other, { managedSource })).rejects.toThrow('candidate checkout mismatch')
    await expect(reconcile(other, 'review.json', hash('review'), { managedSource })).rejects.toThrow('candidate checkout mismatch')
    expect(() => assertManagedCandidate(process.cwd(), SHA, TREE)).toThrow('managed candidate changed or dirty')
  })

  it('refuses to create an aggregate in the originals, through an alias, or with extra media', async () => {
    const root = fixture()
    const dir = scratch()
    const link = join(dir, 'alias')
    const shard = join(root, 's66-evidence-linux')
    symlinkSync(shard, link, 'junction')
    const verify = (aggregate: string) => verifyWorkflow(root, { ...workflow, aggregate, sha: SHA, tree: TREE })
    for (const parent of [root, shard, link]) {
      const file = join(parent, 'report.json')
      await expect(verify(file)).rejects.toThrow('outside evidence')
      expect(existsSync(file)).toBe(false)
    }
    const existing = join(dir, 'original')
    writeFileSync(existing, 'retained')
    await expect(verify(existing)).rejects.toThrow('already exists')
    expect(readFileSync(existing, 'utf8')).toBe('retained')
    const file = join(dir, 'coverage.json')
    await expect(verify(file)).rejects.toThrow('aggregate candidate mismatch')
    symlinkSync(dir, join(shard, 'nested-link'), 'junction')
    await expect(verify(file)).rejects.toThrow('invalid platform evidence media')
    unlinkSync(join(shard, 'nested-link'))
    mkdirSync(join(root, 'extra'))
    await expect(verify(file)).rejects.toThrow('three-platform evidence directory')
    expect(existsSync(file)).toBe(false)
  })

  it('requires profile and actual frozen slot totals on check and formal reports', async () => {
    const root = fixture()
    for (const name of ['certification-check', 'formal-certification']) {
      const file = join(root, 's66-evidence-linux', name + '.json')
      const original = readFileSync(file, 'utf8')
      for (const field of ['profile', 'requirements', 'covered', 'redistributed', 'duplicate', 'excess']) {
        const report = JSON.parse(original)
        const check = name === 'certification-check' ? report : report.certification
        const [first, second] = check.verdicts
        if (field === 'profile') delete check.profile
        if (field === 'requirements') check.requirements--
        if (field === 'covered') check.covered++
        if (field === 'redistributed') { first.required--; second.required++ }
        if (field === 'duplicate') second.targetId = first.targetId
        if (field === 'excess') check.covered = first.covered = first.required + 1
        writeFileSync(file, JSON.stringify(report))
        const result = await verifyS66Evidence(root, { sha: SHA, tree: TREE })
        expect(result.errors.join(' ')).toMatch(/profile mismatch|per-target slots|slot total mismatch/u)
      }
      writeFileSync(file, original)
    }
  })

  it('compares the two coverage projections by target and record census, independent of row order', async () => {
    const root = fixture()
    const file = join(root, 's66-evidence-linux', 'formal-certification.json')
    const body = readFileSync(file, 'utf8')
    const verify = () => verifyS66Evidence(root, { sha: SHA, tree: TREE })
    const reordered = JSON.parse(body)
    reordered.certification.verdicts.reverse()
    writeFileSync(file, JSON.stringify(reordered))
    expect((await verify()).ok).toBe(true)
    for (const fault of ['count', 'stale', 'missing', 'coverage', 'status', 'target']) {
      const report = JSON.parse(body)
      const check = report.certification
      if (fault === 'count') check.records = check.currentRecords = 1
      if (fault === 'stale') check.records = check.staleRecords = 1
      if (fault === 'missing') delete check.currentRecords
      if (fault === 'coverage') check.covered = check.verdicts[0].covered = 1
      if (fault === 'status') check.status = 'BLOCKED'
      if (fault === 'target') check.verdicts[0].status = 'BLOCKED'
      writeFileSync(file, JSON.stringify(report))
      expect((await verify()).errors).toContain('linux: formal and registry coverage mismatch')
    }
  })

  it('withholds free text and mounted or UNC paths from CLI logs and metadata', async () => {
    const root = fixture()
    const file = join(root, 's66-evidence-linux', 's66-meta.json')
    const meta = JSON.parse(readFileSync(file, 'utf8'))
    for (const osBuild of ['/mnt/review-fixture/path', '\\\\fixture\\share\\file', 'unstructured marker']) {
      writeFileSync(file, JSON.stringify({ ...meta, osBuild }))
      expect((await verifyS66Evidence(root, { sha: SHA, tree: TREE })).ok).toBe(false)
    }
    const marker = 'private-diagnostic-marker'
    for (const args of [['scripts/ci/verify-s66-evidence.mjs', '--' + marker],
      ['scripts/ci/verify-s66-evidence.mjs', join(root, marker)],
      ['scripts/check-formal-certification.mjs', '--json', '--manifest', marker]]) {
      const run = spawnSync(process.execPath, args, { encoding: 'utf8' })
      expect(run.status).toBe(1)
      expect(run.stdout + run.stderr).not.toContain(marker)
    }
    for (const text of ['{"formal":{"ok":false},"extra":"private-diagnostic-marker"}',
      '{"formal":"private-diagnostic-marker","formal":{"ok":false}}']) {
      writeFileSync(file, text + '\n')
      expect(completeAggregateFile(file)).toBe(false)
    }
  })

  it('never treats a managed request as a report-only or partial check', async () => {
    const root = fixture()
    const aggregate = join(root, 'coverage.json')
    const request = { sha: SHA, tree: TREE, ...workflow, managedSource: { indexSha256: hash('untrusted') } }
    for (const flags of [{}, { aggregate }, { requireCertified: true }]) {
      const result = await verifyWorkflow(root, { ...request, ...flags })
      expect(result.ok).toBe(false)
      expect(result.errors).toContain('managed verification requires --aggregate and --require-certified')
      expect(existsSync(aggregate)).toBe(false)
    }
  })

  it('compares the restored pair with every platform before returning formal coverage', () => {
    const root = fixture()
    const raw = readFileSync(join(root, 's66-evidence-linux', 'dual-manifest.json'), 'utf8')
    const manifest = JSON.parse(raw)
    const dir = join(root, '.engineering/artifacts/dual', manifest.build.key)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'manifest.json'), raw)
    writeFileSync(join(root, '.engineering/build.json'), JSON.stringify(manifest.build))
    const { buildKey, inputDigest, libDigest, artifacts } = normalizeDualManifest(dir, manifest)
    const shards = ['darwin', 'linux', 'win32'].map(platform => ({
      platform, buildKey, inputDigest, libDigest,
      artifacts: artifacts.map((item: Record<string, string | number>) =>
        Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'tarball'))),
    }))
    const verify = () => assertRestoredPair(root, { sha: SHA, tree: TREE, shards })
    expect(verify).not.toThrow()
    for (const shard of shards) {
      for (const field of ['buildKey', 'inputDigest', 'libDigest'] as const) {
        const original = shard[field]
        shard[field] = hash('other')
        expect(verify).toThrow('restored dual artifacts')
        shard[field] = original
      }
      for (const pkg of shard.artifacts) {
        for (const field of ['tarballSha256', 'coreDigest', 'packageDigest']) {
          const original = pkg[field]
          pkg[field] = hash('other')
          expect(verify).toThrow('restored dual artifacts')
          pkg[field] = original
        }
      }
    }
    shards.pop()
    expect(verify).toThrow('restored dual artifacts')
  })

  it('requires the independent process and explicit attempt before opening the approved index', async () => {
    const evidenceDirectory = scratch()
    const request = { ...workflow, aggregate: join(scratch(), 'coverage.json') }
    const pin = { authority: 'isolated-admin', authorizationSha256: hash('negative test'), indexSha256: hash('absent') }
    let reads = 0
    const source = { inspectManagedEvidence: () => pin, readManagedEvidence: () => ++reads }
    for (const management of [{}, { evidenceDirectory, managedSource: pin }, Object.create({ managedSource: source })]) {
      await expect(certifyManagedStage6(process.cwd(), management, request)).rejects.toThrow('missing independent management source')
    }
    const management = { evidenceDirectory, managedSource: source }
    await expect(certifyManagedStage6(process.cwd(), Object.assign(Object.create({ evidenceDirectory }),
      { managedSource: source }), request)).rejects.toThrow('missing managed workflow inputs')
    for (const missing of ['runId', 'attempt', 'aggregate']) {
      await expect(certifyManagedStage6(process.cwd(), management, { ...request, [missing]: undefined }))
        .rejects.toThrow('missing managed workflow inputs')
    }
    for (const change of [{ fixture: true }, { authority: 'self' }, { authorizationSha256: pin.indexSha256 }]) {
      const managedSource = { ...source, inspectManagedEvidence: () => ({ ...pin, ...change }) }
      await expect(certifyManagedStage6(process.cwd(), { evidenceDirectory, managedSource }, request))
        .rejects.toThrow('independent approval mismatch')
    }
    source.inspectManagedEvidence = () => {
      management.managedSource = { ...source }
      return pin
    }
    await expect(certifyManagedStage6(process.cwd(), management, request)).rejects.toThrow('management source changed')
    expect(existsSync(request.aggregate)).toBe(false)
    expect(reads).toBe(0)
  })

  it('withholds sensitive diagnostics before creating the aggregate upload', () => {
    const output = join(scratch(), 's66-coverage.json')
    for (const issue of ['Bearer example', 'token=example', '/mnt/review-fixture/path', '\\\\fixture\\share\\file', 'opaque', { password: 'example' }, join(tmpdir(), 'private-run')]) {
      expect(() => writeAggregateReport(output, { formal: { ok: false, errors: [issue] } }))
        .toThrow('unsafe aggregate diagnostics withheld')
      expect(existsSync(output)).toBe(false)
    }
  })

  it('refuses caller-supplied identity or record sets before consulting a managed source', () => {
    let calls = 0
    const managedSource = { inspectManagedEvidence: () => ++calls, readManagedEvidence: () => ++calls }
    for (const override of [{ identity: { testedCommit: SHA, testedTree: TREE, dirty: false } },
      { records: [] }, { targets: [] }, { cases: [] }]) {
      const result = checkFormalCertification(process.cwd(), { profile: 'dsh-0.2.2-rc.5', managedSource, ...override })
      expect(result.ok).toBe(false)
      expect(result.capability.errors).toContain('managed certification requires the clean checkout and sealed registry')
      expect(result.capability.managedIndexSha256).toBeNull()
    }
    expect(calls).toBe(0)
  })

  it('rejects exchanged platform originals even when all three metadata files are present', async () => {
    const root = fixture()
    const linux = join(root, 's66-evidence-linux')
    const win32 = join(root, 's66-evidence-win32')
    renameSync(linux, join(root, 'swap'))
    renameSync(win32, linux)
    renameSync(join(root, 'swap'), win32)
    const result = await verifyS66Evidence(root, { sha: SHA, tree: TREE })
    expect(result.ok).toBe(false)
    expect(result.errors.join(' ')).toContain('platform directory mismatch')
  })

  it('checks the reported profile and refuses unsupported claims of independent approval', async () => {
    const root = fixture()
    const dir = join(root, 's66-evidence-linux')
    const file = join(dir, 'certification-check.json')
    const original = readFileSync(file)
    for (const profile of [{ id: 'dsh-0.2.2-rc.5', expectedTargets: 11, expectedSlots: 215 },
      { id: 'full', expectedTargets: 19, expectedSlots: 215 }]) {
      writeFileSync(file, JSON.stringify({ ...JSON.parse(original.toString()), profile }))
      expect((await verifyS66Evidence(root, { sha: SHA, tree: TREE })).errors.join(' ')).toContain('profile mismatch')
    }
    writeFileSync(file, original)
    const formal = join(dir, 'formal-certification.json')
    const report = JSON.parse(readFileSync(formal, 'utf8'))
    report.capability.ok = true
    for (const key of FORMAL_GATES) report.capability.gates[key].ok = true
    for (const managedIndexSha256 of [undefined, null, 'self']) {
      report.capability.managedIndexSha256 = managedIndexSha256
      writeFileSync(formal, JSON.stringify(report))
      expect((await verifyS66Evidence(root, { sha: SHA, tree: TREE })).errors.join(' ')).toContain('managed index digest')
    }
  })

  it('relocates only a clean same-tree pair after checking both raw digests', () => {
    const dir = scratch()
    const packages = ['scoped.tgz', 'alias.tgz'].map(tarball => {
      const bytes = Buffer.from(tarball)
      writeFileSync(join(dir, tarball), bytes)
      return { tarball, bytes: bytes.length, sha256: hash(bytes), path: 'from-builder' }
    })
    const inputDigest = hash('input')
    const key = artifactKey(inputDigest, { platform: 'linux', arch: 'x64', node: '24.22' })
    const build = { key, inputDigest, libDigest: hash('lib'), platform: 'linux', arch: 'x64', node: '24.22.3' }
    const toolchain = { ...build, abi: '137' }
    expect(certificationFlagsDigest({}, toolchain)).toBe(hash(JSON.stringify({
      node: build.node, abi: toolchain.abi, platform: build.platform, arch: build.arch, buildKey: null,
    })))
    const manifest = {
      packages, build,
      provenance: {
        source: { commit: SHA, tree: TREE, dirty: false, complete: true },
        toolchain: { ...toolchain, flagsDigest: artifactFlagsDigest(key, toolchain) },
      },
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
    expect(() => stagePair(dir, scratch(), SHA, SHA)).toThrow('clean checkout')
    const root = scratch()
    const env = { GITHUB_ACTIONS: 'true', GITHUB_JOB: 's66', GITHUB_RUN_ID: '11', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: SHA }
    for (const invalid of ['01', '0', '-1', '9007199254740992']) {
      expect(() => stagePair(dir, root, SHA, TREE, { ...env, GITHUB_RUN_ATTEMPT: invalid })).toThrow(/attempt identity/u)
      expect(() => currentDualManifest(root, { ...env, GITHUB_RUN_ID: invalid })).toThrow(/attempt identity/u)
    }
    const staged = stagePair(dir, root, SHA, TREE, env)
    expect(currentDualManifest(root, env)?.manifest.build).toEqual(build)
    const reads: string[] = []
    const bounded = (path: string) => {
      reads.push(path)
      return readFileSync(path)
    }
    expect(currentDualManifest(root, env, bounded)?.manifest.build).toEqual(build)
    expect(reads).toEqual([
      join(root, '.engineering/artifacts/dual', 's66-' + env.GITHUB_RUN_ID + '-' + env.GITHUB_RUN_ATTEMPT + '.json'),
      join(root, '.engineering/artifacts/dual', build.key, 'manifest.json'),
    ])
    expect(() => currentDualManifest(root, env, () => { throw new Error('bound exceeded') })).toThrow(/bound exceeded/u)
    expect(currentDualManifest(root, {})).toBeUndefined()
    expect(currentDualManifest(root, { ...env, GITHUB_JOB: 'releases' })).toBeUndefined()
    expect(() => currentDualManifest(root, { ...env, GITHUB_RUN_ATTEMPT: '2' })).toThrow(/missing shared pair/u)
    expect(() => currentDualManifest(root, { ...env, GITHUB_RUN_ID: '12' })).toThrow(/missing shared pair/u)
    expect(() => currentDualManifest(root, { ...env, GITHUB_SHA: TREE })).toThrow(/staged Linux commit/u)
    expect(() => stagePair(dir, root, SHA, TREE, { ...env, GITHUB_SHA: TREE })).toThrow(/Unexpected shared/u)
    expect(readFileSync(join(staged.directory, 'alias.tgz'), 'utf8')).toBe('alias.tgz')
    expect(readFileSync(staged.manifest, 'utf8')).not.toContain('from-builder')
    expect(() => stagePair(dir, root, SHA, TREE, env)).toThrow(/already staged/u)
    const retry = { ...env, GITHUB_RUN_ATTEMPT: '2' }
    expect(() => stagePair(dir, root, SHA, TREE, retry)).toThrow(/already exists/u)
    expect(() => currentDualManifest(root, retry)).toThrow(/missing shared pair/u)
    expect(currentDualManifest(root, env)?.manifest.build).toEqual(build)
    const local = scratch()
    const retained = join(local, '.engineering', 'artifacts', 'dual', key)
    mkdirSync(retained, { recursive: true })
    writeFileSync(join(retained, 'alias.tgz'), 'partial')
    expect(() => stagePair(dir, local, SHA, TREE, env)).toThrow(/already exists/u)
    expect(readFileSync(join(retained, 'alias.tgz'), 'utf8')).toBe('partial')
    expect(() => currentDualManifest(local, env)).toThrow(/missing shared pair/u)
    writeFileSync(join(retained, 'manifest.json'), 'local')
    expect(() => stagePair(dir, local, SHA, TREE, env)).toThrow(/already exists/u)
    expect(readFileSync(join(retained, 'manifest.json'), 'utf8')).toBe('local')
    writeFileSync(staged.manifest, JSON.stringify(manifest))
    expect(() => currentDualManifest(root, env)).toThrow(/staged manifest changed/u)
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, build: { ...build, key: null } }))
    expect(() => stagePair(dir, scratch(), SHA, TREE, env)).toThrow(/incomplete dual build identity/u)
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest))
    writeFileSync(join(dir, 'alias.tgz'), 'alias.bad')
    expect(() => stagePair(dir, scratch(), SHA, TREE)).toThrow('Invalid shared artifact')
  })

  it('rejects a tampered tarball, a missing platform and a cross-commit report', async () => {
    const tampered = await verifyS66Evidence(fixture({ tamperTarball: true }), { sha: SHA, tree: TREE })
    expect(tampered.ok).toBe(false)
    expect(tampered.errors.join('\n')).toMatch(/linux .*tarball sha256 mismatch/u)

    const root = fixture()
    rmSync(join(root, 's66-evidence-win32'), { recursive: true, force: true })
    const missing = await verifyS66Evidence(root, { sha: SHA, tree: TREE })
    expect(missing.ok).toBe(false)
    expect(missing.errors.join('\n')).toMatch(/missing platform artifact for win32/u)

    const cross = await verifyS66Evidence(fixture(), { sha: 'f'.repeat(40), tree: TREE })
    expect(cross.ok).toBe(false)
    expect(cross.errors.join('\n')).toMatch(/meta sha mismatch/u)
  })

  it('rejects rewriting the shared Linux build to match a macOS runner', async () => {
    const root = fixture()
    const file = join(root, 's66-evidence-darwin', 'dual-manifest.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    manifest.build.platform = 'darwin'
    manifest.provenance.toolchain.platform = 'darwin'
    writeFileSync(file, JSON.stringify(manifest))
    const result = await verifyS66Evidence(root, { sha: SHA, tree: TREE })
    expect(result.errors.join(' ')).toContain('dual manifest platform mismatch')
    expect(result.errors.join(' ')).toContain('provenance toolchain platform mismatch')
  })

  it('rejects cross-platform build divergence', async () => {
    const divergent = await verifyS66Evidence(fixture({ divergentWindowsLib: true }), { sha: SHA, tree: TREE })
    expect(divergent.ok).toBe(false)
    expect(divergent.errors.join('\n')).toMatch(/cross-platform libDigest mismatch/u)
  })

  it('accepts keyed provenance artifacts shape emitted by the dual artifact builder', async () => {
    const root = fixture()
    for (const platform of ['darwin', 'linux', 'win32']) {
      const file = join(root, `s66-evidence-${platform}`, 'dual-manifest.json')
      const manifest = JSON.parse(readFileSync(file, 'utf8'))
      expect(manifest.provenance.artifacts.scoped.name).toBe(SCOPED)
      expect(manifest.provenance.artifacts.alias.name).toBe(ALIAS)
      manifest.packages.reverse()
      writeFileSync(file, JSON.stringify(manifest))
      const meta = join(root, 's66-evidence-' + platform, 's66-meta.json')
      writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, 'utf8')), manifestSha256: hash(JSON.stringify(manifest)) }))
    }
    const result = await verifyS66Evidence(root, { sha: SHA, tree: TREE })
    expect(result.ok).toBe(true)
    expect(result.errors).toEqual([])
  })

  it('rejects cross-platform or corrupted builder, provider and source identities', async () => {
    const root = fixture()
    const file = join(root, 's66-evidence-linux', 'dual-manifest.json')
    const original = readFileSync(file, 'utf8')
    for (const field of ['sourceDigest', 'key', 'flagsDigest', 'scopedDigest', 'compiler']) {
      const manifest = JSON.parse(original)
      const p = manifest.provenance
      if (field === 'sourceDigest') p.source.sourceDigest = hash('different source')
      if (field === 'key') p.build.key = manifest.build.key = hash('different build')
      if (field === 'flagsDigest') p.toolchain.flagsDigest = hash('different flags')
      if (field === 'scopedDigest') p.normalized.scopedDigest = manifest.normalized.scopedDigest = hash('different package')
      if (field === 'compiler') p.toolchain.compiler = '5.9.2'
      writeFileSync(file, JSON.stringify(manifest))
      const meta = join(root, 's66-evidence-linux', 's66-meta.json')
      writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, 'utf8')), manifestSha256: hash(JSON.stringify(manifest)) }))
      const result = await verifyS66Evidence(root, { sha: SHA, tree: TREE })
      expect(result.ok, field).toBe(false)
    }
  })

  it('rejects false certification claims and SUPPORTED capabilities under failing gates', async () => {
    const claimed = await verifyS66Evidence(fixture({ certificationWithoutTargets: true }), { sha: SHA, tree: TREE })
    expect(claimed.ok).toBe(false)
    expect(claimed.errors.join('\n')).toMatch(/19\/19 exact targets/u)

    const supported = await verifyS66Evidence(fixture({ capabilitySupportedOnFailure: true }), { sha: SHA, tree: TREE })
    expect(supported.ok).toBe(false)
    expect(supported.errors.join('\n')).toMatch(/cannot report SUPPORTED capabilities/u)
  })

  it('rejects missing provenance or isolation, dirty source, test modules and isolation failures', async () => {
    const noProvenance = await verifyS66Evidence(fixture({ missingProvenance: true }), { sha: SHA, tree: TREE })
    expect(noProvenance.ok).toBe(false)
    expect(noProvenance.errors.join('\n')).toMatch(/dual manifest lacks provenance/u)

    const noIsolation = await verifyS66Evidence(fixture({ missingIsolation: true }), { sha: SHA, tree: TREE })
    expect(noIsolation.ok).toBe(false)
    expect(noIsolation.errors.join('\n')).toMatch(/dual manifest lacks isolation/u)

    const dirty = await verifyS66Evidence(fixture({ dirtySource: true }), { sha: SHA, tree: TREE })
    expect(dirty.ok).toBe(false)
    expect(dirty.errors.join('\n')).toMatch(/provenance source dirty must be false/u)

    const testModules = await verifyS66Evidence(fixture({ testModulesPositive: true }), { sha: SHA, tree: TREE })
    expect(testModules.ok).toBe(false)
    expect(testModules.errors.join('\n')).toMatch(/testModules must be 0/u)

    const isolationFailures = await verifyS66Evidence(fixture({ isolationFailures: true }), { sha: SHA, tree: TREE })
    expect(isolationFailures.ok).toBe(false)
    expect(isolationFailures.errors.join('\n')).toMatch(/isolation failures must be empty/u)
  })

  it('rejects tampered or missing artifact-parity and packed-dual evidence', async () => {
    const tamperedParity = await verifyS66Evidence(fixture({ tamperParity: true }), { sha: SHA, tree: TREE })
    expect(tamperedParity.ok).toBe(false)
    expect(tamperedParity.errors.join('\n')).toMatch(/artifact-parity normalizedDigest mismatch/u)

    const tamperedPacked = await verifyS66Evidence(fixture({ tamperPackedDual: true }), { sha: SHA, tree: TREE })
    expect(tamperedPacked.ok).toBe(false)
    expect(tamperedPacked.errors.join('\n')).toMatch(/packed-dual mixed-install negative was not rejected/u)
    expect(tamperedPacked.errors.join('\n')).toMatch(/packed-dual tamper negative .* was not rejected/u)

    const missingParity = await verifyS66Evidence(fixture({ missingArtifactParity: true }), { sha: SHA, tree: TREE })
    expect(missingParity.ok).toBe(false)
    expect(missingParity.errors.join('\n')).toMatch(/missing artifact-parity\.json/u)

    const missingPacked = await verifyS66Evidence(fixture({ missingPackedDual: true }), { sha: SHA, tree: TREE })
    expect(missingPacked.ok).toBe(false)
    expect(missingPacked.errors.join('\n')).toMatch(/missing packed-dual\.json/u)

    const missingIsolation = fixture()
    rmSync(join(missingIsolation, 's66-evidence-linux', 'production-isolation.json'))
    const isolationResult = await verifyS66Evidence(missingIsolation, { sha: SHA, tree: TREE })
    expect(isolationResult.ok).toBe(false)
    expect(isolationResult.errors.join('\n')).toMatch(/missing production-isolation\.json/u)

    const tamperedBehavior = fixture()
    writeFileSync(join(tamperedBehavior, 's66-evidence-linux', 'packed-dual-behavior.json'), JSON.stringify({
      ok: true,
      packages: [{ kind: 'scoped', name: SCOPED, ok: false, exit: 1 }],
      failures: [],
    }))
    const behaviorResult = await verifyS66Evidence(tamperedBehavior, { sha: SHA, tree: TREE })
    expect(behaviorResult.ok).toBe(false)
    expect(behaviorResult.errors.join('\n')).toMatch(/packed-dual-behavior/u)

    const tamperedLifecycle = fixture()
    writeFileSync(join(tamperedLifecycle, 's66-evidence-linux', 'packed-lifecycle.json'), JSON.stringify({
      ok: true,
      packages: [{ kind: 'scoped', name: SCOPED, ok: true, steps: {}, residue: { ok: false }, cleanup: { removed: false, kept: false } }],
      failures: [],
    }))
    const lifecycleResult = await verifyS66Evidence(tamperedLifecycle, { sha: SHA, tree: TREE })
    expect(lifecycleResult.ok).toBe(false)
    expect(lifecycleResult.errors.join('\n')).toMatch(/packed-lifecycle/u)
  })

  it('rejects scoped/alias digest mismatches and cross-platform provenance divergence', async () => {
    const aliasMismatch = await verifyS66Evidence(fixture({ aliasDigestMismatch: true }), { sha: SHA, tree: TREE })
    expect(aliasMismatch.ok).toBe(false)
    expect(aliasMismatch.errors.join('\n')).toMatch(/artifact-parity alias sha256 mismatch/u)

    const dependencyDivergent = await verifyS66Evidence(fixture({ divergentWindowsDependencyGraph: true }), { sha: SHA, tree: TREE })
    expect(dependencyDivergent.ok).toBe(false)
    expect(dependencyDivergent.errors.join('\n')).toMatch(/cross-platform provenance\.dependencyGraph\.digest mismatch/u)

    const bytes = await verifyS66Evidence(fixture({ divergentBytes: true }), { sha: SHA, tree: TREE })
    expect(bytes.errors.join('\n')).toContain('cross-platform scoped.tgz SHA-256 mismatch')
    const inputDivergent = await verifyS66Evidence(fixture({ divergentWindowsInput: true }), { sha: SHA, tree: TREE })
    expect(inputDivergent.ok).toBe(false)
    expect(inputDivergent.errors.join('\n')).toMatch(/cross-platform inputDigest mismatch/u)
    expect(inputDivergent.errors.join('\n')).toMatch(/cross-platform provenance\.toolchain\.inputDigest mismatch/u)

    const isolationDivergent = await verifyS66Evidence(fixture({ divergentIsolation: true }), { sha: SHA, tree: TREE })
    expect(isolationDivergent.ok).toBe(false)
    expect(isolationDivergent.errors.join('\n')).toMatch(/cross-platform isolation summary digest mismatch/u)
  })

  it('requires and verifies closure files against the exact commit and tree', async () => {
    const missingLanes = await verifyS66Evidence(fixture({ missingCertificationLanes: true }), { sha: SHA, tree: TREE })
    expect(missingLanes.ok).toBe(false)
    expect(missingLanes.errors.join('\n')).toMatch(/missing certification-lanes\.json/u)

    const missingCheck = await verifyS66Evidence(fixture({ missingCertificationCheck: true }), { sha: SHA, tree: TREE })
    expect(missingCheck.ok).toBe(false)
    expect(missingCheck.errors.join('\n')).toMatch(/missing certification-check\.json/u)

    const missingGenerate = await verifyS66Evidence(fixture({ missingCapabilityGenerate: true }), { sha: SHA, tree: TREE })
    expect(missingGenerate.ok).toBe(false)
    expect(missingGenerate.errors.join('\n')).toMatch(/missing capability-generate\.json/u)

    const missingFormal = await verifyS66Evidence(fixture({ missingFormalCertification: true }), { sha: SHA, tree: TREE })
    expect(missingFormal.ok).toBe(false)
    expect(missingFormal.errors.join('\n')).toMatch(/missing formal-certification\.json/u)

    const lanesCommit = await verifyS66Evidence(fixture({ tamperLanesCommit: true }), { sha: SHA, tree: TREE })
    expect(lanesCommit.ok).toBe(false)
    expect(lanesCommit.errors.join('\n')).toMatch(/certification lanes commit mismatch/u)

    const lanesTree = await verifyS66Evidence(fixture({ tamperLanesTree: true }), { sha: SHA, tree: TREE })
    expect(lanesTree.ok).toBe(false)
    expect(lanesTree.errors.join('\n')).toMatch(/certification lanes tree mismatch/u)

    const checkCommit = await verifyS66Evidence(fixture({ certificationCheckCommitMismatch: true }), { sha: SHA, tree: TREE })
    expect(checkCommit.ok).toBe(false)
    expect(checkCommit.errors.join('\n')).toMatch(/certification check commit mismatch/u)

    const formalCommit = await verifyS66Evidence(fixture({ formalCommitMismatch: true }), { sha: SHA, tree: TREE })
    expect(formalCommit.ok).toBe(false)
    expect(formalCommit.errors.join('\n')).toMatch(/formal certification commit mismatch/u)

    const formalTree = await verifyS66Evidence(fixture({ formalTreeMismatch: true }), { sha: SHA, tree: TREE })
    expect(formalTree.ok).toBe(false)
    expect(formalTree.errors.join('\n')).toMatch(/formal certification tree mismatch/u)

    const generateFailed = await verifyS66Evidence(fixture({ capabilityGenerateNotOk: true }), { sha: SHA, tree: TREE })
    expect(generateFailed.ok).toBe(false)
    expect(generateFailed.errors.join('\n')).toMatch(/capability generate report is not ok/u)
  })

  it('rejects forged lane certification claims, missing targets and non-TUI PASS inconsistencies', async () => {
    const forgedCertified = await verifyS66Evidence(fixture({ lanesForgedCertified: true }), { sha: SHA, tree: TREE })
    expect(forgedCertified.ok).toBe(false)
    expect(forgedCertified.errors.join('\n')).toMatch(/certification lanes certification=true requires certifiedTargets=19/u)

    const allPassClaim = await verifyS66Evidence(fixture({ lanesAllPassClaim: true }), { sha: SHA, tree: TREE })
    expect(allPassClaim.ok).toBe(false)
    expect(allPassClaim.errors.join('\n')).toMatch(/cannot claim all targets PASS unless certification is true/u)

    const forgedPass = await verifyS66Evidence(fixture({ lanesForgedPass: true }), { sha: SHA, tree: TREE })
    expect(forgedPass.ok).toBe(false)
    expect(forgedPass.errors.join('\n')).toMatch(/PASS certified=true lacks a sealed record reference/u)

    const unbackedCertified = await verifyS66Evidence(fixture({ lanesUnbackedCertified: true }), { sha: SHA, tree: TREE })
    expect(unbackedCertified.ok).toBe(false)
    expect(unbackedCertified.errors.join('\n')).toMatch(/PASS certified=true lacks a sealed record reference/u)

    const blockedCertified = await verifyS66Evidence(fixture({ lanesBlockedCertified: true }), { sha: SHA, tree: TREE })
    expect(blockedCertified.ok).toBe(false)
    expect(blockedCertified.errors.join('\n')).toMatch(/BLOCKED cannot be certified/u)

    const missingTarget = await verifyS66Evidence(fixture({ lanesMissingTarget: true }), { sha: SHA, tree: TREE })
    expect(missingTarget.ok).toBe(false)
    expect(missingTarget.errors.join('\n')).toMatch(/certification lanes must record exactly 19 targets/u)
    expect(missingTarget.errors.join('\n')).toMatch(/certification-lanes\.json is missing target CT-/u)

    const duplicateTarget = await verifyS66Evidence(fixture({ lanesDuplicateTarget: true }), { sha: SHA, tree: TREE })
    expect(duplicateTarget.ok).toBe(false)
    expect(duplicateTarget.errors.join('\n')).toMatch(/certification lanes contain duplicate target CT-/u)

    const tuiNoReason = await verifyS66Evidence(fixture({ lanesTuiPassWithoutReason: true }), { sha: SHA, tree: TREE })
    expect(tuiNoReason.ok).toBe(false)
    expect(tuiNoReason.errors.join('\n')).toMatch(/PASS without certified=true is inconsistent unless TUI SOURCE_MAPPING_UNVERIFIED/u)

    const tuiUnverified = await verifyS66Evidence(fixture({ lanesTuiSourceUnverifiedPass: true }), { sha: SHA, tree: TREE })
    expect(tuiUnverified.ok).toBe(true)
    expect(tuiUnverified.errors).toEqual([])
  })

  it('accepts honest partial certification only with sealed record references and matching counts', async () => {
    const result = await verifyS66Evidence(fixture({ lanesPartialCertified: true }), { sha: SHA, tree: TREE })
    expect(result.ok).toBe(true)
    expect(result.errors).toEqual([])
  })

  it('rejects closure evidence that certifies TUI targets under SOURCE_MAPPING_UNVERIFIED', async () => {
    const root = fixture()
    for (const platform of ['darwin', 'linux', 'win32']) {
      const directory = join(root, `s66-evidence-${platform}`)
      const lanesFile = join(directory, 'certification-lanes.json')
      const lanes = JSON.parse(readFileSync(lanesFile, 'utf8'))
      lanes.certification = true
      lanes.certified = TARGET_IDS.length
      lanes.certifiedTargets = TARGET_IDS.length
      lanes.coverage = { certification: true, certified: TARGET_IDS.length, targets: TARGET_IDS.length }
      lanes.status = 'PASS'
      lanes.results = TARGET_IDS.map((targetId, index) => {
        const runId = `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`
        return {
          lane: `lane-${targetId.toLowerCase()}`,
          targetId,
          status: 'PASS',
          certified: true,
          reasons: ['real Host lane executed'],
          recordRunId: runId,
          recordRunIds: [runId],
          records: [{ runId, digest: '1'.repeat(64) }],
          coverage: {
            certification: true,
            certified: TARGET_IDS.length,
            targets: TARGET_IDS.length,
            verdict: { targetId, status: 'PASS', certified: true, runId },
          },
        }
      })
      writeFileSync(lanesFile, JSON.stringify(lanes))

      const checkFile = join(directory, 'certification-check.json')
      const check = JSON.parse(readFileSync(checkFile, 'utf8'))
      check.certification = true
      check.certified = TARGET_IDS.length
      check.targets = TARGET_IDS.length
      check.status = 'PASS'
      check.records = TARGET_IDS.length
      check.currentRecords = TARGET_IDS.length
      check.missing = []
      check.conflicts = []
      check.distributions = { PASS: TARGET_IDS.length, FAIL: 0, BLOCKED: 0, NOT_RUN: 0, UNVERIFIED: 0 }
      check.verdicts = TARGET_IDS.map(targetId => ({
        targetId,
        status: 'PASS',
        certified: true,
        required: 1,
        covered: 1,
      }))
      writeFileSync(checkFile, JSON.stringify(check))

      const capabilityFile = join(directory, 'capability-check.json')
      writeFileSync(capabilityFile, JSON.stringify({
        ok: true,
        gates: Object.fromEntries(FORMAL_GATES.map(name => [name, capabilityGate(name, true)])),
        counts: { SUPPORTED: 0, CONDITIONAL: 0, UNSUPPORTED: 0, UNVERIFIED: 55 },
      }))

      const formalFile = join(directory, 'formal-certification.json')
      const formal = JSON.parse(readFileSync(formalFile, 'utf8'))
      formal.ok = true
      formal.errors = []
      formal.supported = 0
      formal.certification = {
        ...formal.certification,
        certification: true,
        status: 'PASS',
        targets: TARGET_IDS.length,
        certified: TARGET_IDS.length,
        records: TARGET_IDS.length,
        currentRecords: TARGET_IDS.length,
        staleRecords: 0,
        missing: [],
        conflicts: [],
        manifestPresent: true,
        distributions: { PASS: TARGET_IDS.length, FAIL: 0, BLOCKED: 0, NOT_RUN: 0, UNVERIFIED: 0 },
        verdicts: TARGET_IDS.map(targetId => ({
          targetId,
          status: 'PASS',
          certified: true,
          required: 1,
          covered: 1,
        })),
      }
      formal.capability = {
        ...formal.capability,
        ok: true,
        gates: Object.fromEntries(FORMAL_GATES.map(name => [name, capabilityGate(name, true)])),
        counts: { SUPPORTED: 0, CONDITIONAL: 0, UNSUPPORTED: 0, UNVERIFIED: 55 },
        verdicts: { SUPPORTED: 0, CONDITIONAL: 0, UNSUPPORTED: 0, UNVERIFIED: 55 },
        supported: 0,
        conditional: 0,
        unverifiedSourceSupported: 0,
        errors: [],
      }
      writeFileSync(formalFile, JSON.stringify(formal))
    }
    const result = await verifyS66Evidence(root, { sha: SHA, tree: TREE })
    expect(result.ok).toBe(false)
    expect(result.errors.join('\n')).toMatch(/TUI target cannot be certified without verified source mapping records/u)
  })

  it('rejects forged certification checks and SUPPORTED capabilities under failing formal gates', async () => {
    const forgedCheck = await verifyS66Evidence(fixture({ certificationCheckCertificationWithoutTargets: true }), { sha: SHA, tree: TREE })
    expect(forgedCheck.ok).toBe(false)
    expect(forgedCheck.errors.join('\n')).toMatch(/certification check certification=true requires 19\/19 exact targets/u)

    const checkCount = await verifyS66Evidence(fixture({ certificationCheckTargetMismatch: true }), { sha: SHA, tree: TREE })
    expect(checkCount.ok).toBe(false)
    expect(checkCount.errors.join('\n')).toMatch(/certification check target count mismatch/u)

    const missingVerdict = await verifyS66Evidence(fixture({ certificationCheckMissingVerdict: true }), { sha: SHA, tree: TREE })
    expect(missingVerdict.ok).toBe(false)
    expect(missingVerdict.errors.join('\n')).toMatch(/certification check verdict count mismatch/u)
    expect(missingVerdict.errors.join('\n')).toMatch(/certification check is missing target CT-/u)

    const forgedFormal = await verifyS66Evidence(fixture({ forgedFormalOk: true }), { sha: SHA, tree: TREE })
    expect(forgedFormal.ok).toBe(false)
    expect(forgedFormal.errors.join('\n')).toMatch(/formal certification ok=true requires complete 19\/19 certified coverage/u)

    const forgedCapability = await verifyS66Evidence(fixture({ forgedFormalCapabilityOk: true }), { sha: SHA, tree: TREE })
    expect(forgedCapability.ok).toBe(false)
    expect(forgedCapability.errors.join('\n')).toMatch(/formal certification capability ok=true requires all six gates ok/u)

    const supportedFormal = await verifyS66Evidence(fixture({ formalSupportedOnFailure: true }), { sha: SHA, tree: TREE })
    expect(supportedFormal.ok).toBe(false)
    expect(supportedFormal.errors.join('\n')).toMatch(/formal certification gate is not ok and cannot report SUPPORTED capabilities/u)

    const tuiSupported = await verifyS66Evidence(fixture({ formalTuiSupported: true }), { sha: SHA, tree: TREE })
    expect(tuiSupported.ok).toBe(false)
    expect(tuiSupported.errors.join('\n')).toMatch(/cannot report SUPPORTED capabilities from SOURCE_MAPPING_UNVERIFIED contexts/u)

    const capabilityCheckSupported = await verifyS66Evidence(fixture({ capabilitySupportedWhileFormalFails: true }), { sha: SHA, tree: TREE })
    expect(capabilityCheckSupported.ok).toBe(false)
    expect(capabilityCheckSupported.errors.join('\n')).toMatch(/formal certification gate is not ok and cannot report SUPPORTED capabilities/u)
  })

  it('verifies evidence against the selected certification profile target count and ids', async () => {
    const rc5Targets = (TARGETS as Array<{ id: string; host: string; dshVersion?: string }>)
      .filter(target => target.id !== 'CT-desktop-linux-rc5')
      .filter(target => target.host === 'tui'
        ? target.dshVersion === 'tui-0.20.2'
        : target.dshVersion === 'dsh-0.2.2-rc.5')
    expect(rc5Targets).toHaveLength(11)
    const result = await verifyS66Evidence(fixture({ targets: rc5Targets }), {
      sha: SHA,
      tree: TREE,
      profile: 'dsh-0.2.2-rc.5',
    })
    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)

    const mismatch = await verifyS66Evidence(fixture(), { sha: SHA, tree: TREE, profile: 'dsh-0.2.2-rc.5' })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.errors.join('\n')).toMatch(/certification check target count mismatch: 19 != 11/u)
  })
})
