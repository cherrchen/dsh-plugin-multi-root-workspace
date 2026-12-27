import { describe, expect, it } from 'vitest'
import {
  ACTIVE_CAPABILITIES,
  MANDATORY_CAPABILITIES,
  buildCatalog,
  compileCapabilities,
  digestReport,
  loadReleaseTargets,
  requireCapabilities,
  runSixGates,
  stableId,
} from '../../scripts/lib/capability-catalog.mjs'
import { gateExample, runGateCommand } from './fixtures/capability-gates.mjs'

const gates = {
  schema: 'invalid-capability-registry',
  completeness: 'capability-incomplete',
  evidence: 'capability-evidence-invalid',
  condition: 'capability-condition-invalid',
  consistency: 'capability-inconsistency',
  regression: 'capability-regression',
}
const claims = { SUPPORTED: MANDATORY_CAPABILITIES.length + 1, CONDITIONAL: 1 }

function reject(run: ReturnType<typeof runGateCommand>, name: keyof typeof gates) {
  const { result, exit } = run
  expect(exit).toBe(1)
  expect(result.ok).toBe(false)
  expect(result.compiled).toEqual({})
  for (const counts of [result.verdicts, result.counts, result.verdictDistribution.capabilities, result.verdictDistribution.rules]) {
    expect(counts).toMatchObject({ SUPPORTED: 0, CONDITIONAL: 0 })
  }
  const gate = result.gates[name]
  expect(gate).toMatchObject({ gate: name, ok: false, code: gates[name] })
  expect(gate.negative).toBe(gate.issues.length)
  expect(gate.negative).toBeGreaterThan(0)
  return gate.issues as { pointer: string, reason: string }[]
}

describe('capability gates through the explicit-input CLI', () => {
  it.each(['check', 'verify'])('preserves JSON keys through %s and rejects an escaped duplicate', command => {
    const example = gateExample()
    const control = runGateCommand(example, { command })
    expect(control.exit).toBe(0)
    expect(Object.keys(control.result.gates)).toEqual(Object.keys(gates))
    for (const name of Object.keys(gates)) expect(control.result.gates[name].ok).toBe(true)
    expect(control.result.counts).toMatchObject(claims)
    expect(control.result.compiled[example.context]['skills.route'].status).toBe('CONDITIONAL')

    const raw = JSON.stringify(example.catalog).replace('"node":', '"no\\u0064e":"24.9.0","node":')
    const run = runGateCommand(example, { command, raw })
    expect(reject(run, 'schema')).toContainEqual({ pointer: '/contexts/0/node', reason: 'duplicate key "node"' })
    expect(run.result.rejectedInput.rules).toMatchObject(claims)
    expect(run.result.counts.UNVERIFIED).toBe(ACTIVE_CAPABILITIES.length)
  })

  it('stops at Schema on malformed nested records without losing their pointers', () => {
    const { catalog, context, input } = gateExample()
    catalog.contexts[0].node = 2.3
    catalog.rules[0].verdict = null
    catalog.requirements[0].extra = [null]
    const run = runGateCommand({ catalog, input })
    const paths = reject(run, 'schema').map(issue => issue.pointer)
    expect(paths).toEqual(expect.arrayContaining(['/contexts/0/node', '/rules/0/verdict', '/requirements/0/extra/0']))
    expect(run.result.rejectedInput.invalidRules).toBe(1)
    for (const name of Object.keys(gates).slice(1)) expect(run.result.gates[name].code).toBe('catalog-unavailable')
    const compiled = compileCapabilities(catalog, context)
    expect(compiled).toMatchObject({ ok: false, error: { code: 'invalid-capability-registry' } })
    expect(compiled.issues.map((issue: { pointer: string }) => issue.pointer)).toEqual(paths)
    expect(compiled).not.toHaveProperty('value')
    expect(requireCapabilities({ catalog, context, operation: 'files', facts: input.facts }).ok).toBe(false)
  })

  it('retains the missing file error and identifies every target missing from an empty registry', () => {
    const absent = runGateCommand(gateExample(), { command: 'verify', missing: true })
    expect(reject(absent, 'completeness')[0]?.pointer).toBe('/catalog')
    const catalog = buildCatalog({ contexts: [] })
    const result = runSixGates({ catalog })
    expect(result.ok).toBe(false)
    expect(result.counts.UNVERIFIED).toBe(ACTIVE_CAPABILITIES.length)
    const missing = result.gates.completeness.issues.filter((issue: { pointer: string }) => issue.pointer === '/contexts')
    const targets = loadReleaseTargets()
    expect(missing).toHaveLength(targets.length)
    for (const target of targets) expect(missing).toContainEqual(expect.objectContaining({ reason: expect.stringContaining(target.id) }))
  })

  it('reports the missing operation need at both the requirement and call site', () => {
    const example = gateExample()
    const index = example.catalog.requirements.findIndex((row: { operation: string }) => row.operation === 'files')
    example.catalog.requirements[index].all = []
    const issues = reject(runGateCommand(example), 'completeness')
    for (const pointer of [`/requirements/${index}/all`, '/callGraph/files/0']) {
      expect(issues).toContainEqual({ pointer, reason: expect.stringContaining('files.local') })
    }
  })

  it('keeps an operation capability required after an attempted optional downgrade', () => {
    const example = gateExample()
    const { context, catalog, input } = example
    const definition = catalog.definitions.find((row: { id: string }) => row.id === 'files.local')
    definition.kind = 'optional'
    const issues = reject(runGateCommand(example), 'consistency')
    expect(issues).toContainEqual(expect.objectContaining({ reason: expect.stringMatching(/files\.local.*frozen kind "operation"/u) }))
    const rule = catalog.rules.find((row: { cap: string }) => row.cap === 'files.local')
    rule.verdict = { status: 'UNVERIFIED', gap: 'no verified local file support' }
    expect(requireCapabilities({ catalog, context, operation: 'files', facts: input.facts })).toMatchObject({
      ok: false, error: { scope: 'operation', missing: ['files.local'], code: 'capability-missing' },
    })
  })

  it('rejects changed negative observations both before and after digest recomputation', () => {
    const example = gateExample()
    example.report.negative[0].observedAbsent = false
    const issues = reject(runGateCommand(example), 'evidence')
    expect(issues).toContainEqual({ pointer: '/evidence/0/report', reason: expect.stringMatching(/digest mismatch/u) })
    example.evidence.report = digestReport(example.report)
    const recomputed = reject(runGateCommand(example), 'evidence')
    expect(recomputed).toContainEqual({ pointer: '/evidence/0/negative/0/observedAbsent', reason: expect.stringMatching(/absence/u) })
    expect(recomputed.some(issue => issue.reason.includes(example.evidence.id))).toBe(true)
    expect(recomputed.some(issue => issue.reason.includes('digest mismatch'))).toBe(false)
  })

  it('refuses isolated reports when sealed certification links are required', () => {
    const example = gateExample()
    Object.assign(example.input, { requireCertificationLinks: true })
    const issues = reject(runGateCommand(example), 'evidence')
    expect(issues).toContainEqual({ pointer: '/evidence/0', reason: expect.stringMatching(/missing certification link/u) })
  })

  it('rejects unreachable conditions even with a present trusted fact', () => {
    const example = gateExample()
    example.conditional.verdict.when = { all: [true, false].map(equals => ({ fact: 'dispatch.known', equals })) }
    const issues = reject(runGateCommand(example), 'condition')
    expect(issues).toContainEqual({ pointer: expect.stringMatching(/\/verdict\/when$/u), reason: expect.stringMatching(/unsatisfiable/u) })
  })

  it('requires usable facts only when checking a supplied snapshot', () => {
    const { catalog, input, context } = gateExample()
    const family = { catalog, context, operation: 'skills' }
    expect(runSixGates({ ...input, catalog, facts: undefined }).ok).toBe(true)
    expect(requireCapabilities({ ...family, facts: input.facts }).ok).toBe(true)
    const facts = { 'dispatch.known': false }
    expect(runSixGates({ ...input, catalog, facts }).ok).toBe(true)
    expect(requireCapabilities({ ...family, facts })).toMatchObject({
      ok: false, error: { code: 'capability-missing', missing: ['skills.route'] },
    })
  })

  it.each([
    ['missing', {}, [], 'condition-unavailable'],
    ['unknown', { 'dispatch.known': 'unknown' }, [], 'unknown-fact'],
    ['expired', { 'dispatch.known': true }, ['dispatch.known'], 'stale-fact'],
  ] as const)('reports the affected fact and operation on a %s probe', (_kind, facts, expiredFacts, reason) => {
    const example = gateExample()
    Object.assign(example.input, { facts, expiredFacts })
    const issues = reject(runGateCommand(example), 'condition')
    expect(issues).toContainEqual({ pointer: '/facts/dispatch.known', reason: expect.stringContaining('dispatch.known') })
    const { catalog, context } = example
    const denial = requireCapabilities({ catalog, context, operation: 'skills', facts, expiredFacts })
    expect(denial).toMatchObject({
      ok: false, error: {
        code: 'capability-condition-unavailable', reason, contract: 'TGT-CAPABILITY',
        missing: ['skills.route'], scope: 'operation', remedy: expect.stringMatching(/refresh/u),
      },
    })
  })

  it('reports only unavailable variants in the failing operation', () => {
    const { catalog, context, input } = gateExample()
    const need = {
      all: ['files.local'], denialScope: 'root',
      extra: [{ when: { fact: 'targets.pinned', equals: true }, require: ['host.confirm'] }],
    }
    const denial = requireCapabilities({ catalog, context, need, facts: input.facts, staleFacts: ['targets.pinned'] })
    expect(denial).toMatchObject({ ok: false, error: { reason: 'stale-fact', scope: 'root', missing: ['host.confirm'] } })
  })

  it('preserves input errors without returning a map when all six individual checks pass', () => {
    const example = gateExample()
    const errors = ['an input was not verified']
    Object.assign(example.input, { errors })
    const { result, exit } = runGateCommand(example)
    expect(exit).toBe(1)
    for (const name of Object.keys(gates)) expect(result.gates[name].ok).toBe(true)
    expect(result).toMatchObject({
      ok: false, inputsErrors: errors, counts: { SUPPORTED: 0, CONDITIONAL: 0 },
      rejectedInput: { rules: claims, projected: { capabilities: claims } },
    })
    expect(result.compiled).toEqual({})
    expect(result.counts.UNVERIFIED).toBe(ACTIVE_CAPABILITIES.length)
  })

  it('invalidates the whole catalog on a conflicting rule in a different context', () => {
    const { catalog, context, input } = gateExample()
    const second = stableId('second-context')
    catalog.contexts.push({ ...catalog.contexts[0], id: second, osBuild: 'fixture-2' })
    const rule = { ...catalog.rules.find((row: { cap: string }) => row.cap === 'fs.path'), id: stableId('second-rule'), contexts: [second] }
    catalog.rules.push(rule)
    expect(compileCapabilities(catalog, context).ok).toBe(true)
    catalog.rules.push({ ...rule, id: stableId('duplicate-in-second') })
    const compiled = compileCapabilities(catalog, context)
    expect(compiled.ok).toBe(false)
    expect(compiled).not.toHaveProperty('value')
    expect(compiled.issues).toContainEqual(expect.objectContaining({ reason: expect.stringContaining('duplicate base rule') }))
    expect(requireCapabilities({ catalog, context, operation: 'files', facts: input.facts }).ok).toBe(false)
  })

  it.each([
    [{ expiredFacts: ['dispatch.known'] }, '/facts/dispatch.known'],
    [{ staleFacts: ['dispatch.known'] }, '/facts/dispatch.known'],
    [{ factsStale: true }, '/facts/dispatch.known'],
    [{ expiredFacts: 123 }, '/expiredFacts'],
    [{ staleFacts: 'dispatch.known' }, '/staleFacts'],
    [{ factsStale: 'unknown' }, '/factsStale'],
  ] as const)('fails closed on explicit expiry metadata %j without a facts object', (options, pointer) => {
    const example = gateExample()
    const { context, catalog, input } = example
    const facts = input.facts
    Object.assign(input, { facts: undefined, ...options })
    const issues = reject(runGateCommand(example), 'condition')
    expect(issues).toContainEqual(expect.objectContaining({ pointer }))
    const denial = requireCapabilities({ catalog, context, operation: 'skills', facts, ...options })
    expect(denial).toMatchObject({
      ok: false, error: { code: 'capability-condition-unavailable', missing: ['skills.route'] },
    })
  })

  it('reports both sides of a support mismatch without promoting the rejected input', () => {
    const example = gateExample()
    example.input.docs['fs.path'] = 'SUPPORTED'
    const run = runGateCommand(example)
    expect(reject(run, 'consistency')).toContainEqual({
      pointer: '/docs/fs.path', reason: expect.stringMatching(/"SUPPORTED".*"fs.path".*"UNVERIFIED"/u),
    })
    expect(run.result.rejectedInput.projected.capabilities).toMatchObject(claims)
    expect(run.result.counts.UNVERIFIED).toBe(ACTIVE_CAPABILITIES.length)
  })

  it('rejects a duplicate base rule and identifies its capability and context', () => {
    const example = gateExample()
    const rule = example.catalog.rules.find((row: { cap: string }) => row.cap === 'files.local')
    example.catalog.rules.push({ ...rule, id: stableId('duplicate-base') })
    const issues = reject(runGateCommand(example), 'consistency')
    expect(issues.some(issue => issue.reason.includes('duplicate base rule') &&
      issue.reason.includes('files.local') && issue.reason.includes(example.context))).toBe(true)
    expect(compileCapabilities(example.catalog, example.context).ok).toBe(false)
  })

  it('invalidates both direct and transitive dependants of an unapproved support change', () => {
    const example = gateExample()
    const baseline = Object.fromEntries(Object.entries(example.input.docs).map(([key, value]) => [`${example.context}:${key}`, value]))
    const changed = example.context + ':dispatch.bound'
    baseline[changed] = 'UNVERIFIED'
    Object.assign(example.input, { baseline, dependencyGraph: { 'skills.route': ['files.local'], 'files.local': ['dispatch.bound'] } })
    const issues = reject(runGateCommand(example), 'regression')
    expect(issues).toContainEqual({ pointer: '/baseline/' + changed, reason: expect.stringMatching(/widens support.*without an approved change record/u) })
    for (const cap of ['files.local', 'skills.route']) {
      expect(issues).toContainEqual({ pointer: '/baseline/' + cap, reason: expect.stringMatching(/closure invalidation:.*dispatch\.bound/u) })
    }
  })

  it('rejects old evidence after the baseline tarball changes', () => {
    const example = gateExample()
    const baseline = structuredClone(example.catalog)
    baseline.contexts[0].tarball = 'f'.repeat(64)
    Object.assign(example.input, { baseline })
    const issues = reject(runGateCommand(example), 'regression')
    expect(issues.some(issue => issue.reason.includes(example.evidence.id) && issue.reason.includes('cannot be reused'))).toBe(true)
  })
})
