/**
 * Test-only fixtures for the execution adapter suites. They provide a
 * deterministic in-memory Admission authority and scope projections; real
 * filesystem, process and platform checks run in the integration suites.
 * Never used as product evidence.
 */

import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { isPathUnder, pathRelation } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Access,
  ClassifiedRoot,
  EscalationGrant,
  Hash,
  Id,
  Mode,
  Platform,
  ScopeRow,
  SessionMode,
  StoreId,
  WorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'
import { createStoreId, createWorkspaceKey, effectiveAccess } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Admission,
  AuthorityControlFacade,
  Budget,
  Invocation,
  Relative,
  Result,
  Stamp,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  createEnforcement,
  createExecutionScope,
  freezeExecutionScope,
  projectExecutionScope,
  type ExecutionEnforcement,
} from '@dsh-plugin-multi-root-workspace/execution/runtime'
import type { ExecutionScope } from '../../packages/execution/src/internal/scope.ts'
import type { SandboxPolicy } from '../../packages/execution/src/internal/dialects.ts'
import type { ProcessSandboxAdapter } from '../../packages/execution/src/runtime.ts'

export const asId = (value: string): Id => value as Id
export const asHash = (value: string): Hash => (/^[0-9a-f]{64}$/u.test(value) ? value as Hash : sha256Hex(value))
export const asStoreId = (value: string): StoreId => {
  const result = createStoreId(value)
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

export function testKey(primary = '/primary', store = 'store-execution-test'): WorkspaceKey {
  const created = createWorkspaceKey(asStoreId(store), primary)
  if (!created.ok) throw new Error(created.error.message)
  return created.value
}

export function testBudget(ms = 5_000): Budget {
  return { signal: new AbortController().signal, deadlineMonoMs: performance.now() + ms }
}

export type TestAuthorityState = {
  calls: Invocation[]
  revoked: boolean
  denyCode: string
  denyMessage: string
  admitOverride?: (invocation: Invocation, budget: Budget) => Promise<Result<Admission>> | Result<Admission>
}

export type TestAuthority = {
  readonly authority: Pick<AuthorityControlFacade, 'admit'>
  readonly state: TestAuthorityState
}

/** Deterministic Admission authority for shared logic and real-effect orchestration. */
export function createTestAuthority(overrides: Partial<TestAuthorityState> = {}): TestAuthority {
  const state: TestAuthorityState = {
    calls: [],
    revoked: false,
    denyCode: 'admission-denied',
    denyMessage: 'the test authority denied this invocation',
    ...overrides,
  }
  const ids = new Map<string, Id>()
  const idOf = (value: string): Id => {
    if (!ids.has(value)) ids.set(value, asId(value))
    return ids.get(value)!
  }
  const authority = {
    async admit(invocation: Invocation, budget: Budget): Promise<Result<Admission>> {
      state.calls.push(invocation)
      if (state.admitOverride !== undefined) return await state.admitOverride(invocation, budget)
      if (state.revoked) return fail(state.denyCode, state.denyMessage)
      if (budget.signal.aborted) return fail('cancelled', 'cancelled')
      const readOnly = ['read', 'list', 'stat', 'metadata'].includes(invocation.kind)
      const rights = invocation.targets.map(target => ({ target, access: readOnly ? 'read' as const : 'write' as const }))
      const stamp: Stamp = {
        hostRun: invocation.origin.hostRun,
        composition: asHash('composition'),
        compositionEpoch: '1' as Stamp['compositionEpoch'],
        capabilityEpoch: '1' as Stamp['capabilityEpoch'],
        registration: '1' as Stamp['registration'],
        gen: '1' as Stamp['gen'],
        rev: '0' as Stamp['rev'],
        incarnations: [],
      }
      const admission: Admission = {
        call: invocation.call,
        stamps: [stamp],
        snapshot: asHash(JSON.stringify({ call: invocation.call, targets: invocation.targets })),
        rights,
        deny: [],
      }
      ids.set(invocation.call, invocation.call)
      void idOf
      return ok(admission)
    },
  }
  return { authority, state }
}

export type TestOrigin = {
  session: Id
  epoch: Id
  hostRun: Id
}

export function testOrigin(): TestOrigin {
  return { session: asId(randomUUID()), epoch: asId(randomUUID()), hostRun: asId(randomUUID()) }
}

export type FixtureRoot = {
  id: string
  path: string
  access: Access
  effective?: ScopeRow['effective']
}

export type ScopeFixtureOptions = {
  primary: string
  roots?: readonly FixtureRoot[]
  mode?: Mode
  sessionMode?: SessionMode
  platform?: Platform
  authority?: 'available' | 'unavailable'
  toolAccess?: Readonly<Record<string, 'read-only'>>
  toolAccessInvalid?: boolean
  activeTool?: string
  parentCapped?: boolean
  dispatchCallId?: string
  escalation?: EscalationGrant
  protectedHome?: string
  key?: WorkspaceKey
  tempRoots?: readonly string[]
}

/** Build a domain-projected ExecutionScope from real or synthetic root paths. */
export function testScope(options: ScopeFixtureOptions): ExecutionScope {
  const platform = options.platform ?? (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux')
  const key = options.key ?? testKey(options.primary)
  const roots = options.roots ?? []
  const classified: ClassifiedRoot[] = roots.map((root, index) => ({
    key,
    rootRef: asId(root.id),
    id: asId(root.id),
    access: root.access,
    recordedPath: root.path,
    canonical: root.path,
    state: 'available',
    denyBoundary: root.path,
    position: index,
  }))
  const projected = projectExecutionScope({
    key,
    primaryRoot: options.primary,
    classified,
    mode: options.mode ?? 'enhanced',
    sessionMode: options.sessionMode ?? 'workspace-write',
    authority: options.authority ?? 'available',
    platform,
    ...(options.toolAccess === undefined ? {} : { toolAccess: options.toolAccess }),
    ...(options.toolAccessInvalid === undefined ? {} : { toolAccessInvalid: options.toolAccessInvalid }),
    ...(options.activeTool === undefined ? {} : { activeTool: options.activeTool }),
    ...(options.parentCapped === undefined ? {} : { parentCapped: options.parentCapped }),
    ...(options.dispatchCallId === undefined ? {} : { dispatchCallId: options.dispatchCallId }),
    ...(options.escalation === undefined ? {} : { escalation: options.escalation }),
    ...(options.protectedHome === undefined ? {} : { protectedHome: options.protectedHome }),
  })
  if (options.tempRoots === undefined) return projected
  return freezeExecutionScope({ ...projected, tempRoots: [...options.tempRoots] })
}

/** Build a simple scope directly for provider unit tests. */
export function directScope(options: {
  primary: string
  roots?: readonly { id: string; path: string; access: Access }[]
  mode?: Mode
  sessionMode?: SessionMode
  platform?: Platform
  authority?: 'available' | 'unavailable'
  writableRoots?: readonly string[]
  deniedRoots?: readonly string[]
  protectedHome?: string
  toolAccess?: Readonly<Record<string, 'read-only'>>
  activeTool?: string
  escalation?: EscalationGrant
  dispatchCallId?: string
}): ExecutionScope {
  const roots = (options.roots ?? []).map(root => ({
    id: asId(root.id),
    path: root.path,
    access: root.access,
    effective: effectiveAccess(root.access, options.mode ?? 'enhanced', options.sessionMode ?? 'workspace-write'),
  }))
  const writable = options.writableRoots ?? roots
    .filter(root => (options.sessionMode ?? 'workspace-write') !== 'read-only' ? root.access !== 'read-only' : root.access === 'read-write')
    .map(root => root.path)
  const denied = options.deniedRoots ?? roots.filter(root => root.access === 'read-only').map(root => root.path)
  return createExecutionScope({
    key: testKey(options.primary),
    primaryRoot: options.primary,
    roots,
    writableRoots: writable,
    deniedRoots: denied,
    authority: options.authority ?? 'available',
    mode: options.mode ?? 'enhanced',
    sessionMode: options.sessionMode ?? 'workspace-write',
    platform: options.platform ?? (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'),
    ...(options.protectedHome === undefined ? {} : { protectedHome: options.protectedHome }),
    ...(options.toolAccess === undefined ? {} : { toolAccess: options.toolAccess }),
    ...(options.activeTool === undefined ? {} : { activeTool: options.activeTool }),
    ...(options.escalation === undefined ? {} : { escalation: options.escalation }),
    ...(options.dispatchCallId === undefined ? {} : { dispatchCallId: options.dispatchCallId }),
  })
}

/** Resolve invocation targets for paths relative to the frozen scope. */
export function targetsForPaths(scope: ExecutionScope, paths: readonly string[]): Relative[] {
  const targets: Relative[] = []
  for (const path of paths) {
    const root = scope.roots.find(candidate => isPathUnder(path, candidate.path, scope.platform))
    if (root === undefined) continue
    const suffix = path.slice(root.path.length).replace(/^[\\/]+/u, '')
    const components = suffix === '' ? [] : suffix.split(scope.platform === 'win32' ? /[\\/]+/u : /\/+/u).filter(Boolean)
    if (!targets.some(target => target.member === root.id && target.components.join('/') === components.join('/'))) {
      targets.push({ member: root.id, components })
    }
  }
  return targets
}

export function testInvocation(options: {
  origin?: TestOrigin
  call?: Id
  tool?: string
  kind?: string
  targets?: readonly Relative[]
  approval?: Id
  parent?: Id
  policy?: Hash
  limits?: Hash
  args?: Hash
} = {}): Invocation {
  const origin = options.origin ?? testOrigin()
  return {
    call: options.call ?? asId(randomUUID()),
    ...(options.parent === undefined ? {} : { parent: options.parent }),
    origin,
    env: { kind: 'local', namespace: asHash('namespace') },
    tool: options.tool ?? 'write',
    kind: options.kind ?? 'write',
    args: options.args ?? asHash('args'),
    ...(options.approval === undefined ? {} : { approval: options.approval }),
    policy: options.policy ?? asHash('policy'),
    limits: options.limits ?? asHash('limits'),
    targets: options.targets ?? [],
  }
}

export function invocationBuilder(scope: ExecutionScope, options: {
  origin?: TestOrigin
  tool?: string
  kind?: string
  approval?: Id
  parent?: Id
  policy?: Hash
  limits?: Hash
} = {}): (paths: readonly string[], tool?: string, kind?: string) => Result<Invocation> {
  return (paths, tool, kind) => {
    const targets = targetsForPaths(scope, paths)
    return ok(testInvocation({
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      tool: tool ?? options.tool ?? 'write',
      kind: kind ?? options.kind ?? 'write',
      targets,
      ...(options.approval === undefined ? {} : { approval: options.approval }),
      ...(options.parent === undefined ? {} : { parent: options.parent }),
      ...(options.policy === undefined ? {} : { policy: options.policy }),
      ...(options.limits === undefined ? {} : { limits: options.limits }),
    }))
  }
}

export type FixtureEnforcement = {
  readonly enforcement: ExecutionEnforcement
  setScope: (scope: ExecutionScope) => void
  scope: () => ExecutionScope
}

export function createFixtureEnforcement(authority: TestAuthority, initialScope: ExecutionScope): FixtureEnforcement {
  let current = initialScope
  const enforcement = createEnforcement({
    authority: authority.authority,
    resolveScope: () => ok(current),
  })
  return {
    enforcement,
    setScope(scope) { current = scope },
    scope: () => current,
  }
}

export type RecordingSandbox = ProcessSandboxAdapter & {
  readonly calls: { confine: { argv: readonly string[]; policy: SandboxPolicy; signal?: AbortSignal }[]; restricted: { deniedRoots: readonly string[]; protectedHome?: string }[]; clamped: { deniedRoots: readonly string[]; clampRoot: string }[] }
}

export function recordingSandbox(prefix?: readonly string[]): RecordingSandbox {
  const calls: RecordingSandbox['calls'] = { confine: [], restricted: [], clamped: [] }
  return {
    calls,
    confine(argv, policy, signal) {
      calls.confine.push({ argv: [...argv], policy, ...(signal === undefined ? {} : { signal }) })
      return { argv: [...argv] }
    },
    restrictedArgvPrefix(_policy, deniedRoots, signal, protectedHome) {
      calls.restricted.push({
        deniedRoots: [...deniedRoots],
        ...(protectedHome === undefined ? {} : { protectedHome }),
      })
      void signal
      return prefix === undefined ? [] : [...prefix]
    },
    clampedArgvPrefix(_policy, deniedRoots, clampRoot, signal) {
      calls.clamped.push({ deniedRoots: [...deniedRoots], clampRoot })
      void signal
      return prefix === undefined ? [] : [...prefix]
    },
  }
}

export function treeContainsPath(parent: string, child: string, platform: Platform): boolean {
  return pathRelation(child, parent, platform) !== 'disjoint'
}
