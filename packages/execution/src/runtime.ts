/**
 * Execution runtime: per-call operation frames, CD-A09 admission timing,
 * process/Agent-PTY/PTC fences and Node test Host helpers.
 *
 * `withOperation` calls ordered Authority admission exactly once before the
 * body starts. An admission reply received before local invalidation lets the
 * original call finish outside the Authority queue; every new independent
 * call enters again. Detached continuations inherit only an expired frame.
 */

import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { spawn as nodeSpawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import type {
  Admission,
  AuthorityControlFacade,
  Budget,
  Denial,
  Enforcement,
  Invocation,
  Opaque,
  Result,
  Task,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { assertStableRoot } from './internal/path.ts'
import {
  activeFrameFor,
  createFrame,
  currentFrame,
  enclosingFrame,
  expireFrame,
  framePermitsProfile,
  rememberProfile,
  runInFrame,
  setDenyPrefix,
  type OperationFrame,
} from './internal/frame.ts'
import {
  assertAdmissionMatches,
  authorizeWritePath,
  createExecutionScope,
  freezeExecutionScope,
  locateTarget,
  projectExecutionScope,
  type ExecutionScope,
  type ExecutionScopeInput,
  type ScopeResolver,
} from './internal/scope.ts'
import type { SandboxPolicy } from './internal/dialects.ts'
import { ExecutionError, SandboxUnavailableError, codeOf, errorMessage } from './internal/errors.ts'

/* -------------------------------------------------------------------------- */
/* Enforcement and operation frames                                          */
/* -------------------------------------------------------------------------- */

export type AdmissionAuthority = Pick<AuthorityControlFacade, 'admit'>

export type OperationView = Readonly<{
  readonly handle: Opaque
  readonly invocation: Invocation
  readonly admission: Admission
  readonly scope: ExecutionScope
  readonly startedAtMonoMs: number
  readonly deadlineMonoMs: number
}>

export type EnforcementOptions = {
  readonly authority: AdmissionAuthority
  readonly resolveScope: ScopeResolver
  readonly nowMonoMs?: () => number
  readonly newHandle?: () => Opaque
}

export interface ExecutionEnforcement extends Enforcement {
  operation(handle: Opaque): OperationView | undefined
  assertActive(handle: Opaque): OperationView
  readonly resolveScope: ScopeResolver
}

function clockOf(options: { nowMonoMs?: () => number }): () => number {
  return options.nowMonoMs ?? (() => performance.now())
}

function budgetFailure(budget: Budget, now: () => number): Denial | undefined {
  if (budget.signal.aborted) return { code: 'cancelled', message: 'the operation was cancelled' }
  if (!(now() < budget.deadlineMonoMs)) return { code: 'timeout', message: 'the operation deadline has elapsed' }
  return undefined
}

function viewOfFrame(frame: OperationFrame): OperationView {
  return {
    handle: frame.handle,
    invocation: frame.invocation,
    admission: frame.admission,
    scope: frame.scope,
    startedAtMonoMs: frame.startedAtMonoMs,
    deadlineMonoMs: frame.deadlineMonoMs,
  }
}

/**
 * Create the Host-local Enforcement implementation. The opaque handle is
 * meaningful only to its creator while the operation frame is active.
 */
export function createEnforcement(options: EnforcementOptions): ExecutionEnforcement {
  const now = clockOf(options)
  const newHandle = options.newHandle ?? (() => randomUUID() as Opaque)

  const owned = new WeakSet<OperationFrame>()
  const describe = (handle: Opaque): OperationView | undefined => {
    const frame = activeFrameFor(handle)
    return frame === undefined || !owned.has(frame) ? undefined : viewOfFrame(frame)
  }

  const assertActive = (handle: Opaque): OperationView => {
    const view = describe(handle)
    if (view === undefined) {
      throw new ExecutionError('stale-authorization', 'the operation admission context has expired')
    }
    return view
  }

  const withOperation = async <T>(
    invocation: Invocation,
    budget: Budget,
    body: (context: Opaque) => Task<T>,
  ): Task<T> => {
    const before = budgetFailure(budget, now)
    if (before !== undefined) return fail(before.code, before.message)
    let admitted: Result<Admission>
    try {
      admitted = await options.authority.admit(invocation, budget)
    } catch (error) {
      return fail('authority-unavailable', `admission failed: ${errorMessage(error)}`)
    }
    if (!admitted.ok) return admitted
    const matched = assertAdmissionMatches(invocation, admitted.value)
    if (!matched.ok) return matched
    const afterAdmission = budgetFailure(budget, now)
    if (afterAdmission !== undefined) return fail(afterAdmission.code, afterAdmission.message)
    let scopeResult: Result<ExecutionScope>
    try {
      scopeResult = options.resolveScope({ invocation, admission: admitted.value })
    } catch (error) {
      return fail('stale-authorization', `scope resolution failed: ${errorMessage(error)}`)
    }
    if (!scopeResult.ok) return scopeResult
    const scope = freezeExecutionScope(scopeResult.value)
    const startedAtMonoMs = now()
    const handle = newHandle()
    if (activeFrameFor(handle)) return fail('stale-authorization', 'the operation handle is already active')
    const frame = createFrame({
      handle,
      invocation,
      admission: admitted.value,
      scope,
      startedAtMonoMs,
      deadlineMonoMs: budget.deadlineMonoMs,
    })
    owned.add(frame)
    try {
      return await runInFrame(frame, async () => await body(frame.handle))
    } catch (error) {
      if (error instanceof ExecutionError) return fail(error.code, error.message)
      const code = codeOf(error)
      if (code !== undefined) return fail(code, errorMessage(error))
      return fail('operation-failed', errorMessage(error))
    } finally {
      expireFrame(frame)
    }
  }

  return { withOperation, operation: describe, assertActive, resolveScope: options.resolveScope }
}

/** Project one Host scope input into the immutable execution snapshot. */
export function scopeFromProjection(input: ExecutionScopeInput): ExecutionScope {
  return projectExecutionScope(input)
}

export function activeOperationFrame(): OperationFrame | undefined {
  return currentFrame()
}

export { authorizeWritePath, createExecutionScope, freezeExecutionScope, locateTarget, projectExecutionScope, rememberProfile, setDenyPrefix }
export type { ExecutionScope, ExecutionScopeInput, ScopeResolver }

/* -------------------------------------------------------------------------- */
/* Structural Host process surface                                           */
/* -------------------------------------------------------------------------- */

export type ProcessSpec = {
  argv?: readonly string[]
  command?: string
  args?: readonly string[]
  cwd?: string
  env?: Readonly<Record<string, string | undefined>>
  input?: string
  sandboxPolicy?: SandboxPolicy
  budget?: Budget
  signal?: AbortSignal
  timeoutMs?: number
  id?: string
  [key: string]: unknown
}

export type ProcessOutcome = {
  readonly exitCode: number | null
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  readonly cancelled?: boolean
  readonly timedOut?: boolean
  readonly sandbox?: Readonly<Record<string, unknown>>
}

export type ProcessHandle = {
  readonly pid?: number
  readonly id?: string
  readonly done: Promise<ProcessOutcome>
  readonly kill?: (signal?: NodeJS.Signals | 'SIGKILL') => void | Promise<void>
  readonly write?: (data: string | Uint8Array) => void | Promise<void>
  readonly output?: () => string
  readonly collected?: Record<string, unknown>
  readonly sandbox?: Record<string, unknown>
}

export type ProcessCallKind = 'process' | 'pty' | 'ptc'

export type ProcessCallContext = {
  readonly entry: string
  readonly kind: ProcessCallKind
  readonly spec: ProcessSpec
  readonly policy: SandboxPolicy
  readonly sessionId?: string
  readonly ptySessionId?: string
  readonly session?: unknown
}

export type ConfinedArgvLike = { readonly argv: readonly string[]; readonly [key: string]: unknown }

export interface ProcessSandboxAdapter {
  confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): ConfinedArgvLike | Promise<ConfinedArgvLike>
  restrictedArgvPrefix(
    policy: SandboxPolicy,
    deniedRoots: readonly string[],
    signal?: AbortSignal,
    protectedHome?: string,
  ): readonly string[] | Promise<readonly string[]>
  clampedArgvPrefix?(
    policy: SandboxPolicy,
    deniedRoots: readonly string[],
    clampRoot: string,
    signal?: AbortSignal,
  ): readonly string[] | Promise<readonly string[]>
}

export interface PtyTransport {
  send(handle: unknown, data: string | Uint8Array, options?: { signal?: AbortSignal }): Promise<unknown> | unknown
  close?(handle: unknown): Promise<unknown> | unknown
}

export type PtyRecord = {
  readonly id: string
  readonly sessionId: string | undefined
  readonly ptySessionId: string
  readonly session: unknown
  readonly invocation: Invocation
  readonly admission: Admission
  readonly scope: ExecutionScope
  readonly handle: unknown
  readonly openedAtMonoMs: number
  exited: boolean
}

export interface PtyFence {
  send(id: string, data: string | Uint8Array, options?: { sessionId?: string; signal?: AbortSignal }): Promise<unknown>
  close(id: string): void | Promise<void>
  markExited(id: string): void
  get(id: string): PtyRecord | undefined
  list(): readonly PtyRecord[]
  idFor(result: unknown): string | undefined
}

export type PtcRunSpec = {
  readonly stateOwner?: object
  readonly mode?: { readonly retainsState?: boolean; readonly persistent?: boolean }
  readonly tool?: string
  readonly signal?: AbortSignal
  readonly budget?: Budget
  readonly timeoutMs?: number
  readonly [key: string]: unknown
}

export type PtcLaunchBound = Readonly<{
  readonly origin: Invocation['origin']
  readonly env: Invocation['env']
  readonly stamps: Admission['stamps']
  readonly policy: Invocation['policy']
  readonly limits: Invocation['limits']
  readonly tool: string
  readonly tempRoots: readonly string[]
  readonly key: ExecutionScope['key']
  readonly primaryRoot: string
  readonly sessionMode: ExecutionScope['sessionMode']
  readonly mode: ExecutionScope['mode']
  readonly writableRoots: readonly string[]
  readonly deniedRoots: readonly string[]
  readonly roots: readonly { readonly id: string; readonly path: string; readonly access: string }[]
  readonly protectedHome?: string
  readonly platform: string
  readonly approval?: string
}>

export type PtcRecord = {
  readonly runtime: object
  readonly externalOwner: object
  readonly internalOwner: object
  readonly bound: PtcLaunchBound
  pending: number
  uncertain: boolean
  stateLostSent: boolean
}

export type PtcHost = {
  readonly runtime: object
  readonly run: (
    spec: PtcRunSpec,
    internalOwner: object | undefined,
    context: { invocation: Invocation; admission: Admission; scope: ExecutionScope; operation: Opaque },
  ) => Promise<unknown>
  readonly release?: (internalOwner: object) => Promise<void>
  readonly stateLost?: (externalOwner: object) => void | Promise<void>
  readonly supportsPrivateOwnerIsolation?: boolean
}

export type PtcFenceOptions = {
  readonly enforcement: ExecutionEnforcement
  readonly host: PtcHost
  readonly resolveInvocation: (input: { spec: PtcRunSpec; tool: string }) => Result<Invocation>
  readonly nowMonoMs?: () => number
}

export type PtcReleaseResult = Readonly<{
  released: boolean
  stateLost?: boolean
}>

type PtcBinding = Readonly<Pick<PtcRecord, 'externalOwner' | 'pending' | 'uncertain'>>

function bindingView({ externalOwner, pending, uncertain }: PtcRecord): PtcBinding {
  return { externalOwner, pending, uncertain }
}

export interface PtcFence {
  run(spec: PtcRunSpec, run?: PtcHost['run']): Promise<Result<unknown>>
  release(externalOwner: object): Promise<Result<PtcReleaseResult>>
  binding(externalOwner: object): PtcBinding | undefined
  list(): readonly PtcBinding[]
}

export type ProcessFenceOptions = {
  readonly enforcement: ExecutionEnforcement
  readonly sandbox: ProcessSandboxAdapter
  readonly resolvePolicy: (input: { spec?: ProcessSpec; session?: unknown; sessionId?: string }) => SandboxPolicy
  readonly resolveInvocation: (input: ProcessCallContext) => Result<Invocation>
  readonly resolveSession?: (sessionId: string) => unknown | undefined
  readonly verifyPtyMarker?: (marker: string, session: unknown) => boolean
  readonly agentPtyMarker?: string
  readonly requireAdmission?: boolean
  readonly nowMonoMs?: () => number
  readonly defaultTimeoutMs?: number
  readonly ptyTransport?: PtyTransport
  readonly ptcHost?: PtcHost
  readonly resolvePtcInvocation?: (input: { spec: PtcRunSpec; tool: string }) => Result<Invocation>
}

export interface ProcessFence {
  readonly pty: PtyFence
  readonly ptc: PtcFence
  spawnWithFence(original: (spec: ProcessSpec) => unknown, spec: ProcessSpec): unknown
  spawnTerminalWithFence(original: (spec: ProcessSpec) => unknown | Promise<unknown>, spec: ProcessSpec): Promise<unknown>
  wrapShell(target: Record<string, unknown>, key: string): () => void
  wrapPtcRuntime(target: Record<string, unknown>, key: string): () => void
  wrapSubprocess(target: NonNullable<HostServiceBag['subprocess']>): () => void
}

function isAsyncFunction(value: unknown): boolean {
  return typeof value === 'function' && value.constructor.name === 'AsyncFunction'
}

type WrappedMethod = (...args: unknown[]) => unknown
const wrappers = new WeakMap<object, {
  target: object
  key: PropertyKey
  active: boolean
  original: WrappedMethod
  own?: PropertyDescriptor
}>()

function unwind(restores: Array<() => void>) {
  let failed = false
  while (restores.length) {
    try { restores.pop()!() } catch { failed = true }
  }
  if (failed) throw new ExecutionError('process-failed', 'process fence restoration failed')
}

/** Wrap one method preserving `this` and returning a restore callback. */
export function wrapMethod<T extends object, K extends keyof T>(
  target: T,
  key: K,
  wrap: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
): () => void {
  const own = Object.getOwnPropertyDescriptor(target, key)
  const original = target[key]
  if (typeof original !== 'function') throw new Error(`cannot wrap missing function ${String(key)}`)
  const layer = { target, key, active: true, original: original as unknown as WrappedMethod, ...(own && { own }) }
  // Only delegation from a live layer may skip retired predecessors on this method.
  const method = wrap(wrappers.has(original) ? function (this: unknown, ...args) {
    let next = layer.original
    for (;;) {
      const inner = wrappers.get(next)
      if (!inner || inner.active || inner.target !== target || inner.key !== key) return Reflect.apply(next, this, args)
      next = inner.original
    }
  } : layer.original)
  const wrapped = new Proxy(method, {
    apply(fn, receiver, args) {
      if (!layer.active) throw new ExecutionError('stale-authorization', 'the process wrapper was retired')
      return Reflect.apply(fn, receiver, args)
    },
  })
  wrappers.set(wrapped, layer)
  const descriptor: PropertyDescriptor = {
    ...(own === undefined ? { configurable: true, enumerable: false, writable: true } : own),
    value: wrapped,
  }
  Object.defineProperty(target, key, descriptor)
  return () => {
    if (!layer.active) return
    layer.active = false
    if (Object.getOwnPropertyDescriptor(target, key)?.value !== wrapped) return
    // An outer fence can outlive an inner one. Never reinstall a retired layer.
    let prior = own
    while (typeof prior?.value === 'function') {
      const inner = wrappers.get(prior.value)
      if (!inner || inner.active || inner.target !== target || inner.key !== key) break
      prior = inner.own
    }
    if (prior !== undefined) Object.defineProperty(target, key, prior)
    else if (!Reflect.deleteProperty(target, key)) throw new ExecutionError('process-failed', 'cannot remove process wrapper')
  }
}

function policyOf(options: ProcessFenceOptions, spec: ProcessSpec | undefined, session?: unknown): SandboxPolicy {
  if (spec?.sandboxPolicy !== undefined) return spec.sandboxPolicy
  return options.resolvePolicy({
    ...(spec === undefined ? {} : { spec }),
    ...(session === undefined ? {} : { session }),
  })
}

function budgetFor(options: { nowMonoMs?: () => number; defaultTimeoutMs?: number }, spec: ProcessSpec | undefined): Budget {
  if (spec?.budget !== undefined) return spec.budget
  const now = options.nowMonoMs ?? (() => performance.now())
  const timeout = spec?.timeoutMs ?? options.defaultTimeoutMs ?? 30_000
  const controller = new AbortController()
  const source = spec?.signal
  if (source?.aborted === true) controller.abort(source.reason)
  else if (source !== undefined) source.addEventListener('abort', () => controller.abort(source.reason), { once: true })
  return { signal: controller.signal, deadlineMonoMs: now() + timeout }
}

function throwDenial(denial: Denial): never {
  throw new ExecutionError(denial.code, denial.message)
}

function hasConfinedProfile(argv: readonly string[]): boolean {
  return argv.includes('--ro-bind') || (argv.includes('--ro') && argv.includes('--rw'))
    || (argv.includes('--workspace') && argv.includes('--mode'))
    || (argv.includes('-p') && argv.some(argument => argument.includes('(version 1)')))
}

function originalProcessArgv(argv: readonly string[]): readonly string[] {
  if (!hasConfinedProfile(argv)) return argv
  const separator = argv.indexOf('--')
  if (separator < 1 || separator === argv.length - 1) throw new ExecutionError('dialect-unrecognized', 'unrecognized confined terminal argv')
  return argv.slice(separator + 1)
}

function verifyScopeRoots(scope: ExecutionScope): void {
  for (const root of scope.roots) {
    try {
      assertStableRoot(root.path, scope.platform)
    } catch (error) {
      throw new ExecutionError('stale-authorization', `admitted root is no longer valid: ${root.path} (${errorMessage(error)})`)
    }
  }
}

async function prepareFullAccessPrefix(
  options: Pick<ProcessFenceOptions, 'sandbox'>,
  frame: OperationFrame,
  policy: SandboxPolicy,
  signal?: AbortSignal,
): Promise<readonly string[] | undefined> {
  if (policy.mode !== 'danger-full-access') return undefined
  const scope = frame.scope
  if (scope.authority === 'unavailable') {
    if (options.sandbox.clampedArgvPrefix === undefined) {
      throw new SandboxUnavailableError(policy.mode, 'cannot clamp an execution while the Authority is unavailable')
    }
    return await options.sandbox.clampedArgvPrefix(policy, scope.deniedRoots, scope.primaryRoot, signal)
  }
  if (scope.deniedRoots.length === 0) return undefined
  return await options.sandbox.restrictedArgvPrefix(policy, scope.deniedRoots, signal, scope.protectedHome)
}

function defaultVerifyPtyMarker(marker: string, session: unknown): boolean {
  if (session === null || typeof session !== 'object') return false
  const record = session as { id?: unknown; sessionId?: unknown }
  const sessionId = typeof record.id === 'string' ? record.id : record.sessionId
  return typeof sessionId === 'string' && sessionId.length > 0 && marker === sessionId
}

function ptyIdOf(result: unknown): string | undefined {
  if (result === null || typeof result !== 'object') return undefined
  const record = result as { id?: unknown; terminalId?: unknown; ptyId?: unknown; pid?: unknown }
  if (typeof record.id === 'string' && record.id.length > 0) return record.id
  if (typeof record.terminalId === 'string' && record.terminalId.length > 0) return record.terminalId
  if (typeof record.ptyId === 'string' && record.ptyId.length > 0) return record.ptyId
  if (typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0) return `pid:${record.pid}`
  return undefined
}

function createPtyFence(options: ProcessFenceOptions): { fence: PtyFence; open: (input: {
  id: string
  sessionId: string | undefined
  ptySessionId: string
  session: unknown
  invocation: Invocation
  admission: Admission
  scope: ExecutionScope
  handle: unknown
  result: unknown
}) => void } {
  const records = new Map<string, PtyRecord>()
  const resultIds = new WeakMap<object, string>()

  const detach = (record: PtyRecord) => {
    if (records.get(record.id) !== record) return
    record.exited = true
    records.delete(record.id)
    const handle = record.handle
    if (handle !== null && typeof handle === 'object' && resultIds.get(handle) === record.id) resultIds.delete(handle)
  }

  const ensureRecord = (id: string): PtyRecord => {
    const record = records.get(id)
    if (record === undefined) throw new ExecutionError('pty-gone', `no live terminal matches ${id}`)
    if (record.exited) {
      detach(record)
      throw new ExecutionError('pty-gone', `terminal ${id} has exited`)
    }
    return record
  }

  const sessionStillLive = (record: PtyRecord): boolean => {
    if (options.resolveSession === undefined || record.sessionId === undefined) return true
    const current = options.resolveSession(record.sessionId)
    return current !== undefined && (record.session === undefined || current === record.session)
  }

  const open = (input: {
    id: string
    sessionId: string | undefined
    ptySessionId: string
    session: unknown
    invocation: Invocation
    admission: Admission
    scope: ExecutionScope
    handle: unknown
    result: unknown
  }): void => {
    const live = [...records.values()].filter(record => !record.exited)
    const conflicting = live.find(record => record.id === input.id
      && (record.sessionId !== input.sessionId || record.session !== input.session))
    if (conflicting !== undefined) {
      throw new ExecutionError('pty-reused', `terminal id ${input.id} is already attached to another session`)
    }
    const existing = live.find(record => record.id === input.id)
    if (existing !== undefined) {
      throw new ExecutionError('pty-reused', `terminal id ${input.id} is already attached`)
    }
    const record: PtyRecord = {
      id: input.id,
      sessionId: input.sessionId,
      ptySessionId: input.ptySessionId,
      session: input.session,
      invocation: input.invocation,
      admission: input.admission,
      scope: input.scope,
      handle: input.handle,
      openedAtMonoMs: options.nowMonoMs?.() ?? performance.now(),
      exited: false,
    }
    records.set(input.id, record)
    if (input.result !== null && typeof input.result === 'object') {
      const handle = input.result
      resultIds.set(handle, input.id)
      const done = (handle as { done?: Promise<unknown> }).done
      if (done !== undefined && typeof done.then === 'function') {
        const exited = () => detach(record)
        void done.then(exited, exited)
      }
    }
  }

  const fence: PtyFence = {
    async send(id, data, sendOptions = {}) {
      const record = ensureRecord(id)
      if (!sessionStillLive(record)) {
        detach(record)
        throw new ExecutionError('pty-gone', `terminal ${id} lost its owning Session`)
      }
      if (sendOptions.sessionId !== undefined && sendOptions.sessionId !== record.sessionId) {
        throw new ExecutionError('pty-owner-mismatch', `terminal ${id} belongs to another Session`)
      }
      if (sendOptions.signal?.aborted === true) throw new ExecutionError('cancelled', 'the terminal input was cancelled')
      try {
        if (options.ptyTransport !== undefined) {
          return await options.ptyTransport.send(record.handle, data, sendOptions.signal === undefined ? {} : { signal: sendOptions.signal })
        }
        const handle = record.handle as { write?: (value: string | Uint8Array) => unknown } | null | undefined
        if (handle === null || handle === undefined || typeof handle.write !== 'function') {
          throw new ExecutionError('pty-gone', `terminal ${id} has no writable handle`)
        }
        return await handle.write(data)
      } catch (error) {
        if (error instanceof ExecutionError) throw error
        throw new ExecutionError('pty-send-failed', errorMessage(error))
      }
    },
    async close(id) {
      const record = records.get(id)
      if (record === undefined) return
      detach(record)
      await options.ptyTransport?.close?.(record.handle)
    },
    markExited(id) {
      const record = records.get(id)
      if (record === undefined) return
      detach(record)
    },
    get: id => records.get(id),
    list: () => [...records.values()],
    idFor: result => (result !== null && typeof result === 'object' ? resultIds.get(result) : undefined),
  }
  return { fence, open }
}

function launchBound(scope: ExecutionScope, invocation: Invocation, admission: Admission): PtcLaunchBound {
  return structuredClone({
    origin: invocation.origin,
    env: invocation.env,
    stamps: admission.stamps,
    policy: invocation.policy,
    limits: invocation.limits,
    tool: invocation.tool,
    tempRoots: [...(scope.tempRoots ?? [])].sort(),
    key: scope.key,
    primaryRoot: scope.primaryRoot,
    sessionMode: scope.sessionMode,
    mode: scope.mode,
    writableRoots: [...scope.writableRoots].sort(),
    deniedRoots: [...scope.deniedRoots].sort(),
    roots: scope.roots.map(root => ({ id: root.id, path: root.path, access: root.access })).sort((left, right) => left.path.localeCompare(right.path)),
    ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
    platform: scope.platform,
    ...(invocation.approval === undefined ? {} : { approval: invocation.approval }),
  })
}

interface InternalPtcFence extends PtcFence {
  run(spec: PtcRunSpec, run?: PtcHost['run'], current?: () => boolean): Promise<Result<unknown>>
}

function buildPtcFence(options: PtcFenceOptions): InternalPtcFence {
  const host = options.host
  const runtime = host.runtime
  const bindings = new Map<object, PtcRecord>()
  // Reserve before resolution/admission, including the first run, when there
  // is no launch bound yet. A denied admission must leave no cached worker.
  const admitting = new Set<object>()
  const binding = (externalOwner: object): PtcBinding | undefined => {
    const record = bindings.get(externalOwner)
    if (admitting.has(externalOwner)) return { externalOwner, pending: 1, uncertain: record?.uncertain ?? false }
    return record && bindingView(record)
  }
  const now = options.nowMonoMs ?? (() => performance.now())

  const runWithin = async (
    view: OperationView,
    spec: PtcRunSpec,
    externalOwner: object | undefined,
    runImpl: PtcHost['run'],
  ): Promise<Result<unknown>> => {
    if (host.runtime !== runtime || spec.stateOwner !== externalOwner) {
      return fail('ptc-rebind-required', 'PTC runtime or owner changed during admission')
    }
    if (externalOwner === undefined) {
      const result = await runImpl(spec, undefined, {
        invocation: view.invocation,
        admission: view.admission,
        scope: view.scope,
        operation: view.handle,
      })
      return ok(result)
    }
    if (view.invocation.approval !== undefined || view.scope.escalation !== undefined) {
      return fail('ptc-rebind-required', 'a persistent PTC environment cannot be launched under a one-shot approval')
    }
    if (host.supportsPrivateOwnerIsolation !== true || typeof host.release !== 'function') {
      return fail('variant-unsupported', 'persistent PTC requires a runtime that accepts a private internal owner object')
    }
    const existing = bindings.get(externalOwner)
    const bound = launchBound(view.scope, view.invocation, view.admission)
    if (existing !== undefined) {
      if (existing.uncertain) {
        return fail('ptc-rebind-required', 'persistent PTC environment has unknown cached state; release and rebuild it explicitly')
      }
      if (!isDeepStrictEqual(existing.bound, bound)) {
        return fail('ptc-rebind-required', 'the new run exceeds or narrows the persistent PTC launch bound; release and rebuild explicitly')
      }
      existing.pending += 1
      try {
        const result = await runImpl({ ...spec, stateOwner: existing.internalOwner }, existing.internalOwner, {
          invocation: view.invocation,
          admission: view.admission,
          scope: view.scope,
          operation: view.handle,
        })
        return ok(result)
      } catch (error) {
        existing.uncertain = true
        throw error
      } finally {
        existing.pending -= 1
      }
    }
    const internalOwner = {}
    const record: PtcRecord = {
      runtime: host.runtime,
      externalOwner,
      internalOwner,
      bound,
      pending: 1,
      uncertain: false,
      stateLostSent: false,
    }
    bindings.set(externalOwner, record)
    try {
      const result = await runImpl({ ...spec, stateOwner: internalOwner }, internalOwner, {
        invocation: view.invocation,
        admission: view.admission,
        scope: view.scope,
        operation: view.handle,
      })
      return ok(result)
    } catch (error) {
      record.uncertain = true
      throw error
    } finally {
      record.pending -= 1
    }
  }

  return {
    async run(spec, runOverride, current) {
      const owner = spec.stateOwner
      if (owner !== undefined) {
        if (!owner || typeof owner !== 'object' || binding(owner)?.pending) {
          return fail('ptc-rebind-required', 'persistent PTC requires an idle state owner')
        }
        admitting.add(owner)
      }
      try {
        const tool = typeof spec.tool === 'string' && spec.tool.length > 0 ? spec.tool : 'run_code'
        const prepared = options.resolveInvocation({ spec, tool })
        if (!prepared.ok) return prepared
        const budget: Budget = spec.budget ?? {
          signal: spec.signal ?? new AbortController().signal,
          deadlineMonoMs: now() + (spec.timeoutMs ?? 300_000),
        }
        return await options.enforcement.withOperation(prepared.value, budget, async context => {
          const view = options.enforcement.assertActive(context)
          const stopped = budgetFailure(budget, now)
          if (stopped) return fail(stopped.code, stopped.message)
          if (current && !current()) return fail('stale-authorization', 'the PTC wrapper was retired')
          return await runWithin(view, spec, owner, runOverride ?? host.run)
        })
      } finally {
        if (owner !== undefined) admitting.delete(owner)
      }
    },
    async release(externalOwner) {
      if (host.runtime !== runtime || admitting.has(externalOwner)) {
        return fail('ptc-rebind-required', 'PTC runtime changed or a run is in flight')
      }
      const record = bindings.get(externalOwner)
      if (record === undefined) return fail('ptc-owner-mismatch', 'no persistent PTC environment is bound to this stateOwner')
      if (record.pending > 0) {
        return fail('ptc-rebind-required', 'cannot release a persistent PTC environment while a run is still in flight')
      }
      if (host.release === undefined) return fail('ptc-release-failed', 'runtime release is unavailable')
      record.pending += 1
      try {
        await host.release(record.internalOwner)
      } catch (error) {
        record.uncertain = true
        record.pending -= 1
        return fail('ptc-release-failed', errorMessage(error))
      }
      try {
        if (!record.stateLostSent && host.stateLost !== undefined) {
          record.stateLostSent = true
          try {
            await host.stateLost(externalOwner)
            return ok({ released: true, stateLost: true })
          } catch {
            return ok({ released: true, stateLost: false })
          }
        }
        return ok({ released: true })
      } finally {
        bindings.delete(externalOwner)
      }
    },
    binding,
    list: () => [...new Set([...bindings.keys(), ...admitting])].map(owner => binding(owner)!),
  }
}

export function createPtcFence(options: PtcFenceOptions): PtcFence {
  return buildPtcFence(options)
}

function frozenPtcPlaceholder(): InternalPtcFence {
  return {
    async run() { return fail('invalid-composition', 'PTC host is not attached') },
    async release() { return fail('ptc-owner-mismatch', 'PTC host is not attached') },
    binding() { return undefined },
    list() { return [] },
  }
}

export function createProcessFence(options: ProcessFenceOptions): ProcessFence {
  const marker = options.agentPtyMarker ?? 'DSH_PTY_SESSION_ID'
  const now = clockOf(options)
  const requireAdmission = options.requireAdmission !== false
  const { fence: pty, open: openPty } = createPtyFence(options)
  const ptc = options.ptcHost === undefined
    ? frozenPtcPlaceholder()
    : buildPtcFence({
        enforcement: options.enforcement,
        host: options.ptcHost,
        resolveInvocation: options.resolvePtcInvocation ?? (input => options.resolveInvocation({
          entry: 'ptcRuntime.run',
          kind: 'ptc',
          spec: input.spec as ProcessSpec,
          policy: options.resolvePolicy({}),
        })),
        ...(options.nowMonoMs === undefined ? {} : { nowMonoMs: options.nowMonoMs }),
      })

  const spawnWithFence = (original: (spec: ProcessSpec) => unknown, spec: ProcessSpec): unknown => {
    const frame = currentFrame()
    if (frame !== undefined && requireAdmission) verifyScopeRoots(frame.scope)
    if (frame === undefined && requireAdmission && hasConfinedProfile(spec.argv ?? [])) {
      throw new ExecutionError('not-admitted', 'a confined spawn requires a live operation admission')
    }
    if (frame === undefined) return original(spec)
    if (spec.argv === undefined) return original(spec)
    let argv: readonly string[] = spec.argv
    if (frame.denyPrefix !== undefined && frame.denyPrefix.length > 0) {
      const prefix = frame.denyPrefix
      if (hasConfinedProfile(argv)) {
        const matches = argv.length > prefix.length && prefix.every((segment, index) => argv[index] === segment)
        if (!matches) {
          throw new ExecutionError('stale-authorization', "a confined spawn inside this operation must carry this operation's own profile")
        }
      } else {
        argv = [...prefix, ...argv]
      }
    }
    if (requireAdmission && (frame.denyPrefix !== undefined || hasConfinedProfile(argv)) && !framePermitsProfile(argv)) {
      throw new ExecutionError('not-admitted', 'a confined spawn requires a profile minted inside this live admission')
    }
    return original(argv === spec.argv ? spec : { ...spec, argv })
  }

  const spawnTerminalWithFence = async (
    original: (spec: ProcessSpec) => unknown | Promise<unknown>,
    spec: ProcessSpec,
  ): Promise<unknown> => {
    const ptySessionId = spec.env?.[marker]
    // A terminal without the agent marker is the user's own terminal: pass
    // through untouched in every mode, without admission or attribution.
    if (ptySessionId === undefined || ptySessionId === '') return await original(spec)
    const sessionId = spec.env?.DSH_SESSION_ID
    const session = sessionId === undefined || sessionId === '' || options.resolveSession === undefined
      ? undefined
      : options.resolveSession(sessionId)
    if (session === undefined) {
      throw new ExecutionError('session-stale', `agent terminal marker does not resolve to a live session (${JSON.stringify(sessionId ?? ptySessionId)})`)
    }
    const verify = options.verifyPtyMarker ?? defaultVerifyPtyMarker
    if (!verify(ptySessionId, session)) {
      throw new ExecutionError('session-stale', 'agent terminal marker does not match the live session')
    }
    const policy = policyOf(options, spec, session)
    const prepared = options.resolveInvocation({
      entry: 'spawnTerminal',
      kind: 'pty',
      spec,
      policy,
      ...(sessionId === undefined ? {} : { sessionId }),
      ptySessionId,
      session,
    })
    if (!prepared.ok) throwDenial(prepared.error)
    const budget = budgetFor(options, spec)
    const result = await options.enforcement.withOperation(prepared.value, budget, async context => {
      const view = options.enforcement.assertActive(context)
      verifyScopeRoots(view.scope)
      const command = originalProcessArgv(spec.argv ?? [])
      let nextArgv: readonly string[]
      if (policy.mode === 'danger-full-access') {
        const frame = enclosingFrame()
        if (frame === undefined) return fail('not-admitted', 'missing operation frame')
        const prefix = await prepareFullAccessPrefix(options, frame, policy, spec.signal)
        nextArgv = prefix === undefined ? command : [...prefix, ...command]
        if (prefix !== undefined) setDenyPrefix(prefix)
      } else {
        const confined = await options.sandbox.confine(command, policy, spec.signal)
        nextArgv = confined.argv
        if (requireAdmission) rememberProfile(nextArgv, false)
      }
      try {
        if (!sessionId || options.resolveSession?.(sessionId) !== session || spec.env?.DSH_SESSION_ID !== sessionId ||
          spec.env?.[marker] !== ptySessionId || !verify(ptySessionId, session)) {
          return fail('session-stale', 'agent terminal ownership changed before launch')
        }
        const stopped = budgetFailure(budget, now)
        if (stopped) return fail(stopped.code, stopped.message)
        const opened = await original({ ...spec, argv: nextArgv })
        const id = ptyIdOf(opened) ?? randomUUID()
        openPty({
          id,
          sessionId,
          ptySessionId,
          session,
          invocation: view.invocation,
          admission: view.admission,
          scope: view.scope,
          handle: opened,
          result: opened,
        })
        return ok(opened)
      } catch (error) {
        if (error instanceof ExecutionError) return fail(error.code, error.message)
        const code = codeOf(error)
        if (code !== undefined) return fail(code, errorMessage(error))
        return fail('pty-spawn-failed', errorMessage(error))
      }
    })
    if (!result.ok) throwDenial(result.error)
    return result.value
  }

  const wrapShell = (target: Record<string, unknown>, key: string): () => void => {
    const original = target[key]
    if (typeof original !== 'function') return () => undefined
    if (isAsyncFunction(original)) {
      return wrapMethod(target, key, originalFn => async function (this: unknown, ...args: unknown[]) {
        const spec = (args[0] ?? {}) as ProcessSpec
        const policy = policyOf(options, spec)
        const prepared = options.resolveInvocation({ entry: key, kind: 'process', spec, policy })
        if (!prepared.ok) throwDenial(prepared.error)
        const budget = budgetFor(options, spec)
        const result = await options.enforcement.withOperation(prepared.value, budget, async context => {
          const view = options.enforcement.assertActive(context)
          verifyScopeRoots(view.scope)
          try {
            const frame = enclosingFrame()
            if (frame === undefined) return fail('not-admitted', 'missing operation frame')
            const prefix = await prepareFullAccessPrefix(options, frame, policy, spec.signal)
            if (prefix !== undefined) setDenyPrefix(prefix)
            const stopped = budgetFailure(budget, now)
            if (stopped) return fail(stopped.code, stopped.message)
            const value = await originalFn.apply(this, args)
            return ok(value)
          } catch (error) {
            if (error instanceof ExecutionError) return fail(error.code, error.message)
            const code = codeOf(error)
            if (code !== undefined) return fail(code, errorMessage(error))
            return fail('process-failed', errorMessage(error))
          }
        })
        if (!result.ok) throwDenial(result.error)
        return result.value
      })
    }
    return wrapMethod(target, key, originalFn => function (this: unknown, ...args: unknown[]) {
      const frame = currentFrame()
      if (frame === undefined) {
        if (requireAdmission) throw new ExecutionError('not-admitted', 'a synchronous process entry requires a live operation admission')
        return originalFn.apply(this, args)
      }
      if (requireAdmission) verifyScopeRoots(frame.scope)
      return originalFn.apply(this, args)
    })
  }

  const wrapSubprocess = (target: NonNullable<HostServiceBag['subprocess']>): () => void => {
    const undo: Array<() => void> = []
    try {
      undo.push(wrapMethod(target, 'spawn', originalFn => function (this: unknown, ...args: unknown[]) {
        const spec = (args[0] ?? {}) as ProcessSpec
        return spawnWithFence(next => originalFn.call(this, next), spec)
      }))
      if (typeof target.spawnTerminal === 'function') {
        undo.push(wrapMethod(target, 'spawnTerminal', originalFn => async function (this: unknown, ...args: unknown[]) {
          const spec = (args[0] ?? {}) as ProcessSpec
          return await spawnTerminalWithFence(next => originalFn.call(this, next), spec)
        }))
      }
    } catch (error) {
      unwind(undo)
      throw error
    }
    return () => { unwind(undo) }
  }

  const wrapPtcRuntime = (target: Record<string, unknown>, key: string): () => void => {
    if (typeof target[key] !== 'function') return () => undefined
    let active = true
    const undoRun = wrapMethod(target, key, originalFn => async function (this: unknown, ...args: unknown[]) {
      const spec = (args[0] ?? {}) as PtcRunSpec
      if (spec.stateOwner !== undefined && (target !== options.ptcHost?.runtime || this !== target)) {
        throw new ExecutionError('ptc-rebind-required', 'persistent PTC runtime identity changed')
      }
      const result = await ptc.run(spec, async runSpec => await originalFn.call(this, runSpec, ...args.slice(1)), () => active)
      if (!result.ok) throwDenial(result.error)
      return result.value
    })
    const restoreRun = () => {
      active = false
      undoRun()
    }
    try {
      if (target !== options.ptcHost?.runtime || typeof target.release !== 'function') return restoreRun
      const restoreRelease = wrapMethod(target, 'release', original => async function (this: unknown, ...args: unknown[]) {
        const owner = args[0]
        if (!owner || typeof owner !== 'object' || ptc.binding(owner) === undefined) {
          return await original.apply(this, args)
        }
        if (this !== target) throw new ExecutionError('ptc-rebind-required', 'persistent PTC runtime identity changed')
        const result = await ptc.release(owner)
        if (!result.ok) throwDenial(result.error)
      })
      return () => { try { restoreRelease() } finally { restoreRun() } }
    } catch (error) {
      restoreRun()
      throw error
    }
  }

  return {
    pty,
    ptc,
    spawnWithFence,
    spawnTerminalWithFence,
    wrapShell,
    wrapPtcRuntime,
    wrapSubprocess,
  }
}

/* -------------------------------------------------------------------------- */
/* Host service installation                                                 */
/* -------------------------------------------------------------------------- */

export type HostServiceBag = {
  readonly shell?: Record<string, unknown>
  readonly ptcRuntime?: Record<string, unknown>
  readonly subprocess?: {
    spawn(spec: ProcessSpec): unknown
    spawnTerminal?(spec: ProcessSpec): unknown | Promise<unknown>
  }
  readonly sandboxPolicy?: { resolve(input?: { session?: unknown; sessionId?: string }): SandboxPolicy }
  readonly sessions?: { get(id: string): unknown }
  readonly sandbox?: { confine?(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): unknown }
}

export type InstalledProcessFence = {
  readonly fence: ProcessFence
  readonly restore: () => void
}

/** Install wrappers in a stable order and return the reverse cleanup. */
export function installProcessFence(host: HostServiceBag, options: ProcessFenceOptions): InstalledProcessFence {
  const fence = createProcessFence(options)
  const restores: Array<() => void> = []
  try {
    if (host.shell !== undefined) {
      for (const key of ['execute', 'run', 'start']) {
        if (typeof host.shell[key] === 'function') restores.push(fence.wrapShell(host.shell, key))
      }
    }
    if (host.ptcRuntime !== undefined && typeof host.ptcRuntime.run === 'function') {
      restores.push(fence.wrapPtcRuntime(host.ptcRuntime, 'run'))
    }
    if (host.subprocess !== undefined) restores.push(fence.wrapSubprocess(host.subprocess))
  } catch (error) {
    unwind(restores)
    throw error
  }
  return {
    fence,
    restore() {
      unwind(restores)
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Node test Host                                                            */
/* -------------------------------------------------------------------------- */

export type NodeProcessHostOptions = {
  readonly policy?: SandboxPolicy | ((input: { session?: unknown; sessionId?: string }) => SandboxPolicy)
  readonly sessions?: Map<string, unknown> | { get(id: string): unknown }
  readonly defaultTimeoutMs?: number
  readonly maxOutputBytes?: number
}

export interface NodeProcessHost extends HostServiceBag {
  readonly subprocess: {
    spawn(spec: ProcessSpec): ProcessHandle
    spawnTerminal(spec: ProcessSpec): ProcessHandle
  }
  readonly shell: { execute(spec: ProcessSpec): Promise<ProcessOutcome>; run(spec: ProcessSpec): Promise<ProcessOutcome> }
  readonly ptcRuntime: { run(spec: ProcessSpec): Promise<ProcessOutcome> }
  readonly sandboxPolicy: { resolve(input?: { session?: unknown; sessionId?: string }): SandboxPolicy }
  readonly sessions: { get(id: string): unknown }
}

function commandOf(spec: ProcessSpec): string[] {
  if (spec.argv !== undefined) return [...spec.argv]
  if (typeof spec.command === 'string' && spec.command.length > 0) {
    if (Array.isArray(spec.args)) return [spec.command, ...spec.args.map(String)]
    if (process.platform === 'win32') return [process.env.ComSpec ?? 'cmd.exe', '/d', '/s', '/c', spec.command]
    return ['/bin/sh', '-c', spec.command]
  }
  throw new ExecutionError('invalid-ref', 'process spec requires argv or command')
}

function startNodeChild(spec: ProcessSpec, options: NodeProcessHostOptions, terminal: boolean): ProcessHandle {
  if (spec.signal?.aborted === true) {
    return {
      done: Promise.resolve({ exitCode: null, signal: null, stdout: '', stderr: '', cancelled: true }),
      kill: () => undefined,
      ...(terminal ? { write: () => undefined } : {}),
    }
  }
  const argv = commandOf(spec)
  const command = argv[0]!
  const args = argv.slice(1)
  const child = nodeSpawn(command, args, {
    cwd: spec.cwd,
    env: { ...process.env, ...(spec.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
  const limit = options.maxOutputBytes ?? 1024 * 1024
  let stdoutText = ''
  let stderrText = ''
  let cancelled = false
  let timedOut = false
  const append = (current: string, chunk: Buffer): string => {
    if (Buffer.byteLength(current) >= limit) return current
    return (current + chunk.toString('utf8')).slice(0, limit)
  }
  child.stdout?.on('data', chunk => { stdoutText = append(stdoutText, chunk as Buffer) })
  child.stderr?.on('data', chunk => { stderrText = append(stderrText, chunk as Buffer) })
  if (spec.input !== undefined) child.stdin?.end(spec.input)
  const killChild = (): void => {
    try {
      if (process.platform === 'win32') {
        if (child.pid !== undefined) nodeSpawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
      } else if (child.pid !== undefined) {
        process.kill(-child.pid, 'SIGKILL')
      }
    } catch { /* ignore */ }
    try { child.kill('SIGKILL') } catch { /* ignore */ }
  }
  const timeout = setTimeout(() => {
    timedOut = true
    killChild()
  }, spec.timeoutMs ?? options.defaultTimeoutMs ?? 30_000)
  const onAbort = (): void => {
    cancelled = true
    killChild()
  }
  spec.signal?.addEventListener('abort', onAbort, { once: true })
  const { promise: done, resolve } = Promise.withResolvers<ProcessOutcome>()
  let settled = false
  const finish = (outcome: ProcessOutcome): void => {
    if (settled) return
    settled = true
    clearTimeout(timeout)
    spec.signal?.removeEventListener('abort', onAbort)
    resolve({
      ...outcome,
      stdout: stdoutText,
      stderr: stderrText,
      ...(cancelled ? { cancelled: true } : {}),
      ...(timedOut ? { timedOut: true } : {}),
    })
  }
  child.once('error', error => finish({ exitCode: null, signal: null, stdout: '', stderr: error.message }))
  child.once('close', (code, signal) => finish({ exitCode: code, signal: signal ?? null, stdout: '', stderr: '' }))
  const handle: ProcessHandle = {
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    ...(typeof spec.id === 'string' ? { id: spec.id } : {}),
    done,
    kill: () => { killChild() },
    output: () => stdoutText + stderrText,
    ...(terminal ? {
      write: (data: string | Uint8Array) => { child.stdin?.write(data) },
      collected: {
        stdout: { readFrom: () => ({ text: stdoutText }) },
        stderr: { readFrom: () => ({ text: stderrText }) },
      },
    } : {}),
  }
  return handle
}

export function createNodeProcessHost(options: NodeProcessHostOptions = {}): NodeProcessHost {
  const fixedPolicy = typeof options.policy === 'function' ? undefined : options.policy
  const policyResolver = typeof options.policy === 'function'
    ? options.policy
    : () => fixedPolicy ?? { mode: 'workspace-write', workspaceRoot: process.cwd() }
  const sessionMap = options.sessions
  const sessions = sessionMap !== undefined && typeof sessionMap.get === 'function'
    ? { get: (id: string) => sessionMap.get(id) }
    : { get: () => undefined }
  const subprocess = {
    spawn: (spec: ProcessSpec) => startNodeChild(spec, options, false),
    spawnTerminal: (spec: ProcessSpec) => startNodeChild(spec, options, true),
  }
  const run = async (spec: ProcessSpec): Promise<ProcessOutcome> => await subprocess.spawn(spec).done
  return {
    subprocess,
    shell: { execute: run, run },
    ptcRuntime: { run },
    sandboxPolicy: {
      resolve: (input?: { session?: unknown; sessionId?: string }) => policyResolver({
        ...(input?.session === undefined ? {} : { session: input.session }),
        ...(input?.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      }),
    },
    sessions,
  }
}

export function isConfinedArgv(argv: readonly string[]): boolean {
  return hasConfinedProfile(argv)
}

export { activeFrameFor }
