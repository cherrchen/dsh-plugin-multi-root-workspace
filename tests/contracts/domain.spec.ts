import { describe, expect, it } from 'vitest'
import {
  canWriteInScope,
  classifyLegacyRoots,
  classifyRoots,
  compileCapabilityRules,
  createSessionOrigin,
  createStoreId,
  createWorkspaceKey,
  decodeStoredAccess,
  effectiveAccess,
  enhancedRemedy,
  evaluateCapabilityNeed,
  evaluateCondition,
  evaluateWriteAccess,
  isAbsolutePath,
  isCapabilityDenial,
  isEscalationValid,
  isLosslessText,
  isPathUnder,
  isSamePath,
  isSha256Hex,
  isToolCapped,
  isValidUuid,
  isWindowsNetworkOrDevicePath,
  narrowToolCap,
  originKey,
  originRef,
  parseCanonicalU64,
  pathRelation,
  projectEffectiveScope,
  protectedOverlap,
  reservedRootBoundary,
  resolveCapabilitySet,
  sameAuthorizationIncarnation,
  validateAccessChange,
  validateCanonicalPath,
  validateCondition,
  validateRelativeComponents,
  validateRevive,
  validateRootGeometry,
  validateRootLimit,
  workspaceKeyEquals,
} from '../../packages/domain/src/index.ts'
import type {
  Access,
  AuthorizationIncarnation,
  CapabilityId,
  CapabilityNeed,
  CapabilityRule,
  ClassifiedRoot,
  Condition,
  EscalationGrant,
  Fact,
  Id,
  Mode,
  ModeContext,
  ModeRemedy,
  ProtectedBoundary,
  WriteAccessInput,
  WriteDecision,
  RootObservation,
  RootAggregate,
  Hash,
  SessionMode,
  StoreId,
  StoredRootRecord,
  U64,
  Verdict,
  WorkspaceKey,
} from '../../packages/domain/src/index.ts'

const id = (value: string): Id => value as Id
const store = (value: string): StoreId => value as StoreId
const cap = (value: string): CapabilityId => value as CapabilityId
const u64 = (value: string): U64 => value as U64

function mustOk<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }): T {
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.error)}`)
  return result.value
}

function errorOf<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly code: string; readonly detail?: Readonly<Record<string, string>> } }): { readonly code: string; readonly detail?: Readonly<Record<string, string>> } {
  if (result.ok) throw new Error('expected failure')
  return result.error
}

function key(primarySpelling = '/work/a', storeId = 'store-1'): WorkspaceKey {
  return mustOk(createWorkspaceKey(store(storeId), primarySpelling))
}

function record(overrides: Partial<StoredRootRecord> & { id?: Id; path?: string } = {}): StoredRootRecord {
  const hasExplicitGrant = 'recordedPath' in overrides
    || 'readOnlyRecordedPath' in overrides
    || 'readWriteRecordedPath' in overrides
  return {
    id: id('root-1'),
    path: '/extra',
    ...(hasExplicitGrant ? {} : { recordedPath: '/extra' }),
    addedAt: '2026-09-12T00:00:00.000Z',
    ...overrides,
  }
}

function obs(overrides: Partial<RootObservation> = {}): RootObservation {
  return {
    canonical: '/extra',
    status: 'present',
    identity: 'same',
    ...overrides,
  }
}

function classified(overrides: {
  [K in keyof ClassifiedRoot]?: ClassifiedRoot[K] | undefined
} = {}): ClassifiedRoot {
  const present: Record<string, unknown> = {
    id: id('root-1'),
    key: key('/primary'),
    rootRef: id('ref-1'),
    access: 'inherit',
    recordedPath: '/extra',
    canonical: '/extra',
    state: 'available',
    denyBoundary: '/extra',
    position: 0,
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete present[name]
    else present[name] = value
  }
  if (!Object.prototype.hasOwnProperty.call(overrides, 'denyBoundary')) {
    if (present.state === 'invalid' || present.recordedPath === undefined) delete present.denyBoundary
    else present.denyBoundary = present.recordedPath
  }
  return present as unknown as ClassifiedRoot
}

function decisionCode(decision: WriteDecision): string | undefined {
  return decision.allowed ? undefined : decision.denial.code
}

function escalation(overrides: Partial<EscalationGrant> = {}): EscalationGrant {
  return {
    kind: 'allowed-once',
    reason: 'escalate sandbox to danger-full-access: just testing',
    callId: 'call-1',
    standingMode: 'workspace-write',
    ...overrides,
  }
}

function factCondition(fact: Fact, equals: boolean): Condition {
  return { fact, equals }
}

function wrapAll(inner: Condition, times: number): Condition {
  let current = inner
  for (let index = 0; index < times; index += 1) current = { all: [current] }
  return current
}

describe('identity helpers', () => {
  it('accepts lossless strings and rejects isolated surrogates', () => {
    expect(isLosslessText('abc')).toBe(true)
    expect(isLosslessText('')).toBe(true)
    expect(isLosslessText('emoji 😀')).toBe(true)
    expect(isLosslessText('\ud800')).toBe(false)
    expect(isLosslessText('x\udc00')).toBe(false)
    expect(isLosslessText('\ud800x')).toBe(false)
    expect(isLosslessText('e\u0301')).toBe(true)
    expect(isLosslessText(12 as unknown as string)).toBe(false)
  })

  it('validates uuid hex case and shape', () => {
    expect(isValidUuid('00000000-0000-4000-8000-000000000001')).toBe(true)
    expect(isValidUuid('AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE')).toBe(true)
    expect(isValidUuid('00000000-0000-4000-8000-00000000000')).toBe(false)
    expect(isValidUuid('not-a-uuid')).toBe(false)
    expect(isValidUuid(123 as unknown as string)).toBe(false)
  })

  it('validates lowercase sha256 hex', () => {
    expect(isSha256Hex('a'.repeat(64))).toBe(true)
    expect(isSha256Hex('A'.repeat(64))).toBe(false)
    expect(isSha256Hex('a'.repeat(63))).toBe(false)
    expect(isSha256Hex('a'.repeat(65))).toBe(false)
    expect(isSha256Hex(123 as unknown as string)).toBe(false)
  })

  it('parses canonical u64 values and rejects non-canonical or overflowing values', () => {
    expect(mustOk(parseCanonicalU64('0'))).toBe('0')
    expect(mustOk(parseCanonicalU64('1'))).toBe('1')
    expect(mustOk(parseCanonicalU64('18446744073709551615'))).toBe('18446744073709551615')
    for (const bad of ['', '00', '01', '-1', '+1', ' 1', '1.0', '18446744073709551616', '999999999999999999999']) {
      expect(errorOf(parseCanonicalU64(bad)).code, bad).toBe('invalid-u64')
    }
    expect(errorOf(parseCanonicalU64(12 as unknown as string)).code).toBe('invalid-u64')
  })

  it('creates store ids and rejects empty or lossy values', () => {
    expect(mustOk(createStoreId('store-1'))).toBe('store-1')
    expect(errorOf(createStoreId('')).code).toBe('invalid-store-id')
    expect(errorOf(createStoreId('\ud800')).code).toBe('invalid-store-id')
    expect(errorOf(createStoreId(1 as unknown as string)).code).toBe('invalid-store-id')
  })

  it('creates workspace keys preserving bytes and rejects bad spellings', () => {
    const upper = mustOk(createWorkspaceKey(store('s'), 'C:\\Work\\A'))
    const lower = mustOk(createWorkspaceKey(store('s'), 'c:\\work\\a'))
    expect(upper.primarySpelling).toBe('C:\\Work\\A')
    expect(lower.primarySpelling).toBe('c:\\work\\a')
    expect(upper.primarySpelling).not.toBe(lower.primarySpelling)
    const composed = mustOk(createWorkspaceKey(store('s'), 'caf\u00e9'))
    const decomposed = mustOk(createWorkspaceKey(store('s'), 'cafe\u0301'))
    expect(workspaceKeyEquals(composed, decomposed)).toBe(false)
    expect(workspaceKeyEquals(composed, mustOk(createWorkspaceKey(store('s'), 'caf\u00e9')))).toBe(true)
    expect(workspaceKeyEquals(composed, mustOk(createWorkspaceKey(store('other'), 'caf\u00e9')))).toBe(false)
    expect(errorOf(createWorkspaceKey(store('s'), '')).code).toBe('invalid-primary-spelling')
    expect(errorOf(createWorkspaceKey(store('s'), '\udc00')).code).toBe('invalid-primary-spelling')
    expect(errorOf(createWorkspaceKey(store(''), '/x')).code).toBe('invalid-store-id')
  })

  it('validates session origins and keeps effectiveCwd separate from the key', () => {
    const base = {
      hostRun: id('run-1'),
      sessionId: id('session-1'),
      sessionEpoch: id('epoch-1'),
      primarySpelling: '/work/a',
      profile: id('profile-1'),
    }
    const origin = mustOk(createSessionOrigin({
      ...base,
      agent: id('agent-1'),
      effectiveCwd: '/work/a/sub',
    }))
    expect(origin.primarySpelling).toBe('/work/a')
    expect(origin.effectiveCwd).toBe('/work/a/sub')
    expect(origin.agent).toBe('agent-1')
    expect(originRef(origin)).toEqual({ session: id('session-1'), epoch: id('epoch-1'), hostRun: id('run-1') })
    const storeId = mustOk(createStoreId('store-1'))
    const key1 = originKey(storeId, origin)
    const other = mustOk(createSessionOrigin({ ...base, effectiveCwd: '/somewhere/else' }))
    const key2 = originKey(storeId, other)
    expect(key1).toEqual(key2)
    expect(key1.primarySpelling).toBe('/work/a')
    const noOptionals = mustOk(createSessionOrigin(base))
    expect('agent' in noOptionals).toBe(false)
    expect('effectiveCwd' in noOptionals).toBe(false)
  })

  it('rejects each invalid origin component', () => {
    const base = {
      hostRun: id('run-1'),
      sessionId: id('session-1'),
      sessionEpoch: id('epoch-1'),
      primarySpelling: '/work/a',
      profile: id('profile-1'),
    }
    expect(errorOf(createSessionOrigin({ ...base, hostRun: id('') })).code).toBe('invalid-origin')
    expect(errorOf(createSessionOrigin({ ...base, sessionId: id('') })).code).toBe('invalid-origin')
    expect(errorOf(createSessionOrigin({ ...base, sessionEpoch: id('') })).code).toBe('invalid-origin')
    expect(errorOf(createSessionOrigin({ ...base, profile: id('') })).code).toBe('invalid-origin')
    expect(errorOf(createSessionOrigin({ ...base, hostRun: id('\ud800') })).code).toBe('invalid-origin')
    expect(errorOf(createSessionOrigin({ ...base, primarySpelling: '' })).code).toBe('invalid-primary-spelling')
    expect(errorOf(createSessionOrigin({ ...base, primarySpelling: '\ud800' })).code).toBe('invalid-primary-spelling')
    expect(errorOf(createSessionOrigin({ ...base, agent: id('') })).code).toBe('invalid-origin')
    expect(errorOf(createSessionOrigin({ ...base, effectiveCwd: '' })).code).toBe('invalid-effective-cwd')
    expect(errorOf(createSessionOrigin({ ...base, effectiveCwd: '\ud800' })).code).toBe('invalid-effective-cwd')
  })
})

describe('path geometry', () => {
  it('recognizes Windows network/device paths in either slash mix', () => {
    for (const value of ['\\\\server\\share', '//server/share', '\\\\?\\C:\\x', '\\\\.\\pipe\\x', '/\\mixed']) {
      expect(isWindowsNetworkOrDevicePath(value), value).toBe(true)
    }
    for (const value of ['C:\\x', '/home/x', 'relative', '', '/']) {
      expect(isWindowsNetworkOrDevicePath(value), value).toBe(false)
    }
  })

  it('validates canonical POSIX paths without rewriting', () => {
    expect(mustOk(validateCanonicalPath('/'))).toBe('/')
    expect(mustOk(validateCanonicalPath('/home/user'))).toBe('/home/user')
    expect(mustOk(validateCanonicalPath('/home/User/Case'))).toBe('/home/User/Case')
    for (const bad of ['', 'relative/path', '.', '..', '/a/../b', '/a/./b', '/a/', '/a//b', '//server/share', '/a\0b']) {
      expect(errorOf(validateCanonicalPath(bad)).code, bad).toBe('not-absolute')
    }
    expect(errorOf(validateCanonicalPath(7 as unknown as string)).code).toBe('not-absolute')
  })

  it('validates canonical Windows paths, rejecting network/device and relative spellings', () => {
    expect(mustOk(validateCanonicalPath('C:\\', 'win32'))).toBe('C:\\')
    expect(mustOk(validateCanonicalPath('C:/', 'win32'))).toBe('C:/')
    expect(mustOk(validateCanonicalPath('C:\\Work\\Case', 'win32'))).toBe('C:\\Work\\Case')
    expect(mustOk(validateCanonicalPath('c:/work/case', 'win32'))).toBe('c:/work/case')
    for (const bad of ['', 'C:', 'C:relative', '\\a\\b', '/a/b', 'C:\\a\\', 'C:/a/', 'C:\\a\\\\b', 'C:\\a\\.\\b', 'C:\\a\\..\\b']) {
      expect(errorOf(validateCanonicalPath(bad, 'win32')).code, bad).toBe('not-absolute')
    }
    for (const bad of ['\\\\server\\share', '//server/share', '\\\\?\\C:\\x', '\\\\.\\pipe\\x', '/\\mixed']) {
      expect(errorOf(validateCanonicalPath(bad, 'win32')).code, bad).toBe('unsupported-path')
    }
    expect(errorOf(validateCanonicalPath('C:\\a\0b', 'win32')).code).toBe('not-absolute')
  })

  it('checks lexical absoluteness for host config values', () => {
    expect(isAbsolutePath('/home/u')).toBe(true)
    expect(isAbsolutePath('/')).toBe(true)
    expect(isAbsolutePath('relative')).toBe(false)
    expect(isAbsolutePath('')).toBe(false)
    expect(isAbsolutePath('/home/\0bad')).toBe(false)
    expect(isAbsolutePath('C:\\home', 'win32')).toBe(true)
    expect(isAbsolutePath('C:/home', 'win32')).toBe(true)
    expect(isAbsolutePath('C:home', 'win32')).toBe(false)
    expect(isAbsolutePath('//server/share', 'win32')).toBe(false)
    expect(isAbsolutePath('\\\\server\\share', 'win32')).toBe(false)
    expect(isAbsolutePath('C:\\\0x', 'win32')).toBe(false)
    expect(isAbsolutePath('/home', 'win32')).toBe(false)
  })

  it('validates relative components and returns a defensive copy', () => {
    const input = ['docs', 'spec.md']
    const result = mustOk(validateRelativeComponents(input))
    expect(result).toEqual(input)
    expect(result).not.toBe(input)
    for (const bad of [[], [''], ['.'], ['..'], ['a/b'], ['a\\b'], ['a\0b'], ['ok', ''], [1 as unknown as string]]) {
      expect(errorOf(validateRelativeComponents(bad)).code, JSON.stringify(bad)).toBe('invalid-relative-components')
    }
    expect(errorOf(validateRelativeComponents('x' as unknown as readonly string[])).code).toBe('invalid-relative-components')
  })

  it('computes POSIX path relations with safe trailing separators', () => {
    expect(pathRelation('/a', '/a')).toBe('same')
    expect(pathRelation('/a/', '/a')).toBe('same')
    expect(pathRelation('/', '/')).toBe('same')
    expect(pathRelation('/a', '/a/b')).toBe('contains')
    expect(pathRelation('/a/', '/a/b/')).toBe('contains')
    expect(pathRelation('/', '/a')).toBe('contains')
    expect(pathRelation('/a/b', '/a')).toBe('inside')
    expect(pathRelation('/a/b/', '/a/')).toBe('inside')
    expect(pathRelation('/a', '/b')).toBe('disjoint')
    expect(pathRelation('/ab', '/a')).toBe('disjoint')
    expect(pathRelation('', '/a')).toBe('disjoint')
    expect(pathRelation('', '')).toBe('same')
    expect(pathRelation('/a', '/')).toBe('inside')
    expect(pathRelation('/', '/a')).toBe('contains')
    expect(isSamePath('/a/', '/a')).toBe(true)
    expect(isSamePath('/A', '/a')).toBe(false)
    expect(isPathUnder('/a', '/a')).toBe(true)
    expect(isPathUnder('/a/b', '/a')).toBe(true)
    expect(isPathUnder('/a', '/a/b')).toBe(false)
  })

  it('computes Windows path relations case-insensitively and separator-normalized', () => {
    expect(pathRelation('C:\\Work', 'c:/work', 'win32')).toBe('same')
    expect(pathRelation('C:\\Work\\', 'c:/work/', 'win32')).toBe('same')
    expect(pathRelation('C:\\', 'C:\\', 'win32')).toBe('same')
    expect(pathRelation('C:\\Work', 'C:\\Work\\Sub', 'win32')).toBe('contains')
    expect(pathRelation('C:\\Work\\Sub', 'c:\\work', 'win32')).toBe('inside')
    expect(pathRelation('C:\\Work', 'D:\\Work', 'win32')).toBe('disjoint')
    expect(isSamePath('C:\\Foo', 'c:/foo', 'win32')).toBe(true)
    expect(isPathUnder('C:\\Work\\A', 'c:/work', 'win32')).toBe(true)
    expect(isPathUnder('c:/work', 'C:\\Work', 'win32')).toBe(true)
    expect(isPathUnder('C:\\Workspace', 'C:\\Work', 'win32')).toBe(false)
  })

  it('finds protected overlaps in all three directions', () => {
    const boundaries: readonly ProtectedBoundary[] = [
      { kind: 'dsh-home', path: '/home/u/.dsh' },
      { kind: 'registry-medium', path: '/var/lib/store' },
      { kind: 'registry-lease', path: '/run/lock' },
    ]
    expect(protectedOverlap('/home/u/.dsh', boundaries)).toEqual(boundaries[0])
    expect(protectedOverlap('/home/u/.dsh/profiles', boundaries)).toEqual(boundaries[0])
    expect(protectedOverlap('/home/u', boundaries)).toEqual(boundaries[0])
    expect(protectedOverlap('/elsewhere', boundaries)).toBeUndefined()
    expect(protectedOverlap('c:/home/u/.dsh', boundaries, 'win32')).toBeUndefined()
  })
})

describe('validateRootGeometry', () => {
  const base = {
    candidate: { canonical: '/extra', exists: true, isDirectory: true },
    primaryRoot: '/primary',
  }

  it('accepts a valid directory and returns canonical/recordedPath', () => {
    expect(mustOk(validateRootGeometry(base))).toEqual({ canonical: '/extra', recordedPath: '/extra' })
    expect(mustOk(validateRootGeometry({ ...base, existingBoundaries: ['/other'] })).canonical).toBe('/extra')
    expect(mustOk(validateRootGeometry({ ...base, protectedPaths: [{ kind: 'dsh-home', path: '/home/u' }] })).recordedPath).toBe('/extra')
  })

  it('rejects invalid candidate spellings before existence checks', () => {
    expect(errorOf(validateRootGeometry({ ...base, candidate: { canonical: 'relative', exists: false, isDirectory: false } })).code).toBe('not-absolute')
    expect(errorOf(validateRootGeometry({ ...base, candidate: { canonical: '/extra/', exists: false, isDirectory: false } })).code).toBe('not-absolute')
    expect(errorOf(validateRootGeometry({
      ...base,
      candidate: { canonical: '\\\\server\\share', exists: false, isDirectory: false },
      platform: 'win32',
    })).code).toBe('unsupported-path')
  })

  it('rejects missing paths and non-directories before primary validation', () => {
    expect(errorOf(validateRootGeometry({ ...base, primaryRoot: 'relative', candidate: { canonical: '/extra', exists: false, isDirectory: false } })).code).toBe('missing')
    expect(errorOf(validateRootGeometry({ ...base, primaryRoot: 'relative', candidate: { canonical: '/extra', exists: true, isDirectory: false } })).code).toBe('not-a-directory')
    const invalidPrimary = validateRootGeometry({ ...base, primaryRoot: 'relative' })
    expect(errorOf(invalidPrimary).code).toBe('invalid-record')
    expect(errorOf(invalidPrimary).detail).toEqual({ reference: 'relative' })
  })

  it('checks protected paths before primary overlap/equality and reports conflict detail', () => {
    const protectedPaths: readonly ProtectedBoundary[] = [{ kind: 'dsh-home', path: '/extra' }]
    const protectedResult = validateRootGeometry({
      ...base,
      candidate: { canonical: '/extra', exists: true, isDirectory: true },
      primaryRoot: '/extra',
      protectedPaths,
    })
    expect(errorOf(protectedResult)).toMatchObject({
      code: 'protected-path',
      detail: { conflict: '/extra', reference: '/extra' },
    })
    expect(errorOf(validateRootGeometry({
      ...base,
      candidate: { canonical: '/parent', exists: true, isDirectory: true },
      protectedPaths: [{ kind: 'registry-lease', path: '/parent/child' }],
    })).code).toBe('protected-path')
  })

  it('distinguishes equals-primary from primary-overlap in both directions', () => {
    const eq = validateRootGeometry({ ...base, candidate: { canonical: '/primary', exists: true, isDirectory: true }, primaryRoot: '/primary' })
    expect(errorOf(eq)).toMatchObject({ code: 'equals-primary', detail: { conflict: '/primary', reference: '/primary' } })
    const inside = validateRootGeometry({ ...base, candidate: { canonical: '/primary/sub', exists: true, isDirectory: true } })
    expect(errorOf(inside)).toMatchObject({ code: 'primary-overlap', detail: { conflict: '/primary', reference: '/primary/sub' } })
    const contains = validateRootGeometry({ ...base, candidate: { canonical: '/', exists: true, isDirectory: true } })
    expect(errorOf(contains).code).toBe('primary-overlap')
  })

  it('checks all duplicates before any nested relation', () => {
    const duplicateFirst = validateRootGeometry({
      ...base,
      candidate: { canonical: '/a/b', exists: true, isDirectory: true },
      existingBoundaries: ['/a', '/a/b'],
    })
    expect(errorOf(duplicateFirst).code).toBe('duplicate')
    expect(errorOf(duplicateFirst).detail).toEqual({ conflict: '/a/b', reference: '/a/b' })
    const nested = validateRootGeometry({
      ...base,
      candidate: { canonical: '/a/b', exists: true, isDirectory: true },
      existingBoundaries: ['/a'],
    })
    expect(errorOf(nested)).toMatchObject({ code: 'nested', detail: { conflict: '/a', reference: '/a/b' } })
    const contains = validateRootGeometry({
      ...base,
      candidate: { canonical: '/a', exists: true, isDirectory: true },
      existingBoundaries: ['/a/b'],
    })
    expect(errorOf(contains)).toMatchObject({ code: 'nested', detail: { conflict: '/a/b', reference: '/a' } })
  })

  it('uses platform case conventions for geometry checks', () => {
    const result = validateRootGeometry({
      candidate: { canonical: 'C:\\Work\\Extra', exists: true, isDirectory: true },
      primaryRoot: 'c:\\work',
      platform: 'win32',
    })
    expect(errorOf(result).code).toBe('primary-overlap')
    expect(errorOf(validateRootGeometry({
      candidate: { canonical: 'C:\\Other', exists: true, isDirectory: true },
      primaryRoot: 'c:\\work',
      existingBoundaries: ['c:\\other'],
      platform: 'win32',
    })).code).toBe('duplicate')
    expect(mustOk(validateRootGeometry({
      candidate: { canonical: 'C:\\Other', exists: true, isDirectory: true },
      primaryRoot: 'c:\\work',
      existingBoundaries: ['D:\\Elsewhere'],
      platform: 'win32',
    })).canonical).toBe('C:\\Other')
  })
})

describe('validateAccessChange, validateRevive, validateRootLimit', () => {
  it('allows same access and downgrades to read-only in every state', () => {
    expect(mustOk(validateAccessChange(classified({ access: 'inherit' }), 'inherit'))).toEqual({ access: 'inherit' })
    for (const state of ['available', 'missing', 'redirected', 'invalid', 'withheld'] as const) {
      const current = classified({ access: 'read-write', state })
      expect(mustOk(validateAccessChange(current, 'read-only'))).toEqual({ access: 'read-only' })
    }
    expect(mustOk(validateAccessChange(classified({ access: undefined, state: 'invalid' }), 'read-only'))).toEqual({ access: 'read-only' })
  })

  it('requires availability for widening or non-read-only changes', () => {
    for (const state of ['missing', 'redirected', 'invalid', 'withheld'] as const) {
      const current = classified({ access: 'read-only', state })
      expect(errorOf(validateAccessChange(current, 'read-write')).code).toBe('root-unavailable')
      expect(errorOf(validateAccessChange(classified({ access: 'inherit', state }), 'read-write')).code).toBe('root-unavailable')
      expect(errorOf(validateAccessChange(classified({ access: 'read-write', state }), 'inherit')).code).toBe('root-unavailable')
    }
    const available = classified({ state: 'available' })
    for (const next of ['inherit', 'read-only', 'read-write'] as const) {
      expect(mustOk(validateAccessChange(classified({ access: 'read-only' }), next))).toEqual({ access: next })
    }
    expect(mustOk(validateAccessChange(classified({ access: 'read-only' }), 'inherit'))).toEqual({ access: 'inherit' })
    expect(mustOk(validateAccessChange(available, 'read-write'))).toEqual({ access: 'read-write' })
    expect(errorOf(validateAccessChange(available, 'bogus' as Access)).code).toBe('invalid-access')
  })

  it('revives only to a present recorded boundary and target', () => {
    const current = classified({ state: 'missing', recordedPath: '/a', denyBoundary: '/a' })
    expect(mustOk(validateRevive(current, '/a'))).toEqual({ recordedPath: '/a' })
    expect(mustOk(validateRevive(current, '/a/', 'linux'))).toEqual({ recordedPath: '/a' })
    expect(errorOf(validateRevive(current, '/b')).code).toBe('revive-target-changed')
    expect(errorOf(validateRevive(classified({ denyBoundary: undefined }), '/a')).code).toBe('revive-target-changed')
    expect(errorOf(validateRevive(classified({ recordedPath: undefined }), '/a')).code).toBe('revive-target-changed')
    expect(errorOf(validateRevive(classified({ denyBoundary: '/b', recordedPath: '/a' }), '/a')).code).toBe('revive-target-changed')
    expect(mustOk(validateRevive(
      classified({ state: 'redirected', recordedPath: 'C:\\A', denyBoundary: 'C:\\A' }),
      'c:/a',
      'win32',
    ))).toEqual({ recordedPath: 'C:\\A' })
  })

  it('enforces valid limits, counts, and revive exemption', () => {
    expect(mustOk(validateRootLimit({ count: 0, limit: 1, revive: false }))).toBe(true)
    expect(mustOk(validateRootLimit({ count: 4, limit: 4, revive: true }))).toBe(true)
    expect(errorOf(validateRootLimit({ count: 4, limit: 4, revive: false })).code).toBe('root-limit-reached')
    expect(errorOf(validateRootLimit({ count: 5, limit: 4, revive: false })).code).toBe('root-limit-reached')
    for (const limit of [0, 1.5, 65, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(errorOf(validateRootLimit({ count: 0, limit, revive: false })).code, String(limit)).toBe('config-invalid')
    }
  })
})

describe('root model and stored access', () => {
  it('compares authorization incarnations exactly, distinguishing optional fields', () => {
    const base: AuthorizationIncarnation = {
      bindingEpoch: u64('1'),
      key: key('/work/a'),
      memberId: id('m1'),
      grantEpoch: u64('2'),
      availabilityEpoch: u64('3'),
    }
    expect(sameAuthorizationIncarnation(base, { ...base })).toBe(true)
    expect(sameAuthorizationIncarnation(base, { ...base, key: key('/work/A') })).toBe(false)
    expect(sameAuthorizationIncarnation(base, { ...base, key: key('/work/a', 'store-2') })).toBe(false)
    expect(sameAuthorizationIncarnation(base, { ...base, memberId: id('m2') })).toBe(false)
    expect(sameAuthorizationIncarnation(base, { ...base, bindingEpoch: u64('9') })).toBe(false)
    expect(sameAuthorizationIncarnation(base, { ...base, grantEpoch: u64('9') })).toBe(false)
    expect(sameAuthorizationIncarnation(base, { ...base, availabilityEpoch: u64('9') })).toBe(false)
    const withDigest = { ...base, bindingDigest: 'a'.repeat(64) as NonNullable<AuthorizationIncarnation['bindingDigest']> }
    expect(sameAuthorizationIncarnation(withDigest, { ...withDigest })).toBe(true)
    expect(sameAuthorizationIncarnation(withDigest, base)).toBe(false)
    const withDeployment = { ...base, deploymentEpoch: u64('4') }
    expect(sameAuthorizationIncarnation(withDeployment, { ...withDeployment })).toBe(true)
    expect(sameAuthorizationIncarnation(withDeployment, base)).toBe(false)
    expect(sameAuthorizationIncarnation(
      { ...base, deploymentEpoch: u64('4') },
      { ...base, deploymentEpoch: u64('5') },
    )).toBe(false)
  })

  it('decodes exactly one grant field and ignores a separate access property', () => {
    expect(decodeStoredAccess(record({ recordedPath: '/inherit' }))).toEqual({
      ok: true,
      access: 'inherit',
      recordedPath: '/inherit',
    })
    expect(decodeStoredAccess(record({ recordedPath: undefined, readOnlyRecordedPath: '/ro' }))).toEqual({
      ok: true,
      access: 'read-only',
      recordedPath: '/ro',
    })
    expect(decodeStoredAccess(record({ recordedPath: undefined, readWriteRecordedPath: '/rw' }))).toEqual({
      ok: true,
      access: 'read-write',
      recordedPath: '/rw',
    })
    const ignoredAccess = decodeStoredAccess({ ...record({ recordedPath: '/inherit' }), access: 'read-write' } as StoredRootRecord)
    expect(ignoredAccess).toEqual({ ok: true, access: 'inherit', recordedPath: '/inherit' })
    expect(decodeStoredAccess(record({ recordedPath: '', readOnlyRecordedPath: 3, readWriteRecordedPath: null }))).toEqual({
      ok: false,
      code: 'missing-grant',
    })
    expect(decodeStoredAccess(record({ recordedPath: '/a', readOnlyRecordedPath: '/b' }))).toEqual({
      ok: false,
      code: 'ambiguous-grant',
    })
    for (const bad of ['relative', 'C:relative', '/a\0b']) {
      expect(decodeStoredAccess(record({ recordedPath: bad })), bad).toEqual({ ok: false, code: 'invalid-grant' })
    }
    expect(decodeStoredAccess(record({ recordedPath: 'C:\\Windows', readOnlyRecordedPath: '' })).ok).toBe(true)
  })
})

describe('classifyRoots', () => {
  const anchor = {
    kind: 'verified' as const, canonical: '/extra',
    volume: 'a'.repeat(64) as Hash, object: 'b'.repeat(64) as Hash, reuse: 'c'.repeat(64) as Hash,
  }
  const root = { ref: id('physical'), anchor }
  function aggregate(workspace: WorkspaceKey, access: Access): RootAggregate {
    const identity = { key: workspace, memberId: id('m'), rootRef: root.ref }
    return {
      root,
      membership: { ...identity, spelling: '/link', position: 2, alias: 'Docs', addedAt: '2026-01-01', skillsEnabled: true },
      grant: {
        ...identity, access, canonical: anchor.canonical, anchor, grantEpoch: u64('3'),
        availabilityEpoch: u64('4'), incarnation: id('nonce'),
      },
    }
  }
  const primary = key('/primary')
  const base = aggregate(primary, 'read-write')
  const context = { key: primary, observations: { m: obs() }, primaryRoot: '/primary' }
  const scope = { ...context, mode: 'enhanced', authority: 'available', sessionMode: 'workspace-write' } as const

  it('keeps independent grants for the same physical root across workspaces and stores', () => {
    const first = classifyRoots({ ...context, aggregates: [base] })
    expect(first[0]).toMatchObject({
      key: primary, id: 'm', rootRef: root.ref, state: 'available', access: 'read-write', alias: 'Docs',
      position: 2, grantEpoch: '3', availabilityEpoch: '4', incarnation: 'nonce',
    })
    expect(projectEffectiveScope({ ...scope, classified: first }).writableRoots).toEqual(['/extra'])
    for (const other of [key('/Primary'), key('/primary', 'another')]) {
      const second = aggregate(other, 'read-only')
      const rows = classifyRoots({ ...context, key: other, aggregates: [second] })
      expect(projectEffectiveScope({ ...scope, key: other, classified: [...first, ...rows] }).deniedRoots).toEqual(['/extra'])
      expect(projectEffectiveScope({ ...scope, key: other, classified: first }).additionalRoots).toEqual([])
      expect(classifyRoots({ ...context, aggregates: [second] })[0]?.state).toBe('invalid')
    }
    const linked = aggregate(primary, 'read-only')
    const sibling = {
      ...linked,
      membership: { ...linked.membership, memberId: id('other'), position: 1, aliasId: 'other-alias' },
      grant: { ...linked.grant, memberId: id('other') },
    }
    const conflict = classifyRoots({ ...context, aggregates: [base, sibling] })
    expect(conflict.map(row => row.id)).toEqual(['other', 'm'])
    expect(conflict[0]?.aliasId).toBe('other-alias')
    expect(conflict.map(row => row.reason)).toEqual(['membership-conflict', 'membership-conflict'])
    const legacy = classifyLegacyRoots({ ...context, records: [record({ id: id('m') })] })
    expect(projectEffectiveScope({ ...scope, classified: legacy }).writableRoots).toEqual([])
  })

  it('rejects misbound, ambiguous and malformed grants without a deny boundary', () => {
    for (const change of [
      { key: key('/other') }, { memberId: id('n') }, { rootRef: id('other') },
      { rootRef: id('') },
      { incarnation: id('') }, { grantEpoch: u64('01') }, { availabilityEpoch: u64('-1') },
      { access: 'bogus' as Access }, { canonical: '/elsewhere' },
      { anchor: { ...anchor, canonical: '/elsewhere' } },
      { anchor: { ...anchor, volume: anchor.object } }, { anchor: { ...anchor, object: anchor.reuse } },
      { anchor: { ...anchor, reuse: anchor.volume } },
    ]) {
      const bad = { ...base, grant: { ...base.grant, ...change } }
      const [row] = classifyRoots({ ...context, aggregates: [bad] })
      expect(row).toMatchObject({ state: 'invalid', reason: 'invalid-binding' })
      expect(row).not.toHaveProperty('denyBoundary')
    }
    const badAggregates: RootAggregate[] = [
      { ...base, membership: { ...base.membership, key: key('/other') } },
      { ...base, membership: { ...base.membership, rootRef: id('other') } },
      { ...base, root: { ...root, ref: id('') } },
      { ...base, root: { ...root, anchor: { ...anchor, canonical: '/elsewhere' } } },
      { ...base, root: { ...root, anchor: { ...anchor, volume: 'A'.repeat(64) as Hash } } },
      { ...base, root: { ...root, anchor: { ...anchor, kind: 'bogus' as 'verified' } } },
      { ...base, root: { ...root, anchor: { kind: 'pending-record' as const, canonical: '/extra' } } },
    ]
    for (const bad of badAggregates) {
      const [row] = classifyRoots({ ...context, aggregates: [bad] })
      expect(row).toMatchObject({ state: 'invalid', reason: 'invalid-binding' })
      expect(row).not.toHaveProperty('denyBoundary')
    }
    expect(classifyRoots({ ...context, aggregates: [base, base] }).map(row => row.reason))
      .toEqual(['duplicate-id', 'duplicate-id'])
  })

  it('normalizes metadata identically for aggregates and legacy records', () => {
    const malformed: RootAggregate = {
      ...base,
      membership: {
        ...base.membership,
        alias: '',
        aliasId: 42 as unknown as string,
        skillsEnabled: 'yes' as unknown as boolean,
        addedAt: '',
      },
    }
    const [aggregateRow] = classifyRoots({ ...context, aggregates: [malformed] })
    expect(aggregateRow).toMatchObject({ state: 'available' })
    for (const field of ['alias', 'aliasId', 'skillsEnabled', 'addedAt']) {
      expect(aggregateRow).not.toHaveProperty(field)
    }
    const [legacyRow] = classifyLegacyRoots({
      ...context,
      records: [{
        id: id('m'), path: '/link', recordedPath: '/extra',
        alias: '', aliasId: 42, skillsEnabled: 'yes', addedAt: '',
      }],
    })
    expect(legacyRow).toMatchObject({ state: 'available' })
    for (const field of ['alias', 'aliasId', 'skillsEnabled', 'addedAt']) {
      expect(legacyRow).not.toHaveProperty(field)
    }
    const [complete] = classifyRoots({
      ...context,
      aggregates: [{
        ...base,
        membership: {
          ...base.membership,
          alias: 'Docs',
          aliasId: 'alias-a',
          skillsEnabled: false,
          addedAt: '2026-02-02',
        },
      }],
    })
    expect(complete).toMatchObject({
      state: 'available',
      alias: 'Docs',
      aliasId: 'alias-a',
      skillsEnabled: false,
      addedAt: '2026-02-02',
    })
  })

  it('compares aggregate observations canonically with platform path semantics', () => {
    const primaryWin = key('C:\\Primary', 'store-win')
    const winAnchor = {
      kind: 'verified' as const,
      canonical: 'C:\\Work\\Extra',
      volume: 'a'.repeat(64) as Hash,
      object: 'b'.repeat(64) as Hash,
      reuse: 'c'.repeat(64) as Hash,
    }
    const winRoot = { ref: id('physical-win'), anchor: winAnchor }
    const winAggregate: RootAggregate = {
      root: winRoot,
      membership: {
        key: primaryWin,
        memberId: id('m'),
        rootRef: winRoot.ref,
        spelling: 'C:\\Work\\Extra',
        position: 0,
        addedAt: '2026-01-01',
        skillsEnabled: true,
      },
      grant: {
        key: primaryWin,
        memberId: id('m'),
        rootRef: winRoot.ref,
        access: 'read-write',
        canonical: winAnchor.canonical,
        anchor: winAnchor,
        grantEpoch: u64('1'),
        availabilityEpoch: u64('2'),
        incarnation: id('nonce'),
      },
    }
    const winContext = {
      key: primaryWin,
      observations: { m: obs({ canonical: 'c:/work/extra' }) },
      primaryRoot: 'C:\\Primary',
      platform: 'win32' as const,
    }
    expect(classifyRoots({ ...winContext, aggregates: [winAggregate] })[0]).toMatchObject({
      state: 'available',
      canonical: 'c:/work/extra',
      denyBoundary: 'C:\\Work\\Extra',
    })
    expect(classifyRoots({
      ...winContext,
      aggregates: [winAggregate],
      observations: { m: obs({ canonical: 'C:\\Other' }) },
    })[0]).toMatchObject({
      state: 'redirected',
      reason: 'redirected',
      denyBoundary: 'C:\\Work\\Extra',
    })
    expect(classifyRoots({
      ...winContext,
      aggregates: [winAggregate],
      observations: { m: obs({ canonical: 'C:\\Work\\Extra', status: 'missing', identity: 'missing' }) },
    })[0]).toMatchObject({
      state: 'missing',
      reason: 'missing',
      denyBoundary: 'C:\\Work\\Extra',
    })
    expect(classifyRoots({
      ...winContext,
      aggregates: [winAggregate],
      observations: { m: obs({ canonical: 'C:\\Work\\Extra', status: 'unprovable' }) },
    })[0]).toMatchObject({
      state: 'withheld',
      reason: 'identity-unverified',
      denyBoundary: 'C:\\Work\\Extra',
    })
  })

  it('withholds pending anchors and never follows a redirected membership', () => {
    const pending = { kind: 'pending-record' as const, canonical: '/extra' }
    const waiting = { ...base, root: { ...root, anchor: pending }, grant: { ...base.grant, anchor: pending } }
    expect(classifyRoots({ ...context, aggregates: [waiting] })[0]).toMatchObject({
      state: 'withheld', reason: 'legacy-unconfirmed', denyBoundary: '/extra',
    })
    for (const observation of [obs({ canonical: '/elsewhere' }), obs({ identity: 'changed' })]) {
      expect(classifyRoots({ ...context, aggregates: [base], observations: { m: observation } })[0])
        .toMatchObject({ state: 'redirected', denyBoundary: '/extra' })
    }
    expect(classifyRoots({ ...context, aggregates: [base], observations: { '/extra': obs() } })[0]?.state)
      .toBe('withheld')
  })
})

describe('classifyLegacyRoots', () => {
  const primary = '/primary'

  it('never exposes a root reference or writable scope for legacy records', () => {
    const result = classifyLegacyRoots({
      key: key(primary),
      records: [{
        ...record({ id: id('legacy'), path: '/legacy', recordedPath: '/legacy' }),
        rootRef: id('forged'),
      } as StoredRootRecord],
      observations: { legacy: obs({ canonical: '/legacy' }) },
      primaryRoot: primary,
    })
    expect(result[0]).toMatchObject({ id: id('legacy'), state: 'available' })
    expect('rootRef' in result[0]!).toBe(false)
    const scope = projectEffectiveScope({
      key: key(primary),
      primaryRoot: primary,
      classified: result,
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      authority: 'available',
    })
    expect(scope.roots).toEqual([])
    expect(scope.additionalRoots).toEqual([])
    expect(scope.writableRoots).toEqual([])
    expect(scope.deniedRoots).toEqual(['/legacy'])
    expect(canWriteInScope(scope, '/legacy/file')).toBe(false)
  })

  it('classifies an available record with stable position and metadata', () => {
    const records: StoredRootRecord[] = [
      record({ id: id('a'), path: '/extra', recordedPath: '/extra', alias: 'Docs', aliasId: 'alias-a', skillsEnabled: true, addedAt: '2026-01-01' }),
      record({ id: id('b'), path: '/other', readOnlyRecordedPath: '/other', alias: '', aliasId: 42, skillsEnabled: 'yes', addedAt: '' }),
    ]
    const result = classifyLegacyRoots({
      key: key('/primary'),
      records,
      observations: { a: obs({ canonical: '/extra' }), b: obs({ canonical: '/other' }) },
      primaryRoot: primary,
    })
    expect(result[0]).toMatchObject({
      id: id('a'),
      access: 'inherit',
      recordedPath: '/extra',
      canonical: '/extra',
      state: 'available',
      denyBoundary: '/extra',
      alias: 'Docs',
      aliasId: 'alias-a',
      skillsEnabled: true,
      addedAt: '2026-01-01',
      position: 0,
    })
    expect(result[0]!.reason).toBeUndefined()
    expect(result[1]).toMatchObject({
      id: id('b'),
      access: 'read-only',
      state: 'available',
      position: 1,
    })
    expect('alias' in result[1]!).toBe(false)
    expect('aliasId' in result[1]!).toBe(false)
    expect('skillsEnabled' in result[1]!).toBe(false)
    expect('addedAt' in result[1]!).toBe(false)
  })

  it('marks every structural invalid without a deny boundary and outside conflict pass', () => {
    const records: StoredRootRecord[] = [
      record({ id: id(''), path: '/a', recordedPath: '/a' }),
      record({ id: id('dup'), path: '/dup1', recordedPath: '/dup1' }),
      record({ id: id('dup'), path: '/dup2', recordedPath: '/dup2' }),
      record({ id: id('empty-path'), path: '', recordedPath: '/x' }),
      record({ id: id('relative'), path: 'rel/path', recordedPath: '/x' }),
      record({ id: id('noncanonical'), path: '/a/../b', recordedPath: '/x' }),
      record({ id: id('trailing'), path: '/a/', recordedPath: '/x' }),
      record({ id: id('nul'), path: '/a\0b', recordedPath: '/x' }),
      record({ id: id('missing-grant'), path: '/m', recordedPath: undefined }),
      record({ id: id('ambiguous'), path: '/am', recordedPath: '/a', readOnlyRecordedPath: '/b' }),
      record({ id: id('invalid-grant'), path: '/ig', recordedPath: 'relative/grant' }),
      record({ id: id('recorded-noncanonical'), path: '/rn', recordedPath: '/a/../b' }),
    ]
    const result = classifyLegacyRoots({
      key: key(primary),
      records,
      observations: {},
      primaryRoot: primary,
    })
    expect(result.map(item => item.position)).toEqual(records.map((_, index) => index))
    expect(result.every(item => item.state === 'invalid')).toBe(true)
    expect(result.every(item => item.denyBoundary === undefined)).toBe(true)
    expect(result[0]!.reason).toBeUndefined()
    expect(result[1]!.reason).toBe('duplicate-id')
    expect(result[2]!.reason).toBe('duplicate-id')
    expect(result[3]!.reason).toBe('invalid-path')
    expect(result[4]!.reason).toBe('not-absolute')
    expect(result[5]!.reason).toBe('invalid-path')
    expect(result[6]!.reason).toBe('invalid-path')
    expect(result[7]!.reason).toBe('invalid-path')
    expect(result[8]!.reason).toBe('missing-grant')
    expect(result[9]!.reason).toBe('ambiguous-grant')
    expect(result[10]!.reason).toBe('not-absolute')
    expect(result[11]!.reason).toBe('invalid-path')
    expect(result[1]).toMatchObject({ access: 'inherit', recordedPath: '/dup1' })
    expect(result[8]).not.toHaveProperty('access')
    expect(result[8]).not.toHaveProperty('recordedPath')
    expect(result[8]).not.toHaveProperty('canonical')
  })

  it('rejects Windows network/device spellings with unsupported-path', () => {
    const records: StoredRootRecord[] = [
      record({ id: id('unc-path'), path: '//host/share', recordedPath: '//host/share' }),
      record({ id: id('unc-recorded'), path: 'C:\\Local', recordedPath: '\\\\?\\C:\\x' }),
    ]
    const result = classifyLegacyRoots({
      key: key('C:\\Primary', 'store-win'),
      records,
      observations: {},
      primaryRoot: 'C:\\Primary',
      platform: 'win32',
    })
    expect(result.map(item => item.reason)).toEqual(['unsupported-path', 'unsupported-path'])
    expect(result.every(item => item.state === 'invalid' && item.denyBoundary === undefined)).toBe(true)
  })

  it('withholds protected-path before primary-overlap while retaining the recorded boundary', () => {
    const record1 = record({ id: id('both'), path: '/primary', recordedPath: '/primary' })
    const result = classifyLegacyRoots({
      key: key(primary),
      records: [record1],
      observations: {},
      primaryRoot: primary,
      protectedPaths: [{ kind: 'dsh-home', path: '/primary' }],
    })
    expect(result[0]).toMatchObject({
      state: 'withheld',
      reason: 'protected-path',
      denyBoundary: '/primary',
      recordedPath: '/primary',
      canonical: '/primary',
    })
    const primaryOverlap = classifyLegacyRoots({
      key: key(primary),
      records: [record({ id: id('p'), path: '/primary/sub', recordedPath: '/primary/sub' })],
      observations: {},
      primaryRoot: primary,
    })
    expect(primaryOverlap[0]).toMatchObject({
      state: 'withheld',
      reason: 'primary-overlap',
      denyBoundary: '/primary/sub',
    })
    const protectedParent = classifyLegacyRoots({
      key: key(primary),
      records: [record({ id: id('pp'), path: '/p', recordedPath: '/p' })],
      observations: {},
      primaryRoot: primary,
      protectedPaths: [{ kind: 'registry-lease', path: '/p/lease' }],
    })
    expect(protectedParent[0]!.reason).toBe('protected-path')
  })

  it('classifies observations across available/missing/redirected/unverified/legacy outcomes', () => {
    const paths = {
      available: '/ok',
      missingStatus: '/missing-status',
      missingIdentity: '/missing-identity',
      notDir: '/not-dir',
      changedStatus: '/changed-status',
      changedIdentity: '/changed-identity',
      mismatch: '/mismatch',
      unprovableStatus: '/unprovable-status',
      unprovableIdentity: '/unprovable-identity',
      pending: '/pending',
      pendingAndUnprovable: '/pending-and-unprovable',
      unknownStatus: '/unknown-status',
      unknownIdentity: '/unknown-identity',
      absent: '/absent-observation',
    }
    const ids = Object.keys(paths) as Array<keyof typeof paths>
    const records = ids.map(name => record({
      id: id(`r-${name}`),
      path: paths[name],
      recordedPath: paths[name],
    }))
    const observations: Record<string, RootObservation> = {
      'r-available': obs({ canonical: '/ok', status: 'present', identity: 'same', isDirectory: true }),
      'r-missingStatus': obs({ canonical: '/missing-status', status: 'missing', identity: 'same' }),
      'r-missingIdentity': obs({ canonical: '/missing-identity', status: 'present', identity: 'missing' }),
      'r-notDir': obs({ canonical: '/not-dir', status: 'present', identity: 'same', isDirectory: false }),
      'r-changedStatus': obs({ canonical: '/changed-status', status: 'changed', identity: 'same' }),
      'r-changedIdentity': obs({ canonical: '/changed-identity', status: 'present', identity: 'changed' }),
      'r-mismatch': obs({ canonical: '/elsewhere', status: 'present', identity: 'same' }),
      'r-unprovableStatus': obs({ canonical: '/unprovable-status', status: 'unprovable', identity: 'same' }),
      'r-unprovableIdentity': obs({ canonical: '/unprovable-identity', status: 'present', identity: 'unprovable' }),
      'r-pending': obs({ canonical: '/pending', status: 'present', identity: 'pending' }),
      'r-pendingAndUnprovable': obs({ canonical: '/pending-and-unprovable', status: 'unprovable', identity: 'pending' }),
      'r-unknownStatus': obs({ canonical: '/unknown-status', status: 'bogus' as RootObservation['status'], identity: 'same' }),
      'r-unknownIdentity': obs({ canonical: '/unknown-identity', status: 'present', identity: 'bogus' as RootObservation['identity'] }),
    }
    const result = classifyLegacyRoots({
      key: key(primary),
      records,
      observations,
      primaryRoot: primary,
    })
    const byId = new Map(result.map(item => [item.id, item]))
    expect(byId.get(id('r-available'))).toMatchObject({ state: 'available', denyBoundary: '/ok', canonical: '/ok' })
    expect(byId.get(id('r-missingStatus'))).toMatchObject({ state: 'missing', reason: 'missing', denyBoundary: '/missing-status' })
    expect(byId.get(id('r-missingIdentity'))).toMatchObject({ state: 'missing', reason: 'missing', denyBoundary: '/missing-identity' })
    expect(byId.get(id('r-notDir'))).toMatchObject({ state: 'missing', reason: 'not-a-directory', denyBoundary: '/not-dir' })
    expect(byId.get(id('r-changedStatus'))).toMatchObject({ state: 'redirected', reason: 'redirected', denyBoundary: '/changed-status' })
    expect(byId.get(id('r-changedIdentity'))).toMatchObject({ state: 'redirected', reason: 'redirected', denyBoundary: '/changed-identity' })
    expect(byId.get(id('r-mismatch'))).toMatchObject({
      state: 'redirected',
      reason: 'redirected',
      denyBoundary: '/mismatch',
      recordedPath: '/mismatch',
      canonical: '/elsewhere',
    })
    expect(byId.get(id('r-unprovableStatus'))).toMatchObject({ state: 'withheld', reason: 'identity-unverified' })
    expect(byId.get(id('r-unprovableIdentity'))).toMatchObject({ state: 'withheld', reason: 'identity-unverified' })
    expect(byId.get(id('r-pending'))).toMatchObject({ state: 'withheld', reason: 'legacy-unconfirmed' })
    expect(byId.get(id('r-pendingAndUnprovable'))).toMatchObject({ state: 'withheld', reason: 'legacy-unconfirmed' })
    expect(byId.get(id('r-unknownStatus'))).toMatchObject({ state: 'withheld', reason: 'identity-unverified' })
    expect(byId.get(id('r-unknownIdentity'))).toMatchObject({ state: 'withheld', reason: 'identity-unverified' })
    expect(byId.get(id('r-absent'))).toMatchObject({ state: 'withheld', reason: 'identity-unverified', denyBoundary: '/absent-observation' })
  })

  it('uses platform path equality when matching observation canonical', () => {
    const result = classifyLegacyRoots({
      key: key('C:\\Primary', 'store-win'),
      records: [record({ id: id('win'), path: 'C:\\Work\\Extra', recordedPath: 'C:\\Work\\Extra' })],
      observations: { win: obs({ canonical: 'c:/work/extra', status: 'present', identity: 'same' }) },
      primaryRoot: 'C:\\Primary',
      platform: 'win32',
    })
    expect(result[0]).toMatchObject({ state: 'available', canonical: 'c:/work/extra' })
    const mismatch = classifyLegacyRoots({
      key: key('C:\\Primary', 'store-win'),
      records: [record({ id: id('win'), path: 'C:\\Work\\Extra', recordedPath: 'C:\\Work\\Extra' })],
      observations: { win: obs({ canonical: 'C:\\Other', status: 'present', identity: 'same' }) },
      primaryRoot: 'C:\\Primary',
      platform: 'win32',
    })
    expect(mismatch[0]).toMatchObject({ state: 'redirected', reason: 'redirected' })
  })

  it('can match observations supplied under the record path spelling', () => {
    const result = classifyLegacyRoots({
      key: key(primary),
      records: [record({ id: id('by-path'), path: '/by-path', recordedPath: '/by-path' })],
      observations: { '/by-path': obs({ canonical: '/by-path' }) },
      primaryRoot: primary,
    })
    expect(result[0]).toMatchObject({ state: 'available', denyBoundary: '/by-path' })
  })

  it('marks pairwise membership conflicts over all trustworthy recorded boundaries', () => {
    const records: StoredRootRecord[] = [
      record({ id: id('one'), path: '/a', recordedPath: '/a' }),
      record({ id: id('two'), path: '/a/b', recordedPath: '/a/b' }),
      record({ id: id('three'), path: '/outside', recordedPath: '/outside' }),
    ]
    const observations: Record<string, RootObservation> = {
      one: obs({ canonical: '/a' }),
      two: obs({ canonical: '/a/b' }),
      three: obs({ canonical: '/outside' }),
    }
    const result = classifyLegacyRoots({ key: key(primary), records, observations, primaryRoot: primary })
    expect(result[0]).toMatchObject({ state: 'withheld', reason: 'membership-conflict', denyBoundary: '/a' })
    expect(result[1]).toMatchObject({ state: 'withheld', reason: 'membership-conflict', denyBoundary: '/a/b' })
    expect(result[2]).toMatchObject({ state: 'available' })
  })

  it('conflicts missing and redirected records and keeps protected/primary verdicts', () => {
    const missingAndRedirected = classifyLegacyRoots({
      key: key(primary),
      records: [
        record({ id: id('gone'), path: '/gone', recordedPath: '/gone' }),
        record({ id: id('moved'), path: '/elsewhere', recordedPath: '/gone' }),
      ],
      observations: {
        gone: obs({ canonical: '/gone', status: 'missing', identity: 'missing' }),
        moved: obs({ canonical: '/elsewhere', status: 'present', identity: 'same' }),
      },
      primaryRoot: primary,
    })
    expect(missingAndRedirected.map(item => [item.state, item.reason, item.denyBoundary])).toEqual([
      ['withheld', 'membership-conflict', '/gone'],
      ['withheld', 'membership-conflict', '/gone'],
    ])

    const protectedKeeps = classifyLegacyRoots({
      key: key(primary),
      records: [
        record({ id: id('protected'), path: '/a/b', recordedPath: '/a/b' }),
        record({ id: id('partner'), path: '/a/b/x', recordedPath: '/a/b/x' }),
      ],
      observations: {
        protected: obs({ canonical: '/a/b' }),
        partner: obs({ canonical: '/a/b/x' }),
      },
      primaryRoot: primary,
      protectedPaths: [{ kind: 'dsh-home', path: '/a/b/c' }],
    })
    expect(protectedKeeps[0]).toMatchObject({ state: 'withheld', reason: 'protected-path', denyBoundary: '/a/b' })
    expect(protectedKeeps[1]).toMatchObject({ state: 'withheld', reason: 'membership-conflict', denyBoundary: '/a/b/x' })

    const structural = classifyLegacyRoots({
      key: key(primary),
      records: [
        record({ id: id('corrupt'), path: '/a', recordedPath: 'relative' }),
        record({ id: id('fine'), path: '/a/b', recordedPath: '/a/b' }),
      ],
      observations: { fine: obs({ canonical: '/a/b' }) },
      primaryRoot: primary,
    })
    expect(structural[0]).toMatchObject({ state: 'invalid' })
    expect(structural[0]!.denyBoundary).toBeUndefined()
    expect(structural[1]).toMatchObject({ state: 'available' })
  })

  it('reserves only trustworthy deny boundaries', () => {
    const result = classifyLegacyRoots({
      key: key(primary),
      records: [
        record({ id: id('ok'), path: '/ok', recordedPath: '/ok' }),
        record({ id: id('missing'), path: '/missing', recordedPath: '/missing' }),
        record({ id: id('bad'), path: '/bad', recordedPath: 'relative' }),
      ],
      observations: { ok: obs({ canonical: '/ok' }), missing: obs({ canonical: '/missing', status: 'missing', identity: 'missing' }) },
      primaryRoot: primary,
    })
    expect(reservedRootBoundary(result[0]!)).toBe('/ok')
    expect(reservedRootBoundary(result[1]!)).toBe('/missing')
    expect(reservedRootBoundary(result[2]!)).toBeUndefined()
    expect(reservedRootBoundary(classified({ state: 'invalid', reason: 'protected-path', denyBoundary: '/p' }))).toBe('/p')
    expect(reservedRootBoundary(classified({ state: 'invalid', reason: 'primary-overlap', denyBoundary: '/p' }))).toBe('/p')
    expect(reservedRootBoundary(classified({ state: 'invalid', reason: undefined, denyBoundary: '/p' }))).toBeUndefined()
    expect(reservedRootBoundary(classified({ state: 'missing', denyBoundary: '' }))).toBeUndefined()
    expect(reservedRootBoundary(classified({ state: 'withheld', reason: 'membership-conflict', denyBoundary: '/c' }))).toBe('/c')
  })
})

describe('effectiveAccess, tool caps, escalations', () => {
  it('maps stored access across session modes regardless of mode', () => {
    const modes: readonly Mode[] = ['native', 'enhanced']
    const sessions: readonly SessionMode[] = ['read-only', 'workspace-write', 'danger-full-access']
    const expected: Record<Access, Record<SessionMode, string>> = {
      'read-only': { 'read-only': 'read-only', 'workspace-write': 'read-only', 'danger-full-access': 'read-only' },
      'read-write': { 'read-only': 'read-write', 'workspace-write': 'read-write', 'danger-full-access': 'read-write' },
      inherit: { 'read-only': 'read-only', 'workspace-write': 'read-write', 'danger-full-access': 'full-access' },
    }
    for (const mode of modes) {
      for (const session of sessions) {
        for (const stored of ['read-only', 'read-write', 'inherit'] as const) {
          expect(effectiveAccess(stored, mode, session), `${stored}/${mode}/${session}`).toBe(expected[stored][session])
        }
      }
    }
    expect(effectiveAccess('bogus' as Access, 'enhanced', 'read-only')).toBe('unavailable')
    expect(effectiveAccess('inherit', 'enhanced', 'bogus' as SessionMode)).toBe('unavailable')
  })

  it('validates allowed-once escalation grants fail-closed', () => {
    expect(isEscalationValid(escalation(), 'call-1')).toBe(true)
    expect(isEscalationValid(escalation({ standingMode: 'read-only' }), 'call-1')).toBe(true)
    expect(isEscalationValid(escalation({ kind: 'allowed' as 'allowed-once' }), 'call-1')).toBe(false)
    expect(isEscalationValid(escalation({ reason: 'please' }), 'call-1')).toBe(false)
    expect(isEscalationValid(escalation({ reason: 'escalate sandbox to danger-full-access' }), 'call-1')).toBe(false)
    expect(isEscalationValid(escalation({ reason: 'escalate sandbox to danger-full-access:x' }), 'call-1')).toBe(false)
    expect(isEscalationValid(escalation({ reason: ' escalate sandbox to danger-full-access: x' }), 'call-1')).toBe(false)
    expect(isEscalationValid(escalation({ callId: '' }), 'call-1')).toBe(false)
    expect(isEscalationValid(escalation({ callId: 'a' }), 'call-1')).toBe(false)
    expect(isEscalationValid(escalation({ callId: 'sibling' }), 'call-1')).toBe(false)
    expect(isEscalationValid(escalation(), undefined)).toBe(false)
    expect(isEscalationValid(escalation({ standingMode: 'danger-full-access' }), 'call-1')).toBe(false)
    expect(isEscalationValid(escalation({ standingMode: 'bogus' as SessionMode }), 'call-1')).toBe(false)
    expect(isEscalationValid(null as unknown as EscalationGrant, 'call-1')).toBe(false)
    expect(isEscalationValid(undefined as unknown as EscalationGrant, 'call-1')).toBe(false)
  })

  it('caps tools by config, unknown dispatch and invalid config', () => {
    expect(isToolCapped({ write: 'read-only' }, false, 'write')).toBe(true)
    expect(isToolCapped({ write: 'read-only' }, false, 'read')).toBe(false)
    expect(isToolCapped({ write: 'read-only' }, true, 'read')).toBe(true)
    expect(isToolCapped(undefined, false, 'write')).toBe(false)
    expect(isToolCapped(undefined, false, undefined)).toBe(false)
    expect(isToolCapped({}, false, undefined)).toBe(false)
    expect(isToolCapped({ write: 'read-only' }, false, undefined)).toBe(true)
    expect(isToolCapped(null as unknown as Record<string, 'read-only'>, false, 'write')).toBe(false)
    expect(narrowToolCap(false, false)).toBe(false)
    expect(narrowToolCap(true, false)).toBe(true)
    expect(narrowToolCap(false, true)).toBe(true)
    expect(narrowToolCap(true, true)).toBe(true)
  })
})

const current = {
  mode: 'native' as const, host: 'cli', hostVersion: '0.2.2-rc.5', dsh: '0.2.2-rc.5',
  os: 'darwin', osBuild: 'fixture', arch: 'arm64', version: 'fixture',
}
const modeRemedy: ModeRemedy = {
  current, alternative: { ...current, mode: 'enhanced' }, authorized: true, certified: true,
  available: new Set(['grant.fixed', 'missing.one', 'grant.cap']),
}
const writeRemedy: ModeRemedy = {
  ...modeRemedy,
  available: new Set([...modeRemedy.available, 'home.protect', 'grant.deny']),
}

describe('evaluateWriteAccess', () => {
  const base = {
    stored: 'inherit' as Access,
    mode: 'enhanced' as Mode,
    sessionMode: 'workspace-write' as SessionMode,
    available: true,
    authority: 'available' as const,
  }

  it('denies unavailable roots and authorities first and never escalates them', () => {
    const rootDenied = evaluateWriteAccess({ ...base, available: false, escalation: escalation(), sessionMode: 'danger-full-access' })
    expect(rootDenied).toEqual({
      allowed: false,
      effective: 'unavailable',
      denial: { code: 'root-unavailable', contract: 'TGT-ROOT-REGISTRY', missing: [], scope: 'root' },
    })
    const authorityDenied = evaluateWriteAccess({ ...base, authority: 'unavailable', escalation: escalation(), sessionMode: 'danger-full-access' })
    expect(authorityDenied).toEqual({
      allowed: false,
      effective: 'unavailable',
      denial: {
        code: 'authority-unavailable',
        contract: 'TGT-AUTHORITY',
        missing: ['authority.live'],
        scope: 'host',
      },
    })
  })

  it('denies capped tools, with escalation lifting only a valid full-access one-shot', () => {
    expect(evaluateWriteAccess({ ...base, toolAccess: { write: 'read-only' }, tool: 'write' })).toEqual({
      allowed: false,
      effective: 'read-write',
      denial: { code: 'tool-access-capped', contract: 'TGT-LOCAL-AUTH', missing: ['grant.cap'], scope: 'tool' },
    })
    expect(decisionCode(evaluateWriteAccess({ ...base, toolAccess: { write: 'read-only' } }))).toBe('tool-access-capped')
    expect(decisionCode(evaluateWriteAccess({ ...base, parentCapped: true }))).toBe('tool-access-capped')
    expect(decisionCode(evaluateWriteAccess({ ...base, toolAccessInvalid: true }))).toBe('tool-access-capped')
    const lifted = evaluateWriteAccess({
      ...base,
      mode: 'native',
      sessionMode: 'danger-full-access',
      toolAccess: { write: 'read-only' },
      tool: 'write',
      dispatchCallId: 'call-1',
      escalation: escalation(),
    })
    expect(lifted).toEqual({ allowed: true, effective: 'full-access' })
    const wrongSession = evaluateWriteAccess({
      ...base,
      toolAccess: { write: 'read-only' },
      tool: 'write',
      dispatchCallId: 'call-1',
      escalation: escalation(),
    })
    expect(wrongSession.allowed).toBe(false)
    expect(decisionCode(wrongSession)).toBe('tool-access-capped')
    expect(decisionCode(evaluateWriteAccess({ ...base, toolAccess: { write: 'read-only' }, tool: 'write', escalation: escalation() }))).toBe('tool-access-capped')
  })

  it('binds the approval to the current dispatch and never lifts ancestor or invalid caps', () => {
    const full = { ...base, stored: 'read-only', sessionMode: 'danger-full-access', escalation: escalation() } as const
    expect(evaluateWriteAccess(full).allowed).toBe(false)
    expect(evaluateWriteAccess({ ...full, dispatchCallId: undefined }).allowed).toBe(false)
    expect(evaluateWriteAccess({ ...full, dispatchCallId: 'sibling' }).allowed).toBe(false)
    expect(evaluateWriteAccess({ ...full, dispatchCallId: 'call-1', parentCapped: true }).allowed).toBe(false)
    expect(evaluateWriteAccess({ ...full, dispatchCallId: 'call-1', toolAccessInvalid: true }).allowed).toBe(false)
    expect(evaluateWriteAccess({
      ...full,
      dispatchCallId: 'call-1',
      escalation: escalation({ standingMode: 'danger-full-access' }),
    }).allowed).toBe(false)
    expect(evaluateWriteAccess({
      ...full,
      dispatchCallId: 'call-1',
      escalation: escalation({ kind: 'allowed' as 'allowed-once' }),
    }).allowed).toBe(false)
    expect(evaluateWriteAccess({
      ...full,
      dispatchCallId: 'call-1',
      escalation: escalation({ reason: 'wrong reason' }),
    }).allowed).toBe(false)
    expect(evaluateWriteAccess({
      ...full,
      dispatchCallId: 'call-1',
      escalation: escalation({ standingMode: 'bogus' as SessionMode }),
    }).allowed).toBe(false)
    expect(evaluateWriteAccess({ ...full, dispatchCallId: 'call-1' }).allowed).toBe(true)
  })

  it('only hints Enhanced for an authorized fixed write with a certified remedy', () => {
    expect(evaluateWriteAccess({ ...base, mode: 'native', stored: 'read-write', sessionMode: 'read-only', modeRemedy }))
      .toMatchObject({ allowed: false, denial: { requiredMode: 'enhanced' } })
    expect(evaluateWriteAccess({ ...base, mode: 'native', stored: 'read-only', sessionMode: 'danger-full-access', modeRemedy }))
      .not.toHaveProperty('denial.requiredMode')
  })

  it('gates requiredMode per missing-capability write denial through enhancedRemedy', () => {
    const cases: Array<{
      readonly label: string
      readonly input: WriteAccessInput
      readonly code: string
      readonly missing: string
    }> = [
      {
        label: 'tool cap',
        input: { ...base, toolAccess: { write: 'read-only' }, tool: 'write', modeRemedy: writeRemedy },
        code: 'tool-access-capped',
        missing: 'grant.cap',
      },
      {
        label: 'protected home',
        input: { ...base, stored: 'inherit', sessionMode: 'danger-full-access', protectedHome: true, modeRemedy: writeRemedy },
        code: 'protected-home',
        missing: 'home.protect',
      },
      {
        label: 'fixed write',
        input: { ...base, mode: 'native', stored: 'read-write', sessionMode: 'read-only', modeRemedy: writeRemedy },
        code: 'native-contract-unsupported',
        missing: 'grant.fixed',
      },
      {
        label: 'full read-only deny',
        input: { ...base, mode: 'native', stored: 'read-only', sessionMode: 'danger-full-access', modeRemedy: writeRemedy },
        code: 'native-contract-unsupported',
        missing: 'grant.deny',
      },
    ]
    for (const testCase of cases) {
      const denied = evaluateWriteAccess(testCase.input)
      expect(denied.allowed, testCase.label).toBe(false)
      if (denied.allowed) continue
      expect(denied.denial, testCase.label).toMatchObject({
        code: testCase.code,
        missing: [testCase.missing],
        requiredMode: 'enhanced',
      })
    }
  })

  it('never attaches requiredMode to availability, authority or access denials', () => {
    for (const input of [
      { ...base, available: false, modeRemedy: writeRemedy },
      { ...base, authority: 'unavailable', modeRemedy: writeRemedy },
      { ...base, stored: 'read-only', modeRemedy: writeRemedy },
      { ...base, mode: 'native', stored: 'read-only', sessionMode: 'workspace-write', modeRemedy: writeRemedy },
      { ...base, stored: 'inherit', sessionMode: 'read-only', modeRemedy: writeRemedy },
      { ...base, parentCapped: true, modeRemedy: writeRemedy },
      { ...base, toolAccessInvalid: true, modeRemedy: writeRemedy },
    ] satisfies WriteAccessInput[]) {
      const denied = evaluateWriteAccess(input)
      expect(denied.allowed).toBe(false)
      if (denied.allowed) continue
      expect(denied.denial).not.toHaveProperty('requiredMode')
    }
  })

  it('requires a certified authorized exact-context alternative covering each write denial', () => {
    const denials: WriteAccessInput[] = [
      { ...base, toolAccess: { write: 'read-only' }, tool: 'write' },
      { ...base, stored: 'inherit', sessionMode: 'danger-full-access', protectedHome: true },
      { ...base, mode: 'native', stored: 'read-write', sessionMode: 'read-only' },
      { ...base, mode: 'native', stored: 'read-only', sessionMode: 'danger-full-access' },
    ]
    const badProofs: ModeRemedy[] = [
      { ...writeRemedy, certified: false },
      { ...writeRemedy, authorized: false },
      { ...writeRemedy, current: { ...writeRemedy.current, mode: 'enhanced' } },
      { ...writeRemedy, alternative: { ...writeRemedy.alternative, mode: 'native' } },
      { ...writeRemedy, alternative: { ...writeRemedy.alternative, host: 'web' } },
      { ...writeRemedy, available: new Set() },
    ]
    for (const input of denials) {
      for (const proof of badProofs) {
        const denied = evaluateWriteAccess({ ...input, modeRemedy: proof })
        expect(denied.allowed).toBe(false)
        if (denied.allowed) continue
        expect(denied.denial).not.toHaveProperty('requiredMode')
      }
    }
  })

  it('handles stored read-only across modes and escalation', () => {
    expect(evaluateWriteAccess({ ...base, stored: 'read-only' })).toEqual({
      allowed: false,
      effective: 'read-only',
      denial: { code: 'read-only-root', contract: 'TGT-LOCAL-AUTH', missing: [], scope: 'root' },
    })
    expect(evaluateWriteAccess({ ...base, stored: 'read-only', mode: 'native', sessionMode: 'danger-full-access' })).toEqual({
      allowed: false,
      effective: 'read-only',
      denial: {
        code: 'native-contract-unsupported',
        contract: 'TGT-LOCAL-AUTH',
        missing: ['grant.deny'],
        scope: 'root',
      },
    })
    expect(evaluateWriteAccess({
      ...base,
      stored: 'read-only',
      mode: 'native',
      sessionMode: 'danger-full-access',
      dispatchCallId: 'call-1',
      escalation: escalation(),
    })).toEqual({ allowed: true, effective: 'full-access' })
    expect(evaluateWriteAccess({
      ...base,
      stored: 'read-only',
      sessionMode: 'danger-full-access',
      dispatchCallId: 'call-1',
      escalation: escalation(),
      protectedHome: true,
    })).toEqual({
      allowed: false,
      effective: 'read-only',
      denial: { code: 'protected-home', contract: 'TGT-LOCAL-AUTH', missing: ['home.protect'], scope: 'root' },
    })
  })

  it('handles stored read-write including native read-only refusal and protectedHome', () => {
    expect(evaluateWriteAccess({ ...base, stored: 'read-write', mode: 'native', sessionMode: 'read-only' })).toEqual({
      allowed: false,
      effective: 'read-write',
      denial: {
        code: 'native-contract-unsupported',
        contract: 'TGT-LOCAL-AUTH',
        missing: ['grant.fixed'],
        scope: 'root',
      },
    })
    expect(evaluateWriteAccess({ ...base, stored: 'read-write', mode: 'enhanced', sessionMode: 'read-only' })).toEqual({
      allowed: true,
      effective: 'read-write',
    })
    expect(evaluateWriteAccess({ ...base, stored: 'read-write', mode: 'native', sessionMode: 'workspace-write' })).toEqual({
      allowed: true,
      effective: 'read-write',
    })
    expect(evaluateWriteAccess({ ...base, stored: 'read-write', mode: 'native', sessionMode: 'danger-full-access' })).toEqual({
      allowed: true,
      effective: 'read-write',
    })
    expect(evaluateWriteAccess({
      ...base,
      stored: 'read-write',
      sessionMode: 'danger-full-access',
      toolAccess: { write: 'read-only' },
      tool: 'write',
      dispatchCallId: 'call-1',
      escalation: escalation(),
    })).toEqual({ allowed: true, effective: 'full-access' })
    expect(evaluateWriteAccess({
      ...base,
      stored: 'read-write',
      sessionMode: 'danger-full-access',
      dispatchCallId: 'call-1',
      escalation: escalation(),
    })).toEqual({ allowed: true, effective: 'read-write' })
    expect(evaluateWriteAccess({ ...base, stored: 'read-write', protectedHome: true })).toEqual({
      allowed: false,
      effective: 'read-write',
      denial: { code: 'protected-home', contract: 'TGT-LOCAL-AUTH', missing: ['home.protect'], scope: 'root' },
    })
  })

  it('handles stored inherit and protected home', () => {
    expect(evaluateWriteAccess({ ...base, stored: 'inherit', mode: 'enhanced', sessionMode: 'read-only' })).toEqual({
      allowed: false,
      effective: 'read-only',
      denial: { code: 'read-only-session', contract: 'TGT-LOCAL-AUTH', missing: [], scope: 'root' },
    })
    expect(evaluateWriteAccess({ ...base, stored: 'inherit', mode: 'native', sessionMode: 'read-only' })).toEqual({
      allowed: false,
      effective: 'read-only',
      denial: { code: 'read-only-session', contract: 'TGT-LOCAL-AUTH', missing: [], scope: 'root' },
    })
    expect(evaluateWriteAccess({ ...base, stored: 'inherit', sessionMode: 'workspace-write' })).toEqual({
      allowed: true,
      effective: 'read-write',
    })
    expect(evaluateWriteAccess({ ...base, stored: 'inherit', mode: 'native', sessionMode: 'danger-full-access' })).toEqual({
      allowed: true,
      effective: 'full-access',
    })
    expect(evaluateWriteAccess({
      ...base,
      stored: 'inherit',
      sessionMode: 'danger-full-access',
      toolAccess: { write: 'read-only' },
      tool: 'write',
      dispatchCallId: 'call-1',
      escalation: escalation(),
    })).toEqual({ allowed: true, effective: 'full-access' })
    expect(evaluateWriteAccess({ ...base, stored: 'inherit', sessionMode: 'danger-full-access', protectedHome: true })).toEqual({
      allowed: false,
      effective: 'full-access',
      denial: { code: 'protected-home', contract: 'TGT-LOCAL-AUTH', missing: ['home.protect'], scope: 'root' },
    })
    expect(decisionCode(evaluateWriteAccess({
      ...base,
      stored: 'inherit',
      sessionMode: 'danger-full-access',
      toolAccess: { write: 'read-only' },
      tool: 'write',
      dispatchCallId: 'call-1',
      escalation: escalation(),
      protectedHome: true,
    }))).toBe('protected-home')
    expect(decisionCode(evaluateWriteAccess({ ...base, stored: 'bogus' as Access }))).toBe('read-only-root')
  })
})

describe('projectEffectiveScope and canWriteInScope', () => {
  const primary = '/primary'
  const keyValue = key(primary)

  it('projects available members in order with dedupe, metadata and effective values', () => {
    const classifiedRoots: ClassifiedRoot[] = [
      classified({ id: id('a'), access: 'inherit', canonical: '/a', recordedPath: '/a', alias: 'A', skillsEnabled: true, position: 0 }),
      classified({ id: id('b'), access: 'read-write', canonical: '/b', recordedPath: '/b', position: 1 }),
      classified({ id: id('a-dup'), access: 'inherit', canonical: '/a', recordedPath: '/a', position: 2 }),
      classified({ id: id('withheld'), state: 'withheld', reason: 'protected-path', canonical: '/w', recordedPath: '/w', denyBoundary: '/w', position: 3 }),
      classified({ id: id('missing'), state: 'missing', reason: 'missing', canonical: '/m', recordedPath: '/m', denyBoundary: '/m', position: 4 }),
      classified({ id: id('primary'), access: 'inherit', canonical: primary, recordedPath: primary, denyBoundary: primary, position: 5 }),
      classified({ id: id('nopath'), access: 'inherit', canonical: undefined, recordedPath: undefined, denyBoundary: undefined, position: 6 }),
      classified({ id: id('badaccess'), access: 'bogus' as Access, canonical: '/c', recordedPath: '/c', position: 7 }),
    ]
    const scope = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: classifiedRoots,
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      authority: 'available',
    })
    expect(scope.key).toBe(keyValue)
    expect(scope.primaryRoot).toBe(primary)
    expect(scope.roots).toEqual([
      { id: id('a'), path: '/a', access: 'inherit', effective: 'read-write', alias: 'A', skillsEnabled: true },
      { id: id('b'), path: '/b', access: 'read-write', effective: 'read-write' },
    ])
    expect(scope.additionalRoots).toEqual(['/a', '/b'])
    expect(scope.writableRoots).toEqual(['/a', '/b'])
    expect(scope.deniedRoots).toEqual(['/w', '/m', '/c'])
    expect(scope.authority).toBe('available')
    expect(scope.protectedHome).toBeUndefined()
  })

  it('uses platform path equality for dedupe and primary exclusion', () => {
    const scope = projectEffectiveScope({
      key: key('C:\\Primary', 's'),
      primaryRoot: 'C:\\Primary',
      classified: [
        classified({ key: key('C:\\Primary', 's'), id: id('one'), canonical: 'C:\\Work', recordedPath: 'C:\\Work', denyBoundary: 'C:\\Work' }),
        classified({ id: id('dup'), canonical: 'c:/work', recordedPath: 'c:/work', denyBoundary: 'c:/work', position: 1 }),
        classified({ id: id('prim'), canonical: 'c:/primary', recordedPath: 'c:/primary', denyBoundary: 'c:/primary', position: 2 }),
      ],
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      authority: 'available',
      platform: 'win32',
    })
    expect(scope.additionalRoots).toEqual(['C:\\Work'])
    expect(scope.roots).toHaveLength(1)
  })

  it('produces the stored×mode×session writable matrix', () => {
    const classifiedRoots: ClassifiedRoot[] = [
      classified({ id: id('ro'), access: 'read-only', canonical: '/ro', recordedPath: '/ro', denyBoundary: '/ro', position: 0 }),
      classified({ id: id('rw'), access: 'read-write', canonical: '/rw', recordedPath: '/rw', denyBoundary: '/rw', position: 1 }),
      classified({ id: id('inh'), access: 'inherit', canonical: '/inh', recordedPath: '/inh', denyBoundary: '/inh', position: 2 }),
    ]
    const cases: Array<{ mode: Mode; session: SessionMode; writable: readonly string[]; denied: readonly string[] }> = [
      { mode: 'enhanced', session: 'read-only', writable: ['/rw'], denied: ['/ro', '/inh'] },
      { mode: 'enhanced', session: 'workspace-write', writable: ['/rw', '/inh'], denied: ['/ro'] },
      { mode: 'enhanced', session: 'danger-full-access', writable: ['/rw', '/inh'], denied: ['/ro'] },
      { mode: 'native', session: 'read-only', writable: [], denied: ['/ro', '/rw', '/inh'] },
      { mode: 'native', session: 'workspace-write', writable: ['/rw', '/inh'], denied: ['/ro'] },
      { mode: 'native', session: 'danger-full-access', writable: ['/rw', '/inh'], denied: ['/ro'] },
    ]
    for (const testCase of cases) {
      const scope = projectEffectiveScope({
        key: keyValue,
        primaryRoot: primary,
        classified: classifiedRoots,
        mode: testCase.mode,
        sessionMode: testCase.session,
        authority: 'available',
      })
      expect(scope.writableRoots, `${testCase.mode}/${testCase.session}`).toEqual(testCase.writable)
      expect(scope.deniedRoots, `${testCase.mode}/${testCase.session}`).toEqual(testCase.denied)
    }
  })

  it('applies tool caps, parent narrowing, invalid config and escalation precision', () => {
    const classifiedRoots: ClassifiedRoot[] = [
      classified({ id: id('ro'), access: 'read-only', canonical: '/ro', recordedPath: '/ro', denyBoundary: '/ro', position: 0 }),
      classified({ id: id('rw'), access: 'read-write', canonical: '/rw', recordedPath: '/rw', denyBoundary: '/rw', position: 1 }),
      classified({ id: id('missing'), state: 'missing', reason: 'missing', canonical: '/miss', recordedPath: '/miss', denyBoundary: '/miss', position: 2 }),
    ]
    const scope = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: classifiedRoots,
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      authority: 'available',
      toolAccess: { write: 'read-only' },
      activeTool: 'write',
    })
    expect(scope.writableRoots).toEqual([])
    expect(scope.deniedRoots).toEqual(['/ro', '/rw', '/miss'])

    const outsideDispatch = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: classifiedRoots,
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      authority: 'available',
      toolAccess: { write: 'read-only' },
    })
    expect(outsideDispatch.writableRoots).toEqual([])

    const uncappedTool = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: classifiedRoots,
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      authority: 'available',
      toolAccess: { write: 'read-only' },
      activeTool: 'read',
    })
    expect(uncappedTool.writableRoots).toEqual(['/rw'])

    const parentCapped = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: classifiedRoots,
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      authority: 'available',
      parentCapped: true,
    })
    expect(parentCapped.writableRoots).toEqual([])
    expect(parentCapped.deniedRoots).toEqual(['/ro', '/rw', '/miss'])

    const invalidConfig = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: classifiedRoots,
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      authority: 'available',
      toolAccessInvalid: true,
    })
    expect(invalidConfig.writableRoots).toEqual([])

    const escalated = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: classifiedRoots,
      mode: 'native',
      sessionMode: 'danger-full-access',
      authority: 'available',
      toolAccess: { write: 'read-only' },
      activeTool: 'write',
      dispatchCallId: 'call-1',
      escalation: escalation(),
      protectedHome: '/home/u',
    })
    // baseDenied was non-empty before the override, so protectedHome still applies.
    expect(escalated.writableRoots).toEqual(['/ro', '/rw'])
    expect(escalated.deniedRoots).toEqual(['/miss', '/home/u'])
    expect(escalated.protectedHome).toBe('/home/u')

    const escalatedNoRestrictions = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: classifiedRoots.filter(root => root.id === id('rw')),
      mode: 'native',
      sessionMode: 'danger-full-access',
      authority: 'available',
      dispatchCallId: 'call-1',
      escalation: escalation(),
      protectedHome: '/home/u',
    })
    expect(escalatedNoRestrictions.writableRoots).toEqual(['/rw'])
    expect(escalatedNoRestrictions.deniedRoots).toEqual([])
    expect(escalatedNoRestrictions.protectedHome).toBeUndefined()
  })

  it('projects authority unavailable with preserved deny boundaries and home protection', () => {
    const classifiedRoots: ClassifiedRoot[] = [
      classified({ id: id('one'), state: 'withheld', reason: 'membership-conflict', canonical: '/ro', recordedPath: '/ro', denyBoundary: '/ro', position: 0 }),
      classified({ id: id('two'), state: 'missing', reason: 'missing', canonical: '/miss', recordedPath: '/miss', denyBoundary: '/miss', position: 1 }),
      classified({ id: id('dup'), state: 'missing', reason: 'missing', canonical: '/miss', recordedPath: '/miss', denyBoundary: '/miss', position: 2 }),
      classified({ id: id('bad'), state: 'invalid', reason: 'missing-grant', position: 3 }),
    ]
    const full = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: classifiedRoots,
      mode: 'enhanced',
      sessionMode: 'danger-full-access',
      authority: 'unavailable',
      protectedHome: '/home/u',
      dispatchCallId: 'call-1',
      escalation: escalation(),
    })
    expect(full.roots).toEqual([])
    expect(full.additionalRoots).toEqual([])
    expect(full.writableRoots).toEqual([])
    expect(full.deniedRoots).toEqual(['/ro', '/miss', '/home/u'])
    expect(full.protectedHome).toBe('/home/u')
    expect(full.authority).toBe('unavailable')
    expect(canWriteInScope(full, '/miss/file')).toBe(false)

    const workspace = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: [],
      mode: 'enhanced',
      sessionMode: 'workspace-write',
      authority: 'unavailable',
      protectedHome: '/home/u',
    })
    expect(workspace.deniedRoots).toEqual([])
    expect(workspace.protectedHome).toBeUndefined()

    const emptyFull = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: [],
      mode: 'enhanced',
      sessionMode: 'danger-full-access',
      authority: 'unavailable',
      protectedHome: '/home/u',
    })
    expect(emptyFull.deniedRoots).toEqual(['/home/u'])
    expect(emptyFull.protectedHome).toBe('/home/u')
  })

  it('keeps deny-only and protected home boundaries under a one-shot override', () => {
    const full = {
      key: keyValue, primaryRoot: primary, mode: 'enhanced', sessionMode: 'danger-full-access',
      authority: 'available', escalation: escalation(), dispatchCallId: 'call-1',
      classified: [
        classified({ access: 'read-only', incarnation: id('fresh') }),
        classified({ id: id('deny'), state: 'invalid', reason: 'primary-overlap', denyBoundary: primary }),
      ],
    } as const
    const scope = projectEffectiveScope({ ...full, protectedHome: '/extra/home' })
    expect(scope.roots[0]?.incarnation).toBe('fresh')
    expect(scope.deniedRoots).toEqual([primary, '/extra/home'])
    expect(canWriteInScope(scope, '/extra/file')).toBe(true)
    expect(canWriteInScope(scope, '/extra/home/file')).toBe(false)
    for (const change of [{ parentCapped: true }, { toolAccessInvalid: true }, { dispatchCallId: 'other' }]) {
      const blocked = projectEffectiveScope({ ...full, ...change, protectedHome: '/home' })
      expect(blocked.writableRoots).toEqual([])
      expect(blocked.deniedRoots).toEqual(['/extra', primary, '/home'])
    }
  })

  it('protects home only under Full with restrictions and a valid configured boundary', () => {
    const readOnlyRoot: ClassifiedRoot[] = [
      classified({ id: id('ro'), access: 'read-only', canonical: '/ro', recordedPath: '/ro', denyBoundary: '/ro' }),
    ]
    const withDeny = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: readOnlyRoot,
      mode: 'enhanced',
      sessionMode: 'danger-full-access',
      authority: 'available',
      protectedHome: '/home/u',
    })
    expect(withDeny.deniedRoots).toEqual(['/ro', '/home/u'])
    expect(withDeny.protectedHome).toBe('/home/u')

    for (const sessionMode of ['read-only', 'workspace-write'] as const) {
      const confined = projectEffectiveScope({
        key: keyValue,
        primaryRoot: primary,
        classified: readOnlyRoot,
        mode: 'enhanced',
        sessionMode,
        authority: 'available',
        protectedHome: '/home/u',
      })
      expect(confined.protectedHome).toBeUndefined()
      expect(confined.deniedRoots).toEqual(['/ro'])
    }

    const writableOnly: ClassifiedRoot[] = [
      classified({ id: id('rw'), access: 'read-write', canonical: '/rw', recordedPath: '/rw', denyBoundary: '/rw' }),
    ]
    const noRestrictions = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: writableOnly,
      mode: 'enhanced',
      sessionMode: 'danger-full-access',
      authority: 'available',
      protectedHome: '/home/u',
    })
    expect(noRestrictions.deniedRoots).toEqual([])
    expect(noRestrictions.protectedHome).toBeUndefined()

    const invalidHome = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: readOnlyRoot,
      mode: 'enhanced',
      sessionMode: 'danger-full-access',
      authority: 'available',
      protectedHome: 'relative/home',
    })
    expect(invalidHome.protectedHome).toBeUndefined()
    expect(invalidHome.deniedRoots).toEqual(['/ro'])
    expect('denial' in invalidHome).toBe(false)

    const absentHome = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: readOnlyRoot,
      mode: 'enhanced',
      sessionMode: 'danger-full-access',
      authority: 'available',
    })
    expect(absentHome.protectedHome).toBeUndefined()
    expect(absentHome.deniedRoots).toEqual(['/ro'])
    expect('denial' in absentHome).toBe(false)

    const alreadyDenied = projectEffectiveScope({
      key: keyValue,
      primaryRoot: primary,
      classified: [
        classified({
          id: id('home'),
          state: 'withheld',
          reason: 'protected-path',
          canonical: '/home/u',
          recordedPath: '/home/u',
          denyBoundary: '/home/u',
        }),
      ],
      mode: 'enhanced',
      sessionMode: 'danger-full-access',
      authority: 'available',
      protectedHome: '/home/u',
    })
    expect(alreadyDenied.deniedRoots).toEqual(['/home/u'])
    expect(alreadyDenied.protectedHome).toBe('/home/u')
  })

  it('keeps the primary root denied when it lies inside protectedHome', () => {
    const homePrimary = key('/home/u/primary')
    const scope = projectEffectiveScope({
      key: homePrimary,
      primaryRoot: '/home/u/primary',
      classified: [
        classified({
          key: homePrimary,
          id: id('ro'),
          access: 'read-only',
          canonical: '/ro',
          recordedPath: '/ro',
          denyBoundary: '/ro',
        }),
      ],
      mode: 'enhanced',
      sessionMode: 'danger-full-access',
      authority: 'available',
      protectedHome: '/home/u',
    })
    expect(scope.protectedHome).toBe('/home/u')
    expect(scope.deniedRoots).toEqual(['/ro', '/home/u'])
    expect(canWriteInScope(scope, '/home/u/primary')).toBe(false)
    expect(canWriteInScope(scope, '/home/u/primary/file')).toBe(false)
  })

  it('never lifts scope denials with invalid escalation boundaries', () => {
    const classifiedRoots: ClassifiedRoot[] = [
      classified({ id: id('ro'), access: 'read-only', canonical: '/ro', recordedPath: '/ro', denyBoundary: '/ro' }),
      classified({ id: id('rw'), access: 'read-write', canonical: '/rw', recordedPath: '/rw', denyBoundary: '/rw' }),
    ]
    const baseInput = {
      key: keyValue,
      primaryRoot: primary,
      classified: classifiedRoots,
      mode: 'native' as Mode,
      sessionMode: 'danger-full-access' as SessionMode,
      authority: 'available' as const,
      toolAccess: { write: 'read-only' as const },
      activeTool: 'write',
      dispatchCallId: 'call-1',
      protectedHome: '/home/u',
    }
    const good = projectEffectiveScope({ ...baseInput, escalation: escalation() })
    expect(good.writableRoots).toEqual(['/ro', '/rw'])
    expect(good.deniedRoots).toEqual(['/home/u'])
    expect(good.protectedHome).toBe('/home/u')
    expect(canWriteInScope(good, '/home/u/file')).toBe(false)
    const invalidGrants: EscalationGrant[] = [
      escalation({ callId: 'sibling' }),
      escalation({ standingMode: 'danger-full-access' }),
      escalation({ kind: 'allowed' as 'allowed-once' }),
      escalation({ reason: 'escalate sandbox to danger-full-access:x' }),
      escalation({ standingMode: 'bogus' as SessionMode }),
    ]
    for (const grant of invalidGrants) {
      const blocked = projectEffectiveScope({ ...baseInput, escalation: grant })
      expect(blocked.writableRoots).toEqual([])
      expect(blocked.deniedRoots).toEqual(['/ro', '/rw', '/home/u'])
    }
    const undefinedDispatch = projectEffectiveScope({
      ...baseInput,
      dispatchCallId: undefined,
      escalation: escalation(),
    })
    expect(undefinedDispatch.writableRoots).toEqual([])
    expect(undefinedDispatch.deniedRoots).toEqual(['/ro', '/rw', '/home/u'])
  })

  it('evaluates in-scope writes with deny precedence and platform semantics', () => {
    const scope = {
      key: keyValue,
      primaryRoot: primary,
      roots: [],
      additionalRoots: [],
      writableRoots: ['/a'],
      deniedRoots: ['/a/ro'],
      authority: 'available' as const,
    }
    expect(canWriteInScope(scope, '/a')).toBe(true)
    expect(canWriteInScope(scope, '/a/file')).toBe(true)
    expect(canWriteInScope(scope, '/a/ro')).toBe(false)
    expect(canWriteInScope(scope, '/a/ro/file')).toBe(false)
    expect(canWriteInScope(scope, '/outside')).toBe(false)
    expect(canWriteInScope(scope, '/')).toBe(false)
    expect(canWriteInScope(scope, '')).toBe(false)
    expect(canWriteInScope({ ...scope, authority: 'unavailable' }, '/a/file')).toBe(false)
    expect(canWriteInScope({ ...scope, deniedRoots: ['/a'], writableRoots: ['/a'] }, '/a/file')).toBe(false)
    expect(canWriteInScope({
      ...scope,
      writableRoots: ['C:\\Work'],
      deniedRoots: ['C:\\Work\\Locked'],
    }, 'c:/work/file', 'win32')).toBe(true)
    expect(canWriteInScope({
      ...scope,
      writableRoots: ['C:\\Work'],
      deniedRoots: ['C:\\Work\\Locked'],
    }, 'c:/work/locked/file', 'win32')).toBe(false)
  })
})

describe('capability conditions', () => {
  it('validates fact, all and any trees with depth and node limits', () => {
    const leaf = factCondition('run.covered', true)
    expect(mustOk(validateCondition(leaf))).toEqual(leaf)
    expect(mustOk(validateCondition({ all: [leaf, factCondition('dispatch.known', false)] }))).toEqual({
      all: [leaf, { fact: 'dispatch.known', equals: false }],
    })
    expect(mustOk(validateCondition({ any: [leaf] }))).toEqual({ any: [leaf] })
    expect(mustOk(validateCondition(wrapAll(leaf, 8)))).toEqual(wrapAll(leaf, 8))
    expect(errorOf(validateCondition(wrapAll(leaf, 9))).code).toBe('invalid-condition')
    const sixtyFourNodes: Condition = { all: Array.from({ length: 63 }, () => leaf) }
    expect(validateCondition(sixtyFourNodes).ok).toBe(true)
    const sixtyFiveNodes: Condition = { all: Array.from({ length: 64 }, () => leaf) }
    expect(errorOf(validateCondition(sixtyFiveNodes)).code).toBe('invalid-condition')
  })

  it('rejects malformed condition shapes', () => {
    const badValues: unknown[] = [
      null,
      1,
      'x',
      [],
      {},
      { fact: 'run.covered' },
      { equals: true },
      { fact: '', equals: true },
      { fact: 'unknown.fact', equals: true },
      { fact: 1, equals: true },
      { fact: 'run.covered', equals: 'yes' },
      { fact: 'run.covered', equals: true, extra: 1 },
      { all: [] },
      { any: [] },
      { all: 'not-array' },
      { any: 'not-array' },
      { all: [factCondition('run.covered', true)], any: [factCondition('run.covered', true)] },
      { fact: 'run.covered', equals: true, all: [] },
      { all: [null] },
      { any: [{ fact: '', equals: false }] },
    ]
    for (const bad of badValues) {
      expect(errorOf(validateCondition(bad as Condition)).code, JSON.stringify(bad)).toBe('invalid-condition')
    }
  })

  it('evaluates conditions tri-state and rejects retired capability ids', () => {
    const yes = factCondition('run.covered', true)
    const no = factCondition('run.covered', false)
    const other = factCondition('dispatch.known', true)
    expect(evaluateCondition(yes, { 'run.covered': true })).toBe(true)
    expect(evaluateCondition(yes, { 'run.covered': false })).toBe(false)
    expect(evaluateCondition(yes, {})).toBeUndefined()
    expect(evaluateCondition(yes, { 'run.covered': undefined } as unknown as Readonly<Partial<Record<Fact, boolean>>>)).toBeUndefined()
    expect(evaluateCondition(no, { 'run.covered': false })).toBe(true)
    expect(evaluateCondition({ all: [yes, no] }, { 'run.covered': true })).toBe(false)
    expect(evaluateCondition({ all: [yes, other] }, { 'run.covered': true })).toBeUndefined()
    expect(evaluateCondition({ all: [yes, other] }, { 'run.covered': true, 'dispatch.known': true })).toBe(true)
    for (const condition of [
      { any: [yes, other] }, { any: [other, yes] }, { all: [no, other] }, { all: [other, no] },
      { any: [yes, { all: [no, other] }] },
    ]) expect(evaluateCondition(condition, { 'run.covered': true })).toBeUndefined()
    expect(evaluateCondition({ any: [yes, other] }, { 'run.covered': true, 'dispatch.known': false })).toBe(true)
    expect(evaluateCondition({ fact: 'unlisted' as Fact, equals: true }, { unlisted: true } as Partial<Record<Fact, boolean>>)).toBeUndefined()
    expect(evaluateCondition({ any: [no, other] }, { 'run.covered': true })).toBeUndefined()
    expect(evaluateCondition({ any: [no, other] }, { 'run.covered': true, 'dispatch.known': false })).toBe(false)
    expect(evaluateCondition({ fact: 'run.covered', equals: true, all: [] } as unknown as Condition, { 'run.covered': true })).toBeUndefined()
    expect(evaluateCondition(yes, null as unknown as Readonly<Partial<Record<Fact, boolean>>>)).toBeUndefined()
    expect(evaluateCondition({ fact: 'unknown.fact' as Fact, equals: true }, { 'run.covered': true })).toBeUndefined()
    expect(errorOf(compileCapabilityRules([{
      id: id('retired-rule'), contexts: [id('ctx')], cap: cap('admission.handoff'),
      verdict: { status: 'UNSUPPORTED', basis: 'retired' },
    }], id('ctx'))).code).toBe('invalid-capability-rules')
    const retiredNeed: CapabilityNeed = {
      operation: 'write', contract: 'TGT-CAPABILITY', all: [cap('admission.handoff')], extra: [], denialScope: 'root',
    }
    expect(errorOf(evaluateCapabilityNeed(retiredNeed, new Set(), {}, { correlation: id('corr-retired') })).code)
      .toBe('invalid-capability-need')
    const retiredExtra: CapabilityNeed = {
      operation: 'write', contract: 'TGT-CAPABILITY', all: [], extra: [{
        when: factCondition('run.covered', true), require: [cap('fs.pinned')],
      }], denialScope: 'root',
    }
    expect(errorOf(evaluateCapabilityNeed(retiredExtra, new Set(), { 'run.covered': true }, {
      correlation: id('corr-retired-extra'),
    })).code).toBe('invalid-capability-need')
  })

  it('rejects any unknown fact across decisive siblings in any order', () => {
    const knownTrue = factCondition('run.covered', true)
    const knownFalse = factCondition('run.covered', false)
    const unknown = factCondition('dispatch.known', true)
    const facts: Partial<Record<Fact, boolean>> = { 'run.covered': true }
    const conditions: Condition[] = [
      { all: [knownFalse, unknown] },
      { all: [unknown, knownFalse] },
      { all: [knownTrue, unknown] },
      { all: [unknown, knownTrue] },
      { any: [knownTrue, unknown] },
      { any: [unknown, knownTrue] },
      { any: [knownFalse, unknown] },
      { any: [unknown, knownFalse] },
      { any: [knownTrue, { all: [knownFalse, unknown] }] },
    ]
    for (const condition of conditions) {
      expect(evaluateCondition(condition, facts), JSON.stringify(condition)).toBeUndefined()
    }
  })
})

describe('capability rule compilation and resolution', () => {
  const ctx = id('ctx-1')
  const ctx2 = id('ctx-2')
  const ev = [id('ev-1')]

  function rule(overrides: Partial<CapabilityRule> = {}): CapabilityRule {
    return {
      id: id('rule-1'),
      contexts: [ctx],
      cap: cap('grant.deny.full'),
      verdict: { status: 'SUPPORTED', evidence: ev },
      ...overrides,
    }
  }

  it('compiles base rules for the selected context and filters other contexts', () => {
    const rules: CapabilityRule[] = [
      rule(),
      rule({ id: id('r2'), cap: cap('home.protect'), contexts: [ctx2], verdict: { status: 'UNVERIFIED', gap: 'no evidence' } }),
    ]
    const compiled = mustOk(compileCapabilityRules(rules, ctx))
    expect([...compiled.keys()]).toEqual([cap('grant.deny.full')])
    expect(compiled.get(cap('grant.deny.full'))).toEqual({ status: 'SUPPORTED', evidence: ev })
    const other = mustOk(compileCapabilityRules(rules, ctx2))
    expect([...other.keys()]).toEqual([cap('home.protect')])
    expect(mustOk(compileCapabilityRules([], ctx)).size).toBe(0)
  })

  it('applies one explicit replacement and rejects invalid registry arrangements', () => {
    const base = rule()
    const replacement = rule({
      id: id('rep-1'),
      replaces: id('rule-1'),
      verdict: { status: 'UNSUPPORTED', basis: 'native full cannot subtract' },
    })
    const compiled = mustOk(compileCapabilityRules([base, replacement], ctx))
    expect(compiled.get(cap('grant.deny.full'))).toEqual({ status: 'UNSUPPORTED', basis: 'native full cannot subtract' })
    // Replacement targeting only ctx2 does not replace the base in ctx1.
    const otherReplace = rule({
      id: id('rep-2'),
      contexts: [ctx2],
      replaces: id('rule-1'),
      verdict: { status: 'UNSUPPORTED', basis: 'x' },
    })
    expect(mustOk(compileCapabilityRules([base, otherReplace], ctx)).get(cap('grant.deny.full'))).toEqual(base.verdict)

    const invalidCases: Array<{ name: string; rules: CapabilityRule[]; context?: Id }> = [
      {
        name: 'duplicate rule id',
        rules: [base, rule({ id: id('rule-1'), cap: cap('home.protect') })],
      },
      {
        name: 'duplicate base same cap',
        rules: [base, rule({ id: id('rule-2') })],
      },
      {
        name: 'dangling replacement',
        rules: [rule({ id: id('rep'), replaces: id('missing') })],
      },
      {
        name: 'chain replacement',
        rules: [
          base,
          replacement,
          rule({ id: id('rep-2'), replaces: id('rep-1'), verdict: { status: 'UNSUPPORTED', basis: 'x' } }),
        ],
      },
      {
        name: 'two replacements for one base',
        rules: [
          base,
          replacement,
          rule({ id: id('rep-2'), replaces: id('rule-1'), verdict: { status: 'UNSUPPORTED', basis: 'y' } }),
        ],
      },
      {
        name: 'cross-cap replacement',
        rules: [
          base,
          rule({ id: id('rep'), cap: cap('grant.cap'), replaces: id('rule-1') }),
        ],
      },
      {
        name: 'replacement base exists only in another context',
        rules: [
          rule({ id: id('base-other'), contexts: [ctx2] }),
          rule({ id: id('rep'), contexts: [ctx], replaces: id('base-other') }),
        ],
        context: ctx,
      },
    ]
    for (const testCase of invalidCases) {
      expect(errorOf(compileCapabilityRules(testCase.rules, testCase.context ?? ctx)).code, testCase.name).toBe('invalid-capability-rules')
    }
  })

  it('rejects malformed rule fields and verdicts', () => {
    const invalidRules: unknown[] = [
      'not-array',
      [null],
      [rule({ id: id('') })],
      [rule({ contexts: [] })],
      [rule({ contexts: [''] as unknown as Id[] })],
      [rule({ contexts: 'x' as unknown as Id[] })],
      [rule({ cap: cap('Invalid') })],
      [rule({ cap: cap('nodot') })],
      [rule({ cap: cap('a..b') })],
      [rule({ replaces: id('') })],
      [rule({ verdict: null as unknown as Verdict })],
      [rule({ verdict: [] as unknown as Verdict })],
      [rule({ verdict: { status: 'MAYBE' } as unknown as Verdict })],
      [rule({ verdict: { status: 'SUPPORTED', evidence: [] } })],
      [rule({ verdict: { status: 'SUPPORTED', evidence: [''] as unknown as Id[] } })],
      [rule({ verdict: { status: 'SUPPORTED', evidence: 'x' as unknown as Id[] } })],
      [rule({ verdict: { status: 'CONDITIONAL', evidence: ev, when: { fact: '', equals: true } as unknown as Condition, otherwise: 'x' } })],
      [rule({ verdict: { status: 'CONDITIONAL', evidence: ev, when: factCondition('run.covered', true), otherwise: '' } })],
      [rule({ verdict: { status: 'CONDITIONAL', evidence: [], when: factCondition('run.covered', true), otherwise: 'x' } })],
      [rule({ verdict: { status: 'UNSUPPORTED', basis: '' } })],
      [rule({ verdict: { status: 'UNVERIFIED', gap: '' } })],
    ]
    for (const rules of invalidRules) {
      expect(errorOf(compileCapabilityRules(rules as unknown as CapabilityRule[], ctx)).code, JSON.stringify(rules)).toBe('invalid-capability-rules')
    }
    expect(errorOf(compileCapabilityRules([], '' as Id)).code).toBe('invalid-capability-rules')
  })

  it('resolves supported, conditional true/false/unavailable, unsupported and unverified', () => {
    const rules: CapabilityRule[] = [
      rule({ id: id('s'), cap: cap('grant.deny'), verdict: { status: 'SUPPORTED', evidence: ev } }),
      rule({
        id: id('c'),
        cap: cap('grant.cap'),
        verdict: {
          status: 'CONDITIONAL',
          evidence: ev,
          when: factCondition('dispatch.known', true),
          otherwise: 'tool unknown',
        },
      }),
      rule({ id: id('u'), cap: cap('grant.fixed'), verdict: { status: 'UNSUPPORTED', basis: 'cannot' } }),
      rule({ id: id('v'), cap: cap('home.protect'), verdict: { status: 'UNVERIFIED', gap: 'not measured' } }),
    ]
    const satisfied = mustOk(resolveCapabilitySet(rules, ctx, { 'dispatch.known': true }))
    expect([...satisfied.available].sort()).toEqual([cap('grant.cap'), cap('grant.deny')].sort())
    expect(satisfied.verdicts.get(cap('grant.deny'))).toEqual({ status: 'supported' })
    expect(satisfied.verdicts.get(cap('grant.cap'))).toEqual({ status: 'conditional' })
    expect(satisfied.verdicts.get(cap('grant.fixed'))).toEqual({ status: 'unsupported', reason: 'cannot' })
    expect(satisfied.verdicts.get(cap('home.protect'))).toEqual({ status: 'unverified', reason: 'not measured' })

    const falseCase = mustOk(resolveCapabilitySet(rules, ctx, { 'dispatch.known': false }))
    expect(falseCase.available.has(cap('grant.cap'))).toBe(false)
    expect(falseCase.available.has(cap('grant.deny'))).toBe(true)
    expect(falseCase.verdicts.get(cap('grant.cap'))).toEqual({ status: 'conditional', reason: 'condition-false' })

    const unknownCase = mustOk(resolveCapabilitySet(rules, ctx, {}))
    expect(unknownCase.available.has(cap('grant.cap'))).toBe(false)
    expect(unknownCase.verdicts.get(cap('grant.cap'))).toEqual({ status: 'conditional', reason: 'condition-unavailable' })

    const compileFailure = resolveCapabilitySet(rules, '' as Id, {})
    expect(errorOf(compileFailure).code).toBe('invalid-capability-rules')
  })

  it('never admits a conditional capability when any part of its condition is unknown', () => {
    const rules: CapabilityRule[] = [
      rule({
        id: id('c-any'),
        cap: cap('grant.cap'),
        verdict: {
          status: 'CONDITIONAL',
          evidence: ev,
          when: { any: [factCondition('run.covered', true), factCondition('dispatch.known', true)] },
          otherwise: 'unknown',
        },
      }),
      rule({
        id: id('c-all'),
        cap: cap('grant.fixed'),
        verdict: {
          status: 'CONDITIONAL',
          evidence: ev,
          when: { all: [factCondition('run.covered', false), factCondition('dispatch.known', true)] },
          otherwise: 'unknown',
        },
      }),
    ]
    const resolution = mustOk(resolveCapabilitySet(rules, ctx, { 'run.covered': true }))
    expect([...resolution.available]).toEqual([])
    expect(resolution.verdicts.get(cap('grant.cap'))).toEqual({
      status: 'conditional',
      reason: 'condition-unavailable',
    })
    expect(resolution.verdicts.get(cap('grant.fixed'))).toEqual({
      status: 'conditional',
      reason: 'condition-unavailable',
    })
  })
})

describe('enhancedRemedy', () => {
  const fields = ['host', 'hostVersion', 'dsh', 'os', 'osBuild', 'arch', 'version'] as const
  const withField = (context: ModeContext, field: typeof fields[number], value: string): ModeContext => {
    const copy: Record<string, unknown> = { ...context }
    copy[field] = value
    return copy as unknown as ModeContext
  }

  it('requires certified authorized exact-context full coverage', () => {
    expect(enhancedRemedy(modeRemedy, ['grant.fixed'])).toBe('enhanced')
    expect(enhancedRemedy(modeRemedy, ['grant.fixed', 'missing.one', 'grant.cap'])).toBe('enhanced')
    expect(enhancedRemedy(undefined, ['grant.fixed'])).toBeUndefined()
    expect(enhancedRemedy({ ...modeRemedy, certified: false }, ['grant.fixed'])).toBeUndefined()
    expect(enhancedRemedy({ ...modeRemedy, authorized: false }, ['grant.fixed'])).toBeUndefined()
    expect(enhancedRemedy({ ...modeRemedy, certified: 1 as unknown as boolean }, ['grant.fixed'])).toBeUndefined()
    expect(enhancedRemedy({ ...modeRemedy, authorized: 'true' as unknown as boolean }, ['grant.fixed'])).toBeUndefined()
    expect(enhancedRemedy({
      ...modeRemedy,
      current: { ...modeRemedy.current, mode: 'enhanced' },
    }, ['grant.fixed'])).toBeUndefined()
    expect(enhancedRemedy({
      ...modeRemedy,
      alternative: { ...modeRemedy.alternative, mode: 'native' },
    }, ['grant.fixed'])).toBeUndefined()
    expect(enhancedRemedy({
      ...modeRemedy,
      current: { ...modeRemedy.current, mode: 'bogus' as Mode },
    }, ['grant.fixed'])).toBeUndefined()
    expect(enhancedRemedy({
      ...modeRemedy,
      alternative: { ...modeRemedy.alternative, mode: 'bogus' as Mode },
    }, ['grant.fixed'])).toBeUndefined()
    for (const field of fields) {
      expect(enhancedRemedy({
        ...modeRemedy,
        alternative: withField(modeRemedy.alternative, field, `${String(modeRemedy.alternative[field])}-changed`),
      }, ['grant.fixed']), field).toBeUndefined()
      expect(enhancedRemedy({
        ...modeRemedy,
        alternative: withField(modeRemedy.alternative, field, ''),
      }, ['grant.fixed']), `empty alternative ${field}`).toBeUndefined()
      expect(enhancedRemedy({
        ...modeRemedy,
        current: withField(modeRemedy.current, field, ''),
        alternative: withField(modeRemedy.alternative, field, ''),
      }, ['grant.fixed']), `empty both ${field}`).toBeUndefined()
      expect(enhancedRemedy({
        ...modeRemedy,
        current: withField(modeRemedy.current, field, ''),
      }, ['grant.fixed']), `empty current ${field}`).toBeUndefined()
    }
    expect(enhancedRemedy({
      ...modeRemedy,
      available: new Set(['grant.fixed']),
    }, ['grant.fixed', 'missing.one'])).toBeUndefined()
    expect(enhancedRemedy({ ...modeRemedy, available: new Set() }, ['grant.fixed'])).toBeUndefined()
    expect(enhancedRemedy({
      ...modeRemedy,
      available: undefined as unknown as ReadonlySet<string>,
    }, ['grant.fixed'])).toBeUndefined()
  })
})

describe('evaluateCapabilityNeed', () => {
  const facts: Partial<Record<Fact, boolean>> = { 'dispatch.known': true }
  const available = new Set<CapabilityId>([cap('identity.origin'), cap('authority.live')])
  const need = (overrides: Partial<CapabilityNeed> = {}): CapabilityNeed => ({
    operation: 'write',
    contract: 'TGT-LOCAL-AUTH',
    all: [cap('identity.origin')],
    extra: [],
    denialScope: 'root',
    ...overrides,
  })
  const options = { correlation: id('corr-1') }

  it('succeeds when all required capabilities are available', () => {
    expect(mustOk(evaluateCapabilityNeed(need(), available, facts, options))).toBe(true)
    expect(mustOk(evaluateCapabilityNeed(need({
      extra: [{
        when: factCondition('dispatch.known', true),
        require: [cap('authority.live')],
      }],
    }), available, facts, options))).toBe(true)
    expect(mustOk(evaluateCapabilityNeed(need({
      extra: [{ when: factCondition('dispatch.known', false), require: [cap('missing.cap')] }],
    }), available, facts, options))).toBe(true)
  })

  it('reports missing capabilities with unique ids and options overrides', () => {
    const missing = evaluateCapabilityNeed(
      need({
        all: [cap('identity.origin'), cap('identity.origin'), cap('missing.one')],
        extra: [{ when: factCondition('dispatch.known', true), require: [cap('missing.two'), cap('missing.one')] }],
      }),
      available,
      facts,
      options,
    )
    const error = errorOf(missing)
    expect(error).toMatchObject({
      code: 'capability-missing',
      contract: 'TGT-LOCAL-AUTH',
      missing: ['missing.one', 'missing.two'],
      scope: 'root',
      remedy: 'verify the required capabilities for this operation',
      correlation: id('corr-1'),
    })
    expect(isCapabilityDenial(error)).toBe(true)

    expect(errorOf(evaluateCapabilityNeed(need({ all: [cap('missing.one')] }), available, facts, options))).toMatchObject({
      code: 'capability-missing',
    })
    expect(errorOf(evaluateCapabilityNeed(need({ all: [cap('missing.one')] }), available, facts, {
      correlation: id('corr-2'),
      modeRemedy,
    }))).toMatchObject({
      code: 'native-contract-unsupported',
      requiredMode: 'enhanced',
      correlation: id('corr-2'),
    })
    expect(errorOf(evaluateCapabilityNeed(need({ all: [cap('missing.one')] }), available, facts, {
      correlation: id('corr-3'),
      code: 'custom-code',
      remedy: 'do the thing',
      modeRemedy,
    }))).toMatchObject({
      code: 'custom-code',
      remedy: 'do the thing',
      requiredMode: 'enhanced',
    })
  })

  it('attributes a missing capability to the Host only for host-scoped needs', () => {
    const remote = need({
      operation: 'remote_bash',
      contract: 'TGT-REMOTE',
      all: [cap('ssh.control'), cap('ssh.exec')],
      denialScope: 'host',
    })
    expect(errorOf(evaluateCapabilityNeed(remote, available, facts, options))).toMatchObject({
      code: 'capability-unsupported-on-host',
      contract: 'TGT-REMOTE',
      missing: ['ssh.control', 'ssh.exec'],
      scope: 'host',
      correlation: id('corr-1'),
    })
    // Other scopes keep the generic code; the Enhanced remedy, the explicit
    // override and missing conditions are all unchanged for host-scoped needs.
    for (const scope of ['operation', 'root', 'tool', 'session'] as const) {
      expect(errorOf(evaluateCapabilityNeed(need({ all: [cap('missing.one')], denialScope: scope }), available, facts, options)))
        .toMatchObject({ code: 'capability-missing', scope })
    }
    expect(errorOf(evaluateCapabilityNeed(remote, available, facts, {
      correlation: id('corr-2'),
      modeRemedy: { ...modeRemedy, available: new Set(['ssh.control', 'ssh.exec']) },
    }))).toMatchObject({ code: 'native-contract-unsupported', requiredMode: 'enhanced', scope: 'host' })
    expect(errorOf(evaluateCapabilityNeed(remote, available, facts, { correlation: id('corr-3'), code: 'custom-code' })))
      .toMatchObject({ code: 'custom-code', scope: 'host' })
    const conditioned = evaluateCapabilityNeed({
      ...remote,
      extra: [{ when: factCondition('targets.pinned', true), require: [cap('ssh.copy')] }],
    }, available, facts, options)
    expect(errorOf(conditioned)).toMatchObject({ code: 'capability-condition-unavailable', scope: 'host' })
  })

  it('does not suggest switching without exact context, authorization and full coverage', () => {
    for (const proof of [
      { ...modeRemedy, certified: false },
      { ...modeRemedy, authorized: false },
      { ...modeRemedy, alternative: modeRemedy.current },
      { ...modeRemedy, alternative: { ...modeRemedy.alternative, mode: 'native' as Mode } },
      { ...modeRemedy, alternative: { ...modeRemedy.alternative, host: 'web' } },
      { ...modeRemedy, alternative: { ...modeRemedy.alternative, hostVersion: '0.2.3-alpha.4' } },
      { ...modeRemedy, alternative: { ...modeRemedy.alternative, dsh: '0.2.3-alpha.4' } },
      { ...modeRemedy, alternative: { ...modeRemedy.alternative, os: 'linux' } },
      { ...modeRemedy, alternative: { ...modeRemedy.alternative, osBuild: 'other' } },
      { ...modeRemedy, alternative: { ...modeRemedy.alternative, arch: 'x64' } },
      { ...modeRemedy, alternative: { ...modeRemedy.alternative, version: 'other' } },
      { ...modeRemedy, available: new Set(['missing.one']) },
    ]) {
      const denied = evaluateCapabilityNeed(need({ all: [cap('missing.one'), cap('identity.origin')] }),
        available, facts, { ...options, modeRemedy: proof })
      expect(errorOf(denied)).not.toHaveProperty('requiredMode')
    }
  })

  it('fails closed when an extra condition is unknown', () => {
    const result = evaluateCapabilityNeed(
      need({
        extra: [{
          when: factCondition('run.covered', true),
          require: [cap('grant.cap'), cap('grant.cap')],
        }],
      }),
      available,
      {},
      { correlation: id('corr-u'), modeRemedy, remedy: 'provide facts' },
    )
    const error = errorOf(result)
    expect(error).toMatchObject({
      code: 'capability-condition-unavailable',
      contract: 'TGT-LOCAL-AUTH',
      missing: ['grant.cap'],
      scope: 'root',
      remedy: 'provide facts',
      correlation: id('corr-u'),
    })
    expect(error).not.toHaveProperty('requiredMode')
    expect(isCapabilityDenial(error)).toBe(true)
    const emptyRequire = evaluateCapabilityNeed(
      need({ extra: [{ when: factCondition('run.covered', true), require: [] }] }),
      available,
      {},
      options,
    )
    expect(errorOf(emptyRequire)).toMatchObject({ code: 'capability-condition-unavailable', missing: [] })
  })

  it('rejects false and unknown extras in either order without a mode hint', () => {
    const falseEntry = {
      when: factCondition('dispatch.known', false),
      require: [cap('missing.two')],
    }
    const unknownEntry = {
      when: factCondition('run.covered', true),
      require: [cap('missing.three')],
    }
    for (const extra of [[falseEntry, unknownEntry], [unknownEntry, falseEntry]]) {
      const denied = evaluateCapabilityNeed(
        need({ all: [], extra }),
        available,
        facts,
        { correlation: id('corr-multi'), modeRemedy: writeRemedy, remedy: 'provide facts' },
      )
      const error = errorOf(denied)
      expect(error).toMatchObject({
        code: 'capability-condition-unavailable',
        missing: [cap('missing.three')],
        remedy: 'provide facts',
      })
      expect(error).not.toHaveProperty('requiredMode')
    }
  })

  it('requires the alternative to cover every required capability including matched extras', () => {
    const requiredWithExtra = need({
      all: [cap('missing.one'), cap('identity.origin')],
      extra: [{ when: factCondition('dispatch.known', true), require: [cap('missing.two')] }],
    })
    const coversAll: ModeRemedy = {
      ...modeRemedy,
      available: new Set([...modeRemedy.available, 'identity.origin', 'missing.two']),
    }
    expect(errorOf(evaluateCapabilityNeed(requiredWithExtra, available, facts, {
      ...options,
      modeRemedy: coversAll,
    }))).toMatchObject({ requiredMode: 'enhanced', missing: ['missing.one', 'missing.two'] })

    const missingBaseCoverage: ModeRemedy = {
      ...coversAll,
      available: new Set([...coversAll.available].filter(capability => capability !== 'identity.origin')),
    }
    expect(errorOf(evaluateCapabilityNeed(requiredWithExtra, available, facts, {
      ...options,
      modeRemedy: missingBaseCoverage,
    }))).not.toHaveProperty('requiredMode')

    const missingExtraCoverage: ModeRemedy = {
      ...coversAll,
      available: new Set([...coversAll.available].filter(capability => capability !== 'missing.two')),
    }
    expect(errorOf(evaluateCapabilityNeed(requiredWithExtra, available, facts, {
      ...options,
      modeRemedy: missingExtraCoverage,
    }))).not.toHaveProperty('requiredMode')
  })

  it('rejects malformed needs and options', () => {
    const badNeeds: unknown[] = [
      null,
      need({ operation: '' }),
      need({ contract: '' }),
      need({ all: 'x' as unknown as CapabilityId[] }),
      need({ all: [cap('invalid')] }),
      need({ extra: 'x' as unknown as CapabilityNeed['extra'] }),
      need({ extra: [null as unknown as CapabilityNeed['extra'][number]] }),
      need({ extra: [{ when: factCondition('run.covered', true), require: [cap('invalid')] }] }),
      need({ extra: [{ when: { fact: '', equals: true } as unknown as Condition, require: [cap('a.b')] }] }),
      need({ denialScope: 'bogus' as CapabilityNeed['denialScope'] }),
    ]
    for (const bad of badNeeds) {
      expect(errorOf(evaluateCapabilityNeed(bad as CapabilityNeed, available, facts, options)).code, JSON.stringify(bad)).toBe('invalid-capability-need')
    }
    expect(errorOf(evaluateCapabilityNeed(need(), available, facts)).code).toBe('invalid-capability-need')
    expect(errorOf(evaluateCapabilityNeed(need(), available, facts, { correlation: id('') })).code).toBe('invalid-capability-need')
    expect(errorOf(evaluateCapabilityNeed(need(), available, facts, {
      correlation: id('c'),
      code: '',
    })).code).toBe('invalid-capability-need')
    expect(errorOf(evaluateCapabilityNeed(need(), available, facts, {
      correlation: id('c'),
      remedy: 4 as unknown as string,
    })).code).toBe('invalid-capability-need')
    expect(errorOf(evaluateCapabilityNeed(need(), null as unknown as ReadonlySet<CapabilityId>, facts, options)).code).toBe('invalid-capability-need')
  })

  it('narrows capability denials with the structural type guard', () => {
    const denied = errorOf(evaluateCapabilityNeed(need({ all: [cap('missing.one')] }), available, facts, options))
    expect(isCapabilityDenial(denied)).toBe(true)
    expect(isCapabilityDenial(null)).toBe(false)
    expect(isCapabilityDenial('x')).toBe(false)
    expect(isCapabilityDenial({ code: 'x', message: 'm' })).toBe(false)
    expect(isCapabilityDenial({ ...denied, scope: 'nope' })).toBe(false)
    expect(isCapabilityDenial({ ...denied, missing: 'x' })).toBe(false)
    expect(isCapabilityDenial({ ...denied, missing: [1] })).toBe(false)
    expect(isCapabilityDenial({ ...denied, requiredMode: 'bogus' })).toBe(false)
    expect(isCapabilityDenial({ ...denied, requiredMode: 'native' })).toBe(false)
    expect(isCapabilityDenial({ ...denied, contract: 1 })).toBe(false)
    expect(isCapabilityDenial({ ...denied, remedy: 1 })).toBe(false)
    expect(isCapabilityDenial({ ...denied, correlation: 1 })).toBe(false)
    expect(isCapabilityDenial({ ...denied, code: 1 })).toBe(false)
    expect(isCapabilityDenial({ ...denied, message: 1 })).toBe(false)
  })
})
