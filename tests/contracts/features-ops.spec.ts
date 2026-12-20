import { describe, expect, it, vi } from 'vitest'
import { ok, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  OPS_DEFAULT_ENABLED,
  OPS_ERROR_CODES,
  OPS_EVIDENCE_INCOMPLETE_CODE,
  OPS_RISK_DELAYED_CAPABILITIES,
  OPS_RISK_DISCLOSURE_DISABLED,
  OPS_RISK_DISCLOSURE_ENABLED,
  OPS_SETTINGS_ID,
  createInitialOpsSettingsState,
  createOpsCompatibilityFeature,
  createOpsSettingsField,
  describeOpsRisk,
  isOpsEnabled,
  opsCompatibilityRelease,
  type OpsActivityInput,
  type OpsGuardInput,
  type OpsSettingsInput,
} from '../../packages/features/src/ops.ts'
import { digestValue, type FeatureScope } from '../../packages/features/src/internal/contracts.ts'
import {
  createTestFeatureGate,
  denialCode,
  featureBudget,
  featureScope,
  must,
  relativeTarget,
} from '../support/feature-fixtures.ts'

const RELEASE = '0.2.1'
const DIGEST = digestValue('ops-evidence')
const SNAPSHOT = digestValue('ops-snapshot')

function enabledInput(overrides: Partial<OpsSettingsInput> = {}): OpsSettingsInput {
  return { enabled: true, release: RELEASE, settingsAvailable: true, ...overrides }
}

function enabledFeature(scope = featureScope(), options: { enabled?: boolean; release?: string; settingsAvailable?: boolean } = {}) {
  const gate = createTestFeatureGate(scope)
  const feature = createOpsCompatibilityFeature({
    gate,
    release: options.release ?? RELEASE,
    settingsAvailable: options.settingsAvailable ?? true,
    enabled: options.enabled ?? true,
  })
  return { gate, feature, scope }
}

function guardInput(scope: FeatureScope, overrides: Partial<OpsGuardInput> = {}): OpsGuardInput {
  return {
    trustedDispatch: true,
    operation: 'ops_write_file',
    tool: 'ops_write_file',
    kind: 'exec',
    scope,
    ...overrides,
  }
}

function activityInput<T>(overrides: Partial<OpsActivityInput<T>> = {}): OpsActivityInput<T> {
  return {
    activityId: 'activity-1',
    liveEvidence: true,
    complete: true,
    fingerprint: DIGEST,
    snapshotDigest: SNAPSHOT,
    ...overrides,
  }
}

const runBody = async (payload: Result<{ marker: string }>): Promise<Result<{ marker: string }>> => payload

describe('OPS settings and version scope (INV-OPS-001)', () => {
  it('accepts only modern DSH 0.2.* releases', () => {
    for (const release of ['0.2.0', '0.2.1', '0.2.1-rc.2', '0.2.2-alpha.2', '0.2.10+local']) {
      expect(opsCompatibilityRelease(release), release).toBe(true)
    }
    for (const release of [undefined, '', '0.1.0', '0.1.13', '0.3.0', '1.2.3', '0.2', '0.2.x', 'v0.2.1']) {
      expect(opsCompatibilityRelease(release), String(release)).toBe(false)
    }
    expect(OPS_SETTINGS_ID).toBe('multi-root-ops-compatibility')
    expect(OPS_DEFAULT_ENABLED).toBe(false)
  })

  it('requires explicit boolean true, an eligible release and the live Settings service', () => {
    expect(isOpsEnabled({})).toBe(false)
    expect(isOpsEnabled({ enabled: true })).toBe(false)
    expect(isOpsEnabled({ enabled: true, release: RELEASE })).toBe(false)
    expect(isOpsEnabled({ enabled: true, release: RELEASE, settingsAvailable: false })).toBe(false)
    expect(isOpsEnabled({ enabled: true, release: '0.1.13', settingsAvailable: true })).toBe(false)
    expect(isOpsEnabled({ enabled: false, release: RELEASE, settingsAvailable: true })).toBe(false)
    expect(isOpsEnabled({ enabled: 'true', release: RELEASE, settingsAvailable: true })).toBe(false)
    expect(isOpsEnabled({ enabled: 1, release: RELEASE, settingsAvailable: true })).toBe(false)
    expect(isOpsEnabled(enabledInput())).toBe(true)
  })

  it('builds deterministic initial state with fixed disabled reasons and field publication', () => {
    const defaultOff = createInitialOpsSettingsState({ release: RELEASE, settingsAvailable: true })
    expect(defaultOff.enabled).toBe(false)
    expect(defaultOff.disabledReason).toBe(OPS_ERROR_CODES.defaultOff)
    expect(defaultOff.generation).toBe(0)
    expect(defaultOff.tokenId).toBeUndefined()
    expect(defaultOff.settingsField.published).toBe(true)
    expect(defaultOff.settingsField.editable).toBe(true)
    expect(defaultOff.settingsField.defaultValue).toBe(false)
    expect(defaultOff.settingsField.experimental).toBe(true)

    const missingSettings = createInitialOpsSettingsState(enabledInput({ settingsAvailable: false }))
    expect(missingSettings.enabled).toBe(false)
    expect(missingSettings.disabledReason).toBe(OPS_ERROR_CODES.settingsUnavailable)
    expect(missingSettings.settingsField.published).toBe(false)
    expect(missingSettings.settingsField.editable).toBe(false)

    const oldHost = createInitialOpsSettingsState(enabledInput({ release: '0.1.13' }))
    expect(oldHost.enabled).toBe(false)
    expect(oldHost.disabledReason).toBe(OPS_ERROR_CODES.releaseUnsupported)
    expect(oldHost.settingsField.published).toBe(false)
    expect(oldHost.settingsField.editable).toBe(false)
    expect(oldHost.releaseEligible).toBe(false)

    const live = createInitialOpsSettingsState(enabledInput())
    expect(live.enabled).toBe(true)
    expect(live.disabledReason).toBeUndefined()
    expect(createInitialOpsSettingsState(enabledInput())).toEqual(live)
    expect(live.nativeFenceNote).toContain('fs/shell/PTC/PTY')
  })

  it('publishes an editable Settings field only for 0.2.* with a live modern service', () => {
    const published = createOpsSettingsField('0.2.1-rc.2', true)
    expect(published).toMatchObject({
      id: OPS_SETTINGS_ID,
      published: true,
      publish: true,
      editable: true,
      defaultValue: false,
      default: false,
      experimental: true,
      reason: undefined,
    })
    expect(published.description).toContain(OPS_RISK_DISCLOSURE_ENABLED.zh)
    expect(published.description).toContain(OPS_RISK_DISCLOSURE_DISABLED.en)

    for (const [release, settingsAvailable] of [
      ['0.1.13', true],
      ['0.2.1', false],
      [undefined, true],
    ] as const) {
      const field = createOpsSettingsField(release, settingsAvailable)
      expect(field.published).toBe(false)
      expect(field.publish).toBe(false)
      expect(field.editable).toBe(false)
      expect(field.defaultValue).toBe(false)
      expect(field.reason).toBe(opsCompatibilityRelease(release) ? OPS_ERROR_CODES.settingsUnavailable : OPS_ERROR_CODES.releaseUnsupported)
    }
  })
})

describe('OPS risk disclosure (INV-OPS-007, INV-OPS-008)', () => {
  it('discloses the experimental subset, off-risk and delayed capabilities without forbidden claims', () => {
    const risk = describeOpsRisk()
    expect(risk.experimental).toBe(true)
    expect(risk.defaultEnabled).toBe(false)
    expect(risk.releaseScope).toBe('0.2.*')
    expect(risk.neverAutoStart).toBe(true)

    const enabled = `${OPS_RISK_DISCLOSURE_ENABLED.zh} ${OPS_RISK_DISCLOSURE_ENABLED.en}`
    expect(enabled).toMatch(/实验性|experimental/i)
    expect(enabled).toMatch(/默认关闭|off by default/i)
    expect(enabled).toMatch(/0\.2\.\*/)
    expect(enabled).toMatch(/附加根|additional-root/i)
    expect(enabled).toMatch(/PTC/)
    expect(enabled).toMatch(/后台缓存|background caches/i)
    expect(enabled).toMatch(/读取|reads/i)
    expect(enabled).toMatch(/写入|writes/i)
    expect(enabled).toMatch(/不会自动启动|never start automatically/i)

    const disabled = `${OPS_RISK_DISCLOSURE_DISABLED.zh} ${OPS_RISK_DISCLOSURE_DISABLED.en}`
    expect(disabled).toMatch(/原生|native/i)
    expect(disabled).toMatch(/fs\/shell\/PTC\/PTY/)
    expect(disabled).toMatch(/只读附加根|read-only additional roots/i)
    expect(disabled).toMatch(/风险|risk/i)

    const serialized = JSON.stringify(risk)
    expect(serialized).not.toContain('关闭即保护')
    expect(serialized.toLowerCase()).not.toContain('off is protection')
    expect(serialized.toLowerCase()).not.toContain('off is safe')

    expect(OPS_RISK_DELAYED_CAPABILITIES).toBe(risk.delayedCapabilities)
    const delayed = JSON.stringify(OPS_RISK_DELAYED_CAPABILITIES)
    for (const fragment of [
      'P5 remaining',
      'WW/RO fixed-file',
      'PTC normal usability',
      'background Bash',
      'maintenance/purge',
      'Windows protected Worker',
      'full OPS compatibility',
      'never',
    ]) {
      expect(delayed.toLowerCase()).toContain(fragment.toLowerCase())
    }
  })
})

describe('OPS default-off behavior and native fence independence (INV-OPS-001, INV-OPS-004)', () => {
  it('returns allow without adaptation when off and leaves native fences untouched', async () => {
    const scope = featureScope({ authority: 'unavailable', deniedRoots: ['/workspace/ro'], sessionMode: 'read-only' })
    const gate = createTestFeatureGate(scope)
    const feature = createOpsCompatibilityFeature({
      gate,
      release: RELEASE,
      settingsAvailable: true,
      enabled: false,
    })
    expect(feature.status().enabled).toBe(false)
    expect(feature.status().disabledReason).toBe(OPS_ERROR_CODES.defaultOff)
    expect(feature.isEnabled()).toBe(false)

    const decision = feature.guardBeforeBody({ trustedDispatch: false, operation: 'ops_write_file', scope })
    expect(decision).toEqual({ allowed: true, adapted: false })
    const entered = must(feature.enterCall({ trustedDispatch: false, operation: 'ops_write_file', scope }))
    expect(entered.adapted).toBe(false)
    expect(entered.token).toBeUndefined()

    const payload = ok({ marker: 'unchanged-off' })
    const result = await feature.runGuarded(
      { trustedDispatch: false, operation: 'ops_write_file', origin: scope.origin, scope },
      featureBudget(),
      async () => await runBody(payload),
    )
    expect(result).toBe(payload)
    expect(gate.state.bodyCalls).toBe(1)

    const observed = feature.observeActivity(activityInput({ result: payload }))
    expect(observed.result).toBe(payload)
    expect(observed.observation.adapted).toBe(false)
    expect(observed.observation.eligible).toBe(false)

    const independence = feature.describeNativeIndependence()
    expect(independence.replacesNativeFence).toBe(false)
    expect(independence.installsFence).toBe(false)
    expect(independence.disableAffectsNativeFences).toBe(false)
    expect(feature.status().nativeFenceNote).toContain('fs/shell/PTC/PTY')
  })

  it('keeps 0.1.* forced off even with enabled:true written by hand', async () => {
    const gate = createTestFeatureGate(featureScope())
    const feature = createOpsCompatibilityFeature({
      gate,
      release: '0.1.13',
      settingsAvailable: true,
      enabled: true,
    })
    expect(feature.status().enabled).toBe(false)
    expect(feature.status().disabledReason).toBe(OPS_ERROR_CODES.releaseUnsupported)
    expect(feature.status().settingsField.published).toBe(false)
    const decision = feature.guardBeforeBody(guardInput(featureScope({ authority: 'unavailable' })))
    expect(decision.allowed).toBe(true)
    expect(decision.adapted).toBe(false)
    expect(feature.captureToken()).toBeUndefined()
    expect(feature.checkReviewToken(undefined).ok).toBe(false)
    const observed = feature.observeActivity(activityInput())
    expect(observed.observation.adapted).toBe(false)
    expect(observed.observation.eligible).toBe(false)
  })
})

describe('OPS generation tokens and invalidation (INV-OPS-002)', () => {
  it('creates a fresh opaque token on each enable transition and rejects stale tokens', () => {
    const scope = featureScope()
    const { feature } = enabledFeature(scope, { enabled: false })
    feature.updateSettings(enabledInput())
    const first = feature.captureToken()
    expect(first).toBeDefined()
    expect(feature.status().tokenId).toBe(first!.id)
    expect(must(feature.checkToken(first))).toBe(true)
    expect(must(feature.checkReviewToken(first!.id))).toBe(true)

    feature.setEnabled(false)
    expect(feature.captureToken()).toBeUndefined()
    expect(denialCode(feature.checkToken(first))).toBe(OPS_ERROR_CODES.generationStale)
    expect(denialCode(feature.checkReviewToken(first))).toBe(OPS_ERROR_CODES.generationChanged)

    feature.setEnabled(true)
    const second = feature.captureToken()
    expect(second).toBeDefined()
    expect(second).not.toBe(first)
    expect(second!.id).not.toBe(first!.id)
    expect(second!.generation).toBeGreaterThan(first!.generation)
    expect(denialCode(feature.checkToken(first))).toBe(OPS_ERROR_CODES.generationStale)
    expect(must(feature.checkToken(second))).toBe(true)
  })

  it('invalidates the token on settings changes while enabled', () => {
    const scope = featureScope()
    const { feature } = enabledFeature(scope, { enabled: false })
    feature.updateSettings(enabledInput())
    const first = feature.captureToken()
    const handle = must(feature.enterCall(guardInput(scope)))
    expect(handle.adapted).toBe(true)
    expect(handle.token).toBe(first)

    feature.updateSettings(enabledInput({ release: '0.2.2' }))
    const second = feature.captureToken()
    expect(second).not.toBe(first)
    expect(denialCode(feature.checkReviewToken(first))).toBe(OPS_ERROR_CODES.generationChanged)
    expect(denialCode(feature.beforeResultStore(handle, scope))).toBe(OPS_ERROR_CODES.generationStale)
    feature.completeCall(handle)
    expect(feature.activeCallCount()).toBe(0)

    const same = feature.captureToken()
    feature.updateSettings(enabledInput({ release: '0.2.2' }))
    expect(feature.captureToken()).toBe(same)
  })

  it('invalidates pending calls on mode, opsGeneration and host-run changes', () => {
    const scope = featureScope({ sessionMode: 'workspace-write' })
    const { feature } = enabledFeature(scope, { enabled: false })
    feature.updateSettings(enabledInput())
    expect(feature.guardBeforeBody(guardInput(scope)).allowed).toBe(true)
    const handle = must(feature.enterCall(guardInput(scope)))
    const oldToken = feature.captureToken()

    const newMode = featureScope({ sessionMode: 'danger-full-access' })
    expect(denialCode(feature.beforeResultStore(handle, newMode))).toBe(OPS_ERROR_CODES.generationStale)
    const nextToken = feature.captureToken()
    expect(nextToken).not.toBe(oldToken)
    expect(denialCode(feature.checkReviewToken(oldToken))).toBe(OPS_ERROR_CODES.generationChanged)

    const newScope = featureScope({ sessionMode: 'danger-full-access' })
    expect(feature.guardBeforeBody(guardInput(newScope)).allowed).toBe(true)
    const beforeOpsGen = feature.captureToken()
    const changedOpsGen = featureScope({ sessionMode: 'danger-full-access', opsGeneration: 'gen-2' })
    expect(feature.guardBeforeBody(guardInput(changedOpsGen)).allowed).toBe(true)
    expect(feature.captureToken()).not.toBe(beforeOpsGen)

    const beforeHostRun = feature.captureToken()
    const changedRun = featureScope({
      sessionMode: 'danger-full-access',
      opsGeneration: 'gen-2',
      hostRun: 'run-other',
    })
    expect(feature.guardBeforeBody(guardInput(changedRun)).allowed).toBe(true)
    expect(feature.captureToken()).not.toBe(beforeHostRun)
    feature.completeCall(handle)
  })
})

describe('OPS conservative denial before body (INV-OPS-003, INV-OPS-005)', () => {
  it('denies every mode when the Registry authority is unavailable', () => {
    for (const sessionMode of ['read-only', 'workspace-write', 'danger-full-access'] as const) {
      const scope = featureScope({ authority: 'unavailable', sessionMode })
      const { feature } = enabledFeature(scope)
      const decision = feature.guardBeforeBody(guardInput(scope))
      expect(decision.allowed).toBe(false)
      expect(decision.code).toBe(OPS_ERROR_CODES.authorityUnavailable)
      expect(decision.message).toMatch(/authority/i)
    }
  })

  it('denies WW/RO calls with any deny boundary before the OPS body', () => {
    for (const sessionMode of ['workspace-write', 'read-only'] as const) {
      const scope = featureScope({ sessionMode, deniedRoots: ['/workspace/ro'] })
      const { feature } = enabledFeature(scope)
      const decision = feature.guardBeforeBody(guardInput(scope))
      expect(decision.allowed).toBe(false)
      expect(decision.code).toBe(OPS_ERROR_CODES.denyBoundary)

      const explicitScope = featureScope({ sessionMode, deniedRoots: [] })
      const explicit = feature.guardBeforeBody(guardInput(explicitScope, { explicitDenyBoundary: true }))
      expect(explicit.code).toBe(OPS_ERROR_CODES.denyBoundary)
      const explicitArray = feature.guardBeforeBody(guardInput(explicitScope, { explicitDenyBoundary: ['/other'] }))
      expect(explicitArray.code).toBe(OPS_ERROR_CODES.denyBoundary)

      const cleanScope = featureScope({ sessionMode, deniedRoots: [] })
      expect(feature.guardBeforeBody(guardInput(cleanScope)).allowed).toBe(true)
    }
  })

  it('denies Full-access boundaries without installed protection or proven capability', () => {
    const scope = featureScope({ sessionMode: 'danger-full-access', deniedRoots: ['/workspace/ro'] })
    const { feature } = enabledFeature(scope)

    expect(feature.guardBeforeBody(guardInput(scope, { protectionReady: false, capabilityProven: true })).code)
      .toBe(OPS_ERROR_CODES.protectionUnavailable)
    expect(feature.guardBeforeBody(guardInput(scope, { protectionReady: true, capabilityProven: false })).code)
      .toBe(OPS_ERROR_CODES.capabilityUnproven)
    expect(feature.guardBeforeBody(guardInput(scope, { protectionReady: true })).code)
      .toBe(OPS_ERROR_CODES.capabilityUnproven)
    expect(feature.guardBeforeBody(guardInput(scope, { protectionReady: true, capabilityProven: true, kind: 'unknown' })).code)
      .toBe(OPS_ERROR_CODES.capabilityUnproven)

    const capScope = featureScope({
      sessionMode: 'danger-full-access',
      deniedRoots: [],
      toolAccess: { edit: 'read-only' },
    })
    expect(feature.guardBeforeBody(guardInput(capScope, { protectionReady: false, capabilityProven: true })).code)
      .toBe(OPS_ERROR_CODES.protectionUnavailable)

    const allowed = feature.guardBeforeBody(guardInput(scope, {
      protectionReady: true,
      capabilityProven: true,
      argsHash: digestValue('args'),
      targets: [relativeTarget('root-1', ['file.txt'])],
    }))
    expect(allowed.allowed).toBe(true)
    expect(allowed.adapted).toBe(true)
  })

  it('denies background and maintenance execution without trusting argv, cwd or stdin hints', () => {
    const scope = featureScope({ sessionMode: 'danger-full-access', deniedRoots: ['/workspace/ro'] })
    const { feature } = enabledFeature(scope)
    const base = {
      protectionReady: true,
      capabilityProven: true,
      argv: ['ops-worker', '--maintenance'],
      cwd: '/workspace/primary',
      stdin: 'private-handoff',
      launchLedger: { minted: true },
    } as const
    expect(feature.guardBeforeBody(guardInput(scope, { ...base, backgroundBash: true })).code)
      .toBe(OPS_ERROR_CODES.capabilityUnproven)
    expect(feature.guardBeforeBody(guardInput(scope, { ...base, background: true })).code)
      .toBe(OPS_ERROR_CODES.capabilityUnproven)
    expect(feature.guardBeforeBody(guardInput(scope, { ...base, maintenance: true })).code)
      .toBe(OPS_ERROR_CODES.capabilityUnproven)
    expect(feature.guardBeforeBody(guardInput(scope, { ...base, purge: true })).code)
      .toBe(OPS_ERROR_CODES.capabilityUnproven)
    expect(feature.guardBeforeBody(guardInput(scope, { ...base, run_in_background: true })).code)
      .toBe(OPS_ERROR_CODES.capabilityUnproven)
    expect(feature.guardBeforeBody(guardInput(scope, base)).allowed).toBe(true)
  })

  it('refuses untrusted dispatch and forged mode/workspace overrides', () => {
    const scope = featureScope({ sessionMode: 'workspace-write', deniedRoots: [], primaryRoot: '/workspace/primary' })
    const { feature } = enabledFeature(scope)
    expect(feature.guardBeforeBody(guardInput(scope, { trustedDispatch: false })).code)
      .toBe(OPS_ERROR_CODES.dispatchUntrusted)
    expect(feature.guardBeforeBody(guardInput(scope, { trustedDispatch: undefined })).code)
      .toBe(OPS_ERROR_CODES.dispatchUntrusted)

    expect(feature.guardBeforeBody(guardInput(scope, {
      requestedMode: 'danger-full-access',
      protectionReady: true,
      capabilityProven: true,
    })).code).toBe(OPS_ERROR_CODES.invalidArguments)
    expect(feature.guardBeforeBody(guardInput(scope, { mode: 'enhanced' })).code)
      .toBe(OPS_ERROR_CODES.invalidArguments)
    expect(feature.guardBeforeBody(guardInput(scope, { workspaceRoot: '/workspace/ro' })).code)
      .toBe(OPS_ERROR_CODES.invalidArguments)
    expect(feature.guardBeforeBody(guardInput(scope, { requestedWorkspaceRoot: '/workspace/ro' })).code)
      .toBe(OPS_ERROR_CODES.invalidArguments)

    expect(feature.guardBeforeBody(guardInput(scope, {
      requestedMode: 'workspace-write',
      workspaceRoot: '/workspace/primary',
    })).allowed).toBe(true)
  })

  it('retains entered-call protection through disable and rejects new calls after close', () => {
    const scope = featureScope()
    const { feature } = enabledFeature(scope, { enabled: false })
    feature.updateSettings(enabledInput())
    const handle = must(feature.enterCall(guardInput(scope)))
    expect(handle.adapted).toBe(true)
    expect(handle.token).toBeDefined()
    expect(feature.activeCallCount()).toBe(1)

    feature.setEnabled(false)
    expect(feature.captureToken()).toBeUndefined()
    expect(denialCode(feature.beforeResultStore(handle))).toBe(OPS_ERROR_CODES.generationStale)
    expect(() => { feature.completeCall(handle) }).not.toThrow()
    expect(feature.activeCallCount()).toBe(0)
    const offEntered = must(feature.enterCall(guardInput(scope)))
    expect(offEntered.adapted).toBe(false)

    feature.setEnabled(true)
    const second = must(feature.enterCall(guardInput(scope)))
    expect(second.adapted).toBe(true)
    feature.close()
    expect(feature.status().closed).toBe(true)
    expect(feature.status().enabled).toBe(false)
    expect(denialCode(feature.enterCall(guardInput(scope)))).toBe(OPS_ERROR_CODES.disabled)
    expect(feature.guardBeforeBody(guardInput(scope)).code).toBe(OPS_ERROR_CODES.disabled)
    expect(feature.activeCallCount()).toBe(1)
    expect(() => { feature.completeCall(second) }).not.toThrow()
    expect(feature.activeCallCount()).toBe(0)
    feature.dispose()
    feature.dispose()
    expect(feature.activeCallCount()).toBe(0)
  })
})

describe('OPS guarded execution and result store (INV-OPS-002, INV-OPS-003)', () => {
  it('checks the injected FeatureGate first and never calls the body on denial', async () => {
    const scope = featureScope({ deniedRoots: ['/workspace/ro'] })
    const { gate, feature } = enabledFeature(scope)
    const body = vi.fn(async () => ok({ marker: 'should-not-run' }))

    gate.state.revoke = true
    const deniedByGate = await feature.runGuarded(
      { trustedDispatch: true, operation: 'ops_write_file', origin: scope.origin, scope },
      featureBudget(),
      body,
    )
    expect(denialCode(deniedByGate)).toBe('admission-denied')
    expect(body).not.toHaveBeenCalled()

    gate.state.revoke = false
    const deniedByGuard = await feature.runGuarded(
      { trustedDispatch: true, operation: 'ops_write_file', origin: scope.origin, scope },
      featureBudget(),
      body,
    )
    expect(denialCode(deniedByGuard)).toBe(OPS_ERROR_CODES.denyBoundary)
    expect(body).not.toHaveBeenCalled()
    expect(gate.state.admissions).toHaveLength(2)
    expect(gate.state.admissions[1]?.operation).toBe('ops_write_file')
  })

  it('returns the admitted body result exactly unchanged and completes the entered call', async () => {
    const scope = featureScope({ deniedRoots: [] })
    const { feature } = enabledFeature(scope)
    const payload = ok({ marker: 'exact-reference' })
    const received = await feature.runGuarded(
      {
        trustedDispatch: true,
        operation: 'ops_write_file',
        tool: 'ops_write_file',
        kind: 'exec',
        origin: scope.origin,
        scope,
        argsHash: digestValue('args'),
        targets: [relativeTarget('root-1', ['file.txt'])],
      },
      featureBudget(),
      async () => payload,
    )
    expect(received).toBe(payload)
    expect(feature.activeCallCount()).toBe(0)
  })

  it('rejects ops-generation-stale when the token changes after admission or during the body', async () => {
    const scope = featureScope({ deniedRoots: [] })
    const { gate, feature } = enabledFeature(scope)
    const beforeBody = vi.fn(async () => ok({ marker: 'never' }))
    gate.state.onAdmit = () => {
      feature.setEnabled(false)
    }
    const staleBefore = await feature.runGuarded(
      { trustedDispatch: true, operation: 'ops_write_file', origin: scope.origin, scope },
      featureBudget(),
      beforeBody,
    )
    expect(denialCode(staleBefore)).toBe(OPS_ERROR_CODES.generationStale)
    expect(beforeBody).not.toHaveBeenCalled()

    gate.state.onAdmit = undefined
    feature.setEnabled(true)
    const afterBody = await feature.runGuarded(
      { trustedDispatch: true, operation: 'ops_write_file', origin: scope.origin, scope },
      featureBudget(),
      async () => {
        feature.setEnabled(false)
        return ok({ marker: 'body-ran-but-not-stored' })
      },
    )
    expect(denialCode(afterBody)).toBe(OPS_ERROR_CODES.generationStale)
    expect(feature.activeCallCount()).toBe(0)
  })

  it('revalidates the admitted scope after the body before returning the result', async () => {
    const scope = featureScope({ deniedRoots: [] })
    const { gate, feature } = enabledFeature(scope)
    const changedScope = featureScope({
      deniedRoots: [],
      roots: [{ id: 'extra-root', path: '/workspace/extra', access: 'read-write', effective: 'read-write' }],
    })
    gate.state.onAdmit = (_request, call) => {
      if (call === 1) gate.setScope(changedScope)
    }
    const stale = await feature.runGuarded(
      { trustedDispatch: true, operation: 'ops_write_file', origin: scope.origin, scope },
      featureBudget(),
      async () => ok({ marker: 'stale-scope' }),
    )
    expect(denialCode(stale)).toBe(OPS_ERROR_CODES.generationStale)
    expect(gate.state.admissions.map(entry => entry.operation)).toEqual([
      'ops_write_file',
      'ops_write_file.result',
    ])

    const revoked = enabledFeature(scope)
    const denied = await revoked.feature.runGuarded(
      { trustedDispatch: true, operation: 'ops_write_file', origin: scope.origin, scope },
      featureBudget(),
      async () => {
        revoked.gate.state.revoke = true
        return ok({ marker: 'revoked-after-body' })
      },
    )
    expect(denied.ok).toBe(false)
    expect(revoked.feature.activeCallCount()).toBe(0)
  })

  it('keeps OPS off body results unchanged through runGuarded', async () => {
    const scope = featureScope({ authority: 'unavailable', deniedRoots: ['/workspace/ro'] })
    const gate = createTestFeatureGate(scope)
    const feature = createOpsCompatibilityFeature({ gate, release: RELEASE, settingsAvailable: true, enabled: false })
    const payload: Result<{ marker: string }> = ok({ marker: 'off-body' })
    const received = await feature.runGuarded(
      { trustedDispatch: false, operation: 'ops_write_file', origin: scope.origin, scope },
      featureBudget(),
      async () => payload,
    )
    expect(received).toBe(payload)
    expect(gate.state.bodyCalls).toBe(1)
  })
})

describe('OPS result observer and activity evidence (INV-OPS-006)', () => {
  it('records eligible live evidence without changing the result reference', () => {
    const scope = featureScope({ deniedRoots: [] })
    const { feature } = enabledFeature(scope)
    expect(feature.guardBeforeBody(guardInput(scope)).allowed).toBe(true)
    const token = feature.captureToken()
    const original = { content: 'SECRET-FILE-CONTENT' }
    const observed = feature.observeActivity(activityInput({
      scope,
      token,
      result: original,
      trustedDispatch: true,
    }))
    expect(observed.result).toBe(original)
    expect(observed.observation.adapted).toBe(true)
    expect(observed.observation.eligible).toBe(true)
    expect(observed.observation.complete).toBe(true)
    expect(observed.observation.incomplete).toBe(false)
    expect(observed.observation.reason).toBeUndefined()
    expect(observed.observation.warnings).toEqual([])
    expect(observed.observation.fingerprint).toBe(DIGEST)
  })

  it('marks failed fingerprints/snapshots incomplete with fixed sanitized warnings', () => {
    const scope = featureScope({ deniedRoots: [] })
    const { feature } = enabledFeature(scope)
    expect(feature.guardBeforeBody(guardInput(scope)).allowed).toBe(true)
    const secret = 'TOP-SECRET-CONTENT'
    const original = { content: secret }

    const failedFingerprint = feature.observeActivity(activityInput({
      activityId: 'activity-fail',
      scope,
      fingerprint: undefined,
      snapshotDigest: SNAPSHOT,
      result: original,
    }))
    expect(failedFingerprint.result).toBe(original)
    expect(failedFingerprint.observation.incomplete).toBe(true)
    expect(failedFingerprint.observation.complete).toBe(false)
    expect(failedFingerprint.observation.eligible).toBe(false)
    expect(failedFingerprint.observation.reason).toBe(OPS_EVIDENCE_INCOMPLETE_CODE)
    expect(failedFingerprint.observation.warnings).toEqual([{
      code: OPS_EVIDENCE_INCOMPLETE_CODE,
      activityId: 'activity-fail',
      field: 'fingerprint',
      message: 'OPS file activity evidence is incomplete',
    }])

    const thrown = feature.observeActivity(activityInput({
      activityId: 'activity-throw',
      scope,
      computeFingerprint: () => { throw new Error(`raw error ${secret}`) },
      result: original,
    }))
    expect(thrown.result).toBe(original)
    expect(thrown.observation.incomplete).toBe(true)
    expect(thrown.observation.eligible).toBe(false)
    const evidenceText = JSON.stringify(thrown.observation)
    expect(evidenceText).not.toContain(secret)
    expect(evidenceText).not.toContain('raw error')
    expect(thrown.observation.warnings[0]?.field).toBe('fingerprint')

    const failedSnapshot = feature.observeActivity(activityInput({
      activityId: 'activity-snapshot',
      scope,
      snapshotFailed: true,
      result: original,
    }))
    expect(failedSnapshot.observation.warnings[0]?.field).toBe('snapshot')
    expect(JSON.stringify(failedSnapshot.observation)).not.toContain(secret)
    expect(failedSnapshot.observation.warnings[0]?.code).toBe(OPS_EVIDENCE_INCOMPLETE_CODE)
  })

  it('excludes historical activity without live evidence even when persistHistorical is requested', () => {
    const scope = featureScope({ deniedRoots: [] })
    const { feature } = enabledFeature(scope)
    expect(feature.guardBeforeBody(guardInput(scope)).allowed).toBe(true)
    const historical = feature.observeActivity(activityInput({
      activityId: 'historical-1',
      scope,
      liveEvidence: false,
      persistHistorical: true,
    }))
    expect(historical.observation.adapted).toBe(true)
    expect(historical.observation.liveEvidence).toBe(false)
    expect(historical.observation.persistHistorical).toBe(true)
    expect(historical.observation.eligible).toBe(false)
    expect(historical.observation.complete).toBe(false)
    expect(historical.observation.incomplete).toBe(true)
    expect(historical.observation.reason).toBe(OPS_ERROR_CODES.missingLiveEvidence)
    expect(historical.observation.warnings).toEqual([])

    const incomplete = feature.observeActivity(activityInput({
      activityId: 'incomplete-live',
      scope,
      complete: false,
    }))
    expect(incomplete.observation.eligible).toBe(false)
    expect(incomplete.observation.complete).toBe(false)
    expect(incomplete.observation.incomplete).toBe(true)
  })

  it('excludes activity candidates carrying a stale token after a generation change', () => {
    const scope = featureScope({ deniedRoots: [] })
    const { feature } = enabledFeature(scope)
    expect(feature.guardBeforeBody(guardInput(scope)).allowed).toBe(true)
    const token = feature.captureToken()
    feature.setEnabled(false)
    feature.setEnabled(true)

    const stale = feature.observeActivity(activityInput({
      activityId: 'stale-activity',
      scope,
      token,
    }))
    expect(stale.observation.eligible).toBe(false)
    expect(stale.observation.incomplete).toBe(true)
    expect(stale.observation.reason).toBe(OPS_ERROR_CODES.generationStale)
    expect(feature.observeActivity(activityInput({
      activityId: 'fresh-activity',
      scope,
      token: feature.captureToken(),
    })).observation.eligible).toBe(true)
  })
})
