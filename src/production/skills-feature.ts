/**
 * Production bridge for the accepted package SkillsFeature.
 *
 * The root MultiRootSkills row keeps its public DSH names and its Settings
 * switch, while the package `createSkillsFeature` owns Additional-root Skills
 * discovery, metadata parsing, on-demand body loading and scope revalidation.
 * This module only adapts the live root services to the package ports:
 *
 * - every package admission runs inside `MultiRootRegistry.withOperation(...)`
 *   under a policy keyed by the passed primary root, so the Registry's ordered
 *   snapshot and `MultiRootScope` projection remain the single authority;
 * - `deriveRootFeatureScope` / `buildRootAdmission` translate that snapshot into
 *   the package FeatureScope/Admission vocabulary — never a second grant;
 * - observed/cold sessions (sessionQuery) and synthetic test sessions without
 *   `sessions`/`sandboxPolicy` use the same real Registry operation path; the
 *   policy omits `sessionId` so `policyOriginRoot` resolves the passed primary
 *   root, and only the session-mode hint falls back to `workspace-write`;
 * - registry or scope authority unavailability returns a denied Result before
 *   any filesystem read. There is no unauthenticated fallback path.
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { canonicalPath, type SandboxExecutionPolicy, type SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { Budget, Id, OriginRef, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { createNodeContextFsPort } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import {
  createSkillsFeature,
  type ContextFsPort,
  type SkillInvocation,
  type SkillsCatalog,
  type SkillsFeature,
} from '@dsh-plugin-multi-root-workspace/features/context'
import type { RegistryOperationKind } from '../registry-operation.ts'
import type { MultiRootRegistry } from '../registry.ts'
import type { RootStatus } from '../roots.ts'
import type { FilesystemScope, MultiRootScopeService } from '../scope.ts'
import { productionIdentity } from './identity.ts'
import {
  buildRootAdmission,
  deriveRootFeatureScope,
  rootOperationKindFor,
  rootOriginOf,
  statusScopeRoots,
  type FeatureAdmissionRequest,
  type FeatureGate,
  type FeatureGateContext,
  type FeatureScope,
  type RootLiveSession,
} from './root-gate.ts'
import { productionRootContext } from './root-context.ts'

export type ProductionSkillsCatalogInput = Readonly<{
  primaryRoot: string
  sessionId: string
  signal?: AbortSignal
  budget?: Budget
  nativeIds?: readonly string[] | ReadonlySet<string>
}>

export type ProductionSkillsInvocationInput = Readonly<{
  primaryRoot: string
  sessionId: string
  name: string
  signal?: AbortSignal
  budget?: Budget
}>

export interface ProductionSkillsFeature {
  /** The underlying package SkillsFeature. */
  readonly feature: SkillsFeature
  listCatalog(input: ProductionSkillsCatalogInput): Promise<Result<SkillsCatalog>>
  getInvocation(input: ProductionSkillsInvocationInput): Promise<Result<SkillInvocation>>
  invalidate(): void
  dispose(): void
}

export interface ProductionSkillsFeatureOptions {
  /** Global switch callback bound to the root Settings/config state. */
  readonly globalEnabled?: boolean | (() => boolean)
  readonly fs?: ContextFsPort
  readonly nowMonoMs?: () => number
  readonly defaultTimeoutMs?: number
}

interface RootSessionStore {
  get?(id: SessionId): Session | undefined
}

interface RootPolicyService {
  resolve?(request?: { readonly session?: Session }): SandboxExecutionPolicy | undefined
}

function sessionStoreOf(ctx: Context): RootSessionStore | undefined {
  return ctx.get('sessions' as never) as RootSessionStore | undefined
}

function policyServiceOf(ctx: Context): RootPolicyService | undefined {
  return ctx.get('sandboxPolicy' as never) as RootPolicyService | undefined
}

function registryOf(ctx: Context): MultiRootRegistry | undefined {
  return ctx.get('multiRootRegistry' as never) as MultiRootRegistry | undefined
}

function scopeServiceOf(ctx: Context): MultiRootScopeService | undefined {
  return ctx.get('multiRootScope' as never) as MultiRootScopeService | undefined
}

function isSandboxMode(value: unknown): value is SandboxMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
}

/**
 * Session mode hint for the Skills admission policy. The policy's workspaceRoot
 * is always the observed Registry primary and it never carries a sessionId, so
 * the Registry resolves that exact primary spelling. Synthetic sessions without
 * `sessions`/`sandboxPolicy` fall back to workspace-write instead of inventing a
 * broader mode.
 */
function skillsModeFor(root: Context, sessionId: string): SandboxMode {
  const service = policyServiceOf(root)
  if (service === undefined || typeof service.resolve !== 'function') return 'workspace-write'
  let session: Session | undefined
  try {
    session = sessionStoreOf(root)?.get?.(sessionId as SessionId)
  } catch {
    session = undefined
  }
  const attempts: Array<() => SandboxExecutionPolicy | undefined> = []
  if (session !== undefined) attempts.push(() => service.resolve!({ session }))
  attempts.push(() => service.resolve!())
  for (const attempt of attempts) {
    try {
      const policy = attempt()
      if (isSandboxMode(policy?.mode)) return policy.mode
    } catch {
      // A Host policy service can require a live Session; try the next form.
    }
  }
  return 'workspace-write'
}

function skillsPolicy(root: Context, sessionId: string, primaryRoot: string): SandboxExecutionPolicy {
  return { mode: skillsModeFor(root, sessionId), workspaceRoot: primaryRoot }
}

function skillsLive(
  origin: OriginRef,
  primaryRoot: string,
  policy: SandboxExecutionPolicy,
): RootLiveSession {
  return {
    // deriveRootFeatureScope/buildRootAdmission read only the origin/session
    // cwd/policy facts below; an observed cold Session has no live Session row.
    session: undefined as unknown as Session,
    hostSession: { id: origin.session, epoch: origin.epoch, header: { cwd: primaryRoot }, live: true },
    origin,
    sessionCwd: primaryRoot,
    effectiveCwd: primaryRoot,
    policy,
    primaryRoot: canonicalPath(primaryRoot),
  }
}

interface RootSkillsGate {
  readonly gate: FeatureGate
  readonly originFor: (primaryRoot: string, sessionId: string) => OriginRef
}

/**
 * Build a root-backed FeatureGate plus the origin binding that carries the
 * observed primary root into one package SkillsFeature.
 *
 * The origin object is the capability token: only origins minted here resolve
 * to a primary root, so the package feature cannot be smuggled an arbitrary
 * path or run outside the Registry operation snapshot.
 */
function createRootSkillsGate(root: Context): RootSkillsGate {
  const primaryRoots = new WeakMap<OriginRef, string>()
  const authorityDenied = <T = never>(message: string): Result<T> =>
    fail('authority-unavailable', message)

  const primaryFor = (origin: OriginRef): string | undefined => primaryRoots.get(origin)

  const liveOrigins = new WeakSet<OriginRef>()
  const isCurrent = (origin: OriginRef): boolean => {
    if (origin.hostRun !== productionIdentity(root).hostRun) return false
    const current = rootOriginOf(root, origin.session)
    return liveOrigins.has(origin) ? current.ok && current.value.epoch === origin.epoch : !current.ok
  }

  const requireAuthority = (
    origin: OriginRef,
    primaryRoot: string,
  ): Result<{
    readonly registry: MultiRootRegistry
    readonly scopeService: MultiRootScopeService
    readonly policy: SandboxExecutionPolicy
  }> => {
    if (!isCurrent(origin)) {
      return fail('session-stale', 'the skills origin is no longer current')
    }
    const registry = registryOf(root)
    if (registry === undefined || !registry.available || typeof registry.withOperation !== 'function') {
      return authorityDenied('the multi-root registry authority is unavailable for skills')
    }
    const scopeService = scopeServiceOf(root)
    if (scopeService === undefined || typeof scopeService.snapshot !== 'function') {
      return authorityDenied('the multi-root scope authority is unavailable for skills')
    }
    const policy = skillsPolicy(root, origin.session, primaryRoot)
    try {
      if (scopeService.snapshot(policy).authority !== 'available') {
        return authorityDenied('the multi-root registry authority is unavailable for skills')
      }
    } catch (error) {
      return authorityDenied(`the multi-root scope authority is unavailable for skills: ${error instanceof Error ? error.message : String(error)}`)
    }
    return ok({ registry, scopeService, policy })
  }

  const snapshotScope = (
    registry: MultiRootRegistry,
    scopeService: MultiRootScopeService,
    origin: OriginRef,
    primaryRoot: string,
    policy: SandboxExecutionPolicy,
    statuses: readonly RootStatus[],
    revision: number,
    available: boolean,
  ): Result<FeatureScope> => {
    let projected: FilesystemScope
    try {
      projected = typeof scopeService.resolveSnapshot === 'function'
        ? scopeService.resolveSnapshot(
          policy.mode,
          primaryRoot,
          statusScopeRoots(statuses),
          available && !rootScopeUnavailable(scopeService, policy),
        )
        : scopeService.snapshot(policy)
    } catch (error) {
      return authorityDenied(`the multi-root scope snapshot is unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (projected.authority !== 'available' || !available) {
      return authorityDenied('the multi-root registry authority is unavailable for skills')
    }
    return deriveRootFeatureScope({
      ctx: root,
      origin,
      live: skillsLive(origin, primaryRoot, policy),
      scopeSnapshot: projected,
      statuses,
      revision,
    })
  }

  const gate: FeatureGate = {
    async run<T>(
      request: FeatureAdmissionRequest,
      budget: Budget,
      body: (context: FeatureGateContext) => Promise<Result<T>>,
    ): Promise<Result<T>> {
      if (budget.signal.aborted) return fail('cancelled', 'the skills request was cancelled')
      const primaryRoot = primaryFor(request.origin)
      if (primaryRoot === undefined) {
        return fail('origin-required', 'the skills request has no root-bound Session origin')
      }
      const allowed = requireAuthority(request.origin, primaryRoot)
      if (!allowed.ok) return allowed
      const { registry, policy } = allowed.value
      const kind: RegistryOperationKind = rootOperationKindFor(request.operation, request.kind, request.tool)
      try {
        return await registry.withOperation(policy, kind, async operation => {
          if (budget.signal.aborted) return fail('cancelled', 'the skills request was cancelled')
          if (!isCurrent(request.origin)) return fail('session-stale', 'the skills origin changed in the queue')
          const scopeSnapshot = operation.scope
          if (scopeSnapshot.authority !== 'available') {
            return authorityDenied('the multi-root registry authority is unavailable for skills')
          }
          const statuses = registry.list(primaryRoot)
          const live = skillsLive(request.origin, primaryRoot, policy)
          const featureScope = deriveRootFeatureScope({
            ctx: root,
            origin: request.origin,
            live,
            scopeSnapshot,
            statuses,
            revision: operation.identity.revision,
            ...(request.tool === undefined ? {} : { tool: request.tool }),
          })
          if (!featureScope.ok) return featureScope
          const admission = buildRootAdmission({
            ctx: root,
            call: request.callId ?? randomUUID() as Id,
            origin: request.origin,
            live,
            featureScope: featureScope.value,
            scopeSnapshot,
            statuses,
            revision: operation.identity.revision,
          })
          return await body({
            origin: request.origin,
            admission,
            scope: featureScope.value,
          })
        })
      } catch (error) {
        return fail('operation-failed', `the root registry operation failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },

    async probe(origin: OriginRef): Promise<Result<FeatureScope>> {
      const primaryRoot = primaryFor(origin)
      if (primaryRoot === undefined) {
        return fail('origin-required', 'the skills request has no root-bound Session origin')
      }
      const allowed = requireAuthority(origin, primaryRoot)
      if (!allowed.ok) return allowed
      const { registry, scopeService, policy } = allowed.value
      if (typeof registry.snapshotView !== 'function') {
        return authorityDenied('the multi-root registry snapshot is unavailable for skills')
      }
      let snapshot
      try {
        snapshot = await registry.snapshotView(primaryRoot)
      } catch (error) {
        return authorityDenied(`the multi-root registry snapshot is unavailable for skills: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!isCurrent(origin)) return fail('session-stale', 'the skills origin changed during the snapshot')
      if (!snapshot.available) {
        return authorityDenied('the multi-root registry authority is unavailable for skills')
      }
      return snapshotScope(
        registry,
        scopeService,
        origin,
        primaryRoot,
        policy,
        snapshot.roots,
        snapshot.revision,
        snapshot.available,
      )
    },
  }

  const originFor = (primaryRoot: string, sessionId: string): OriginRef => {
    const current = rootOriginOf(root, sessionId)
    const origin: OriginRef = current.ok ? current.value : Object.freeze({
      session: sessionId as unknown as Id,
      epoch: sessionId as unknown as Id,
      hostRun: productionIdentity(root).hostRun,
    })
    if (current.ok) liveOrigins.add(origin)
    primaryRoots.set(origin, primaryRoot)
    return origin
  }

  return { gate, originFor }
}

function rootScopeUnavailable(scopeService: MultiRootScopeService, policy: SandboxExecutionPolicy): boolean {
  try {
    return scopeService.snapshot(policy).authority === 'unavailable'
  } catch {
    return true
  }
}

/**
 * Create the package SkillsFeature over the live root Registry/Scope authority.
 * The returned wrapper binds each request's observed primary root to an
 * immutable origin before entering the package feature.
 */
export function createProductionSkillsFeature(
  ctx: Context,
  options: ProductionSkillsFeatureOptions = {},
): ProductionSkillsFeature {
  const root = productionRootContext(ctx)
  const { gate, originFor } = createRootSkillsGate(root)
  const feature = createSkillsFeature({
    gate,
    fs: options.fs ?? createNodeContextFsPort() as unknown as ContextFsPort,
    ...(options.globalEnabled === undefined ? {} : { globalEnabled: options.globalEnabled }),
    ...(options.nowMonoMs === undefined ? {} : { nowMonoMs: options.nowMonoMs }),
    ...(options.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: options.defaultTimeoutMs }),
  })

  return {
    feature,
    async listCatalog(input) {
      const origin = originFor(input.primaryRoot, input.sessionId)
      return await feature.listCatalog({
        origin,
        sessionId: input.sessionId,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.budget === undefined ? {} : { budget: input.budget }),
        ...(input.nativeIds === undefined ? {} : { nativeIds: input.nativeIds }),
      })
    },
    async getInvocation(input) {
      const origin = originFor(input.primaryRoot, input.sessionId)
      return await feature.getInvocation({
        name: input.name,
        origin,
        sessionId: input.sessionId,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.budget === undefined ? {} : { budget: input.budget }),
      })
    },
    invalidate() { feature.invalidate() },
    dispose() { feature.dispose() },
  }
}
