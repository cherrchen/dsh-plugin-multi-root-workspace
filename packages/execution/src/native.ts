/**
 * Native Plan A: one verified public native mutation receives a private
 * per-call policy copy whose `additionalWritableRoots` contains only the
 * currently admitted additional roots needed for this call.
 *
 * The instance, prototype and original policy are preserved. Only the
 * supervised Host can install its exact per-instance write delegate. No Session-wide writable-root registration is
 * performed; a later, concurrent or nested call must enter admission again.
 */

import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { statSync } from 'node:fs'
import type {
  Admission,
  Budget,
  Invocation,
  Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { Id, Mode, Platform, SessionMode } from '@dsh-plugin-multi-root-workspace/domain'
import { checkFileDeadline, fileBudget } from './internal/file-effects.ts'
import { canonicalPath, freshTargetPath, lstatOrNull } from './internal/path.ts'
import { authorizeWritePath, type ExecutionScope } from './internal/scope.ts'
import { isEnhancedProvider } from './internal/brand.ts'
import type { SandboxPolicy } from './internal/dialects.ts'
import type { ExecutionEnforcement } from './runtime.ts'
import { ExecutionError, errorMessage } from './internal/errors.ts'

export type NativeMutationMethod = 'writeText' | 'writeBytes' | 'editText' | 'patchText' | 'deleteFile' | 'moveFile'

export type NativeMutationRequest =
  | {
    readonly method: 'writeText'
    readonly target: unknown
    readonly targetPath: string
    readonly content: string
    readonly expected?: unknown
    readonly signal?: AbortSignal
    readonly callId?: string
    readonly tool?: string
    readonly approval?: Id
    readonly parentCallId?: string
    readonly budget?: Budget
  }
  | {
    readonly method: 'writeBytes'
    readonly target: unknown
    readonly targetPath: string
    readonly data: Uint8Array
    readonly expected?: unknown
    readonly signal?: AbortSignal
    readonly callId?: string
    readonly tool?: string
    readonly approval?: Id
    readonly parentCallId?: string
    readonly budget?: Budget
  }
  | {
    readonly method: 'editText'
    readonly target: unknown
    readonly targetPath: string
    readonly edit: unknown
    readonly expected?: unknown
    readonly signal?: AbortSignal
    readonly callId?: string
    readonly tool?: string
    readonly approval?: Id
    readonly parentCallId?: string
    readonly budget?: Budget
  }
  | {
    readonly method: 'patchText'
    readonly target: unknown
    readonly targetPath: string
    readonly hunks: unknown
    readonly expected?: unknown
    readonly signal?: AbortSignal
    readonly callId?: string
    readonly tool?: string
    readonly approval?: Id
    readonly parentCallId?: string
    readonly budget?: Budget
  }
  | {
    readonly method: 'deleteFile'
    readonly target: unknown
    readonly targetPath: string
    readonly expected?: unknown
    readonly signal?: AbortSignal
    readonly callId?: string
    readonly tool?: string
    readonly approval?: Id
    readonly parentCallId?: string
    readonly budget?: Budget
  }
  | {
    readonly method: 'moveFile'
    readonly source: unknown
    readonly destination: unknown
    readonly sourcePath: string
    readonly destinationPath: string
    readonly options?: unknown
    readonly signal?: AbortSignal
    readonly callId?: string
    readonly tool?: string
    readonly approval?: Id
    readonly parentCallId?: string
    readonly budget?: Budget
  }

export type NativeCapabilityProfile = {
  readonly name: string
  readonly supportedMethods: readonly NativeMutationMethod[]
  /** Whether the provider's public methods accept the per-call policy as final arg. */
  readonly supportsPerCallPolicy: boolean
  /** Whether one outer moveFile can revalidate the source before deletion. */
  readonly supportsSingleCallMove: boolean
  readonly provider: object
}

/** Conservative rc.5 native profile: only write is verified, no split-move seam. */
export function rc5NativeProfile(provider: object): NativeCapabilityProfile {
  return {
    name: 'dsh-0.2.2-rc.5',
    supportedMethods: ['writeText'],
    supportsPerCallPolicy: true,
    supportsSingleCallMove: false,
    provider,
  }
}

/** Development-pin profile covering the verified write/edit/patch/delete methods. */
export function developmentNativeProfile(provider: object): NativeCapabilityProfile {
  return {
    name: 'development',
    supportedMethods: ['writeText', 'writeBytes', 'editText', 'patchText', 'deleteFile'],
    supportsPerCallPolicy: true,
    supportsSingleCallMove: false,
    provider,
  }
}

export type NativeLiveBinding = Readonly<{
  readonly session: unknown
  readonly policy: SandboxPolicy & Readonly<Record<string, unknown>>
  readonly origin?: { readonly session: Id; readonly epoch: Id; readonly hostRun: Id }
}>

export type NativePlanAOptions = {
  /** Host-local delegates installed only after capturing the native methods. */
  readonly editDelegate?: (this: object, ...args: unknown[]) => Promise<unknown>
  readonly patchDelegate?: (this: object, ...args: unknown[]) => Promise<unknown>
  readonly deleteDelegate?: (this: object, ...args: unknown[]) => Promise<unknown>
  readonly moveDelegate?: (this: object, ...args: unknown[]) => Promise<unknown>
  readonly writeDelegate?: (this: object, ...args: unknown[]) => Promise<unknown>
  readonly enforcement: ExecutionEnforcement
  readonly capability: NativeCapabilityProfile
  readonly resolveLive: (input: {
    readonly callId: string
    readonly tool: string
    readonly method: NativeMutationMethod
    readonly targetPaths: readonly string[]
  }) => Result<NativeLiveBinding>
  readonly resolveInvocation: (input: {
    readonly method: NativeMutationMethod
    readonly callId: string
    readonly tool: string
    readonly targets: readonly string[]
    readonly policy: NativeLiveBinding['policy']
    readonly approval?: Id
    readonly parentCallId?: string
  }) => Result<Invocation>
  readonly verifyDispatch: (input: {
    readonly request: NativeMutationRequest
    readonly callId: string
    readonly method: NativeMutationMethod
    readonly tool: string
    readonly targetPaths: readonly string[]
    readonly policy: NativeLiveBinding['policy']
  }) => Result<true>
  readonly verifyProvider: (provider: object) => boolean
  readonly nowMonoMs?: () => number
  readonly newCallId?: () => string
  readonly platform?: Platform
  readonly operationTimeoutMs?: number
}

export interface NativePlanA {
  readonly capability: NativeCapabilityProfile
  mutate<T = unknown>(request: NativeMutationRequest): Promise<Result<T>>
}

export type NativeVariantStatus = 'SUPPORTED' | 'CONDITIONAL' | 'UNSUPPORTED' | 'UNVERIFIED'

export type NativeVariantVerdict = Readonly<{
  status: NativeVariantStatus
  basis: string
}>

export type NativeVariantContext = Readonly<{
  version?: string
  platform?: Platform
  sessionMode?: SessionMode
  operation?: string
}>

const RC5_VARIANTS: Readonly<Record<string, NativeVariantVerdict>> = {
  'grant.fixed.readonly': { status: 'UNSUPPORTED', basis: 'rc.5 sandbox/src/roots.ts workspaceWritableRoots returns [] for read-only sessions' },
  'session.full.veto': { status: 'UNVERIFIED', basis: 'V3 covers two live-session transitions only' },
  'grant.deny.full': { status: 'UNSUPPORTED', basis: 'rc.5 fs-sandbox checkedTarget Full branch and bash-sandbox skip confine' },
  'grant.cap.unbound': { status: 'UNSUPPORTED', basis: 'rc.5 Session registration cannot distinguish concurrent dispatch' },
  'home.protect.full': { status: 'UNSUPPORTED', basis: 'rc.5 Full has no home-minus entry' },
  'grant.scoped': { status: 'UNSUPPORTED', basis: 'rc.5 registerWritableRoot + disposer path is not a single-call increment' },
  'grant.native.call': { status: 'UNVERIFIED', basis: 'single-call consumption point isolation is not certified' },
  'admission.ordered.native': { status: 'UNVERIFIED', basis: 'new workspace-write root path requires real dispatch proof' },
  'ptc.snapshot': { status: 'UNVERIFIED', basis: 'persistent PTC environment coverage not certified' },
  'process.confine.extra': { status: 'UNSUPPORTED', basis: 'rc.5 native Windows process ignores additional roots' },
  'pty.owner': { status: 'UNVERIFIED', basis: 'subsequent PTY input ownership not certified' },
}

export type NativeVariantVerdictResult = Result<NativeVariantVerdict>

/**
 * Return the frozen initial variant verdict for one capability in a Native
 * context. No variant is silently promoted to SUPPORTED; unknown variants
 * fail closed as UNVERIFIED.
 */
export function nativeVariantVerdict(variant: string, context: NativeVariantContext = {}): NativeVariantVerdict {
  if (context.version === '0.2.2-rc.5') {
    const known = RC5_VARIANTS[variant]
    if (known !== undefined) return known
  }
  if (variant === 'process.confine.extra' && context.platform === 'win32') {
    return { status: 'UNSUPPORTED', basis: 'Windows native process confinement ignores additional roots' }
  }
  if (variant === 'grant.deny.full' && context.sessionMode === 'danger-full-access') {
    return { status: 'UNSUPPORTED', basis: 'native Full has no subtract-deny entry' }
  }
  return { status: 'UNVERIFIED', basis: `no certified Native evidence for ${variant}` }
}

function defaultPlatform(platform: Platform | undefined): Platform {
  if (platform !== undefined) return platform
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function mutationArgs(request: NativeMutationRequest): unknown[] {
  switch (request.method) {
    case 'writeText':
      return [request.target, request.content, request.expected]
    case 'writeBytes':
      return [request.target, request.data, request.expected]
    case 'editText':
      return [request.target, request.edit, request.expected]
    case 'patchText':
      return [request.target, request.hunks, request.expected]
    case 'deleteFile':
      return [request.target, request.expected]
    case 'moveFile':
      return [request.source, request.destination, request.options]
  }
}

function targetPathsOf(request: NativeMutationRequest): readonly string[] {
  return request.method === 'moveFile'
    ? [request.sourcePath, request.destinationPath]
    : [request.targetPath]
}

function toolOf(request: NativeMutationRequest): string {
  if (request.tool !== undefined && request.tool.length > 0) return request.tool
  switch (request.method) {
    case 'writeText':
    case 'writeBytes': return 'write'
    case 'editText':
    case 'patchText': return 'edit'
    case 'deleteFile': return 'delete'
    case 'moveFile': return 'move'
  }
}

// The target identity is part of the host dispatch. Keep it for delegation,
// but snapshot its value and make private copies of payloads and guards.
function snapshotArgs(args: unknown[]): unknown[] {
  // structuredClone silently drops inherited and non-enumerable properties.
  // Never let a missing kind/version turn a conditional write into a plain one.
  const guard = args.at(-1)
  if (isRecord(guard) && (Object.getPrototypeOf(guard) !== Object.prototype ||
    Reflect.ownKeys(guard).some(key => {
      const descriptor = Object.getOwnPropertyDescriptor(guard, key)
      return typeof key !== 'string' || !descriptor?.enumerable || !('value' in descriptor)
    }))) {
    throw new ExecutionError('native-contract-unsupported', 'unsupported native condition')
  }
  const copy = structuredClone(args)
  if (args[1] instanceof Uint8Array && args[1].buffer instanceof SharedArrayBuffer) copy[1] = Uint8Array.from(args[1])
  return copy
}

function denialToError(denial: { code: string; message: string }): ExecutionError {
  return new ExecutionError(denial.code, denial.message)
}

function underRoot(target: string, root: string, platform: Platform): boolean {
  if (target === root) return true
  const separator = platform === 'win32' ? '\\' : '/'
  return target.startsWith(root.endsWith(separator) ? root : root + separator)
}

function planRoots(
  scope: ExecutionScope,
  admission: Admission,
  canonicalTargets: readonly string[],
  policy: SandboxPolicy,
  platform: Platform,
): { roots: readonly string[]; checked: readonly string[] } {
  const roots = new Set<string>()
  const checked: string[] = []
  const policyRoot = canonicalPath(policy.workspaceRoot)
  const existing = new Set((policy.additionalWritableRoots ?? []).map(canonicalPath))
  for (const target of canonicalTargets) {
    const authorized = authorizeWritePath({ scope, canonicalTarget: target, admission })
    if (!authorized.ok) throw denialToError(authorized.error)
    checked.push(target)
    const location = authorized.value.location
    if (location.kind === 'member') {
      const root = canonicalPath(location.root.path)
      if (!existing.has(root) && !underRoot(target, policyRoot, platform)) roots.add(root)
    } else if (location.kind === 'primary') {
      const root = canonicalPath(scope.primaryRoot)
      const covered = underRoot(target, policyRoot, platform)
      if (!covered && !existing.has(root)) roots.add(root)
    }
    // Denied boundaries already failed above; outside/temp need no added root.
  }
  return { roots: [...roots], checked }
}

/**
 * Create the Native Plan A adapter. Every call re-verifies the live Session,
 * dispatch, native provider identity and current policy, builds a private
 * policy copy and delegates once to the original method reference.
 */
export function createNativePlanA(options: NativePlanAOptions): NativePlanA {
  const provider = options.capability.provider
  const platform = defaultPlatform(options.platform)
  const originalMethods = new Map<NativeMutationMethod, unknown>()
  for (const method of ['writeText', 'writeBytes', 'editText', 'patchText', 'deleteFile', 'moveFile'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(provider, method)
    if (descriptor?.get !== undefined) {
      originalMethods.set(method, undefined)
      continue
    }
    const value = (provider as Record<string, unknown>)[method]
    if (typeof value === 'function') originalMethods.set(method, value)
  }
  const snapshotPrototype = Object.getPrototypeOf(provider)

  const assertProviderIdentity = (): void => {
    if (isRecord(provider) && (isEnhancedProvider(provider, 'fs') || isEnhancedProvider(provider, 'sandbox'))) {
      throw new ExecutionError('provider-brand-mismatch', 'Native Plan A cannot wrap an Enhanced branded provider')
    }
    if (typeof options.verifyProvider !== 'function' || !options.verifyProvider(provider)) {
      throw new ExecutionError('native-contract-unsupported', 'the native provider identity could not be verified')
    }
    if (Object.getPrototypeOf(provider) !== snapshotPrototype) {
      throw new ExecutionError('invalid-composition', 'the native provider prototype changed after verification')
    }
    for (const [method, original] of originalMethods) {
      const current = (provider as Record<string, unknown>)[method]
      const expected = method === 'writeText' && options.writeDelegate ? options.writeDelegate
        : method === 'editText' && options.editDelegate ? options.editDelegate
        : method === 'patchText' && options.patchDelegate ? options.patchDelegate
        : method === 'deleteFile' && options.deleteDelegate ? options.deleteDelegate
        : method === 'moveFile' && options.moveDelegate ? options.moveDelegate : original
      if (current !== expected) {
        throw new ExecutionError('native-contract-unsupported', `native method ${method} was replaced or wrapped after verification`)
      }
    }
  }

  const invokeOriginal = (method: NativeMutationMethod, args: readonly unknown[]): unknown => {
    const original = originalMethods.get(method)
    if (typeof original !== 'function') {
      throw new ExecutionError('native-contract-unsupported', `native provider does not expose ${method}`)
    }
    return Reflect.apply(original, provider, args)
  }

  const mutate = async <T = unknown>(request: NativeMutationRequest): Promise<Result<T>> => {
    if (!options.capability.supportedMethods.includes(request.method)) {
      return fail('native-contract-unsupported', `Native Plan A is not verified for ${request.method} on ${options.capability.name}`)
    }
    if (!options.capability.supportsPerCallPolicy) {
      return fail('native-contract-unsupported', 'the native provider does not accept a per-call policy argument')
    }
    if (request.method === 'moveFile' && !options.capability.supportsSingleCallMove) {
      return fail('native-contract-unsupported', 'rc.5 Native moves only wrap the outer moveFile and cannot revalidate before deletion')
    }
    const method = request.method
    const callId = request.callId ?? options.newCallId?.() ?? randomUUID()
    const tool = toolOf(request)
    const targetPaths = Object.freeze(targetPathsOf(request))
    const budget = fileBudget(options.nowMonoMs, request.budget, request.signal, options.operationTimeoutMs)
    const initial = mutationArgs(request)
    const { approval, parentCallId, callId: requestedCall } = request
    let saved: unknown[]
    try {
      saved = snapshotArgs(initial)
    } catch {
      return fail('native-contract-unsupported', 'the native arguments could not be captured')
    }
    const live = options.resolveLive({ callId, tool, method, targetPaths })
    if (!live.ok) return live
    const { session, policy } = live.value
    const liveBinding = {
      session,
      policy: Object.freeze({
        ...policy,
        ...(policy.additionalWritableRoots === undefined ? {} : {
          additionalWritableRoots: Object.freeze([...policy.additionalWritableRoots]),
        }),
      }),
    }
    if (liveBinding.policy.mode !== 'workspace-write') {
      return fail('native-contract-unsupported', `Native Plan A requires a workspace-write policy, got ${liveBinding.policy.mode}`, {
        contract: 'TGT-LOCAL-AUTH',
        missing: liveBinding.policy.mode === 'danger-full-access' ? ['grant.deny'] : ['grant.fixed'],
        scope: 'root',
      })
    }
    if (typeof options.verifyDispatch !== 'function') {
      return fail('native-contract-unsupported', 'Native Plan A requires a verified dispatch')
    }
    const verify = () => options.verifyDispatch({
      request, callId, method, tool, targetPaths, policy: liveBinding.policy,
    })
    const dispatch = verify()
    if (!dispatch.ok) return dispatch
    const invocation = options.resolveInvocation({
      method,
      callId,
      tool,
      targets: targetPaths,
      policy: liveBinding.policy,
      ...(approval === undefined ? {} : { approval }),
      ...(parentCallId === undefined ? {} : { parentCallId }),
    })
    if (!invocation.ok) return invocation
    return await options.enforcement.withOperation(invocation.value, budget, async context => {
      const view = options.enforcement.assertActive(context)
      if (view.scope.sessionMode !== 'workspace-write') {
        return fail('native-contract-unsupported', `Native Plan A requires workspace-write, got ${view.scope.sessionMode}`, {
          contract: 'TGT-LOCAL-AUTH',
          missing: ['grant.deny'],
          scope: 'root',
        })
      }
      if (view.scope.authority === 'unavailable') {
        return fail('authority-unavailable', 'Native Plan A cannot add roots while the Authority is unavailable', {
          contract: 'TGT-AUTHORITY',
          missing: ['authority.live'],
          scope: 'host',
        })
      }
      try {
        const canonicalTargets: string[] = []
        for (const path of targetPaths) canonicalTargets.push(await freshTargetPath(path))
        const planned = planRoots(view.scope, view.admission, canonicalTargets, liveBinding.policy, platform)
        if (method === 'moveFile') {
          // Both endpoints share one snapshot and admission; no outer wrapper.
          if (planned.checked.length !== 2) return fail('native-contract-unsupported', 'moveFile must verify both endpoints')
        }
        const ownRoots = planned.roots
        for (const root of ownRoots) {
          const stat = statSync(root)
          if (!stat.isDirectory()) {
            return fail('stale-authorization', `additional root is no longer a directory: ${root}`)
          }
          if (canonicalPath(root) !== root) {
            return fail('stale-authorization', `additional root was redirected: ${root}`)
          }
        }
        assertProviderIdentity()
        const rechecked = options.resolveLive({ callId, tool, method, targetPaths })
        if (!rechecked.ok) return rechecked
        if (rechecked.value.session !== liveBinding.session) {
          return fail('stale-authorization', 'the live Session changed before the native delegation')
        }
        if (!isDeepStrictEqual(rechecked.value.policy, liveBinding.policy)) {
          return fail('stale-authorization', 'the native policy changed before delegation')
        }
        const finalDispatch = verify()
        if (!finalDispatch.ok) return finalDispatch
        // Preserve independent native permissions; add only this call's own roots.
        const baseRoots = [...(liveBinding.policy.additionalWritableRoots ?? [])]
        const additionalWritableRoots = Object.freeze([...new Set([...baseRoots, ...ownRoots])])
        const policyCopy: SandboxPolicy = Object.freeze({
          ...liveBinding.policy,
          additionalWritableRoots,
        })
        const current = mutationArgs(request)
        if (method !== request.method || tool !== toolOf(request) || requestedCall !== request.callId ||
          approval !== request.approval || parentCallId !== request.parentCallId ||
          !isDeepStrictEqual(targetPaths, targetPathsOf(request)) ||
          targetPaths.some((_, index) => initial[index] !== current[index]) ||
          !isDeepStrictEqual(saved, snapshotArgs(current))) {
          return fail('stale-authorization', 'the native mutation changed during admission')
        }
        if (budget.signal.aborted) return fail('cancelled', 'the native mutation was cancelled before delegation')
        checkFileDeadline(options.nowMonoMs, budget)
        const args = [...initial.slice(0, targetPaths.length), ...saved.slice(targetPaths.length), budget.signal, policyCopy]
        const value = await invokeOriginal(method, args)
        return ok(value as T)
      } catch (error) {
        if (error instanceof ExecutionError) return fail(error.code, error.message)
        const code = (error as { code?: unknown } | null | undefined)?.code
        if (typeof code === 'string') return fail(code, errorMessage(error))
        return fail('native-error', errorMessage(error))
      }
    }) as Result<T>
  }

  return { capability: options.capability, mutate }
}

export { lstatOrNull }
export type { Mode }
