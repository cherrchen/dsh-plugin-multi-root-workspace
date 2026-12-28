/**
 * S6-5E OPS compatibility feature entry.
 *
 * Experimental, default-off, version-scoped adaptation layer for OPS calls.
 * It projects the optional Settings field, guards OPS tool bodies with a
 * generation-scoped protection token, records live file-activity evidence
 * without changing results, and never installs, removes or alters the native
 * fs/shell/PTC/PTY fences owned by S6-3/S6-4.
 */

import type { Budget, Hash, Id, OriginRef, Relative, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  defaultNewId,
  isNonEmptyText,
  isRecord,
  sameOrigin,
  type FeatureAdmissionRequest,
  type FeatureGate,
  type FeatureGateContext,
  type FeatureScope,
} from './internal/contracts.ts'
import { sameScopeIdentity } from './internal/context-shared.ts'

export const OPS_SETTINGS_ID = 'multi-root-ops-compatibility' as const
export const OPS_DEFAULT_ENABLED = false as const

export const OPS_ERROR_CODES = Object.freeze({
  authorityUnavailable: 'ops-authority-unavailable',
  denyBoundary: 'ops-deny-boundary',
  protectionUnavailable: 'ops-protection-unavailable',
  capabilityUnproven: 'ops-capability-unproven',
  generationStale: 'ops-generation-stale',
  generationChanged: 'ops-generation-changed',
  dispatchUntrusted: 'ops-dispatch-untrusted',
  disabled: 'ops-disabled',
  defaultOff: 'ops-default-off',
  settingsUnavailable: 'ops-settings-unavailable',
  releaseUnsupported: 'ops-release-unsupported',
  delayedCapability: 'ops-delayed-capability',
  activityIncomplete: 'ops-activity-incomplete',
  missingLiveEvidence: 'ops-missing-live-evidence',
  invalidArguments: 'invalid-arguments',
} as const)

export const OPS_EVIDENCE_INCOMPLETE_CODE = OPS_ERROR_CODES.activityIncomplete

export type OpsRiskText = Readonly<{ zh: string; en: string }>

export type OpsDelayedCapability = Readonly<{ id: string; zh: string; en: string }>

export const OPS_RISK_DISCLOSURE_ENABLED: OpsRiskText = Object.freeze({
  zh: 'OPS 兼容模式是实验性功能，默认关闭，仅对 DSH 0.2.* 且现代 Settings 服务可用的宿主开放。启用后可能拒绝附加根的读取、写入、PTC 等操作，也可能留下后台缓存。P5 剩余能力、WW/RO 固定文件与 PTC 正常可用性、合法后台 Bash、maintenance/purge、Windows 受保护 Worker 准备及完整 OPS 兼容均无限期延后，且不会自动启动。',
  en: 'OPS compatibility is experimental and off by default; it is available only on DSH 0.2.* hosts with the modern Settings service. Enabling it may reject additional-root reads, writes, PTC and related operations, and background caches may remain. P5 remaining capabilities, WW/RO fixed-file and PTC normal usability, legitimate background Bash, maintenance/purge, Windows protected Worker preparation, and full OPS compatibility are deferred indefinitely and never start automatically.',
})

export const OPS_RISK_DISCLOSURE_DISABLED: OpsRiskText = Object.freeze({
  zh: '关闭 OPS 兼容模式只关闭可选的适配层，不会关闭、移除或削弱原生 fs/shell/PTC/PTY 围栏；原生围栏仍按本地授权合同独立执行。但 OPS 自身仍可能写入显式只读附加根，后台缓存也可能残留，因此关闭适配后该风险仍然存在，不能视为风险已经消失。',
  en: 'Disabling OPS compatibility only turns off the optional adaptation layer and does not disable, remove or weaken the native fs/shell/PTC/PTY fences, which continue independently under the local-authorization contract. However, OPS itself may still write to explicit read-only additional roots and background caches may remain, so this risk persists when the adapter is off and must not be treated as eliminated.',
})

export const OPS_RISK_DELAYED_CAPABILITIES: readonly OpsDelayedCapability[] = Object.freeze([
  Object.freeze({
    id: 'p5-remaining',
    zh: 'P5 剩余能力',
    en: 'P5 remaining capabilities',
  }),
  Object.freeze({
    id: 'ww-ro-fixed-files-and-ptc',
    zh: 'WW/RO 固定文件与 PTC 正常可用性恢复',
    en: 'WW/RO fixed-file and PTC normal usability recovery',
  }),
  Object.freeze({
    id: 'legitimate-background-bash',
    zh: '合法后台 Bash',
    en: 'Legitimate background Bash',
  }),
  Object.freeze({
    id: 'maintenance-purge',
    zh: 'maintenance/purge',
    en: 'maintenance/purge',
  }),
  Object.freeze({
    id: 'windows-protected-worker-preparation',
    zh: 'Windows 受保护 Worker 准备',
    en: 'Windows protected Worker preparation',
  }),
  Object.freeze({
    id: 'full-ops-compatibility',
    zh: '完整 OPS 兼容',
    en: 'Full OPS compatibility',
  }),
  Object.freeze({
    id: 'never-auto-start',
    zh: '以上延期能力不会自动启动，也不因依赖接口出现而恢复',
    en: 'None of these delayed capabilities starts automatically or becomes available merely because an interface appears',
  }),
])

export type OpsRiskDisclosure = Readonly<{
  experimental: true
  defaultEnabled: false
  releaseScope: '0.2.*'
  enabled: OpsRiskText
  disabled: OpsRiskText
  delayedCapabilities: readonly OpsDelayedCapability[]
  neverAutoStart: true
}>

export const OPS_NATIVE_FENCE_NOTE =
  '关闭 OPS 兼容适配不会关闭或改动原生 fs/shell/PTC/PTY 围栏；OPS 适配是附加保护，无适配时原生围栏仍独立执行。 Disabling OPS adaptation never modifies the native fs/shell/PTC/PTY fences; the adaptation is additive and native enforcement remains independent.'

export function describeOpsRisk(): OpsRiskDisclosure {
  return Object.freeze({
    experimental: true,
    defaultEnabled: false,
    releaseScope: '0.2.*',
    enabled: OPS_RISK_DISCLOSURE_ENABLED,
    disabled: OPS_RISK_DISCLOSURE_DISABLED,
    delayedCapabilities: OPS_RISK_DELAYED_CAPABILITIES,
    neverAutoStart: true,
  })
}

export type OpsSettingsInput = Readonly<{
  enabled?: unknown
  release?: string | undefined
  settingsAvailable?: boolean | undefined
}>

/** Product availability policy: only modern DSH 0.2.* hosts qualify. */
export function opsCompatibilityRelease(release: string | undefined): boolean {
  return release !== undefined && /^0\.2\.\d+(?:[-+].*)?$/u.test(release)
}

function settingsRelease(input: OpsSettingsInput): string | undefined {
  return typeof input.release === 'string' ? input.release : undefined
}

function settingsAvailable(input: OpsSettingsInput): boolean {
  return input.settingsAvailable === true
}

/** Only an explicit boolean true on an eligible host with live Settings enables OPS. */
export function isOpsEnabled(input: OpsSettingsInput): boolean {
  return input.enabled === true && settingsAvailable(input) && opsCompatibilityRelease(settingsRelease(input))
}

function disabledReasonOf(input: OpsSettingsInput): string | undefined {
  if (!opsCompatibilityRelease(settingsRelease(input))) return OPS_ERROR_CODES.releaseUnsupported
  if (!settingsAvailable(input)) return OPS_ERROR_CODES.settingsUnavailable
  if (input.enabled !== true) return OPS_ERROR_CODES.defaultOff
  return undefined
}

export type OpsSettingsField = Readonly<{
  id: typeof OPS_SETTINGS_ID
  published: boolean
  publish: boolean
  editable: boolean
  defaultValue: false
  default: false
  experimental: true
  label: OpsRiskText
  description: string
  risk: OpsRiskDisclosure
  reason: string | undefined
}>

export function createOpsSettingsField(release: string | undefined, settingsAvailableNow: boolean): OpsSettingsField {
  const releaseEligible = opsCompatibilityRelease(release)
  const published = releaseEligible && settingsAvailableNow === true
  const risk = describeOpsRisk()
  const reason = published
    ? undefined
    : !releaseEligible
      ? OPS_ERROR_CODES.releaseUnsupported
      : OPS_ERROR_CODES.settingsUnavailable
  return Object.freeze({
    id: OPS_SETTINGS_ID,
    published,
    publish: published,
    editable: published,
    defaultValue: false,
    default: false,
    experimental: true,
    label: Object.freeze({ zh: 'OPS 兼容模式（实验性）', en: 'OPS compatibility (experimental)' }),
    description: `${risk.enabled.zh}\n${risk.enabled.en}\n${risk.disabled.zh}\n${risk.disabled.en}`,
    risk,
    reason,
  })
}

export type OpsCompatibilityState = Readonly<{
  settingsId: typeof OPS_SETTINGS_ID
  enabled: boolean
  releaseEligible: boolean
  settingsAvailable: boolean
  generation: number
  tokenId: string | undefined
  disabledReason: string | undefined
  settingsField: OpsSettingsField
  risk: OpsRiskDisclosure
  delayedCapabilities: readonly OpsDelayedCapability[]
  nativeFenceNote: string
  activeEnteredCalls: number
  closed: boolean
}>

function stateOf(input: OpsSettingsInput, generation: number, tokenId: string | undefined, activeEnteredCalls: number, closed: boolean): OpsCompatibilityState {
  const release = settingsRelease(input)
  const releaseEligible = opsCompatibilityRelease(release)
  const available = settingsAvailable(input)
  const enabled = !closed && isOpsEnabled(input)
  const disabledReason = closed
    ? OPS_ERROR_CODES.disabled
    : disabledReasonOf(input)
  return Object.freeze({
    settingsId: OPS_SETTINGS_ID,
    enabled,
    releaseEligible,
    settingsAvailable: available,
    generation,
    tokenId: enabled ? tokenId : undefined,
    disabledReason,
    settingsField: createOpsSettingsField(release, available),
    risk: describeOpsRisk(),
    delayedCapabilities: OPS_RISK_DELAYED_CAPABILITIES,
    nativeFenceNote: OPS_NATIVE_FENCE_NOTE,
    activeEnteredCalls,
    closed,
  })
}

/** Deterministic initial projection (no token/id allocation, no clock). */
export function createInitialOpsSettingsState(input: OpsSettingsInput): OpsCompatibilityState {
  return stateOf(input, 0, undefined, 0, false)
}

export type OpsProtectionToken = Readonly<{ id: string; generation: number }>

/**
 * Pure OPS execution protection ledger. The root scope owns one instance per
 * service and the process fence claims/enters/leaves it around guarded
 * execution; this implementation holds no Registry, Authority or grant state.
 */
export interface OpsProtectionState {
  owner: object | undefined
  entered: number
  readonly drainWaiters: Set<() => void>
}

export function createOpsProtectionState(): OpsProtectionState {
  return { owner: undefined, entered: 0, drainWaiters: new Set() }
}

export function claimOpsProtection(state: OpsProtectionState): object {
  const owner = {}
  state.owner = owner
  return owner
}

export function revokeOpsProtection(state: OpsProtectionState, token: object): void {
  if (state.owner === token) state.owner = undefined
}

export function opsProtectionReady(state: OpsProtectionState): boolean {
  return state.owner !== undefined
}

export function assertOpsProtectionReady(state: OpsProtectionState): void {
  if (state.owner === undefined) {
    throw new Error('multi-root workspace: the OPS execution protection is not installed on this scope')
  }
}

export function assertOpsProtectionOwner(state: OpsProtectionState, token: object): void {
  if (state.owner !== token) {
    throw new Error('multi-root workspace: the OPS execution protection generation was replaced during dispatch')
  }
}

export function enterOpsProtection(state: OpsProtectionState): object {
  if (state.owner === undefined) {
    throw new Error('multi-root workspace: the OPS execution protection is not installed on this scope')
  }
  state.entered += 1
  return state.owner
}

export function leaveOpsProtection(state: OpsProtectionState): void {
  state.entered -= 1
  if (state.entered === 0) {
    for (const resolve of state.drainWaiters) resolve()
    state.drainWaiters.clear()
  }
}

export async function drainOpsProtection(state: OpsProtectionState): Promise<void> {
  if (state.entered === 0) return
  const { promise, resolve } = Promise.withResolvers<void>()
  state.drainWaiters.add(resolve)
  await promise
}

export type OpsGuardInput = Readonly<{
  trustedDispatch?: unknown
  operation?: string
  tool?: string
  kind?: string
  argsHash?: Hash
  targets?: readonly Relative[]
  origin?: OriginRef
  scope?: FeatureScope
  callId?: string
  explicitDenyBoundary?: boolean | string | readonly string[]
  explicitCapBoundary?: boolean
  capabilityBoundary?: boolean
  capBoundary?: boolean
  protectionReady?: boolean
  capabilityProven?: boolean
  backgroundBash?: boolean
  background?: boolean
  maintenance?: boolean
  maintenanceMode?: boolean
  purge?: boolean
  runInBackground?: boolean
  run_in_background?: unknown
  background_bash?: unknown
  requestedMode?: unknown
  mode?: unknown
  workspaceRoot?: unknown
  requestedWorkspaceRoot?: unknown
  // Untrusted hints are accepted so callers can pass them, but never exempt a call.
  argv?: unknown
  cwd?: unknown
  stdin?: unknown
  launchLedger?: unknown
}>

export type OpsGuardDecision = Readonly<{
  allowed: boolean
  adapted: boolean
  code?: string
  message?: string
  tokenId?: string
}>

export type OpsEnteredCall = Readonly<{
  callId: string
  adapted: boolean
  token: OpsProtectionToken | undefined
  tokenId: string | undefined
  generation: number
  scopeIdentity: string | undefined
}>

export type OpsNativeIndependence = Readonly<{
  replacesNativeFence: false
  installsFence: false
  disableAffectsNativeFences: false
  nativeFenceNote: string
  zh: string
  en: string
}>

export type OpsActivityWarning = Readonly<{
  code: typeof OPS_EVIDENCE_INCOMPLETE_CODE
  activityId: string
  field: 'fingerprint' | 'snapshot' | 'evidence'
  message: string
}>

export type OpsActivityObservation = Readonly<{
  activityId: string
  adapted: boolean
  liveEvidence: boolean
  complete: boolean
  incomplete: boolean
  eligible: boolean
  persistHistorical: boolean
  reason: string | undefined
  warnings: readonly OpsActivityWarning[]
  fingerprint: string | undefined
  snapshotDigest: string | undefined
}>

export type OpsObservationResult<T = unknown> = Readonly<{
  result: T
  observation: OpsActivityObservation
}>

export type OpsActivityInput<T = unknown> = Readonly<{
  activityId: string
  tool?: string
  kind?: string
  operation?: string
  origin?: OriginRef
  scope?: FeatureScope
  token?: unknown
  trustedDispatch?: unknown
  fingerprint?: unknown
  snapshotDigest?: unknown
  computeFingerprint?: () => unknown
  computeSnapshot?: () => unknown
  fingerprintFailed?: boolean
  snapshotFailed?: boolean
  liveEvidence: boolean
  complete: boolean
  persistHistorical?: boolean
  result?: T
  argsHash?: Hash
}>

export type OpsFeatureOptions = Readonly<{
  gate: FeatureGate
  release?: string
  settingsAvailable?: boolean
  enabled?: unknown
  settings?: OpsSettingsInput
  newId?: () => string
  newToken?: () => unknown
}>

export interface OpsFeature {
  readonly settingsId: typeof OPS_SETTINGS_ID
  status(): OpsCompatibilityState
  updateSettings(input: OpsSettingsInput): OpsCompatibilityState
  setEnabled(enabled: unknown): OpsCompatibilityState
  isEnabled(): boolean
  captureToken(): OpsProtectionToken | undefined
  captureReviewToken(): OpsProtectionToken | undefined
  guardBeforeBody(input: OpsGuardInput): OpsGuardDecision
  enterCall(input: OpsGuardInput): Result<OpsEnteredCall>
  completeCall(handle: OpsEnteredCall): void
  beforeResultStore(handle: OpsEnteredCall, scope?: FeatureScope): Result<true>
  assertResultStore(handle: OpsEnteredCall, scope?: FeatureScope): Result<true>
  runGuarded<T>(input: OpsGuardInput, budget: Budget, body: () => Promise<Result<T>>): Promise<Result<T>>
  observeActivity<T = unknown>(input: OpsActivityInput<T>): OpsObservationResult<T>
  checkToken(token: unknown): Result<true>
  checkReviewToken(token: unknown): Result<true>
  describeRisk(): OpsRiskDisclosure
  describeNativeIndependence(): OpsNativeIndependence
  activeCallCount(): number
  close(): void
  dispose(): void
}

function mergeSettings(options: OpsFeatureOptions): OpsSettingsInput {
  const nested = options.settings
  const enabled = nested?.enabled !== undefined ? nested.enabled : options.enabled
  const release = nested?.release !== undefined ? nested.release : options.release
  const available = nested?.settingsAvailable !== undefined ? nested.settingsAvailable : options.settingsAvailable
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(release === undefined ? {} : { release }),
    ...(available === undefined ? {} : { settingsAvailable: available }),
  }
}

function settingsFingerprint(input: OpsSettingsInput): string {
  const enabledKind = typeof input.enabled
  return `${enabledKind}:${String(input.enabled)}|${String(input.release)}|${input.settingsAvailable === true ? '1' : '0'}`
}

// Independent live Sessions can use the same protection generation. The
// full Session identity is retained separately on each entered operation.
function protectionIdentityOf(scope: FeatureScope): string {
  return JSON.stringify([scope.hostRun, scope.mode, scope.sessionMode, scope.opsGeneration ?? null])
}

function scopeIdentityOf(scope: FeatureScope): string {
  return JSON.stringify([
    scope.session,
    scope.sessionEpoch,
    scope.hostRun,
    scope.mode,
    scope.sessionMode,
    scope.opsGeneration ?? null,
  ])
}

function hasDenyBoundary(scope: FeatureScope, input: OpsGuardInput): boolean {
  if (scope.deniedRoots.length > 0) return true
  const explicit = input.explicitDenyBoundary
  if (explicit === true) return true
  if (typeof explicit === 'string') return explicit.length > 0
  if (Array.isArray(explicit)) return explicit.length > 0
  return false
}

function hasCapBoundary(scope: FeatureScope, input: OpsGuardInput): boolean {
  if (scope.toolAccessInvalid === true) return true
  if (scope.toolAccess !== undefined && Object.keys(scope.toolAccess).length > 0) return true
  return input.explicitCapBoundary === true || input.capabilityBoundary === true || input.capBoundary === true
}

function hasBackgroundOrMaintenance(input: OpsGuardInput): boolean {
  if (input.backgroundBash === true || input.background === true) return true
  if (input.maintenance === true || input.maintenanceMode === true || input.purge === true) return true
  return input.runInBackground === true || input.run_in_background === true || input.background_bash === true
}

function isUnknownCapability(input: OpsGuardInput): boolean {
  return input.kind === 'unknown' || input.operation === 'unknown' || input.tool === 'unknown'
}

function overrideConflict(input: OpsGuardInput, scope: FeatureScope): string | undefined {
  if (input.requestedMode !== undefined) {
    if (typeof input.requestedMode !== 'string' || input.requestedMode !== scope.sessionMode) {
      return 'the OPS request cannot override the admitted session mode'
    }
  }
  if (input.mode !== undefined) {
    if (typeof input.mode !== 'string' || (input.mode !== scope.mode && input.mode !== scope.sessionMode)) {
      return 'the OPS request cannot override the admitted execution mode'
    }
  }
  if (input.workspaceRoot !== undefined) {
    if (typeof input.workspaceRoot !== 'string' || input.workspaceRoot !== scope.primaryRoot) {
      return 'the OPS request cannot override the admitted workspace root'
    }
  }
  if (input.requestedWorkspaceRoot !== undefined) {
    if (typeof input.requestedWorkspaceRoot !== 'string' || input.requestedWorkspaceRoot !== scope.primaryRoot) {
      return 'the OPS request cannot override the admitted workspace root'
    }
  }
  return undefined
}

function scopesConflict(left: FeatureScope, right: FeatureScope): boolean {
  return left.session !== right.session
    || left.sessionEpoch !== right.sessionEpoch
    || left.hostRun !== right.hostRun
    || left.mode !== right.mode
    || left.sessionMode !== right.sessionMode
    || left.primaryRoot !== right.primaryRoot
}

function allowNoAdaptation(): OpsGuardDecision {
  return Object.freeze({ allowed: true, adapted: false })
}

function deny(code: string, message: string, tokenId?: string): OpsGuardDecision {
  return Object.freeze({
    allowed: false,
    adapted: true,
    code,
    message,
    ...(tokenId === undefined ? {} : { tokenId }),
  })
}

function allowAdapted(tokenId: string): OpsGuardDecision {
  return Object.freeze({ allowed: true, adapted: true, tokenId })
}

function digestValueOf(
  direct: unknown,
  compute: (() => unknown) | undefined,
  failedFlag: boolean,
): { value: string | undefined; failed: boolean } {
  if (failedFlag) return { value: undefined, failed: true }
  let candidate = direct
  if (compute !== undefined) {
    try {
      candidate = compute()
    } catch {
      return { value: undefined, failed: true }
    }
  }
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    return { value: undefined, failed: true }
  }
  return { value: candidate, failed: false }
}

function observationWarning(activityId: string, field: OpsActivityWarning['field']): OpsActivityWarning {
  return Object.freeze({
    code: OPS_EVIDENCE_INCOMPLETE_CODE,
    activityId,
    field,
    message: 'OPS file activity evidence is incomplete',
  })
}

/**
 * Create the OPS compatibility feature state machine. It holds one optional
 * protection token, active entered calls and no second Registry/Authority.
 */
export function createOpsCompatibilityFeature(options: OpsFeatureOptions): OpsFeature {
  const gate = options.gate
  const idSource: () => string = options.newId ?? (() => String(defaultNewId()))
  let settings: OpsSettingsInput = mergeSettings(options)
  let enabledNow = isOpsEnabled(settings)
  let closed = false
  let disposed = false
  let generation = 0
  let token: OpsProtectionToken | undefined
  let protectionIdentity: string | undefined
  const activeCalls = new Map<string, { handle: OpsEnteredCall; origin: OriginRef; replaced: boolean }>()
  let callSequence = 0

  function nextTokenId(): string {
    if (options.newToken !== undefined) {
      const created = options.newToken()
      if (typeof created === 'string' && created.length > 0) return created
      if (isRecord(created) && isNonEmptyText(created.id)) return created.id
    }
    const id = idSource()
    return id.length > 0 ? id : String(defaultNewId())
  }

  function nextCallId(preferred: string | undefined): string {
    if (preferred !== undefined && preferred.length > 0 && !activeCalls.has(preferred)) return preferred
    callSequence += 1
    const base = idSource()
    return base.length > 0 ? base : `ops-call-${callSequence}`
  }

  function rotateToken(identity: string | undefined): void {
    generation += 1
    token = Object.freeze({ id: nextTokenId(), generation })
    protectionIdentity = identity
  }

  function invalidateToken(): void {
    if (token !== undefined) generation += 1
    token = undefined
    protectionIdentity = undefined
  }

  function currentOrigin(origin: OriginRef): boolean {
    for (const call of activeCalls.values()) {
      if (call.replaced && sameOrigin(call.origin, origin)) return false
    }
    return true
  }

  function currentScope(scope: FeatureScope, origin?: OriginRef): boolean {
    return scope.origin.session === scope.session && scope.origin.epoch === scope.sessionEpoch &&
      scope.origin.hostRun === scope.hostRun && (!origin || sameOrigin(origin, scope.origin)) && currentOrigin(scope.origin)
  }

  function retirePrevious(scope: FeatureScope): void {
    // A replacement retires only the prior incarnation of this Session.
    // Keep the entered call counted until its original finally drains it.
    for (const call of activeCalls.values()) {
      if (call.origin.hostRun === scope.hostRun && call.origin.session === scope.session &&
        call.origin.epoch !== scope.sessionEpoch) call.replaced = true
    }
  }

  function syncScope(scope: FeatureScope): void {
    if (!enabledNow) return
    const identity = protectionIdentityOf(scope)
    if (token === undefined) {
      rotateToken(identity)
      return
    }
    if (protectionIdentity === undefined) {
      protectionIdentity = identity
      return
    }
    if (protectionIdentity !== identity) rotateToken(identity)
  }

  if (enabledNow) {
    generation = 1
    token = Object.freeze({ id: nextTokenId(), generation })
  }

  function tokenMatches(value: unknown): boolean {
    if (token === undefined) return false
    if (value === token) return true
    if (typeof value === 'string') return value === token.id
    if (isRecord(value) && typeof value.id === 'string') {
      if (value.id !== token.id) return false
      return value.generation === undefined || value.generation === token.generation
    }
    return false
  }

  function handleCurrent(handle: OpsEnteredCall): boolean {
    if (!handle.adapted) return true
    if (token === undefined) return false
    if (handle.token === undefined || handle.token !== token) return false
    if (handle.tokenId !== token.id || handle.generation !== token.generation) return false
    const call = activeCalls.get(handle.callId)
    return call?.handle === handle && !call.replaced
  }

  function status(): OpsCompatibilityState {
    return stateOf(settings, generation, token?.id, activeCalls.size, closed)
  }

  function updateSettings(input: OpsSettingsInput): OpsCompatibilityState {
    const normalized: OpsSettingsInput = {
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      ...(input.release === undefined ? {} : { release: input.release }),
      ...(input.settingsAvailable === undefined ? {} : { settingsAvailable: input.settingsAvailable }),
    }
    const changed = settingsFingerprint(settings) !== settingsFingerprint(normalized)
    settings = normalized
    const nextEnabled = !closed && isOpsEnabled(settings)
    if (!closed) {
      if (nextEnabled !== enabledNow) {
        enabledNow = nextEnabled
        if (nextEnabled) rotateToken(undefined)
        else invalidateToken()
      } else if (changed && nextEnabled) {
        rotateToken(undefined)
      }
    }
    return status()
  }

  function guardBeforeBody(input: OpsGuardInput): OpsGuardDecision {
    if (closed) return deny(OPS_ERROR_CODES.disabled, 'the OPS compatibility adapter is closed')
    if (!enabledNow) return allowNoAdaptation()

    if (input.trustedDispatch !== true) {
      return deny(OPS_ERROR_CODES.dispatchUntrusted, 'the OPS call is not from a trusted tools/execute dispatcher')
    }
    const scope = input.scope
    if (scope === undefined) {
      return deny(OPS_ERROR_CODES.dispatchUntrusted, 'the OPS call has no admitted FeatureGate scope')
    }
    const conflict = overrideConflict(input, scope)
    if (conflict !== undefined) {
      return deny(OPS_ERROR_CODES.invalidArguments, conflict, token?.id)
    }

    if (!currentScope(scope, input.origin)) {
      return deny(OPS_ERROR_CODES.generationStale, 'the OPS Session is no longer current')
    }
    retirePrevious(scope)
    syncScope(scope)

    if (scope.authority === 'unavailable') {
      return deny(OPS_ERROR_CODES.authorityUnavailable, 'the multi-root Registry authority is unavailable; the OPS call is refused before its body runs', token?.id)
    }

    const deniedBoundary = hasDenyBoundary(scope, input)
    const capBoundary = hasCapBoundary(scope, input)
    const mode = scope.sessionMode

    if ((mode === 'workspace-write' || mode === 'read-only') && deniedBoundary) {
      return deny(OPS_ERROR_CODES.denyBoundary, `the OPS call is refused in ${mode} because the scope has a deny boundary`, token?.id)
    }

    if (mode === 'danger-full-access' && (deniedBoundary || capBoundary)) {
      if (input.capabilityProven === false || isUnknownCapability(input)) {
        return deny(OPS_ERROR_CODES.capabilityUnproven, 'the OPS capability cannot be proven for this Full-access boundary', token?.id)
      }
      if (input.protectionReady !== true) {
        return deny(OPS_ERROR_CODES.protectionUnavailable, 'OPS execution protection is not installed for this Full-access boundary', token?.id)
      }
      if (input.capabilityProven !== true) {
        return deny(OPS_ERROR_CODES.capabilityUnproven, 'the OPS capability cannot be proven for this Full-access boundary', token?.id)
      }
    }

    if (hasBackgroundOrMaintenance(input)) {
      return deny(OPS_ERROR_CODES.capabilityUnproven, 'background or maintenance OPS execution is not enabled by this conservative subset', token?.id)
    }

    if (input.capabilityProven === false || ((deniedBoundary || capBoundary) && isUnknownCapability(input))) {
      return deny(OPS_ERROR_CODES.capabilityUnproven, 'the OPS capability is unknown while write boundaries apply', token?.id)
    }

    if (token === undefined) {
      rotateToken(protectionIdentityOf(scope))
    }
    if (token === undefined) return allowNoAdaptation()
    return allowAdapted(token.id)
  }

  function enterCall(input: OpsGuardInput): Result<OpsEnteredCall> {
    if (closed) return fail(OPS_ERROR_CODES.disabled, 'the OPS compatibility adapter is closed')
    if (!enabledNow) {
      return ok(Object.freeze({
        callId: nextCallId(input.callId),
        adapted: false,
        token: undefined,
        tokenId: undefined,
        generation,
        scopeIdentity: undefined,
      }))
    }
    const decision = guardBeforeBody(input)
    if (!decision.allowed) {
      return fail(decision.code ?? OPS_ERROR_CODES.disabled, decision.message ?? 'the OPS call was denied')
    }
    if (!decision.adapted || token === undefined) {
      return ok(Object.freeze({
        callId: nextCallId(input.callId),
        adapted: false,
        token: undefined,
        tokenId: undefined,
        generation,
        scopeIdentity: undefined,
      }))
    }
    if (!input.scope) return fail(OPS_ERROR_CODES.dispatchUntrusted, 'the OPS call lost its admitted scope')
    const callId = nextCallId(input.callId)
    const handle: OpsEnteredCall = Object.freeze({
      callId,
      adapted: true,
      token,
      tokenId: token.id,
      generation: token.generation,
      scopeIdentity: scopeIdentityOf(input.scope),
    })
    activeCalls.set(callId, { handle, origin: { ...input.scope.origin }, replaced: false })
    return ok(handle)
  }

  function completeCall(handle: OpsEnteredCall): void {
    if (!isRecord(handle) || typeof handle.callId !== 'string') return
    if (activeCalls.get(handle.callId)?.handle === handle) activeCalls.delete(handle.callId)
  }

  function beforeResultStore(handle: OpsEnteredCall, scope?: FeatureScope): Result<true> {
    if (!handle.adapted) return ok(true)
    if (closed || !enabledNow || token === undefined) {
      return fail(OPS_ERROR_CODES.generationStale, 'the OPS protection generation changed before the result could be stored')
    }
    if (!handleCurrent(handle) || (scope && !currentScope(scope))) {
      return fail(OPS_ERROR_CODES.generationStale, 'the OPS Session changed before the result could be stored')
    }
    if (scope !== undefined) {
      const origin = activeCalls.get(handle.callId)?.origin
      if (!origin || origin.hostRun !== scope.hostRun || origin.session !== scope.session) {
        return fail(OPS_ERROR_CODES.generationStale, 'the OPS result belongs to a different Session')
      }
      // The result check can be the first admitted observation of a new epoch.
      if (origin.epoch !== scope.sessionEpoch) retirePrevious(scope)
      syncScope(scope)
    }
    if (token === undefined || !handleCurrent(handle)) {
      return fail(OPS_ERROR_CODES.generationStale, 'the OPS protection generation changed before the result could be stored')
    }
    if (scope !== undefined && handle.scopeIdentity !== scopeIdentityOf(scope)) {
      return fail(OPS_ERROR_CODES.generationStale, 'the OPS scope generation changed before the result could be stored')
    }
    return ok(true)
  }

  function checkTokenWithCode(value: unknown, code: string): Result<true> {
    if (!enabledNow || token === undefined) {
      return fail(code, 'the OPS protection token is no longer active')
    }
    if (!tokenMatches(value)) {
      return fail(code, 'the OPS protection generation changed')
    }
    return ok(true)
  }

  async function runGuarded<T>(input: OpsGuardInput, budget: Budget, body: () => Promise<Result<T>>): Promise<Result<T>> {
    if (closed) return fail(OPS_ERROR_CODES.disabled, 'the OPS compatibility adapter is closed')
    const origin = input.origin ?? input.scope?.origin
    if (origin === undefined) {
      return fail(OPS_ERROR_CODES.invalidArguments, 'the OPS guarded call requires an admitted origin')
    }
    const operation = input.operation ?? input.tool ?? 'ops-tool'
    const request: FeatureAdmissionRequest = {
      origin,
      operation,
      ...(input.kind === undefined ? {} : { kind: input.kind }),
      ...(input.tool === undefined ? {} : { tool: input.tool }),
      ...(input.targets === undefined ? {} : { targets: input.targets }),
      ...(input.argsHash === undefined ? {} : { argsHash: input.argsHash }),
      ...(input.callId === undefined ? {} : { callId: input.callId as Id }),
    }
    const adaptationAtEntry = enabledNow
    const tokenAtEntry = token
    const settingsAtEntry = settingsFingerprint(settings)
    let admittedScope: FeatureScope | undefined
    return await gate.run(request, budget, async (context: FeatureGateContext): Promise<Result<T>> => {
      admittedScope = context.scope
      if (closed) return fail(OPS_ERROR_CODES.disabled, 'the OPS compatibility adapter is closed')
      if (input.scope !== undefined && scopesConflict(input.scope, context.scope)) {
        return fail(OPS_ERROR_CODES.invalidArguments, 'the supplied OPS scope does not match the admitted execution scope')
      }
      if (adaptationAtEntry) {
        if (!enabledNow || token === undefined) {
          return fail(OPS_ERROR_CODES.generationStale, 'the OPS protection generation changed after admission and before the tool body ran')
        }
        if (settingsFingerprint(settings) !== settingsAtEntry || token !== tokenAtEntry) {
          return fail(OPS_ERROR_CODES.generationStale, 'the OPS protection generation changed after admission and before the tool body ran')
        }
      } else {
        if (enabledNow) {
          return fail(OPS_ERROR_CODES.generationStale, 'the OPS protection generation changed after admission and before the tool body ran')
        }
        return await body()
      }
      const effective: OpsGuardInput = { ...input, origin: context.origin, scope: context.scope }
      const decision = guardBeforeBody(effective)
      if (!decision.allowed) {
        return fail(decision.code ?? OPS_ERROR_CODES.disabled, decision.message ?? 'the OPS call was denied')
      }
      const entered = enterCall(effective)
      if (!entered.ok) return entered
      const handle = entered.value
      if (!handle.adapted) return await body()
      try {
        if (!handleCurrent(handle)) {
          return fail(OPS_ERROR_CODES.generationStale, 'the OPS protection generation changed before the tool body ran')
        }
        const result = await body()
        const revalidationRequest: FeatureAdmissionRequest = {
          origin,
          operation: `${operation}.result`,
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.tool === undefined ? {} : { tool: input.tool }),
          ...(input.targets === undefined ? {} : { targets: input.targets }),
          ...(input.argsHash === undefined ? {} : { argsHash: input.argsHash }),
        }
        const post = await gate.run(revalidationRequest, budget, async (postContext: FeatureGateContext): Promise<Result<true>> => {
          if (closed) return fail(OPS_ERROR_CODES.disabled, 'the OPS compatibility adapter is closed')
          const scope = postContext.scope
          if (admittedScope === undefined
            || !sameOrigin(postContext.origin, origin)
            || !sameOrigin(scope.origin, admittedScope.origin)
            || !sameScopeIdentity(admittedScope, scope)
            || scope.authority !== admittedScope.authority
            || scope.authority !== 'available') {
            return fail(OPS_ERROR_CODES.generationStale, 'the OPS scope changed before the result could be stored')
          }
          const stored = beforeResultStore(handle, scope)
          if (!stored.ok) return stored
          return ok(true)
        })
        if (!post.ok) return post
        return result
      } finally {
        completeCall(handle)
      }
    })
  }

  function observeActivity<T = unknown>(input: OpsActivityInput<T>): OpsObservationResult<T> {
    const activityId = typeof input.activityId === 'string' && input.activityId.length > 0 ? input.activityId : 'unknown'
    const result = input.result as T
    const persistHistorical = input.persistHistorical === true
    const liveEvidence = input.liveEvidence === true
    const base = (adapted: boolean, observation: Omit<OpsActivityObservation, 'activityId' | 'adapted' | 'liveEvidence' | 'persistHistorical'>): OpsObservationResult<T> => {
      const value: OpsActivityObservation = Object.freeze({
        activityId,
        adapted,
        liveEvidence,
        persistHistorical,
        ...observation,
      })
      return Object.freeze({ result, observation: value })
    }
    const inactive = (reason: string): OpsObservationResult<T> => base(false, {
      complete: false,
      incomplete: true,
      eligible: false,
      reason,
      warnings: [],
      fingerprint: undefined,
      snapshotDigest: undefined,
    })

    if (closed) return inactive(OPS_ERROR_CODES.disabled)
    if (!enabledNow) return inactive(disabledReasonOf(settings) ?? OPS_ERROR_CODES.disabled)

    const eligibleOrigin = input.scope ? currentScope(input.scope, input.origin) :
      input.origin === undefined || currentOrigin(input.origin)
    if (eligibleOrigin && input.scope !== undefined) syncScope(input.scope)
    if (!eligibleOrigin || (input.token !== undefined && !tokenMatches(input.token))) {
      return base(true, {
        complete: false,
        incomplete: true,
        eligible: false,
        reason: OPS_ERROR_CODES.generationStale,
        warnings: [],
        fingerprint: undefined,
        snapshotDigest: undefined,
      })
    }
    if (input.trustedDispatch === false) {
      return base(true, {
        complete: false,
        incomplete: true,
        eligible: false,
        reason: OPS_ERROR_CODES.dispatchUntrusted,
        warnings: [],
        fingerprint: undefined,
        snapshotDigest: undefined,
      })
    }
    if (!liveEvidence) {
      return base(true, {
        complete: false,
        incomplete: true,
        eligible: false,
        reason: OPS_ERROR_CODES.missingLiveEvidence,
        warnings: [],
        fingerprint: undefined,
        snapshotDigest: undefined,
      })
    }

    const fingerprint = digestValueOf(input.fingerprint, input.computeFingerprint, input.fingerprintFailed === true)
    const snapshot = digestValueOf(input.snapshotDigest, input.computeSnapshot, input.snapshotFailed === true)
    const warnings: OpsActivityWarning[] = []
    if (fingerprint.failed) warnings.push(observationWarning(activityId, 'fingerprint'))
    if (snapshot.failed) warnings.push(observationWarning(activityId, 'snapshot'))
    if (warnings.length > 0) {
      return base(true, {
        complete: false,
        incomplete: true,
        eligible: false,
        reason: OPS_EVIDENCE_INCOMPLETE_CODE,
        warnings: Object.freeze(warnings),
        fingerprint: fingerprint.value,
        snapshotDigest: snapshot.value,
      })
    }
    if (input.complete !== true) {
      return base(true, {
        complete: false,
        incomplete: true,
        eligible: false,
        reason: OPS_EVIDENCE_INCOMPLETE_CODE,
        warnings: [],
        fingerprint: fingerprint.value,
        snapshotDigest: snapshot.value,
      })
    }
    return base(true, {
      complete: true,
      incomplete: false,
      eligible: true,
      reason: undefined,
      warnings: [],
      fingerprint: fingerprint.value,
      snapshotDigest: snapshot.value,
    })
  }

  function describeNativeIndependence(): OpsNativeIndependence {
    return Object.freeze({
      replacesNativeFence: false,
      installsFence: false,
      disableAffectsNativeFences: false,
      nativeFenceNote: OPS_NATIVE_FENCE_NOTE,
      zh: 'OPS 适配不安装、卸载或改动原生 fs/shell/PTC/PTY 围栏；关闭适配只关闭附加的 OPS 适配层。',
      en: 'OPS adaptation never installs, removes or modifies the native fs/shell/PTC/PTY fences; disabling it only turns off the optional OPS layer.',
    })
  }

  function close(): void {
    if (closed) return
    closed = true
    enabledNow = false
    invalidateToken()
  }

  function dispose(): void {
    if (disposed) return
    close()
    activeCalls.clear()
    disposed = true
  }

  return Object.freeze({
    settingsId: OPS_SETTINGS_ID,
    status,
    updateSettings,
    setEnabled(enabled: unknown): OpsCompatibilityState {
      return updateSettings({ ...settings, enabled })
    },
    isEnabled(): boolean {
      return !closed && enabledNow
    },
    captureToken(): OpsProtectionToken | undefined {
      return token
    },
    captureReviewToken(): OpsProtectionToken | undefined {
      return token
    },
    guardBeforeBody,
    enterCall,
    completeCall,
    beforeResultStore,
    assertResultStore(handle: OpsEnteredCall, scope?: FeatureScope): Result<true> {
      return beforeResultStore(handle, scope)
    },
    runGuarded,
    observeActivity,
    checkToken(value: unknown): Result<true> {
      return checkTokenWithCode(value, OPS_ERROR_CODES.generationStale)
    },
    checkReviewToken(value: unknown): Result<true> {
      return checkTokenWithCode(value, OPS_ERROR_CODES.generationChanged)
    },
    describeRisk: describeOpsRisk,
    describeNativeIndependence,
    activeCallCount(): number {
      return activeCalls.size
    },
    close,
    dispose,
  })
}
