import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import {
  ACTIVE_CAPABILITIES,
  MANDATORY_CAPABILITIES,
  buildCatalog,
  defaultDefinitions,
  defaultRequirements,
  digestReport,
  gateCompleteness,
  gateCondition,
  gateConsistency,
  gateEvidence,
  gateRegression,
  gateSchema,
  generateCatalog,
  narrowCapabilities,
  requireCapabilities,
  runSixGates,
  stableId,
} from '../../scripts/lib/capability-catalog.mjs'

const CONTEXT_ID = '11111111-1111-4111-8111-111111111111'
const CONTEXT_ID_2 = '11111111-1111-4111-8111-111111111112'
const CASE_ID = '22222222-2222-4222-8222-222222222222'
const NEG_ID = '22222222-2222-4222-8222-222222222223'
const REVISION = 'a'.repeat(40)
const HASHES = {
  tarball: 'a'.repeat(64),
  core: 'b'.repeat(64),
  adapter: 'c'.repeat(64),
  provider: 'd'.repeat(64),
  runtime: 'e'.repeat(64),
}
const CONTEXT = {
  id: CONTEXT_ID,
  mode: 'native',
  host: 'web',
  dsh: '0.2.2-rc.5',
  hostVersion: '0.2.2-rc.5',
  os: 'darwin',
  osBuild: '24.6.0',
  arch: 'arm64',
  node: '24.22.0',
  abi: '137',
  packageName: '@dsh-electron/dsh-plugin-multi-root-workspace',
  version: '0.1.0',
  ...HASHES,
  source: 'verified',
}
const CONTEXT_2 = { ...CONTEXT, id: CONTEXT_ID_2 }
const TARGET = {
  id: 'CT-web-darwin-rc5',
  host: 'web',
  platform: 'darwin',
  dshVersion: 'dsh-0.2.2-rc.5',
  artifact: 'dsh',
  modes: ['native', 'enhanced'],
  backends: [],
}
const SUPPORTED_CAPS = [...MANDATORY_CAPABILITIES, 'files.local']
const EV_SUPPORT_ID = stableId('ev-support')
const EV_COND_ID = stableId('ev-cond')

function makeReport(caps, overrides = {}) {
  return {
    testedCommit: REVISION,
    specContext: 'stage-6',
    contexts: [CONTEXT_ID],
    caps: [...caps],
    cases: [{ id: CASE_ID, result: 'pass' }],
    negative: [{ id: NEG_ID, result: 'pass', code: 'capability-missing', observedAbsent: true }],
    markers: [{ name: 'no-write-marker', ok: true }],
    artifact: { ...HASHES },
    host: 'web',
    os: 'darwin',
    mode: 'native',
    result: 'pass',
    ...overrides,
  }
}

function evidenceRecord(id, caps, report) {
  return {
    id,
    report: digestReport(report),
    revision: REVISION,
    contexts: [CONTEXT_ID],
    caps: [...caps],
    scope: 'portable',
    cases: [CASE_ID],
    negative: [NEG_ID],
    result: 'pass',
  }
}

function makeFixture() {
  const supportReport = makeReport(SUPPORTED_CAPS)
  const conditionalReport = makeReport(['skills.route'])
  const evidence = [
    evidenceRecord(EV_SUPPORT_ID, SUPPORTED_CAPS, supportReport),
    evidenceRecord(EV_COND_ID, ['skills.route'], conditionalReport),
  ]
  const rules = ACTIVE_CAPABILITIES.map(cap => {
    const id = stableId(`rule|${CONTEXT_ID}|${cap}`)
    if (SUPPORTED_CAPS.includes(cap)) {
      return { id, contexts: [CONTEXT_ID], cap, verdict: { status: 'SUPPORTED', evidence: [EV_SUPPORT_ID] } }
    }
    if (cap === 'skills.route') {
      return {
        id,
        contexts: [CONTEXT_ID],
        cap,
        verdict: {
          status: 'CONDITIONAL',
          evidence: [EV_COND_ID],
          when: { fact: 'dispatch.known', equals: true },
          otherwise: 'dispatch identity unknown',
        },
      }
    }
    return { id, contexts: [CONTEXT_ID], cap, verdict: { status: 'UNVERIFIED', gap: `no verified evidence for ${cap}` } }
  })
  const statuses = Object.fromEntries(ACTIVE_CAPABILITIES.map(cap => [
    cap,
    SUPPORTED_CAPS.includes(cap) ? 'SUPPORTED' : cap === 'skills.route' ? 'CONDITIONAL' : 'UNVERIFIED',
  ]))
  const catalog = {
    schema: 1,
    contexts: [CONTEXT],
    definitions: defaultDefinitions(),
    rules,
    requirements: defaultRequirements(),
    evidence,
  }
  return {
    catalog,
    supportReport,
    conditionalReport,
    statuses,
    expectedReports: { [EV_SUPPORT_ID]: supportReport, [EV_COND_ID]: conditionalReport },
  }
}

function clone(value) {
  const copy = structuredClone(value)
  if (copy === null || typeof copy !== 'object') throw new Error('fixture clone failed')
  return copy
}

function ruleOf(catalog, cap) {
  const rule = catalog.rules.find(entry => entry.cap === cap)
  if (rule === undefined) throw new Error(`missing rule for capability ${cap}`)
  return rule
}

function withReport(fixture, index, reportPatch, evidencePatch = {}) {
  const catalog = clone(fixture.catalog)
  const reports = { ...fixture.expectedReports }
  const original = index === 0 ? fixture.supportReport : fixture.conditionalReport
  const report = typeof reportPatch === 'function'
    ? reportPatch(clone(original))
    : { ...clone(original), ...reportPatch }
  const record = catalog.evidence[index]
  Object.assign(record, evidencePatch)
  record.report = digestReport(report)
  reports[record.id] = report
  return { catalog, expectedReports: reports }
}

describe('capability catalog: positive fixture and generation', () => {
  it('validates and passes all six gates on a complete honest fixture', () => {
    const fixture = makeFixture()
    const result = runSixGates({
      catalog: fixture.catalog,
      targets: [TARGET],
      docs: { ...fixture.statuses },
      ui: { ...fixture.statuses },
      runtime: { [CONTEXT_ID]: { ...fixture.statuses } },
      expectedReports: fixture.expectedReports,
      facts: { 'dispatch.known': true },
      entries: ['files', 'write.exclusive'],
      callGraph: { write: ['fs.path', 'edit'] },
    })
    for (const [name, gate] of Object.entries(result.gates)) {
      assert.equal(gate.ok, true, `${name}: ${JSON.stringify(gate.issues)}`)
    }
    assert.equal(result.ok, true)
    assert.equal(result.verdicts.SUPPORTED, SUPPORTED_CAPS.length)
    assert.equal(result.verdicts.CONDITIONAL, 1)
    assert.equal(result.verdicts.UNVERIFIED, ACTIVE_CAPABILITIES.length - SUPPORTED_CAPS.length - 1)
    assert.equal(result.verdicts.UNSUPPORTED, 0)
  })

  it('never generates SUPPORTED from design defaults, partial, fail, not-run, or unmapped evidence', () => {
    const empty = buildCatalog({ contexts: [CONTEXT] })
    assert.equal(empty.rules.length, ACTIVE_CAPABILITIES.length)
    assert.equal(empty.rules.some(rule => rule.verdict.status === 'SUPPORTED'), false)
    assert.equal(empty.rules.every(rule => rule.verdict.status === 'UNVERIFIED'), true)

    const partialRecord = { ...evidenceRecord(EV_SUPPORT_ID, ['files.local'], makeReport(['files.local'])), result: 'partial' }
    const partialCatalog = buildCatalog({ contexts: [CONTEXT], evidence: [partialRecord] })
    assert.equal(ruleOf(partialCatalog, 'files.local').verdict.status, 'UNVERIFIED')
    assert.equal(partialCatalog.rules.some(rule => rule.verdict.status === 'SUPPORTED'), false)

    const noNegative = { ...evidenceRecord(EV_SUPPORT_ID, ['files.local'], makeReport(['files.local'])), negative: [] }
    assert.equal(ruleOf(buildCatalog({ contexts: [CONTEXT], evidence: [noNegative] }), 'files.local').verdict.status, 'UNVERIFIED')

    const valid = evidenceRecord(EV_SUPPORT_ID, ['files.local'], makeReport(['files.local']))
    const generated = buildCatalog({ contexts: [CONTEXT], evidence: [valid] })
    assert.equal(ruleOf(generated, 'files.local').verdict.status, 'SUPPORTED')
    assert.deepEqual(ruleOf(generated, 'files.local').verdict.evidence, [EV_SUPPORT_ID])

    const unmappedContext = { ...CONTEXT, source: 'SOURCE_MAPPING_UNVERIFIED' }
    const unmapped = evidenceRecord(EV_SUPPORT_ID, ['files.local'], makeReport(['files.local']))
    const unmappedCatalog = buildCatalog({ contexts: [unmappedContext], evidence: [unmapped] })
    assert.equal(ruleOf(unmappedCatalog, 'files.local').verdict.status, 'UNVERIFIED')

    const noContexts = generateCatalog({ contexts: [] })
    assert.equal(noContexts.contexts.length, 0)
    assert.equal(noContexts.rules.length, 0)
    assert.equal(noContexts.definitions.length, 55)
    const completeness = gateCompleteness(noContexts)
    assert.equal(completeness.ok, false)
    assert.equal(completeness.issues.filter(issue => issue.reason.startsWith('missing certification context')).length, 19)
  })
})

describe('gate 1 schema negatives', () => {
  it('rejects duplicate keys with JSON pointers', () => {
    const result = gateSchema('{"schema":1,"schema":1}')
    assert.equal(result.ok, false)
    assert.ok(result.issues.some(issue => issue.pointer === '/schema' && /duplicate key/u.test(issue.reason)))
  })

  it('rejects unknown fields, invalid ids, retired ids, and dangling references', () => {
    const fixture = makeFixture()
    const unknownField = clone(fixture.catalog)
    unknownField.contexts[0].unexpected = true
    assert.ok(gateSchema(unknownField).issues.some(issue => issue.pointer === '/contexts/0/unexpected'))
    assert.ok(gateSchema(unknownField).issues.some(issue => issue.reason.includes('unknown field')))

    const invalidId = clone(fixture.catalog)
    invalidId.definitions[0].id = 'Bad.Id'
    assert.ok(gateSchema(invalidId).issues.some(issue => issue.pointer === '/definitions/0/id' && issue.reason.includes('must match')))

    const badContextId = clone(fixture.catalog)
    badContextId.contexts[0].id = 'not-a-uuid'
    assert.ok(gateSchema(badContextId).issues.some(issue => issue.pointer === '/contexts/0/id'))

    const retired = clone(fixture.catalog)
    retired.rules[0].cap = 'fs.managed'
    assert.ok(gateSchema(retired).issues.some(issue => issue.reason.includes('retired capability')))

    const danglingContext = clone(fixture.catalog)
    danglingContext.rules[0].contexts = ['33333333-3333-4333-8333-333333333333']
    assert.ok(gateSchema(danglingContext).issues.some(issue => issue.pointer === '/rules/0/contexts/0' && issue.reason.includes('does not exist')))

    const danglingEvidence = clone(fixture.catalog)
    danglingEvidence.rules.find(rule => rule.verdict.status === 'SUPPORTED').verdict.evidence = ['44444444-4444-4444-8444-444444444444']
    assert.ok(gateSchema(danglingEvidence).issues.some(issue => issue.reason.includes('referenced evidence')))

    const danglingCap = clone(fixture.catalog)
    danglingCap.requirements[0].all.push('mystery.cap')
    assert.ok(gateSchema(danglingCap).issues.some(issue => issue.reason.includes('has no definition')))
  })

  it('rejects condition depth/node limits, cycles, and duplicate array entries', () => {
    const fixture = makeFixture()
    let deep = { fact: 'dispatch.known', equals: true }
    for (let depth = 0; depth < 10; depth += 1) deep = { all: [deep] }
    const deepCatalog = clone(fixture.catalog)
    ruleOf(deepCatalog, 'skills.route').verdict.when = deep
    assert.ok(gateSchema(deepCatalog).issues.some(issue => issue.reason.includes('maximum depth')))

    const wideCatalog = clone(fixture.catalog)
    ruleOf(wideCatalog, 'skills.route').verdict.when = {
      all: Array.from({ length: 65 }, () => ({ fact: 'dispatch.known', equals: true })),
    }
    assert.ok(gateSchema(wideCatalog).issues.some(issue => issue.reason.includes('maximum node count')))

    const cyclic = {}
    cyclic.all = [cyclic]
    const cyclicCatalog = clone(fixture.catalog)
    ruleOf(cyclicCatalog, 'skills.route').verdict.when = cyclic
    assert.ok(gateSchema(cyclicCatalog).issues.some(issue => issue.reason.includes('circular')))

    const duplicateArray = clone(fixture.catalog)
    duplicateArray.definitions[0].platforms = ['darwin', 'darwin']
    assert.ok(gateSchema(duplicateArray).issues.some(issue => issue.reason.includes('duplicate platform')))
  })
})

describe('gate 2 completeness negatives', () => {
  it('reports missing contexts, definitions, rules, variants, platforms, entries and unused definitions', () => {
    const fixture = makeFixture()
    assert.equal(gateCompleteness(fixture.catalog, { targets: [TARGET] }).ok, true)

    const missingContext = gateCompleteness(fixture.catalog, {
      targets: [TARGET, { ...TARGET, id: 'CT-web-linux-rc5', platform: 'linux' }],
    })
    assert.equal(missingContext.ok, false)
    assert.ok(missingContext.issues.some(issue => issue.reason.includes('missing certification context for target CT-web-linux-rc5')))

    const missingDefinition = clone(fixture.catalog)
    missingDefinition.definitions = missingDefinition.definitions.filter(definition => definition.id !== 'fs.path')
    missingDefinition.rules = missingDefinition.rules.filter(rule => rule.cap !== 'fs.path')
    assert.ok(gateCompleteness(missingDefinition, { targets: [TARGET] }).issues.some(issue => issue.reason.includes('missing definition for capability "fs.path"')))

    const missingRule = clone(fixture.catalog)
    missingRule.rules = missingRule.rules.filter(rule => rule.cap !== 'fs.path')
    assert.ok(gateCompleteness(missingRule, { targets: [TARGET] }).issues.some(issue => issue.pointer === '/rules' && issue.reason.includes('fs.path')))

    const missingVariant = clone(fixture.catalog)
    const writeNeed = missingVariant.requirements.find(need => need.operation === 'write')
    writeNeed.extra = writeNeed.extra.filter(entry => !(entry.when.fact === 'session.workspaceWrite' && entry.when.equals === true))
    assert.ok(gateCompleteness(missingVariant, { targets: [TARGET] }).issues.some(issue => issue.reason.includes('missing required extra variant for operation "write"')))

    const unused = clone(fixture.catalog)
    unused.definitions.push({ id: 'custom.probe', guarantee: 'unused', owner: 'test', kind: 'operation', platforms: ['darwin'], nativeProof: false })
    assert.ok(gateCompleteness(unused, { targets: [TARGET] }).issues.some(issue => issue.reason.includes('unused definition "custom.probe"')))

    const platform = clone(fixture.catalog)
    platform.definitions[0].platforms = ['linux']
    platform.contexts = [{ ...CONTEXT, os: 'darwin' }]
    assert.ok(gateCompleteness(platform, { targets: [TARGET] }).issues.some(issue => issue.reason.includes(`missing platform coverage for "${platform.definitions[0].id}" on darwin`)))

    const variantEntry = gateCompleteness(fixture.catalog, { targets: [TARGET], entries: ['write:fs.exclusive'] })
    assert.ok(variantEntry.issues.some(issue => issue.reason.includes('missing required variant capability "fs.exclusive"')))

    const missingCall = gateCompleteness(fixture.catalog, { targets: [TARGET], callGraph: ['missing.operation'] })
    assert.ok(missingCall.issues.some(issue => issue.reason.includes('missing operation requirement "missing.operation"')))
  })
})

describe('gate 3 evidence negatives', () => {
  it('rejects partial, not-run, missing, stale, cross-context, cross-artifact, mock, duplicate and markerless evidence', () => {
    const fixture = makeFixture()
    assert.equal(gateEvidence(fixture.catalog, { expectedReports: fixture.expectedReports }).ok, true)

    const partial = withReport(fixture, 0, {}, { result: 'partial' })
    assert.ok(gateEvidence(partial.catalog, { expectedReports: partial.expectedReports }).issues.some(issue => issue.reason.includes('cannot certify')))
    const notRun = withReport(fixture, 0, {}, { result: 'not-run' })
    assert.ok(gateEvidence(notRun.catalog, { expectedReports: notRun.expectedReports }).issues.some(issue => issue.reason.includes('cannot certify')))

    const missingReport = gateEvidence(fixture.catalog, {})
    assert.ok(missingReport.issues.some(issue => issue.reason.includes('report digest cannot be recomputed')))

    const stale = withReport(fixture, 0, { testedCommit: 'b'.repeat(40) })
    assert.ok(gateEvidence(stale.catalog, { expectedReports: stale.expectedReports }).issues.some(issue => issue.reason.includes('stale evidence')))

    const mock = withReport(fixture, 0, { mockPlatform: true })
    assert.ok(gateEvidence(mock.catalog, { expectedReports: mock.expectedReports }).issues.some(issue => issue.reason.includes('mock platform')))

    const markerless = withReport(fixture, 0, report => {
      delete report.markers
      return report
    })
    assert.ok(gateEvidence(markerless.catalog, { expectedReports: markerless.expectedReports }).issues.some(issue => issue.reason.includes('missing marker checks')))

    const crossArtifact = withReport(fixture, 0, report => ({
      ...report,
      artifact: { ...report.artifact, tarball: 'f'.repeat(64) },
    }))
    assert.ok(gateEvidence(crossArtifact.catalog, { expectedReports: crossArtifact.expectedReports }).issues.some(issue => issue.reason.includes('cross-artifact')))

    const crossContext = withReport(fixture, 1, report => ({ ...report, contexts: [CONTEXT_ID_2] }), { contexts: [CONTEXT_ID_2] })
    crossContext.catalog.contexts.push(CONTEXT_2)
    assert.ok(gateEvidence(crossContext.catalog, { expectedReports: crossContext.expectedReports }).issues.some(issue => issue.reason.includes('does not cover context')))

    const duplicate = clone(fixture.catalog)
    const duplicateReports = { ...fixture.expectedReports }
    const duplicateId = stableId('duplicate-evidence')
    duplicate.evidence.push({ ...duplicate.evidence[0], id: duplicateId })
    duplicateReports[duplicateId] = fixture.supportReport
    assert.ok(gateEvidence(duplicate, { expectedReports: duplicateReports }).issues.some(issue => issue.reason.includes('duplicate evidence report/revision')))
  })
})

describe('gate 4 condition negatives and fact fail-closed behavior', () => {
  it('rejects tautological, unsatisfiable, unknown-fact, expired/missing fact and no-deny-path cases', () => {
    const fixture = makeFixture()
    assert.equal(gateCondition(fixture.catalog, { facts: { 'dispatch.known': true } }).ok, true)

    const tautology = clone(fixture.catalog)
    ruleOf(tautology, 'skills.route').verdict.when = {
      any: [
        { fact: 'dispatch.known', equals: true },
        { fact: 'dispatch.known', equals: false },
      ],
    }
    assert.ok(gateCondition(tautology).issues.some(issue => issue.reason.includes('tautological')))

    const unsatisfiable = clone(fixture.catalog)
    ruleOf(unsatisfiable, 'skills.route').verdict.when = {
      all: [
        { fact: 'dispatch.known', equals: true },
        { fact: 'dispatch.known', equals: false },
      ],
    }
    assert.ok(gateCondition(unsatisfiable).issues.some(issue => issue.reason.includes('unsatisfiable')))

    assert.ok(gateCondition(fixture.catalog, { facts: { 'bogus.fact': true } }).issues.some(issue => issue.reason.includes('unknown capability fact')))

    const unknownCondition = clone(fixture.catalog)
    ruleOf(unknownCondition, 'skills.route').verdict.when = { fact: 'bogus.fact', equals: true }
    assert.ok(gateCondition(unknownCondition).issues.some(issue => issue.reason.includes('unknown capability fact')))

    const noDenyPath = clone(fixture.catalog)
    noDenyPath.requirements[0].extra.push({ when: { fact: 'targets.pinned', equals: true }, require: [] })
    assert.ok(gateCondition(noDenyPath).issues.some(issue => issue.reason.includes('no required capability')))

    const missingFact = requireCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      operation: 'skills',
      facts: {},
    })
    assert.equal(missingFact.ok, false)
    assert.equal(missingFact.error.code, 'capability-condition-unavailable')
    assert.ok(missingFact.error.missing.includes('skills.route'))

    const expiredFact = narrowCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: { 'dispatch.known': true },
      expiredFacts: ['dispatch.known'],
    })
    assert.equal(expiredFact.ok, false)
    assert.equal(expiredFact.error.code, 'capability-condition-unavailable')
    assert.equal(expiredFact.error.reason, 'stale-fact')
  })
})

describe('gate 5 consistency negatives', () => {
  it('rejects rule conflicts, cross-cap/chained replaces, doc/UI drift, known-unsupported overrides, and unavailable mandatory capabilities', () => {
    const fixture = makeFixture()
    assert.equal(gateConsistency(fixture.catalog, {
      docs: { ...fixture.statuses },
      ui: { ...fixture.statuses },
      runtime: { [CONTEXT_ID]: { ...fixture.statuses } },
    }).ok, true)

    const duplicateBase = clone(fixture.catalog)
    duplicateBase.rules.push({ ...duplicateBase.rules[0], id: stableId('dup-base') })
    assert.ok(gateConsistency(duplicateBase, {
      docs: { ...fixture.statuses }, ui: { ...fixture.statuses }, runtime: { [CONTEXT_ID]: { ...fixture.statuses } },
    }).issues.some(issue => issue.reason.includes('duplicate base rule')))

    const chained = clone(fixture.catalog)
    const base = ruleOf(chained, 'fs.path')
    const r1 = { id: stableId('replace-1'), contexts: [CONTEXT_ID], cap: 'fs.path', replaces: base.id, verdict: { status: 'UNVERIFIED', gap: 'r1' } }
    const r2 = { id: stableId('replace-2'), contexts: [CONTEXT_ID], cap: 'fs.path', replaces: r1.id, verdict: { status: 'UNVERIFIED', gap: 'r2' } }
    chained.rules.push(r1, r2)
    assert.ok(gateConsistency(chained, {
      docs: { ...fixture.statuses }, ui: { ...fixture.statuses }, runtime: { [CONTEXT_ID]: { ...fixture.statuses } },
    }).issues.some(issue => issue.reason.includes('chains a replacement')))

    const crossCap = clone(fixture.catalog)
    const filesBase = ruleOf(crossCap, 'files.local')
    crossCap.rules.push({
      id: stableId('cross-cap'),
      contexts: [CONTEXT_ID],
      cap: 'fs.path',
      replaces: filesBase.id,
      verdict: { status: 'UNVERIFIED', gap: 'cross' },
    })
    assert.ok(gateConsistency(crossCap, {
      docs: { ...fixture.statuses }, ui: { ...fixture.statuses }, runtime: { [CONTEXT_ID]: { ...fixture.statuses } },
    }).issues.some(issue => issue.reason.includes('across capabilities')))

    const dangling = clone(fixture.catalog)
    dangling.rules.push({
      id: stableId('dangling'),
      contexts: [CONTEXT_ID],
      cap: 'fs.path',
      replaces: '44444444-4444-4444-8444-444444444444',
      verdict: { status: 'UNVERIFIED', gap: 'dangling' },
    })
    assert.ok(gateConsistency(dangling, {
      docs: { ...fixture.statuses }, ui: { ...fixture.statuses }, runtime: { [CONTEXT_ID]: { ...fixture.statuses } },
    }).issues.some(issue => issue.reason.includes('replaces a missing base rule')))

    const docsDrift = gateConsistency(fixture.catalog, {
      docs: { ...fixture.statuses, 'files.local': 'UNVERIFIED' },
      ui: { ...fixture.statuses },
      runtime: { [CONTEXT_ID]: { ...fixture.statuses } },
    })
    assert.ok(docsDrift.issues.some(issue => issue.reason.includes('docs status')))

    const missingDocsUi = gateConsistency(fixture.catalog, {})
    assert.ok(missingDocsUi.issues.some(issue => issue.pointer === '/docs' && issue.reason.includes('missing')))
    assert.ok(missingDocsUi.issues.some(issue => issue.pointer === '/ui' && issue.reason.includes('missing')))

    const knownUnsupported = clone(fixture.catalog)
    ruleOf(knownUnsupported, 'grant.deny.full').verdict = { status: 'SUPPORTED', evidence: [EV_SUPPORT_ID] }
    assert.ok(gateConsistency(knownUnsupported, {
      docs: { ...fixture.statuses, 'grant.deny.full': 'SUPPORTED' },
      ui: { ...fixture.statuses, 'grant.deny.full': 'SUPPORTED' },
      runtime: { [CONTEXT_ID]: { ...fixture.statuses, 'grant.deny.full': 'SUPPORTED' } },
      knownUnsupported: ['grant.deny.full'],
    }).issues.some(issue => issue.reason.includes('known UNSUPPORTED')))

    const kindMismatch = clone(fixture.catalog)
    kindMismatch.definitions.find(definition => definition.id === 'composition.guard').kind = 'operation'
    assert.ok(gateConsistency(kindMismatch, {
      docs: { ...fixture.statuses }, ui: { ...fixture.statuses }, runtime: { [CONTEXT_ID]: { ...fixture.statuses } },
    }).issues.some(issue => issue.reason.includes('does not match frozen kind')))

    const mandatoryUnavailable = clone(fixture.catalog)
    ruleOf(mandatoryUnavailable, 'composition.guard').verdict = { status: 'UNVERIFIED', gap: 'missing' }
    assert.ok(gateConsistency(mandatoryUnavailable, {
      docs: { ...fixture.statuses, 'composition.guard': 'UNVERIFIED' },
      ui: { ...fixture.statuses, 'composition.guard': 'UNVERIFIED' },
      runtime: { [CONTEXT_ID]: { ...fixture.statuses, 'composition.guard': 'UNVERIFIED' } },
    }).issues.some(issue => issue.reason.includes('mandatory capability "composition.guard" is not available')))
  })
})

describe('gate 6 regression negatives', () => {
  it('rejects unapproved widening, promise deletion, dependency closure invalidation, and unsafe evidence reuse', () => {
    const fixture = makeFixture()
    const widen = gateRegression(fixture.catalog, { baseline: { 'files.local': 'UNVERIFIED' } })
    assert.equal(widen.ok, false)
    assert.ok(widen.issues.some(issue => issue.reason.includes('widens support')))

    const deleted = clone(fixture.catalog)
    deleted.rules = deleted.rules.filter(rule => rule.cap !== 'fs.delete')
    const deletion = gateRegression(deleted, { baseline: { [`${CONTEXT_ID}:fs.delete`]: 'SUPPORTED' } })
    assert.equal(deletion.ok, false)
    assert.ok(deletion.issues.some(issue => issue.reason.includes('promise deleted')))

    const definitions = defaultDefinitions().filter(definition => definition.id === 'fs.path' || definition.id === 'files.local')
    const dependencyCatalog = {
      schema: 1,
      contexts: [CONTEXT],
      definitions,
      requirements: [],
      evidence: [],
      rules: [
        { id: stableId('dep-fs-path'), contexts: [CONTEXT_ID], cap: 'fs.path', verdict: { status: 'SUPPORTED', evidence: [EV_SUPPORT_ID] } },
        { id: stableId('dep-files-local'), contexts: [CONTEXT_ID], cap: 'files.local', verdict: { status: 'SUPPORTED', evidence: [EV_SUPPORT_ID] } },
      ],
    }
    const baseline = {
      [`${CONTEXT_ID}:fs.path`]: 'UNVERIFIED',
      [`${CONTEXT_ID}:files.local`]: 'SUPPORTED',
    }
    const dependencyGraph = { 'files.local': ['fs.path'] }
    const closure = gateRegression(dependencyCatalog, {
      baseline,
      dependencyGraph,
      approvedChanges: [{ key: `${CONTEXT_ID}:fs.path`, change: 'widening', decision: 'ADR-2' }],
    })
    assert.equal(closure.ok, false)
    assert.ok(closure.issues.some(issue => issue.reason.includes('dependency closure invalidation') && issue.reason.includes('files.local')))

    const closureApproved = gateRegression(dependencyCatalog, {
      baseline,
      dependencyGraph,
      approvedChanges: [
        { key: `${CONTEXT_ID}:fs.path`, change: 'widening', decision: 'ADR-2' },
        { key: `${CONTEXT_ID}:files.local`, change: 'dependency', decision: 'ADR-3' },
      ],
    })
    assert.equal(closureApproved.ok, true, JSON.stringify(closureApproved.issues))

    const baselineCatalog = clone(fixture.catalog)
    baselineCatalog.contexts[0].tarball = 'f'.repeat(64)
    const reuse = gateRegression(fixture.catalog, { baseline: baselineCatalog })
    assert.equal(reuse.ok, false)
    assert.ok(reuse.issues.some(issue => issue.reason.includes('cannot be reused across version/artifact differences')))

    const contextChange = gateRegression(fixture.catalog, {
      baseline: {
        'files.local': { status: 'SUPPORTED', evidence: [EV_SUPPORT_ID], contexts: [CONTEXT_ID_2] },
      },
    })
    assert.equal(contextChange.ok, false)
    assert.ok(contextChange.issues.some(issue => issue.reason.includes('contexts')))
  })
})

describe('runtime capability narrowing API', () => {
  it('narrows only within certified verdicts and rejects broader, stale, unknown, and binding changes', () => {
    const fixture = makeFixture()
    const narrowed = narrowCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: { 'dispatch.known': true },
    })
    assert.equal(narrowed.ok, true)
    assert.ok(narrowed.value.has('files.local'))
    assert.ok(narrowed.value.has('skills.route'))
    assert.equal(narrowed.value.has('fs.path'), false)
    assert.equal(narrowed.value.has('grant.deny.full'), false)

    const narrowedFalse = narrowCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: { 'dispatch.known': false },
    })
    assert.equal(narrowedFalse.ok, true)
    assert.equal(narrowedFalse.value.has('skills.route'), false)

    const within = narrowCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: { 'dispatch.known': true },
      within: ['files.local'],
    })
    assert.equal(within.ok, true)
    assert.deepEqual([...within.value], ['files.local'])

    const broader = narrowCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: {},
      within: ['files.local', 'fs.path'],
    })
    assert.equal(broader.ok, false)
    assert.equal(broader.error.code, 'capability-widening-rejected')
    assert.equal(broader.error.reason, 'outside-certified-verdicts')
    assert.deepEqual(broader.error.missing, ['fs.path'])

    const unknownFact = narrowCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: { 'bogus.fact': true },
    })
    assert.equal(unknownFact.ok, false)
    assert.equal(unknownFact.error.code, 'capability-condition-unavailable')
    assert.equal(unknownFact.error.reason, 'unknown-fact')

    const foreignEpoch = narrowCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: {},
      epoch: 7,
      factsEpoch: 8,
    })
    assert.equal(foreignEpoch.ok, false)
    assert.equal(foreignEpoch.error.code, 'session-stale')
    assert.equal(foreignEpoch.error.reason, 'foreign-epoch')

    const baseBinding = {
      hostRun: 'run-1',
      compositionEpoch: 1,
      capabilityEpoch: 2,
      configHash: 'c'.repeat(64),
      providerHash: 'p'.repeat(64),
      authorityGeneration: 3,
    }
    const configChanged = narrowCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: {},
      expectedBinding: baseBinding,
      binding: { ...baseBinding, configHash: '0'.repeat(64) },
    })
    assert.equal(configChanged.ok, false)
    assert.equal(configChanged.error.code, 'stale-authorization')
    assert.equal(configChanged.error.reason, 'configuration-changed')

    const providerChanged = narrowCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: {},
      expectedBinding: baseBinding,
      binding: { ...baseBinding, providerHash: '0'.repeat(64) },
    })
    assert.equal(providerChanged.ok, false)
    assert.equal(providerChanged.error.reason, 'provider-changed')

    const authorityChanged = narrowCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: {},
      expectedBinding: baseBinding,
      binding: { ...baseBinding, authorityGeneration: 4 },
    })
    assert.equal(authorityChanged.ok, false)
    assert.equal(authorityChanged.error.code, 'authority-changed')
    assert.equal(authorityChanged.error.reason, 'authority-generation-changed')
  })

  it('denies missing requirements with fixed fields and only suggests Enhanced when certified and authorized', () => {
    const fixture = makeFixture()
    const allowed = requireCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      operation: 'files',
      facts: {},
      call: '55555555-5555-4555-8555-555555555555',
    })
    assert.equal(allowed.ok, true)

    const denied = requireCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      operation: 'skills',
      facts: {},
      call: '55555555-5555-4555-8555-555555555555',
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, 'capability-condition-unavailable')
    assert.equal(denied.error.contract, 'TGT-CAPABILITY')
    assert.equal(denied.error.scope, 'operation')
    assert.equal(denied.error.correlation, '55555555-5555-4555-8555-555555555555')
    assert.ok(typeof denied.error.remedy === 'string' && denied.error.remedy.length > 0)
    assert.deepEqual(denied.error.missing, ['skills.route'])

    const explicitNeed = {
      operation: 'write.custom',
      contract: 'TGT-CAPABILITY',
      all: ['fs.path'],
      extra: [],
      denialScope: 'root',
    }
    const current = {
      mode: 'native', host: 'web', hostVersion: '0.2.2-rc.5', dsh: '0.2.2-rc.5',
      os: 'darwin', osBuild: '24.6.0', arch: 'arm64', version: '0.1.0',
    }
    const alternative = { ...current, mode: 'enhanced' }
    const modeRemedy = {
      certified: true,
      authorized: true,
      current,
      alternative,
      available: new Set([...MANDATORY_CAPABILITIES, 'fs.path']),
    }
    const modeDenied = requireCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: {},
      need: explicitNeed,
      modeRemedy,
      call: '55555555-5555-4555-8555-555555555555',
    })
    assert.equal(modeDenied.ok, false)
    assert.equal(modeDenied.error.code, 'native-contract-unsupported')
    assert.equal(modeDenied.error.requiredMode, 'enhanced')
    assert.equal(modeDenied.error.scope, 'root')
    assert.deepEqual(modeDenied.error.missing, ['fs.path'])

    const revokedDenied = requireCapabilities({
      catalog: fixture.catalog,
      context: CONTEXT_ID,
      facts: {},
      need: explicitNeed,
      modeRemedy: { ...modeRemedy, revoked: true },
      call: '55555555-5555-4555-8555-555555555555',
    })
    assert.equal(revokedDenied.ok, false)
    assert.equal(revokedDenied.error.code, 'capability-missing')
    assert.equal(revokedDenied.error.requiredMode, undefined)
  })
})
