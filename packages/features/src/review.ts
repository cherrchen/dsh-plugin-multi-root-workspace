/**
 * S6-5D Auto Review feature entry.
 *
 * Default-off optional integration: exact joint release contract, dual
 * equivalent settings entries, isolated single-baseline loader, read-only
 * context snapshot with monotonic fingerprint, independent reviewer
 * instruction collection and selection-preserving close/restore.
 */

import type { Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { isRecord } from './internal/contracts.ts'
import {
  AUTO_REVIEW_ABSENT_REASON,
  AUTO_REVIEW_BASELINES,
  AUTO_REVIEW_BASELINE_METADATA,
  AUTO_REVIEW_BASELINE_RELEASES,
  AUTO_REVIEW_BUNDLE_UNSELECTED_REASON,
  AUTO_REVIEW_CLOSED_REASON,
  AUTO_REVIEW_COMPILE_PINS,
  AUTO_REVIEW_CURRENT_COMPILE_PIN,
  AUTO_REVIEW_CURRENT_RELEASES,
  AUTO_REVIEW_ERROR_CODES,
  AUTO_REVIEW_FORK_GATE_REASON,
  AUTO_REVIEW_IMPLEMENTATIONS,
  AUTO_REVIEW_LEGACY_COMPILE_PIN,
  AUTO_REVIEW_LEGACY_RELEASES,
  AUTO_REVIEW_LOAD_FAILED_REASON,
  AUTO_REVIEW_LOADER_DISABLED_REASON,
  AUTO_REVIEW_LOADER_UNAVAILABLE_REASON,
  AUTO_REVIEW_RELEASES,
  AUTO_REVIEW_SETTINGS_UNAVAILABLE_REASON,
  autoReviewBaselineFor,
  autoReviewCompilePin,
  isAutoReviewRelease,
  normalizeAutoReviewSettings,
  requiresForkGate,
  resolveAutoReviewIntegration,
  type AutoReviewBaseline,
  type AutoReviewIntegrationInput,
  type AutoReviewIntegrationOwner,
  type AutoReviewIntegrationState,
  type AutoReviewIntegrationStatus,
  type AutoReviewRelease,
  type AutoReviewSettings,
} from './internal/review-release.ts'
import {
  AUTO_REVIEW_CONTEXT_MAX_BYTES,
  assertReviewContextCurrent,
  buildReviewContext,
  type ReviewContextBuildFailure,
  type ReviewContextBuildInput,
  type ReviewContextSnapshot,
  type ReviewEnvironmentProjection,
  type ReviewInstructionChain,
  type ReviewInstructionConstraint,
  type ReviewInstructionPort,
  type ReviewInstructionQuery,
  type ReviewInstructionSource,
  type ReviewPolicy,
  type ReviewRegistryPort,
  type ReviewSessionHeader,
  type ReviewSessionRef,
} from './internal/review-context.ts'
import { partitionReviewInstructions } from './internal/review-partition.ts'

export {
  AUTO_REVIEW_ABSENT_REASON,
  AUTO_REVIEW_BASELINES,
  AUTO_REVIEW_BASELINE_METADATA,
  AUTO_REVIEW_BASELINE_RELEASES,
  AUTO_REVIEW_COMPILE_PINS,
  AUTO_REVIEW_CURRENT_COMPILE_PIN,
  AUTO_REVIEW_CURRENT_RELEASES,
  AUTO_REVIEW_ERROR_CODES,
  AUTO_REVIEW_IMPLEMENTATIONS,
  AUTO_REVIEW_LEGACY_COMPILE_PIN,
  AUTO_REVIEW_LEGACY_RELEASES,
  AUTO_REVIEW_LOADER_UNAVAILABLE_REASON,
  AUTO_REVIEW_LOAD_FAILED_REASON,
  AUTO_REVIEW_FORK_GATE_REASON,
  AUTO_REVIEW_RELEASES,
  AUTO_REVIEW_SETTINGS_UNAVAILABLE_REASON,
  AUTO_REVIEW_BUNDLE_UNSELECTED_REASON,
  AUTO_REVIEW_LOADER_DISABLED_REASON,
  AUTO_REVIEW_CLOSED_REASON,
  AUTO_REVIEW_CONTEXT_MAX_BYTES,
  autoReviewBaselineFor,
  autoReviewCompilePin,
  isAutoReviewRelease,
  requiresForkGate,
  resolveAutoReviewIntegration,
  normalizeAutoReviewSettings,
  buildReviewContext,
  assertReviewContextCurrent,
  partitionReviewInstructions,
  type AutoReviewBaseline,
  type AutoReviewIntegrationInput,
  type AutoReviewIntegrationOwner,
  type AutoReviewIntegrationState,
  type AutoReviewIntegrationStatus,
  type AutoReviewRelease,
  type AutoReviewSettings,
  type ReviewContextBuildFailure,
  type ReviewContextBuildInput,
  type ReviewContextSnapshot,
  type ReviewEnvironmentProjection,
  type ReviewInstructionChain,
  type ReviewInstructionConstraint,
  type ReviewInstructionPort,
  type ReviewInstructionQuery,
  type ReviewInstructionSource,
  type ReviewPolicy,
  type ReviewRegistryPort,
  type ReviewSessionHeader,
  type ReviewSessionRef,
}

/** Short aliases matching the context contract's build/assert vocabulary. */
export const buildContext = buildReviewContext
export const assertCurrent = assertReviewContextCurrent

/** Loader port: dynamically load exactly one baseline implementation. */
export type ReviewLoaderPort = Readonly<{
  loadImplementation(baseline: AutoReviewBaseline): Promise<unknown>
}>

export type AutoReviewForkGateInput = Readonly<{
  baseline: AutoReviewBaseline
  compilePin: string
  implementation: string
}>

/** Installer/fork gate verifies the reviewed artifact before load or publish. */
export type ReviewForkGatePort = Readonly<{
  verify(input: AutoReviewForkGateInput): Promise<unknown>
}>

export type AutoReviewLoadedImplementation = Readonly<{
  baseline: AutoReviewBaseline
  implementation: string
  compilePin: string
}>

export type AutoReviewFeatureOptions = Readonly<{
  release?: string | undefined
  settings?: AutoReviewSettings | undefined
  loader?: ReviewLoaderPort | undefined
  forkGate?: ReviewForkGatePort | undefined
  installer?: ReviewForkGatePort | undefined
}>

export type AutoReviewCloseReport = Readonly<{
  owner: AutoReviewIntegrationOwner
  restored: boolean
  survivingSessionMigration: 'full-access' | 'none'
  state: AutoReviewIntegrationState
  activeBaseline?: AutoReviewBaseline
}>

export type AutoReviewFeature = Readonly<{
  resolveIntegration(): AutoReviewIntegrationState
  applySettings(settings: AutoReviewSettings, release?: string): Promise<Result<AutoReviewIntegrationState>>
  close(): Promise<AutoReviewCloseReport>
  activeImplementation(): string | undefined
  activeBaseline(): AutoReviewBaseline | undefined
  isAvailableForRelease(release: string | undefined): boolean
  buildContext(input: ReviewContextBuildInput): Promise<Result<ReviewContextSnapshot>>
  assertCurrent(input: ReviewContextBuildInput, snapshot: ReviewContextSnapshot): Promise<Result<ReviewContextSnapshot>>
}>

function normalizePortResult(value: unknown): Result<unknown> {
  if (isRecord(value) && value.ok === false) {
    const error = isRecord(value.error) ? value.error : {}
    const code = typeof error.code === 'string' ? error.code : 'operation-failed'
    const message = typeof error.message === 'string' ? error.message : 'the port operation failed'
    return fail(code, message)
  }
  if (isRecord(value) && value.ok === true) {
    return ok('value' in value ? value.value : undefined)
  }
  return ok(value)
}

function gateApproved(value: unknown): boolean {
  if (value === true) return true
  return isRecord(value) && value.approved === true
}

function gateDenied(raw: unknown): boolean {
  if (raw === false) return true
  if (!isRecord(raw)) return false
  if (raw.ok === false) return true
  if (raw.ok === true && raw.value === false) return true
  return isRecord(raw.value) && raw.value.approved === false
}

function validateLoadedValue(
  baseline: AutoReviewBaseline,
  expectedImplementation: string,
  value: unknown,
): string | undefined {
  if (!isRecord(value)) return expectedImplementation
  if (value.baseline !== undefined && value.baseline !== baseline) {
    return undefined
  }
  if (value.implementation !== undefined
    && (typeof value.implementation !== 'string' || value.implementation !== expectedImplementation)) {
    return undefined
  }
  return expectedImplementation
}

/**
 * Create the Auto Review feature state machine. It never writes profile,
 * settings or Registry state; settings are observed inputs only.
 */
export function createAutoReviewFeature(options: AutoReviewFeatureOptions): AutoReviewFeature {
  let release: string | undefined = options.release
  let settings: AutoReviewSettings | undefined = options.settings
  let active: AutoReviewLoadedImplementation | undefined
  let unavailableReason: string | undefined
  let closed = false
  let lastCloseReport: AutoReviewCloseReport | undefined
  let engaged = false
  let closeToken = 0
  let pendingCalls = 0
  let sharedFailure: Readonly<{ baseline: AutoReviewBaseline; reason: string }> | undefined
  let tail: Promise<void> = Promise.resolve()

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = tail.then(task, task)
    tail = result.then(() => undefined, () => undefined)
    return result
  }

  function officialAllowed(): boolean {
    const normalized = normalizeAutoReviewSettings(settings)
    return normalized.officialAllowed
  }

  function computeState(): AutoReviewIntegrationState {
    const base = resolveAutoReviewIntegration({
      ...(release === undefined ? {} : { release }),
      ...(settings === undefined ? {} : { settings }),
      ...(active === undefined ? {} : { loadedBaseline: active.baseline }),
      ...(unavailableReason === undefined ? {} : { unavailableReason }),
    })
    if (!closed) return base
    if (base.status === 'absent') return base
    return {
      ...base,
      status: 'disabled',
      enabled: false,
      owner: officialAllowed() ? 'official' : 'none',
      componentRowEnabled: false,
      settingsCardEnabled: false,
      componentRow: false,
      settingsCard: false,
      loaded: false,
      reason: AUTO_REVIEW_CLOSED_REASON,
    }
  }

  async function loadSelectedBaseline(
    baseline: AutoReviewBaseline,
    token: number,
  ): Promise<Result<AutoReviewLoadedImplementation>> {
    const compilePin = AUTO_REVIEW_COMPILE_PINS[baseline]
    const implementation = AUTO_REVIEW_IMPLEMENTATIONS[baseline]
    if (sharedFailure !== undefined && sharedFailure.baseline === baseline) {
      unavailableReason = sharedFailure.reason
      return fail(sharedFailure.reason, `${sharedFailure.reason}: sharing the in-flight load failure`)
    }
    if (requiresForkGate(baseline)) {
      const gate = options.forkGate ?? options.installer
      if (gate === undefined) {
        unavailableReason = AUTO_REVIEW_FORK_GATE_REASON
        sharedFailure = { baseline, reason: AUTO_REVIEW_FORK_GATE_REASON }
        return fail(AUTO_REVIEW_FORK_GATE_REASON, `${AUTO_REVIEW_FORK_GATE_REASON}: no fork gate is installed`)
      }
      let gateResult: Result<unknown>
      try {
        const raw = await gate.verify({ baseline, compilePin, implementation })
        if (token !== closeToken) {
          return fail(AUTO_REVIEW_ERROR_CODES.loadCancelled, 'review-loader/cancelled: the integration closed during the fork gate')
        }
        gateResult = normalizePortResult(raw)
        if (gateResult.ok && gateDenied(raw)) gateResult = fail(AUTO_REVIEW_FORK_GATE_REASON, 'fork gate denied')
      } catch (error) {
        if (token !== closeToken) {
          return fail(AUTO_REVIEW_ERROR_CODES.loadCancelled, 'review-loader/cancelled: the integration closed during the fork gate')
        }
        unavailableReason = AUTO_REVIEW_FORK_GATE_REASON
        sharedFailure = { baseline, reason: AUTO_REVIEW_FORK_GATE_REASON }
        const detail = error instanceof Error ? error.message : 'unknown error'
        return fail(AUTO_REVIEW_FORK_GATE_REASON, `${AUTO_REVIEW_FORK_GATE_REASON}: ${detail}`)
      }
      if (!gateResult.ok || !gateApproved(gateResult.value)) {
        const reason = gateResult.ok ? AUTO_REVIEW_FORK_GATE_REASON : gateResult.error.code
        unavailableReason = reason
        sharedFailure = { baseline, reason }
        const message = gateResult.ok
          ? `${AUTO_REVIEW_FORK_GATE_REASON}: the fork artifact gate did not approve the baseline`
          : `${AUTO_REVIEW_FORK_GATE_REASON}: ${gateResult.error.message}`
        return fail(reason, message)
      }
    }
    if (token !== closeToken) {
      return fail(AUTO_REVIEW_ERROR_CODES.loadCancelled, 'review-loader/cancelled: the integration closed during the fork gate')
    }
    const loader = options.loader
    if (loader === undefined) {
      unavailableReason = AUTO_REVIEW_LOADER_UNAVAILABLE_REASON
      sharedFailure = { baseline, reason: AUTO_REVIEW_LOADER_UNAVAILABLE_REASON }
      return fail(AUTO_REVIEW_LOADER_UNAVAILABLE_REASON, `${AUTO_REVIEW_LOADER_UNAVAILABLE_REASON}: no loader port is installed`)
    }
    let loadedResult: Result<unknown>
    let loadedValue: unknown
    try {
      const raw = await loader.loadImplementation(baseline)
      if (token !== closeToken) {
        return fail(AUTO_REVIEW_ERROR_CODES.loadCancelled, 'review-loader/cancelled: the integration closed while loading')
      }
      if (raw === false) {
        loadedResult = fail(AUTO_REVIEW_LOAD_FAILED_REASON, 'the loader rejected the baseline')
        loadedValue = undefined
      } else {
        loadedResult = normalizePortResult(raw)
        loadedValue = isRecord(raw) && raw.ok === true ? ('value' in raw ? raw.value : undefined) : raw
      }
    } catch (error) {
      if (token !== closeToken) {
        return fail(AUTO_REVIEW_ERROR_CODES.loadCancelled, 'review-loader/cancelled: the integration closed while loading')
      }
      unavailableReason = AUTO_REVIEW_LOAD_FAILED_REASON
      sharedFailure = { baseline, reason: AUTO_REVIEW_LOAD_FAILED_REASON }
      const detail = error instanceof Error ? error.message : 'unknown error'
      return fail(AUTO_REVIEW_LOAD_FAILED_REASON, `${AUTO_REVIEW_LOAD_FAILED_REASON}: ${detail}`)
    }
    if (!loadedResult.ok) {
      const reason = AUTO_REVIEW_LOAD_FAILED_REASON
      unavailableReason = reason
      sharedFailure = { baseline, reason }
      return fail(reason, `${reason}: ${loadedResult.error.code}: ${loadedResult.error.message}`)
    }
    const accepted = validateLoadedValue(baseline, implementation, loadedValue)
    if (accepted === undefined) {
      const reason = AUTO_REVIEW_ERROR_CODES.implementationInvalid
      unavailableReason = reason
      sharedFailure = { baseline, reason }
      return fail(reason, `${reason}: the loader returned a different baseline or implementation`)
    }
    return ok({ baseline, implementation: accepted, compilePin })
  }

  async function reconcile(token: number): Promise<Result<AutoReviewIntegrationState>> {
    if (closed || token !== closeToken) {
      return ok(computeState())
    }
    unavailableReason = undefined
    const desired = resolveAutoReviewIntegration({
      ...(release === undefined ? {} : { release }),
      ...(settings === undefined ? {} : { settings }),
    })
    if (desired.status !== 'enabled' || desired.baseline === undefined) {
      if (active !== undefined) {
        // Disabling observably releases the plugin owner; official restoration
        // is reflected only when bundle selection and original config allow it.
        active = undefined
      }
      if (desired.status === 'absent' && desired.reason !== undefined) {
        return fail(desired.reason, `${desired.reason}: the Auto Review integration is absent`)
      }
      return ok(computeState())
    }
    const baseline = desired.baseline
    if (active !== undefined && active.baseline !== baseline) {
      // Switching baselines is explicit and controlled: close the old owner first.
      active = undefined
    }
    if (active !== undefined) {
      return ok(computeState())
    }
    const loaded = await loadSelectedBaseline(baseline, token)
    if (!loaded.ok) {
      return fail(loaded.error.code, loaded.error.message)
    }
    if (token !== closeToken || closed) {
      return fail(AUTO_REVIEW_ERROR_CODES.loadCancelled, 'review-loader/cancelled: stale load rejected after close')
    }
    active = loaded.value
    engaged = true
    sharedFailure = undefined
    return ok(computeState())
  }

  const feature: AutoReviewFeature = {
    resolveIntegration() {
      return computeState()
    },

    applySettings(nextSettings, nextRelease) {
      const token = closeToken
      pendingCalls += 1
      const callRelease = nextRelease
      return enqueue(async () => {
        try {
          if (token !== closeToken) {
            return fail(AUTO_REVIEW_ERROR_CODES.loadCancelled, 'review-loader/cancelled: the integration closed before enabling')
          }
          closed = false
          lastCloseReport = undefined
          settings = nextSettings
          if (callRelease !== undefined) release = callRelease
          return await reconcile(token)
        } finally {
          pendingCalls -= 1
          if (pendingCalls === 0) sharedFailure = undefined
        }
      })
    },

    close() {
      if (closed && lastCloseReport !== undefined) return Promise.resolve(lastCloseReport)
      closeToken += 1
      const token = closeToken
      return enqueue(async () => {
        if (token !== closeToken) {
          return lastCloseReport ?? {
            owner: 'none',
            restored: false,
            survivingSessionMigration: 'none',
            state: computeState(),
          }
        }
        const hadPlugin = active !== undefined
        const previousBaseline = active?.baseline
        const allowed = officialAllowed()
        const migration: 'full-access' | 'none' = hadPlugin || engaged ? 'full-access' : 'none'
        active = undefined
        closed = true
        unavailableReason = undefined
        sharedFailure = undefined
        const state = computeState()
        const report: AutoReviewCloseReport = {
          owner: hadPlugin ? (allowed ? 'official' : 'none') : state.owner === 'official' ? 'official' : 'none',
          restored: hadPlugin && allowed,
          survivingSessionMigration: hadPlugin ? migration : 'none',
          state,
          ...(previousBaseline === undefined ? {} : { activeBaseline: previousBaseline }),
        }
        // Closing is not a take-over reset; reopening via applySettings starts clean.
        if (report.owner === 'plugin') {
          throw new Error('auto-review close left plugin ownership behind')
        }
        lastCloseReport = report
        return report
      })
    },

    activeImplementation() {
      return active?.implementation
    },

    activeBaseline() {
      return active?.baseline
    },

    isAvailableForRelease(candidate) {
      return autoReviewBaselineFor(candidate) !== undefined
    },

    buildContext(input) {
      return buildReviewContext(input)
    },

    assertCurrent(input, snapshot) {
      return assertReviewContextCurrent(input, snapshot)
    },
  }
  return feature
}
