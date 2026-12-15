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
} from '@dsh-plugin-multi-root-workspace/domain'
import * as ports from '../../packages/application/src/ports.ts'
import type {
  Budget,
  Change,
  Denial,
  HostContext,
  Origin,
  Plan,
  Result,
  RootEdit,
} from '../../packages/application/src/ports.ts'
import * as app from '../../packages/application/src/use-cases.ts'
import type { ConfirmationBinding, PlanDraftInput, RootCommand } from '../../packages/application/src/use-cases.ts'
import * as views from '../../packages/application/src/views.ts'
import {
  MEMORY_KEY,
  MEMORY_NOW_MS,
  MEMORY_PROFILE_ID,
  MEMORY_STAMP,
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
    const context = {
      host: 'desktop', hostVersion: '1', dsh: '0.2.2-rc.5', os: 'linux', osBuild: '6', arch: 'x64', version: '1',
    }
    const modeRemedy = {
      current: { ...context, mode: 'native' },
      alternative: { ...context, mode: 'enhanced' },
      certified: true, authorized: true, available: new Set(['a', 'b']),
    } as const
    const full = ports.denial('c', 'm', {
      contract: 'TGT-X',
      missing: ['a', 'b'],
      scope: 'root',
      remedy: 'fix',
      modeRemedy,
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
    const viaFail = ports.fail<never>('c', 'm', { scope: 'tool', missing: ['c'], modeRemedy })
    expect(viaFail).toEqual({ ok: false, error: { code: 'c', message: 'm', scope: 'tool', missing: ['c'] } })
    expect(ports.denial('c', 'm', { modeRemedy })).not.toHaveProperty('requiredMode')
    for (const requiredMode of ['native', 'enhanced']) {
      const unverified = { missing: ['a'], requiredMode }
      expect(ports.denial('c', 'm', unverified)).not.toHaveProperty('requiredMode')
    }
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
  hostRun: MEMORY_STAMP.hostRun,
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
    target: asOpaque('candidate-1'),
    profile: memoryProfile(),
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

const basePlan = (): Plan => unwrap(app.buildPlanDraft(baseDraft())).plan

const baseProfile = (): Profile => memoryProfile()

type BindingInput = {
  plan: Plan
  profile: Profile
  generation: U64
  operation: Change['kind']
  canonical: app.CanonicalPlanPayload
  target: Opaque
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
  canonical: app.CanonicalPlanPayload
  target: Opaque
  now: string
  consumed: boolean
}

function baseBindingInput(): BindingInput {
  return {
    plan: basePlan(),
    canonical: app.canonicalPlanPayload(baseDraft()),
    profile: baseProfile(),
    generation: asU64('1'),
    operation: 'add',
    target: asOpaque('candidate-1'),
    expiresAt: '2026-01-01T00:01:00.000Z',
    nonce: asId('nonce-1'),
  }
}

describe('canonical plan payload and digest', () => {
  it('normalizes defaults, copies arrays and versions, and binds the displayed summary', () => {
    const input = baseDraft()
    const canonical = app.canonicalPlanPayload(input)
    expect(canonical).toEqual({
      domain: 'multi-root-workspace.plan.v1',
      planId: input.planId,
      operation: input.operation,
      actor: input.actor,
      profile: input.profile,
      summary: input.summary,
      target: input.target,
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
    expect(canonical.summary).not.toBe(input.summary)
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
      draft => { draft.target = asOpaque('candidate-2') },
      draft => { draft.profile = { ...draft.profile, bindingEpoch: asU64('2') } },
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
    const summaryChanged = customDraft()
    summaryChanged.summary = ['different']
    expect(app.computePlanDigest(summaryChanged)).not.toBe(baseline)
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
      draft => { draft.target = '' },
      draft => { draft.profile = null },
      draft => { (draft.profile as Record<string, unknown>).id = '' },
      draft => { (draft.profile as Record<string, unknown>).anchor = 'A'.repeat(64) },
      draft => { (draft.profile as Record<string, unknown>).anchor = 'a'.repeat(63) },
      draft => { (draft.profile as Record<string, unknown>).bindingEpoch = '01' },
      draft => { (draft.profile as Record<string, unknown>).run = 'other-run' },
      draft => { (draft.profile as Record<string, unknown>).store = 'store-other' },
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
      draft => { draft.version.composition = 'A'.repeat(64) },
      draft => { draft.version.hostRun = asId('other-run') },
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
      draft => { draft.anchor = 'A'.repeat(64) },
      draft => { draft.selectionBoundary = '' },
      draft => { draft.selectionBoundary = 'a'.repeat(63) },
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

  it('drops non-canonical extra fields and validates hash, profile and identity consistency', () => {
    const extraProfile = { ...memoryProfile(), extra: 'profile-extra' } as Profile
    const extraOrigin = { ...originRef, extra: 'origin-extra' } as OriginRef
    const extraKey = { ...MEMORY_KEY, extra: 'key-extra' } as typeof MEMORY_KEY
    const extraVersion = { ...richVersion(), extra: 'version-extra' } as Stamp
    const canonical = app.canonicalPlanPayload(baseDraft({
      profile: extraProfile,
      origin: extraOrigin,
      key: extraKey,
      version: extraVersion,
    }))
    expect('extra' in canonical.profile).toBe(false)
    expect('extra' in canonical.origin).toBe(false)
    expect('extra' in canonical.key).toBe(false)
    expect('extra' in canonical.version).toBe(false)
    expect(app.computePlanDigest(baseDraft({
      profile: extraProfile,
      origin: extraOrigin,
      key: extraKey,
      version: extraVersion,
    }))).toBe(app.computePlanDigest(baseDraft()))

    const mismatches: Array<(draft: PlanDraftInput) => void> = [
      draft => { draft.profile.anchor = asHash('A'.repeat(64)) },
      draft => { draft.profile.bindingEpoch = asU64('01') },
      draft => { draft.profile.run = asId('other-run') },
      draft => { draft.profile.store = asStoreId('store-other') },
      draft => { draft.anchor = asHash('g'.repeat(64)) },
      draft => { draft.selectionBoundary = asHash('0'.repeat(63)) },
      draft => { draft.version.composition = asHash('not-a-hash') },
      draft => { draft.version.hostRun = asId('other-run') },
    ]
    for (const mutate of mismatches) {
      const draft = baseDraft()
      mutate(draft)
      expectFailure(app.buildPlanDraft(draft), 'capability-invalid')
    }
  })

  it('returns false for malformed plan, version, summary and canonical inputs without throwing', () => {
    const draft = unwrap(app.buildPlanDraft(baseDraft()))
    const malformedPlans: unknown[] = [
      null,
      { ...draft.plan, id: '' },
      { ...draft.plan, digest: 'not-a-hash' },
      { ...draft.plan, version: null },
      { ...draft.plan, version: { ...draft.plan.version, gen: '01' } },
      { ...draft.plan, version: { ...draft.plan.version, incarnations: 'none' } },
      { ...draft.plan, summary: null },
      { ...draft.plan, summary: ['ok', 1] },
      { ...draft.plan, digest: asHash('9'.repeat(64)) },
      { ...draft.plan, summary: ['different'] },
      { ...draft.plan, version: { ...draft.plan.version, rev: asU64('9') } },
    ]
    for (const plan of malformedPlans) {
      expect(app.verifyPlanDigest(plan as never, draft.canonical)).toBe(false)
    }
    const malformedCanonical: unknown[] = [
      null,
      {},
      { ...draft.canonical, domain: 'other' },
      { ...draft.canonical, version: null },
      { ...draft.canonical, version: { ...draft.canonical.version, gen: '01' } },
      { ...draft.canonical, summary: null },
      { ...draft.canonical, summary: [] },
      { ...draft.canonical, summary: ['ok', 1] },
      { ...draft.canonical, profile: null },
      { ...draft.canonical, consequences: [undefined] },
      { ...draft.canonical, origin: null },
      { ...draft.canonical, key: null },
      { ...draft.canonical, extra: 'not-canonical' },
      { ...draft.canonical, profile: { ...draft.canonical.profile, extra: 'not-canonical' } },
      { ...draft.canonical, version: { ...draft.canonical.version, extra: 'not-canonical' } },
    ]
    for (const canonical of malformedCanonical) {
      expect(app.verifyPlanDigest(draft.plan, canonical as never)).toBe(false)
    }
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
  it('requires an exact target and canonical plan at issuance', () => {
    const binding = unwrap(app.createConfirmationBinding(baseBindingInput()))
    expect(binding).toEqual({
      planId: asId('plan-1'),
      planDigest: basePlan().digest,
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
    expectFailure(app.createConfirmationBinding(input), 'capability-invalid')
    expectFailure(app.createConfirmationBinding({ ...baseBindingInput(), target: asOpaque('other') }), 'capability-scope-mismatch')
    expectFailure(app.createConfirmationBinding({
      ...baseBindingInput(), plan: { ...basePlan(), summary: ['other'] },
    }), 'plan-mismatch')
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
      canonical: app.canonicalPlanPayload(baseDraft()),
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
    expectFailure(app.validateConfirmationSubmission({
      ...submission, plan: { ...submission.plan, version: MEMORY_STAMP },
    }), 'plan-mismatch')
    // Expiry is exclusive at now === expiresAt.
    expectFailure(app.validateConfirmationSubmission({
      ...submission,
      now: '2026-01-01T00:01:00.000Z',
    }), 'plan-expired')
    expectFailure(app.validateConfirmationSubmission({
      ...submission,
      now: '2026-01-01T00:02:00.000Z',
    }), 'plan-expired')
    expect(app.validateConfirmationSubmission({
      ...submission,
      now: '2026-01-01T00:00:59.999Z',
    })).toEqual({ ok: true, value: 'ready' })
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
    }), 'capability-invalid')
    // Scope mismatch takes precedence over expiry.
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      now: '2030-01-01T00:00:00.000Z',
      profile: { ...base.profile, id: asId('profile-2') },
    }), 'capability-scope-mismatch')
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      plan: { ...base.plan, id: asId('plan-2'), digest: asHash('8'.repeat(64)) },
    }), 'capability-mismatch')
    expectFailure(app.validateConfirmationSubmission({
      ...base,
      plan: { ...base.plan, summary: ['other'] },
    }), 'plan-mismatch')
  })

  it('rejects malformed plans, profiles, generations and canonical payloads without throwing', () => {
    const bindingInputs: Array<(input: Record<string, unknown>) => void> = [
      input => { input.generation = asU64('01') },
      input => { input.generation = '1.0' },
      input => { input.profile = { ...baseProfile(), bindingEpoch: asU64('01') } },
      input => { input.profile = { ...baseProfile(), anchor: 'A'.repeat(64) } },
      input => { input.profile = { ...baseProfile(), anchor: 'short' } },
      input => { input.profile = { ...baseProfile(), run: '' } },
      input => { input.profile = { ...baseProfile(), id: '' } },
      input => { input.plan = { ...basePlan(), version: null } },
      input => { input.plan = { ...basePlan(), version: { ...basePlan().version, gen: '01' } } },
      input => { input.plan = { ...basePlan(), summary: null } },
      input => { input.plan = { ...basePlan(), summary: ['ok', 1] } },
    ]
    for (const mutate of bindingInputs) {
      const input = baseBindingInput()
      mutate(input)
      expectFailure(app.createConfirmationBinding(input), 'capability-invalid')
    }
    for (const canonical of [null, {}, { ...app.canonicalPlanPayload(baseDraft()), summary: null }]) {
      const result = app.createConfirmationBinding({ ...baseBindingInput(), canonical: canonical as never })
      expect(result.ok).toBe(false)
    }

    const submission = submissionFor()
    const badSubmissions: Array<(input: Record<string, unknown>) => void> = [
      input => { input.plan = { ...submission.plan, version: null } },
      input => { input.plan = { ...submission.plan, summary: null } },
      input => { input.canonical = null },
      input => { input.canonical = {} },
      input => { input.profile = { ...submission.profile, bindingEpoch: asU64('01') } },
      input => { input.generation = asU64('01') },
      input => { input.binding = { ...submission.binding, generation: asU64('01') } },
      input => { input.binding = { ...submission.binding, planDigest: 'not-a-hash' } },
    ]
    for (const mutate of badSubmissions) {
      const input = submissionFor()
      mutate(input)
      expectFailure(app.validateConfirmationSubmission(input as never), 'capability-invalid')
    }
  })

  it('checks full profile identity, key store and origin/version hostRun consistency', () => {
    const baseline = app.canonicalPlanPayload(baseDraft())
    const withCanonical = <T extends app.CanonicalPlanPayload>(canonical: T) => ({
      plan: {
        ...basePlan(),
        version: canonical.version,
        summary: canonical.summary,
        digest: app.sha256Hex(app.canonicalJson(canonical)),
      },
      canonical,
    })
    const scopeMismatches: Array<{
      canonical: app.CanonicalPlanPayload
      profile?: Profile
    }> = [
      { canonical: { ...baseline, profile: { ...baseline.profile, store: asStoreId('store-other') } } },
      { canonical: { ...baseline, profile: { ...baseline.profile, bindingEpoch: asU64('2') } } },
      { canonical: { ...baseline, profile: { ...baseline.profile, anchor: asHash('3'.repeat(64)) } } },
      { canonical: { ...baseline, profile: { ...baseline.profile, run: asId('other-run') } } },
      { canonical: { ...baseline, origin: { ...baseline.origin, hostRun: asId('other-run') } } },
      { canonical: { ...baseline, version: { ...baseline.version, hostRun: asId('other-run') } } },
      { canonical: { ...baseline, key: { ...baseline.key, store: asStoreId('store-other') } } },
      { canonical: baseline, profile: { ...baseProfile(), store: asStoreId('store-other') } },
      { canonical: baseline, profile: { ...baseProfile(), bindingEpoch: asU64('2') } },
      { canonical: baseline, profile: { ...baseProfile(), anchor: asHash('3'.repeat(64)) } },
      { canonical: baseline, profile: { ...baseProfile(), run: asId('other-run') } },
    ]
    for (const entry of scopeMismatches) {
      const { plan, canonical } = withCanonical(entry.canonical)
      expectFailure(app.createConfirmationBinding({
        ...baseBindingInput(),
        plan,
        canonical,
        ...(entry.profile === undefined ? {} : { profile: entry.profile }),
      }), 'capability-scope-mismatch')
    }

    const badCanonical = { ...baseline, origin: { ...baseline.origin, hostRun: asId('other-run') } }
    const { plan: badPlan, canonical: badPlanCanonical } = withCanonical(badCanonical)
    const binding = unwrap(app.createConfirmationBinding(baseBindingInput()))
    expectFailure(app.validateConfirmationSubmission({
      ...submissionFor(),
      binding: { ...binding, planDigest: badPlan.digest },
      plan: badPlan,
      canonical: badPlanCanonical,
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

function spyDeps(appInstance: MemoryApplication) {
  const host: HostContext = {
    profile: vi.fn((run: Opaque) => appInstance.host.profile(run)),
    origin: vi.fn((live: Opaque, sessionId: Id) => appInstance.host.origin(live, sessionId)),
    invocation: vi.fn((dispatch: Opaque, origin: Origin) => appInstance.host.invocation(dispatch, origin)),
  }
  const authority = appInstance.deps.authority
  const confirmation = {
    propose: vi.fn(authority.propose),
    approve: vi.fn(authority.approve),
    submit: vi.fn(authority.submit),
  }
  return {
    deps: {
      ...appInstance.deps,
      host,
      authority: { ...authority, ...confirmation },
    },
    host,
    confirmation,
  }
}

describe('root management use cases', () => {
  it('routes Owner and Follower queries through one term without acquiring per request', async () => {
    const owner = createMemoryApplication()
    const lease = owner.leases.current!
    owner.state.seedRoot(owner.key, { canonical: '/workspace/extra' })
    expectFailure(await owner.leases.acquire(owner.profile, owner.budget), 'registry-contended')
    const follower = { ...owner.deps, authority: {
      ...owner.deps.authority,
      list: vi.fn(owner.deps.authority.list),
      receipt: vi.fn(owner.deps.authority.receipt),
    } }
    const reads = owner.leases.acquireCalls
    const view = unwrap(await app.listRoots(owner.deps, owner.session()))
    expect(view.rows).toHaveLength(1)
    expect(unwrap(await app.listRoots(follower, owner.session()))).toEqual(view)
    expect(unwrap(await app.getRootReceipt(follower, { ...owner.session(), request: asId('absent') }))).toBeNull()
    expect(follower.authority.list).toHaveBeenCalledOnce()
    expect(follower.authority.receipt).toHaveBeenCalledOnce()
    expect(owner.leases.acquireCalls).toBe(reads)
    expect(lease.isHeld).toBe(true)
    vi.spyOn(owner.storage, 'read').mockReturnValueOnce(ports.fail('storage-failed', 'unavailable'))
    expectFailure(await app.listRoots(follower, owner.session()), 'storage-failed')
    expect(lease.isHeld).toBe(true)
    await owner.dispose()
    expect(lease.disposeCalls).toBe(1)
    expectFailure(await app.listRoots(follower, owner.session()), 'lease-lost')
    expect(owner.leases.acquireCalls).toBe(reads)
  })

  it('keeps one Owner lease across mutations and exposes no storage or lease fields to use cases', async () => {
    const fixture = createMemoryApplication()
    expect(fixture.deps).not.toHaveProperty('storage')
    expect(fixture.deps).not.toHaveProperty('leases')
    expect(fixture.deps).not.toHaveProperty('lease')
    expect(fixture.deps).not.toHaveProperty('confirmation')
    expect(Object.keys(fixture.deps).sort()).toEqual(['authority', 'host', 'nowMonoMs', 'references'])
    const lease = fixture.leases.current!
    const acquireCalls = fixture.leases.acquireCalls
    const readSpy = vi.spyOn(fixture.storage, 'read')
    const receiptSpy = vi.spyOn(fixture.storage, 'receipt')
    const followerAuthority = {
      ...fixture.deps.authority,
      list: vi.fn(fixture.deps.authority.list),
      receipt: vi.fn(fixture.deps.authority.receipt),
      propose: vi.fn(fixture.deps.authority.propose),
      approve: vi.fn(fixture.deps.authority.approve),
      submit: vi.fn(fixture.deps.authority.submit),
    }
    const followerDeps = { ...fixture.deps, authority: followerAuthority }
    const ownerView = unwrap(await app.listRoots(fixture.deps, fixture.session()))
    expect(unwrap(await app.listRoots(followerDeps, fixture.session()))).toEqual(ownerView)
    const candidate = fixture.candidate('/workspace/leased')
    const followerSession = fixture.session()
    const plan = unwrap(await app.proposeRootCommand(followerDeps, {
      ...followerSession,
      command: app.addRootCommand(candidate, 'inherit'),
    }))
    expect(followerAuthority.propose).toHaveBeenCalledOnce()
    const interaction = fixture.interaction(plan.id)
    const token = unwrap(await app.approveRootPlan(followerDeps, {
      planId: plan.id,
      interaction,
      budget: fixture.budget,
    }))
    expect(followerAuthority.approve).toHaveBeenCalledOnce()
    const request = asId('lease-request')
    const receipt = unwrap(await app.submitRootPlan(followerDeps, {
      planId: plan.id,
      token,
      request,
      budget: fixture.budget,
    }))
    expect(receipt.request).toBe(request)
    expect(followerAuthority.submit).toHaveBeenCalledOnce()
    expect(unwrap(await app.getRootReceipt(followerDeps, { ...fixture.session(), request }))).toEqual(receipt)
    expect(followerAuthority.receipt).toHaveBeenCalledOnce()
    expect(readSpy).toHaveBeenCalledTimes(2)
    expect(receiptSpy).toHaveBeenCalledOnce()
    expect(fixture.leases.acquireCalls).toBe(acquireCalls)
    expect(lease.isHeld).toBe(true)
    expect(lease.disposeCalls).toBe(0)
  })

  it('closes storage before releasing the Owner lease exactly once at dispose', async () => {
    const fixture = createMemoryApplication()
    const lease = fixture.leases.current!
    const acquireCalls = fixture.leases.acquireCalls
    const storageDispose = vi.spyOn(fixture.storage, 'dispose')
    const leaseDispose = vi.spyOn(lease, 'dispose')
    await fixture.dispose()
    expect(storageDispose).toHaveBeenCalledOnce()
    expect(leaseDispose).toHaveBeenCalledOnce()
    expect(storageDispose.mock.invocationCallOrder[0]!).toBeLessThan(leaseDispose.mock.invocationCallOrder[0]!)
    expect(lease.disposeCalls).toBe(1)
    expectFailure(await app.listRoots(fixture.deps, fixture.session()), 'lease-lost')
    expectFailure(await app.getRootReceipt(fixture.deps, {
      ...fixture.session(),
      request: asId('after-dispose'),
    }), 'lease-lost')
    expect(fixture.leases.acquireCalls).toBe(acquireCalls)
    await fixture.dispose()
    expect(lease.disposeCalls).toBe(1)
    expect(lease.isHeld).toBe(false)
  })

  it('validates the authority view key and hostRun and receipt request', async () => {
    const fixture = createMemoryApplication()
    fixture.state.seedRoot(fixture.key, { canonical: '/workspace/validated' })
    const view = unwrap(await app.listRoots(fixture.deps, fixture.session()))
    const otherKey = unwrap(createWorkspaceKey(asStoreId('store-other'), '/workspace/other'))
    const wrongKey = { ...view, key: otherKey }
    expectFailure(await app.listRoots({
      ...fixture.deps,
      authority: { ...fixture.deps.authority, list: async () => ports.ok(wrongKey) },
    }, fixture.session()), 'session-stale')
    const wrongRun = { ...view, version: { ...view.version, hostRun: asId('other-run') } }
    expectFailure(await app.listRoots({
      ...fixture.deps,
      authority: { ...fixture.deps.authority, list: async () => ports.ok(wrongRun) },
    }, fixture.session()), 'session-stale')
    const wrongReceipt = {
      request: asId('other-request'),
      id: asId('receipt-1'),
      rev: asU64('0'),
      digest: asHash('1'.repeat(64)),
    }
    expectFailure(await app.getRootReceipt({
      ...fixture.deps,
      authority: { ...fixture.deps.authority, receipt: async () => ports.ok(wrongReceipt) },
    }, { ...fixture.session(), request: asId('wanted') }), 'request-conflict')
    expect(unwrap(await app.getRootReceipt({
      ...fixture.deps,
      authority: { ...fixture.deps.authority, receipt: async () => ports.ok(null) },
    }, { ...fixture.session(), request: asId('wanted') }))).toBeNull()
  })

  it('enforces the injected deadline boundary and fails before any port call', async () => {
    let time = 10
    const fixture = createMemoryApplication({ nowMonoMs: () => time })
    const { deps, host, confirmation } = spyDeps(fixture)
    const budget = { ...fixture.budget, deadlineMonoMs: 10 }
    const session = { ...fixture.session(), budget }
    const command = app.addRootCommand(fixture.candidate('/workspace/none'), 'inherit')
    expectFailure(await app.listRoots(deps, session), 'timeout')
    expectFailure(await app.getRootReceipt(deps, { ...session, request: asId('deadline') }), 'timeout')
    expectFailure(await app.proposeRootCommand(deps, { ...session, command }), 'timeout')
    expectFailure(await app.approveRootPlan(deps, {
      planId: asId('plan'), interaction: asOpaque('interaction'), budget,
    }), 'timeout')
    expectFailure(await app.submitRootPlan(deps, {
      planId: asId('plan'), token: asOpaque('token'), request: asId('request'), budget,
    }), 'timeout')
    expectFailure(await app.confirmAndSubmitRootPlan(deps, {
      plan: basePlan(), interaction: asOpaque('interaction'), request: asId('request'), budget,
    }), 'timeout')
    expect(host.profile).not.toHaveBeenCalled()
    expect(host.origin).not.toHaveBeenCalled()
    expect(confirmation.propose).not.toHaveBeenCalled()
    expect(confirmation.approve).not.toHaveBeenCalled()
    expect(confirmation.submit).not.toHaveBeenCalled()
    time = 9
    unwrap(await app.listRoots(deps, session))
    expect(host.profile).toHaveBeenCalled()
  })

  it('cancels between approval and token delivery and preserves a known pending submit', async () => {
    const fixture = createMemoryApplication()
    const spies = spyDeps(fixture)
    const candidate = fixture.candidate('/workspace/between-approve')
    const plan = unwrap(await app.proposeRootCommand(spies.deps, {
      ...fixture.session(),
      command: app.addRootCommand(candidate, 'inherit'),
    }))
    const interaction = fixture.interaction(plan.id)
    const cancelAfterApprove = deferredBudget()
    spies.confirmation.approve.mockImplementationOnce(async (...args) => {
      const result = await fixture.confirmation.approve(...args)
      cancelAfterApprove.controller.abort()
      return result
    })
    expectFailure(await app.approveRootPlan(spies.deps, {
      planId: plan.id,
      interaction,
      budget: cancelAfterApprove.budget,
    }), 'cancelled')
    expect(fixture.confirmation.planRecord(plan.id)?.token).not.toBeNull()

    const postPropose = deferredBudget()
    const basePropose = spies.deps.authority.propose
    const postProposeDeps = {
      ...spies.deps,
      authority: {
        ...spies.deps.authority,
        propose: vi.fn(async (...args: Parameters<typeof basePropose>) => {
          const result = await basePropose(...args)
          postPropose.controller.abort()
          return result
        }),
      },
    }
    expectFailure(await app.proposeRootCommand(postProposeDeps, {
      ...fixture.session(),
      command: app.addRootCommand(fixture.candidate('/workspace/post-propose'), 'inherit'),
      budget: postPropose.budget,
    }), 'cancelled')

    let time = 0
    const submitFixture = createMemoryApplication({ nowMonoMs: () => time })
    const submitSpies = spyDeps(submitFixture)
    const submitPlan = unwrap(await app.proposeRootCommand(submitSpies.deps, {
      ...submitFixture.session(),
      command: app.addRootCommand(submitFixture.candidate('/workspace/submit-wins'), 'inherit'),
    }))
    const submitToken = unwrap(await app.approveRootPlan(submitSpies.deps, {
      planId: submitPlan.id,
      interaction: submitFixture.interaction(submitPlan.id),
      budget: submitFixture.budget,
    }))
    const lateBudget = { ...submitFixture.budget, deadlineMonoMs: 5 }
    submitSpies.confirmation.submit.mockImplementationOnce(async (...args) => {
      const result = await submitFixture.confirmation.submit(...args)
      time = 5
      return result
    })
    const receipt = unwrap(await app.submitRootPlan(submitSpies.deps, {
      planId: submitPlan.id,
      token: submitToken,
      request: asId('wins-over-timeout'),
      budget: lateBudget,
    }))
    expect(receipt.request).toBe(asId('wins-over-timeout'))
    expect(submitFixture.state.records(submitFixture.key)).toHaveLength(1)
    expect(submitFixture.state.version.rev).toBe(asU64('1'))

    const abortFixture = createMemoryApplication()
    const abortSpies = spyDeps(abortFixture)
    const abortPlan = unwrap(await app.proposeRootCommand(abortSpies.deps, {
      ...abortFixture.session(),
      command: app.addRootCommand(abortFixture.candidate('/workspace/submit-abort'), 'inherit'),
    }))
    const abortToken = unwrap(await app.approveRootPlan(abortSpies.deps, {
      planId: abortPlan.id,
      interaction: abortFixture.interaction(abortPlan.id),
      budget: abortFixture.budget,
    }))
    const abortBudget = deferredBudget()
    abortSpies.confirmation.submit.mockImplementationOnce(async (...args) => {
      const result = await abortFixture.confirmation.submit(...args)
      abortBudget.controller.abort()
      return result
    })
    const abortReceipt = unwrap(await app.submitRootPlan(abortSpies.deps, {
      planId: abortPlan.id,
      token: abortToken,
      request: asId('wins-over-abort'),
      budget: abortBudget.budget,
    }))
    expect(abortReceipt.request).toBe(asId('wins-over-abort'))
    expect(abortFixture.state.records(abortFixture.key)).toHaveLength(1)
  })

  it('propagates failed facade results without rewriting them', async () => {
    const fixture = createMemoryApplication()
    const spies = spyDeps(fixture)
    const base = fixture.deps.authority
    const candidate = fixture.candidate('/workspace/fail-propagate')
    expectFailure(await app.listRoots({
      ...spies.deps,
      authority: { ...base, list: async () => ports.fail('read-failed', 'no read') },
    }, fixture.session()), 'read-failed')
    expectFailure(await app.getRootReceipt({
      ...spies.deps,
      authority: { ...base, receipt: async () => ports.fail('receipt-failed', 'no receipt') },
    }, { ...fixture.session(), request: asId('r') }), 'receipt-failed')
    const plan = unwrap(await app.proposeRootCommand(spies.deps, {
      ...fixture.session(),
      command: app.addRootCommand(candidate, 'inherit'),
    }))
    const interaction = fixture.interaction(plan.id)
    spies.confirmation.approve.mockResolvedValueOnce(ports.fail('approve-failed', 'no approval'))
    expectFailure(await app.approveRootPlan(spies.deps, {
      planId: plan.id,
      interaction,
      budget: fixture.budget,
    }), 'approve-failed')
    expect(spies.confirmation.submit).not.toHaveBeenCalled()
    const token = unwrap(await app.approveRootPlan(spies.deps, {
      planId: plan.id,
      interaction: fixture.interaction(plan.id),
      budget: fixture.budget,
    }))
    spies.confirmation.submit.mockResolvedValueOnce(ports.fail('commit-failed', 'no commit'))
    expectFailure(await app.submitRootPlan(spies.deps, {
      planId: plan.id,
      token,
      request: asId('r-submit'),
      budget: fixture.budget,
    }), 'commit-failed')
    expect(spies.confirmation.submit).toHaveBeenCalled()
    expectFailure(await app.confirmAndSubmitRootPlan({
      ...spies.deps,
      authority: { ...base, matchesPlan: () => ports.fail('plan-mismatch', 'displayed differs') },
    }, {
      plan,
      interaction: fixture.interaction(plan.id),
      request: asId('r-confirm'),
      budget: fixture.budget,
    }), 'plan-mismatch')
  })

  it('rejects expired or cancelled budgets before dispatch and between steps', async () => {
    let time = 10
    const fixture = createMemoryApplication({ nowMonoMs: () => time })
    const { deps, host, confirmation } = spyDeps(fixture)
    const budget = { ...fixture.budget, deadlineMonoMs: 10 }
    const session = { ...fixture.session(), budget }
    const command = app.addRootCommand(fixture.candidate('/workspace/new'), 'inherit')
    const request = asId('budget')
    expectFailure(await app.listRoots(deps, session), 'timeout')
    expectFailure(await app.getRootReceipt(deps, { ...session, request }), 'timeout')
    expectFailure(await app.proposeRootCommand(deps, { ...session, command }), 'timeout')
    expect(host.profile).not.toHaveBeenCalled()
    time = 9
    const plan = unwrap(await app.proposeRootCommand(deps, { ...session, command }))
    const interaction = fixture.interaction(plan.id)
    confirmation.approve.mockImplementationOnce(async (...args) => {
      const result = await fixture.confirmation.approve(...args)
      time = 10
      return result
    })
    expectFailure(await app.confirmAndSubmitRootPlan(deps, { plan, interaction, request, budget }), 'timeout')
    expect(confirmation.submit).not.toHaveBeenCalled()
    expect(fixture.state.records(fixture.key)).toHaveLength(0)
    time = 9
    host.profile.mockImplementationOnce(run => {
      fixture.abort()
      return fixture.host.profile(run)
    })
    expectFailure(await app.listRoots(deps, session), 'cancelled')
    expectFailure(await app.getRootReceipt(deps, { ...session, request }), 'cancelled')
  })

  it('rejects retired Hosts and rotated Sessions before confirmation or submission', async () => {
    const fixture = createMemoryApplication()
    const command = app.addRootCommand(fixture.candidate('/workspace/new'), 'inherit')
    const plan = unwrap(await app.proposeRootCommand(fixture.deps, { ...fixture.session(), command }))
    const interaction = fixture.interaction(plan.id)
    fixture.rotate()
    expectFailure(await app.approveRootPlan(fixture.deps, {
      planId: plan.id, interaction, budget: fixture.budget,
    }), 'session-stale')
    expectFailure(fixture.host.invocation(fixture.host.currentDispatch, fixture.origin), 'dispatch-stale')
    const next = await proposeAndApprove(fixture, command)
    fixture.host.retireRun()
    expectFailure(await app.submitRootPlan(fixture.deps, {
      planId: next.plan.id, token: next.token, request: asId('stale'), budget: fixture.budget,
    }), 'run-stale')
    expectFailure(await app.proposeRootCommand(fixture.deps, { ...fixture.session(), command }), 'run-stale')
    expect(fixture.state.records(fixture.key)).toHaveLength(0)

    const retiredBeforeApprove = createMemoryApplication()
    const retirePlan = unwrap(await app.proposeRootCommand(retiredBeforeApprove.deps, {
      ...retiredBeforeApprove.session(),
      command: app.addRootCommand(retiredBeforeApprove.candidate('/workspace/retire'), 'inherit'),
    }))
    retiredBeforeApprove.host.retireRun()
    expectFailure(await app.approveRootPlan(retiredBeforeApprove.deps, {
      planId: retirePlan.id,
      interaction: retiredBeforeApprove.interaction(retirePlan.id),
      budget: retiredBeforeApprove.budget,
    }), 'run-stale')
    expect(retiredBeforeApprove.state.records(retiredBeforeApprove.key)).toHaveLength(0)

    const rotatedBeforeSubmit = createMemoryApplication()
    const rotatedFlow = await proposeAndApprove(rotatedBeforeSubmit, app.addRootCommand(
      rotatedBeforeSubmit.candidate('/workspace/rotate-submit'),
      'inherit',
    ))
    rotatedBeforeSubmit.rotate()
    expectFailure(await app.submitRootPlan(rotatedBeforeSubmit.deps, {
      planId: rotatedFlow.plan.id,
      token: rotatedFlow.token,
      request: asId('rotate-submit'),
      budget: rotatedBeforeSubmit.budget,
    }), 'session-stale')
    expect(rotatedBeforeSubmit.state.records(rotatedBeforeSubmit.key)).toHaveLength(0)
  })

  it('detects profile rebind and drift before approval or submission', async () => {
    const drifts: Array<Partial<Profile>> = [
      { bindingEpoch: asU64('2') },
      { anchor: asHash('f'.repeat(64)) },
      { id: asId('other-profile') },
      { run: asId('other-run') },
      { store: asStoreId('store-other') },
    ]
    for (const overrides of drifts) {
      const beforeApprove = createMemoryApplication()
      const planBefore = unwrap(await app.proposeRootCommand(beforeApprove.deps, {
        ...beforeApprove.session(),
        command: app.addRootCommand(beforeApprove.candidate('/workspace/drift-approve'), 'inherit'),
      }))
      beforeApprove.host.rebindProfile(overrides)
      expectFailure(await app.approveRootPlan(beforeApprove.deps, {
        planId: planBefore.id,
        interaction: beforeApprove.interaction(planBefore.id),
        budget: beforeApprove.budget,
      }), 'session-stale')
      expect(beforeApprove.confirmation.approvalCount).toBe(0)
      expect(beforeApprove.state.records(beforeApprove.key)).toHaveLength(0)

      const beforeSubmit = createMemoryApplication()
      const flow = await proposeAndApprove(beforeSubmit, app.addRootCommand(
        beforeSubmit.candidate('/workspace/drift-submit'),
        'inherit',
      ))
      beforeSubmit.host.rebindProfile(overrides)
      expectFailure(await app.submitRootPlan(beforeSubmit.deps, {
        planId: flow.plan.id,
        token: flow.token,
        request: beforeSubmit.state.nextId(),
        budget: beforeSubmit.budget,
      }), 'session-stale')
    expect(beforeSubmit.state.records(beforeSubmit.key)).toHaveLength(0)
    expect(beforeSubmit.state.version.rev).toBe(asU64('0'))
    }
  })

  it('rejects Profile identity drift during pending queries', async () => {
    const drifts: Array<Partial<Profile>> = [
      { id: asId('other-profile') },
      { store: asStoreId('store-other') },
      { bindingEpoch: asU64('2') },
      { anchor: asHash('e'.repeat(64)) },
      { run: asId('other-run') },
    ]
    for (const drift of drifts) {
      const fixture = createMemoryApplication()
      const { deps, host } = spyDeps(fixture)
      host.profile
        .mockReturnValueOnce(ports.ok({ ...fixture.profile }))
        .mockReturnValueOnce(ports.ok({ ...fixture.profile, ...drift }))
      expectFailure(await app.listRoots(deps, fixture.session()), 'session-stale')
    }
  })

  it('refuses stale or mismatched Host and Session responses', async () => {
    const fixture = createMemoryApplication()
    const { deps, host } = spyDeps(fixture)
    host.origin.mockReturnValueOnce(ports.ok({ ...fixture.origin, hostRun: asId('other') }))
    expectFailure(await app.listRoots(deps, fixture.session()), 'session-stale')
    host.origin.mockReturnValueOnce(ports.ok(fixture.origin))
    host.origin.mockReturnValueOnce(ports.ok({ ...fixture.origin, epoch: asId('reused') }))
    expectFailure(await app.getRootReceipt(deps, { ...fixture.session(), request: asId('x') }), 'session-stale')
    host.profile.mockReturnValueOnce(ports.fail('profile-missing', 'missing'))
    expectFailure(await app.listRoots(deps, fixture.session()), 'profile-missing')
    host.origin.mockReturnValueOnce(ports.ok({ ...fixture.origin, session: asId('wrong-session') }))
    expectFailure(await app.listRoots(deps, fixture.session()), 'session-stale')
    host.origin.mockReturnValueOnce(ports.ok({
      ...fixture.origin,
      key: { ...fixture.origin.key, store: asStoreId('store-other') },
    }))
    expectFailure(await app.listRoots(deps, fixture.session()), 'session-stale')
    host.origin.mockReturnValueOnce(ports.ok(fixture.origin))
    host.origin.mockReturnValueOnce(ports.ok({ ...fixture.origin, policy: asHash('f'.repeat(64)) }))
    expectFailure(await app.listRoots(deps, fixture.session()), 'session-stale')
    host.origin.mockReturnValueOnce(ports.ok(fixture.origin))
    host.origin.mockReturnValueOnce(ports.ok({
      ...fixture.origin,
      key: { ...fixture.origin.key, primarySpelling: '/workspace/other' },
    }))
    expectFailure(await app.listRoots(deps, fixture.session()), 'session-stale')

    const view = unwrap(await app.listRoots(deps, fixture.session()))
    const otherKey = unwrap(createWorkspaceKey(asStoreId('store-other'), '/workspace/other'))
    expectFailure(await app.listRoots({
      ...deps,
      authority: { ...deps.authority, list: async () => ports.ok({ ...view, key: otherKey }) },
    }, fixture.session()), 'session-stale')
    expectFailure(await app.listRoots({
      ...deps,
      authority: {
        ...deps.authority,
        list: async () => ports.ok({ ...view, version: { ...view.version, hostRun: asId('other-run') } }),
      },
    }, fixture.session()), 'session-stale')
    const staleReceipt = {
      request: asId('other'),
      id: asId('receipt'),
      rev: asU64('0'),
      digest: asHash('1'.repeat(64)),
    }
    expectFailure(await app.getRootReceipt({
      ...deps,
      authority: { ...deps.authority, receipt: async () => ports.ok(staleReceipt) },
    }, { ...fixture.session(), request: asId('wanted') }), 'request-conflict')
    fixture.disposeSession()
    expectFailure(await app.listRoots(deps, fixture.session()), 'session-stale')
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
    expect(plan.summary).toEqual(['add', '/workspace/added', MEMORY_KEY.primarySpelling, 'none', 'read-write'])
    expect(plan.version).toEqual(MEMORY_STAMP)
    expect(appInstance.confirmation.plans.has(plan.id)).toBe(true)
    const stored = appInstance.confirmation.planRecord(plan.id)!
    expect(stored.plan).toEqual(plan)
    expect(app.verifyPlanDigest(plan, stored.canonical)).toBe(true)
    expect(app.canonicalJson(stored.canonical)).toContain('"domain":"multi-root-workspace.plan.v1"')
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
      membership: { memberId: seeded.id, spelling: '/workspace/original', alias: 'Old', skillsEnabled: false },
      grant: { canonical: '/workspace/original', access: 'read-only' },
    })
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
    expect(appInstance.state.records(appInstance.key).map(record => record.membership.memberId)).toEqual([second.id])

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
    appInstance.state.seedRoot(appInstance.key, {
      id: duplicate.id,
      canonical: '/workspace/dupe-b',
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
    expect(appInstance.state.records(appInstance.key)[0]?.grant.canonical).toBe('/workspace/access')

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
    expect(appInstance.state.records(appInstance.key)[0]?.membership.alias).toBe('Alpha')

    const clearFlow = await proposeAndApprove(appInstance, app.setRootAliasCommand(a.id, '   '))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: clearFlow.plan.id,
      token: clearFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect('alias' in (appInstance.state.records(appInstance.key)[0]?.membership ?? {})).toBe(false)

    const aliasIdFlow = await proposeAndApprove(appInstance, app.setRootAliasIdCommand(a.id, 'alpha-two'))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: aliasIdFlow.plan.id,
      token: aliasIdFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect(appInstance.state.records(appInstance.key)[0]?.membership.aliasId).toBe('alpha-two')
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
    expect(appInstance.state.records(appInstance.key)[0]?.membership.skillsEnabled).toBe(true)

    const orderFlow = await proposeAndApprove(appInstance, app.reorderRootCommand(c.id, a.id))
    unwrap(await app.submitRootPlan(appInstance.deps, {
      planId: orderFlow.plan.id,
      token: orderFlow.token,
      request: appInstance.state.nextId(),
      budget: appInstance.budget,
    }))
    expect(appInstance.state.records(appInstance.key).map(record => record.membership.memberId)).toEqual([c.id, a.id, b.id])

    const endFlow = await proposeAndApprove(appInstance, app.reorderRootCommand(c.id, null))
    unwrap(await appInstance.confirmation.submit(endFlow.plan.id, endFlow.token, appInstance.state.nextId(), appInstance.budget))
    expect(appInstance.state.records(appInstance.key).map(record => record.membership.memberId)).toEqual([a.id, b.id, c.id])

    const missingAnchor = await proposeAndApprove(appInstance, app.reorderRootCommand(a.id, asId('ghost')))
    expectFailure(await appInstance.confirmation.submit(
      missingAnchor.plan.id,
      missingAnchor.token,
      appInstance.state.nextId(),
      appInstance.budget,
    ), 'not-found')

    const unknownEdit: Change = { kind: 'alias', edit: asOpaque('unknown-edit'), origin: appInstance.origin }
    expectFailure(await appInstance.confirmation.propose(unknownEdit, appInstance.budget), 'invalid-ref')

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
    expectFailure(await appInstance.confirmation.propose(emptySelection, appInstance.budget), 'invalid-ref')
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
    ), 'authority-changed')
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
    expect(unwrap(outcomes[0]!)).toEqual(unwrap(outcomes[1]!))
    expectFailure(await appInstance.confirmation.submit(second.plan.id, second.token, request, appInstance.budget),
      'request-conflict')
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

  it('rejects single-use interactions that are reused or bound to another plan', async () => {
    const fixture = createMemoryApplication()
    const planA = unwrap(await app.proposeRootCommand(fixture.deps, {
      ...fixture.session(),
      command: app.addRootCommand(fixture.candidate('/workspace/interaction-a'), 'inherit'),
    }))
    const planB = unwrap(await app.proposeRootCommand(fixture.deps, {
      ...fixture.session(),
      command: app.addRootCommand(fixture.candidate('/workspace/interaction-b'), 'inherit'),
    }))
    const interactionA = fixture.interaction(planA.id)
    expectFailure(await app.approveRootPlan(fixture.deps, {
      planId: planB.id,
      interaction: interactionA,
      budget: fixture.budget,
    }), 'capability-invalid')
    unwrap(await app.approveRootPlan(fixture.deps, {
      planId: planA.id,
      interaction: interactionA,
      budget: fixture.budget,
    }))
    expectFailure(await app.approveRootPlan(fixture.deps, {
      planId: planA.id,
      interaction: interactionA,
      budget: fixture.budget,
    }), 'capability-invalid')
    expectFailure(await app.approveRootPlan(fixture.deps, {
      planId: planA.id,
      interaction: fixture.interaction(planA.id),
      budget: fixture.budget,
    }), 'capability-used')
    expect(fixture.state.records(fixture.key)).toHaveLength(0)
    expect(fixture.state.version.rev).toBe(asU64('0'))
  })

  it('rejects revision, target and member drift with plan-mismatch without changing state', async () => {
    const revision = createMemoryApplication()
    const revisionFlow = await proposeAndApprove(revision, app.addRootCommand(
      revision.candidate('/workspace/revision-drift'),
      'inherit',
    ))
    const revisionAfter = revision.state.bumpRevision()
    expectFailure(await revision.confirmation.submit(
      revisionFlow.plan.id,
      revisionFlow.token,
      revision.state.nextId(),
      revision.budget,
    ), 'plan-mismatch')
    expect(revision.state.version.rev).toBe(revisionAfter)
    expect(revision.state.records(revision.key)).toHaveLength(0)

    const target = createMemoryApplication()
    const candidate = target.candidate('/workspace/target-a')
    const targetFlow = await proposeAndApprove(target, app.addRootCommand(candidate, 'inherit'))
    target.state.seedCandidate(candidate, { canonical: '/workspace/target-b', exists: true, isDirectory: true })
    expectFailure(await target.confirmation.submit(
      targetFlow.plan.id,
      targetFlow.token,
      target.state.nextId(),
      target.budget,
    ), 'plan-mismatch')
    expect(target.state.version.rev).toBe(asU64('0'))
    expect(target.state.records(target.key)).toHaveLength(0)

    const member = createMemoryApplication()
    const root = member.state.seedRoot(member.key, {
      canonical: '/workspace/member-drift',
      access: 'inherit',
    })
    const memberFlow = await proposeAndApprove(member, app.setRootAccessCommand(root.id, 'read-only'))
    const current = member.state.records(member.key)[0]!
    member.state.setRecords(member.key, [{
      ...current,
      grant: { ...current.grant, access: 'read-write' },
    }])
    expectFailure(await member.confirmation.submit(
      memberFlow.plan.id,
      memberFlow.token,
      member.state.nextId(),
      member.budget,
    ), 'plan-mismatch')
    expect(member.state.version.rev).toBe(asU64('0'))
    expect(member.state.records(member.key)).toHaveLength(1)
  })

  it('handles idempotent retries, consumed nonces and concurrent distinct requests once', async () => {
    const appInstance = createMemoryApplication()
    const flow = await proposeAndApprove(appInstance, app.addRootCommand(
      appInstance.candidate('/workspace/idempotent'),
      'inherit',
    ))
    const request = asId('request-idempotent')
    const firstReceipt = unwrap(await appInstance.confirmation.submit(
      flow.plan.id,
      flow.token,
      request,
      appInstance.budget,
    ))
    const retried = unwrap(await appInstance.confirmation.submit(
      flow.plan.id,
      flow.token,
      request,
      appInstance.budget,
    ))
    expect(retried).toEqual(firstReceipt)
    expect(appInstance.state.records(appInstance.key)).toHaveLength(1)
    expect(appInstance.state.version.rev).toBe(asU64('1'))
    expectFailure(await appInstance.confirmation.submit(
      flow.plan.id,
      flow.token,
      asId('request-idempotent-other'),
      appInstance.budget,
    ), 'capability-used')
    expect(appInstance.state.records(appInstance.key)).toHaveLength(1)
    expect(appInstance.state.version.rev).toBe(asU64('1'))

    const second = await proposeAndApprove(appInstance, app.addRootCommand(
      appInstance.candidate('/workspace/idempotent-two'),
      'inherit',
    ))
    expectFailure(await appInstance.confirmation.submit(
      second.plan.id,
      second.token,
      request,
      appInstance.budget,
    ), 'request-conflict')
    expect(appInstance.state.records(appInstance.key)).toHaveLength(1)

    const nonceApp = createMemoryApplication()
    const planA = await proposeAndApprove(nonceApp, app.addRootCommand(
      nonceApp.candidate('/workspace/concurrent-a'),
      'inherit',
    ))
    const planB = await proposeAndApprove(nonceApp, app.addRootCommand(
      nonceApp.candidate('/workspace/concurrent-b'),
      'inherit',
    ))
    const recordB = nonceApp.confirmation.planRecord(planB.plan.id)!
    recordB.binding = {
      ...recordB.binding!,
      nonce: nonceApp.confirmation.planRecord(planA.plan.id)!.binding!.nonce,
    }
    const outcomes = await Promise.all([
      nonceApp.confirmation.submit(planA.plan.id, planA.token, asId('request-a'), nonceApp.budget),
      nonceApp.confirmation.submit(planB.plan.id, planB.token, asId('request-b'), nonceApp.budget),
    ])
    expect(outcomes.filter(outcome => outcome.ok)).toHaveLength(1)
    const failure = outcomes.find(outcome => !outcome.ok)
    expect(failure !== undefined && !failure.ok ? failure.error.code : undefined).toBe('capability-used')
    expect(nonceApp.state.records(nonceApp.key)).toHaveLength(1)
    expect(nonceApp.state.version.rev).toBe(asU64('1'))

    const samePlanApp = createMemoryApplication()
    const sameFlow = await proposeAndApprove(samePlanApp, app.addRootCommand(
      samePlanApp.candidate('/workspace/concurrent-same'),
      'inherit',
    ))
    const sameOutcomes = await Promise.all([
      samePlanApp.confirmation.submit(sameFlow.plan.id, sameFlow.token, asId('same-a'), samePlanApp.budget),
      samePlanApp.confirmation.submit(sameFlow.plan.id, sameFlow.token, asId('same-b'), samePlanApp.budget),
    ])
    expect(sameOutcomes.filter(outcome => outcome.ok)).toHaveLength(1)
    const sameFailure = sameOutcomes.find(outcome => !outcome.ok)
    expect(sameFailure !== undefined && !sameFailure.ok ? sameFailure.error.code : undefined).toBe('capability-used')
    expect(samePlanApp.state.records(samePlanApp.key)).toHaveLength(1)
    expect(samePlanApp.state.version.rev).toBe(asU64('1'))
  })

  it('binds confirmation to Profile, Store, generation, operation, target and digest and rechecks the plan before submission', async () => {
    const fixture = createMemoryApplication()
    const candidate = fixture.candidate('/workspace/confirmation-bound')
    const plan = unwrap(await app.proposeRootCommand(fixture.deps, {
      ...fixture.session(),
      command: app.addRootCommand(candidate, 'read-write'),
    }))
    const record = fixture.confirmation.planRecord(plan.id)!
    const expiresAt = new Date(MEMORY_NOW_MS + 60_000).toISOString()
    const binding = unwrap(app.createConfirmationBinding({
      plan,
      canonical: record.canonical,
      profile: fixture.profile,
      generation: fixture.state.version.gen,
      operation: 'add',
      target: candidate,
      expiresAt,
      nonce: fixture.state.nextId(),
    }))
    expect(binding).toMatchObject({
      planId: plan.id,
      planDigest: plan.digest,
      profile: fixture.profile.id,
      store: fixture.profile.store,
      generation: fixture.state.version.gen,
      operation: 'add',
      target: candidate,
      expiresAt,
    })
    const baseSubmission = {
      binding,
      plan,
      canonical: record.canonical,
      profile: fixture.profile,
      store: fixture.profile.store,
      generation: fixture.state.version.gen,
      operation: 'add' as const,
      target: candidate,
      now: new Date(MEMORY_NOW_MS + 30_000).toISOString(),
      consumed: false,
    }
    expect(app.validateConfirmationSubmission(baseSubmission)).toEqual({ ok: true, value: 'ready' })
    for (const [change, code] of [
      [{ binding: { ...binding, profile: asId('other-profile') } }, 'capability-scope-mismatch'],
      [{ binding: { ...binding, store: asStoreId('store-other') } }, 'capability-scope-mismatch'],
      [{ binding: { ...binding, generation: asU64('2') } }, 'capability-scope-mismatch'],
      [{ binding: { ...binding, operation: 'remove' as const } }, 'capability-scope-mismatch'],
      [{ binding: { ...binding, target: asOpaque('other-target') } }, 'capability-scope-mismatch'],
      [{ binding: { ...binding, planDigest: asHash('8'.repeat(64)) } }, 'plan-mismatch'],
    ] as const) {
      expectFailure(app.validateConfirmationSubmission({ ...baseSubmission, ...change }), code)
    }

    const interaction = fixture.interaction(plan.id)
    const token = unwrap(await app.approveRootPlan(fixture.deps, {
      planId: plan.id,
      interaction,
      budget: fixture.budget,
    }))
    const request = asId('confirmation-bound-request')
    const receipt = unwrap(await app.submitRootPlan(fixture.deps, {
      planId: plan.id,
      token,
      request,
      budget: fixture.budget,
    }))
    expect(receipt.digest).toBe(plan.digest)
    expect(fixture.state.version.rev).toBe(asU64('1'))
    expectFailure(await app.submitRootPlan(fixture.deps, {
      planId: plan.id,
      token,
      request: asId('confirmation-bound-other-request'),
      budget: fixture.budget,
    }), 'capability-used')
    expect(fixture.state.version.rev).toBe(asU64('1'))

    const drifted = createMemoryApplication()
    const driftedPlan = unwrap(await app.proposeRootCommand(drifted.deps, {
      ...drifted.session(),
      command: app.addRootCommand(drifted.candidate('/workspace/confirmation-drift'), 'inherit'),
    }))
    const driftedToken = unwrap(await app.approveRootPlan(drifted.deps, {
      planId: driftedPlan.id,
      interaction: drifted.interaction(driftedPlan.id),
      budget: drifted.budget,
    }))
    drifted.state.bumpRevision()
    expectFailure(await app.submitRootPlan(drifted.deps, {
      planId: driftedPlan.id,
      token: driftedToken,
      request: asId('confirmation-drift-request'),
      budget: drifted.budget,
    }), 'plan-mismatch')
    expect(drifted.state.records(drifted.key)).toHaveLength(0)
    expect(drifted.state.version.rev).toBe(asU64('1'))
  })

  it('cannot lift protected paths or create escalation through confirmation', async () => {
    const fixture = createMemoryApplication()
    fixture.state.addProtectedPath({ kind: 'dsh-home', path: '/home/dsh' })
    const candidate = fixture.candidate('/home/dsh/inside')
    const hostile = {
      kind: 'add',
      candidate,
      access: 'read-write',
      origin: {
        session: fixture.origin.session,
        epoch: fixture.origin.epoch,
        hostRun: fixture.origin.hostRun,
      },
      escalation: 'allowed-once',
      settings: { sessionMode: 'danger-full-access', mode: 'enhanced' },
      protectedHome: null,
    } as unknown as Change
    const plan = unwrap(await fixture.confirmation.propose(hostile, fixture.budget))
    expect(Object.keys(plan).sort()).toEqual(['digest', 'id', 'summary', 'version'])
    expect('escalation' in plan).toBe(false)
    const record = fixture.confirmation.planRecord(plan.id)!
    expect(app.canonicalJson(record.canonical)).not.toContain('escalation')
    expect(app.canonicalJson(record.canonical)).not.toContain('danger-full-access')
    const token = unwrap(await fixture.confirmation.approve(
      plan.id,
      fixture.interaction(plan.id),
      fixture.budget,
    ))
    expectFailure(await fixture.confirmation.submit(
      plan.id,
      token,
      fixture.state.nextId(),
      fixture.budget,
    ), 'protected-path')
    expect(fixture.state.records(fixture.key)).toHaveLength(0)
    expect(fixture.state.version.rev).toBe(asU64('0'))
    expectFailure(await fixture.confirmation.propose({
      kind: 'escalation',
      selection: asOpaque('escalation-1'),
    } as never, fixture.budget), 'capability-invalid')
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
    const lease = manual.leases.current!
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
    key: MEMORY_KEY,
    rootRef: overrides.id,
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
    expect(result.rows[1]?.effectiveAccess).toBeUndefined()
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

  it('filters rows by workspace key and matches scope by id and incarnation without path fallback', () => {
    const otherKey = unwrap(createWorkspaceKey(asStoreId('store-other'), '/workspace/other'))
    const rowA = classifiedRow({
      id: asId('view-inc-1'),
      key: MEMORY_KEY,
      canonical: '/workspace/same',
      recordedPath: '/workspace/same',
      state: 'available',
      access: 'inherit',
      incarnation: asId('incarnation-a'),
      position: 0,
    })
    const rowOther = classifiedRow({
      id: asId('view-other-key'),
      key: otherKey,
      canonical: '/workspace/same',
      recordedPath: '/workspace/same',
      state: 'available',
      access: 'inherit',
      incarnation: asId('incarnation-a'),
      position: 1,
    })
    expect(views.createView(MEMORY_KEY, MEMORY_STAMP, [rowA, rowOther]).rows.map(row => row.id))
      .toEqual([rowA.id])
    const scope: EffectiveScope = {
      key: MEMORY_KEY,
      primaryRoot: '/workspace/primary',
      roots: [
        {
          id: rowA.id,
          incarnation: asId('incarnation-b'),
          path: '/workspace/same',
          access: 'inherit',
          effective: 'full-access',
        },
        {
          id: asId('scope-other-id'),
          incarnation: asId('incarnation-a'),
          path: '/workspace/same',
          access: 'inherit',
          effective: 'read-write',
        },
      ],
      additionalRoots: ['/workspace/same'],
      writableRoots: ['/workspace/same'],
      deniedRoots: [],
      authority: 'available',
    }
    const stale = views.createRootsView({
      key: MEMORY_KEY,
      version: MEMORY_STAMP,
      primaryRoot: '/workspace/primary',
      sessionMode: 'workspace-write',
      mode: 'enhanced',
      scope,
      rows: [rowA, rowOther],
      limit: 16,
    })
    expect(stale.rows).toHaveLength(1)
    expect(stale.rows[0]?.id).toBe(rowA.id)
    expect(stale.rows[0]?.effectiveAccess).toBeUndefined()
    const matched = views.createRootsView({
      key: MEMORY_KEY,
      version: MEMORY_STAMP,
      primaryRoot: '/workspace/primary',
      sessionMode: 'workspace-write',
      mode: 'enhanced',
      scope: { ...scope, roots: [{ ...scope.roots[0]!, incarnation: rowA.incarnation! }] },
      rows: [rowA, rowOther],
      limit: 16,
    })
    expect(matched.rows).toHaveLength(1)
    expect(matched.rows[0]?.effectiveAccess).toBe('full-access')
    const mismatched = views.createRootsView({
      key: MEMORY_KEY,
      version: MEMORY_STAMP,
      primaryRoot: '/workspace/primary',
      sessionMode: 'workspace-write',
      mode: 'enhanced',
      scope: { ...scope, key: otherKey },
      rows: [rowA, rowOther],
      limit: 16,
    })
    expect(mismatched.authority).toBe('unavailable')
    expect(mismatched.unavailable).toBe('scope-mismatch')
    expect(mismatched.writableRoots).toEqual([])
    expect(mismatched.deniedRoots).toEqual([])
    expect('protectedHome' in mismatched).toBe(false)
    expect(mismatched.rows.map(row => row.id)).toEqual([rowA.id])
    expect(mismatched.rows[0]?.effectiveAccess).toBeUndefined()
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
    const viewA = unwrap(appInstance.storage.read(keyA, appInstance.leases.current!))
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
