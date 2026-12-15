import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  createStoreId,
  createWorkspaceKey,
  projectEffectiveScope,
  type ClassifiedRoot,
  type EffectiveScope,
  type Id,
  type Opaque,
  type OriginRef,
  type Profile,
  type Stamp,
  type StoreId,
  type U64,
  type WorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'
import * as ports from '../../packages/application/src/ports.ts'
import type {
  AuthorityLease,
  Budget,
  Change,
  Confirmation,
  Denial,
  HostContext,
  Lease,
  Origin,
  Plan,
  RegistryStorage,
  Result,
  RootEdit,
  View,
} from '../../packages/application/src/ports.ts'
import * as app from '../../packages/application/src/use-cases.ts'
import type { ConfirmationBinding, PlanDraftInput, RootCommand } from '../../packages/application/src/use-cases.ts'
import * as views from '../../packages/application/src/views.ts'
import {
  MEMORY_KEY,
  MEMORY_NOW_MS,
  MEMORY_PROFILE_ID,
  MEMORY_STAMP,
  MEMORY_TIMESTAMP,
  MemoryHostContext,
  asHash,
  asId,
  asOpaque,
  asStoreId,
  asU64,
  cloneStamp,
  createMemoryApplication,
  memoryProfile,
  type MemoryApplication,
} from '../support/application-memory.ts'

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`)
  return result.value
}

function expectFailure<T>(result: Result<T>, code: string): Denial {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('expected failure')
  expect(result.error.code).toBe(code)
  return result.error
}

function deferredBudget(): { budget: Budget; controller: AbortController } {
  const controller = new AbortController()
  return { budget: { signal: controller.signal, deadlineMonoMs: Number.POSITIVE_INFINITY }, controller }
}

/* -------------------------------------------------------------------------- */
/* 1. Ports and helpers                                                       */
/* -------------------------------------------------------------------------- */

describe('ports helpers', () => {
  it('constructs ok, fail and denial values with conditional optional fields', () => {
    expect(ports.ok(42)).toEqual({ ok: true, value: 42 })
    expect(ports.fail('code', 'message')).toEqual({
      ok: false,
      error: { code: 'code', message: 'message' },
    })
    const lean = ports.denial('code', 'message')
    expect(lean).toEqual({ code: 'code', message: 'message' })
    expect('contract' in lean).toBe(false)
    expect('missing' in lean).toBe(false)
    expect('scope' in lean).toBe(false)
    expect('remedy' in lean).toBe(false)
    expect('requiredMode' in lean).toBe(false)
    expect('correlation' in lean).toBe(false)

    const id = asId('corr-1')
    const full = ports.denial('c', 'm', {
      contract: 'TGT-X',
      missing: ['a', 'b'],
      scope: 'root',
      remedy: 'fix',
      requiredMode: 'enhanced',
      correlation: id,
    })
    expect(full).toEqual({
      code: 'c',
      message: 'm',
      contract: 'TGT-X',
      missing: ['a', 'b'],
      scope: 'root',
      remedy: 'fix',
      requiredMode: 'enhanced',
      correlation: id,
    })
    const viaFail = ports.fail<never>('c', 'm', { scope: 'tool', requiredMode: 'native' })
    expect(viaFail).toEqual({ ok: false, error: { code: 'c', message: 'm', scope: 'tool', requiredMode: 'native' } })
  })
})

/* -------------------------------------------------------------------------- */
/* 2. Configuration constraints                                               */
/* -------------------------------------------------------------------------- */

describe('configuration constraints', () => {
  it('parses root limits with defaults and bounds', () => {
    expect(app.parseRootLimit(undefined)).toEqual({ ok: true, value: 16 })
    expect(app.parseRootLimit(1)).toEqual({ ok: true, value: 1 })
    expect(app.parseRootLimit(64)).toEqual({ ok: true, value: 64 })
    for (const invalid of [0, 65, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '16', null, {}]) {
      expectFailure(app.parseRootLimit(invalid), 'config-invalid')
    }
    expect(app.DEFAULT_MAX_ADDITIONAL_ROOTS).toBe(16)
    expect(app.MAX_ADDITIONAL_ROOTS).toBe(64)
  })

  it('parses toolAccess as a plain read-only map and fails closed', () => {
    expect(app.parseToolAccess(undefined)).toEqual({ caps: {}, invalid: false, cappedTools: [] })
    const valid = app.parseToolAccess({ write: 'read-only', bash: 'read-only' })
    expect(valid).toEqual({
      caps: { bash: 'read-only', write: 'read-only' },
      invalid: false,
      cappedTools: ['bash', 'write'],
    })
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { bash: 'read-only' })
    expect(app.parseToolAccess(nullProto)).toEqual({
      caps: { bash: 'read-only' },
      invalid: false,
      cappedTools: ['bash'],
    })
    class Custom {
      bash = 'read-only'
    }
    for (const invalid of [null, [], 'x', 5, new Custom(), { bash: 'read-write' }, { bash: undefined }, { a: 1, b: 'read-only' }]) {
      expect(app.parseToolAccess(invalid)).toEqual({ caps: {}, invalid: true, cappedTools: [] })
    }
  })

  it('parses dshHome as absent, configured absolute path or invalid', () => {
    expect(app.parseDshHome(undefined)).toEqual({ kind: 'absent' })
    expect(app.parseDshHome('/home/user/dsh')).toEqual({ kind: 'configured', path: '/home/user/dsh' })
    expect(app.parseDshHome('C:\\Users\\me\\.dsh')).toEqual({ kind: 'configured', path: 'C:\\Users\\me\\.dsh' })
    expect(app.parseDshHome('D:/data/home')).toEqual({ kind: 'configured', path: 'D:/data/home' })
    for (const invalid of ['', '   ', 'relative/path', '~/home', '\\\\server\\share', '/home/\0x', null, 42, {}]) {
      expect(app.parseDshHome(invalid)).toEqual({ kind: 'invalid' })
    }
  })

  it('treats only literal false as disabled background recovery', () => {
    expect(app.parseBackgroundRecovery(undefined)).toBe(true)
    expect(app.parseBackgroundRecovery(true)).toBe(true)
    expect(app.parseBackgroundRecovery(false)).toBe(false)
    expect(app.parseBackgroundRecovery('false')).toBe(true)
    expect(app.parseBackgroundRecovery(0)).toBe(true)
    expect(app.parseBackgroundRecovery(null)).toBe(true)
  })

  it('parses the full registry configuration and emits loud diagnostics', () => {
    expect(app.parseRootRegistryConfig({})).toEqual({
      ok: true,
      value: {
        maxAdditionalRoots: 16,
        backgroundRecovery: true,
        dshHome: { kind: 'absent' },
        toolAccess: {},
        toolAccessInvalid: false,
        errors: [],
      },
    })
    const clean = unwrap(app.parseRootRegistryConfig({
      maxAdditionalRoots: 3,
      backgroundRecovery: false,
      dshHome: '/dsh',
      toolAccess: { bash: 'read-only' },
    }))
    expect(clean).toEqual({
      maxAdditionalRoots: 3,
      backgroundRecovery: false,
      dshHome: { kind: 'configured', path: '/dsh' },
      toolAccess: { bash: 'read-only' },
      toolAccessInvalid: false,
      errors: [],
    })
    expectFailure(app.parseRootRegistryConfig({ maxAdditionalRoots: 65 }), 'config-invalid')
    const broken = unwrap(app.parseRootRegistryConfig({
      dshHome: 'relative',
      toolAccess: { bash: 'write' },
    }))
    expect(broken.toolAccessInvalid).toBe(true)
    expect(broken.toolAccess).toEqual({})
    expect(broken.dshHome).toEqual({ kind: 'invalid' })
    expect(broken.errors).toHaveLength(2)
    expect(broken.errors[0]).toContain('toolAccess')
    expect(broken.errors[1]).toContain('dshHome')
  })

  it('normalizes aliases and validates alias ids', () => {
    expect(app.normalizeRootAlias(undefined)).toEqual({ ok: true, value: undefined })
    expect(app.normalizeRootAlias('  Docs  ')).toEqual({ ok: true, value: 'Docs' })
    expect(app.normalizeRootAlias('')).toEqual({ ok: true, value: undefined })
    expect(app.normalizeRootAlias('   ')).toEqual({ ok: true, value: undefined })
    expect(app.normalizeRootAlias('x'.repeat(120))).toEqual({ ok: true, value: 'x'.repeat(120) })
    expectFailure(app.normalizeRootAlias('x'.repeat(121)), 'invalid-alias')
    expectFailure(app.normalizeRootAlias('a\u0001b'), 'invalid-alias')
    expectFailure(app.normalizeRootAlias('a\u007fb'), 'invalid-alias')
    expectFailure(app.normalizeRootAlias(42), 'invalid-alias')
    expectFailure(app.normalizeRootAlias(null), 'invalid-alias')
    expect(app.MAX_ALIAS_LENGTH).toBe(120)

    expect(app.validateRootAliasId('my-root-1')).toEqual({ ok: true, value: 'my-root-1' })
    expect(app.validateRootAliasId('a')).toEqual({ ok: true, value: 'a' })
    const fortyEight = 'a'.repeat(48)
    expect(app.validateRootAliasId(fortyEight)).toEqual({ ok: true, value: fortyEight })
    expect(app.validateRootAliasId('other', ['used'])).toEqual({ ok: true, value: 'other' })
    for (const invalid of ['', 'Upper', 'a--b', '-a', 'a-', 'a_b', 'a b', 'a'.repeat(49), 5, null]) {
      expectFailure(app.validateRootAliasId(invalid), 'invalid-alias-id')
    }
    expectFailure(app.validateRootAliasId('used', ['other', 'used']), 'invalid-alias-id')
    expect(app.MAX_ALIAS_ID_LENGTH).toBe(48)
  })

  it('validates skills, access, protected boundaries and limit for add', () => {
    expect(app.validateRootSkillsEnabled(true)).toEqual({ ok: true, value: true })
    expect(app.validateRootSkillsEnabled(false)).toEqual({ ok: true, value: false })
    for (const invalid of ['true', 1, null, undefined, {}]) {
      expectFailure(app.validateRootSkillsEnabled(invalid), 'invalid-ref')
    }
    for (const access of ['inherit', 'read-only', 'read-write'] as const) {
      expect(app.validateAccessValue(access)).toEqual({ ok: true, value: access })
    }
    for (const invalid of ['write', '', 1, null, undefined]) {
      expectFailure(app.validateAccessValue(invalid), 'invalid-access')
    }

    expect(app.protectedBoundaryOf({ ...unwrap(app.parseRootRegistryConfig({})), dshHome: { kind: 'configured', path: '/dsh' } }))
      .toEqual({ ok: true, value: '/dsh' })
    expect(app.protectedBoundaryOf(unwrap(app.parseRootRegistryConfig({})))).toEqual({ ok: true, value: null })
    const boundaryError = expectFailure(app.protectedBoundaryOf({
      ...unwrap(app.parseRootRegistryConfig({})),
      dshHome: { kind: 'invalid' },
    }), 'protected-boundary-unknown')
    expect(boundaryError.contract).toBe('TGT-ROOT-REGISTRY')

    expect(app.validateRootLimitForAdd({ count: 4, limit: 5, revive: false })).toEqual({ ok: true, value: true })
    expect(app.validateRootLimitForAdd({ count: 5, limit: 5, revive: true })).toEqual({ ok: true, value: true })
    expectFailure(app.validateRootLimitForAdd({ count: 5, limit: 5, revive: false }), 'root-limit-reached')
    expectFailure(app.validateRootLimitForAdd({ count: 0, limit: 0, revive: false }), 'config-invalid')
    expectFailure(app.validateRootLimitForAdd({ count: 0, limit: 65, revive: true }), 'config-invalid')
  })
})

/* -------------------------------------------------------------------------- */
/* 3. Canonical JSON and SHA-256                                              */
/* -------------------------------------------------------------------------- */

describe('canonicalJson and sha256Hex', () => {
  it('serializes primitives, sorted object keys, arrays and omits undefined properties', () => {
    expect(app.canonicalJson(null)).toBe('null')
    expect(app.canonicalJson(true)).toBe('true')
    expect(app.canonicalJson(false)).toBe('false')
    expect(app.canonicalJson(0)).toBe('0')
    expect(app.canonicalJson(-0)).toBe('0')
    expect(app.canonicalJson(12.5)).toBe('12.5')
    expect(app.canonicalJson('a"b\n')).toBe('"a\\"b\\n"')
    expect(app.canonicalJson({ b: 1, a: { d: [3, 1, 2], c: undefined } })).toBe('{"a":{"d":[3,1,2]},"b":1}')
    expect(app.canonicalJson({ keep: true, drop: undefined })).toBe('{"keep":true}')
    expect(app.canonicalJson([{ z: 1, a: undefined }])).toBe('[{"z":1}]')
    expect(app.canonicalJson({ '\u00e9': 1, 'a': 2 })).toBe('{"a":2,"\u00e9":1}')
    expect(app.canonicalJson(new Date(0))).toBe('{}')
  })

  it('rejects values JSON cannot represent deterministically', () => {
    for (const value of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      undefined,
      () => 1,
      Symbol('s'),
      1n,
      [undefined],
      [() => 1],
      [Number.NaN],
      { bad: Number.NaN },
      { fn: () => 1 },
      { big: 1n },
    ]) {
      expect(() => app.canonicalJson(value)).toThrow(/canonicalJson/u)
    }
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => app.canonicalJson(cyclic)).toThrow(/cyclic/u)
    const cyclicArray: unknown[] = []
    cyclicArray.push(cyclicArray)
    expect(() => app.canonicalJson(cyclicArray)).toThrow(/cyclic/u)
  })

  it('computes known SHA-256 vectors and matches Node for UTF-8 edge cases', () => {
    expect(app.sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(app.sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    const multiBlock = 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'
    expect(app.sha256Hex(multiBlock)).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1')
    const long = 'a'.repeat(1000)
    expect(app.sha256Hex(long)).toBe(createHash('sha256').update(long, 'utf8').digest('hex'))
    for (const sample of ['héllo', '🌍 workspace', '混合日本語', 'a\u0000b', '\u1234'.repeat(40)]) {
      expect(app.sha256Hex(sample)).toBe(createHash('sha256').update(sample, 'utf8').digest('hex'))
    }
    const loneHigh = '\ud800x'
    const loneLow = '\udc00y'
    expect(app.sha256Hex(loneHigh)).toBe(createHash('sha256').update(Buffer.from(loneHigh, 'utf8')).digest('hex'))
    expect(app.sha256Hex(loneLow)).toBe(createHash('sha256').update(Buffer.from(loneLow, 'utf8')).digest('hex'))
  })
})

/* -------------------------------------------------------------------------- */
/* 4. Plans, digests, stamps and confirmation bindings                        */
/* -------------------------------------------------------------------------- */

const originRef: OriginRef = {
  session: asId('session-1'),
  epoch: asId('epoch-1'),
  hostRun: asId('host-run-1'),
}

function richVersion(): Stamp {
  return {
    ...cloneStamp(MEMORY_STAMP),
    incarnations: [asId('incarnation-1'), asId('incarnation-2')],
  }
}

function baseDraft(overrides: Partial<PlanDraftInput> = {}): PlanDraftInput {
  return {
    planId: asId('plan-1'),
    operation: 'add',
    actor: asId('actor-1'),
    origin: { ...originRef },
    key: { ...MEMORY_KEY },
    beforeAccess: 'inherit',
    afterAccess: 'read-write',
    anchor: asHash('1'.repeat(64)),
    version: richVersion(),
    selectionBoundary: asHash('2'.repeat(64)),
    consequences: ['consequence-a', 'consequence-b'],
    summary: ['summary-a'],
    ...overrides,
  }
}

const basePlan = (): Plan => ({
  id: asId('plan-1'),
  digest: asHash('3'.repeat(64)),
  version: richVersion(),
  summary: ['summary-a'],
})

const baseProfile = (): Profile => memoryProfile()

type BindingInput = {
  plan: Plan
  profile: Profile
  generation: U64
  operation: Change['kind']
  target?: Opaque
  expiresAt: string
  nonce: Id
}

type Submission = {
  binding: ConfirmationBinding
  plan: Plan
  profile: Profile
  store: StoreId
  generation: U64
  operation: 'add'
  target?: Opaque
  now: string
  consumed: boolean
}

function baseBindingInput(): BindingInput {
  return {
    plan: basePlan(),
    profile: baseProfile(),
    generation: asU64('1'),
    operation: 'add',
    target: asOpaque('candidate-1'),
    expiresAt: '2026-01-01T00:01:00.000Z',
    nonce: asId('nonce-1'),
  }
}

describe('canonical plan payload and digest', () => {
  it('normalizes defaults, copies arrays and versions, and ignores summary', () => {
    const input = baseDraft()
    const canonical = app.canonicalPlanPayload(input)
    expect(canonical).toEqual({
      domain: 'multi-root-workspace.plan.v1',
      planId: input.planId,
      operation: input.operation,
      actor: input.actor,
      origin: { session: originRef.session, epoch: originRef.epoch, hostRun: originRef.hostRun },
      key: { store: MEMORY_KEY.store, primarySpelling: MEMORY_KEY.primarySpelling },
      beforeAccess: 'inherit',
      afterAccess: 'read-write',
      anchor: asHash('1'.repeat(64)),
      version: input.version,
      selectionBoundary: asHash('2'.repeat(64)),
      consequences: ['consequence-a', 'consequence-b'],
    })
    expect(canonical.version).not.toBe(input.version)
    expect(canonical.version.incarnations).not.toBe(input.version.incarnations)
    expect(canonical.origin).not.toBe(input.origin)
    expect(canonical.consequences).not.toBe(input.consequences)

    const minimal = baseDraft({
      beforeAccess: undefined,
      afterAccess: null,
      anchor: undefined,
      selectionBoundary: undefined,
      consequences: undefined,
    })
    delete (minimal as Partial<PlanDraftInput>).beforeAccess
    delete (minimal as Partial<PlanDraftInput>).anchor
    delete (minimal as Partial<PlanDraftInput>).selectionBoundary
    delete (minimal as Partial<PlanDraftInput>).consequences
    const minimalCanonical = app.canonicalPlanPayload(minimal)
    expect(minimalCanonical).toEqual({
      ...canonical,
      beforeAccess: null,
      afterAccess: null,
      anchor: null,
      selectionBoundary: null,
      consequences: [],
    })
    const { summary: _summary, ...withoutSummary } = input
    void _summary
    expect(app.canonicalPlanPayload(withoutSummary)).toEqual(canonical)
    expect(app.computePlanDigest(withoutSummary)).toBe(app.computePlanDigest(input))
  })

  it('changes the digest when any canonical field changes', () => {
    const base = baseDraft()
    const baseline = app.computePlanDigest(base)
    expect(baseline).toMatch(/^[0-9a-f]{64}$/u)
    const customDraft = (): PlanDraftInput => ({
      ...base,
      origin: { ...base.origin },
      key: { ...base.key },
      version: { ...base.version, incarnations: [...base.version.incarnations] },
      consequences: [...(base.consequences ?? [])],
      summary: [...base.summary],
    })
    const mutations: Array<(draft: PlanDraftInput) => void> = [
      draft => { draft.planId = asId('plan-2') },
      draft => { draft.operation = 'remove' },
      draft => { draft.actor = asId('actor-2') },
      draft => { draft.origin.session = asId('session-2') },
      draft => { draft.origin.epoch = asId('epoch-2') },
      draft => { draft.origin.hostRun = asId('host-run-2') },
      draft => { draft.key = { store: draft.key.store, primarySpelling: '/workspace/other' } },
      draft => { draft.key = { store: asStoreId('store-2'), primarySpelling: draft.key.primarySpelling } },
      draft => { draft.beforeAccess = 'read-only' },
      draft => { draft.afterAccess = 'inherit' },
      draft => { draft.anchor = asHash('4'.repeat(64)) },
      draft => { draft.selectionBoundary = asHash('5'.repeat(64)) },
      draft => { draft.version.hostRun = asId('host-run-other') },
      draft => { draft.version.composition = asHash('6'.repeat(64)) },
      draft => { draft.version.compositionEpoch = asU64('1') },
      draft => { draft.version.capabilityEpoch = asU64('1') },
      draft => { draft.version.registration = asU64('2') },
      draft => { draft.version.gen = asU64('2') },
      draft => { draft.version.rev = asU64('1') },
      draft => { draft.version.incarnations = [asId('incarnation-2'), asId('incarnation-1')] },
      draft => { draft.consequences = ['consequence-a'] },
    ]
    const seen = new Set<string>([baseline])
    for (const mutate of mutations) {
      const draft = customDraft()
      mutate(draft)
      const digest = app.computePlanDigest(draft)
      expect(digest).not.toBe(baseline)
      seen.add(digest)
    }
    expect(seen.size).toBe(mutations.length + 1)
    // Summary is not part of the canonical payload.
    const summaryChanged = customDraft()
    summaryChanged.summary = ['different']
    expect(app.computePlanDigest(summaryChanged)).toBe(baseline)
  })

  it('builds and verifies plan drafts', () => {
    const input = baseDraft()
    const draft = unwrap(app.buildPlanDraft(input))
    expect(draft.plan.id).toBe(input.planId)
    expect(draft.plan.digest).toBe(app.computePlanDigest(input))
    expect(draft.plan.version).toEqual(input.version)
    expect(draft.plan.version).not.toBe(input.version)
    expect(draft.plan.version.incarnations).not.toBe(input.version.incarnations)
    expect(draft.plan.summary).toEqual(['summary-a'])
    expect(draft.plan.summary).not.toBe(input.summary)
    expect(draft.canonical).toEqual(app.canonicalPlanPayload(input))
    expect(app.verifyPlanDigest(draft.plan, draft.canonical)).toBe(true)
    expect(app.verifyPlanDigest({ ...draft.plan, digest: asHash('9'.repeat(64)) }, draft.canonical)).toBe(false)
    expect(app.verifyPlanDigest({ ...draft.plan, id: asId('other') }, draft.canonical)).toBe(false)

    const minimal = baseDraft({
      beforeAccess: undefined,
      afterAccess: undefined,
      anchor: undefined,
      selectionBoundary: undefined,
      consequences: undefined,
    })
    delete (minimal as Partial<PlanDraftInput>).beforeAccess
    delete (minimal as Partial<PlanDraftInput>).afterAccess
    delete (minimal as Partial<PlanDraftInput>).anchor
    delete (minimal as Partial<PlanDraftInput>).selectionBoundary
    delete (minimal as Partial<PlanDraftInput>).consequences
    expect(unwrap(app.buildPlanDraft(minimal)).canonical.consequences).toEqual([])
  })

  it('rejects malformed plan drafts with capability-invalid', () => {
    const cases: Array<(draft: Record<string, unknown>) => void> = [
      draft => { draft.planId = '' },
      draft => { draft.actor = '' },
      draft => { draft.operation = 'bogus' },
      draft => { draft.origin = null },
      draft => { draft.origin.session = '' },
      draft => { draft.origin.epoch = '' },
      draft => { draft.origin.hostRun = '' },
      draft => { draft.key = null },
      draft => { draft.key.store = '' },
      draft => { draft.key.primarySpelling = '' },
      draft => { draft.version = null },
      draft => { draft.version.hostRun = '' },
      draft => { draft.version.composition = '' },
      draft => { draft.version.compositionEpoch = '01' },
      draft => { draft.version.capabilityEpoch = 'x' },
      draft => { draft.version.registration = 1 },
      draft => { draft.version.gen = '-1' },
      draft => { draft.version.rev = '' },
      draft => { draft.version.incarnations = 'none' },
      draft => { draft.version.incarnations = ['ok', ''] },
      draft => { draft.beforeAccess = 'write' },
      draft => { draft.afterAccess = 'write' },
      draft => { draft.anchor = '' },
      draft => { draft.anchor = 42 },
      draft => { draft.selectionBoundary = '' },
      draft => { draft.consequences = 'nope' },
      draft => { draft.consequences = ['ok', 42] },
      draft => { draft.summary = [] },
      draft => { draft.summary = 'summary' },
      draft => { draft.summary = ['ok', ''] },
      draft => { draft.summary = ['ok', 42] },
    ]
    for (const mutate of cases) {
      const draft = baseDraft()
      mutate(draft)
      expectFailure(app.buildPlanDraft(draft), 'capability-invalid')
    }
    expectFailure(app.buildPlanDraft(null as never), 'capability-invalid')
    expectFailure(app.buildPlanDraft([] as never), 'capability-invalid')
    expectFailure(app.buildPlanDraft(42 as never), 'capability-invalid')
  })

  it('compares stamps exactly, including incarnation order', () => {
    const a = richVersion()
    expect(app.sameStamp(a, cloneStamp(a))).toBe(true)
    const mutations: Array<(stamp: Stamp) => void> = [
      stamp => { stamp.hostRun = asId('x') },
      stamp => { stamp.composition = asHash('7'.repeat(64)) },
      stamp => { stamp.compositionEpoch = asU64('9') },
      stamp => { stamp.capabilityEpoch = asU64('9') },
      stamp => { stamp.registration = asU64('9') },
      stamp => { stamp.gen = asU64('9') },
      stamp => { stamp.rev = asU64('9') },
      stamp => { stamp.incarnations = [asId('incarnation-2'), asId('incarnation-1')] },
      stamp => { stamp.incarnations = [asId('incarnation-1')] },
    ]
    for (const mutate of mutations) {
      const b = cloneStamp(a)
      mutate(b)
      expect(app.sameStamp(a, b)).toBe(false)
    }
  })
})

describe('confirmation binding and submission', () => {
  it('creates bindings with optional targets', () => {
    const binding = unwrap(app.createConfirmationBinding(baseBindingInput()))
    expect(binding).toEqual({
      planId: asId('plan-1'),
      planDigest: asHash('3'.repeat(64)),
      profile: MEMORY_PROFILE_ID,
      store: baseProfile().store,
      generation: asU64('1'),
      operation: 'add',
      target: asOpaque('candidate-1'),
      expiresAt: '2026-01-01T00:01:00.000Z',
      nonce: asId('nonce-1'),
    })
    const input = baseBindingInput()
    delete (input as Partial<BindingInput>).target
    const noTarget = unwrap(app.createConfirmationBinding(input))
    expect('target' in noTarget).toBe(false)
  })

  it('rejects invalid binding inputs', () => {
    const mutations: Array<(input: Record<string, unknown>) => void> = [
      input => { input.expiresAt = 'not-a-date' },
      input => { input.expiresAt = '' },
      input => { input.expiresAt = 123 },
      input => { input.nonce = '' },
      input => { input.nonce = 5 },
      input => { input.plan = null },
      input => { input.plan.id = '' },
      input => { input.plan.digest = '' },
      input => { input.profile = null },
      input => { input.profile.id = '' },
      input => { input.profile.store = '' },
      input => { input.generation = '' },
      input => { input.operation = 'bogus' },
      input => { input.target = '' },
    ]
    for (const mutate of mutations) {
      const input = baseBindingInput()
      mutate(input)
      const result = app.createConfirmationBinding(input)
      expectFailure(result, 'capability-invalid')
    }
    expectFailure(app.createConfirmationBinding(null as never), 'capability-invalid')
    expectFailure(app.createConfirmationBinding(42 as never), 'capability-invalid')
  })

  function submissionFor(binding: ConfirmationBinding = unwrap(app.createConfirmationBinding(baseBindingInput()))): Submission {
    return {
      binding,
      plan: basePlan(),
      profile: baseProfile(),
      store: baseProfile().store,
      generation: asU64('1'),
      operation: 'add' as const,
      target: asOpaque('candidate-1'),
      now: '2026-01-01T00:00:30.000Z',
      consumed: false,
    }
  }

  it('accepts a matching, unexpired, unconsumed confirmation', () => {
    const submission = submissionFor()
    expect(app.validateConfirmationSubmission(submission)).toEqual({ ok: true, value: 'ready' })
    const noTargetInput = baseBindingInput()
    delete (noTargetInput as Partial<BindingInput>).target
    const noTargetBinding = unwrap(app.createConfirmationBinding(noTargetInput))
    const noTargetSubmission = submissionFor(noTargetBinding)
    delete (noTargetSubmission as Partial<Submission>).target
    expect(app.validateConfirmationSubmission(noTargetSubmission)).toEqual({ ok: true, value: 'ready' })
    // Expiry is exclusive at now === expiresAt.
    expectFailure(app.validateConfirmationSubmission({
      ...submission,
      now: '2026-01-01T00:01:00.000Z',
    }), 'plan-expired')
    expectFailure(app.validateConfirmationSubmission({
      ...submission,
      now: '2026-01-01T00:02:00.000Z',
    }), 'plan-expired')
  })

  it('applies refusal ordering and scope checks', () => {
    const binding = unwrap(app.createConfirmationBinding(baseBindingInput()))
    const base = submissionFor(binding)

    const used = expectFailure(app.validateConfirmationSubmission({
      ...base,
      consumed: true,
      now: '2030-01-01T00:00:00.000Z',
      target: asOpaque('other'),
    }), 'capability-used')
    expect(used.message).toContain(binding.planDigest)

    expectFailure(app.validateConfirmationSubmission({ ...base, now: 'bad' }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, binding: { ...binding, expiresAt: 'bad' } }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, binding: { ...binding, planId: '' } }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, binding: { ...binding, operation: 'bogus' as never } }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, binding: { ...binding, nonce: '' } }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, binding: { ...binding, target: '' } }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, binding: null as never }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, plan: { ...base.plan, id: '' } }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, profile: { ...base.profile, id: '' } }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, store: asStoreId('') }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, generation: asU64('') }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, operation: 'bogus' as never }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, target: asOpaque('') }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission({ ...base, consumed: 'yes' as never }), 'capability-invalid')
    expectFailure(app.validateConfirmationSubmission(null as never), 'capability-invalid')

    expectFailure(app.validateConfirmationSubmission({
      ...base,
      plan: { ...base.plan, id: asId('plan-2') },
      consumed: false,
    }), 'capability-mismatch')
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      plan: { ...base.plan, digest: asHash('8'.repeat(64)) },
    }), 'plan-mismatch')
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      profile: { ...base.profile, id: asId('profile-2') },
    }), 'capability-scope-mismatch')
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      store: asStoreId('store-2'),
    }), 'capability-scope-mismatch')
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      profile: { ...base.profile, store: asStoreId('store-2') },
    }), 'capability-scope-mismatch')
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      generation: asU64('2'),
    }), 'capability-scope-mismatch')
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      operation: 'remove',
    }), 'capability-scope-mismatch')
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      target: asOpaque('other'),
    }), 'capability-scope-mismatch')
    const noTargetBinding = { ...binding }
    delete (noTargetBinding as Partial<typeof binding>).target
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      binding: noTargetBinding,
      target: asOpaque('candidate-1'),
    }), 'capability-scope-mismatch')
    // Scope mismatch takes precedence over expiry.
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      now: '2030-01-01T00:00:00.000Z',
      profile: { ...base.profile, id: asId('profile-2') },
    }), 'capability-scope-mismatch')
  })
})

/* -------------------------------------------------------------------------- */
/* 5. Commands, edits and change translation                                  */
/* -------------------------------------------------------------------------- */

describe('root commands and edits', () => {
  const memberA = asId('member-a')
  const memberB = asId('member-b')
  const candidate = asOpaque('candidate-1')
  const selection = asOpaque('selection-1')

  it('builds each root command', () => {
    expect(app.addRootCommand(candidate, 'read-only')).toEqual({ kind: 'add', candidate, access: 'read-only' })
    expect(app.removeRootCommand(memberA)).toEqual({ kind: 'remove', member: memberA })
    expect(app.revokeRootCommand(memberA)).toEqual({ kind: 'revoke', member: memberA })
    expect(app.setRootAccessCommand(memberA, 'read-write')).toEqual({ kind: 'access', member: memberA, access: 'read-write' })
    expect(app.setRootAliasCommand(memberA, 'Docs')).toEqual({
      kind: 'edit',
      edit: { kind: 'alias', member: memberA, alias: 'Docs' },
    })
    expect(app.setRootAliasIdCommand(memberA, 'docs')).toEqual({
      kind: 'edit',
      edit: { kind: 'alias-id', member: memberA, aliasId: 'docs' },
    })
    expect(app.setRootSkillsCommand(memberA, true)).toEqual({
      kind: 'edit',
      edit: { kind: 'skills', member: memberA, skillsEnabled: true },
    })
    expect(app.reorderRootCommand(memberA, memberB)).toEqual({
      kind: 'edit',
      edit: { kind: 'order', member: memberA, before: memberB },
    })
    expect(app.reorderRootCommand(memberA, null)).toEqual({
      kind: 'edit',
      edit: { kind: 'order', member: memberA, before: null },
    })
    expect(app.restoreRootsCommand(selection)).toEqual({ kind: 'restore', selection })
  })

  it('validates and normalizes edits', () => {
    expect(app.validateRootEdit({ kind: 'alias', member: memberA, alias: '  Docs  ' }))
      .toEqual({ ok: true, value: { kind: 'alias', member: memberA, alias: 'Docs' } })
    expect(app.validateRootEdit({ kind: 'alias', member: memberA, alias: '   ' }))
      .toEqual({ ok: true, value: { kind: 'alias', member: memberA, alias: '' } })
    expect(app.validateRootEdit({ kind: 'alias-id', member: memberA, aliasId: 'docs' }))
      .toEqual({ ok: true, value: { kind: 'alias-id', member: memberA, aliasId: 'docs' } })
    expect(app.validateRootEdit({ kind: 'skills', member: memberA, skillsEnabled: false }))
      .toEqual({ ok: true, value: { kind: 'skills', member: memberA, skillsEnabled: false } })
    expect(app.validateRootEdit({ kind: 'order', member: memberA, before: null }))
      .toEqual({ ok: true, value: { kind: 'order', member: memberA, before: null } })
    expect(app.validateRootEdit({ kind: 'order', member: memberA, before: memberB }))
      .toEqual({ ok: true, value: { kind: 'order', member: memberA, before: memberB } })

    expectFailure(app.validateRootEdit({ kind: 'alias', member: memberA, alias: 'bad\u0001' }), 'invalid-alias')
    expectFailure(app.validateRootEdit({ kind: 'alias-id', member: memberA, aliasId: 'Bad' }), 'invalid-alias-id')
    expectFailure(app.validateRootEdit({ kind: 'alias-id', member: memberA, aliasId: 'taken' }, { takenAliasIds: ['taken'] }), 'invalid-alias-id')
    expectFailure(app.validateRootEdit({ kind: 'skills', member: memberA, skillsEnabled: 'yes' as never }), 'invalid-ref')
    expectFailure(app.validateRootEdit({ kind: 'order', member: memberA, before: memberA }), 'invalid-ref')
    expectFailure(app.validateRootEdit({ kind: 'order', member: memberA, before: '' as never }), 'invalid-ref')
    expectFailure(app.validateRootEdit({ kind: 'order', member: memberA, before: 5 as never }), 'invalid-ref')
    expectFailure(app.validateRootEdit({ kind: 'alias', member: '' as never, alias: 'x' }), 'invalid-ref')
    expectFailure(app.validateRootEdit({ kind: 'alias', member: '\ud800' as never, alias: 'x' }), 'invalid-ref')
    expectFailure(app.validateRootEdit({ kind: 'unknown', member: asId('m'), x: 1 } as never), 'invalid-ref')
    expectFailure(app.validateRootEdit({ kind: 'unknown' } as never), 'invalid-ref')
    expectFailure(app.validateRootEdit(null as never), 'invalid-ref')
    expectFailure(app.validateRootEdit([] as never), 'invalid-ref')
  })

  it('validates each root command shape', () => {
    expect(app.validateRootCommand(app.addRootCommand(candidate, 'inherit')))
      .toEqual({ ok: true, value: { kind: 'add', candidate, access: 'inherit' } })
    expect(app.validateRootCommand(app.removeRootCommand(memberA)))
      .toEqual({ ok: true, value: { kind: 'remove', member: memberA } })
    expect(app.validateRootCommand(app.revokeRootCommand(memberA)))
      .toEqual({ ok: true, value: { kind: 'revoke', member: memberA } })
    expect(app.validateRootCommand(app.setRootAccessCommand(memberA, 'read-only')))
      .toEqual({ ok: true, value: { kind: 'access', member: memberA, access: 'read-only' } })
    expect(app.validateRootCommand(app.setRootAliasCommand(memberA, '  Docs  ')))
      .toEqual({ ok: true, value: { kind: 'edit', edit: { kind: 'alias', member: memberA, alias: 'Docs' } } })
    expect(app.validateRootCommand(
      app.setRootAliasIdCommand(memberA, 'taken'),
      { takenAliasIds: ['taken'] },
    ).ok).toBe(false)
    expect(app.validateRootCommand(app.restoreRootsCommand(selection)))
      .toEqual({ ok: true, value: { kind: 'restore', selection } })

    expectFailure(app.validateRootCommand(null as never), 'invalid-ref')
    expectFailure(app.validateRootCommand({ kind: 'bogus' } as never), 'invalid-ref')
    expectFailure(app.validateRootCommand({ kind: 'add', candidate: '', access: 'inherit' } as never), 'invalid-ref')
    expectFailure(app.validateRootCommand({ kind: 'add', candidate: 5, access: 'inherit' } as never), 'invalid-ref')
    expectFailure(app.validateRootCommand({ kind: 'add', candidate, access: 'write' } as never), 'invalid-access')
    expectFailure(app.validateRootCommand(app.removeRootCommand('' as Id)), 'invalid-ref')
    expectFailure(app.validateRootCommand(app.revokeRootCommand('' as Id)), 'invalid-ref')
    expectFailure(app.validateRootCommand({ kind: 'access', member: '', access: 'inherit' } as never), 'invalid-ref')
    expectFailure(app.validateRootCommand({ kind: 'access', member: memberA, access: 'write' } as never), 'invalid-access')
    expectFailure(app.validateRootCommand({ kind: 'edit', edit: { kind: 'skills', member: memberA, skillsEnabled: 'no' } } as never), 'invalid-ref')
    expectFailure(app.validateRootCommand({ kind: 'restore', selection: '' } as never), 'invalid-ref')
  })

  it('maps commands to frozen changes and requires edit references', () => {
    expect(app.commandToChange(app.addRootCommand(candidate, 'read-write'), originRef))
      .toEqual({ ok: true, value: { kind: 'add', candidate, access: 'read-write', origin: originRef } })
    expect(app.commandToChange(app.removeRootCommand(memberA), originRef))
      .toEqual({ ok: true, value: { kind: 'remove', member: memberA, origin: originRef } })
    expect(app.commandToChange(app.revokeRootCommand(memberA), originRef))
      .toEqual({ ok: true, value: { kind: 'revoke', member: memberA, origin: originRef } })
    expect(app.commandToChange(app.setRootAccessCommand(memberA, 'read-only'), originRef))
      .toEqual({ ok: true, value: { kind: 'access', member: memberA, access: 'read-only', origin: originRef } })
    expect(app.commandToChange(app.restoreRootsCommand(selection), originRef))
      .toEqual({ ok: true, value: { kind: 'restore', selection } })

    const references = app.commandToChange(app.setRootAliasCommand(memberA, '  Docs '), originRef)
    expectFailure(references, 'capability-invalid')

    const port = { bindEdit: vi.fn((edit: RootEdit) => asOpaque(`edit:${edit.kind}`)) }
    const mapped = unwrap(app.commandToChange(app.setRootAliasCommand(memberA, '  Docs '), originRef, port))
    expect(port.bindEdit).toHaveBeenCalledWith({ kind: 'alias', member: memberA, alias: 'Docs' })
    expect(mapped).toEqual({
      kind: 'alias',
      edit: asOpaque('edit:alias'),
      origin: originRef,
    })
    expectFailure(app.commandToChange(addRootCommandSafe('', 'inherit'), originRef), 'invalid-ref')
    // Ensure invalid commands never reach the edit reference port.
    port.bindEdit.mockClear()
    expectFailure(app.commandToChange(app.setRootAliasIdCommand('' as Id, 'docs'), originRef, port), 'invalid-ref')
    expect(port.bindEdit).not.toHaveBeenCalled()
  })
})

// Helper used only to construct a malformed command for runtime validation.
function addRootCommandSafe(candidate: string, access: 'inherit'): RootCommand {
  return { kind: 'add', candidate: candidate as Opaque, access }
}

/* -------------------------------------------------------------------------- */
/* 6. Use cases with memory ports                                             */
/* -------------------------------------------------------------------------- */

const VALID_VIEW: View = { key: MEMORY_KEY, version: MEMORY_STAMP, rows: [] }

function spyDeps(appInstance: MemoryApplication) {
  const host: HostContext = {
    profile: vi.fn((run: Opaque) => appInstance.host.profile(run)),
    origin: vi.fn((live: Opaque, sessionId: Id) => appInstance.host.origin(live, sessionId)),
    invocation: vi.fn((dispatch: Opaque, origin: Origin) => appInstance.host.invocation(dispatch, origin)),
  }
  const leases: AuthorityLease = {
    acquire: vi.fn((profile: Profile, budget: Budget) => appInstance.leases.acquire(profile, budget)),
  }
  const storage: RegistryStorage = {
    recover: vi.fn((lease: Lease, budget: Budget) => appInstance.storage.recover(lease, budget)),
    read: vi.fn((key: WorkspaceKey, lease: Lease) => appInstance.storage.read(key, lease)),
    commit: vi.fn((lease: Lease, gen: U64, request: Id, plan: Plan, proof: Opaque) =>
      appInstance.storage.commit(lease, gen, request, plan, proof)),
    receipt: vi.fn((lease: Lease, actor: Id, request: Id) => appInstance.storage.receipt(lease, actor, request)),
    dispose: vi.fn(() => Promise.resolve()),
  }
  const confirmation: Confirmation = {
    propose: vi.fn((change: Change, budget: Budget) => appInstance.confirmation.propose(change, budget)),
    approve: vi.fn((plan: Id, interaction: Opaque, budget: Budget) =>
      appInstance.confirmation.approve(plan, interaction, budget)),
    submit: vi.fn((plan: Id, token: Opaque, request: Id, budget: Budget) =>
      appInstance.confirmation.submit(plan, token, request, budget)),
  }
  return {
    deps: {
      host,
      storage,
      leases,
      confirmation,
      references: appInstance.references,
    } as app.RootManagementDependencies,
    host,
    leases,
    storage,
    confirmation,
  }
}

describe('root management use cases', () => {
  it('lists roots, resolves origin and disposes the lease on success', async () => {
    const appInstance = createMemoryApplication()
    const seeded = appInstance.state.seedRoot(appInstance.key, {
      canonical: '/workspace/extra',
      access: 'read-write',
      alias: 'Extra',
    })
    const spies = spyDeps(appInstance)
    const result = unwrap(await app.listRoots(spies.deps, appInstance.session()))
    expect(result.key).toEqual(MEMORY_KEY)
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0]).toMatchObject({ id: seeded.id, alias: 'Extra', access: 'read-write', state: 'available' })
    expect(spies.host.profile).toHaveBeenCalledWith(appInstance.host.run)
    expect(spies.host.origin).toHaveBeenCalledWith(appInstance.host.live, appInstance.host.sessionId)
    expect(spies.leases.acquire).toHaveBeenCalledTimes(1)
    const lease = appInstance.leases.current
    expect(lease?.isHeld).toBe(false)
    expect(lease?.disposeCalls).toBe(1)
    // A second call acquires a fresh lease after the first was released.
    unwrap(await app.listRoots(spies.deps, appInstance.session()))
    expect(spies.leases.acquire).toHaveBeenCalledTimes(2)
    expect(lease?.isHeld).toBe(false)
  })

  it('returns host profile, origin and lease failures without leaking leases', async () => {
    const appInstance = createMemoryApplication()
    const spies = spyDeps(appInstance)
    spies.host.profile.mockReturnValueOnce(ports.fail('profile-missing', 'no profile'))
    expectFailure(await app.listRoots(spies.deps, appInstance.session()), 'profile-missing')
    expect(spies.host.origin).not.toHaveBeenCalled()
    expect(spies.leases.acquire).not.toHaveBeenCalled()

    spies.host.origin.mockReturnValueOnce(ports.fail('session-stale', 'stale'))
    expectFailure(await app.listRoots(spies.deps, appInstance.session()), 'session-stale')
    expect(spies.leases.acquire).not.toHaveBeenCalled()

    spies.leases.acquire.mockReturnValueOnce(Promise.resolve(ports.fail('registry-contended', 'busy')))
    expectFailure(await app.listRoots(spies.deps, appInstance.session()), 'registry-contended')
    expect(spies.storage.read).not.toHaveBeenCalled()

    appInstance.disposeSession()
    expectFailure(await app.listRoots(spies.deps, appInstance.session()), 'session-stale')
  })

  it('cancels before each step and after acquiring a lease', async () => {
    const appInstance = createMemoryApplication()
    const spies = spyDeps(appInstance)
    const initial = deferredBudget()
    initial.controller.abort()
    expectFailure(await app.listRoots(spies.deps, { ...appInstance.session(), budget: initial.budget }), 'cancelled')
    expect(spies.host.profile).not.toHaveBeenCalled()

    const afterProfile = deferredBudget()
    spies.host.profile.mockImplementationOnce(run => {
      const result = appInstance.host.profile(run)
      afterProfile.controller.abort()
      return result
    })
    expectFailure(await app.listRoots(spies.deps, { ...appInstance.session(), budget: afterProfile.budget }), 'cancelled')
    expect(spies.host.origin).not.toHaveBeenCalled()

    const afterOrigin = deferredBudget()
    spies.host.profile.mockImplementation(run => appInstance.host.profile(run))
    spies.host.origin.mockImplementationOnce((live, sessionId) => {
      const result = appInstance.host.origin(live, sessionId)
      afterOrigin.controller.abort()
      return result
    })
    expectFailure(await app.listRoots(spies.deps, { ...appInstance.session(), budget: afterOrigin.budget }), 'cancelled')
    expect(spies.leases.acquire).not.toHaveBeenCalled()

    const afterAcquire = deferredBudget()
    const realLease = new (class {
      readonly store = appInstance.profile.store
      held = true
      async dispose(): Promise<void> { this.held = false }
      assertHeld(): Result<true> { return this.held ? ports.ok(true) : ports.fail('lease-lost', 'lost') }
    })()
    spies.host.origin.mockImplementation((live, sessionId) => appInstance.host.origin(live, sessionId))
    spies.leases.acquire.mockImplementationOnce(async () => {
      afterAcquire.controller.abort()
      return ports.ok(realLease)
    })
    expectFailure(await app.listRoots(spies.deps, { ...appInstance.session(), budget: afterAcquire.budget }), 'cancelled')
    expect(realLease.held).toBe(false)
    expect(spies.storage.read).not.toHaveBeenCalled()
  })

  it('disposes leases on storage failures and propagates dispose errors appropriately', async () => {
    const appInstance = createMemoryApplication()
    const spies = spyDeps(appInstance)

    const storageDenial = ports.fail<View>('storage-failed', 'cannot read')
    spies.storage.read.mockReturnValueOnce(storageDenial)
    const failed = await app.listRoots(spies.deps, appInstance.session())
    expectFailure(failed, 'storage-failed')
    expect(appInstance.leases.current?.isHeld).toBe(false)

    // A failing body still releases the lease and keeps the primary error.
    const leaseThrowBody = {
      store: appInstance.profile.store,
      dispose: vi.fn(async () => { throw new Error('dispose-failed') }),
      assertHeld: vi.fn(() => ports.ok(true)),
    }
    spies.leases.acquire.mockImplementationOnce(async () => ports.ok(leaseThrowBody))
    spies.storage.read.mockImplementationOnce(() => { throw new Error('body-failed') })
    await expect(app.listRoots(spies.deps, appInstance.session())).rejects.toThrow('body-failed')
    expect(leaseThrowBody.dispose).toHaveBeenCalledTimes(1)

    // A failure result is returned even when dispose fails.
    spies.leases.acquire.mockImplementationOnce(async () => ports.ok(leaseThrowBody))
    spies.storage.read.mockReturnValueOnce(ports.fail('storage-failed', 'cannot read'))
    expectFailure(await app.listRoots(spies.deps, appInstance.session()), 'storage-failed')

    // A successful result propagates a dispose failure.
    spies.leases.acquire.mockImplementationOnce(async () => ports.ok(leaseThrowBody))
    spies.storage.read.mockReturnValueOnce(ports.ok(VALID_VIEW))
    await expect(app.listRoots(spies.deps, appInstance.session())).rejects.toThrow('dispose-failed')
  })

  it('gets receipts, propagates failures and disposes leases', async () => {
    const appInstance = createMemoryApplication()
    const spies = spyDeps(appInstance)
    const request = asId('request-1')
    const seeded = appInstance.state.seedRoot(appInstance.key, { canonical: '/workspace/extra' })
    const proposed = unwrap(await app.proposeRootCommand(spies.deps, {
      ...appInstance.session(),
      command: app.setRootAccessCommand(seeded.id, 'read-only'),
    }))
    const token = unwrap(await app.approveRootPlan(spies.deps, {
      planId: proposed.id,
      interaction: appInstance.interaction(proposed.id),
      budget: appInstance.budget,
    }))
    const receipt = unwrap(await app.submitRootPlan(spies.deps, {
      planId: proposed.id,
      token,
      request,
      budget: appInstance.budget,
    }))
    const fetched = await app.getRootReceipt(spies.deps, { ...appInstance.session(), request })
    expect(fetched).toEqual({ ok: true, value: receipt })
    expect(appInstance.leases.current?.isHeld).toBe(false)

    const missingRequest = asId('request-2')
    expect(await app.getRootReceipt(spies.deps, { ...appInstance.session(), request: missingRequest }))
      .toEqual({ ok: true, value: null })

    const initial = deferredBudget()
    initial.controller.abort()
    expectFailure(await app.getRootReceipt(spies.deps, {
      ...appInstance.session(),
      request,
      budget: initial.budget,
    }), 'cancelled')

    spies.host.profile.mockReturnValueOnce(ports.fail('profile-missing', 'no profile'))
    expectFailure(await app.getRootReceipt(spies.deps, { ...appInstance.session(), request }), 'profile-missing')

    spies.host.origin.mockReturnValueOnce(ports.fail('session-stale', 'stale'))
    expectFailure(await app.getRootReceipt(spies.deps, { ...appInstance.session(), request }), 'session-stale')

    spies.leases.acquire.mockReturnValueOnce(Promise.resolve(ports.fail('registry-contended', 'busy')))
    expectFailure(await app.getRootReceipt(spies.deps, { ...appInstance.session(), request }), 'registry-contended')

    spies.storage.receipt.mockReturnValueOnce(ports.fail('storage-failed', 'nope'))
    expectFailure(await app.getRootReceipt(spies.deps, { ...appInstance.session(), request }), 'storage-failed')
    expect(appInstance.leases.current?.isHeld).toBe(false)

    const afterOrigin = deferredBudget()
    spies.host.profile.mockImplementation(run => appInstance.host.profile(run))
    spies.host.origin.mockImplementationOnce((live, sessionId) => {
      const result = appInstance.host.origin(live, sessionId)
      afterOrigin.controller.abort()
      return result
    })
    expectFailure(await app.getRootReceipt(spies.deps, {
      ...appInstance.session(),
      request,
      budget: afterOrigin.budget,
    }), 'cancelled')
  })

  it('proposes, approves and submits plans through the confirmation port', async () => {
    const appInstance = createMemoryApplication()
    const spies = spyDeps(appInstance)
    const candidate = appInstance.candidate('/workspace/added')
    const proposed = await app.proposeRootCommand(spies.deps, {
      ...appInstance.session(),
      command: app.addRootCommand(candidate, 'read-write'),
    })
    const plan = unwrap(proposed)
    expect(plan.summary).toEqual(['add additional root'])
    expect(plan.version).toEqual(MEMORY_STAMP)
    expect(appInstance.confirmation.plans.has(plan.id)).toBe(true)
    expect(spies.confirmation.propose).toHaveBeenCalledTimes(1)

    const interaction = appInstance.interaction(plan.id)
    const token = unwrap(await app.approveRootPlan(spies.deps, {
      planId: plan.id,
      interaction,
      budget: appInstance.budget,
    }))
    expect(typeof token).toBe('string')
    expect(spies.confirmation.approve).toHaveBeenCalledTimes(1)

    const request = asId('request-flow')
    const receipt = unwrap(await app.submitRootPlan(spies.deps, {
      planId: plan.id,
      token,
      request,
      budget: appInstance.budget,
    }))
    expect(receipt.request).toBe(request)
    expect(receipt.digest).toBe(plan.digest)
    expect(spies.confirmation.submit).toHaveBeenCalledTimes(1)
  })

  it('fails propose for cancelled budgets, invalid commands, missing references and port errors', async () => {
    const appInstance = createMemoryApplication()
    const spies = spyDeps(appInstance)
    const initial = deferredBudget()
    initial.controller.abort()
    expectFailure(await app.proposeRootCommand(spies.deps, {
      ...appInstance.session(),
      command: app.addRootCommand(appInstance.candidate('/workspace/added'), 'inherit'),
      budget: initial.budget,
    }), 'cancelled')
    expect(spies.confirmation.propose).not.toHaveBeenCalled()

    spies.host.origin.mockReturnValueOnce(ports.fail('session-stale', 'stale'))
    expectFailure(await app.proposeRootCommand(spies.deps, {
      ...appInstance.session(),
      command: app.removeRootCommand(asId('missing')),
    }), 'session-stale')

    spies.host.origin.mockImplementation((live, sessionId) => appInstance.host.origin(live, sessionId))
    expectFailure(await app.proposeRootCommand(spies.deps, {
      ...appInstance.session(),
      command: app.setRootAliasCommand('' as Id, 'Docs'),
    }), 'invalid-ref')
    expectFailure(await app.proposeRootCommand(spies.deps, {
      ...appInstance.session(),
      command: addRootCommandSafe('', 'inherit'),
    }), 'invalid-ref')

    const noReferences = {
      ...spies.deps,
      references: undefined,
    } as unknown as app.RootManagementDependencies
    expectFailure(await app.proposeRootCommand(noReferences, {
      ...appInstance.session(),
      command: app.setRootAliasCommand(asId('member-a'), 'Docs'),
    }), 'capability-invalid')

    const afterOrigin = deferredBudget()
    spies.host.origin.mockImplementationOnce((live, sessionId) => {
      const result = appInstance.host.origin(live, sessionId)
      afterOrigin.controller.abort()
      return result
    })
    expectFailure(await app.proposeRootCommand(spies.deps, {
      ...appInstance.session(),
      command: app.removeRootCommand(asId('member-a')),
      budget: afterOrigin.budget,
    }), 'cancelled')
    expect(spies.confirmation.propose).not.toHaveBeenCalled()

    spies.confirmation.propose.mockReturnValueOnce(Promise.resolve(ports.fail('plan-failed', 'no plan')))
    const candidate = appInstance.candidate('/workspace/added')

    const failedProposal = await app.proposeRootCommand(spies.deps, {
      ...appInstance.session(),
      command: app.addRootCommand(candidate, 'inherit'),
    })
    expectFailure(failedProposal, 'plan-failed')

    expectFailure(await app.approveRootPlan(spies.deps, {
      planId: asId('missing-plan'),
      interaction: appInstance.interaction(asId('missing-plan')),
      budget: appInstance.budget,
    }), 'plan-not-found')

    expectFailure(await app.submitRootPlan(spies.deps, {
      planId: asId('missing-plan'),
      token: asOpaque('unknown'),
      request: asId('request-x'),
      budget: appInstance.budget,
    }), 'plan-not-found')
  })

  it('cancels approve and submit with an aborted budget', async () => {
    const appInstance = createMemoryApplication()
    const spies = spyDeps(appInstance)
    const aborted = deferredBudget()
    aborted.controller.abort()
    expectFailure(await app.approveRootPlan(spies.deps, {
      planId: asId('plan'),
      interaction: asOpaque('i'),
      budget: aborted.budget,
    }), 'cancelled')
    expect(spies.confirmation.approve).not.toHaveBeenCalled()
    expectFailure(await app.submitRootPlan(spies.deps, {
      planId: asId('plan'),
      token: asOpaque('t'),
      request: asId('request'),
      budget: aborted.budget,
    }), 'cancelled')
    expect(spies.confirmation.submit).not.toHaveBeenCalled()
    expectFailure(await app.confirmAndSubmitRootPlan(spies.deps, {
      plan: basePlan(),
      interaction: asOpaque('i'),
      request: asId('request'),
      budget: aborted.budget,
    }), 'cancelled')
    expect(spies.confirmation.approve).not.toHaveBeenCalled()
  })

  it('confirms and submits atomically, stopping on approve failure or cancellation between steps', async () => {
    const appInstance = createMemoryApplication()
    const spies = spyDeps(appInstance)
    const candidate = appInstance.candidate('/workspace/confirmed')
    const plan = unwrap(await app.proposeRootCommand(spies.deps, {
      ...appInstance.session(),
      command: app.addRootCommand(candidate, 'inherit'),
    }))
    const request = asId('request-confirm')
    const receipt = unwrap(await app.confirmAndSubmitRootPlan(spies.deps, {
      plan: plan,
      interaction: appInstance.interaction(plan.id),
      request,
      budget: appInstance.budget,
    }))
    expect(receipt.request).toBe(request)
    expect(appInstance.state.records(appInstance.key)).toHaveLength(1)

    const failing = createMemoryApplication()
    const failingSpies = spyDeps(failing)
    const failingCandidate = failing.candidate('/workspace/fail')
    const failingPlan = unwrap(await app.proposeRootCommand(failingSpies.deps, {
      ...failing.session(),
      command: app.addRootCommand(failingCandidate, 'inherit'),
    }))
    expectFailure(await app.confirmAndSubmitRootPlan(failingSpies.deps, {
      plan: failingPlan,
      interaction: asOpaque('not-trusted'),
      request: asId('request-fail'),
      budget: failing.budget,
    }), 'capability-invalid')
    expect(failingSpies.confirmation.submit).not.toHaveBeenCalled()

    const between = createMemoryApplication()
    const betweenSpies = spyDeps(between)
    const betweenCandidate = between.candidate('/workspace/between')
    const betweenPlan = unwrap(await app.proposeRootCommand(betweenSpies.deps, {
      ...between.session(),
      command: app.addRootCommand(betweenCandidate, 'inherit'),
    }))
    const betweenBudget = deferredBudget()
    const interaction = between.interaction(betweenPlan.id)
    betweenSpies.confirmation.approve.mockImplementationOnce(async () => {
      betweenBudget.controller.abort()
      return between.confirmation.approve(betweenPlan.id, interaction, betweenBudget.budget)
    })
    expectFailure(await app.confirmAndSubmitRootPlan(betweenSpies.deps, {
      plan: betweenPlan,
      interaction,
      request: asId('request-between'),
      budget: betweenBudget.budget,
    }), 'cancelled')
    expect(betweenSpies.confirmation.submit).not.toHaveBeenCalled()
    expect(between.state.records(between.key)).toHaveLength(0)
  })
})

/* -------------------------------------------------------------------------- */
/* 7. Memory confirmation mutations and rejection paths                       */
/* -------------------------------------------------------------------------- */

async function proposeAndApprove(appInstance: MemoryApplication, command: RootCommand) {
  const plan = unwrap(await app.proposeRootCommand(appInstance.deps, {
    ...appInstance.session(),
    command,
  }))
  const interaction = appInstance.interaction(plan.id)
  const token = unwrap(await app.approveRootPlan(appInstance.deps, {
    planId: plan.id,
    interaction,
    budget: appInstance.budget,
  }))
  return { plan, token }
}

describe('memory confirmation mutation flow', () => {
  it('adds a root through propose/approve/submit and writes a queryable receipt', async () => {
    const appInstance = createMemoryApplication()
    const candidate = appInstance.candidate('/workspace/extra')
    const { plan, token } = await proposeAndApprove(appInstance, app.addRootCommand(candidate, 'read-write'))
    const request = asId('request-add')
    const receipt = unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: plan.id,
      token,
      request,
      budget: appInstance.budget,
    }))
    expect(receipt.digest).toBe(plan.digest)
    expect(receipt.rev).toBe(asU64('1'))
    expect(appInstance.state.version.rev).toBe(asU64('1'))
    const rows = appInstance.state.classify(appInstance.key)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      access: 'read-write',
      state: 'available',
      recordedPath: '/workspace/extra',
      skillsEnabled: true,
    })
    expect(unwrap(await app.getRootReceipt(appInstance.deps, { ...appInstance.session(), request }))).toEqual(receipt)
    const view = unwrap(await app.listRoots(appInstance.deps, appInstance.session()))
    expect(view.rows[0]).toMatchObject({ alias: 'extra', access: 'read-write', state: 'available' })
  })

  it('applies add geometry, protected path, duplicate, nesting and limit refusals', async () => {
    const appInstance = createMemoryApplication()
    const missingCandidate = appInstance.candidate('/workspace/missing', { exists: false })
    const fileCandidate = appInstance.candidate('/workspace/file', { isDirectory: false })
    const primaryCandidate = appInstance.candidate('/workspace/primary')
    const nestedPrimary = appInstance.candidate('/workspace/primary/inside')
    const protectedCandidate = appInstance.candidate('/home/dsh/inside')
    appInstance.state.addProtectedPath({ kind: 'dsh-home', path: '/home/dsh' })

    const probe = async (candidate: Opaque, code: string) => {
      const { plan, token } = await proposeAndApprove(appInstance, app.addRootCommand(candidate, 'inherit'))
      const before = appInstance.state.records(appInstance.key).length
      const revBefore = appInstance.state.version.rev
      expectFailure(await app.submitRootPlan(appInstance.deps, {
        planId: plan.id,
        token,
        request: appInstance.state.nextId(),
        budget: appInstance.budget,
      }), code)
      expect(appInstance.state.records(appInstance.key).length).toBe(before)
      expect(appInstance.state.version.rev).toBe(revBefore)
      expect(appInstance.confirmation.planRecord(plan.id)?.consumed).toBe(false)
    }
    await probe(missingCandidate, 'missing')
    await probe(fileCandidate, 'not-a-directory')
    await probe(primaryCandidate, 'equals-primary')
    await probe(nestedPrimary, 'primary-overlap')
    await probe(protectedCandidate, 'protected-path')

    const extra = appInstance.candidate('/workspace/extra')
    const { plan, token } = await proposeAndApprove(appInstance, app.addRootCommand(extra, 'inherit'))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: plan.id,
      token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    const duplicate = appInstance.candidate('/workspace/extra')
    const duplicateFlow = await proposeAndApprove(appInstance, app.addRootCommand(duplicate, 'inherit'))
    expectFailure(await app.submitRootPlan(appInstance.deps, {
      planId: duplicateFlow.plan.id,
      token: duplicateFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }), 'duplicate')

    const child = appInstance.candidate('/workspace/extra/child')
    const childFlow = await proposeAndApprove(appInstance, app.addRootCommand(child, 'inherit'))
    expectFailure(await app.submitRootPlan(appInstance.deps, {
      planId: childFlow.plan.id,
      token: childFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }), 'nested')

    const limited = createMemoryApplication({ limit: 1 })
    const first = limited.candidate('/workspace/one')
    const firstFlow = await proposeAndApprove(limited, app.addRootCommand(first, 'inherit'))
    unwrap(await limited.confirmation.submit(firstFlow.plan.id, firstFlow.token, limited.state.nextId(), limited.budget))
    const second = limited.candidate('/workspace/two')
    const secondFlow = await proposeAndApprove(limited, app.addRootCommand(second, 'inherit'))
    expectFailure(await limited.confirmation.submit(secondFlow.plan.id, secondFlow.token, limited.state.nextId(), limited.budget), 'root-limit-reached')

    const invalidLimit = createMemoryApplication({ limit: 0 })
    const invalidFlow = await proposeAndApprove(invalidLimit, app.addRootCommand(invalidLimit.candidate('/workspace/x'), 'inherit'))
    expectFailure(await invalidLimit.confirmation.submit(invalidFlow.plan.id, invalidFlow.token, invalidLimit.state.nextId(), invalidLimit.budget), 'config-invalid')
  })

  it('revives a matching withheld root and rejects a changed target', async () => {
    const appInstance = createMemoryApplication({ limit: 1 })
    const seeded = appInstance.state.seedRoot(appInstance.key, {
      canonical: '/workspace/original',
      access: 'inherit',
      alias: 'Old',
      observe: false,
    })
    appInstance.state.seedObservation(seeded.id, {
      canonical: '/workspace/original',
      status: 'missing',
      identity: 'missing',
      isDirectory: false,
    })
    const reviveCandidate = appInstance.candidate('/workspace/original')
    const reviveFlow = await proposeAndApprove(appInstance, app.addRootCommand(reviveCandidate, 'read-only'))
    unwrap(await appInstance.confirmation.submit(
      reviveFlow.plan.id,
      reviveFlow.token,
      appInstance.state.nextId(),
      appInstance.budget,
    ))
    const records = appInstance.state.records(appInstance.key)
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      id: seeded.id,
      path: '/workspace/original',
      readOnlyRecordedPath: '/workspace/original',
      alias: 'Old',
      skillsEnabled: false,
    })
    expect(records[0]?.recordedPath).toBeUndefined()
    expect(appInstance.state.classify(appInstance.key)[0]).toMatchObject({ state: 'available', access: 'read-only' })

    const redirected = createMemoryApplication()
    const old = redirected.state.seedRoot(redirected.key, {
      canonical: '/workspace/granted',
      access: 'inherit',
      observe: false,
    })
    redirected.state.seedObservation(old.id, {
      canonical: '/workspace/replaced',
      status: 'changed',
      identity: 'changed',
      isDirectory: true,
    })
    const movedCandidate = redirected.candidate('/workspace/replaced')
    const movedFlow = await proposeAndApprove(redirected, app.addRootCommand(movedCandidate, 'inherit'))
    expectFailure(await redirected.confirmation.submit(
      movedFlow.plan.id,
      movedFlow.token,
      redirected.state.nextId(),
      redirected.budget,
    ), 'revive-target-changed')
    expect(redirected.state.records(redirected.key)).toHaveLength(1)
  })

  it('removes and revokes roots, and rejects unknown or ambiguous members', async () => {
    const appInstance = createMemoryApplication()
    const first = appInstance.state.seedRoot(appInstance.key, { canonical: '/workspace/a' })
    const second = appInstance.state.seedRoot(appInstance.key, { canonical: '/workspace/b' })

    const removeFlow = await proposeAndApprove(appInstance, app.removeRootCommand(first.id))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: removeFlow.plan.id,
      token: removeFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect(appInstance.state.records(appInstance.key).map(record => record.id)).toEqual([second.id])

    const revokeFlow = await proposeAndApprove(appInstance, app.revokeRootCommand(second.id))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: revokeFlow.plan.id,
      token: revokeFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect(appInstance.state.records(appInstance.key)).toHaveLength(0)

    const missingFlow = await proposeAndApprove(appInstance, app.removeRootCommand(asId('ghost')))
    expectFailure(await app.submitRootPlan(appInstance.deps, {
      planId: missingFlow.plan.id,
      token: missingFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }), 'not-found')

    const duplicate = appInstance.state.seedRoot(appInstance.key, { canonical: '/workspace/dupe-a' })
    appInstance.state.seedRecord(appInstance.key, {
      id: duplicate.id,
      path: '/workspace/dupe-b',
      recordedPath: '/workspace/dupe-b',
      addedAt: MEMORY_TIMESTAMP,
    })
    const ambiguousFlow = await proposeAndApprove(appInstance, app.removeRootCommand(duplicate.id))
    expectFailure(await appInstance.confirmation.submit(
      ambiguousFlow.plan.id,
      ambiguousFlow.token,
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'invalid-ref')
  })

  it('changes access with downgrade and upgrade rules', async () => {
    const appInstance = createMemoryApplication()
    const root = appInstance.state.seedRoot(appInstance.key, {
      canonical: '/workspace/access',
      access: 'read-write',
      skillsEnabled: true,
    })

    const downgrade = await proposeAndApprove(appInstance, app.setRootAccessCommand(root.id, 'read-only'))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: downgrade.plan.id,
      token: downgrade.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect(appInstance.state.classify(appInstance.key)[0]).toMatchObject({ access: 'read-only', skillsEnabled: false })
    expect(appInstance.state.records(appInstance.key)[0]?.readOnlyRecordedPath).toBe('/workspace/access')

    const upgrade = await proposeAndApprove(appInstance, app.setRootAccessCommand(root.id, 'read-write'))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: upgrade.plan.id,
      token: upgrade.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect(appInstance.state.classify(appInstance.key)[0]).toMatchObject({ access: 'read-write', skillsEnabled: true })

    const missing = appInstance.state.seedRoot(appInstance.key, {
      canonical: '/workspace/missing-access',
      access: 'inherit',
      observe: false,
    })
    appInstance.state.seedObservation(missing.id, {
      canonical: '/workspace/missing-access',
      status: 'missing',
      identity: 'missing',
      isDirectory: false,
    })
    const allowedDowngrade = await proposeAndApprove(appInstance, app.setRootAccessCommand(missing.id, 'read-only'))
    unwrap(await appInstance.confirmation.submit(
      allowedDowngrade.plan.id,
      allowedDowngrade.token,
      appInstance.state.nextId(),
      appInstance.budget,
    ))
    const rejectedUpgrade = await proposeAndApprove(appInstance, app.setRootAccessCommand(missing.id, 'read-write'))
    expectFailure(await appInstance.confirmation.submit(
      rejectedUpgrade.plan.id,
      rejectedUpgrade.token,
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'root-unavailable')

    const ghost = await proposeAndApprove(appInstance, app.setRootAccessCommand(asId('ghost'), 'read-only'))
    expectFailure(await appInstance.confirmation.submit(ghost.plan.id, ghost.token, appInstance.state.nextId(), appInstance.budget), 'not-found')
  })

  it('applies alias, alias-id, skills and order edits', async () => {
    const appInstance = createMemoryApplication()
    const a = appInstance.state.seedRoot(appInstance.key, { canonical: '/workspace/a', access: 'inherit', aliasId: 'alpha' })
    const b = appInstance.state.seedRoot(appInstance.key, { canonical: '/workspace/b', access: 'inherit', aliasId: 'beta' })
    const c = appInstance.state.seedRoot(appInstance.key, { canonical: '/workspace/c', access: 'inherit', aliasId: 'gamma' })

    const aliasFlow = await proposeAndApprove(appInstance, app.setRootAliasCommand(a.id, '  Alpha  '))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: aliasFlow.plan.id,
      token: aliasFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect(appInstance.state.records(appInstance.key)[0]?.alias).toBe('Alpha')

    const clearFlow = await proposeAndApprove(appInstance, app.setRootAliasCommand(a.id, '   '))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: clearFlow.plan.id,
      token: clearFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect('alias' in (appInstance.state.records(appInstance.key)[0] ?? {})).toBe(false)

    const aliasIdFlow = await proposeAndApprove(appInstance, app.setRootAliasIdCommand(a.id, 'alpha-two'))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: aliasIdFlow.plan.id,
      token: aliasIdFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect(appInstance.state.records(appInstance.key)[0]?.aliasId).toBe('alpha-two')
    const duplicateAliasId = await proposeAndApprove(appInstance, app.setRootAliasIdCommand(a.id, 'beta'))
    expectFailure(await appInstance.confirmation.submit(
      duplicateAliasId.plan.id,
      duplicateAliasId.token,
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'invalid-alias-id')

    const skillsFlow = await proposeAndApprove(appInstance, app.setRootSkillsCommand(a.id, true))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: skillsFlow.plan.id,
      token: skillsFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect(appInstance.state.records(appInstance.key)[0]?.skillsEnabled).toBe(true)

    const orderFlow = await proposeAndApprove(appInstance, app.reorderRootCommand(c.id, a.id))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: orderFlow.plan.id,
      token: orderFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect(appInstance.state.records(appInstance.key).map(record => record.id)).toEqual([c.id, a.id, b.id])

    const endFlow = await proposeAndApprove(appInstance, app.reorderRootCommand(c.id, null))
    unwrap(await appInstance.confirmation.submit(endFlow.plan.id, endFlow.token, appInstance.state.nextId(), appInstance.budget))
    expect(appInstance.state.records(appInstance.key).map(record => record.id)).toEqual([a.id, b.id, c.id])

    const missingAnchor = await proposeAndApprove(appInstance, app.reorderRootCommand(a.id, asId('ghost')))
    expectFailure(await appInstance.confirmation.submit(
      missingAnchor.plan.id,
      missingAnchor.token,
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'not-found')

    const unknownEdit: Change = { kind: 'alias', edit: asOpaque('unknown-edit'), origin: originRef }
    const unknownPlan = unwrap(await appInstance.confirmation.propose(unknownEdit, appInstance.budget))
    const unknownToken = unwrap(await appInstance.confirmation.approve(
      unknownPlan.id,
      appInstance.interaction(unknownPlan.id),
      appInstance.budget,
    ))
    expectFailure(await appInstance.confirmation.submit(
      unknownPlan.id,
      unknownToken,
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'invalid-ref')

    const ghostEdit = await proposeAndApprove(appInstance, app.setRootAliasCommand(asId('ghost'), 'X'))
    expectFailure(await appInstance.confirmation.submit(
      ghostEdit.plan.id,
      ghostEdit.token,
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'not-found')
  })

  it('handles restore and unsupported operations', async () => {
    const appInstance = createMemoryApplication()
    const restoreFlow = await proposeAndApprove(appInstance, app.restoreRootsCommand(asOpaque('selection-1')))
    const receipt = unwrap(await appInstance.confirmation.submit(
      restoreFlow.plan.id,
      restoreFlow.token,
      appInstance.state.nextId(),
      appInstance.budget,
    ))
    expect(receipt.digest).toBe(restoreFlow.plan.digest)

    const unsupported: Change = { kind: 'rebind', selection: asOpaque('selection-2') }
    const plan = unwrap(await appInstance.confirmation.propose(unsupported, appInstance.budget))
    const token = unwrap(await appInstance.confirmation.approve(
      plan.id,
      appInstance.interaction(plan.id),
      appInstance.budget,
    ))
    expectFailure(await appInstance.confirmation.submit(
      plan.id,
      token,
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'unsupported-operation')

    const emptySelection: Change = { kind: 'restore', selection: asOpaque('') }
    const emptyPlan = unwrap(await appInstance.confirmation.propose(emptySelection, appInstance.budget))
    const emptyToken = unwrap(await appInstance.confirmation.approve(
      emptyPlan.id,
      appInstance.interaction(emptyPlan.id),
      appInstance.budget,
    ))
    expectFailure(await appInstance.confirmation.submit(
      emptyPlan.id,
      emptyToken,
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'invalid-ref')
  })

  it('rejects replay, expired, drifted and untrusted confirmations without changing state', async () => {
    const appInstance = createMemoryApplication()
    const candidate = appInstance.candidate('/workspace/replay')
    const flow = await proposeAndApprove(appInstance, app.addRootCommand(candidate, 'inherit'))
    const request = asId('request-replay')
    unwrap(await appInstance.confirmation.submit(flow.plan.id, flow.token, request, appInstance.budget))
    const recordsAfter = appInstance.state.records(appInstance.key).length
    const revAfter = appInstance.state.version.rev
    expectFailure(await appInstance.confirmation.submit(
      flow.plan.id,
      flow.token,
      asId('request-replay-2'),
      appInstance.budget,
    ), 'capability-used')
    expect(appInstance.state.records(appInstance.key)).toHaveLength(recordsAfter)
    expect(appInstance.state.version.rev).toBe(revAfter)

    const expired = createMemoryApplication({ ttlMs: 1000 })
    const expiredFlow = await proposeAndApprove(expired, app.addRootCommand(
      expired.candidate('/workspace/expired'),
      'inherit',
    ))
    expired.confirmation.advance(1000)
    expectFailure(await expired.confirmation.submit(
      expiredFlow.plan.id,
      expiredFlow.token,
      expired.state.nextId(),
      expired.budget,
    ), 'plan-expired')
    expect(expired.state.records(expired.key)).toHaveLength(0)
    expect(expired.state.version.rev).toBe(asU64('0'))

    const drifted = createMemoryApplication()
    const driftedFlow = await proposeAndApprove(drifted, app.addRootCommand(
      drifted.candidate('/workspace/drifted'),
      'inherit',
    ))
    drifted.state.bumpGeneration()
    expectFailure(await drifted.confirmation.submit(
      driftedFlow.plan.id,
      driftedFlow.token,
      drifted.state.nextId(),
      drifted.budget,
    ), 'capability-scope-mismatch')
    expect(drifted.state.records(drifted.key)).toHaveLength(0)
    expect(drifted.state.version.rev).toBe(asU64('0'))

    const tampered = createMemoryApplication()
    const tamperedFlow = await proposeAndApprove(tampered, app.addRootCommand(
      tampered.candidate('/workspace/tampered'),
      'inherit',
    ))
    const record = tampered.confirmation.planRecord(tamperedFlow.plan.id)!
    record.binding = { ...record.binding!, target: asOpaque('other-target') }
    expectFailure(await tampered.confirmation.submit(
      tamperedFlow.plan.id,
      tamperedFlow.token,
      tampered.state.nextId(),
      tampered.budget,
    ), 'capability-scope-mismatch')
    expect(tampered.state.records(tampered.key)).toHaveLength(0)

    const untouched = createMemoryApplication()
    const unknownPlanToken = await untouched.confirmation.submit(
      asId('missing-plan'),
      asOpaque('unknown-token'),
      untouched.state.nextId(),
      untouched.budget,
    )
    expectFailure(unknownPlanToken, 'plan-not-found')

    const untrusted = createMemoryApplication()
    const untrustedFlow = await proposeAndApprove(untrusted, app.addRootCommand(
      untrusted.candidate('/workspace/untrusted'),
      'inherit',
    ))
    expectFailure(await untrusted.confirmation.approve(
      untrustedFlow.plan.id,
      asOpaque('forged-interaction'),
      untrusted.budget,
    ), 'capability-invalid')
    const boundInteraction = untrusted.interaction(asId('other-plan'))
    expectFailure(await untrusted.confirmation.approve(
      untrustedFlow.plan.id,
      boundInteraction,
      untrusted.budget,
    ), 'capability-invalid')
    const secondInteraction = untrusted.interaction(untrustedFlow.plan.id)
    expectFailure(await untrusted.confirmation.approve(
      untrustedFlow.plan.id,
      secondInteraction,
      untrusted.budget,
    ), 'capability-used')
    expectFailure(await untrusted.confirmation.approve(
      asId('missing-plan'),
      untrusted.interaction(asId('missing-plan')),
      untrusted.budget,
    ), 'plan-not-found')

    const cancelBudget = deferredBudget()
    cancelBudget.controller.abort()
    expectFailure(await untrusted.confirmation.propose(
      { kind: 'restore', selection: asOpaque('s') },
      cancelBudget.budget,
    ), 'cancelled')
    expectFailure(await untrusted.confirmation.approve(
      untrustedFlow.plan.id,
      asOpaque('i'),
      cancelBudget.budget,
    ), 'cancelled')
    expectFailure(await untrusted.confirmation.submit(
      untrustedFlow.plan.id,
      untrustedFlow.token,
      asId('request'),
      cancelBudget.budget,
    ), 'cancelled')
  })

  it('rejects wrong and reused confirmation tokens and processes concurrent submits once', async () => {
    const appInstance = createMemoryApplication()
    const first = await proposeAndApprove(appInstance, app.addRootCommand(
      appInstance.candidate('/workspace/first'),
      'inherit',
    ))
    const second = await proposeAndApprove(appInstance, app.addRootCommand(
      appInstance.candidate('/workspace/second'),
      'inherit',
    ))
    expectFailure(await appInstance.confirmation.submit(
      first.plan.id,
      second.token,
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'capability-mismatch')
    expectFailure(await appInstance.confirmation.submit(
      first.plan.id,
      asOpaque('completely-unknown'),
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'capability-invalid')
    // A plan whose binding was never approved cannot be submitted.
    const thirdPlan = unwrap(await appInstance.confirmation.propose(
      { kind: 'restore', selection: asOpaque('sel') },
      appInstance.budget,
    ))
    expectFailure(await appInstance.confirmation.submit(
      thirdPlan.id,
      asOpaque('unapproved-token'),
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'capability-invalid')

    const request = asId('request-concurrent')
    const outcomes = await Promise.all([
      appInstance.confirmation.submit(first.plan.id, first.token, request, appInstance.budget),
      appInstance.confirmation.submit(first.plan.id, first.token, request, appInstance.budget),
    ])
    const okCount = outcomes.filter(outcome => outcome.ok).length
    const failures = outcomes.filter(outcome => !outcome.ok)
    expect(okCount).toBe(1)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.ok === false ? failures[0].error.code : '').toBe('capability-used')
    expect(appInstance.state.records(appInstance.key)).toHaveLength(1)
    expect(appInstance.state.version.rev).toBe(asU64('1'))

    // A different nonce cannot reuse one already consumed when bindings collide.
    const usedNonceApp = createMemoryApplication()
    const firstFlow = await proposeAndApprove(usedNonceApp, app.addRootCommand(
      usedNonceApp.candidate('/workspace/n1'),
      'inherit',
    ))
    unwrap(await usedNonceApp.confirmation.submit(firstFlow.plan.id, firstFlow.token, usedNonceApp.state.nextId(), usedNonceApp.budget))
    const secondFlow = await proposeAndApprove(usedNonceApp, app.addRootCommand(
      usedNonceApp.candidate('/workspace/n2'),
      'inherit',
    ))
    const secondRecord = usedNonceApp.confirmation.planRecord(secondFlow.plan.id)!
    secondRecord.binding = { ...secondRecord.binding!, nonce: usedNonceApp.confirmation.planRecord(firstFlow.plan.id)!.binding!.nonce }
    expectFailure(await usedNonceApp.confirmation.submit(
      secondFlow.plan.id,
      secondFlow.token,
      usedNonceApp.state.nextId(),
      usedNonceApp.budget,
    ), 'capability-used')
    expect(usedNonceApp.state.records(usedNonceApp.key)).toHaveLength(1)
  })

  it('supports host session rotation, run retirement and memory lease semantics', async () => {
    const appInstance = createMemoryApplication()
    const origin = unwrap(appInstance.host.origin(appInstance.host.live, appInstance.host.sessionId))
    expect(origin.key).toEqual(MEMORY_KEY)
    expect(unwrap(appInstance.host.invocation(appInstance.host.currentDispatch, origin)).tool).toBe('read_file')
    expectFailure(appInstance.host.invocation(asOpaque('stale-dispatch'), origin), 'dispatch-stale')
    const dispatch = appInstance.host.issueDispatch(asOpaque('dispatch-2'))
    expect(unwrap(appInstance.host.invocation(dispatch, origin)).call).toBeDefined()
    appInstance.host.revokeDispatch(dispatch)
    expectFailure(appInstance.host.invocation(dispatch, origin), 'dispatch-stale')

    const oldSession = appInstance.session()
    const rotated = appInstance.rotate()
    expect(rotated.live).not.toBe(oldSession.live)
    expectFailure(await app.listRoots(appInstance.deps, oldSession), 'session-stale')
    expectFailure(appInstance.host.origin(rotated.live, asId('wrong-session')), 'session-stale')
    unwrap(await app.listRoots(appInstance.deps, rotated))

    appInstance.host.retireRun()
    expectFailure(appInstance.host.profile(appInstance.host.run), 'run-stale')

    const manual = createMemoryApplication()
    const lease = unwrap(await manual.leases.acquire(manual.profile, manual.budget))
    expectFailure(await manual.leases.acquire(manual.profile, manual.budget), 'registry-contended')
    expect(unwrap(lease.assertHeld())).toBe(true)
    await lease.dispose()
    await lease.dispose()
    expectFailure(lease.assertHeld(), 'lease-lost')
    const nextLease = unwrap(await manual.leases.acquire(manual.profile, manual.budget))
    const recovered = unwrap(await manual.storage.recover(nextLease, manual.budget))
    expect(recovered).toEqual({ gen: asU64('1'), rev: asU64('0') })
    const commitPlan = basePlan()
    const committed = unwrap(manual.storage.commit(nextLease, asU64('1'), asId('req-commit'), commitPlan, asOpaque('proof')))
    expect(committed.digest).toBe(commitPlan.digest)
    expectFailure(manual.storage.commit(nextLease, asU64('9'), asId('req'), commitPlan, asOpaque('proof')), 'authority-changed')
    await manual.dispose()
    expectFailure(await manual.leases.acquire(manual.profile, manual.budget), 'authority-unavailable')
    expectFailure(await manual.storage.recover(nextLease, manual.budget), 'storage-unavailable')
    expectFailure(manual.storage.read(manual.key, nextLease), 'storage-unavailable')
    expectFailure(manual.storage.receipt(nextLease, manual.state.actor, asId('req')), 'storage-unavailable')
    const aborted = deferredBudget()
    aborted.controller.abort()
    expectFailure(await manual.leases.acquire(manual.profile, aborted.budget), 'cancelled')
    expectFailure(await manual.storage.recover(nextLease, aborted.budget), 'cancelled')
  })
})

/* -------------------------------------------------------------------------- */
/* 8. Views                                                                   */
/* -------------------------------------------------------------------------- */

function classifiedRow(overrides: Partial<ClassifiedRoot> & { id: Id }): ClassifiedRoot {
  return {
    id: overrides.id,
    state: 'available',
    position: 0,
    ...overrides,
  } as ClassifiedRoot
}

describe('views', () => {
  it('computes basenames for POSIX and Windows spellings without empty results', () => {
    expect(views.basenameOf('')).toBe('')
    expect(views.basenameOf('/')).toBe('/')
    expect(views.basenameOf('///')).toBe('///')
    expect(views.basenameOf('C:\\')).toBe('C:')
    expect(views.basenameOf('a')).toBe('a')
    expect(views.basenameOf('/a/b')).toBe('b')
    expect(views.basenameOf('/a/b/')).toBe('b')
    expect(views.basenameOf('/a//b/')).toBe('b')
    expect(views.basenameOf('C:\\Users\\me\\docs\\')).toBe('docs')
    expect(views.basenameOf('\\\\server\\share\\folder\\')).toBe('folder')
    expect(views.basenameOf('C:\\Users\\me\\docs', 'win32')).toBe('docs')
    expect(views.basenameOf('é')).toBe('é')
  })

  it('maps classified roots to member views with reasons and fallbacks', () => {
    const available = classifiedRow({
      id: asId('row-1'),
      state: 'available',
      access: 'read-only',
      canonical: '/workspace/alpha',
      alias: 'Alpha',
    })
    expect(views.memberViewOf(available)).toEqual({
      id: asId('row-1'),
      alias: 'Alpha',
      access: 'read-only',
      state: 'available',
    })

    const noAlias = views.memberViewOf(classifiedRow({
      id: asId('row-2'),
      state: 'missing',
      reason: 'missing',
      canonical: '/workspace/beta',
    }))
    expect(noAlias).toEqual({
      id: asId('row-2'),
      alias: 'beta',
      access: 'inherit',
      state: 'missing',
      reason: 'missing',
    })

    const fromRecorded = views.memberViewOf(classifiedRow({
      id: asId('row-3'),
      state: 'redirected',
      recordedPath: '/workspace/recorded-name',
    }))
    expect(fromRecorded.alias).toBe('recorded-name')
    expect('reason' in fromRecorded).toBe(false)

    const emptyPath = views.memberViewOf(classifiedRow({ id: asId('row-4'), state: 'invalid' }))
    expect(emptyPath.alias).toBe('row-4')
    expect('reason' in emptyPath).toBe(false)

    const withheld = views.memberViewOf(classifiedRow({
      id: asId('row-5'),
      state: 'withheld',
      reason: 'membership-conflict',
      canonical: '/workspace/gamma',
    }))
    expect(withheld).toEqual({
      id: asId('row-5'),
      alias: 'gamma',
      access: 'inherit',
      state: 'withheld',
      reason: 'membership-conflict',
    })
    const withheldNoReason = views.memberViewOf(classifiedRow({
      id: asId('row-6'),
      state: 'withheld',
      canonical: '/workspace/delta/',
    }))
    expect(withheldNoReason).toMatchObject({ state: 'withheld', reason: 'withheld', alias: 'delta' })
  })

  it('creates member views in row order', () => {
    const first = classifiedRow({ id: asId('v1'), canonical: '/a', position: 0 })
    const second = classifiedRow({ id: asId('v2'), canonical: '/b', state: 'missing', reason: 'missing', position: 1 })
    const view = views.createView(MEMORY_KEY, MEMORY_STAMP, [first, second])
    expect(view.key).toBe(MEMORY_KEY)
    expect(view.version).toBe(MEMORY_STAMP)
    expect(view.rows.map(row => row.id)).toEqual([asId('v1'), asId('v2')])
  })

  it('maps root rows with optional metadata and effective access', () => {
    const row = classifiedRow({
      id: asId('rr-1'),
      state: 'available',
      access: 'inherit',
      canonical: '/workspace/row',
      recordedPath: '/workspace/row',
      alias: 'Row',
      aliasId: 'row-id',
      skillsEnabled: true,
      addedAt: '2026-01-01T00:00:00.000Z',
    })
    expect(views.rootRowViewOf(row, 1, 'full-access')).toEqual({
      id: asId('rr-1'),
      alias: 'Row',
      access: 'inherit',
      state: 'available',
      ordinal: 1,
      path: '/workspace/row',
      aliasId: 'row-id',
      skillsEnabled: true,
      addedAt: '2026-01-01T00:00:00.000Z',
      effectiveAccess: 'full-access',
    })
    const minimal = views.rootRowViewOf(classifiedRow({
      id: asId('rr-2'),
      state: 'withheld',
      recordedPath: '/workspace/recorded',
      skillsEnabled: false,
    }), 2)
    expect(minimal).toEqual({
      id: asId('rr-2'),
      alias: 'recorded',
      access: 'inherit',
      state: 'withheld',
      reason: 'withheld',
      ordinal: 2,
      path: '/workspace/recorded',
      skillsEnabled: false,
      addedAt: '',
    })
    expect('aliasId' in minimal).toBe(false)
    expect('effectiveAccess' in minimal).toBe(false)
    const noPath = views.rootRowViewOf(classifiedRow({ id: asId('rr-3'), state: 'invalid' }), 3)
    expect(noPath.path).toBe('')
    expect(noPath.alias).toBe('rr-3')
  })

  it('builds roots views without a scope', () => {
    const rows = [
      classifiedRow({ id: asId('rv-1'), canonical: '/workspace/a', state: 'available', position: 0 }),
      classifiedRow({ id: asId('rv-2'), canonical: '/workspace/b', state: 'missing', reason: 'missing', position: 1 }),
    ]
    const basic = views.createRootsView({
      key: MEMORY_KEY,
      version: MEMORY_STAMP,
      primaryRoot: '/workspace/primary',
      sessionMode: 'workspace-write',
      mode: 'enhanced',
      rows,
      limit: 16,
    })
    expect(basic).toEqual({
      key: MEMORY_KEY,
      version: MEMORY_STAMP,
      primaryRoot: '/workspace/primary',
      sessionMode: 'workspace-write',
      mode: 'enhanced',
      authority: 'available',
      rows: basic.rows,
      writableRoots: [],
      deniedRoots: [],
      limit: 16,
      count: 2,
    })
    expect(basic.rows.map(row => row.ordinal)).toEqual([1, 2])
    expect('effectiveCwd' in basic).toBe(false)
    expect('protectedHome' in basic).toBe(false)
    expect('unavailable' in basic).toBe(false)
    expect('effectiveAccess' in basic.rows[0]!).toBe(false)

    const custom = views.createRootsView({
      key: MEMORY_KEY,
      version: MEMORY_STAMP,
      primaryRoot: '/workspace/primary',
      effectiveCwd: '/workspace/primary/sub',
      sessionMode: 'danger-full-access',
      mode: 'native',
      rows,
      limit: 64,
      count: 9,
      unavailable: 'registry-contended',
    })
    expect(custom).toMatchObject({
      effectiveCwd: '/workspace/primary/sub',
      sessionMode: 'danger-full-access',
      mode: 'native',
      authority: 'unavailable',
      limit: 64,
      count: 9,
      unavailable: 'registry-contended',
    })
  })

  it('maps effective access and scope fields from an EffectiveScope', () => {
    const firstId = asId('scope-row-1')
    const secondId = asId('scope-row-2')
    const scope: EffectiveScope = {
      key: MEMORY_KEY,
      primaryRoot: '/workspace/primary',
      roots: [
        {
          id: firstId,
          path: '/workspace/readonly',
          access: 'read-only',
          effective: 'read-only',
          alias: 'RO',
          skillsEnabled: true,
        },
        {
          id: asId('scope-other-id'),
          path: '/workspace/by-path',
          access: 'inherit',
          effective: 'full-access',
        },
      ],
      additionalRoots: ['/workspace/readonly', '/workspace/by-path'],
      writableRoots: ['/workspace/by-path'],
      deniedRoots: ['/workspace/readonly'],
      authority: 'available',
      protectedHome: '/home/dsh',
    }
    const rows = [
      classifiedRow({
        id: firstId,
        canonical: '/workspace/readonly',
        state: 'available',
        access: 'read-only',
        position: 0,
      }),
      classifiedRow({
        id: secondId,
        canonical: '/workspace/by-path',
        state: 'available',
        access: 'inherit',
        position: 1,
      }),
      classifiedRow({
        id: asId('scope-unmatched'),
        canonical: '/workspace/unmatched',
        state: 'missing',
        position: 2,
      }),
      classifiedRow({
        id: asId('scope-empty-path'),
        canonical: '',
        state: 'invalid',
        position: 3,
      }),
    ]
    const result = views.createRootsView({
      key: MEMORY_KEY,
      version: MEMORY_STAMP,
      primaryRoot: '/workspace/primary',
      sessionMode: 'danger-full-access',
      mode: 'enhanced',
      scope,
      rows,
      limit: 16,
      unavailable: 'ignored-unavailable-string',
    })
    expect(result.authority).toBe('available')
    expect(result.writableRoots).toEqual(['/workspace/by-path'])
    expect(result.deniedRoots).toEqual(['/workspace/readonly'])
    expect(result.protectedHome).toBe('/home/dsh')
    expect(result.unavailable).toBe('ignored-unavailable-string')
    expect(result.count).toBe(4)
    expect(result.rows[0]?.effectiveAccess).toBe('read-only')
    expect(result.rows[1]?.effectiveAccess).toBe('full-access')
    expect('effectiveAccess' in result.rows[2]!).toBe(false)
    expect('effectiveAccess' in result.rows[3]!).toBe(false)
    expect(result.writableRoots).not.toBe(scope.writableRoots)
    expect(result.deniedRoots).not.toBe(scope.deniedRoots)

    const unavailableScope: EffectiveScope = { ...scope, authority: 'unavailable' }
    const unavailableView = views.createRootsView({
      key: MEMORY_KEY,
      version: MEMORY_STAMP,
      primaryRoot: '/workspace/primary',
      sessionMode: 'read-only',
      mode: 'native',
      scope: unavailableScope,
      rows: [],
      limit: 1,
    })
    expect(unavailableView.authority).toBe('unavailable')
    expect(unavailableView.count).toBe(0)
    expect(unavailableView.protectedHome).toBe('/home/dsh')
  })

  it('projects a classified memory view through the real domain scope', () => {
    const appInstance = createMemoryApplication()
    appInstance.state.seedRoot(appInstance.key, {
      canonical: '/workspace/readonly',
      access: 'read-only',
      alias: 'RO',
      skillsEnabled: true,
    })
    appInstance.state.seedRoot(appInstance.key, {
      canonical: '/workspace/full',
      access: 'inherit',
      alias: 'Full',
    })
    const classified = appInstance.state.classify(appInstance.key)
    const scope = projectEffectiveScope({
      key: appInstance.key,
      primaryRoot: '/workspace/primary',
      classified,
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      authority: 'available',
      protectedHome: '/home/dsh',
    })
    const view = views.createRootsView({
      key: appInstance.key,
      version: MEMORY_STAMP,
      primaryRoot: '/workspace/primary',
      sessionMode: 'workspace-write',
      mode: 'enhanced',
      scope,
      rows: classified,
      limit: 16,
    })
    expect(view.rows.map(row => row.effectiveAccess)).toEqual(['read-only', 'read-write'])
    expect(view.writableRoots).toEqual(['/workspace/full'])
    expect(view.deniedRoots).toEqual(['/workspace/readonly'])
    expect('protectedHome' in view).toBe(false)
  })
})

/* -------------------------------------------------------------------------- */
/* 9. Additional memory-port helper edges                                     */
/* -------------------------------------------------------------------------- */

describe('memory support isolation', () => {
  it('supports independent workspace keys and default storage errors', async () => {
    const store = asStoreId('store-helper')
    const keyA = unwrap(createWorkspaceKey(store, '/workspace/a'))
    const keyB = unwrap(createWorkspaceKey(store, '/workspace/b'))
    const appInstance = createMemoryApplication()
    const rowA = appInstance.state.seedRoot(keyA, { canonical: '/workspace/a/extra' })
    const rowB = appInstance.state.seedRoot(keyB, { canonical: '/workspace/b/extra' })
    expect(appInstance.state.classify(keyA)).toHaveLength(1)
    expect(appInstance.state.classify(keyB)).toHaveLength(1)
    expect(rowA.id).not.toBe(rowB.id)
    const unseeded = unwrap(createStoreId('store-unseeded'))
    expect(unseeded).toBe('store-unseeded')
    const viewA = unwrap(appInstance.storage.read(keyA, unwrap(await appInstance.leases.acquire(appInstance.profile, appInstance.budget))))
    expect(viewA.rows).toHaveLength(1)
    const lease = appInstance.leases.current!
    await lease.dispose()
    await expect(appInstance.dispose()).resolves.toBeUndefined()
    // Host default origin reflects the configured workspace key.
    const otherHost = new MemoryHostContext({ key: keyB })
    expect(unwrap(otherHost.origin(otherHost.live, otherHost.sessionId)).key).toEqual(keyB)
    expect(unwrap(otherHost.profile(otherHost.run)).id).toBeDefined()
    const custom = createMemoryApplication({
      key: keyB,
      primaryRoot: '/workspace/b',
      platform: 'linux',
      protectedPaths: [{ kind: 'registry-medium', path: '/storage' }],
      now: () => MEMORY_NOW_MS + 10,
    })
    expect(custom.origin.key).toEqual(keyB)
    expect(custom.state.protectedPaths).toHaveLength(1)
    expect(custom.confirmation.nowMs()).toBe(MEMORY_NOW_MS + 10)
    custom.confirmation.setClock(MEMORY_NOW_MS)
    custom.confirmation.advance(5)
    expect(custom.confirmation.clockMs).toBe(MEMORY_NOW_MS + 5)
    await custom.dispose()
  })
})
