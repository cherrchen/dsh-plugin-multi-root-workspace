import { describe, expect, it } from 'vitest'
import {
  ACTIVE_CAPABILITIES,
  MANDATORY_CAPABILITIES,
  buildCatalog,
  compileCapabilities,
  digestReport,
  gateRegression,
  loadReleaseTargets,
  narrowCapabilities,
  requireCapabilities,
  runSixGates,
  stableId,
} from '../../scripts/lib/capability-catalog.mjs'
import { dependencyExample, gateExample, relabeledExample, runGateCommand } from './fixtures/capability-gates.mjs'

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

describe('exact context and operation checks', () => {
  it.each([
    ['node', '>=24'], ['version', '0.1.x'], ['dsh', '0.2.X'], ['hostVersion', '0.2.x'],
  ])('rejects a floating %s before compilation', (field, value) => {
    const example = gateExample()
    example.catalog.contexts[0][field] = value
    const issues = reject(runGateCommand(example), 'schema')
    expect(issues).toContainEqual({ pointer: '/contexts/0/' + field, reason: expect.stringMatching(/exact/u) })
    expect(compileCapabilities(example.catalog, example.context)).not.toHaveProperty('value')
  })

  it('reports the offending replacement and rejects the entire chain at runtime', () => {
    const example = gateExample()
    const { catalog, context, input } = example
    const base = catalog.rules.find((row: { cap: string }) => row.cap === 'fs.path')
    const first = { ...base, id: stableId('first'), replaces: base.id }
    const second = { ...base, id: stableId('second'), replaces: first.id }
    const index = catalog.rules.push(first, second) - 1
    const issues = reject(runGateCommand(example), 'consistency')
    expect(issues).toContainEqual({ pointer: '/rules/' + index + '/replaces', reason: expect.stringContaining(second.id) })
    expect(compileCapabilities(catalog, context)).not.toHaveProperty('value')
    expect(requireCapabilities({ catalog, context, operation: 'files', facts: input.facts }).ok).toBe(false)
  })

  it('accounts for all entry points, unconditional needs and conditional variants', () => {
    const { catalog, input } = gateExample()
    const entries: string[] = []
    const callGraph: Record<string, string[]> = {}
    const differences: string[] = []
    const used = new Set<string>(MANDATORY_CAPABILITIES)
    for (const [index, need] of catalog.requirements.entries()) {
      const caps = new Set<string>(need.all)
      differences.push(...need.all.map(() => '/requirements/' + index + '/all'))
      for (const extra of need.extra) {
        differences.push('/requirements/' + index + '/extra')
        for (const cap of extra.require) caps.add(cap)
      }
      for (const cap of caps) used.add(cap)
      entries.push(need.operation)
      callGraph[need.operation] = [...caps]
    }
    expect([...used].sort()).toEqual([...ACTIVE_CAPABILITIES].sort())
    expect(runSixGates({ ...input, catalog, entries, callGraph }).ok).toBe(true)
    for (const need of catalog.requirements) Object.assign(need, { all: [], extra: [] })
    const result = runSixGates({ ...input, catalog, entries, callGraph })
    const paths = result.gates.completeness.issues.map((issue: { pointer: string }) => issue.pointer)
    expect(paths.filter((path: string) => path.startsWith('/requirements/')).sort()).toEqual(differences.sort())
    expect(paths.filter((path: string) => path.startsWith('/callGraph/'))).toHaveLength(Object.values(callGraph).flat().length)
    expect(result.compiled).toEqual({})

    const variant = gateExample()
    const index = variant.catalog.requirements.findIndex((item: { operation: string }) => item.operation === 'write')
    const condition = variant.catalog.requirements[index].extra[0].when
    const initial = condition.fact
    try {
      condition.fact = 'peer.current'
      const altered = runSixGates({ ...variant.input, catalog: variant.catalog })
      expect(altered.gates.completeness.issues).toContainEqual(expect.objectContaining({ pointer: '/requirements/' + index + '/extra' }))
    } finally { condition.fact = initial }
  })

  it.each([
    ['files', 'all', 'files.local', 'operation'],
    ['refresh', 'extra', 'identity.root', 'root'],
    ['files', 'kind', 'files.local', 'operation'],
  ])('denies %s with a weakened %s even when the other requirements pass', (operation, field, cap, scope) => {
    const { catalog, context, input } = gateExample()
    if (field === 'kind') catalog.definitions.find((entry: { id: string }) => entry.id === cap).kind = 'optional'
    else catalog.requirements.find((entry: { operation: string }) => entry.operation === operation)[field] = []
    const facts = { ...input.facts, 'targets.pinned': true }
    expect(runSixGates({ ...input, catalog, facts }).ok).toBe(false)
    expect(requireCapabilities({ catalog, context, operation, facts })).toMatchObject({
      ok: false, error: { contract: 'TGT-CAPABILITY', scope, missing: [cap] },
    })
  })

  it('returns capability-unsupported-on-host only when this Host lacks the capability', () => {
    const { catalog, context, input } = gateExample()
    // remote_bash is a Host-scoped need: absent ssh.* capabilities are
    // attributed to this Host, not to the operation.
    expect(requireCapabilities({ catalog, context, operation: 'remote_bash', facts: input.facts })).toMatchObject({
      ok: false,
      error: {
        code: 'capability-unsupported-on-host',
        reason: 'capability-unsupported-on-host',
        contract: 'TGT-REMOTE',
        scope: 'host',
        missing: ['ssh.control', 'ssh.exec'],
      },
    })
    // The same absent capability on an operation-scoped need keeps the
    // generic code, and a missing fact keeps the condition code.
    expect(requireCapabilities({ catalog, context, operation: 'remote_list', facts: input.facts })).toMatchObject({
      ok: false,
      error: { code: 'capability-missing', scope: 'operation', missing: ['ssh.control', 'remote.list'] },
    })
    expect(requireCapabilities({ catalog, context, operation: 'mode', facts: {} })).toMatchObject({
      ok: false, error: { code: 'capability-condition-unavailable', scope: 'host', missing: ['host.confirm'] },
    })
    // The Enhanced mode remedy still wins over the Host attribution.
    const contexts = catalog.contexts[0]
    const modeRemedy = {
      current: contexts, alternative: { ...contexts, mode: 'enhanced' }, certified: true, authorized: true,
      available: new Set([...MANDATORY_CAPABILITIES, 'ssh.control', 'ssh.exec']),
    }
    expect(requireCapabilities({ catalog, context, operation: 'remote_bash', facts: input.facts, modeRemedy })).toMatchObject({
      ok: false, error: { code: 'native-contract-unsupported', scope: 'host', requiredMode: 'enhanced' },
    })
  })

  it('rejects a tautology at its exact condition and denies narrowing', () => {
    const example = gateExample()
    const { catalog, context, conditional, input } = example
    conditional.verdict.when = { any: [true, false].map(equals => ({ fact: 'dispatch.known', equals })) }
    const issues = reject(runGateCommand(example), 'condition')
    const index = catalog.rules.indexOf(conditional)
    expect(issues).toContainEqual({ pointer: '/rules/' + index + '/verdict/when', reason: expect.stringMatching(/tautolog/u) })
    expect(compileCapabilities(catalog, context)).not.toHaveProperty('value')
    expect(narrowCapabilities({ catalog, context, facts: input.facts }).ok).toBe(false)
    expect(requireCapabilities({ catalog, context, operation: 'skills', facts: input.facts }).ok).toBe(false)
  })
})

describe('agent terminal and persistent worker requirements', () => {
  const facts = { 'session.workspaceWrite': true, 'dispatch.known': true }
  const pty = ['process.confine', 'process.admit', 'grant.scoped']
  const ptc = ['ptc.snapshot', 'ptc.admit', 'grant.scoped']
  const call = stableId('agent-terminal-call')

  function example(caps: string[]) {
    const { catalog, context, evidence } = gateExample()
    const generated = buildCatalog({ contexts: catalog.contexts, evidence: [{ ...evidence, caps: [...evidence.caps, ...caps] }] })
    return { catalog: generated, context, call }
  }

  function select(catalog: ReturnType<typeof buildCatalog>, operation: string) {
    return catalog.requirements.find((row: { operation: string }) => row.operation === operation)
  }

  it('requires the PTY startup snapshot without regranting an existing terminal', () => {
    const open = { operation: 'terminal_open', facts: { ...facts, 'run.covered': false } }
    expect(requireCapabilities({ ...example(pty), ...open })).toMatchObject({
      ok: false, error: { code: 'capability-missing', scope: 'tool', missing: ['pty.snapshot'] },
    })
    const ready = example([...pty, 'pty.snapshot'])
    expect(requireCapabilities({ ...ready, ...open }).ok).toBe(true)
    expect(requireCapabilities({ ...ready, ...open, facts })).toMatchObject({
      ok: false, error: { reason: 'missing-fact', missing: ['pty.snapshot'] },
    })
    const send = { operation: 'terminal_send', facts: { 'dispatch.known': true } }
    const terminal = example(['pty.snapshot', 'pty.owner'])
    expect(requireCapabilities({ ...terminal, ...send }).ok).toBe(true)
    expect(requireCapabilities({ ...terminal, ...send, facts: open.facts }).ok).toBe(true)
    expect(requireCapabilities({ ...example(['pty.snapshot']), ...send })).toMatchObject({
      ok: false, error: { code: 'capability-missing', missing: ['pty.owner'] },
    })
  })

  it('requires live PTC coverage for implicit and explicit resubmission needs', () => {
    const operation = 'ptc.resubmit'
    const base = example(ptc)
    const covered = { ...facts, 'run.covered': true }
    const uncovered = { ...facts, 'run.covered': false }
    const current = base.catalog.contexts[0]
    const modeRemedy = {
      current, alternative: { ...current, mode: 'enhanced' }, certified: true, authorized: true,
      available: new Set([...MANDATORY_CAPABILITIES, ...ptc]),
    }
    for (const selection of [{ operation }, { need: select(base.catalog, operation) }]) {
      const input = { ...base, ...selection }
      expect(requireCapabilities({ ...input, facts: covered }).ok).toBe(true)
      for (const [options, reason] of [
        [{ facts }, 'missing-fact'], [{ facts: { ...facts, 'run.covered': 'true' } }, 'unknown-fact'],
        [{ facts: covered, expiredFacts: ['run.covered'] }, 'stale-fact'],
      ] as const) {
        expect(requireCapabilities({ ...input, ...options })).toMatchObject({
          ok: false, error: { code: 'capability-condition-unavailable', reason, scope: 'tool', missing: ['ptc.snapshot'] },
        })
      }
      const refused = requireCapabilities({ ...input, facts: uncovered, modeRemedy })
      expect(refused).toMatchObject({
        ok: false, error: { code: 'capability-missing', missing: ['ptc.snapshot'], scope: 'tool', correlation: call },
      })
      expect(refused.error).not.toHaveProperty('requiredMode')
      expect(requireCapabilities({ ...input, facts: uncovered, epoch: 2, factsEpoch: 1 })).toMatchObject({
        ok: false, error: { code: 'session-stale', reason: 'foreign-epoch' },
      })
      expect(requireCapabilities({ ...input, facts: covered, authorityGeneration: 2, factsAuthorityGeneration: 1 })).toMatchObject({
        ok: false, error: { code: 'authority-changed' },
      })
    }
    for (const cap of ptc) {
      expect(requireCapabilities({ ...example(ptc.filter(id => id !== cap)), operation, facts: covered })).toMatchObject({
        ok: false, error: { code: 'capability-missing', missing: [cap] },
      })
    }
  })

  it('rejects mismatched operations and weaker explicit or installed execution needs', () => {
    const operation = 'ptc.resubmit'
    const request = { ...example(ptc), operation, facts: { ...facts, 'run.covered': true } }
    const installed = select(request.catalog, operation)
    const need = structuredClone(installed)
    for (const wrong of [{ operation: 'remove', need }, { operation, need: { ...need, operation: 'remove' } }]) {
      expect(requireCapabilities({ ...request, ...wrong })).toMatchObject({
        ok: false, error: { code: 'invalid-capability-registry' },
      })
    }
    const weak = { ...need, extra: need.extra.filter((entry: { when: { fact: string } }) => entry.when.fact !== 'run.covered') }
    expect(requireCapabilities({ ...request, need: weak })).toMatchObject({
      ok: false, error: { code: 'capability-missing', missing: ['ptc.snapshot'] },
    })
    installed.all.push('process.admit')
    expect(requireCapabilities({ ...request, need })).toMatchObject({
      ok: false, error: { code: 'capability-missing', missing: ['process.admit'] },
    })
    Object.assign(installed, weak)
    expect(requireCapabilities({ ...request, need })).toMatchObject({
      ok: false, error: { code: 'capability-missing', missing: ['ptc.snapshot'] },
    })
    request.catalog.requirements.push(need)
    expect(requireCapabilities({ ...request, need })).toMatchObject({
      ok: false, error: { code: 'invalid-capability-registry' },
    })
    request.catalog.requirements = request.catalog.requirements.filter((entry: { operation: string }) => entry.operation !== operation)
    expect(requireCapabilities({ ...request, need })).toMatchObject({
      ok: false, error: { code: 'invalid-capability-registry' },
    })
  })

  it('rejects legacy PTY and PTC requirements at the completeness gate', () => {
    const { catalog, input } = gateExample()
    expect(runSixGates({ ...input, catalog }).ok).toBe(true)
    const open = select(catalog, 'terminal_open')
    const stricter = { ...open, all: [...open.all, 'pty.owner'] }
    expect(runSixGates({ ...input, catalog, expectedRequirements: [stricter] }).gates.completeness.ok).toBe(false)
    const resubmit = select(catalog, 'ptc.resubmit')
    open.all = open.all.filter((id: string) => id !== 'pty.snapshot')
    resubmit.extra = resubmit.extra.filter((entry: { when: { fact: string } }) => entry.when.fact !== 'run.covered')
    const result = runSixGates({ ...input, catalog })
    const blocked = { ok: false, compiled: {}, gates: { completeness: { ok: false, code: 'capability-incomplete' } } }
    expect.soft(result).toMatchObject(blocked)
    expect.soft(runSixGates({ ...input, catalog, expectedRequirements: catalog.requirements })).toMatchObject(blocked)
    Object.assign(input, { expectedRequirements: [] })
    const command = runGateCommand({ catalog, input }, { command: 'verify' })
    expect.soft(command.exit).toBe(1)
    expect.soft(command.result).toMatchObject(blocked)
    expect(result.gates.completeness.issues).toContainEqual({
      pointer: '/requirements/' + catalog.requirements.indexOf(open) + '/all', reason: expect.stringContaining('pty.snapshot'),
    })
    expect(result.gates.completeness.issues).toContainEqual({
      pointer: '/requirements/' + catalog.requirements.indexOf(resubmit) + '/extra', reason: expect.stringContaining('run.covered'),
    })
  })
})

describe('evidence after report digest recomputation', () => {
  type Report = ReturnType<typeof gateExample>['report']
  const omissions: [string, (report: Report) => void][] = [
    ['os', report => Reflect.deleteProperty(report, 'os')],
    ['result', report => Reflect.deleteProperty(report, 'result')],
    ['cases/0', report => { report.cases = [report.cases[0].id] }],
    ['cases/0/result', report => Reflect.deleteProperty(report.cases[0], 'result')],
    ['negative/0', report => { report.negative = [report.negative[0].id] }],
    ['negative/0/result', report => Reflect.deleteProperty(report.negative[0], 'result')],
    ['negative/0/code', report => Reflect.deleteProperty(report.negative[0], 'code')],
    ['negative/0/observedAbsent', report => Reflect.deleteProperty(report.negative[0], 'observedAbsent')],
    ['markers/0', report => { report.markers = [report.markers[0].name] }],
    ['environment/platform', report => { report.environment = { host: 'web', mode: 'native', platform: 'win32' } }],
  ]
  it.each(omissions)('requires an explicit matching observation for %s', (path, change) => {
    const example = gateExample()
    change(example.report)
    example.evidence.report = digestReport(example.report)
    const issues = reject(runGateCommand(example), 'evidence')
    expect(issues[0]).toEqual({ pointer: '/evidence/0/' + path, reason: expect.stringContaining(example.evidence.id) })
    expect(issues.some(issue => issue.reason.includes('digest mismatch'))).toBe(false)
  })
})

describe('consistency and per-key regression', () => {
  it('locates a runtime disagreement without requiring an optional runtime matrix', () => {
    const example = gateExample()
    const { context, input, catalog } = example
    expect(runSixGates({ ...input, catalog, runtime: undefined }).ok).toBe(true)
    input.runtime[context]['files.local'] = 'UNVERIFIED'
    const issues = reject(runGateCommand(example), 'consistency')
    expect(issues).toContainEqual({
      pointer: '/runtime/' + context + '/files.local', reason: expect.stringMatching(/"UNVERIFIED".*"SUPPORTED"/u),
    })
  })

  it.each(['hostVersion', 'arch', 'osBuild'])('invalidates reused evidence when %s changes', field => {
    const example = gateExample()
    const baseline = structuredClone(example.catalog)
    expect(runSixGates({ ...example.input, catalog: example.catalog, baseline }).ok).toBe(true)
    baseline.contexts[0][field] = { hostVersion: '0.2.3-alpha.4', arch: 'arm64', osBuild: 'previous' }[field]
    Object.assign(example.input, { baseline })
    const issues = reject(runGateCommand(example), 'regression')
    expect(issues.some(issue => issue.reason.includes(example.evidence.id) && issue.reason.includes(field))).toBe(true)
  })

  it.each(['addition', 'widening'])('preserves transitive invalidation after approving only the source %s', change => {
    const example = gateExample()
    const key = example.context + ':dispatch.bound'
    const baseline = Object.fromEntries(Object.entries(example.input.docs).map(([cap, status]) => [example.context + ':' + cap, status]))
    if (change === 'addition') delete baseline[key]
    else baseline[key] = 'UNVERIFIED'
    Object.assign(example.input, {
      baseline, approvedChanges: [{ cap: 'dispatch.bound', change, decision: 'fixture-origin' }],
      dependencyGraph: { 'skills.route': ['files.local'], 'files.local': ['dispatch.bound'] },
    })
    const issues = reject(runGateCommand(example), 'regression')
    expect(issues.map(issue => issue.pointer).sort()).toEqual(['/baseline/files.local', '/baseline/skills.route'])
    for (const issue of issues) expect(issue.reason).toContain('dispatch.bound')
  })

  it('detects conditional widening even when the status and evidence identifiers are unchanged', () => {
    const example = gateExample()
    const baseline = structuredClone(example.catalog)
    baseline.rules.find((rule: { cap: string }) => rule.cap === 'skills.route').verdict.when = {
      all: [{ fact: 'dispatch.known', equals: true }, { fact: 'peer.current', equals: true }],
    }
    Object.assign(example.input, { baseline })
    const issues = reject(runGateCommand(example), 'regression')
    expect(issues).toContainEqual({
      pointer: '/baseline/' + example.context + ':skills.route', reason: expect.stringMatching(/widens support/u),
    })
  })

  it('checks every key of a declared compiled result and accepts a partial diagnostic projection', () => {
    const example = gateExample()
    const { catalog, context, input } = example
    const partial = { [context]: { 'files.local': 'SUPPORTED' } }
    expect(runSixGates({ ...input, catalog, runtime: partial }).ok).toBe(true)
    const complete = structuredClone(input.runtime)
    expect(runSixGates({ ...input, catalog, runtime: { compiled: complete } }).ok).toBe(true)
    delete complete[context]['files.local']
    complete[context]['retired.key'] = 'UNVERIFIED'
    const issues = reject(runGateCommand({ catalog, input: { ...input, runtime: { compiled: complete } } }), 'consistency')
    const paths = issues.map(issue => issue.pointer)
    for (const cap of ['files.local', 'retired.key']) expect(paths).toContain('/runtime/compiled/' + context + '/' + cap)
    const absent = reject(runGateCommand({ catalog, input: { ...input, runtime: { compiled: {} } } }), 'consistency')
    expect(absent).toContainEqual(expect.objectContaining({ pointer: '/runtime/compiled/' + context }))
  })

  it('names the context and capability of a public rule with insufficient proof', () => {
    const example = gateExample()
    const { context, catalog, evidence, input } = example
    Object.assign(input, { knownUnsupported: ['files.local'] })
    evidence.result = 'partial'
    const index = catalog.rules.findIndex((rule: { cap: string }) => rule.cap === 'files.local')
    const issue = reject(runGateCommand(example), 'consistency').find(item => item.pointer === '/rules/' + index + '/verdict')
    expect(issue?.reason).toContain(context)
    expect(issue?.reason).toContain('files.local')
  })

  it('keeps the actual aggregate context set when checking a per-capability baseline', () => {
    const example = gateExample()
    const baseline = Object.fromEntries(example.catalog.rules.map((rule: {
      cap: string, contexts: string[], verdict: { status: string, evidence?: string[] },
    }) => [rule.cap, { status: rule.verdict.status, contexts: rule.contexts, evidence: rule.verdict.evidence }]))
    Object.assign(example.input, { baseline })
    expect(runGateCommand(example).exit).toBe(0)
    baseline['files.local'].contexts = [stableId('different')]
    expect(reject(runGateCommand(example), 'regression')).toContainEqual({
      pointer: '/baseline/files.local', reason: expect.stringContaining('contexts'),
    })
  })

  it('limits evidence revalidation to changed environments and separately checks reuse decisions', () => {
    const { catalog, evidence } = gateExample()
    const id = stableId('unchanged')
    catalog.contexts.push({ ...catalog.contexts[0], id, osBuild: 'independent' })
    catalog.evidence.push({ ...evidence, id: stableId('other'), report: '4'.repeat(64), contexts: [id] })
    const baseline = structuredClone(catalog)
    baseline.contexts[0].tarball = 'f'.repeat(64)
    const check = (change: string) => gateRegression(catalog, {
      baseline, approvedChanges: [{ key: evidence.id, change, decision: 'fixture-decision' }],
    })
    expect(check('widening').issues).toEqual([{ pointer: '/evidence', reason: expect.stringContaining(evidence.id) }])
    expect(check('reuse').ok).toBe(true)
  })

  it('distinguishes a narrowed conditional promise from a reordered expression', () => {
    const { catalog, conditional } = gateExample()
    const baseline = structuredClone(catalog)
    const first = conditional.verdict.when
    const second = { fact: 'peer.current', equals: true }
    conditional.verdict.when = { all: [first, second] }
    const narrower = gateRegression(catalog, { baseline })
    expect(narrower.issues).toContainEqual(expect.objectContaining({ reason: expect.stringContaining('downgrades support') }))
    baseline.rules.find((rule: { cap: string }) => rule.cap === 'skills.route').verdict.when = { all: [second, first] }
    expect(gateRegression(catalog, { baseline }).ok).toBe(true)
  })
})

describe('consistent assertion and marker aliases', () => {
  type Report = ReturnType<typeof gateExample>['report']
  const conflicts: [string, (report: Report) => void][] = [
    ['cases/0/status', r => { r.cases[0].status = 'fail' }],
    ['negative/0/status', r => { r.negative[0].status = 'fail' }],
    ['cases/0/caseId', r => { r.cases[0].caseId = r.negative[0].id }],
    ['negative/0/case', r => { r.negative[0].case = r.cases[0].id }],
    ['markers/0/passed', r => { r.markers[0].passed = false }],
    ['markerChecks/0/ok', r => { r.markerChecks = [{ ...r.markers[0], ok: false }] }],
    ['markerChecks', r => { r.markerChecks = [...r.markers, ...r.markers] }],
  ]
  it.each(conflicts)('rejects a contradictory report alias at %s', (path, change) => {
    const example = gateExample()
    change(example.report)
    example.evidence.report = digestReport(example.report)
    const issues = reject(runGateCommand(example), 'evidence')
    expect(issues[0]).toEqual({ pointer: '/evidence/0/' + path, reason: expect.stringContaining(example.evidence.id) })
  })

  it('accepts matching single and concurrent aliases regardless of marker order', () => {
    const { catalog, report, input, evidence } = gateExample()
    report.cases = [{ caseId: evidence.cases[0], status: 'passed' }]
    report.negative = [{ case: evidence.negative[0], status: 'pass', code: 'capability-missing', observedAbsent: true }]
    report.markerChecks = [{ name: report.markers[0].name, passed: true }, { name: 'other', result: 'pass' }]
    Reflect.deleteProperty(report, 'markers')
    evidence.report = digestReport(report)
    expect(runSixGates({ catalog, ...input }).ok).toBe(true)
    report.cases[0].id = evidence.cases[0]
    report.negative[0].result = 'passed'
    report.markers = [{ name: 'other', ok: true }, { name: report.markerChecks[0].name, ok: true, passed: true }]
    evidence.report = digestReport(report)
    expect(runSixGates({ catalog, ...input }).ok).toBe(true)
  })
})

describe('regression decisions by scope and origin', () => {
  const decision = (key: string, change: string) => ({ key, change, decision: 'fixture-' + change })

  it('keeps dependency decisions on the affected context in either direction', () => {
    const example = dependencyExample()
    const { context, second, baseline, approvedChanges, catalog, input } = example
    approvedChanges.push(decision(second + ':files.local', 'dependency'))
    expect(reject(runGateCommand(example), 'regression')).toEqual([
      { pointer: '/baseline/files.local', reason: expect.stringContaining(context) },
    ])
    approvedChanges.push(decision(context + ':files.local', 'dependency'))
    expect(runSixGates({ catalog, ...input }).ok).toBe(true)
    baseline[second + ':dispatch.bound'] = 'UNVERIFIED'
    approvedChanges.push(decision(second + ':dispatch.bound', 'widening'))
    expect(runSixGates({ catalog, ...input }).ok).toBe(true)
    approvedChanges.splice(1, 1)
    expect(reject(runGateCommand(example), 'regression')).toEqual([
      { pointer: '/baseline/files.local', reason: expect.stringContaining(second) },
    ])
  })

  it('retains each origin through shared transitive dependency paths', () => {
    const example = dependencyExample()
    const { context, catalog, input, baseline, approvedChanges } = example
    baseline[context + ':identity.origin'] = 'UNVERIFIED'
    approvedChanges.push(decision(context + ':identity.origin', 'widening'))
    input.dependencyGraph = { 'files.local': ['dispatch.bound', 'identity.origin'], 'skills.route': ['files.local'] }
    const issues = reject(runGateCommand(example), 'regression')
    expect(issues).toHaveLength(4)
    for (const cap of ['files.local', 'skills.route']) {
      for (const origin of ['identity.origin', 'dispatch.bound']) {
        expect(issues).toContainEqual({ pointer: '/baseline/' + cap, reason: expect.stringContaining(origin) })
      }
      approvedChanges.push(decision(context + ':' + cap, 'dependency'))
    }
    expect(runSixGates({ catalog, ...input }).ok).toBe(true)
  })

  it('keeps a dependent status change separate from its dependency decision', () => {
    const example = dependencyExample()
    const { context, catalog, input, baseline, approvedChanges } = example
    const key = context + ':files.local'
    baseline[key] = 'UNVERIFIED'
    approvedChanges.push(decision(key, 'status'))
    expect(reject(runGateCommand(example), 'regression')).toEqual([
      { pointer: '/baseline/files.local', reason: expect.stringContaining('dispatch.bound') },
    ])
    approvedChanges.push(decision(key, 'dependency'))
    expect(runSixGates({ catalog, ...input }).ok).toBe(true)
  })

  it('checks the same report and revision after relabeling the evidence reference', () => {
    const example = relabeledExample()
    const { catalog, input, baseline, proof, approvedChanges } = example
    expect(runSixGates({ catalog, ...input }).ok).toBe(true)
    baseline.contexts[0].osBuild = 'fixture-2'
    const issues = reject(runGateCommand(example), 'regression')
    expect(issues).toEqual([{ pointer: '/evidence', reason: expect.stringContaining(proof.id) }])
    approvedChanges.push(decision(proof.id, 'reuse'))
    expect(runSixGates({ catalog, ...input }).ok).toBe(true)
  })

  it('requires both directions when a condition admits and loses fact combinations', () => {
    const example = gateExample()
    const { context, catalog, input } = example
    const key = context + ':skills.route'
    const baseline = structuredClone(catalog)
    baseline.rules.find((rule: { cap: string }) => rule.cap === 'skills.route').verdict.when = { fact: 'peer.current', equals: true }
    const wider = decision(key, 'widening')
    const narrower = decision(key, 'downgrade')
    Object.assign(input, { baseline, approvedChanges: [wider] })
    expect(reject(runGateCommand(example), 'regression')).toEqual([
      { pointer: '/baseline/' + key, reason: expect.stringContaining('downgrade') },
    ])
    input.approvedChanges = [narrower]
    expect(reject(runGateCommand(example), 'regression')).toEqual([
      { pointer: '/baseline/' + key, reason: expect.stringContaining('widening') },
    ])
    input.approvedChanges = [wider, narrower]
    expect(runSixGates({ catalog, ...input }).ok).toBe(true)
  })
})
