/**
 * Pure, universal Auto Review release contract and settings state resolver.
 *
 * Mirrors the exact joint-support declaration owned by
 * `src/compat/auto-review-contract.ts` without importing the root package or
 * touching Node I/O. The hosted tests compare these literals against the root
 * declaration; production code never reads the root module.
 */

export const AUTO_REVIEW_LEGACY_RELEASES = ['0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.2.1-rc.5'] as const

export const AUTO_REVIEW_CURRENT_RELEASES = [
  '0.2.2-alpha.2',
  '0.2.2-alpha.3',
  '0.2.2-rc.1',
  '0.2.2-rc.2',
  '0.2.2-rc.3',
  '0.2.2-rc.4',
  '0.2.2-rc.5',
  '0.2.3-alpha.2',
  '0.2.3-alpha.3',
  '0.2.3-alpha.4',
] as const

export const AUTO_REVIEW_RELEASES = [...AUTO_REVIEW_LEGACY_RELEASES, ...AUTO_REVIEW_CURRENT_RELEASES] as const

export type AutoReviewRelease = typeof AUTO_REVIEW_RELEASES[number]

export const AUTO_REVIEW_BASELINES = ['0.2.1', '0.2.2'] as const

export type AutoReviewBaseline = typeof AUTO_REVIEW_BASELINES[number]

export const AUTO_REVIEW_LEGACY_COMPILE_PIN = '0.2.1-rc.5'
export const AUTO_REVIEW_CURRENT_COMPILE_PIN = '0.2.3-alpha.4'

export const AUTO_REVIEW_COMPILE_PINS: Readonly<Record<AutoReviewBaseline, string>> = {
  '0.2.1': AUTO_REVIEW_LEGACY_COMPILE_PIN,
  '0.2.2': AUTO_REVIEW_CURRENT_COMPILE_PIN,
}

/** The bundled implementation identifier each baseline loads, never imported statically. */
export const AUTO_REVIEW_IMPLEMENTATIONS: Readonly<Record<AutoReviewBaseline, string>> = {
  '0.2.1': './auto-review-legacy.js',
  '0.2.2': './auto-review-current.js',
}

export const AUTO_REVIEW_BASELINE_RELEASES: Readonly<Record<AutoReviewBaseline, readonly string[]>> = {
  '0.2.1': AUTO_REVIEW_LEGACY_RELEASES,
  '0.2.2': AUTO_REVIEW_CURRENT_RELEASES,
}

export const AUTO_REVIEW_BASELINE_METADATA: readonly Readonly<{
  baseline: AutoReviewBaseline
  releases: readonly string[]
  compilePin: string
  implementation: string
}>[] = [
  {
    baseline: '0.2.1',
    releases: AUTO_REVIEW_LEGACY_RELEASES,
    compilePin: AUTO_REVIEW_LEGACY_COMPILE_PIN,
    implementation: AUTO_REVIEW_IMPLEMENTATIONS['0.2.1'],
  },
  {
    baseline: '0.2.2',
    releases: AUTO_REVIEW_CURRENT_RELEASES,
    compilePin: AUTO_REVIEW_CURRENT_COMPILE_PIN,
    implementation: AUTO_REVIEW_IMPLEMENTATIONS['0.2.2'],
  },
]

/** Fixed reason reported when the installed release is outside the joint contract. */
export const AUTO_REVIEW_ABSENT_REASON = 'review-integration/release-unsupported'
export const AUTO_REVIEW_SETTINGS_UNAVAILABLE_REASON = 'review-integration/settings-unavailable'
export const AUTO_REVIEW_BUNDLE_UNSELECTED_REASON = 'review-integration/bundle-not-selected'
export const AUTO_REVIEW_LOADER_DISABLED_REASON = 'review-integration/loader-disabled'
export const AUTO_REVIEW_LOAD_FAILED_REASON = 'review-integration/load-failed'
export const AUTO_REVIEW_FORK_GATE_REASON = 'review-integration/fork-gate-denied'
export const AUTO_REVIEW_LOADER_UNAVAILABLE_REASON = 'review-integration/loader-unavailable'
export const AUTO_REVIEW_CLOSED_REASON = 'review-integration/closed'

export const AUTO_REVIEW_ERROR_CODES = {
  releaseUnsupported: AUTO_REVIEW_ABSENT_REASON,
  settingsUnavailable: AUTO_REVIEW_SETTINGS_UNAVAILABLE_REASON,
  forkGateDenied: AUTO_REVIEW_FORK_GATE_REASON,
  loadFailed: AUTO_REVIEW_LOAD_FAILED_REASON,
  implementationInvalid: 'review-loader/implementation-invalid',
  loadCancelled: 'review-loader/cancelled',
  missingSession: 'review-context/missing-session',
  missingPolicy: 'review-context/missing-policy',
  remoteEnvironment: 'review-context/remote-environment',
  effectiveCwdUnavailable: 'review-context/effective-cwd-unavailable',
  fingerprintChanged: 'review-context/fingerprint-changed',
  opsGenerationChanged: 'review-context/ops-generation-changed',
  budgetExceeded: 'review-context/budget-exceeded',
  cancelled: 'review-context/cancelled',
  instructionFailed: 'review-context/instruction-failed',
  registryUnavailable: 'review-context/registry-unavailable',
  sessionStale: 'review-context/session-stale',
  invalidNativeBaseline: 'review-context/invalid-native-baseline',
  mixedNativeStale: 'review-context/mixed-native-stale',
  nativeScopeIncomplete: 'review-context/native-scope-incomplete',
} as const

function contractIsValid(): boolean {
  const legacy = AUTO_REVIEW_LEGACY_RELEASES as readonly string[]
  const current = AUTO_REVIEW_CURRENT_RELEASES as readonly string[]
  const combined = [...legacy, ...current]
  if (combined.length === 0) return false
  if (new Set(combined).size !== combined.length) return false
  if (legacy.some(release => current.includes(release))) return false
  for (const baseline of AUTO_REVIEW_BASELINES) {
    const releases = baseline === '0.2.1' ? legacy : current
    if (releases.length === 0) return false
    const compilePin = AUTO_REVIEW_COMPILE_PINS[baseline]
    if (typeof compilePin !== 'string' || !releases.includes(compilePin)) return false
    const implementation = AUTO_REVIEW_IMPLEMENTATIONS[baseline]
    if (typeof implementation !== 'string' || implementation.length === 0) return false
  }
  if (AUTO_REVIEW_COMPILE_PINS['0.2.1'] === AUTO_REVIEW_COMPILE_PINS['0.2.2']) return false
  if (AUTO_REVIEW_IMPLEMENTATIONS['0.2.1'] === AUTO_REVIEW_IMPLEMENTATIONS['0.2.2']) return false
  return true
}

/**
 * Resolve one exact release to its frozen baseline. Returns `undefined` for an
 * unknown release, a release claimed by both baselines, or an invalid contract.
 */
export function autoReviewBaselineFor(release: string | undefined): AutoReviewBaseline | undefined {
  if (typeof release !== 'string' || release.length === 0) return undefined
  if (!contractIsValid()) return undefined
  const legacy = (AUTO_REVIEW_LEGACY_RELEASES as readonly string[]).includes(release)
  const current = (AUTO_REVIEW_CURRENT_RELEASES as readonly string[]).includes(release)
  if (legacy && current) return undefined
  if (legacy) return '0.2.1'
  if (current) return '0.2.2'
  return undefined
}

/** Whether an exact release belongs to the joint Auto Review contract. */
export function isAutoReviewRelease(release: string | undefined): release is AutoReviewRelease {
  return autoReviewBaselineFor(release) !== undefined
}

/** The exact release whose declarations typecheck one baseline's implementation. */
export function autoReviewCompilePin(baseline: AutoReviewBaseline): string {
  return AUTO_REVIEW_COMPILE_PINS[baseline]
}

/** Every frozen baseline is a reviewed fork and requires the fork artifact gate. */
export function requiresForkGate(baseline: AutoReviewBaseline | undefined): boolean {
  return baseline === '0.2.1' || baseline === '0.2.2'
}

export type AutoReviewSettings = Readonly<{
  /** False/absent when the Settings service is missing; never auto-created. */
  settingsServiceAvailable?: boolean
  settingsAvailable?: boolean
  bundleSelected?: boolean
  loaderEnabled?: boolean
  /** Component row switch; only explicit boolean `true` enables. */
  componentRowEnabled?: unknown
  componentRow?: unknown
  /** Settings card switch; equivalent to the component row switch. */
  settingsCardEnabled?: unknown
  settingsCard?: unknown
  /** Original official profile/preset configuration; `false` means disabled. */
  officialConfiguredEnabled?: boolean
}>

export type AutoReviewIntegrationStatus = 'absent' | 'disabled' | 'enabled'
export type AutoReviewIntegrationOwner = 'plugin' | 'official' | 'none'

export type AutoReviewIntegrationState = Readonly<{
  status: AutoReviewIntegrationStatus
  enabled: boolean
  owner: AutoReviewIntegrationOwner
  settingsEntryAvailable: boolean
  componentRowEnabled: boolean
  settingsCardEnabled: boolean
  componentRow: boolean
  settingsCard: boolean
  loaded: boolean
  release?: string
  baseline?: AutoReviewBaseline
  implementation?: string
  compilePin?: string
  reason?: string
}>

export type AutoReviewIntegrationInput = Readonly<{
  release?: string | undefined
  settings?: AutoReviewSettings | undefined
  /** Which baseline, if any, the host feature currently holds active. */
  loadedBaseline?: AutoReviewBaseline | undefined
  /** An explicit failure reason that makes the integration absent. */
  unavailableReason?: string | undefined
}>

type NormalizedSettings = Readonly<{
  serviceAvailable: boolean
  bundleSelected: boolean
  loaderEnabled: boolean
  explicitEnabled: boolean
  officialAllowed: boolean
}>

export function normalizeAutoReviewSettings(settings: AutoReviewSettings | undefined): NormalizedSettings {
  const serviceAvailable = settings !== undefined
    && settings.settingsServiceAvailable !== false
    && settings.settingsAvailable !== false
  const bundleSelected = serviceAvailable && settings?.bundleSelected === true
  const loaderEnabled = serviceAvailable && settings?.loaderEnabled === true
  const explicitEnabled = serviceAvailable
    && (settings?.componentRowEnabled === true
      || settings?.componentRow === true
      || settings?.settingsCardEnabled === true
      || settings?.settingsCard === true)
  const officialAllowed = bundleSelected && settings?.officialConfiguredEnabled !== false
  return { serviceAvailable, bundleSelected, loaderEnabled, explicitEnabled, officialAllowed }
}

function baseState(input: AutoReviewIntegrationInput, fields: Partial<AutoReviewIntegrationState>): AutoReviewIntegrationState {
  const state: AutoReviewIntegrationState = {
    status: 'absent',
    enabled: false,
    owner: 'none',
    settingsEntryAvailable: false,
    componentRowEnabled: false,
    settingsCardEnabled: false,
    componentRow: false,
    settingsCard: false,
    loaded: false,
    ...(input.release === undefined ? {} : { release: input.release }),
    ...fields,
  }
  return state
}

/**
 * Single state resolver shared by the component row and settings card.
 * Unknown releases never fall back to an adjacent release and never expose a
 * usable settings entry. Enabling requires explicit boolean `true` on either
 * entry plus all three host gates (Settings service, selected bundle, loader).
 */
export function resolveAutoReviewIntegration(input: AutoReviewIntegrationInput): AutoReviewIntegrationState {
  const baseline = autoReviewBaselineFor(input.release)
  if (baseline === undefined) {
    return baseState(input, {
      status: 'absent',
      reason: AUTO_REVIEW_ABSENT_REASON,
    })
  }
  const implementation = AUTO_REVIEW_IMPLEMENTATIONS[baseline]
  const compilePin = AUTO_REVIEW_COMPILE_PINS[baseline]
  const normalized = normalizeAutoReviewSettings(input.settings)
  const supported = {
    baseline,
    implementation,
    compilePin,
  } as const
  if (!normalized.serviceAvailable) {
    return baseState(input, {
      ...supported,
      status: 'absent',
      reason: AUTO_REVIEW_SETTINGS_UNAVAILABLE_REASON,
    })
  }
  const settingsEntryAvailable = true
  if (input.unavailableReason !== undefined) {
    return baseState(input, {
      ...supported,
      status: 'absent',
      settingsEntryAvailable,
      reason: input.unavailableReason,
      owner: normalized.officialAllowed ? 'official' : 'none',
    })
  }
  if (!normalized.bundleSelected) {
    return baseState(input, {
      ...supported,
      status: 'disabled',
      settingsEntryAvailable,
      reason: AUTO_REVIEW_BUNDLE_UNSELECTED_REASON,
      owner: 'none',
    })
  }
  if (!normalized.loaderEnabled) {
    return baseState(input, {
      ...supported,
      status: 'disabled',
      settingsEntryAvailable,
      reason: AUTO_REVIEW_LOADER_DISABLED_REASON,
      owner: 'none',
    })
  }
  if (!normalized.explicitEnabled) {
    return baseState(input, {
      ...supported,
      status: 'disabled',
      settingsEntryAvailable,
      owner: normalized.officialAllowed ? 'official' : 'none',
    })
  }
  const loaded = input.loadedBaseline === baseline
  return baseState(input, {
    ...supported,
    status: 'enabled',
    enabled: true,
    owner: 'plugin',
    settingsEntryAvailable,
    componentRowEnabled: true,
    settingsCardEnabled: true,
    componentRow: true,
    settingsCard: true,
    loaded,
  })
}
