/**
 * S6-5C Worktree feature workflow.
 *
 * Discovery and cleanup run entirely through injected ports: the FeatureGate
 * authorizes the live session/scope, the Git inventory proves candidates, the
 * Registry command port is the sole write path, and the per-workspace sidecar
 * stores only reminder choices and cleanup tracking. This module is universal
 * (no `node:*`, no subprocess, no other feature entry) and never starts Git.
 */

import {
  effectiveAccess,
  type Access,
  type Hash,
  type Id,
  type Mode,
  type SessionMode,
} from '@dsh-plugin-multi-root-workspace/domain'
import type { Budget, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  checkBudget,
  defaultNewId,
  defaultNowMonoMs,
  defaultNowMs,
  defaultScheduler,
  digestValue,
  isHashText,
  isNonEmptyText,
  isRecord,
  sameOrigin,
  type FeatureAdmissionRequest,
  type FeatureGate,
  type FeatureGateContext,
  type FeatureScheduler,
  type FeatureScope,
} from './internal/contracts.ts'
import { sameScopeIdentity } from './internal/context-shared.ts'
import {
  WORKTREE_ERROR_CODES,
  WORKTREE_RISK_DISCLOSURES,
  parseWorktreeRequest,
  worktreeEndpointErrorCode,
  type WorktreeAccessEntry,
  type WorktreeCandidate,
  type WorktreeCandidateKind,
  type WorktreeCleanupAnswer,
  type WorktreeCleanupEntry,
  type WorktreeCleanupPlan,
  type WorktreeCleanupRequest,
  type WorktreeCleanupSkipped,
  type WorktreeConfirmation,
  type WorktreeConfirmationRow,
  type WorktreeListRequest,
  type WorktreePrompt,
  type WorktreePromptRequest,
  type WorktreePromptResolveRequest,
  type WorktreePromptWaitRequest,
  type WorktreeRequest,
  type WorktreeRequestAction,
  type WorktreeResolveAnswer,
  type WorktreeResolved,
  type WorktreeResponse,
  type WorktreeSkipped,
  type WorktreeSnoozeChoice,
  type WorktreeView,
  type WorktreeWaitResult,
  type WorktreeAwaitableResult,
} from './internal/worktrees-contract.ts'
import {
  MAX_IGNORED_WORKTREE_KEYS,
  MAX_SNOOZED_WORKTREE_KEYS,
  boundTrackedRecords,
  type WorktreeSidecarState,
  type WorktreeSidecarStore,
  type WorktreeTrackedRecord,
} from './internal/worktrees-sidecar.ts'

export * from './internal/worktrees-contract.ts'
export * from './internal/worktrees-sidecar.ts'

/** One current member returned by the Registry command port. */
export type WorktreeRegistryMember = Readonly<{
  id: Id
  path: string
  access: Access
  addedAt?: string
  incarnation?: Id
}>

export type WorktreeAddNewInput = Readonly<{
  path: string
  access: Access
  proof: Hash
}>

export type WorktreeAddNewResult = Readonly<{
  status: 'added' | 'prompt-stale' | 'not-eligible'
  memberId?: Id
  rootAddedAt?: string
  reason?: string
}>

export type WorktreeRemoveExpected = Readonly<{
  path: string
  rootAddedAt: string
  proof: Hash
}>

export type WorktreeRemoveResult = Readonly<{
  status: 'removed' | 'not-eligible'
  reason?: string
}>

/** The identity expectation passed to cleanup's missing-path confirmation. */
export type WorktreeCleanupIdentity = Readonly<{
  memberId: Id
  rootAddedAt: string
  proof: Hash
}>

export type WorktreeRecheckResult = 'same' | 'stale' | 'missing'

/** Read-only Git metadata inventory port. It never runs Git itself. */
export interface WorktreeInventoryPort {
  discover(primaryRoot: string, budget: Budget): WorktreeAwaitableResult<readonly WorktreeCandidate[]>
  recheck(primaryRoot: string, candidate: WorktreeCandidate, budget: Budget): WorktreeAwaitableResult<WorktreeRecheckResult>
  confirmMissing(path: string, expectedIdentity: WorktreeCleanupIdentity, budget: Budget): WorktreeAwaitableResult<boolean>
}

/** The Registry command queue port; writes are serialized by its owner. */
export interface WorktreeRegistryPort {
  list(origin: OriginRef, budget: Budget): WorktreeAwaitableResult<readonly WorktreeRegistryMember[]>
  addNew(origin: OriginRef, candidate: WorktreeAddNewInput, budget: Budget): WorktreeAwaitableResult<WorktreeAddNewResult>
  removeTracked(
    origin: OriginRef,
    memberId: Id,
    expected: WorktreeRemoveExpected,
    budget: Budget,
  ): WorktreeAwaitableResult<WorktreeRemoveResult>
  refresh?(origin: OriginRef, budget: Budget): WorktreeAwaitableResult<readonly WorktreeRegistryMember[]>
}

/** Settings provider: only a literal boolean `true` enables the feature. */
export type WorktreeSettingsSource = Readonly<{
  enabled(): unknown
  subscribe?(listener: () => void): (() => void) | void
}>

export type WorktreeClock = Readonly<{ nowMs(): number }>

export type WorktreeFeatureOptions = Readonly<{
  gate?: FeatureGate
  inventory?: WorktreeInventoryPort
  registry?: WorktreeRegistryPort
  sidecar?: WorktreeSidecarStore
  settings?: WorktreeSettingsSource
  clock?: WorktreeClock
  scheduler?: FeatureScheduler
  newId?: () => string
  waitTimeoutMs?: number
}>

export type WorktreeActivationInput = Readonly<{
  origin: OriginRef
  sessionId: Id
  sessionEpoch: Id
  effectiveCwd: string
  mode: Mode
  sessionMode: SessionMode
  budget: Budget
  fresh?: boolean
}>

export type WorktreeContextInput = Readonly<{
  origin: OriginRef
  sessionId: Id
  sessionEpoch?: Id
  effectiveCwd?: string
  mode?: Mode
  sessionMode?: SessionMode
  budget?: Budget
}>

export type WorktreePromptInput = WorktreeContextInput & Readonly<{ fresh?: boolean }>

export type WorktreeOpenConfirmationInput = WorktreeContextInput & Readonly<{ promptIds?: readonly string[] }>

export type WorktreeWaitInput = WorktreeContextInput & Readonly<{
  seenViewRevision?: string
  timeoutMs?: number
}>

export type WorktreeResolveInput = WorktreeContextInput & Readonly<{
  promptIds: readonly string[]
  action: WorktreeRequestAction
  access?: Access
  accesses?: readonly WorktreeAccessEntry[]
  dontRemind?: boolean
  snooze?: WorktreeSnoozeChoice
  seenViewRevision?: string
}>

export type WorktreeCleanupInput = WorktreeContextInput & Readonly<{ rootIds: readonly string[] }>

export interface WorktreeFeature {
  activate(input: WorktreeActivationInput): Promise<Result<WorktreeView>>
  list(input: WorktreeContextInput): Promise<Result<WorktreeView>>
  notify(input: WorktreeContextInput): Promise<Result<WorktreeView>>
  prompt(input: WorktreePromptInput): Promise<Result<WorktreeView>>
  openConfirmation(input: WorktreeOpenConfirmationInput): Promise<Result<WorktreeConfirmation>>
  waitForPrompt(input: WorktreeWaitInput): Promise<Result<WorktreeWaitResult>>
  resolve(input: WorktreeResolveInput): Promise<Result<WorktreeResolveAnswer>>
  cleanupPlan(input: WorktreeContextInput): Promise<Result<WorktreeCleanupPlan>>
  cleanup(input: WorktreeCleanupInput): Promise<Result<WorktreeCleanupAnswer>>
  disconnect(origin: OriginRef): void
  syncSettings(): boolean
  isEnabled(): boolean
  dispose(): Promise<void>
}

type PreparedSession = Readonly<{
  scope: FeatureScope
  budget: Budget
  mode: Mode
  sessionMode: SessionMode
  effectiveCwd: string
  primaryKey: string
  primaryRoot: string
  generation: number
}>

type ProviderNeeds = Readonly<{
  inventory?: boolean
  registry?: boolean
  sidecar?: boolean
}>

type PromptRecord = Readonly<{
  id: string
  candidate: WorktreeCandidate
  createdAt: number
}>

type ActivationState = {
  key: string
  primaryRoot: string
  origin: OriginRef
  sessionId: Id
  sessionEpoch: Id
  effectiveCwd: string
  mode: Mode
  sessionMode: SessionMode
  status: 'active' | 'inactive' | 'lost'
  freshConsumed: boolean
  candidates: readonly WorktreeCandidate[]
  prompts: Map<string, PromptRecord>
}

type Waiter = {
  key: string
  origin: OriginRef
  sessionId: Id
  sessionEpoch: Id
  mode: Mode
  sessionMode: SessionMode
  scope: FeatureScope
  seenViewRevision?: string
  done: boolean
  timer?: unknown
  removeAbort?: (() => void) | undefined
  finish(result: Result<WorktreeWaitResult>): void
}

function isAccessValue(value: unknown): value is Access {
  return value === 'inherit' || value === 'read-only' || value === 'read-write'
}

function isModeValue(value: unknown): value is Mode {
  return value === 'native' || value === 'enhanced'
}

function isSessionModeValue(value: unknown): value is SessionMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
}

function candidateEligible(kind: WorktreeCandidateKind, sessionMode: SessionMode): boolean {
  if (sessionMode === 'danger-full-access') return false
  if (sessionMode === 'read-only') return kind === 'B'
  return kind === 'A' || kind === 'B'
}

function isValidCandidate(value: unknown): value is WorktreeCandidate {
  if (!isRecord(value)) return false
  if (!isNonEmptyText(value.id) || !isNonEmptyText(value.path) || !isNonEmptyText(value.canonicalPath)) return false
  if (value.kind !== 'A' && value.kind !== 'B') return false
  if (!isHashText(value.proof) || !isNonEmptyText(value.common)) return false
  if (!isAccessValue(value.access) || typeof value.ambiguousPath !== 'boolean') return false
  if (value.ambiguousLabel !== undefined && !isNonEmptyText(value.ambiguousLabel)) return false
  if (value.branch !== undefined && !isNonEmptyText(value.branch)) return false
  return true
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : 'the worktree operation failed'
}

function isBudgetFailure(code: string): boolean {
  return code === 'cancelled' || code === 'timeout'
    || code === WORKTREE_ERROR_CODES.cancelled || code === WORKTREE_ERROR_CODES.timeout
}

function mapBudgetFailure(code: string, message: string): Result<never> {
  if (code === 'timeout' || code === WORKTREE_ERROR_CODES.timeout) {
    return fail(WORKTREE_ERROR_CODES.timeout, message)
  }
  return fail(WORKTREE_ERROR_CODES.cancelled, message)
}

function sameWorktreeScope(left: FeatureScope, right: FeatureScope): boolean {
  return sameOrigin(left.origin, right.origin)
    && sameScopeIdentity(left, right)
    && left.mode === right.mode
    && left.sessionMode === right.sessionMode
    && left.authority === right.authority
}

function sameWorktreeContinuity(left: FeatureScope, right: FeatureScope): boolean {
  return sameOrigin(left.origin, right.origin)
    && left.session === right.session
    && left.sessionEpoch === right.sessionEpoch
    && left.hostRun === right.hostRun
    && left.primaryRoot === right.primaryRoot
    && left.mode === right.mode
    && left.sessionMode === right.sessionMode
    && left.authority === right.authority
}

function defaultBudget(): Budget {
  return { signal: new AbortController().signal, deadlineMonoMs: defaultNowMonoMs() + 30_000 }
}

function appendBounded(existing: readonly string[] | undefined, additions: readonly string[], max: number): readonly string[] {
  const incoming = new Set(additions)
  const merged = [...(existing ?? []).filter(item => !incoming.has(item)), ...additions]
  return merged.length <= max ? merged : merged.slice(merged.length - max)
}

const worktreeEpochs = new WeakMap<WorktreeFeature, object>()

/** @internal Private epoch for the supervised distribution discovery port. */
export function worktreeEpoch(feature: WorktreeFeature): object | undefined {
  return worktreeEpochs.get(feature)
}

class WorktreeFeatureImpl implements WorktreeFeature {
  private readonly options: WorktreeFeatureOptions
  private readonly scheduler: FeatureScheduler
  private readonly activations = new Map<string, ActivationState>()
  private readonly waiters = new Set<Waiter>()
  private readonly mutationQueues = new Map<string, Promise<void>>()
  private enabled: boolean
  private generation = 0
  private disposed = false
  private unsubscribe: (() => void) | undefined = undefined
  private idSequence = 0

  constructor(options: WorktreeFeatureOptions) {
    this.options = options
    this.scheduler = options.scheduler ?? defaultScheduler
    this.enabled = this.readSettingsEnabled()
    if (this.options.settings?.subscribe !== undefined) {
      try {
        const dispose = this.options.settings.subscribe(() => {
          if (!this.disposed) this.syncSettings()
        })
        if (typeof dispose === 'function') this.unsubscribe = dispose
      } catch {
        // An inaccessible settings provider is simply disabled (fail closed).
      }
    }
    worktreeEpochs.set(this, {})
  }

  private readSettingsEnabled(): boolean {
    const settings = this.options.settings
    if (settings === undefined || settings === null || typeof settings.enabled !== 'function') return false
    try {
      return settings.enabled() === true
    } catch {
      return false
    }
  }

  private transitionDisabled(): void {
    this.enabled = false
    this.generation += 1
    worktreeEpochs.set(this, {})
    for (const activation of this.activations.values()) activation.prompts.clear()
    this.activations.clear()
    this.failAllWaitersLost()
  }

  private failAllWaitersLost(): void {
    for (const waiter of [...this.waiters]) {
      waiter.finish(ok({
        status: 'lost',
        viewRevision: this.fallbackRevision(waiter.sessionId, waiter.sessionEpoch),
      }))
    }
  }

  private failWaitersForWorkspace(workspaceKey: string): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.key !== workspaceKey) continue
      waiter.finish(ok({
        status: 'lost',
        viewRevision: this.fallbackRevision(waiter.sessionId, waiter.sessionEpoch),
      }))
    }
  }

  syncSettings(): boolean {
    if (this.disposed) return false
    const next = this.readSettingsEnabled()
    if (!next) {
      if (this.enabled) this.transitionDisabled()
      else this.enabled = false
      return false
    }
    this.enabled = true
    return true
  }

  isEnabled(): boolean {
    return !this.disposed && this.enabled
  }

  private isOperational(generation: number): boolean {
    return !this.disposed && this.enabled && this.generation === generation
  }

  private nowWall(): number {
    const clock = this.options.clock
    try {
      const value = clock?.nowMs() ?? defaultNowMs()
      return Number.isFinite(value) && value >= 0 ? value : defaultNowMs()
    } catch {
      return defaultNowMs()
    }
  }

  private nextPromptId(activation: ActivationState): string {
    const source = this.options.newId ?? defaultNewId
    for (let attempt = 0; attempt < 8; attempt += 1) {
      let candidate: string
      try {
        candidate = source()
      } catch {
        candidate = ''
      }
      if (isNonEmptyText(candidate) && !activation.prompts.has(candidate) && !this.hasPromptId(candidate)) {
        return candidate
      }
      this.idSequence += 1
      const suffix = `${candidate || 'prompt'}-${this.idSequence}`
      if (!activation.prompts.has(suffix) && !this.hasPromptId(suffix)) return suffix
    }
    this.idSequence += 1
    return `worktree-prompt-${this.idSequence}`
  }

  private hasPromptId(id: string): boolean {
    for (const activation of this.activations.values()) {
      if (activation.prompts.has(id)) return true
    }
    return false
  }

  private async callPort<T>(label: string, call: () => WorktreeAwaitableResult<T>): Promise<Result<T>> {
    try {
      return await call()
    } catch (error) {
      return fail(WORKTREE_ERROR_CODES.unavailable, `${label} failed: ${errorMessage(error)}`)
    }
  }

  private checkBudget(budget: Budget): Result<true> {
    const checked = checkBudget(budget, defaultNowMonoMs)
    if (checked.ok) return checked
    if (checked.error.code === 'timeout') return fail(WORKTREE_ERROR_CODES.timeout, checked.error.message)
    return fail(WORKTREE_ERROR_CODES.cancelled, checked.error.message)
  }

  /**
   * Synchronous recheck immediately before an actual mutation (or at the tail
   * of an async admission): settings disable or generation reopen during the
   * awaited span must still stop the write.
   */
  private mutationReady(ready: PreparedSession): Result<true> {
    if (!this.syncSettings() || !this.isOperational(ready.generation)) {
      return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree settings changed before mutation')
    }
    return this.checkBudget(ready.budget)
  }

  private async readSidecar(primaryKey: string): Promise<Result<WorktreeSidecarState>> {
    const store = this.options.sidecar
    if (store === undefined) return fail(WORKTREE_ERROR_CODES.unavailable, 'the worktree sidecar provider is unavailable')
    const result = await this.callPort('worktree sidecar read', () => store.read(primaryKey))
    if (!result.ok) return fail(worktreeEndpointErrorCode(result.error), result.error.message)
    return result
  }

  private async writeSidecar(primaryKey: string, state: WorktreeSidecarState): Promise<Result<true>> {
    const store = this.options.sidecar
    if (store === undefined) return fail(WORKTREE_ERROR_CODES.unavailable, 'the worktree sidecar provider is unavailable')
    const result = await this.callPort('worktree sidecar write', () => store.write(primaryKey, state))
    if (!result.ok) return fail(worktreeEndpointErrorCode(result.error), result.error.message)
    return result
  }

  private requireProviders(needs: ProviderNeeds): Result<true> {
    if (needs.inventory === true && this.options.inventory === undefined) {
      return fail(WORKTREE_ERROR_CODES.unavailable, 'the Git inventory provider is unavailable')
    }
    if (needs.registry === true && this.options.registry === undefined) {
      return fail(WORKTREE_ERROR_CODES.unavailable, 'the Registry command provider is unavailable')
    }
    if (needs.sidecar === true && this.options.sidecar === undefined) {
      return fail(WORKTREE_ERROR_CODES.unavailable, 'the worktree sidecar provider is unavailable')
    }
    return ok(true)
  }

  private mapAdmissionFailure<T>(result: Result<T>): Result<T> {
    if (result.ok) return result
    if (result.error.code === 'session-stale' || result.error.code === WORKTREE_ERROR_CODES.sessionStale) {
      return fail(WORKTREE_ERROR_CODES.sessionStale, result.error.message)
    }
    return fail(WORKTREE_ERROR_CODES.unavailable, `the feature admission gate refused the session: ${result.error.message}`)
  }

  private prepareRequest(
    input: WorktreeContextInput,
    operation: string,
    kind: string,
    needs: ProviderNeeds,
  ): Result<Readonly<{ gate: FeatureGate; budget: Budget; request: FeatureAdmissionRequest }>> {
    if (this.disposed) return fail(WORKTREE_ERROR_CODES.notEnabled, 'the worktree feature is closed')
    if (!this.syncSettings()) {
      return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions are disabled by configuration')
    }
    if (!isNonEmptyText(input.sessionId)) return fail(WORKTREE_ERROR_CODES.badRequest, 'sessionId must be a non-empty string')
    const origin = input.origin
    if (!isRecord(origin)
      || !isNonEmptyText(origin.session)
      || !isNonEmptyText(origin.epoch)
      || !isNonEmptyText(origin.hostRun)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, 'the feature origin is invalid')
    }
    if (origin.session !== input.sessionId) {
      return fail(WORKTREE_ERROR_CODES.sessionStale, 'the feature origin does not match the requested session')
    }
    if (input.sessionEpoch !== undefined && input.sessionEpoch !== origin.epoch) {
      return fail(WORKTREE_ERROR_CODES.sessionStale, 'the session epoch does not match the feature origin')
    }
    if (input.mode !== undefined && !isModeValue(input.mode)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, 'mode must be native or enhanced')
    }
    if (input.sessionMode !== undefined && !isSessionModeValue(input.sessionMode)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, 'sessionMode is invalid')
    }
    const providers = this.requireProviders(needs)
    if (!providers.ok) return providers
    const gate = this.options.gate
    if (gate === undefined) return fail(WORKTREE_ERROR_CODES.unavailable, 'the feature admission gate is unavailable')
    const budget = input.budget ?? defaultBudget()
    const budgetChecked = this.checkBudget(budget)
    if (!budgetChecked.ok) return budgetChecked
    return ok({ gate, budget, request: { origin, operation, kind } })
  }

  private async runGate<T>(
    input: WorktreeContextInput,
    operation: string,
    kind: string,
    needs: ProviderNeeds,
    body: (context: FeatureGateContext, budget: Budget) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    const prepared = this.prepareRequest(input, operation, kind, needs)
    if (!prepared.ok) return prepared
    const { gate, budget, request } = prepared.value
    let entered = false
    let admitted: Result<T>
    try {
      admitted = await gate.run(request, budget, async (context: FeatureGateContext) => {
        entered = true
        return await body(context, budget)
      })
    } catch (error) {
      return fail(WORKTREE_ERROR_CODES.unavailable, `the feature admission gate failed: ${errorMessage(error)}`)
    }
    if (!admitted.ok && !entered) return this.mapAdmissionFailure(admitted)
    return admitted
  }

  private buildPrepared(
    input: WorktreeContextInput,
    scope: FeatureScope,
    budget: Budget,
  ): Result<PreparedSession> {
    if (!sameOrigin(scope.origin, input.origin) || scope.session !== input.sessionId) {
      return fail(WORKTREE_ERROR_CODES.sessionStale, 'the live session no longer matches the verified scope')
    }
    if (input.sessionEpoch !== undefined && scope.sessionEpoch !== input.sessionEpoch) {
      return fail(WORKTREE_ERROR_CODES.sessionStale, 'the verified scope epoch changed')
    }
    if (scope.authority !== 'available') {
      return fail(WORKTREE_ERROR_CODES.unavailable, 'the workspace authority is unavailable')
    }
    if (!isNonEmptyText(scope.primaryRoot) || !isNonEmptyText(scope.key.primarySpelling)) {
      return fail(WORKTREE_ERROR_CODES.unavailable, 'the verified scope has no workspace primary root')
    }
    const mode = input.mode ?? scope.mode
    const sessionMode = input.sessionMode ?? scope.sessionMode
    if (!isModeValue(mode) || !isSessionModeValue(sessionMode)) {
      return fail(WORKTREE_ERROR_CODES.unavailable, 'the live session mode is unavailable')
    }
    const effectiveCwd = input.effectiveCwd ?? scope.effectiveCwd
    if (typeof effectiveCwd !== 'string') return fail(WORKTREE_ERROR_CODES.badRequest, 'effectiveCwd must be a string')
    return ok({
      scope,
      budget,
      mode,
      sessionMode,
      effectiveCwd,
      primaryKey: scope.key.primarySpelling,
      primaryRoot: scope.primaryRoot,
      generation: this.generation,
    })
  }

  private async runAdmitted<T>(
    input: WorktreeContextInput,
    operation: string,
    kind: string,
    needs: ProviderNeeds,
    body: (prepared: PreparedSession) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    return await this.runGate(input, operation, kind, needs, async (context, budget) => {
      const prepared = this.buildPrepared(input, context.scope, budget)
      if (!prepared.ok) return prepared
      return await body(prepared.value)
    })
  }

  private prepareAdmitted(
    input: WorktreeContextInput,
    operation: string,
    kind: string,
    needs: ProviderNeeds,
  ): Promise<Result<PreparedSession>> {
    const prepared = this.prepareRequest(input, operation, kind, needs)
    if (!prepared.ok) return Promise.resolve(prepared)
    const { gate, budget, request } = prepared.value
    let entered = false
    return gate.run(request, budget, async (context: FeatureGateContext) => {
      entered = true
      return this.buildPrepared(input, context.scope, budget)
    }).then(
      admitted => admitted.ok || entered ? admitted : this.mapAdmissionFailure(admitted),
      error => fail(WORKTREE_ERROR_CODES.unavailable, `the feature admission gate failed: ${errorMessage(error)}`),
    )
  }

  private async revalidate(
    prepared: PreparedSession,
    operation: string,
    kind: string,
    options: Readonly<{ requireSameRoots?: boolean }> = {},
  ): Promise<Result<FeatureScope>> {
    if (this.disposed) return fail(WORKTREE_ERROR_CODES.notEnabled, 'the worktree feature is closed')
    if (!this.syncSettings()) {
      return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions are disabled by configuration')
    }
    const gate = this.options.gate
    if (gate === undefined) return fail(WORKTREE_ERROR_CODES.unavailable, 'the feature admission gate is unavailable')
    if (!this.isOperational(prepared.generation)) {
      return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions were disabled before this operation ran')
    }
    const budgetChecked = this.checkBudget(prepared.budget)
    if (!budgetChecked.ok) return budgetChecked
    const request: FeatureAdmissionRequest = { origin: prepared.scope.origin, operation, kind }
    let entered = false
    const result = await this.callPort('feature gate revalidation', () =>
      gate.run(request, prepared.budget, async (context: FeatureGateContext) => {
        entered = true
        if (!this.isOperational(prepared.generation)) {
          return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions were disabled before this operation ran')
        }
        const live = context.scope
        if (live.authority !== 'available' || live.authority !== prepared.scope.authority) {
          return fail(WORKTREE_ERROR_CODES.unavailable, 'the workspace authority is unavailable')
        }
        if (live.mode !== prepared.scope.mode || live.sessionMode !== prepared.scope.sessionMode) {
          return fail(WORKTREE_ERROR_CODES.sessionStale, 'the live session mode changed before the worktree operation could continue')
        }
        if (options.requireSameRoots === false) {
          if (!sameWorktreeContinuity(prepared.scope, live)) {
            return fail(WORKTREE_ERROR_CODES.sessionStale, 'the live session changed before the worktree operation could continue')
          }
        } else if (!sameWorktreeScope(prepared.scope, live)) {
          return fail(WORKTREE_ERROR_CODES.sessionStale, 'the workspace scope changed before the worktree operation could continue')
        }
        return ok(live)
      }))
    if (!result.ok && !entered) return this.mapAdmissionFailure(result)
    if (!result.ok) return result
    const afterAdmission = this.mutationReady(prepared)
    if (!afterAdmission.ok) return afterAdmission
    return result
  }

  private matchingActivation(prepared: PreparedSession): ActivationState | undefined {
    const activation = this.activations.get(prepared.primaryKey)
    if (activation === undefined) return undefined
    if (activation.sessionId !== prepared.scope.session) return undefined
    if (!sameOrigin(activation.origin, prepared.scope.origin)) return undefined
    if (activation.sessionEpoch !== prepared.scope.sessionEpoch) return undefined
    return activation
  }

  private activationMatchesInput(
    activation: ActivationState | undefined,
    origin: OriginRef,
    sessionId: Id,
    sessionEpoch: Id,
  ): activation is ActivationState {
    return activation !== undefined
      && activation.sessionId === sessionId
      && activation.sessionEpoch === sessionEpoch
      && sameOrigin(activation.origin, origin)
  }

  private async createPromptsForActivation(
    activation: ActivationState,
    prepared: PreparedSession,
  ): Promise<Result<{ readonly created: boolean }>> {
    if (activation.status !== 'active') {
      activation.freshConsumed = true
      activation.prompts.clear()
      return ok({ created: false })
    }
    const sidecar = await this.readSidecar(prepared.primaryKey)
    if (!sidecar.ok) return sidecar
    const revalidated = await this.revalidate(prepared, 'worktree.activate.prompts', 'read')
    if (!revalidated.ok) return revalidated
    const state = sidecar.value
    const now = this.nowWall()
    activation.prompts.clear()
    if (state.snoozedUntil !== undefined && now < state.snoozedUntil) {
      activation.freshConsumed = true
      return ok({ created: false })
    }
    const ignored = new Set(state.ignoredKeys ?? [])
    const snoozedKeys = new Set(state.snoozedKeys ?? [])
    for (const candidate of activation.candidates) {
      if (!candidateEligible(candidate.kind, prepared.sessionMode)) continue
      if (ignored.has(candidate.id) || snoozedKeys.has(candidate.id)) continue
      const id = this.nextPromptId(activation)
      activation.prompts.set(id, { id, candidate, createdAt: now })
    }
    activation.freshConsumed = true
    return ok({ created: activation.prompts.size > 0 })
  }

  private async activatePrepared(
    ready: PreparedSession,
    input: WorktreeContextInput & { readonly fresh?: boolean },
  ): Promise<Result<WorktreeView>> {
    if (input.fresh !== undefined && typeof input.fresh !== 'boolean') {
      return fail(WORKTREE_ERROR_CODES.badRequest, 'fresh must be a boolean')
    }
    const epoch = input.sessionEpoch ?? input.origin.epoch
    const existing = this.activations.get(ready.primaryKey)
    const sameSession = this.activationMatchesInput(existing, input.origin, input.sessionId, epoch)
    let activation: ActivationState
    if (sameSession) {
      activation = existing
      if (input.fresh === true && !activation.freshConsumed) {
        const budgetChecked = this.checkBudget(ready.budget)
        if (!budgetChecked.ok) return budgetChecked
        const created = await this.createPromptsForActivation(activation, ready)
        if (!created.ok) return created
        if (created.value.created) await this.notifyPromptWaiters(ready.primaryKey)
      } else {
        activation.mode = ready.mode
        activation.sessionMode = ready.sessionMode
        activation.effectiveCwd = ready.effectiveCwd
      }
    } else {
      if (existing !== undefined) this.failWaitersForWorkspace(ready.primaryKey)
      this.activations.delete(ready.primaryKey)
      const budgetChecked = this.checkBudget(ready.budget)
      if (!budgetChecked.ok) return budgetChecked
      const inventory = this.options.inventory
      if (inventory === undefined) return fail(WORKTREE_ERROR_CODES.unavailable, 'the Git inventory provider is unavailable')
      const discovered = await this.callPort('Git worktree inventory discovery', () =>
        inventory.discover(ready.primaryRoot, ready.budget))
      if (!discovered.ok) {
        const code = worktreeEndpointErrorCode(discovered.error)
        if (code === WORKTREE_ERROR_CODES.unavailable
          || code === WORKTREE_ERROR_CODES.cancelled
          || code === WORKTREE_ERROR_CODES.timeout) {
          return fail(code, discovered.error.message)
        }
        const revalidated = await this.revalidate(ready, 'worktree.activate.commit', 'read')
        if (!revalidated.ok) return revalidated
        activation = {
          key: ready.primaryKey,
          primaryRoot: ready.primaryRoot,
          origin: input.origin,
          sessionId: input.sessionId,
          sessionEpoch: epoch,
          effectiveCwd: ready.effectiveCwd,
          mode: ready.mode,
          sessionMode: ready.sessionMode,
          status: 'inactive',
          freshConsumed: input.fresh === true,
          candidates: [],
          prompts: new Map(),
        }
        this.activations.set(ready.primaryKey, activation)
        const inactiveView = await this.buildView(ready, activation)
        return inactiveView
      }
      if (!Array.isArray(discovered.value)) {
        return fail(WORKTREE_ERROR_CODES.unavailable, 'the Git inventory returned an invalid candidate list')
      }
      const candidates: WorktreeCandidate[] = []
      for (const candidate of discovered.value) {
        if (!isValidCandidate(candidate)) continue
        if (candidate.canonicalPath === ready.primaryRoot || candidate.path === ready.primaryRoot) continue
        candidates.push(candidate)
      }
      const commitRevalidated = await this.revalidate(ready, 'worktree.activate.commit', 'read')
      if (!commitRevalidated.ok) return commitRevalidated
      activation = {
        key: ready.primaryKey,
        primaryRoot: ready.primaryRoot,
        origin: input.origin,
        sessionId: input.sessionId,
        sessionEpoch: epoch,
        effectiveCwd: ready.effectiveCwd,
        mode: ready.mode,
        sessionMode: ready.sessionMode,
        status: 'active',
        freshConsumed: false,
        candidates,
        prompts: new Map(),
      }
      if (input.fresh === true) {
        const created = await this.createPromptsForActivation(activation, ready)
        if (!created.ok) return created
      }
      this.activations.set(ready.primaryKey, activation)
      if (input.fresh === true && activation.prompts.size > 0) await this.notifyPromptWaiters(ready.primaryKey)
    }
    const view = await this.buildView(ready, activation)
    if (!view.ok) return view
    return view
  }

  async activate(input: WorktreeActivationInput): Promise<Result<WorktreeView>> {
    return await this.runAdmitted(
      input,
      'worktree.activate',
      'read',
      { inventory: true, registry: true, sidecar: true },
      async ready => await this.activatePrepared(ready, input),
    )
  }

  async list(input: WorktreeContextInput): Promise<Result<WorktreeView>> {
    return await this.runAdmitted(
      input,
      'worktree.list',
      'read',
      { inventory: true, registry: true, sidecar: true },
      async ready => await this.buildView(ready, this.matchingActivation(ready)),
    )
  }

  async notify(input: WorktreeContextInput): Promise<Result<WorktreeView>> {
    return await this.list(input)
  }

  async prompt(input: WorktreePromptInput): Promise<Result<WorktreeView>> {
    if (input.fresh !== undefined && typeof input.fresh !== 'boolean') {
      return fail(WORKTREE_ERROR_CODES.badRequest, 'fresh must be a boolean')
    }
    if (input.fresh === true) {
      return await this.runAdmitted(
        input,
        'worktree.prompt',
        'read',
        { inventory: true, registry: true, sidecar: true },
        async ready => await this.activatePrepared(ready, input),
      )
    }
    return await this.runAdmitted(
      input,
      'worktree.prompt',
      'read',
      { inventory: true, registry: true, sidecar: true },
      async ready => await this.buildView(ready, this.matchingActivation(ready)),
    )
  }

  async openConfirmation(input: WorktreeOpenConfirmationInput): Promise<Result<WorktreeConfirmation>> {
    if (input.promptIds !== undefined
      && (!Array.isArray(input.promptIds) || input.promptIds.some(id => !isNonEmptyText(id)))) {
      return fail(WORKTREE_ERROR_CODES.badRequest, 'promptIds must be an array of non-empty strings')
    }
    return await this.runAdmitted(input, 'worktree.openConfirmation', 'read', {}, async ready => {
    const activation = this.matchingActivation(ready)
    if (activation === undefined || activation.status !== 'active') {
      return fail(WORKTREE_ERROR_CODES.promptStale, 'the worktree prompt is no longer active')
    }
    const visible = this.visibleRecords(activation, ready.sessionMode)
    let selected: readonly PromptRecord[] = visible
    if (input.promptIds !== undefined) {
      const ids = new Set(input.promptIds)
      if (ids.size !== input.promptIds.length || input.promptIds.length === 0) {
        return fail(WORKTREE_ERROR_CODES.promptStale, 'one or more worktree prompt ids are no longer valid')
      }
      const chosen: PromptRecord[] = []
      selected = chosen
      for (const id of input.promptIds) {
        const record = visible.find(item => item.id === id)
        if (record === undefined) {
          return fail(WORKTREE_ERROR_CODES.promptStale, 'one or more worktree prompt ids are no longer valid')
        }
        chosen.push(record)
      }
    }
    if (selected.length === 0) {
      return fail(WORKTREE_ERROR_CODES.promptStale, 'there is no active worktree prompt to confirm')
    }
    const revision = this.computeRevision(activation, visible, ready.mode, ready.sessionMode)
    const disclosures: string[] = []
    const rows: WorktreeConfirmationRow[] = selected.map(record => {
      const disclosuresForRow = this.disclosuresFor(record.candidate)
      for (const item of disclosuresForRow) {
        if (!disclosures.includes(item)) disclosures.push(item)
      }
      const row: WorktreeConfirmationRow = {
        id: record.id,
        candidateId: record.candidate.id,
        kind: record.candidate.kind,
        path: record.candidate.path,
        canonicalPath: record.candidate.canonicalPath,
        access: record.candidate.access,
        accessOptions: ['inherit', 'read-only', 'read-write'],
        effectiveAccess: effectiveAccess(record.candidate.access, ready.mode, ready.sessionMode),
        ambiguousPath: record.candidate.ambiguousPath,
        disclosures: disclosuresForRow,
      }
      return row
    })
    return ok({
      sessionId: ready.scope.session,
      viewRevision: revision,
      rows,
      disclosures,
    })
    })
  }

  async waitForPrompt(input: WorktreeWaitInput): Promise<Result<WorktreeWaitResult>> {
    if (input.seenViewRevision !== undefined && !isNonEmptyText(input.seenViewRevision)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, 'seenViewRevision must be a non-empty string')
    }
    if (input.timeoutMs !== undefined
      && (typeof input.timeoutMs !== 'number' || !Number.isFinite(input.timeoutMs) || input.timeoutMs < 0)) {
      return fail(WORKTREE_ERROR_CODES.badRequest, 'timeoutMs must be a non-negative finite number')
    }
    const prepared = await this.prepareAdmitted(input, 'worktree.waitForPrompt', 'wait', {})
    if (!prepared.ok) return prepared
    const ready = prepared.value
    const epoch = input.sessionEpoch ?? input.origin.epoch
    const activation = this.matchingActivation(ready)
    const result = this.immediateWaitResult(ready, activation, input.seenViewRevision)
    if (result !== undefined) {
      if (!result.ok || result.value.status !== 'prompt') return result
      const gate = this.options.gate
      const probed = gate === undefined
        ? undefined
        : await this.callPort('feature gate probe', () => gate.probe(ready.scope.origin))
      if (probed === undefined
        || !probed.ok
        || probed.value.authority !== 'available'
        || !sameWorktreeScope(ready.scope, probed.value)) {
        return ok({
          status: 'lost',
          viewRevision: this.fallbackRevision(ready.scope.session, ready.scope.sessionEpoch),
        })
      }
      return result
    }

    const timeoutMs = input.timeoutMs ?? this.options.waitTimeoutMs ?? 30_000
    return await new Promise<Result<WorktreeWaitResult>>(resolve => {
      const waiter: Waiter = {
        key: ready.primaryKey,
        origin: input.origin,
        sessionId: input.sessionId,
        sessionEpoch: epoch,
        mode: ready.mode,
        sessionMode: ready.sessionMode,
        scope: ready.scope,
        ...(input.seenViewRevision === undefined ? {} : { seenViewRevision: input.seenViewRevision }),
        done: false,
        finish: () => undefined,
      }
      waiter.finish = (resultValue: Result<WorktreeWaitResult>) => {
        if (waiter.done) return
        waiter.done = true
        if (waiter.timer !== undefined) {
          try {
            this.scheduler.clear(waiter.timer)
          } catch {
            // A scheduler that cannot clear must not keep the waiter alive.
          }
          waiter.timer = undefined
        }
        waiter.removeAbort?.()
        waiter.removeAbort = undefined
        this.waiters.delete(waiter)
        resolve(resultValue)
      }
      const signal = input.budget?.signal
      if (signal !== undefined) {
        if (signal.aborted) {
          waiter.finish(fail(WORKTREE_ERROR_CODES.cancelled, 'the worktree prompt wait was cancelled'))
          return
        }
        const onAbort = () => waiter.finish(fail(WORKTREE_ERROR_CODES.cancelled, 'the worktree prompt wait was cancelled'))
        signal.addEventListener('abort', onAbort, { once: true })
        waiter.removeAbort = () => signal.removeEventListener('abort', onAbort)
      }
      this.waiters.add(waiter)
      try {
        waiter.timer = this.scheduler.set(timeoutMs, () => {
          waiter.timer = undefined
          if (waiter.done) return
          if (!this.syncSettings()) {
            waiter.finish(ok({
              status: 'lost',
              viewRevision: this.fallbackRevision(waiter.sessionId, waiter.sessionEpoch),
            }))
            return
          }
          void this.evaluateWaiter(waiter).then(evaluated => {
            if (waiter.done) return
            if (evaluated !== undefined) {
              waiter.finish(evaluated)
              return
            }
            waiter.finish(ok({ status: 'timeout', viewRevision: this.revisionForWaiter(waiter) }))
          }, error => {
            if (waiter.done) return
            waiter.finish(fail(WORKTREE_ERROR_CODES.unavailable, `the worktree wait revalidation failed: ${errorMessage(error)}`))
          })
        })
      } catch (error) {
        waiter.finish(fail(WORKTREE_ERROR_CODES.unavailable, `the worktree wait timer failed: ${errorMessage(error)}`))
      }
    })
  }

  private immediateWaitResult(
    prepared: PreparedSession,
    activation: ActivationState | undefined,
    seenViewRevision: string | undefined,
  ): Result<WorktreeWaitResult> | undefined {
    if (activation === undefined || activation.status === 'inactive') {
      return ok({
        status: 'unactivated',
        viewRevision: this.revisionForStatus('unactivated', prepared.scope.session, prepared.scope.sessionEpoch),
      })
    }
    if (activation.status === 'lost') {
      return ok({
        status: 'lost',
        viewRevision: this.revisionForStatus('lost', prepared.scope.session, prepared.scope.sessionEpoch),
      })
    }
    const visible = this.visibleRecords(activation, prepared.sessionMode)
    if (visible.length === 0) return undefined
    const revision = this.computeRevision(activation, visible, prepared.mode, prepared.sessionMode)
    if (seenViewRevision === revision) return undefined
    const prompts = visible.map(record =>
      this.promptView(record, visible.length, revision, prepared.mode, prepared.sessionMode, activation.primaryRoot))
    return ok({ status: 'prompt', prompts, viewRevision: revision })
  }

  private async evaluateWaiter(waiter: Waiter): Promise<Result<WorktreeWaitResult> | undefined> {
    if (waiter.done) return undefined
    if (this.disposed || !this.enabled) {
      return ok({ status: 'lost', viewRevision: this.fallbackRevision(waiter.sessionId, waiter.sessionEpoch) })
    }
    const gate = this.options.gate
    if (gate === undefined) {
      return ok({ status: 'lost', viewRevision: this.fallbackRevision(waiter.sessionId, waiter.sessionEpoch) })
    }
    const probed = await this.callPort('feature gate probe', () => gate.probe(waiter.origin))
    if (waiter.done) return undefined
    if (!probed.ok
      || probed.value.authority !== 'available'
      || !sameWorktreeScope(waiter.scope, probed.value)) {
      return ok({ status: 'lost', viewRevision: this.fallbackRevision(waiter.sessionId, waiter.sessionEpoch) })
    }
    const activation = this.activations.get(waiter.key)
    if (!this.activationMatchesInput(activation, waiter.origin, waiter.sessionId, waiter.sessionEpoch)) {
      return ok({
        status: 'unactivated',
        viewRevision: this.fallbackRevision(waiter.sessionId, waiter.sessionEpoch),
      })
    }
    if (activation.status === 'inactive') {
      return ok({
        status: 'unactivated',
        viewRevision: this.revisionForStatus('unactivated', waiter.sessionId, waiter.sessionEpoch),
      })
    }
    if (activation.status === 'lost') {
      return ok({
        status: 'lost',
        viewRevision: this.revisionForStatus('lost', waiter.sessionId, waiter.sessionEpoch),
      })
    }
    const visible = this.visibleRecords(activation, waiter.sessionMode)
    const revision = this.computeRevision(activation, visible, waiter.mode, waiter.sessionMode)
    if (visible.length === 0) {
      if (waiter.seenViewRevision !== undefined) return ok({ status: 'lost', viewRevision: revision })
      return undefined
    }
    if (waiter.seenViewRevision === revision) return undefined
    const prompts = visible.map(record =>
      this.promptView(record, visible.length, revision, waiter.mode, waiter.sessionMode, activation.primaryRoot))
    return ok({ status: 'prompt', prompts, viewRevision: revision })
  }

  private revisionForWaiter(waiter: Waiter): string {
    const activation = this.activations.get(waiter.key)
    if (!this.activationMatchesInput(activation, waiter.origin, waiter.sessionId, waiter.sessionEpoch)) {
      return this.fallbackRevision(waiter.sessionId, waiter.sessionEpoch)
    }
    if (activation.status === 'inactive') {
      return this.revisionForStatus('unactivated', waiter.sessionId, waiter.sessionEpoch)
    }
    if (activation.status === 'lost') {
      return this.revisionForStatus('lost', waiter.sessionId, waiter.sessionEpoch)
    }
    const visible = this.visibleRecords(activation, waiter.sessionMode)
    return this.computeRevision(activation, visible, waiter.mode, waiter.sessionMode)
  }

  private async notifyPromptWaiters(workspaceKey: string): Promise<void> {
    for (const waiter of [...this.waiters]) {
      if (waiter.key !== workspaceKey) continue
      const evaluated = await this.evaluateWaiter(waiter)
      if (waiter.done) continue
      if (evaluated !== undefined) waiter.finish(evaluated)
    }
  }

  private validateResolveInput(input: WorktreeResolveInput): Result<WorktreePromptResolveRequest> {
    const raw: Record<string, unknown> = {
      sessionId: input.sessionId,
      promptIds: input.promptIds,
      action: input.action,
    }
    if (input.access !== undefined) raw.access = input.access
    if (input.accesses !== undefined) raw.accesses = input.accesses
    if (input.dontRemind !== undefined) raw.dontRemind = input.dontRemind
    if (input.snooze !== undefined) raw.snooze = input.snooze
    if (input.seenViewRevision !== undefined) raw.seenViewRevision = input.seenViewRevision
    const parsed = parseWorktreeRequest('worktreePromptResolve', raw)
    if (!parsed.ok) return parsed
    if (parsed.value.endpoint !== 'worktreePromptResolve') {
      return fail(WORKTREE_ERROR_CODES.badRequest, 'the request did not parse as a resolve request')
    }
    return ok(parsed.value)
  }

  private validateCleanupInput(input: WorktreeCleanupInput): Result<WorktreeCleanupRequest> {
    const parsed = parseWorktreeRequest('worktreeCleanup', {
      sessionId: input.sessionId,
      rootIds: input.rootIds,
    })
    if (!parsed.ok) return parsed
    if (parsed.value.endpoint !== 'worktreeCleanup') {
      return fail(WORKTREE_ERROR_CODES.badRequest, 'the request did not parse as a cleanup request')
    }
    return ok(parsed.value)
  }

  private enqueueMutation<T>(key: string, task: () => Promise<Result<T>>): Promise<Result<T>> {
    const previous = this.mutationQueues.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(() => undefined, () => undefined)
    this.mutationQueues.set(key, tail)
    void tail.then(() => {
      if (this.mutationQueues.get(key) === tail) this.mutationQueues.delete(key)
    })
    return run
  }

  async resolve(input: WorktreeResolveInput): Promise<Result<WorktreeResolveAnswer>> {
    const parsed = this.validateResolveInput(input)
    if (!parsed.ok) return parsed
    const request = parsed.value
    return await this.runAdmitted(
      input,
      'worktree.resolve',
      'write',
      { inventory: true, registry: true, sidecar: true },
      async ready => {
        const accessById = new Map<string, Access>()
        if (request.access !== undefined) {
          for (const id of request.promptIds) accessById.set(id, request.access)
        }
        for (const entry of request.accesses ?? []) accessById.set(entry.id, entry.access)

        return await this.enqueueMutation(ready.primaryKey, async () => {
      if (!this.isOperational(ready.generation)) {
        return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions were disabled before this resolve ran')
      }
      const budgetChecked = this.checkBudget(ready.budget)
      if (!budgetChecked.ok) return budgetChecked
      const revalidated = await this.revalidate(ready, 'worktree.resolve.continue', 'write')
      if (!revalidated.ok) return revalidated
      let rootsMutated = false
      const activationCandidate = this.matchingActivation(ready)
      const epoch = input.sessionEpoch ?? input.origin.epoch
      const active = this.activationMatchesInput(activationCandidate, input.origin, input.sessionId, epoch)
        && activationCandidate.status === 'active'
        ? activationCandidate
        : undefined
      const resolved: WorktreeResolved[] = []
      const skipped: WorktreeSkipped[] = []
      if (active === undefined) {
        for (const id of request.promptIds) skipped.push({ id, code: WORKTREE_ERROR_CODES.promptStale })
        const view = await this.buildView(ready, this.matchingActivation(ready))
        if (!view.ok) return view
        return ok({
          viewRevision: view.value.viewRevision,
          prompts: view.value.prompts,
          resolved,
          skipped,
        })
      }
      const sidecarRead = await this.readSidecar(ready.primaryKey)
      if (!sidecarRead.ok) return sidecarRead
      let sidecar = sidecarRead.value
      let dirty = false
      const snoozedKeys: string[] = []
      let snoozedCount = 0
      for (const id of request.promptIds) {
        if (!this.isOperational(ready.generation)) {
          return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions were disabled while resolving')
        }
        const loopBudget = this.checkBudget(ready.budget)
        if (!loopBudget.ok) return loopBudget
        const record = active.prompts.get(id)
        if (record === undefined) {
          skipped.push({ id, code: WORKTREE_ERROR_CODES.promptStale })
          continue
        }
        if (!candidateEligible(record.candidate.kind, ready.sessionMode)) {
          active.prompts.delete(id)
          skipped.push({ id, code: WORKTREE_ERROR_CODES.promptStale })
          continue
        }
        if (request.action === 'add') {
          const access = accessById.get(id) ?? 'inherit'
          const inventory = this.options.inventory
          if (inventory === undefined) {
            return fail(WORKTREE_ERROR_CODES.unavailable, 'the Git inventory provider is unavailable')
          }
          const recheck = await this.callPort('Git worktree candidate recheck', () =>
            inventory.recheck(active.primaryRoot, record.candidate, ready.budget))
          if (!recheck.ok) {
            if (isBudgetFailure(recheck.error.code)) {
              return mapBudgetFailure(recheck.error.code, recheck.error.message)
            }
            if (recheck.error.code === WORKTREE_ERROR_CODES.unavailable) {
              return fail(WORKTREE_ERROR_CODES.unavailable, recheck.error.message)
            }
            active.prompts.delete(id)
            skipped.push({ id, code: WORKTREE_ERROR_CODES.notEligible, reason: recheck.error.message })
            continue
          }
          if (recheck.value === 'stale') {
            active.prompts.delete(id)
            skipped.push({ id, code: WORKTREE_ERROR_CODES.promptStale })
            continue
          }
          if (recheck.value !== 'same') {
            active.prompts.delete(id)
            skipped.push({ id, code: WORKTREE_ERROR_CODES.notEligible })
            continue
          }
          if (!this.isOperational(ready.generation)) {
            return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions were disabled while resolving')
          }
          const registry = this.options.registry
          if (registry === undefined) {
            return fail(WORKTREE_ERROR_CODES.unavailable, 'the Registry command provider is unavailable')
          }
          const beforeAdd = this.checkBudget(ready.budget)
          if (!beforeAdd.ok) return beforeAdd
          const addRevalidated = await this.revalidate(
            ready,
            'worktree.resolve.add',
            'write',
            { requireSameRoots: !rootsMutated },
          )
          if (!addRevalidated.ok) return addRevalidated
          const beforeAddMutation = this.mutationReady(ready)
          if (!beforeAddMutation.ok) return beforeAddMutation
          const added = await this.callPort('Registry addNew', () =>
            registry.addNew(ready.scope.origin, {
              path: record.candidate.path,
              access,
              proof: record.candidate.proof,
            }, ready.budget))
          if (!added.ok) {
            if (isBudgetFailure(added.error.code)) return mapBudgetFailure(added.error.code, added.error.message)
            if (added.error.code === WORKTREE_ERROR_CODES.notEligible) {
              active.prompts.delete(id)
              skipped.push({ id, code: WORKTREE_ERROR_CODES.notEligible, reason: added.error.message })
              continue
            }
            return fail(worktreeEndpointErrorCode(added.error), added.error.message)
          }
          if (added.value.status === 'prompt-stale') {
            active.prompts.delete(id)
            skipped.push({ id, code: WORKTREE_ERROR_CODES.promptStale, ...(added.value.reason === undefined ? {} : { reason: added.value.reason }) })
            continue
          }
          if (added.value.status === 'not-eligible') {
            active.prompts.delete(id)
            skipped.push({ id, code: WORKTREE_ERROR_CODES.notEligible, ...(added.value.reason === undefined ? {} : { reason: added.value.reason }) })
            continue
          }
          rootsMutated = true
          const memberId = added.value.memberId
          let rootAddedAt = added.value.rootAddedAt
          if (rootAddedAt === undefined && memberId !== undefined) {
            const listed = await this.callPort('Registry list', () => registry.list(ready.scope.origin, ready.budget))
            if (listed.ok) {
              const member = listed.value.find(item => item.id === memberId)
              rootAddedAt = member?.addedAt
            } else if (isBudgetFailure(listed.error.code)) {
              return mapBudgetFailure(listed.error.code, listed.error.message)
            }
          }
          if (memberId !== undefined && rootAddedAt !== undefined && this.isOperational(ready.generation)) {
            const mapping: WorktreeTrackedRecord = {
              memberId,
              path: record.candidate.path,
              rootAddedAt,
              proof: record.candidate.proof,
              kind: record.candidate.kind,
              access,
              decidedAt: this.nowWall(),
            }
            sidecar = { ...sidecar, tracked: boundTrackedRecords([...sidecar.tracked, mapping]) }
            dirty = true
          }
          active.prompts.delete(id)
          resolved.push({
            id,
            status: 'added',
            ...(memberId === undefined ? {} : { memberId }),
            path: record.candidate.path,
            kind: record.candidate.kind,
            access,
          })
        } else if (request.action === 'dismiss') {
          if (request.dontRemind === true) {
            sidecar = {
              ...sidecar,
              ignoredKeys: appendBounded(sidecar.ignoredKeys, [record.candidate.id], MAX_IGNORED_WORKTREE_KEYS),
            }
            dirty = true
          }
          active.prompts.delete(id)
          resolved.push({ id, status: 'dismissed', path: record.candidate.path })
        } else {
          snoozedKeys.push(record.candidate.id)
          snoozedCount += 1
          active.prompts.delete(id)
          resolved.push({ id, status: 'snoozed', path: record.candidate.path })
        }
      }
      if (request.action === 'snooze' && snoozedCount > 0 && request.snooze !== undefined) {
        const mode = request.snooze.mode
        if (mode === 'until-new-worktree') {
          sidecar = {
            ...sidecar,
            snoozedKeys: appendBounded(sidecar.snoozedKeys, snoozedKeys, MAX_SNOOZED_WORKTREE_KEYS),
          }
        } else {
          const duration = mode === '7d' ? 7 * 86_400_000 : 30 * 86_400_000
          sidecar = { ...sidecar, snoozedUntil: this.nowWall() + duration }
        }
        dirty = true
      }
      if (dirty) {
        if (!this.isOperational(ready.generation)) {
          return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions were disabled before the sidecar write')
        }
        const visibleNow = this.visibleRecords(active, ready.sessionMode)
        sidecar = {
          ...sidecar,
          seenViewRevision: this.computeRevision(active, visibleNow, ready.mode, ready.sessionMode),
        }
        const sidecarRevalidated = await this.revalidate(
          ready,
          'worktree.resolve.sidecar',
          'write',
          { requireSameRoots: !rootsMutated },
        )
        if (!sidecarRevalidated.ok) return sidecarRevalidated
        const beforeSidecarMutation = this.mutationReady(ready)
        if (!beforeSidecarMutation.ok) return beforeSidecarMutation
        const written = await this.writeSidecar(ready.primaryKey, sidecar)
        if (!written.ok) return written
      }
      if (resolved.length > 0) await this.notifyPromptWaiters(ready.primaryKey)
      const viewRevalidated = await this.revalidate(
        ready,
        'worktree.resolve.view',
        'write',
        { requireSameRoots: !rootsMutated },
      )
      if (!viewRevalidated.ok) return viewRevalidated
      const view = await this.buildView(ready, this.matchingActivation(ready))
      if (!view.ok) return view
      return ok({
        viewRevision: view.value.viewRevision,
        prompts: view.value.prompts,
        resolved,
        skipped,
      })
        })
      },
    )
  }

  async cleanupPlan(input: WorktreeContextInput): Promise<Result<WorktreeCleanupPlan>> {
    return await this.runAdmitted(
      input,
      'worktree.cleanupPlan',
      'read',
      { inventory: true, registry: true, sidecar: true },
      async ready => await this.computeCleanupPlan(ready.scope, ready.budget),
    )
  }

  private memberMatches(record: WorktreeTrackedRecord, member: WorktreeRegistryMember | undefined): boolean {
    return member !== undefined
      && member.id === record.memberId
      && member.path === record.path
      && member.addedAt !== undefined
      && member.addedAt === record.rootAddedAt
  }

  private async computeCleanupPlan(scope: FeatureScope, budget: Budget): Promise<Result<WorktreeCleanupPlan>> {
    const disclosure = WORKTREE_RISK_DISCLOSURES.pathReuse
    const primaryKey = scope.key.primarySpelling
    const sidecarRead = await this.readSidecar(primaryKey)
    if (!sidecarRead.ok) return sidecarRead
    const trackedB = sidecarRead.value.tracked.filter(record => record.kind === 'B')
    if (trackedB.length === 0) {
      return ok({
        entries: [],
        eligibleRootIds: [],
        disclosure,
        disclosures: [disclosure],
      })
    }
    if (this.options.registry === undefined) {
      return fail(WORKTREE_ERROR_CODES.unavailable, 'the Registry command provider is unavailable')
    }
    if (this.options.inventory === undefined) {
      return fail(WORKTREE_ERROR_CODES.unavailable, 'the Git inventory provider is unavailable')
    }
    const budgetChecked = this.checkBudget(budget)
    if (!budgetChecked.ok) return budgetChecked
    const listed = await this.callPort('Registry list', () => this.options.registry!.list(scope.origin, budget))
    if (!listed.ok) return fail(worktreeEndpointErrorCode(listed.error), listed.error.message)
    const entries: WorktreeCleanupEntry[] = []
    const eligibleRootIds: Id[] = []
    for (const record of trackedB) {
      const entryBase = { memberId: record.memberId, path: record.path, kind: 'B' as const }
      const member = listed.value.find(item => item.id === record.memberId)
      if (!this.memberMatches(record, member)) {
        entries.push({ ...entryBase, eligible: false, reason: WORKTREE_ERROR_CODES.notEligible })
        continue
      }
      const missing = await this.callPort('Git worktree missing-path confirmation', () =>
        this.options.inventory!.confirmMissing(record.path, {
          memberId: record.memberId,
          rootAddedAt: record.rootAddedAt,
          proof: record.proof,
        }, budget))
      if (!missing.ok) {
        if (isBudgetFailure(missing.error.code)) return mapBudgetFailure(missing.error.code, missing.error.message)
        entries.push({ ...entryBase, eligible: false, reason: WORKTREE_ERROR_CODES.notEligible })
        continue
      }
      if (missing.value !== true) {
        entries.push({ ...entryBase, eligible: false, reason: WORKTREE_ERROR_CODES.notEligible })
        continue
      }
      entries.push({ ...entryBase, eligible: true })
      eligibleRootIds.push(record.memberId)
    }
    return ok({
      entries,
      eligibleRootIds,
      disclosure,
      disclosures: [disclosure],
    })
  }

  async cleanup(input: WorktreeCleanupInput): Promise<Result<WorktreeCleanupAnswer>> {
    const parsed = this.validateCleanupInput(input)
    if (!parsed.ok) return parsed
    const request = parsed.value
    return await this.runAdmitted(
      input,
      'worktree.cleanup',
      'write',
      { inventory: true, registry: true, sidecar: true },
      async ready => {
        return await this.enqueueMutation(ready.primaryKey, async () => {
      if (!this.isOperational(ready.generation)) {
        return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions were disabled before cleanup ran')
      }
      const budgetChecked = this.checkBudget(ready.budget)
      if (!budgetChecked.ok) return budgetChecked
      const revalidated = await this.revalidate(ready, 'worktree.cleanup.continue', 'write')
      if (!revalidated.ok) return revalidated
      let rootsMutated = false
      const sidecarRead = await this.readSidecar(ready.primaryKey)
      if (!sidecarRead.ok) return sidecarRead
      let sidecar = sidecarRead.value
      const trackedB = new Map<string, WorktreeTrackedRecord>()
      for (const record of sidecar.tracked) {
        if (record.kind === 'B') trackedB.set(record.memberId, record)
      }
      const needsMembers = request.rootIds.some(rootId => trackedB.has(rootId))
      let members: readonly WorktreeRegistryMember[] = []
      if (needsMembers) {
        if (this.options.registry === undefined) {
          return fail(WORKTREE_ERROR_CODES.unavailable, 'the Registry command provider is unavailable')
        }
        const listed = await this.callPort('Registry list', () => this.options.registry!.list(ready.scope.origin, ready.budget))
        if (!listed.ok) return fail(worktreeEndpointErrorCode(listed.error), listed.error.message)
        members = listed.value
      }
      const removed: string[] = []
      const skipped: WorktreeCleanupSkipped[] = []
      const removedMembers = new Set<string>()
      for (const rootId of request.rootIds) {
        if (!this.isOperational(ready.generation)) {
          return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions were disabled while cleaning up')
        }
        const record = trackedB.get(rootId)
        if (record === undefined) {
          skipped.push({ rootId, code: WORKTREE_ERROR_CODES.notEligible })
          continue
        }
        const member = members.find(item => item.id === record.memberId)
        if (!this.memberMatches(record, member)) {
          skipped.push({ rootId, code: WORKTREE_ERROR_CODES.notEligible })
          continue
        }
        if (this.options.inventory === undefined) {
          return fail(WORKTREE_ERROR_CODES.unavailable, 'the Git inventory provider is unavailable')
        }
        const loopBudget = this.checkBudget(ready.budget)
        if (!loopBudget.ok) return loopBudget
        const missing = await this.callPort('Git worktree missing-path confirmation', () =>
          this.options.inventory!.confirmMissing(record.path, {
            memberId: record.memberId,
            rootAddedAt: record.rootAddedAt,
            proof: record.proof,
          }, ready.budget))
        if (!missing.ok) {
          if (isBudgetFailure(missing.error.code)) return mapBudgetFailure(missing.error.code, missing.error.message)
          if (missing.error.code === WORKTREE_ERROR_CODES.unavailable) {
            return fail(WORKTREE_ERROR_CODES.unavailable, missing.error.message)
          }
          skipped.push({ rootId, code: WORKTREE_ERROR_CODES.notEligible, reason: missing.error.message })
          continue
        }
        if (missing.value !== true) {
          skipped.push({ rootId, code: WORKTREE_ERROR_CODES.notEligible })
          continue
        }
        if (!this.isOperational(ready.generation)) {
          return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions were disabled before removal')
        }
        const registry = this.options.registry
        if (registry === undefined) {
          return fail(WORKTREE_ERROR_CODES.unavailable, 'the Registry command provider is unavailable')
        }
        const beforeRemove = this.checkBudget(ready.budget)
        if (!beforeRemove.ok) return beforeRemove
        const removeRevalidated = await this.revalidate(
          ready,
          'worktree.cleanup.remove',
          'write',
          { requireSameRoots: !rootsMutated },
        )
        if (!removeRevalidated.ok) return removeRevalidated
        const beforeRemoveMutation = this.mutationReady(ready)
        if (!beforeRemoveMutation.ok) return beforeRemoveMutation
        const removedResult = await this.callPort('Registry removeTracked', () =>
          registry.removeTracked(ready.scope.origin, record.memberId, {
            path: record.path,
            rootAddedAt: record.rootAddedAt,
            proof: record.proof,
          }, ready.budget))
        if (!removedResult.ok) {
          if (isBudgetFailure(removedResult.error.code)) {
            return mapBudgetFailure(removedResult.error.code, removedResult.error.message)
          }
          if (removedResult.error.code === WORKTREE_ERROR_CODES.notEligible) {
            skipped.push({ rootId, code: WORKTREE_ERROR_CODES.notEligible, reason: removedResult.error.message })
            continue
          }
          return fail(worktreeEndpointErrorCode(removedResult.error), removedResult.error.message)
        }
        if (removedResult.value.status !== 'removed') {
          skipped.push({ rootId, code: WORKTREE_ERROR_CODES.notEligible, ...(removedResult.value.reason === undefined ? {} : { reason: removedResult.value.reason }) })
          continue
        }
        rootsMutated = true
        removed.push(rootId)
        removedMembers.add(record.memberId)
      }
      if (removedMembers.size > 0) {
        if (!this.isOperational(ready.generation)) {
          return fail(WORKTREE_ERROR_CODES.notEnabled, 'worktree root suggestions were disabled before the sidecar write')
        }
        const nextTracked = sidecar.tracked.filter(record => !(record.kind === 'B' && removedMembers.has(record.memberId)))
        sidecar = { ...sidecar, tracked: nextTracked }
        const sidecarRevalidated = await this.revalidate(
          ready,
          'worktree.cleanup.sidecar',
          'write',
          { requireSameRoots: !rootsMutated },
        )
        if (!sidecarRevalidated.ok) return sidecarRevalidated
        const beforeCleanupSidecar = this.mutationReady(ready)
        if (!beforeCleanupSidecar.ok) return beforeCleanupSidecar
        const written = await this.writeSidecar(ready.primaryKey, sidecar)
        if (!written.ok) return written
      }
      const viewRevalidated = await this.revalidate(
        ready,
        'worktree.cleanup.view',
        'write',
        { requireSameRoots: !rootsMutated },
      )
      if (!viewRevalidated.ok) return viewRevalidated
      const view = await this.buildView(ready, this.matchingActivation(ready))
      if (!view.ok) return view
      return ok({
        removed,
        skipped,
        disclosure: WORKTREE_RISK_DISCLOSURES.pathReuse,
        view: view.value,
      })
        })
      },
    )
  }

  disconnect(origin: OriginRef): void {
    for (const [key, activation] of [...this.activations]) {
      if (activation.origin.session !== origin.session
        || activation.origin.epoch !== origin.epoch
        || activation.origin.hostRun !== origin.hostRun) continue
      activation.prompts.clear()
      this.activations.delete(key)
    }
    for (const waiter of [...this.waiters]) {
      if (waiter.origin.session !== origin.session
        || waiter.origin.epoch !== origin.epoch
        || waiter.origin.hostRun !== origin.hostRun) continue
      waiter.finish(ok({
        status: 'lost',
        viewRevision: this.fallbackRevision(waiter.sessionId, waiter.sessionEpoch),
      }))
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.enabled = false
    this.generation += 1
    for (const activation of this.activations.values()) activation.prompts.clear()
    this.activations.clear()
    for (const waiter of [...this.waiters]) {
      waiter.finish(ok({
        status: 'lost',
        viewRevision: this.fallbackRevision(waiter.sessionId, waiter.sessionEpoch),
      }))
    }
    try {
      this.unsubscribe?.()
    } catch {
      // Disposal is best effort for an external settings subscription.
    }
    this.unsubscribe = undefined
  }

  private visibleRecords(activation: ActivationState, sessionMode: SessionMode): readonly PromptRecord[] {
    const records: PromptRecord[] = []
    for (const record of activation.prompts.values()) {
      if (candidateEligible(record.candidate.kind, sessionMode)) records.push(record)
    }
    return records
  }

  private computeRevision(
    activation: ActivationState,
    visible: readonly PromptRecord[],
    mode: Mode,
    sessionMode: SessionMode,
  ): string {
    return digestValue({
      status: activation.status,
      sessionId: activation.sessionId,
      sessionEpoch: activation.sessionEpoch,
      primaryRoot: activation.primaryRoot,
      mode,
      sessionMode,
      prompts: visible.map(record => ({
        id: record.id,
        candidateId: record.candidate.id,
        kind: record.candidate.kind,
        path: record.candidate.path,
        access: record.candidate.access,
        effectiveAccess: effectiveAccess(record.candidate.access, mode, sessionMode),
      })),
    }) as string
  }

  private revisionForStatus(
    status: WorktreeView['status'],
    sessionId: Id,
    sessionEpoch: Id,
  ): string {
    return digestValue({ status, sessionId, sessionEpoch }) as string
  }

  private fallbackRevision(sessionId: Id, sessionEpoch: Id): string {
    return digestValue({ status: 'lost', sessionId, sessionEpoch }) as string
  }

  private disclosuresFor(candidate: WorktreeCandidate): readonly string[] {
    const disclosures: string[] = []
    if (candidate.kind === 'A') {
      disclosures.push(WORKTREE_RISK_DISCLOSURES.mainCheckoutAmbiguous)
      if (candidate.ambiguousLabel !== undefined
        && candidate.ambiguousLabel !== WORKTREE_RISK_DISCLOSURES.mainCheckoutAmbiguous) {
        disclosures.push(candidate.ambiguousLabel)
      }
    } else if (candidate.ambiguousLabel !== undefined) {
      disclosures.push(candidate.ambiguousLabel)
    }
    return disclosures
  }

  private promptView(
    record: PromptRecord,
    remaining: number,
    viewRevision: string,
    mode: Mode,
    sessionMode: SessionMode,
    primaryRoot: string,
  ): WorktreePrompt {
    const candidate = record.candidate
    return {
      id: record.id,
      candidateId: candidate.id,
      kind: candidate.kind,
      path: candidate.path,
      canonicalPath: candidate.canonicalPath,
      primaryRoot,
      access: candidate.access,
      effectiveAccess: effectiveAccess(candidate.access, mode, sessionMode),
      proof: candidate.proof,
      remaining,
      viewRevision,
      ambiguousPath: candidate.ambiguousPath,
      disclosures: this.disclosuresFor(candidate),
      ...(candidate.branch === undefined ? {} : { branch: candidate.branch }),
      ...(candidate.ambiguousLabel === undefined ? {} : { ambiguousLabel: candidate.ambiguousLabel }),
    }
  }

  private async buildView(
    prepared: PreparedSession,
    activation: ActivationState | undefined,
  ): Promise<Result<WorktreeView>> {
    const cleanup = await this.computeCleanupPlan(prepared.scope, prepared.budget)
    if (!cleanup.ok) return cleanup
    if (activation === undefined) {
      const revision = this.revisionForStatus('unactivated', prepared.scope.session, prepared.scope.sessionEpoch)
      return ok({
        enabled: true,
        status: 'unactivated',
        sessionId: prepared.scope.session,
        viewRevision: revision,
        seenViewRevision: revision,
        prompts: [],
        cleanup: cleanup.value,
      })
    }
    if (activation.status !== 'active') {
      const status = activation.status === 'inactive' ? 'inactive' : 'lost'
      const revision = this.revisionForStatus(status, activation.sessionId, activation.sessionEpoch)
      return ok({
        enabled: true,
        status,
        sessionId: activation.sessionId,
        viewRevision: revision,
        seenViewRevision: revision,
        prompts: [],
        cleanup: cleanup.value,
      })
    }
    const visible = this.visibleRecords(activation, prepared.sessionMode)
    const revision = this.computeRevision(activation, visible, prepared.mode, prepared.sessionMode)
    const prompts = visible.map(record =>
      this.promptView(record, visible.length, revision, prepared.mode, prepared.sessionMode, activation.primaryRoot))
    return ok({
      enabled: true,
      status: 'active',
      sessionId: activation.sessionId,
      viewRevision: revision,
      seenViewRevision: revision,
      prompts,
      cleanup: cleanup.value,
    })
  }
}

/** Create the universal Worktree feature workflow over injected ports. */
export function createWorktreesFeature(options: WorktreeFeatureOptions = {}): WorktreeFeature {
  return new WorktreeFeatureImpl(options)
}

// Keep the public contract module's type-only re-exports reachable through the
// feature entry as well.
export type {
  WorktreeRequest,
  WorktreeResponse,
  WorktreeListRequest,
  WorktreePromptRequest,
  WorktreePromptWaitRequest,
  WorktreePromptResolveRequest,
  WorktreeCleanupRequest,
}
