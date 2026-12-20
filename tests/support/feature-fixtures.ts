/**
 * Deterministic test-only fixtures for the S6-5 private feature entries.
 *
 * These fixtures exercise the shared logic and port contracts. They never
 * substitute for real Authority, Host, filesystem, Git or process evidence;
 * integration suites wire the production adapters and composition root.
 */

import { performance } from 'node:perf_hooks'
import {
  createStoreId,
  createWorkspaceKey,
  type Access,
  type EffectiveAccess,
  type Mode,
  type Platform,
  type RootState,
  type SessionMode,
  type WorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Admission,
  Budget,
  Denial,
  Id,
  OriginRef,
  Relative,
  Result,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { digestValue, type FeatureAdmissionRequest, type FeatureGate, type FeatureGateContext, type FeatureRegisteredRoot, type FeatureScope, type FeatureScopeRoot } from '../../packages/features/src/internal/contracts.ts'

export const asId = (value: string): Id => value as never
export const asU64 = (value: string): U64 => value as never

export function featureOrigin(overrides: Partial<Record<keyof OriginRef, string>> = {}): OriginRef {
  return {
    session: asId(overrides.session ?? 'session-feature'),
    epoch: asId(overrides.epoch ?? 'epoch-feature'),
    hostRun: asId(overrides.hostRun ?? 'run-feature'),
  }
}

export function featureKey(primary = '/workspace/primary', storeName = 'feature-store'): WorkspaceKey {
  const store = createStoreId(storeName)
  if (!store.ok) throw new Error(store.error.message)
  const key = createWorkspaceKey(store.value, primary)
  if (!key.ok) throw new Error(key.error.message)
  return key.value
}

export type FeatureRootSpec = {
  id?: string
  path: string
  access?: Access
  effective?: EffectiveAccess
  alias?: string
  aliasId?: string
  skillsEnabled?: boolean
  addedAt?: string
  incarnation?: string
  state?: RootState
  reason?: string
  denyBoundary?: string
}

export type FeatureScopeOverrides = {
  origin?: OriginRef
  session?: string
  sessionEpoch?: string
  hostRun?: string
  key?: WorkspaceKey
  primaryRoot?: string
  effectiveCwd?: string
  platform?: Platform
  mode?: Mode
  sessionMode?: SessionMode
  authority?: 'available' | 'unavailable'
  revision?: string
  incarnation?: string
  roots?: readonly FeatureRootSpec[]
  registered?: readonly FeatureRootSpec[]
  writableRoots?: readonly string[]
  deniedRoots?: readonly string[]
  protectedHome?: string
  toolAccess?: Readonly<Record<string, 'read-only'>>
  toolAccessInvalid?: boolean
  activeTool?: string
  opsGeneration?: string
}

export function featureScope(overrides: FeatureScopeOverrides = {}): FeatureScope {
  const primaryRoot = overrides.primaryRoot ?? '/workspace/primary'
  const origin = overrides.origin ?? featureOrigin({
    ...(overrides.session === undefined ? {} : { session: overrides.session }),
    ...(overrides.sessionEpoch === undefined ? {} : { epoch: overrides.sessionEpoch }),
    ...(overrides.hostRun === undefined ? {} : { hostRun: overrides.hostRun }),
  })
  const rootsSpec = overrides.roots ?? []
  const roots: FeatureScopeRoot[] = rootsSpec
    .filter(root => (root.state ?? 'available') === 'available')
    .map((root, index) => ({
      id: asId(root.id ?? `root-${index + 1}`),
      path: root.path,
      access: root.access ?? 'inherit',
      effective: root.effective ?? 'read-write',
      ...(root.alias === undefined ? {} : { alias: root.alias }),
      ...(root.aliasId === undefined ? {} : { aliasId: root.aliasId }),
      ...(root.skillsEnabled === undefined ? {} : { skillsEnabled: root.skillsEnabled }),
      ...(root.addedAt === undefined ? {} : { addedAt: root.addedAt }),
      ...(root.incarnation === undefined ? {} : { incarnation: asId(root.incarnation) }),
    }))
  const registeredSpec = overrides.registered ?? rootsSpec
  const registered: FeatureRegisteredRoot[] = registeredSpec.map((root, index) => ({
    id: asId(root.id ?? `root-${index + 1}`),
    path: root.path,
    state: root.state ?? 'available',
    ...(root.access === undefined ? {} : { access: root.access }),
    ...(root.reason === undefined ? {} : { reason: root.reason }),
    ...(root.denyBoundary === undefined ? {} : { denyBoundary: root.denyBoundary }),
    ...(root.incarnation === undefined ? {} : { incarnation: asId(root.incarnation) }),
  }))
  const writableRoots = overrides.writableRoots ?? roots.filter(root => root.effective !== 'read-only').map(root => root.path)
  const deniedRoots = overrides.deniedRoots ?? roots.filter(root => root.effective === 'read-only').map(root => root.path)
  return {
    origin,
    session: origin.session,
    sessionEpoch: origin.epoch,
    hostRun: origin.hostRun,
    key: overrides.key ?? featureKey(primaryRoot),
    primaryRoot,
    effectiveCwd: overrides.effectiveCwd ?? primaryRoot,
    platform: overrides.platform ?? (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'),
    mode: overrides.mode ?? 'native',
    sessionMode: overrides.sessionMode ?? 'workspace-write',
    authority: overrides.authority ?? 'available',
    revision: asU64(overrides.revision ?? '1'),
    incarnation: asId(overrides.incarnation ?? 'incarnation-1'),
    roots,
    registered,
    writableRoots,
    deniedRoots,
    ...(overrides.protectedHome === undefined ? {} : { protectedHome: overrides.protectedHome }),
    ...(overrides.toolAccess === undefined ? {} : { toolAccess: overrides.toolAccess }),
    ...(overrides.toolAccessInvalid === undefined ? {} : { toolAccessInvalid: overrides.toolAccessInvalid }),
    ...(overrides.activeTool === undefined ? {} : { activeTool: overrides.activeTool }),
    ...(overrides.opsGeneration === undefined ? {} : { opsGeneration: overrides.opsGeneration }),
  }
}

export function featureBudget(ms = 5_000): Budget {
  return { signal: new AbortController().signal, deadlineMonoMs: performance.now() + ms }
}

export type TestFeatureGateState = {
  admissions: FeatureAdmissionRequest[]
  revoke: boolean
  denyCode: string
  denyMessage: string
  scope: FeatureScope
  scopeFor?: (origin: OriginRef, request: FeatureAdmissionRequest) => Result<FeatureScope>
  onAdmit?: (request: FeatureAdmissionRequest, call: number) => Result<true> | void
  bodyCalls: number
}

export type TestFeatureGate = FeatureGate & { readonly state: TestFeatureGateState; setScope(scope: FeatureScope): void }

export function createTestFeatureGate(initial: FeatureScope = featureScope()): TestFeatureGate {
  const state: TestFeatureGateState = {
    admissions: [],
    revoke: false,
    denyCode: 'admission-denied',
    denyMessage: 'the test Authority denied this feature admission',
    scope: initial,
    bodyCalls: 0,
  }
  let callSequence = 0
  const gate: TestFeatureGate = {
    state,
    setScope(next) { state.scope = next },
    async probe() {
      if (state.revoke) return fail(state.denyCode, state.denyMessage)
      return ok(state.scope)
    },
    async run<T>(
      request: FeatureAdmissionRequest,
      budget: Budget,
      body: (context: FeatureGateContext) => Promise<Result<T>>,
    ): Promise<Result<T>> {
      if (budget.signal.aborted) return fail('cancelled', 'the feature admission was cancelled')
      if (!(performance.now() < budget.deadlineMonoMs)) return fail('timeout', 'the feature admission deadline elapsed')
      state.admissions.push(request)
      if (state.revoke) return fail(state.denyCode, state.denyMessage)
      if (request.origin.session !== state.scope.session
        || request.origin.epoch !== state.scope.sessionEpoch
        || request.origin.hostRun !== state.scope.hostRun) {
        return fail('session-stale', 'the feature admission origin no longer matches the live Session')
      }
      const checked = state.scopeFor?.(request.origin, request) ?? ok(state.scope)
      if (!checked.ok) return checked
      const onAdmit = state.onAdmit?.(request, state.admissions.length)
      if (onAdmit !== undefined && !onAdmit.ok) return onAdmit
      callSequence += 1
      const call = request.callId ?? asId(`feature-call-${callSequence}`)
      const rights = request.targets === undefined
        ? []
        : request.targets.map(target => ({
            target: { member: target.member, components: [...target.components] },
            access: request.kind === 'read' || request.kind === 'list' || request.kind === 'stat' || request.kind === 'search' || request.kind === 'preview' ? 'read' as const : 'write' as const,
          }))
      const admission: Admission = {
        call,
        stamps: [],
        snapshot: digestValue({ request, scope: checked.value.incarnation }),
        rights,
        deny: [],
      }
      state.bodyCalls += 1
      return await body({ origin: request.origin, admission, scope: checked.value })
    },
  }
  return gate
}

export function relativeTarget(member: string, components: readonly string[] = []): Relative {
  return { member: asId(member), components }
}

/** Assert one result and return its value, preserving the structured denial in the error. */
export function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
  return result.value
}

/** Assert a result failed with the exact structured code. */
export function denialCode(result: Result<unknown>): string {
  return result.ok ? 'ok' : result.error.code
}

export function denied(code: string, message = 'denied'): Result<never> {
  return fail(code, message)
}

export type FeatureDenial = Denial
