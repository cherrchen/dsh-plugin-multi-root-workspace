import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { createCertificationRecord } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import {
  ACTIVE_CAPABILITIES,
  MANDATORY_CAPABILITIES,
  buildCatalog,
  canonicalJson,
  defaultDefinitions,
  digestReport,
  gateConsistency,
  gateEvidence,
  gateRegression,
  isId,
  loadReleaseTargets,
  matchesSealedVersions,
  stableId,
} from '../../scripts/lib/capability-catalog.mjs'
import {
  REPO_ROOT,
  SURFACES_FILE,
  deriveCapabilityInputs,
  loadCapabilityInputs,
  readCapabilitySurfaces,
  validateCapabilitySurfaces,
} from '../../scripts/lib/capability-inputs.mjs'
import { checkFormalCertification } from '../../scripts/check-formal-certification.mjs'

const COMMIT = '1'.repeat(40)
const TREE = '2'.repeat(40)
const HASH = (char: string) => char.repeat(64)
const RUN_ID = '00000000-0000-4000-8000-000000000001'
const SCOPED = '@dsh-electron/dsh-plugin-multi-root-workspace'
const ALIAS = 'dsh-plugin-multi-root-workspace'
const VERSION = '0.1.26'
const TARGETS = loadReleaseTargets()
const IDENTITY = { testedCommit: COMMIT, testedTree: TREE, dirty: false }
const SUPPORT_VERSIONS = ['0.2.2-rc.5', '0.2.3-alpha.4']
const MANIFEST = {
  artifacts: [
    { name: SCOPED, version: VERSION, tarballSha256: HASH('a'), bytes: 4096, coreDigest: HASH('b'), packageDigest: HASH('c') },
    { name: ALIAS, version: VERSION, tarballSha256: HASH('d'), bytes: 4096 },
  ],
}
const CASES = [
  { id: 'ACC-CORE-001', capabilities: ['identity.origin'] },
  { id: 'ACC-CORE-002', capabilities: ['identity.origin', 'composition.guard'] },
  { id: 'ACC-CORE-003', capabilities: ['grant.deny.full'] },
  { id: 'ACC-HOST-001', capabilities: [] },
]

function baseInput(overrides: Record<string, unknown> = {}) {
  const runId = typeof overrides.runId === 'string' ? overrides.runId : RUN_ID
  return {
    schema: 1,
    runId,
    targetId: 'CT-web-darwin-rc5',
    caseId: 'ACC-CORE-001',
    status: 'PASS',
    specCommit: COMMIT,
    testedCommit: COMMIT,
    testedTree: TREE,
    artifact: {
      name: SCOPED,
      version: VERSION,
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
      lockfileSha256: HASH('e'),
      compiler: 'typescript@6.0.3',
      flagsDigest: HASH('f'),
      libDigest: HASH('0'),
      inputDigest: HASH('1'),
    },
    checks: [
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
    ],
    observation: 'synthetic sealed record for capability input mapping tests',
    archive: {
      path: `.engineering/certification/runs/${runId}.jsonl`,
      sha256: HASH('9'),
      bytes: 64,
    },
    time: '2026-12-21T00:00:00.000Z',
    sourceMapping: 'verified',
    ...overrides,
  }
}

function makeRecord(overrides: Record<string, unknown> = {}) {
  return createCertificationRecord(baseInput(overrides) as never)
}

function derive(records: unknown[], extra: Record<string, unknown> = {}) {
  return deriveCapabilityInputs({
    records,
    identity: IDENTITY,
    manifest: MANIFEST,
    targets: TARGETS,
    supportVersions: SUPPORT_VERSIONS,
    cases: CASES,
    ...extra,
  })
}

const backendCheck = { id: 'tui-dsh-backend', kind: 'artifact', assertion: 'declared DSH CLI',
  expected: 'backend version', actual: '0.2.2-rc.5', result: 'pass' }

function tuiRecord(backend = [backendCheck]) {
  const runId = '00000000-0000-4000-8000-000000000003'
  return createCertificationRecord(baseInput({
    runId,
    targetId: 'CT-tui-darwin-0202',
    checks: [...baseInput().checks, ...backend],
    caseId: 'ACC-CORE-001',
    artifact: {
      name: ALIAS,
      version: VERSION,
      tarballSha256: HASH('d'),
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
      host: 'tui',
      mode: 'native',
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
    archive: {
      path: `.engineering/certification/runs/${runId}.jsonl`,
      sha256: HASH('9'),
      bytes: 64,
    },
    sourceMapping: 'SOURCE_MAPPING_UNVERIFIED',
  }) as never)
}

describe('capability inputs: sealed-record derivation', () => {
  it('produces zero contexts/evidence and all missing targets when no sealed records exist', () => {
    const empty = derive([])
    assert.equal(empty.contexts.length, 0)
    assert.equal(empty.evidence.length, 0)
    assert.deepEqual(empty.expectedReports, {})
    assert.equal(empty.missingTargets.length, TARGETS.length)
    assert.equal(empty.missingTargets.length, 19)
    assert.equal(empty.links.length, 0)
    assert.deepEqual(empty.errors, [])

    const zeroCatalog = buildCatalog({ contexts: empty.contexts, evidence: empty.evidence })
    assert.equal(zeroCatalog.rules.some(rule => rule.verdict.status === 'SUPPORTED'), false)
  })

  it('maps one sealed PASS record to an exact context and linked evidence digest', () => {
    const record = makeRecord()
    const result = derive([record])
    assert.deepEqual(result.errors, [])
    assert.equal(result.contexts.length, 1)
    const context = result.contexts[0]
    assert.ok(isId(context.id))
    assert.equal(context.mode, 'native')
    assert.equal(context.host, 'web')
    assert.equal(context.dsh, '0.2.2-rc.5')
    assert.equal(context.hostVersion, '0.2.2-rc.5')
    assert.equal(context.os, 'darwin')
    assert.equal(context.osBuild, '24.6.0')
    assert.equal(context.arch, 'arm64')
    assert.equal(context.node, '24.22.3')
    assert.equal(context.abi, '137')
    assert.equal(context.packageName, SCOPED)
    assert.equal(context.version, VERSION)
    assert.equal(context.tarball, HASH('a'))
    assert.equal(context.core, HASH('b'))
    assert.equal(context.adapter, HASH('1'))
    assert.equal(context.provider, HASH('c'))
    assert.equal(context.runtime, HASH('f'))
    assert.equal(context.source, 'verified')
    assert.equal(context.id, stableId(`context|${canonicalJson({
      targetId: record.targetId,
      mode: record.environment.mode,
      host: record.environment.host,
      dsh: record.environment.dshVersion,
      hostVersion: record.environment.dshVersion,
      os: record.environment.platform,
      osBuild: record.environment.osBuild,
      arch: record.environment.arch,
      node: record.environment.node,
      abi: record.environment.abi,
      packageName: record.artifact.name,
      version: record.artifact.version,
      tarball: record.artifact.tarballSha256,
      core: record.artifact.coreDigest,
      adapter: record.build.inputDigest,
      provider: record.artifact.packageDigest,
      runtime: record.build.flagsDigest,
    })}`))

    assert.equal(result.evidence.length, 1)
    const evidence = result.evidence[0]
    assert.deepEqual(evidence.caps, ['identity.origin'])
    assert.deepEqual(evidence.contexts, [context.id])
    assert.equal(evidence.revision, COMMIT)
    assert.equal(evidence.result, 'pass')
    assert.equal(evidence.scope, 'native')
    assert.equal(evidence.cases.length, 1)
    assert.equal(evidence.negative.length, 1)
    const report = result.expectedReports[evidence.id]
    assert.ok(report !== undefined)
    assert.equal(digestReport(report), evidence.report)
    assert.equal(report.testedCommit, COMMIT)
    assert.equal(report.specContext, 'stage-6')
    assert.equal(report.result, 'pass')
    assert.deepEqual(report.caps, ['identity.origin'])
    assert.equal(report.certification.runId, record.runId)
    assert.equal(report.certification.recordDigest, record.digest)
    assert.equal(report.certification.archiveSha256, record.archive.sha256)
    assert.equal(report.certification.targetId, record.targetId)
    assert.equal(result.links.length, 1)
    assert.equal(result.links[0].evidenceId, evidence.id)
    assert.equal(result.links[0].contextId, context.id)
    assert.deepEqual(result.records.map(item => item.runId), [record.runId])

    const catalog = buildCatalog({ contexts: result.contexts, evidence: result.evidence })
    const rule = catalog.rules.find(item => item.cap === 'identity.origin')
    assert.ok(rule !== undefined)
    assert.equal(rule.verdict.status, 'SUPPORTED')
    assert.deepEqual(rule.verdict.evidence, [evidence.id])
    const partial = buildCatalog({ contexts: result.contexts, evidence: result.evidence, certifiedEvidenceIds: new Set() })
    assert.deepEqual(partial.evidence, result.evidence)
    assert.deepEqual(partial.contexts, result.contexts)
    const withheld = partial.rules.find(item => item.cap === 'identity.origin')
    assert.equal(withheld.verdict.status, 'UNVERIFIED')
    assert.match(withheld.verdict.gap, /target certification incomplete/u)
    const certified = buildCatalog({ contexts: result.contexts, evidence: result.evidence, certifiedEvidenceIds: new Set([evidence.id]) })
    assert.deepEqual(certified.rules, catalog.rules)
    const evidenceGate = gateEvidence(catalog, {
      expectedReports: result.expectedReports,
      certificationRecords: result.records,
      requireCertificationLinks: true,
      testedCommit: COMMIT,
      targets: TARGETS,
    })
    assert.equal(evidenceGate.ok, true, JSON.stringify(evidenceGate.issues))
  })

  it('merges multiple case records for the same exact environment into one context with separate evidence', () => {
    const first = makeRecord()
    const secondRunId = '00000000-0000-4000-8000-000000000002'
    const second = makeRecord({
      runId: secondRunId,
      caseId: 'ACC-CORE-002',
      archive: {
        path: `.engineering/certification/runs/${secondRunId}.jsonl`,
        sha256: HASH('8'),
        bytes: 64,
      },
    })
    const result = derive([first, second])
    assert.deepEqual(result.errors, [])
    assert.equal(result.contexts.length, 1)
    assert.equal(result.evidence.length, 2)
    assert.equal(result.links.length, 2)
    assert.ok(result.evidence.every(item => item.contexts[0] === result.contexts[0].id))
    assert.deepEqual(result.evidence.map(item => item.caps).sort(), [['composition.guard', 'identity.origin'], ['identity.origin']])
  })

  it('requires one exact backend observation and the selected profile baseline for TUI', () => {
    for (const checks of [[], [{ ...backendCheck, actual: '0.20.2' }], [{ ...backendCheck, actual: '0.2.3-alpha.4' }],
      [{ ...backendCheck, actual: '0.2.999' }], [{ ...backendCheck, kind: 'allow' }]]) {
      const result = derive([tuiRecord(checks)], { dshBaseline: '0.2.2-rc.5' })
      assert.equal(result.contexts.length, 0)
      assert.match(result.errors.join(' '), /TUI backend/u)
    }
    const record = tuiRecord()
    assert.equal(matchesSealedVersions({ dsh: '0.2.2-rc.5', hostVersion: '0.20.2' },
      { ...record, checks: [...record.checks, backendCheck] }), false)
  })

  it('resolves the backend baseline from the selected profile even with explicitly supplied targets', () => {
    const inputs = { records: [tuiRecord([{ ...backendCheck, actual: '0.2.3-alpha.4' }])],
      identity: IDENTITY, manifest: MANIFEST, targets: TARGETS, supportVersions: SUPPORT_VERSIONS, cases: CASES }
    const full = loadCapabilityInputs(REPO_ROOT, { ...inputs, profile: 'full' })
    assert.equal(full.contexts[0]?.dsh, '0.2.3-alpha.4')
    for (const selection of [{ profile: 'dsh-0.2.2-rc.5' }, { env: { DSH_CERT_MATRIX_PROFILE: 'dsh-0.2.2-rc.5' } }]) {
      const result = loadCapabilityInputs(REPO_ROOT, { ...inputs, ...selection })
      assert.equal(result.contexts.length, 0)
      assert.match(result.errors.join(' '), /TUI backend/u)
    }
  })

  it('keeps TUI SOURCE_MAPPING_UNVERIFIED contexts unverified and never produces SUPPORTED', () => {
    const record = tuiRecord()
    const result = derive([record])
    assert.deepEqual(result.errors, [])
    assert.equal(result.contexts.length, 1)
    const context = result.contexts[0]
    assert.equal(context.host, 'tui')
    assert.equal(context.dsh, '0.2.2-rc.5')
    assert.equal(matchesSealedVersions(context, record), true)
    assert.equal(matchesSealedVersions({ ...context, dsh: context.hostVersion }, record), false)
    assert.equal(matchesSealedVersions({ ...context, hostVersion: context.dsh }, record), false)
    assert.equal(context.hostVersion, '0.20.2')
    assert.equal(context.source, 'SOURCE_MAPPING_UNVERIFIED')
    assert.equal(result.evidence.length, 1)
    const evidence = result.evidence[0]
    assert.equal(result.expectedReports[evidence.id].certification.runId, record.runId)

    const catalog = buildCatalog({ contexts: result.contexts, evidence: result.evidence })
    assert.equal(catalog.rules.some(rule => rule.verdict.status === 'SUPPORTED'), false)
    const rule = catalog.rules.find(item => item.cap === 'identity.origin')
    assert.ok(rule !== undefined)
    assert.equal(rule.verdict.status, 'UNVERIFIED')
    assert.match(rule.verdict.gap, /SOURCE_MAPPING_UNVERIFIED/u)

    const evidenceGate = gateEvidence(catalog, {
      expectedReports: result.expectedReports,
      certificationRecords: result.records,
      requireCertificationLinks: true,
      testedCommit: COMMIT,
      targets: TARGETS,
    })
    assert.equal(evidenceGate.ok, true, JSON.stringify(evidenceGate.issues))

    const promoted = structuredClone(catalog)
    const promotedRule = promoted.rules.find(item => item.cap === 'identity.origin')
    promotedRule.verdict = { status: 'SUPPORTED', evidence: [evidence.id] }
    const promotedGate = gateEvidence(promoted, {
      expectedReports: result.expectedReports,
      certificationRecords: result.records,
      requireCertificationLinks: true,
      testedCommit: COMMIT,
      targets: TARGETS,
    })
    assert.equal(promotedGate.ok, false)
    assert.ok(promotedGate.issues.some(issue => issue.reason.includes('unverified-source context')))
  })

  it('rejects blocked, failed, not-run, stale artifact, stale commit, and missing-manifest records', () => {
    const blocked = makeRecord({
      status: 'BLOCKED',
      checks: [{ id: 'blocked-host', kind: 'state', assertion: 'host unavailable', expected: 'available', actual: 'missing', result: 'not-run' }],
    })
    const blockedResult = derive([blocked])
    assert.equal(blockedResult.contexts.length, 0)
    assert.equal(blockedResult.evidence.length, 0)
    assert.ok(blockedResult.errors.some(message => message.includes('status BLOCKED')))

    const failed = makeRecord({
      status: 'FAIL',
      checks: [
        { id: 'allow-write', kind: 'allow', assertion: 'write', expected: 'allowed', actual: 'denied', result: 'fail' },
        { id: 'deny-outside', kind: 'deny', assertion: 'deny', expected: 'sandbox-denied', actual: 'allowed', result: 'fail' },
      ],
    })
    const failedResult = derive([failed])
    assert.equal(failedResult.contexts.length, 0)
    assert.ok(failedResult.errors.some(message => message.includes('status FAIL')))

    const notRun = makeRecord({
      status: 'NOT_RUN',
      checks: [{ id: 'not-run', kind: 'state', assertion: 'not executed', expected: 'available', actual: 'not-run', result: 'not-run' }],
    })
    const notRunResult = derive([notRun])
    assert.equal(notRunResult.contexts.length, 0)
    assert.ok(notRunResult.errors.some(message => message.includes('status NOT_RUN')))

    const record = makeRecord()
    const staleArtifactRecord = makeRecord({
      artifact: {
        ...baseInput().artifact,
        tarballSha256: HASH('7'),
      },
    })
    const staleArtifact = derive([staleArtifactRecord])
    assert.equal(staleArtifact.contexts.length, 0)
    assert.equal(staleArtifact.evidence.length, 0)
    assert.ok(staleArtifact.errors.some(message => message.includes('stale artifact identity')))

    const staleCommit = derive([record], { identity: { testedCommit: '3'.repeat(40), testedTree: TREE, dirty: false } })
    assert.equal(staleCommit.contexts.length, 0)
    assert.ok(staleCommit.errors.some(message => message.includes('stale commit/tree')))

    const noManifest = derive([record], { manifest: undefined })
    assert.equal(noManifest.contexts.length, 0)
    assert.equal(noManifest.evidence.length, 0)
    assert.ok(noManifest.errors.some(message => message.includes('no current dual-artifact manifest')))

    const dirty = derive([record], { identity: { ...IDENTITY, dirty: true } })
    assert.equal(dirty.contexts.length, 0)
    assert.ok(dirty.errors.some(message => message.includes('working tree is dirty')))
  })

  it('writes no contexts for records whose acceptance case has no active capabilities', () => {
    const record = makeRecord({ caseId: 'ACC-HOST-001' })
    const result = derive([record])
    assert.deepEqual(result.errors, [])
    assert.equal(result.contexts.length, 1)
    assert.equal(result.evidence.length, 0)
    assert.deepEqual(result.expectedReports, {})
    assert.equal(result.missingTargets.length, TARGETS.length - 1)
  })
})

describe('capability surfaces, consistency and requirement closure', () => {
  it('declares mandatory capabilities SUPPORTED and remaining active capabilities UNVERIFIED in docs/UI', () => {
    const path = join(REPO_ROOT, SURFACES_FILE)
    assert.equal(existsSync(path), true)
    const surfaces = readCapabilitySurfaces(REPO_ROOT)
    assert.deepEqual(validateCapabilitySurfaces(surfaces), [])
    assert.equal(Object.keys(surfaces.docs).length, ACTIVE_CAPABILITIES.length)
    assert.equal(Object.keys(surfaces.ui).length, ACTIVE_CAPABILITIES.length)
    for (const cap of ACTIVE_CAPABILITIES) {
      const expected = MANDATORY_CAPABILITIES.includes(cap) ? 'SUPPORTED' : 'UNVERIFIED'
      assert.equal(surfaces.docs[cap], expected)
      assert.equal(surfaces.ui[cap], expected)
    }
    assert.deepEqual(surfaces.knownUnsupported, [
      'grant.fixed.readonly',
      'grant.deny.full',
      'grant.cap.unbound',
      'home.protect.full',
      'process.confine.extra',
    ])
    const missing = structuredClone(surfaces)
    delete missing.docs['files.local']
    assert.ok(validateCapabilitySurfaces(missing).some(message => message.includes('missing capability "files.local"')))
    const badStatus = structuredClone(surfaces)
    badStatus.ui['files.local'] = 'SUPPORTED'
    badStatus.docs['files.local'] = 'SUPPORTED'
    assert.equal(validateCapabilitySurfaces(badStatus).length, 0)
    const unknownUnsupported = structuredClone(surfaces)
    unknownUnsupported.knownUnsupported.push('not.a.cap')
    assert.ok(validateCapabilitySurfaces(unknownUnsupported).some(message => message.includes('not an active capability')))
  })

  it('rejects docs/UI drift and knownUnsupported overrides without evidence', () => {
    const surfaces = readCapabilitySurfaces(REPO_ROOT)
    const zeroCatalog = buildCatalog({ contexts: [] })
    const unverifiedSurfaces = {
      docs: Object.fromEntries(Object.keys(surfaces.docs).map(cap => [cap, 'UNVERIFIED'])),
      ui: Object.fromEntries(Object.keys(surfaces.ui).map(cap => [cap, 'UNVERIFIED'])),
    }
    assert.equal(gateConsistency(zeroCatalog, {
      docs: unverifiedSurfaces.docs,
      ui: unverifiedSurfaces.ui,
      knownUnsupported: surfaces.knownUnsupported,
    }).ok, true)
    assert.equal(gateConsistency(zeroCatalog, {
      docs: surfaces.docs,
      ui: surfaces.ui,
      knownUnsupported: surfaces.knownUnsupported,
    }).ok, false)

    const drift = gateConsistency(zeroCatalog, {
      docs: { ...unverifiedSurfaces.docs, 'files.local': 'SUPPORTED' },
      ui: unverifiedSurfaces.ui,
      knownUnsupported: surfaces.knownUnsupported,
    })
    assert.ok(drift.issues.some(issue => issue.reason.includes('docs status')))

    const result = derive([makeRecord()])
    const catalog = buildCatalog({ contexts: result.contexts, evidence: result.evidence })
    const evidenceId = result.evidence[0].id
    const rule = catalog.rules.find(item => item.cap === 'grant.deny.full')
    assert.ok(rule !== undefined)
    rule.verdict = { status: 'SUPPORTED', evidence: [evidenceId] }
    const overridden = gateConsistency(catalog, {
      docs: { ...surfaces.docs, 'grant.deny.full': 'SUPPORTED' },
      ui: { ...surfaces.ui, 'grant.deny.full': 'SUPPORTED' },
      knownUnsupported: surfaces.knownUnsupported,
    })
    assert.ok(overridden.issues.some(issue => issue.reason.includes('known UNSUPPORTED')))
  })

  it('invalidates dependent rules through the requirement closure', () => {
    const context = derive([makeRecord()]).contexts[0]
    const contextId = context.id
    const definitions = defaultDefinitions().filter(definition => ['ssh.control', 'ssh.exec'].includes(definition.id))
    const evidenceId = stableId('closure-evidence')
    const catalog = {
      schema: 1,
      contexts: [context],
      definitions,
      requirements: [{
        operation: 'remote_bash',
        contract: 'TGT-REMOTE',
        all: ['ssh.control', 'ssh.exec'],
        extra: [],
        denialScope: 'host',
      }],
      evidence: [],
      rules: [
        { id: stableId('closure-control'), contexts: [contextId], cap: 'ssh.control', verdict: { status: 'SUPPORTED', evidence: [evidenceId] } },
        { id: stableId('closure-exec'), contexts: [contextId], cap: 'ssh.exec', verdict: { status: 'SUPPORTED', evidence: [evidenceId] } },
      ],
    }
    const regression = gateRegression(catalog, {
      baseline: {
        [`${contextId}:ssh.control`]: 'UNVERIFIED',
        [`${contextId}:ssh.exec`]: 'SUPPORTED',
      },
    })
    assert.equal(regression.ok, false)
    assert.ok(regression.issues.some(issue => issue.reason.includes('dependency closure invalidation') && issue.reason.includes('ssh.exec')))
  })
})

describe('formal certification gate', () => {
  it('rejects the current uncertified repository without writing', () => {
    const catalogPath = join(REPO_ROOT, '.engineering/certification/capability-registry.json')
    const beforeExists = existsSync(catalogPath)
    const before = beforeExists ? readFileSync(catalogPath, 'utf8') : undefined
    const result = checkFormalCertification(REPO_ROOT)
    assert.equal(result.ok, false)
    assert.equal(result.certification.certification, false)
    if (result.certification.manifestPresent) {
      assert.ok(result.certification.missing.length > 0)
    } else {
      assert.ok(result.errors.some(error => /dual-artifact manifest is missing/u.test(error)))
    }
    assert.equal(result.capability.ok, false)
    assert.ok(result.errors.length > 0)
    assert.equal(existsSync(catalogPath), beforeExists)
    if (beforeExists) assert.equal(readFileSync(catalogPath, 'utf8'), before)
  })
})
