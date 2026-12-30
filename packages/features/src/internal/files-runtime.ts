/**
 * Shared runtime adapter for the Files feature: resolves the current origin,
 * builds cancelled-aware budgets and constructs ordered gate admission
 * requests. It never authorizes anything by itself.
 */

import type { Budget, Hash, OriginRef, Relative, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { FeatureAdmissionRequest, FeatureGate, FeatureScope } from './contracts.ts'
import { defaultNowMonoMs, type Id } from './contracts.ts'

export type OperationInput = Readonly<{
  origin?: OriginRef
  sessionId?: string
  session?: string
  budget?: Budget
  signal?: AbortSignal
  timeoutMs?: number
}>

/** Digest fields binding one admission request to its full invocation. */
export type FeatureAdmissionBinding = Readonly<{
  argsHash?: Hash
  limitsHash?: Hash
}>

export type FilesRuntime = Readonly<{
  gate: FeatureGate
  nowMonoMs: () => number
  lifetime: AbortSignal
  disposed: () => boolean
  originFor: (input?: OperationInput) => Promise<Result<OriginRef>>
  budgetFor: (input?: OperationInput, defaultMs?: number) => Budget
  admission: (
    origin: OriginRef,
    operation: string,
    input?: OperationInput,
    kind?: string,
    targets?: readonly Relative[],
    bind?: FeatureAdmissionBinding,
  ) => FeatureAdmissionRequest
  updateScope: (scope: FeatureScope) => void
}>

function gateScopeHint(gate: unknown): FeatureScope | undefined {
  if (typeof gate !== 'object' || gate === null) return undefined
  if ('state' in gate && typeof gate.state === 'object' && gate.state !== null && 'scope' in gate.state) {
    const scope = gate.state.scope
    if (typeof scope === 'object' && scope !== null) return scope as FeatureScope
  }
  if ('scope' in gate && typeof gate.scope === 'object' && gate.scope !== null) return gate.scope as FeatureScope
  return undefined
}

export type FilesRuntimeOptions = Readonly<{
  gate: FeatureGate
  lifetime: AbortSignal
  origin?: OriginRef
  sessionId?: string
  nowMonoMs?: () => number
  defaultTimeoutMs?: number
}>

export function createFilesRuntime(options: FilesRuntimeOptions): FilesRuntime {
  const nowMonoMs = options.nowMonoMs ?? defaultNowMonoMs
  const defaultTimeout = options.defaultTimeoutMs ?? 12_000
  let lastOrigin = options.origin
  let lastScope: FeatureScope | undefined = gateScopeHint(options.gate)

  if (lastOrigin === undefined && lastScope !== undefined) lastOrigin = lastScope.origin

  const runtime: FilesRuntime = {
    gate: options.gate,
    nowMonoMs,
    lifetime: options.lifetime,
    disposed: () => options.lifetime.aborted,
    updateScope(scope) {
      lastScope = scope
      lastOrigin = scope.origin
    },
    async originFor(input) {
      if (input?.origin !== undefined) return ok(input.origin)
      if (options.origin !== undefined) return ok(options.origin)
      if (lastOrigin !== undefined) return ok(lastOrigin)
      const hinted = lastScope ?? gateScopeHint(options.gate)
      if (hinted !== undefined) {
        lastScope = hinted
        lastOrigin = hinted.origin
        return ok(hinted.origin)
      }
      // A test or host gate may answer probe without needing an existing
      // origin. Production callers should pass the live Origin; a failed
      // probe becomes a structured denial rather than an invented identity.
      const inputSession = input?.sessionId ?? input?.session ?? options.sessionId ?? ''
      const dummy = {
        session: inputSession as Id,
        epoch: '' as Id,
        hostRun: '' as Id,
      }
      const probed = await options.gate.probe(dummy)
      if (!probed.ok) return probed
      lastScope = probed.value
      lastOrigin = probed.value.origin
      return ok(probed.value.origin)
    },
    budgetFor(input, defaultMs) {
      const timeout = input?.timeoutMs ?? defaultMs ?? defaultTimeout
      const base = input?.budget
      const deadlineMonoMs = base?.deadlineMonoMs ?? nowMonoMs() + timeout
      const signals: AbortSignal[] = [options.lifetime]
      if (base !== undefined) signals.push(base.signal)
      if (input?.signal !== undefined) signals.push(input.signal)
      const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals)
      return { signal, deadlineMonoMs }
    },
    admission(origin, operation, input, kind, targets, bind) {
      return {
        origin,
        operation,
        ...(kind === undefined ? {} : { kind }),
        ...(targets === undefined ? {} : { targets }),
        ...(bind?.argsHash === undefined ? {} : { argsHash: bind.argsHash }),
        ...(bind?.limitsHash === undefined ? {} : { limitsHash: bind.limitsHash }),
      }
    },
  }
  return runtime
}

export function ensureSessionMatches(scope: FeatureScope, input: Readonly<{ sessionId?: string; session?: string }> | undefined, code = 'session-unavailable'): Result<true> {
  const sessionId = input?.sessionId ?? input?.session
  if (sessionId !== undefined && sessionId !== scope.session) {
    return fail(code, 'the request session does not match the admitted Session')
  }
  return ok(true)
}

export function sameScopeIdentity(left: FeatureScope, right: FeatureScope): boolean {
  return left.origin.session === right.origin.session
    && left.origin.epoch === right.origin.epoch
    && left.origin.hostRun === right.origin.hostRun
    && left.session === right.session
    && left.sessionEpoch === right.sessionEpoch
    && left.incarnation === right.incarnation
    && left.primaryRoot === right.primaryRoot
}
