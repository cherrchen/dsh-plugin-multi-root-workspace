import { describe, expect, it } from 'vitest'
import {
  AUTO_REVIEW_ABSENT_REASON,
  AUTO_REVIEW_BASELINES,
  AUTO_REVIEW_BASELINE_METADATA,
  AUTO_REVIEW_BUNDLE_UNSELECTED_REASON,
  AUTO_REVIEW_COMPILE_PINS,
  AUTO_REVIEW_CURRENT_COMPILE_PIN,
  AUTO_REVIEW_CURRENT_RELEASES,
  AUTO_REVIEW_ERROR_CODES,
  AUTO_REVIEW_IMPLEMENTATIONS,
  AUTO_REVIEW_LEGACY_COMPILE_PIN,
  AUTO_REVIEW_LEGACY_RELEASES,
  AUTO_REVIEW_LOADER_DISABLED_REASON,
  AUTO_REVIEW_RELEASES,
  AUTO_REVIEW_SETTINGS_UNAVAILABLE_REASON,
  autoReviewBaselineFor,
  autoReviewCompilePin,
  isAutoReviewRelease,
  partitionReviewInstructions,
  requiresForkGate,
  resolveAutoReviewIntegration,
  type AutoReviewSettings,
  type ReviewContextSnapshot,
  type ReviewInstructionConstraint,
} from '../../packages/features/src/review.ts'
import {
  AUTO_REVIEW_CURRENT_RELEASES as ROOT_CURRENT_RELEASES,
  AUTO_REVIEW_CURRENT_COMPILE_PIN as ROOT_CURRENT_PIN,
  AUTO_REVIEW_IMPLEMENTATIONS as ROOT_IMPLEMENTATIONS,
  AUTO_REVIEW_LEGACY_RELEASES as ROOT_LEGACY_RELEASES,
  AUTO_REVIEW_LEGACY_COMPILE_PIN as ROOT_LEGACY_PIN,
  AUTO_REVIEW_RELEASES as ROOT_RELEASES,
  autoReviewBaseline as rootBaseline,
  autoReviewCompilePin as rootCompilePin,
} from '../../src/compat/auto-review-contract.ts'
import { SUPPORTED_DSH_RELEASES } from '../../src/compat/dsh-version.ts'

const enabledSettings: AutoReviewSettings = {
  settingsServiceAvailable: true,
  bundleSelected: true,
  loaderEnabled: true,
  componentRowEnabled: true,
  officialConfiguredEnabled: true,
}

const primary = '/workspace/primary'
const additional = '/workspace/additional'
const filePath = `${additional}/AGENTS.md`
const sha1 = async (text: string): Promise<string> => {
  const { createHash } = await import('node:crypto')
  return createHash('sha1').update(text).digest('hex')
}

function snapshotWith(
  constraints: readonly ReviewInstructionConstraint[],
  overrides: Partial<ReviewContextSnapshot> = {},
): ReviewContextSnapshot {
  return {
    schemaVersion: 1,
    environment: {
      sessionOrigin: primary,
      effectiveCwd: additional,
      sandboxMode: 'danger-full-access',
      registryAuthority: 'available',
      roots: [],
      writableRoots: [],
      deniedRoots: [],
      ambientWrites: true,
      readConfinement: false,
      primaryRootWritable: true,
      writeBoundary: 'ambient host writes minus explicit deny boundaries',
    },
    instructionProvenanceRoots: [additional],
    constraints,
    completeness: 'complete',
    fingerprint: 'f'.repeat(64) as ReviewContextSnapshot['fingerprint'],
    opsToken: 'ops',
    effectiveCwd: additional,
    sessionOrigin: primary,
    sessionId: 'session' as ReviewContextSnapshot['sessionId'],
    sessionEpoch: 'epoch' as ReviewContextSnapshot['sessionEpoch'],
    nativeInstructionFingerprint: 'native',
    ...overrides,
  }
}

function nativeEntry(
  text: string,
  changeDigest: string,
  mixed = false,
): { role: string; kind: string; source: Record<string, unknown>; content: readonly unknown[] } {
  return {
    kind: 'user-message',
    role: 'constraint',
    source: {
      kind: 'agent-instructions',
      baseline: true,
      baselineIdentity: JSON.stringify({ projectRoot: additional }),
      changes: [
        { action: 'set', path: 'AGENTS.md', digest: changeDigest },
        ...(mixed ? [{ action: 'set', path: 'AGENTS.md', digest: changeDigest }, { action: 'set', path: '$DSH_HOME/AGENTS.md', digest: 'global' }] : []),
      ],
    },
    content: [{ type: 'text', text }],
  }
}

describe('Auto Review exact joint release contract', () => {
  it('matches the root contract literals, partitions releases and stays a subset of ordinary support', () => {
    expect(AUTO_REVIEW_LEGACY_RELEASES).toEqual(ROOT_LEGACY_RELEASES)
    expect(AUTO_REVIEW_CURRENT_RELEASES).toEqual(ROOT_CURRENT_RELEASES)
    expect(AUTO_REVIEW_RELEASES).toEqual(ROOT_RELEASES)
    expect(AUTO_REVIEW_LEGACY_COMPILE_PIN).toBe(ROOT_LEGACY_PIN)
    expect(AUTO_REVIEW_CURRENT_COMPILE_PIN).toBe(ROOT_CURRENT_PIN)
    expect(AUTO_REVIEW_IMPLEMENTATIONS).toEqual(ROOT_IMPLEMENTATIONS)
    expect(AUTO_REVIEW_BASELINES).toEqual(['0.2.1', '0.2.2'])

    const legacy = new Set<string>(AUTO_REVIEW_LEGACY_RELEASES)
    const current = new Set<string>(AUTO_REVIEW_CURRENT_RELEASES)
    expect([...legacy].filter(release => current.has(release))).toEqual([])
    expect(new Set(AUTO_REVIEW_RELEASES).size).toBe(AUTO_REVIEW_RELEASES.length)
    const supported = new Set<string>(SUPPORTED_DSH_RELEASES)
    for (const release of AUTO_REVIEW_RELEASES) expect(supported.has(release)).toBe(true)

    expect(AUTO_REVIEW_BASELINE_METADATA).toHaveLength(2)
    expect(AUTO_REVIEW_BASELINE_METADATA.map(entry => entry.compilePin))
      .toEqual([ROOT_LEGACY_PIN, ROOT_CURRENT_PIN])
    expect(new Set(AUTO_REVIEW_BASELINE_METADATA.map(entry => entry.implementation)).size).toBe(2)
    expect(AUTO_REVIEW_COMPILE_PINS).toEqual({
      '0.2.1': ROOT_LEGACY_PIN,
      '0.2.2': ROOT_CURRENT_PIN,
    })
  })

  it('maps every contract release to exactly one baseline and reproduces the root helpers', () => {
    for (const release of AUTO_REVIEW_RELEASES) {
      const baseline = autoReviewBaselineFor(release)
      expect(baseline).toBe(rootBaseline(release))
      expect(isAutoReviewRelease(release)).toBe(true)
      expect(baseline).toBeDefined()
      expect(autoReviewCompilePin(baseline!)).toBe(rootCompilePin(baseline!))
      expect(requiresForkGate(baseline)).toBe(true)
    }
    expect(requiresForkGate(undefined)).toBe(false)
  })

  it('rejects unknown and adjacent releases with no fallback', () => {
    const unsupported = ['0.2.1-rc.1', '0.2.2-alpha.1', '0.2.3-alpha.1', '0.2.4', '0.1.7-rc.2', undefined, '']
    for (const release of unsupported) {
      expect(autoReviewBaselineFor(release)).toBeUndefined()
      expect(isAutoReviewRelease(release)).toBe(false)
      const state = resolveAutoReviewIntegration({
        ...(release === undefined ? {} : { release }),
        settings: enabledSettings,
      })
      expect(state.status).toBe('absent')
      expect(state.reason).toBe(AUTO_REVIEW_ABSENT_REASON)
      expect(state.settingsEntryAvailable).toBe(false)
      expect(state.componentRowEnabled).toBe(false)
      expect(state.settingsCardEnabled).toBe(false)
      expect(state.loaded).toBe(false)
    }
  })

  it('treats a release claimed by both baselines or a broken contract as absent', () => {
    const mutableCurrent = AUTO_REVIEW_CURRENT_RELEASES as unknown as string[]
    try {
      mutableCurrent.push('0.2.1-rc.5')
      expect(autoReviewBaselineFor('0.2.1-rc.5')).toBeUndefined()
      expect(autoReviewBaselineFor('0.2.2-alpha.2')).toBeUndefined()
      expect(isAutoReviewRelease('0.2.2-alpha.2')).toBe(false)
      const state = resolveAutoReviewIntegration({ release: '0.2.1-rc.5', settings: enabledSettings })
      expect(state.status).toBe('absent')
      expect(state.reason).toBe(AUTO_REVIEW_ABSENT_REASON)
      expect(state.settingsEntryAvailable).toBe(false)
    } finally {
      const index = mutableCurrent.indexOf('0.2.1-rc.5')
      if (index >= 0) mutableCurrent.splice(index, 1)
    }
    expect(autoReviewBaselineFor('0.2.1-rc.5')).toBe('0.2.1')
    expect(autoReviewBaselineFor('0.2.2-alpha.2')).toBe('0.2.2')
  })
})

describe('Auto Review default-off and dual-entry state resolver', () => {
  it('defaults off and never creates a settings entry without the Settings service', () => {
    const release = '0.2.2-alpha.2'
    const missingSettings = resolveAutoReviewIntegration({ release })
    expect(missingSettings.status).toBe('absent')
    expect(missingSettings.reason).toBe(AUTO_REVIEW_SETTINGS_UNAVAILABLE_REASON)
    expect(missingSettings.enabled).toBe(false)
    expect(missingSettings.owner).toBe('none')
    expect(missingSettings.settingsEntryAvailable).toBe(false)
    expect(missingSettings.componentRowEnabled).toBe(false)
    expect(missingSettings.settingsCardEnabled).toBe(false)

    const defaultOff = resolveAutoReviewIntegration({ release, settings: {} })
    expect(defaultOff.status).toBe('disabled')
    expect(defaultOff.enabled).toBe(false)
    expect(defaultOff.owner).toBe('none')
    expect(defaultOff.componentRowEnabled).toBe(false)
    expect(defaultOff.settingsCardEnabled).toBe(false)
    expect(defaultOff.loaded).toBe(false)

    const serviceMissing = resolveAutoReviewIntegration({
      release,
      settings: { ...enabledSettings, settingsServiceAvailable: false },
    })
    expect(serviceMissing.status).toBe('absent')
    expect(serviceMissing.settingsEntryAvailable).toBe(false)
    expect(serviceMissing.enabled).toBe(false)
  })

  it('requires explicit boolean true from either equivalent entry and exposes one canonical state', () => {
    for (const settings of [
      { ...enabledSettings, componentRowEnabled: true, settingsCardEnabled: false },
      { ...enabledSettings, componentRowEnabled: false, settingsCardEnabled: true },
      { ...enabledSettings, componentRowEnabled: true, settingsCardEnabled: true },
    ]) {
      const state = resolveAutoReviewIntegration({ release: '0.2.1-rc.2', settings })
      expect(state.status).toBe('enabled')
      expect(state.enabled).toBe(true)
      expect(state.owner).toBe('plugin')
      expect(state.baseline).toBe('0.2.1')
      expect(state.implementation).toBe(AUTO_REVIEW_IMPLEMENTATIONS['0.2.1'])
      expect(state.componentRowEnabled).toBe(true)
      expect(state.settingsCardEnabled).toBe(true)
      expect(state.settingsEntryAvailable).toBe(true)
    }
    for (const value of ['true', 1, {}, [], null, undefined, false]) {
      const state = resolveAutoReviewIntegration({
        release: '0.2.1-rc.2',
        settings: { ...enabledSettings, componentRowEnabled: value, settingsCardEnabled: value },
      })
      expect(state.enabled).toBe(false)
      expect(state.owner).toBe('official')
    }
  })

  it('resolves unselected bundle and disabled loader as disabled/absent even when an entry is true', () => {
    const unselected = resolveAutoReviewIntegration({
      release: '0.2.2-rc.5',
      settings: { ...enabledSettings, bundleSelected: false },
    })
    expect(unselected.status).toBe('disabled')
    expect(unselected.enabled).toBe(false)
    expect(unselected.owner).toBe('none')
    expect(unselected.reason).toBe(AUTO_REVIEW_BUNDLE_UNSELECTED_REASON)

    const loaderOff = resolveAutoReviewIntegration({
      release: '0.2.2-rc.5',
      settings: { ...enabledSettings, loaderEnabled: false },
    })
    expect(loaderOff.status).toBe('disabled')
    expect(loaderOff.enabled).toBe(false)
    expect(loaderOff.owner).toBe('none')
    expect(loaderOff.reason).toBe(AUTO_REVIEW_LOADER_DISABLED_REASON)
  })

  it('never selects official reviewer when bundle is unselected or originally disabled', () => {
    const unselected = resolveAutoReviewIntegration({
      release: '0.2.1-rc.5',
      settings: { ...enabledSettings, componentRowEnabled: false, settingsCardEnabled: false, bundleSelected: false },
    })
    expect(unselected.owner).toBe('none')
    const originalDisabled = resolveAutoReviewIntegration({
      release: '0.2.1-rc.5',
      settings: {
        ...enabledSettings,
        componentRowEnabled: false,
        settingsCardEnabled: false,
        officialConfiguredEnabled: false,
      },
    })
    expect(originalDisabled.status).toBe('disabled')
    expect(originalDisabled.owner).toBe('none')
    const allowed = resolveAutoReviewIntegration({
      release: '0.2.1-rc.5',
      settings: { ...enabledSettings, componentRowEnabled: false, settingsCardEnabled: false },
    })
    expect(allowed.owner).toBe('official')
  })

  it('exposes distinct fixed error codes for all required failure branches', () => {
    const required = [
      'missingSession',
      'missingPolicy',
      'remoteEnvironment',
      'effectiveCwdUnavailable',
      'fingerprintChanged',
      'opsGenerationChanged',
      'budgetExceeded',
      'instructionFailed',
      'mixedNativeStale',
    ] as const
    const codes = required.map(key => AUTO_REVIEW_ERROR_CODES[key])
    expect(new Set(codes).size).toBe(codes.length)
    expect(AUTO_REVIEW_ERROR_CODES.missingSession).toBe('review-context/missing-session')
    expect(AUTO_REVIEW_ERROR_CODES.missingPolicy).toBe('review-context/missing-policy')
    expect(AUTO_REVIEW_ERROR_CODES.remoteEnvironment).toBe('review-context/remote-environment')
    expect(AUTO_REVIEW_ERROR_CODES.effectiveCwdUnavailable).toBe('review-context/effective-cwd-unavailable')
    expect(AUTO_REVIEW_ERROR_CODES.fingerprintChanged).toBe('review-context/fingerprint-changed')
    expect(AUTO_REVIEW_ERROR_CODES.opsGenerationChanged).toBe('review-context/ops-generation-changed')
    expect(AUTO_REVIEW_ERROR_CODES.budgetExceeded).toBe('review-context/budget-exceeded')
  })
})

describe('Auto Review native instruction partition', () => {
  it('demotes additional-only historical native frames and supplies one fresh constraint without mutating input', async () => {
    const constraint: ReviewInstructionConstraint = {
      root: additional,
      path: filePath,
      relativeDirectory: '.',
      digest: 'sha256',
      text: 'current',
      chain: 'top-level',
    }
    const context = snapshotWith([constraint])
    const native = [nativeEntry('obsolete', await sha1('obsolete'))]
    const nativeCopy = structuredClone(native)
    const contextCopy = structuredClone(context)
    const result = partitionReviewInstructions(native, context)
    expect(result.currentNative).toHaveLength(0)
    expect(result.historical).toHaveLength(1)
    expect(result.historical[0]?.role).toBe('fact')
    expect(result.demoted).toEqual(native)
    expect(result.fresh).toEqual([constraint])
    expect(native).toEqual(nativeCopy)
    expect(context).toEqual(contextCopy)
  })

  it('withdraws additional-root constraints after removal without promoting old prose', async () => {
    const context = snapshotWith([])
    const result = partitionReviewInstructions([nativeEntry('old', await sha1('old'))], context)
    expect(result.currentNative).toEqual([])
    expect(result.historical).toHaveLength(1)
    expect(result.demoted).toHaveLength(1)
    expect(result.fresh).toEqual([])
  })

  it('deduplicates a proven-current mixed frame and preserves its other constraints', async () => {
    const constraint: ReviewInstructionConstraint = {
      root: additional,
      path: filePath,
      relativeDirectory: '.',
      digest: 'sha256',
      text: 'current',
      chain: 'top-level',
    }
    const context = snapshotWith([constraint])
    const mixed = nativeEntry('current', await sha1('current'), true)
    const result = partitionReviewInstructions([mixed], context)
    expect(result.currentNative).toEqual([mixed])
    expect(result.fresh).toEqual([])
    expect(result.historical).toEqual([])
  })

  it('fails closed on a stale or malformed mixed frame with distinct fixed codes', async () => {
    const staleContext = snapshotWith([{
      root: additional,
      path: filePath,
      relativeDirectory: '.',
      digest: 'sha256',
      text: 'current',
      chain: 'top-level',
    }])
    expect(() => partitionReviewInstructions([nativeEntry('obsolete', 'not-the-digest', true)], staleContext))
      .toThrow(AUTO_REVIEW_ERROR_CODES.mixedNativeStale)

    const malformed = nativeEntry('current', await sha1('current'))
    malformed.source.baselineIdentity = '{not json'
    expect(() => partitionReviewInstructions([malformed], staleContext))
      .toThrow(AUTO_REVIEW_ERROR_CODES.invalidNativeBaseline)

    const relativeRoot = nativeEntry('current', await sha1('current'))
    relativeRoot.source.baselineIdentity = JSON.stringify({ projectRoot: 'relative/root' })
    expect(() => partitionReviewInstructions([relativeRoot], staleContext))
      .toThrow(AUTO_REVIEW_ERROR_CODES.invalidNativeBaseline)

    const scoped = nativeEntry('current', await sha1('current'))
    delete scoped.source.baselineIdentity
    expect(() => partitionReviewInstructions([scoped], staleContext))
      .toThrow(AUTO_REVIEW_ERROR_CODES.nativeScopeIncomplete)
  })

  it('preserves native constraints at an unregistered effective cwd and honors the replacement baseline marker', async () => {
    const noRoots = snapshotWith([], { instructionProvenanceRoots: [], constraints: [] })
    const entry = nativeEntry('native project', await sha1('native project'))
    const preserved = partitionReviewInstructions([entry], noRoots)
    expect(preserved.currentNative).toEqual([entry])

    const context = snapshotWith([{
      root: additional,
      path: filePath,
      relativeDirectory: '.',
      digest: 'sha256',
      text: 'current',
      chain: 'top-level',
    }])
    const result = partitionReviewInstructions([
      nativeEntry('obsolete', await sha1('obsolete'), true),
      nativeEntry('current', await sha1('current'), true),
    ], context)
    expect(result.currentNative).toHaveLength(1)
    expect(result.historical).toHaveLength(1)
    expect(result.historical[0]?.role).toBe('fact')
  })
})
