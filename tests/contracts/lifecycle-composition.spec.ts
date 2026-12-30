import { describe, expect, it } from 'vitest'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Protection, Stamp } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createCapabilityResolver,
  classifyDialect,
  classifyInstallationContinuity,
  classifyInstallationVersions,
  createHostLifecycle,
  createRunBinding,
  deriveCompositionState,
  evaluateRollbackCompatibility,
  evaluateSixGates,
  gateManagedCall,
  hostActivationCapability,
  inspectProvider,
  sameRunBinding,
  validateProviderPair,
  validateRunStamp,
  type CapabilityCatalog,
  type CapabilityDefinition,
  type CapabilityEvidenceRecord,
  type LifecycleInput,
  type RunBindingInput,
} from '@dsh-plugin-multi-root-workspace/adapters/dsh'
import { createEnforcement } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import { createEnhancedProviders, type EnhancedProviders } from '@dsh-plugin-multi-root-workspace/execution/enhanced'
import {
  asHash,
  asId,
  asU64,
  memoryProfile,
  memoryOrigin,
} from '../support/application-memory.ts'
import { createTestAuthority, directScope, testInvocation } from '../support/execution-fixtures.ts'

const profile = memoryProfile()
const runId = profile.run
const artifact = asHash('a'.repeat(64))
const install = asHash('b'.repeat(64))
const configHash = asHash('c'.repeat(64))
const connectionHash = asHash('d'.repeat(64))
const contextId = asId('00000000-0000-4000-8000-000000000011')

const nativeFs = {
  resolve: async () => undefined,
  writeText: async () => undefined,
  readText: async () => undefined,
}
const nativeSandbox = { confine: () => ({ argv: [] }) }

function enforcementFor(): ReturnType<typeof createEnforcement> {
  const authority = createTestAuthority()
  const scope = directScope({ primary: '/primary' })
  return createEnforcement({ authority: authority.authority, resolveScope: () => ok(scope) })
}

function enhancedPair(options: { boot?: object; activation?: ReturnType<typeof asId>; generation?: ReturnType<typeof asU64>; artifact?: ReturnType<typeof asHash> } = {}): EnhancedProviders {
  const created = createEnhancedProviders({
    file: {
      enforcement: enforcementFor(),
      resolveInvocation: () => fail('invalid-ref', 'not invoked in this fixture'),
    },
    sandbox: { base: argv => ({ argv }) },
    boot: options.boot ?? {},
    activation: options.activation ?? asId('00000000-0000-4000-8000-000000000021'),
    generation: options.generation ?? asU64('7'),
    artifact: options.artifact ?? artifact,
  })
  if (!created.ok) throw new Error(created.error.message)
  return created.value
}

const baseInput = (providers: LifecycleInput['providers'], overrides: Partial<LifecycleInput> = {}): LifecycleInput => ({
  desired: { mode: 'enhanced', version: asU64('1'), explicit: true },
  effective: 'enhanced',
  activation: 'active',
  running: {
    run: profile.run,
    generation: asU64('7'),
    activation: asId('00000000-0000-4000-8000-000000000021'),
    artifact,
    compositionEpoch: asU64('1'),
  },
  providers,
  verified: { context: asHash('e'.repeat(64)), capabilityEpoch: asU64('3'), enabled: ['composition.guard'] },
  authority: { role: 'owner', gen: asU64('2'), connected: true },
  managed: true,
  ...overrides,
})

function bindingInput(overrides: Partial<RunBindingInput> = {}): RunBindingInput {
  return {
    profile,
    hostRun: profile.run,
    role: 'owner',
    install,
    artifact,
    config: configHash,
    connection: connectionHash,
    authorityGeneration: asU64('2'),
    providers: { fs: nativeFs, sandbox: nativeSandbox },
    guardIntact: true,
    ...overrides,
  }
}

function stampOf(binding: { hostRun: Stamp['hostRun']; compositionHash: string; compositionEpoch: Stamp['compositionEpoch']; capabilityEpoch: Stamp['capabilityEpoch'] }, overrides: Partial<Stamp> = {}): Stamp {
  return {
    hostRun: binding.hostRun,
    composition: binding.compositionHash,
    compositionEpoch: binding.compositionEpoch,
    capabilityEpoch: binding.capabilityEpoch,
    registration: asU64('1'),
    gen: asU64('2'),
    rev: asU64('0'),
    incarnations: [asId('00000000-0000-4000-8000-000000000031')],
    ...overrides,
  }
}

function mustOk<T>(result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  return result.value
}

const supportEvidence = (id: string, caps: readonly string[]): CapabilityEvidenceRecord => ({
  id: asId(id),
  report: asHash('f'.repeat(64)),
  revision: 'revision-1',
  contexts: [contextId],
  caps: caps as never,
  scope: 'portable',
  cases: [asId('00000000-0000-4000-8000-000000000041')],
  negative: [asId('00000000-0000-4000-8000-000000000042')],
  result: 'pass',
})

const definitions: CapabilityDefinition[] = [
  { id: 'composition.guard' as never, guarantee: 'complete composition', owner: 'arch', kind: 'mandatory', platforms: ['darwin', 'linux', 'win32'], nativeProof: true },
  { id: 'dialect.probe' as never, guarantee: 'dialect probe', owner: 'arch', kind: 'optional', platforms: ['darwin', 'linux', 'win32'], nativeProof: false },
  { id: 'grant.cap' as never, guarantee: 'tool cap', owner: 'arch', kind: 'operation', platforms: ['darwin', 'linux', 'win32'], nativeProof: false },
]

function catalog(overrides: Partial<CapabilityCatalog> = {}): CapabilityCatalog {
  return {
    schema: 1,
    contexts: [contextId],
    definitions,
    evidence: [
      supportEvidence('00000000-0000-4000-8000-000000000051', ['composition.guard']),
      supportEvidence('00000000-0000-4000-8000-000000000052', ['dialect.probe']),
    ],
    rules: [
      {
        id: asId('00000000-0000-4000-8000-000000000061'),
        contexts: [contextId],
        cap: 'composition.guard' as never,
        verdict: { status: 'SUPPORTED', evidence: [asId('00000000-0000-4000-8000-000000000051')] },
      },
      {
        id: asId('00000000-0000-4000-8000-000000000062'),
        contexts: [contextId],
        cap: 'dialect.probe' as never,
        verdict: {
          status: 'CONDITIONAL',
          evidence: [asId('00000000-0000-4000-8000-000000000052')],
          when: { fact: 'dialect.subtracts', equals: true },
          otherwise: 'unverified dialect',
        },
      },
    ],
    ...overrides,
  }
}

describe('composition health, provider facts and run state', () => {
  it('derives composition health from the live provider pair and generation', () => {
    const pair = enhancedPair({ generation: asU64('7') })
    const state = deriveCompositionState(baseInput(
      { fs: pair.fs, sandbox: pair.sandbox },
      {
        expectedBoot: pair.pair.boot,
        expectedActivation: pair.pair.activation,
        expectedGeneration: pair.pair.generation,
        expectedArtifact: pair.pair.artifact,
        compositionEpoch: asU64('5'),
        running: {
          run: profile.run,
          generation: pair.pair.generation,
          activation: pair.pair.activation,
          artifact: pair.pair.artifact,
          compositionEpoch: asU64('5'),
        },
      },
    ))
    expect(state.health).toBe('ready')
    expect(state.ready).toBe(true)
    expect(state.intact).toBe(true)
    expect(state.providers.fs).toMatchObject({ implementation: 'enhanced', branded: true, generation: asU64('7'), intact: true })
    expect(state.providers.sandbox).toMatchObject({ implementation: 'enhanced', branded: true, generation: asU64('7'), intact: true })
    expect(state.compositionEpoch).toBe(asU64('5'))
    expect(inspectProvider(pair.fs, 'fs').intact).toBe(true)
    expect(inspectProvider(null, 'sandbox')).toMatchObject({ implementation: null, intact: false, reason: 'provider-missing' })
    expect(validateProviderPair(pair.fs, pair.sandbox).ok).toBe(true)
  })

  it('rejects a foreign filesystem or sandbox before publishing managed entries', () => {
    const pair = enhancedPair()
    const foreign = { notNative: true }
    for (const providers of [
      { fs: foreign, sandbox: pair.sandbox },
      { fs: pair.fs, sandbox: foreign },
      { fs: nativeFs, sandbox: foreign },
    ]) {
      const check = validateProviderPair(providers.fs, providers.sandbox, { requireEnhanced: true })
      expect(check.ok).toBe(false)
      if (!check.ok) expect(['provider-brand-mismatch', 'invalid-composition']).toContain(check.error.code)
      const state = deriveCompositionState(baseInput(providers))
      expect(state.health).toBe('invalid-composition')
      expect(state.ready).toBe(false)
      expect(state.effective).toBeNull()
      expect(state.refusal?.code).toMatch(/provider-brand-mismatch|invalid-composition/)
      expect(state.lastObserved?.effective).toBe('enhanced')
    }
    const brand = Symbol.for('@dsh-electron/dsh-plugin-multi-root-workspace/provider')
    const metadata = Symbol.for('@dsh-electron/dsh-plugin-multi-root-workspace/provider-meta')
    const valid = { kind: 'fs', boot: {}, activation: 'active', generation: '1', artifact: 'a'.repeat(64) }
    for (const corrupt of [{ kind: 'other' }, { boot: null }, { activation: '' }, { generation: '' }, { artifact: 'invalid' }]) {
      const damaged = { [brand]: 'fs', [metadata]: { ...valid, ...corrupt } }
      expect(inspectProvider(damaged, 'fs')).toMatchObject({ implementation: 'foreign', intact: false, reason: 'provider-copy' })
      expect(validateProviderPair(damaged, pair.sandbox).ok).toBe(false)
    }
    const foreignBranded = Object.defineProperty({}, Symbol.for('@dsh-electron/dsh-plugin-multi-root-workspace/provider'), { value: 'sandbox' })
    expect(inspectProvider(foreignBranded, 'fs')).toMatchObject({ implementation: 'foreign', branded: false, reason: 'provider-kind-mismatch' })
    expect(validateProviderPair(foreignBranded, pair.sandbox).ok).toBe(false)
    const unknown = deriveCompositionState(baseInput({ fs: {}, sandbox: {} }))
    expect(unknown.health).toBe('invalid-composition')
    expect(unknown.providers.fs.implementation).toBe('unknown')
  })

  it('keeps requested activation separate from current protection and health', () => {
    const protection: Protection[] = [{
      origin: { session: asId('00000000-0000-4000-8000-000000000071'), epoch: asId('00000000-0000-4000-8000-000000000072'), hostRun: runId },
      key: memoryOrigin().key,
      restriction: asHash('1'.repeat(64)),
      version: null,
      state: 'effective',
    }]
    const state = deriveCompositionState(baseInput(
      { fs: nativeFs, sandbox: nativeSandbox },
      {
        desired: { mode: 'enhanced', version: asU64('2'), explicit: true },
        effective: 'native',
        activation: 'pending',
        pendingRestart: true,
        protection,
        running: { run: profile.run, generation: asU64('1'), artifact, compositionEpoch: asU64('1') },
      },
    ))
    expect(state.desired.mode).toBe('enhanced')
    expect(state.desired.version).toBe(asU64('2'))
    expect(state.effective).toBe('native')
    expect(state.activation).toBe('pending')
    expect(state.pendingRestart).toBe(true)
    expect(state.running?.generation).toBe(asU64('1'))
    expect(state.health).toBe('ready')
    expect(state.ready).toBe(true)
    expect(state.protection).toEqual(protection)

    const mismatched = deriveCompositionState(baseInput(
      { fs: enhancedPair().fs, sandbox: enhancedPair().sandbox },
      { effective: 'native', activation: 'pending', pendingRestart: true, protection },
    ))
    expect(mismatched.health).toBe('invalid-composition')
    expect(mismatched.effective).toBeNull()
    expect(mismatched.protection[0]?.state).toBe('unknown')

    const invalidProtection = deriveCompositionState(baseInput(
      { fs: {}, sandbox: {} },
      { activation: 'pending', effective: 'enhanced', protection },
    ))
    expect(invalidProtection.effective).toBeNull()
    expect(invalidProtection.lastObserved?.effective).toBe('enhanced')
    expect(invalidProtection.protection[0]).toMatchObject({ state: 'unknown', reason: 'composition-invalid' })
  })

  it('never authorizes a call from cached Ready state', () => {
    const pair = enhancedPair()
    const binding = mustOk(createRunBinding(bindingInput({
      providers: { fs: pair.fs, sandbox: pair.sandbox },
      activation: pair.pair.activation,
      generation: pair.pair.generation,
    })))
    const live = baseInput(
      { fs: pair.fs, sandbox: pair.sandbox },
      {
        authority: { role: 'owner', gen: asU64('2'), connected: false },
        expectedBoot: pair.pair.boot,
        expectedActivation: pair.pair.activation,
        expectedGeneration: pair.pair.generation,
        expectedArtifact: pair.pair.artifact,
        running: {
          run: profile.run,
          generation: pair.pair.generation,
          activation: pair.pair.activation,
          artifact: pair.pair.artifact,
          compositionEpoch: asU64('1'),
        },
      },
    )
    const cached = deriveCompositionState(baseInput({ fs: pair.fs, sandbox: pair.sandbox }))
    expect(cached.ready).toBe(true)
    const denied = gateManagedCall({ live, cached, binding, stamp: stampOf(binding) })
    expect(denied.ok).toBe(false)
    if (!denied.ok) expect(denied.error.code).toBe('authority-unavailable')

    const connected = gateManagedCall({ live: { ...live, authority: { role: 'owner', gen: asU64('2'), connected: true } }, binding })
    expect(connected.ok).toBe(false)
    if (!connected.ok) expect(connected.error.code).toBe('admission-required')
  })

  it('classifies a partial SG-03 pair as invalid even during a pending restart', () => {
    const pair = enhancedPair()
    const brandedFs = inspectProvider(pair.fs, 'fs')
    expect(brandedFs.branded).toBe(true)
    const partial = deriveCompositionState(baseInput(
      { fs: pair.fs, sandbox: nativeSandbox },
      { activation: 'pending', effective: 'enhanced', pendingRestart: true },
    ))
    expect(partial.health).toBe('invalid-composition')
    expect(partial.activation).toBe('pending')
    expect(partial.providers.fs.branded).toBe(true)
    expect(partial.providers.sandbox.branded).toBe(false)
    expect(partial.ready).toBe(false)
    expect(partial.refusal?.code).toBe('provider-brand-mismatch')
    expect(partial.protection.some(row => row.state === 'effective')).toBe(false)
    const gate = gateManagedCall({ live: baseInput({ fs: pair.fs, sandbox: nativeSandbox }) })
    expect(gate.ok).toBe(false)
    if (!gate.ok) expect(gate.error.code).toBe('provider-brand-mismatch')
  })

  it('preserves clean Native operation without claiming active protection', () => {
    const providers = { fs: nativeFs, sandbox: nativeSandbox }
    const clean = deriveCompositionState(baseInput(providers, {
      desired: { mode: 'native', version: asU64('1'), explicit: false },
      effective: 'native',
      activation: 'absent',
      running: null,
      managed: false,
      verified: { context: null, capabilityEpoch: asU64('1'), enabled: [] },
      protection: [{
        origin: { session: asId('00000000-0000-4000-8000-000000000071'), epoch: asId('00000000-0000-4000-8000-000000000072'), hostRun: runId },
        key: memoryOrigin().key,
        restriction: asHash('2'.repeat(64)),
        version: null,
        state: 'effective',
      }],
    }))
    expect(clean.effective).toBe('native')
    expect(clean.activation).toBe('absent')
    expect(clean.health).toBe('starting')
    expect(clean.ready).toBe(false)
    expect(clean.protection[0]?.state).toBe('unknown')
    expect(clean.verified.enabled).toEqual([])
    const managedNative = deriveCompositionState(baseInput(providers, {
      desired: { mode: 'native', version: asU64('1'), explicit: true },
      effective: 'native',
      activation: 'active',
      managed: true,
      running: {
        run: profile.run,
        generation: asU64('1'),
        artifact,
        compositionEpoch: asU64('1'),
      },
    }))
    expect(managedNative.ready).toBe(true)
    expect(managedNative.providers.fs.implementation).toBe('native')
  })

  it('distinguishes optional degradation from missing mandatory capabilities', () => {
    const pair = enhancedPair()
    const optional = deriveCompositionState(baseInput(
      { fs: pair.fs, sandbox: pair.sandbox },
      {
        verified: {
          context: asHash('e'.repeat(64)),
          capabilityEpoch: asU64('4'),
          enabled: ['composition.guard', 'dialect.probe'],
          missingOptional: ['dialect.probe'],
        },
      },
    ))
    expect(optional.health).toBe('ready')
    expect(optional.ready).toBe(true)
    expect(optional.verified.enabled).toEqual(['composition.guard'])

    const mandatory = deriveCompositionState(baseInput(
      { fs: pair.fs, sandbox: pair.sandbox },
      {
        verified: {
          context: asHash('e'.repeat(64)),
          capabilityEpoch: asU64('4'),
          enabled: ['composition.guard'],
          missingMandatory: ['composition.guard'],
        },
      },
    ))
    expect(mandatory.health).toBe('unavailable')
    expect(mandatory.ready).toBe(false)
    expect(mandatory.refusal?.code).toBe('capability-missing')
    expect(mandatory.verified.enabled).toEqual([])
  })

  it('invalidates capability evidence on binding and configuration changes', () => {
    const first = mustOk(createRunBinding(bindingInput()))
    expect(first.compositionEpoch).toBe(asU64('1'))
    expect(first.capabilityEpoch).toBe(asU64('1'))
    const same = mustOk(createRunBinding(bindingInput(), first))
    expect(same.compositionEpoch).toBe(first.compositionEpoch)
    expect(same.capabilityEpoch).toBe(first.capabilityEpoch)
    expect(sameRunBinding(same, first)).toBe(true)

    const configChanged = mustOk(createRunBinding(bindingInput({ config: asHash('9'.repeat(64)) }), first))
    expect(configChanged.compositionEpoch).toBe(first.compositionEpoch)
    expect(configChanged.capabilityEpoch).toBe(asU64('2'))

    const connectionChanged = mustOk(createRunBinding(bindingInput({ config: asHash('9'.repeat(64)), connection: asHash('8'.repeat(64)) }), configChanged))
    expect(connectionChanged.compositionEpoch).toBe(first.compositionEpoch)
    expect(connectionChanged.capabilityEpoch).toBe(asU64('3'))

    const otherNative = { ...nativeFs }
    const providerChanged = mustOk(createRunBinding(bindingInput({
      config: asHash('9'.repeat(64)),
      connection: asHash('8'.repeat(64)),
      providers: { fs: otherNative, sandbox: nativeSandbox },
    }), connectionChanged))
    expect(providerChanged.compositionEpoch).toBe(asU64('2'))
    expect(providerChanged.capabilityEpoch).toBe(asU64('4'))

    const otherInstall = mustOk(createRunBinding(bindingInput({
      config: asHash('9'.repeat(64)),
      connection: asHash('8'.repeat(64)),
      providers: { fs: otherNative, sandbox: nativeSandbox },
      install: asHash('7'.repeat(64)),
    }), providerChanged))
    expect(otherInstall.compositionEpoch).toBe(asU64('3'))
    expect(otherInstall.capabilityEpoch).toBe(asU64('5'))
    const badRun = createRunBinding(bindingInput({ hostRun: asId('00000000-0000-4000-8000-000000000099') }))
    expect(badRun.ok).toBe(false)
    if (!badRun.ok) expect(badRun.error.code).toBe('host-run-mismatch')
  })

  it('rejects previous composition stamps on new calls', () => {
    const first = mustOk(createRunBinding(bindingInput()))
    const oldStamp = stampOf(first)
    expect(validateRunStamp(oldStamp, first, { gen: asU64('2'), rev: asU64('0') })).toEqual(ok(true))
    const changed = mustOk(createRunBinding(bindingInput({
      providers: { fs: { ...nativeFs }, sandbox: nativeSandbox },
    }), first))
    const staleComposition = validateRunStamp(oldStamp, changed)
    expect(staleComposition.ok).toBe(false)
    if (!staleComposition.ok) expect(staleComposition.error.code).toBe('stale-composition')
    const configChanged = mustOk(createRunBinding(bindingInput({
      providers: { fs: { ...nativeFs }, sandbox: nativeSandbox },
      config: asHash('9'.repeat(64)),
    }), changed))
    const staleCapability = validateRunStamp(stampOf({ ...changed, compositionHash: configChanged.compositionHash, compositionEpoch: configChanged.compositionEpoch }), configChanged)
    expect(staleCapability.ok).toBe(false)
    if (!staleCapability.ok) expect(staleCapability.error.code).toBe('stale-authorization')
    const wrongGen = validateRunStamp(stampOf(configChanged, { gen: asU64('1') }), configChanged, { gen: configChanged.authorityGeneration })
    expect(wrongGen.ok).toBe(false)
    if (!wrongGen.ok) expect(wrongGen.error.code).toBe('authority-changed')
    const wrongRev = validateRunStamp(stampOf(configChanged), configChanged, { rev: asU64('5') })
    expect(wrongRev.ok).toBe(false)
    if (!wrongRev.ok) expect(wrongRev.error.code).toBe('stale-authorization')
    const wrongHost = validateRunStamp(stampOf(configChanged, { hostRun: asId('00000000-0000-4000-8000-000000000098') }), configChanged)
    expect(wrongHost.ok).toBe(false)
    if (!wrongHost.ok) expect(wrongHost.error.code).toBe('session-stale')
  })
})

describe('capability gates, resolver and host integration', () => {
  const need = {
    operation: 'write',
    contract: 'TGT-LOCAL-AUTH',
    all: ['composition.guard' as never],
    extra: [],
    denialScope: 'operation' as const,
  }

  it('refuses platform mismatches even when a runner reports successful probes', () => {
    for (const [platform, dialect] of [['linux', 'seatbelt'], ['darwin', 'bwrap'], ['win32', 'landlock']] as const) {
      expect(classifyDialect({ platform, dialect, runnerAvailable: true, argsRecognized: true,
        canSubtractDenies: true, fullAccess: false })).toEqual({ status: 'UNSUPPORTED', reason: 'platform-dialect-mismatch' })
    }
    const pair = enhancedPair()
    const running = baseInput({ fs: pair.fs, sandbox: pair.sandbox }).running!
    for (const patch of [{ generation: asU64('8') }, { activation: asId('other') }, { artifact: asHash('f'.repeat(64)) }]) {
      const state = deriveCompositionState(baseInput({ fs: pair.fs, sandbox: pair.sandbox }, {
        expectedGeneration: pair.pair.generation, expectedActivation: pair.pair.activation,
        expectedArtifact: pair.pair.artifact, running: { ...running, ...patch },
      }))
      expect(state).toMatchObject({ ready: false, health: 'invalid-composition' })
    }
  })

  it('separates missing rules, conflicting evidence, and baseline changes for absent capabilities', () => {
    const base = catalog()
    const input = { catalog: base, context: contextId, need, facts: { 'dialect.subtracts': true } }
    expect(evaluateSixGates({ ...input, catalog: catalog({ rules: base.rules.slice(1) }) }).gates.completeness.ok).toBe(false)
    expect(evaluateSixGates({ ...input, need: { ...need, extra: [{
      when: { fact: 'dialect.subtracts', equals: true }, require: ['unknown.cap' as never],
    }] } }).gates.completeness.ok).toBe(false)
    expect(evaluateSixGates({ ...input, catalog: catalog({ rules: [...base.rules, base.rules[0]!] }) }).gates.schema.ok).toBe(false)
    for (const patch of [{ contexts: [asId('elsewhere')] }, { caps: ['grant.cap' as never] }]) {
      const evidence = base.evidence!.map((record, index) => index === 0 ? { ...record, ...patch } : record)
      expect(evaluateSixGates({ ...input, catalog: catalog({ evidence }) }).gates.evidence.ok).toBe(false)
    }
    expect(evaluateSixGates({ ...input, baseline: { 'invalid key': 'SUPPORTED', 'composition.guard': 'SUPPORTED',
      'unknown.cap': 'UNVERIFIED' } }).gates.regression.ok).toBe(true)
    expect(evaluateSixGates({ ...input, baseline: { 'unknown.cap': 'UNSUPPORTED' } }).gates.regression.ok).toBe(false)
  })

  it('rejects ambiguous contexts and malformed mandatory capability definitions', () => {
    const base = catalog()
    for (const patch of [
      { contexts: [contextId, contextId] }, { definitions: [] }, { rules: null },
      ...[{ owner: '' }, { kind: 'unknown' }, { nativeProof: 1 }].map(change => ({
        definitions: [{ ...definitions[0]!, ...change }, ...definitions.slice(1)],
      })),
    ]) {
      const result = evaluateSixGates({ catalog: { ...base, ...patch } as CapabilityCatalog, context: contextId, need, facts: {} })
      expect(result.gates.schema).toMatchObject({ ok: false, code: 'invalid-capability-registry' })
      expect(result.ok).toBe(false)
    }
  })

  it('evaluates all six capability gates and fails closed', () => {
    const base = catalog()
    const passed = evaluateSixGates({
      catalog: base,
      context: contextId,
      need,
      facts: { 'dialect.subtracts': true },
      correlation: asId('00000000-0000-4000-8000-000000000101'),
    })
    expect(passed.ok).toBe(true)
    expect(Object.values(passed.gates).every(gate => gate.ok)).toBe(true)
    expect([...passed.available]).toContain('composition.guard')

    const schema = evaluateSixGates({
      catalog: catalog({ schema: 2 as 1 }),
      context: contextId,
      need,
      facts: {},
    })
    expect(schema.ok).toBe(false)
    expect(schema.gates.schema.code).toBe('invalid-capability-registry')

    const incomplete = evaluateSixGates({
      catalog: catalog({ definitions: definitions.slice(1) }),
      context: contextId,
      need,
      facts: {},
    })
    expect(incomplete.gates.completeness.code).toBe('capability-definition-missing')

    const evidence = evaluateSixGates({
      catalog: catalog({ evidence: [] }),
      context: contextId,
      need,
      facts: { 'dialect.subtracts': true },
    })
    expect(evidence.gates.evidence.code).toBe('capability-evidence-missing')

    const partialEvidence = evaluateSixGates({
      catalog: catalog({
        evidence: [
          supportEvidence('00000000-0000-4000-8000-000000000051', ['composition.guard']),
          { ...supportEvidence('00000000-0000-4000-8000-000000000052', ['dialect.probe']), result: 'partial' },
        ],
      }),
      context: contextId,
      need,
      facts: { 'dialect.subtracts': true },
    })
    expect(partialEvidence.gates.evidence.code).toBe('capability-evidence-missing')

    const condition = evaluateSixGates({
      catalog: catalog(),
      context: contextId,
      need: { ...need, all: ['dialect.probe' as never] },
      facts: {},
    })
    expect(condition.ok).toBe(false)
    expect(condition.gates.condition.code).toBe('capability-condition-unavailable')

    const missingMandatory = evaluateSixGates({
      catalog: catalog({
        evidence: [supportEvidence('00000000-0000-4000-8000-000000000051', ['composition.guard'])],
        rules: [{
          id: asId('00000000-0000-4000-8000-000000000061'),
          contexts: [contextId],
          cap: 'composition.guard' as never,
          verdict: { status: 'UNSUPPORTED', basis: 'native cannot subtract' },
        }],
      }),
      context: contextId,
      need,
      facts: {},
    })
    expect(missingMandatory.ok).toBe(false)
    expect(missingMandatory.gates.consistency.code).toBe('capability-missing')

    const upgrade = evaluateSixGates({
      catalog: base,
      context: contextId,
      need,
      facts: {},
      baseline: { 'composition.guard': 'UNVERIFIED' },
    })
    expect(upgrade.gates.regression.code).toBe('capability-regression')
    const approved = evaluateSixGates({
      catalog: base,
      context: contextId,
      need,
      facts: {},
      baseline: { 'composition.guard': 'UNVERIFIED' },
      approvedChanges: ['composition.guard:upgrade'],
    })
    expect(approved.gates.regression.ok).toBe(true)
  })

  it('attributes host-scoped capability denials to capability-unsupported-on-host', () => {
    const hostNeed = {
      operation: 'remote_bash',
      contract: 'TGT-REMOTE',
      all: ['grant.cap' as never],
      extra: [],
      denialScope: 'host' as const,
    }
    const denied = evaluateSixGates({ catalog: catalog(), context: contextId, need: hostNeed, facts: {} })
    expect(denied.ok).toBe(false)
    expect(denied.gates.condition.code).toBe('capability-unsupported-on-host')
    expect(denied.denial).toMatchObject({ code: 'capability-unsupported-on-host', scope: 'host', missing: ['grant.cap'] })

    // Other scopes keep the generic code for the same missing capability.
    for (const scope of ['operation', 'root', 'tool', 'session'] as const) {
      const same = evaluateSixGates({
        catalog: catalog(), context: contextId,
        need: { ...hostNeed, denialScope: scope }, facts: {},
      })
      expect(same.ok).toBe(false)
      expect(same.denial).toMatchObject({ code: 'capability-missing', scope })
    }

    // Missing conditions and registry problems keep their own codes even on a
    // Host-scoped need; only the missing-capability attribution changes.
    const conditioned = evaluateSixGates({
      catalog: catalog(), context: contextId,
      need: { ...hostNeed, extra: [{ when: { fact: 'targets.pinned', equals: true }, require: ['grant.cap' as never] }] },
      facts: {},
    })
    expect(conditioned.ok).toBe(false)
    expect(conditioned.gates.condition.code).toBe('capability-condition-unavailable')

    // A mandatory capability absent on this Host is attributable to the Host.
    const hostOnly = evaluateSixGates({
      catalog: catalog({
        evidence: [supportEvidence('00000000-0000-4000-8000-000000000051', ['composition.guard'])],
        rules: [{
          id: asId('00000000-0000-4000-8000-000000000061'),
          contexts: [contextId],
          cap: 'composition.guard' as never,
          verdict: { status: 'UNSUPPORTED', basis: 'this Host cannot enforce' },
        }],
      }),
      context: contextId,
      need: { ...hostNeed, all: [] },
      facts: {},
    })
    expect(hostOnly.ok).toBe(false)
    expect(hostOnly.gates.consistency.code).toBe('capability-missing')
    expect(hostOnly.denial).toMatchObject({ code: 'capability-unsupported-on-host', scope: 'host' })
    const otherScope = evaluateSixGates({
      catalog: catalog({
        evidence: [supportEvidence('00000000-0000-4000-8000-000000000051', ['composition.guard'])],
        rules: [{
          id: asId('00000000-0000-4000-8000-000000000061'),
          contexts: [contextId],
          cap: 'composition.guard' as never,
          verdict: { status: 'UNSUPPORTED', basis: 'this Host cannot enforce' },
        }],
      }),
      context: contextId,
      need,
      facts: {},
    })
    expect(otherScope.denial).toMatchObject({ code: 'capability-missing', scope: 'operation' })

    // The admission leaf without a catalog keeps the same attribution.
    const pair = enhancedPair()
    const live = baseInput(
      { fs: pair.fs, sandbox: pair.sandbox },
      {
        expectedBoot: pair.pair.boot,
        expectedActivation: pair.pair.activation,
        expectedGeneration: pair.pair.generation,
        expectedArtifact: pair.pair.artifact,
        running: {
          run: profile.run,
          generation: pair.pair.generation,
          activation: pair.pair.activation,
          artifact: pair.pair.artifact,
          compositionEpoch: asU64('1'),
        },
      },
    )
    const empty = { available: new Set<never>() }
    expect(gateManagedCall({ live, need: hostNeed, capability: empty })).toMatchObject({
      error: { code: 'capability-unsupported-on-host', scope: 'host' },
    })
    expect(gateManagedCall({ live, need: { ...hostNeed, denialScope: 'operation' }, capability: empty })).toMatchObject({
      error: { code: 'capability-missing', scope: 'operation' },
    })
    expect(gateManagedCall({ live, need: hostNeed, capability: empty, probes: { freshness: 'stale' } })).toMatchObject({
      error: { code: 'capability-condition-unavailable' },
    })
  })

  it('resolves capabilities with cache invalidation and stamp checks', () => {
    const binding = mustOk(createRunBinding(bindingInput()))
    const resolver = createCapabilityResolver({ catalog: catalog(), binding, context: contextId })
    expect(resolver.key.length).toBeGreaterThan(0)
    expect(resolver.compile().ok).toBe(true)
    const narrowed = resolver.narrow({ facts: { 'dialect.subtracts': true } })
    expect(narrowed.ok).toBe(true)
    if (narrowed.ok) expect(narrowed.value.has('dialect.probe' as never)).toBe(true)
    expect(resolver.cacheSize()).toBe(1)
    const changed = mustOk(resolver.narrow({ facts: { 'dialect.subtracts': false } }))
    expect(changed.has('dialect.probe' as never)).toBe(false)
    const restored = mustOk(resolver.narrow({ facts: { 'dialect.subtracts': true } }))
    expect(restored.has('dialect.probe' as never)).toBe(true)
    const checked = mustOk(resolver.require({
      operation: 'write', contract: 'TGT-LOCAL-AUTH', call: asId('00000000-0000-4000-8000-000000000111'),
      need, facts: { 'dialect.subtracts': false }, stamps: [stampOf(binding)],
    }))
    expect(checked.has('dialect.probe' as never)).toBe(false)
    const foreign = resolver.require({
      operation: 'write', contract: 'TGT-LOCAL-AUTH', call: asId('00000000-0000-4000-8000-000000000111'),
      need, facts: {}, context: asId('00000000-0000-4000-8000-000000000199'),
    })
    expect(foreign).toMatchObject({ ok: false, error: { code: 'stale-composition' } })
    expect(restored.has('dialect.probe' as never)).toBe(true)
    expect(resolver.cacheSize()).toBe(1)
    resolver.invalidate('test')
    expect(resolver.cacheSize()).toBe(0)
    const required = resolver.require({
      operation: 'write',
      contract: 'TGT-LOCAL-AUTH',
      call: asId('00000000-0000-4000-8000-000000000111'),
      need,
      facts: {},
      stamps: [stampOf(binding)],
      probes: { freshness: 'fresh' },
    })
    expect(required.ok).toBe(true)
    const stale = resolver.require({
      operation: 'write',
      contract: 'TGT-LOCAL-AUTH',
      call: asId('00000000-0000-4000-8000-000000000112'),
      need,
      facts: {},
      stamps: [stampOf(binding, { compositionEpoch: asU64('0') })],
    })
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.error.code).toBe('stale-composition')
    const staleProbe = resolver.require({
      operation: 'write',
      contract: 'TGT-LOCAL-AUTH',
      call: asId('00000000-0000-4000-8000-000000000113'),
      need,
      facts: {},
      probes: { freshness: 'stale' },
    })
    expect(staleProbe.ok).toBe(false)
    if (!staleProbe.ok) expect(staleProbe.error.code).toBe('capability-condition-unavailable')
  })

  it('classifies installations, continuity, rollback and platform dialects honestly', () => {
    const allowlist = ['0.2.2-rc.5', '0.2.3-alpha.4']
    expect(classifyInstallationVersions({
      versions: { '@deepseek-ai/dsh-fs': '0.2.2-rc.5', '@deepseek-ai/dsh-sandbox': '0.2.2-rc.5' },
      required: ['@deepseek-ai/dsh-fs', '@deepseek-ai/dsh-sandbox'],
      allowlist,
    }).verdict).toBe('supported')
    expect(classifyInstallationVersions({
      versions: { '@deepseek-ai/dsh-fs': undefined, '@deepseek-ai/dsh-sandbox': '0.2.2-rc.5' },
      required: ['@deepseek-ai/dsh-fs', '@deepseek-ai/dsh-sandbox'],
      allowlist,
    }).verdict).toBe('incomplete')
    expect(classifyInstallationVersions({
      versions: { '@deepseek-ai/dsh-fs': '0.2.2-rc.5', '@deepseek-ai/dsh-sandbox': '0.2.3-alpha.4' },
      required: ['@deepseek-ai/dsh-fs', '@deepseek-ai/dsh-sandbox'],
      allowlist,
    }).verdict).toBe('mixed')
    expect(classifyInstallationVersions({
      versions: { '@deepseek-ai/dsh-fs': '0.2.1-alpha.1', '@deepseek-ai/dsh-sandbox': '0.2.1-alpha.1' },
      required: ['@deepseek-ai/dsh-fs', '@deepseek-ai/dsh-sandbox'],
      allowlist,
    }).verdict).toBe('unsupported')

    expect(classifyInstallationContinuity({
      expectedInstall: install,
      observedInstall: install,
      uniqueInstallation: true,
      uninstalledMarker: false,
    })).toBe('continuous')
    expect(classifyInstallationContinuity({
      expectedInstall: install,
      observedInstall: null,
      uniqueInstallation: true,
      uninstalledMarker: false,
    })).toBe('unknown')
    expect(classifyInstallationContinuity({
      expectedInstall: install,
      observedInstall: asHash('9'.repeat(64)),
      uniqueInstallation: true,
      uninstalledMarker: false,
    })).toBe('replaced')

    expect(evaluateRollbackCompatibility({
      storage: 'compatible', authSemantics: 'compatible', protocol: 'compatible', activation: 'compatible',
    }).ok).toBe(true)
    for (const vector of [
      { storage: 'unknown', authSemantics: 'compatible', protocol: 'compatible', activation: 'compatible' },
      { storage: 'compatible', authSemantics: 'incompatible', protocol: 'compatible', activation: 'compatible' },
    ] as const) {
      const blocked = evaluateRollbackCompatibility(vector)
      expect(blocked.ok).toBe(false)
      if (!blocked.ok) expect(blocked.error.code).toBe('rollback-incompatible')
    }

    expect(classifyDialect({
      platform: 'darwin', dialect: 'seatbelt', runnerAvailable: true, argsRecognized: true, canSubtractDenies: true, fullAccess: false,
    })).toEqual({ status: 'SUPPORTED' })
    expect(classifyDialect({
      platform: 'linux', dialect: 'landlock', runnerAvailable: true, argsRecognized: true, canSubtractDenies: false, fullAccess: true,
    }).status).toBe('UNSUPPORTED')
    expect(classifyDialect({
      platform: 'linux', dialect: 'bwrap', runnerAvailable: false, argsRecognized: true, canSubtractDenies: true, fullAccess: false,
    }).status).toBe('UNVERIFIED')
    expect(classifyDialect({
      platform: 'win32', dialect: 'unknown', runnerAvailable: true, argsRecognized: false, canSubtractDenies: true, fullAccess: false,
    }).status).toBe('UNSUPPORTED')

    expect(hostActivationCapability({
      host: 'web', mode: 'enhanced', hasActivationEntry: false, nativeEquivalent: false,
    })).toMatchObject({ declaredModes: ['native'], activationAvailable: false })
    expect(hostActivationCapability({
      host: 'tui', mode: 'enhanced', hasActivationEntry: true, nativeEquivalent: true,
    })).toMatchObject({ declaredModes: ['native', 'enhanced'], activationAvailable: true })

    const lifecycle = createHostLifecycle({
      profile,
      providers: () => ({ fs: nativeFs, sandbox: nativeSandbox }),
    })
    const inspected = lifecycle.inspect(runId)
    expect(inspected.ok).toBe(true)
    const wrongRun = lifecycle.inspect(asId('00000000-0000-4000-8000-000000000099'))
    expect(wrongRun.ok).toBe(false)
    if (!wrongRun.ok) expect(wrongRun.error.code).toBe('profile-mismatch')
  })

  it('evaluates direct and nested calls under current composition stamps', async () => {
    const authority = createTestAuthority()
    const scope = directScope({ primary: '/primary' })
    const enforcement = createEnforcement({ authority: authority.authority, resolveScope: () => ok(scope) })
    const pair = enhancedPair()
    const binding = mustOk(createRunBinding(bindingInput({
      providers: { fs: pair.fs, sandbox: pair.sandbox },
      activation: pair.pair.activation,
      generation: pair.pair.generation,
    })))
    const live = baseInput(
      { fs: pair.fs, sandbox: pair.sandbox },
      {
        expectedBoot: pair.pair.boot,
        expectedActivation: pair.pair.activation,
        expectedGeneration: pair.pair.generation,
        expectedArtifact: pair.pair.artifact,
        running: {
          run: profile.run,
          generation: pair.pair.generation,
          activation: pair.pair.activation,
          artifact: pair.pair.artifact,
          compositionEpoch: asU64('1'),
        },
      },
    )
    const invocation = testInvocation({ origin: memoryOrigin(), tool: 'write', kind: 'write', targets: [] })
    const result = await enforcement.withOperation(invocation, { signal: new AbortController().signal, deadlineMonoMs: performance.now() + 5_000 }, async handle => {
      const view = enforcement.assertActive(handle)
      const gate = gateManagedCall({ live, binding, stamp: stampOf(binding), authorization: view.admission, invocationCall: invocation.call })
      const call = { live, binding, stamp: stampOf(binding), authorization: view.admission, invocationCall: invocation.call }
      const capability = { available: new Set(need.all) }
      expect(gateManagedCall({ ...call, need, capability }).ok).toBe(true)
      expect(gateManagedCall({ ...call, need })).toMatchObject({ error: { code: 'capability-condition-unavailable' } })
      expect(gateManagedCall({ ...call, need, capability, probes: { freshness: 'stale' } })).toMatchObject({
        error: { code: 'capability-condition-unavailable' },
      })
      expect(gateManagedCall({ ...call, need, capability: { available: new Set() } })).toMatchObject({
        error: { code: 'capability-missing' },
      })
      expect(gateManagedCall({ ...call, invocationCall: asId('other-call') })).toMatchObject({ error: { code: 'stale-authorization' } })
      expect(gateManagedCall({ ...call, authorization: { ...view.admission, stamps: [] } })).toMatchObject({
        error: { code: 'stale-authorization' },
      })
      expect(gate.ok).toBe(true)
      return ok('done')
    })
    expect(result).toEqual(ok('done'))
    const invalid = gateManagedCall({
      live: { ...live, providers: { fs: pair.fs, sandbox: nativeSandbox } },
      binding,
    })
    expect(invalid.ok).toBe(false)
    if (!invalid.ok) expect(invalid.error.code).toBe('provider-brand-mismatch')
  })

  it('reports provider facts for unknown and copied references', () => {
    const pair = enhancedPair()
    const copy = Object.defineProperty({}, Symbol.for('@dsh-electron/dsh-plugin-multi-root-workspace/provider'), { value: 'fs' })
    const copied = inspectProvider(copy, 'fs')
    expect(copied).toMatchObject({ kind: 'fs', implementation: 'foreign', branded: true, intact: false, reason: 'provider-copy' })
    expect(copied.generation).toBeNull()
    const native = inspectProvider(nativeFs, 'fs')
    expect(native).toMatchObject({ kind: 'fs', implementation: 'native', branded: false, generation: null, intact: true })
    const unknownSandbox = inspectProvider({ title: 'not a sandbox' }, 'sandbox')
    expect(unknownSandbox).toMatchObject({ implementation: 'unknown', branded: null, intact: false })
    const pairFacts = validateProviderPair(pair.fs, pair.sandbox)
    expect(pairFacts.ok).toBe(true)
    if (pairFacts.ok) {
      expect(pairFacts.value.kind).toBe('enhanced')
      expect(pairFacts.value.facts.fs.activation).toBe(pair.pair.activation)
    }
  })

  it('covers failure classifications during derivation, gates and resolver checks', () => {
    const pair = enhancedPair({ generation: asU64('7') })
    const providers = { fs: pair.fs, sandbox: pair.sandbox }
    const base = baseInput(providers)
    const running = base.running!

    expect(validateProviderPair(pair.fs, pair.sandbox, { boot: {} }).ok).toBe(false)
    expect(validateProviderPair(pair.fs, pair.sandbox, { activation: asId('00000000-0000-4000-8000-000000000099') }).ok).toBe(false)
    expect(validateProviderPair(pair.fs, pair.sandbox, { generation: asU64('8') }).ok).toBe(false)
    expect(validateProviderPair(pair.fs, pair.sandbox, { artifact: asHash('9'.repeat(64)) }).ok).toBe(false)
    const nativePair = validateProviderPair(nativeFs, nativeSandbox, { requireEnhanced: true })
    expect(nativePair.ok).toBe(false)
    if (!nativePair.ok) expect(nativePair.error.code).toBe('provider-brand-mismatch')
    expect(inspectProvider(null, 'fs')).toMatchObject({ implementation: null, intact: false })

    const exited = deriveCompositionState(baseInput(providers, { running: { ...running, exited: true } }))
    expect(exited.health).toBe('invalid-composition')
    expect(exited.refusal?.code).toBe('stale-running-instance')
    expect(deriveCompositionState(baseInput(providers, { expectedGeneration: asU64('8') })).health).toBe('invalid-composition')
    expect(deriveCompositionState(baseInput(providers, { expectedActivation: asId('00000000-0000-4000-8000-000000000099') })).health).toBe('invalid-composition')
    expect(deriveCompositionState(baseInput(providers, { expectedArtifact: asHash('9'.repeat(64)) })).health).toBe('invalid-composition')
    expect(deriveCompositionState(baseInput(providers, { compositionEpoch: asU64('2') })).refusal?.code).toBe('stale-composition')
    const nativeBoot = deriveCompositionState(baseInput({ fs: nativeFs, sandbox: nativeSandbox }, { effective: 'native', desired: { mode: 'native', version: asU64('1'), explicit: false }, expectedBoot: {} }))
    expect(nativeBoot.health).toBe('invalid-composition')
    expect(nativeBoot.refusal?.code).toBe('provider-brand-mismatch')
    const mismatch = deriveCompositionState(baseInput({ fs: nativeFs, sandbox: nativeSandbox }, { effective: 'enhanced', activation: 'active', managed: false }))
    expect(mismatch.health).toBe('invalid-composition')
    const refused = deriveCompositionState(baseInput(providers, { activation: 'refused' }))
    expect(refused.health).toBe('invalid-composition')
    expect(refused.refusal?.code).toBe('invalid-composition')
    const offline = deriveCompositionState(baseInput(providers, { authority: { role: 'owner', gen: asU64('2'), connected: false } }))
    expect(offline.health).toBe('degraded')
    expect(offline.refusal?.code).toBe('authority-unavailable')
    const unavailable = deriveCompositionState(baseInput(providers, {
      verified: { context: asHash('e'.repeat(64)), capabilityEpoch: asU64('3'), enabled: [], missingMandatory: ['composition.guard' as never] },
    }))
    expect(unavailable.health).toBe('unavailable')
    expect(unavailable.refusal?.code).toBe('capability-missing')
    const pending = deriveCompositionState(baseInput(providers, { activation: 'pending' }))
    expect(pending.health).toBe('ready')
    const activeNoRun = deriveCompositionState(baseInput(providers, { running: null }))
    expect(activeNoRun.health).toBe('starting')
    const assembling = deriveCompositionState(baseInput(providers, { activation: 'assembling', managed: true }))
    expect(assembling.health).toBe('starting')
    expect(assembling.ready).toBe(false)
    expect(deriveCompositionState(baseInput(providers, { effective: null })).ready).toBe(false)
    expect(deriveCompositionState(baseInput(providers, { guardIntact: false })).ready).toBe(false)
    expect(deriveCompositionState(baseInput(providers, { expectedRun: asId('another-run') })).ready).toBe(false)
    const absent = deriveCompositionState(baseInput(providers, { activation: 'absent', managed: false }))
    expect(absent.health).toBe('starting')
    expect(deriveCompositionState(baseInput(providers, { installContinuous: false }))).toMatchObject({
      activation: 'inert', ready: false, effective: null, verified: { enabled: [] },
    })

    const binding = mustOk(createRunBinding(bindingInput()))
    const noRegistration = validateRunStamp(stampOf(binding), binding, { registration: asU64('2') })
    expect(noRegistration.ok).toBe(false)
    const wrongIncarnations = validateRunStamp(stampOf(binding), binding, { incarnations: [asId('00000000-0000-4000-8000-000000000032')] })
    expect(wrongIncarnations.ok).toBe(false)

    const malformed = evaluateSixGates({
      catalog: catalog({
        definitions: [
          ...definitions,
          { ...definitions[0]!, id: 'Bad Cap' as never },
          { ...definitions[1]!, platforms: [] },
        ],
        evidence: [{ ...supportEvidence('00000000-0000-4000-8000-000000000053', ['composition.guard']), report: 'not-a-sha' as never }],
      }),
      context: contextId,
      need,
      facts: {},
    })
    expect(malformed.gates.schema.ok).toBe(false)
    const downgrade = evaluateSixGates({
      catalog: catalog({
        evidence: [supportEvidence('00000000-0000-4000-8000-000000000051', ['composition.guard'])],
        rules: [{
          id: asId('00000000-0000-4000-8000-000000000061'),
          contexts: [contextId],
          cap: 'composition.guard' as never,
          verdict: { status: 'UNSUPPORTED', basis: 'native cannot subtract' },
        }],
      }),
      context: contextId,
      need,
      baseline: { 'composition.guard': 'SUPPORTED' },
      facts: {},
    })
    expect(downgrade.gates.regression.code).toBe('capability-regression')

    const resolver = createCapabilityResolver({ catalog: catalog(), binding, context: contextId })
    expect(resolver.compile('' as never).ok).toBe(false)
    const badNarrow = createCapabilityResolver({ catalog: catalog(), binding, context: '' as never })
    expect(badNarrow.narrow({ facts: {} }).ok).toBe(false)
    const failedRequire = resolver.require({
      operation: 'write',
      contract: 'TGT-LOCAL-AUTH',
      call: asId('00000000-0000-4000-8000-000000000114'),
      need: { ...need, all: ['dialect.probe' as never] },
      facts: {},
    })
    expect(failedRequire.ok).toBe(false)

    const live = deriveCompositionState(baseInput(providers, {
      running: { ...running, exited: false },
    }))
    const liveBinding = mustOk(createRunBinding(bindingInput({
      providers,
      activation: pair.pair.activation,
      generation: pair.pair.generation,
    })))
    const starting = deriveCompositionState(baseInput(providers, { activation: 'inert' }))
    expect(gateManagedCall({ live: starting, binding: liveBinding }).ok).toBe(false)
    expect(gateManagedCall({ live: offline, binding: liveBinding }).ok).toBe(false)
    expect(gateManagedCall({ live: unavailable, binding: liveBinding }).ok).toBe(false)
    expect(gateManagedCall({ live, binding: liveBinding, stamp: stampOf(liveBinding, { compositionEpoch: asU64('0') }) }).ok).toBe(false)
    expect(gateManagedCall({ live, binding: liveBinding, catalog: catalog({ evidence: [] }), need, facts: {} }).ok).toBe(false)
    expect(gateManagedCall({ live, binding: liveBinding, need }).ok).toBe(false)
    const capability = {
      gates: evaluateSixGates({ catalog: catalog(), context: contextId, need, facts: {} }).gates,
      available: new Set(['composition.guard' as never]),
      verdicts: new Map(),
      missingMandatory: [],
      missingOptional: [],
    }
    expect(gateManagedCall({ live, binding: liveBinding, need, capability, probes: { freshness: 'stale' } }).ok).toBe(false)
    expect(gateManagedCall({ live, binding: liveBinding, need, capability: { ...capability, available: new Set<never>() } }).ok).toBe(false)
    const authorization = {
      call: asId('00000000-0000-4000-8000-000000000098'),
      stamps: [stampOf(liveBinding)],
      snapshot: asHash('1'.repeat(64)),
      rights: [],
      deny: [],
    }
    const wrongCall = gateManagedCall({
      live,
      binding: liveBinding,
      authorization,
      invocationCall: asId('00000000-0000-4000-8000-000000000097'),
    })
    expect(wrongCall.ok).toBe(false)
    const missingStamp = gateManagedCall({
      live,
      binding: liveBinding,
      stamp: stampOf(liveBinding),
      authorization: {
        ...authorization,
        stamps: [stampOf(liveBinding, { hostRun: asId('00000000-0000-4000-8000-000000000096') })],
      },
      invocationCall: authorization.call,
    })
    expect(missingStamp.ok).toBe(false)
  })
})
