/**
 * Shared feature admission gate for the S6-5 composition root.
 *
 * Features never touch the Authority, Registry, Store or lifecycle state
 * directly: every feature operation enters here, goes through the S6-4
 * ManagedHost execution frame (precheck, ordered Authority admission and
 * immutable scope projection), and receives only a read-only FeatureScope
 * projection for its own workflow decisions. A cached Ready/health value is
 * never an authorization ticket.
 */

import { opsProjection } from './managed-ops.ts'
import { randomUUID } from 'node:crypto'
import type {
  Admission,
  Budget,
  Denial,
  Hash,
  Id,
  Invocation,
  OriginRef,
  Relative,
  Result,
  U64,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { RootsView } from '@dsh-plugin-multi-root-workspace/application/views'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  effectiveAccess,
  type Access,
  type EffectiveAccess,
  type Mode,
  type Platform,
  type RootState,
  type SessionMode,
  type WorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'
import type { ExecutionScope } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import type { HostRequestContext, HostSession } from '@dsh-plugin-multi-root-workspace/hosts/commands'
import type { ManagedHost } from '../bootstrap.ts'

/** Minimal structural copy of the feature scope contract (features package export boundary). */
export type FeatureScopeRoot = Readonly<{
  id: Id
  path: string
  access: Access
  effective: EffectiveAccess
  alias?: string
  aliasId?: string
  skillsEnabled?: boolean
  addedAt?: string
  incarnation?: Id
}>

export type FeatureRegisteredRoot = Readonly<{
  id: Id
  path: string
  state: RootState
  access?: Access
  reason?: string
  denyBoundary?: string
  incarnation?: Id
}>

export type FeatureScope = Readonly<{
  origin: OriginRef
  session: Id
  sessionEpoch: Id
  hostRun: Id
  key: WorkspaceKey
  primaryRoot: string
  effectiveCwd: string
  platform: Platform
  mode: Mode
  sessionMode: SessionMode
  authority: 'available' | 'unavailable'
  revision: U64
  incarnation: Id
  roots: readonly FeatureScopeRoot[]
  registered: readonly FeatureRegisteredRoot[]
  writableRoots: readonly string[]
  deniedRoots: readonly string[]
  protectedHome?: string
  toolAccess?: Readonly<Record<string, 'read-only'>>
  toolAccessInvalid?: boolean
  activeTool?: string
  opsGeneration?: string
}>

export type FeatureAdmissionRequest = Readonly<{
  ssh?: Readonly<{ environment: Id; binding: Hash; deployment: Id }>
  origin: OriginRef
  operation: string
  kind?: string
  tool?: string
  targets?: readonly Relative[]
  argsHash?: Hash
  policyHash?: Hash
  limitsHash?: Hash
  approval?: Id
  callId?: Id
  parent?: Id
}>

export type FeatureGateContext = Readonly<{
  origin: OriginRef
  admission: Admission
  scope: FeatureScope
}>

export type FeatureGate = Readonly<{
  run<T>(
    request: FeatureAdmissionRequest,
    budget: Budget,
    body: (context: FeatureGateContext) => Promise<Result<T>>,
  ): Promise<Result<T>>
  probe(origin: OriginRef): Promise<Result<FeatureScope>>
}>

export type FeatureGateHost = Pick<ManagedHost, 'runManaged' | 'precheck' | 'enforcement' | 'binding'>

export type FeatureGateOptions = Readonly<{
  host: FeatureGateHost
  sessions: () => readonly HostSession[]
  rootsView: (context: HostRequestContext) => Promise<Result<RootsView>>
  nowMonoMs?: () => number
  opsGeneration?: () => string | undefined
  platform?: Platform
}>

const READ_KINDS = new Set(['read', 'list', 'stat', 'search', 'preview', 'download', 'inspect', 'wait', 'probe', 'status'])

function platformOf(value: Platform | undefined): Platform {
  if (value !== undefined) return value
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
}

function kindFor(operation: string, explicit: string | undefined): string {
  if (explicit !== undefined && explicit.length > 0) return explicit
  const suffix = operation.includes('.') ? operation.slice(operation.lastIndexOf('.') + 1) : operation
  return READ_KINDS.has(suffix) ? 'read' : 'write'
}

function currentSession(sessions: readonly HostSession[], origin: OriginRef): Result<HostSession> {
  const matches = sessions.filter(session => session.id === origin.session && session.epoch === origin.epoch && session.live !== false)
  if (matches.length !== 1) {
    return fail('session-stale', 'the feature invocation does not resolve to exactly one live Session epoch')
  }
  const session = matches[0]!
  if (typeof session.header?.cwd !== 'string' || session.header.cwd.length === 0) {
    return fail('session-stale', 'the live Session has no original cwd')
  }
  return ok({ ...session, live: true })
}

function requestContext(hostRun: Id, session: HostSession): HostRequestContext {
  return {
    run: hostRun,
    session,
    sessionEpoch: session.epoch,
    primaryRoot: session.header.cwd,
    requestSeq: 0,
    incarnation: session.epoch,
  }
}

function isoOf(value: U64): U64 {
  return value
}

function rootIncarnationOf(scope: ExecutionScope, rootId: Id): Id | undefined {
  const row = scope.roots.find(candidate => candidate.id === rootId)
  return row?.incarnation
}

function deriveFeatureScope(input: {
  scope: ExecutionScope
  view: RootsView
  origin: OriginRef
  session: HostSession
  platform: Platform
  opsGeneration?: string
}): Result<FeatureScope> {
  const { scope, view, origin, session, platform } = input
  if (view.key.store !== scope.key.store || view.key.primarySpelling !== scope.key.primarySpelling) {
    return fail('stale-authorization', 'the Registry view belongs to another WorkspaceKey')
  }
  const rowsById = new Map(view.rows.map(row => [row.id, row]))
  const roots: FeatureScopeRoot[] = scope.roots.map(root => {
    const row = rowsById.get(root.id)
    const effective = root.effective ?? (row?.effectiveAccess as EffectiveAccess | undefined) ?? effectiveAccess(root.access, scope.mode, scope.sessionMode)
    return {
      id: root.id,
      path: root.path,
      access: root.access,
      effective,
      ...(root.alias === undefined ? (row?.alias === undefined ? {} : { alias: row.alias }) : { alias: root.alias }),
      ...(row?.aliasId === undefined ? {} : { aliasId: row.aliasId }),
      ...(root.skillsEnabled === undefined ? (row === undefined ? {} : { skillsEnabled: row.skillsEnabled }) : { skillsEnabled: root.skillsEnabled }),
      ...(row?.addedAt === undefined || row.addedAt === '' ? {} : { addedAt: row.addedAt }),
      ...(rootIncarnationOf(scope, root.id) === undefined ? {} : { incarnation: rootIncarnationOf(scope, root.id)! }),
    }
  })
  const registered: FeatureRegisteredRoot[] = view.rows.map(row => ({
    id: row.id,
    path: row.path,
    state: row.state,
    access: row.access,
    ...(row.reason === undefined ? {} : { reason: row.reason }),
    ...(scope.roots.find(root => root.id === row.id)?.incarnation === undefined
      ? {}
      : { incarnation: scope.roots.find(root => root.id === row.id)!.incarnation! }),
  }))
  const viewIds = new Set(view.rows.map(row => row.id))
  for (const root of scope.roots) {
    if (!viewIds.has(root.id)) registered.push({ id: root.id, path: root.path, state: 'available', access: root.access, ...(root.incarnation === undefined ? {} : { incarnation: root.incarnation }) })
  }
  const revision = isoOf(view.version.rev)
  const incarnation = sha256Hex(canonicalJson({
    key: scope.key,
    origin,
    revision,
    roots: scope.roots.map(root => [root.id, root.path, root.access, root.incarnation ?? null]),
    authority: scope.authority,
  })) as unknown as Id
  return ok({
    origin,
    session: origin.session,
    sessionEpoch: origin.epoch,
    hostRun: origin.hostRun,
    key: scope.key,
    primaryRoot: scope.primaryRoot,
    effectiveCwd: view.effectiveCwd ?? session.header.cwd,
    platform,
    mode: scope.mode,
    sessionMode: scope.sessionMode,
    authority: scope.authority,
    revision,
    incarnation,
    roots,
    registered,
    writableRoots: [...scope.writableRoots],
    deniedRoots: [...scope.deniedRoots],
    ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
    ...(scope.toolAccess === undefined ? {} : { toolAccess: scope.toolAccess }),
    ...(scope.toolAccessInvalid === undefined ? {} : { toolAccessInvalid: scope.toolAccessInvalid }),
    ...(scope.activeTool === undefined ? {} : { activeTool: scope.activeTool }),
    ...(input.opsGeneration === undefined ? {} : { opsGeneration: input.opsGeneration }),
  })
}

function probeScope(input: {
  view: RootsView
  origin: OriginRef
  session: HostSession
  platform: Platform
  opsGeneration?: string
}): FeatureScope {
  const { view, origin, session, platform } = input
  const mode = view.mode
  const sessionMode = view.sessionMode
  const roots: FeatureScopeRoot[] = view.rows.filter(row => row.state === 'available').map(row => ({
    id: row.id,
    path: row.path,
    access: row.access,
    effective: (row.effectiveAccess as EffectiveAccess | undefined) ?? effectiveAccess(row.access, mode, sessionMode),
    alias: row.alias,
    ...(row.aliasId === undefined ? {} : { aliasId: row.aliasId }),
    skillsEnabled: row.skillsEnabled,
    ...(row.addedAt === '' ? {} : { addedAt: row.addedAt }),
  }))
  const registered: FeatureRegisteredRoot[] = view.rows.map(row => ({
    id: row.id,
    path: row.path,
    state: row.state,
    access: row.access,
    ...(row.reason === undefined ? {} : { reason: row.reason }),
  }))
  const revision = isoOf(view.version.rev)
  const incarnation = sha256Hex(canonicalJson({ key: view.key, origin, revision, roots: roots.map(root => [root.id, root.path, root.access]), authority: view.authority })) as unknown as Id
  return {
    origin,
    session: origin.session,
    sessionEpoch: origin.epoch,
    hostRun: origin.hostRun,
    key: view.key,
    primaryRoot: view.primaryRoot,
    effectiveCwd: view.effectiveCwd ?? session.header.cwd,
    platform,
    mode,
    sessionMode,
    authority: view.authority,
    revision,
    incarnation,
    roots,
    registered,
    writableRoots: [...view.writableRoots],
    deniedRoots: [...view.deniedRoots],
    ...(view.protectedHome === undefined ? {} : { protectedHome: view.protectedHome }),
    ...(input.opsGeneration === undefined ? {} : { opsGeneration: input.opsGeneration }),
  }
}

function copyAdmission(admission: Admission): Admission {
  return {
    call: admission.call,
    stamps: admission.stamps.map(stamp => ({ ...stamp, incarnations: [...stamp.incarnations] })),
    snapshot: admission.snapshot,
    rights: admission.rights.map(right => ({ target: { member: right.target.member, components: [...right.target.components] }, access: right.access })),
    deny: [...admission.deny],
  }
}

// Only a restriction: no code path removes it or obtains requirements from it.
const admissionOnly = new WeakSet<FeatureGateHost>()
export function requireFeatureAdmission(host: FeatureGateHost): void {
  admissionOnly.add(host)
}

/** Query only: whether the installed admission restriction is active. */
export function featureAdmissionRequired(host: FeatureGateHost): boolean {
  return admissionOnly.has(host)
}

/** Build the production feature gate over one managed HostRun. */
export function createManagedFeatureGate(options: FeatureGateOptions): FeatureGate {
  const { host } = options
  const platform = platformOf(options.platform)
  const opsGeneration = options.opsGeneration ?? (() => undefined)

  const loadView = async (
    origin: OriginRef, entry: 'probe' | 'run',
  ): Promise<Result<{ session: HostSession; view: RootsView; context: HostRequestContext }>> => {
    const restricted = admissionOnly.has(host)
    if (entry === 'probe' || restricted) {
      const precheck = host.precheck()
      if (!precheck.ok) return precheck
    }
    if (origin.hostRun !== host.binding.hostRun) {
      return fail('session-stale', 'the feature origin belongs to another HostRun')
    }
    const session = currentSession(options.sessions(), origin)
    if (!session.ok) return session
    if (restricted) {
      // This gate has neither an admission to probe nor a trusted per-operation
      // requirement. A management row cannot supply either, even on a ready Host.
      if (entry === 'probe') return fail('admission-required', 'a management view cannot authorize a feature scope', {
        contract: 'TGT-LOCAL-AUTH', scope: 'operation', remedy: 'obtain a live Authority admission for this exact invocation',
      })
      return fail('capability-condition-unavailable', 'tool does not match the installed requirement')
    }
    const context = requestContext(origin.hostRun, session.value)
    const view = await options.rootsView(context)
    if (!view.ok) return view
    return ok({ session: session.value, view: view.value, context })
  }

  const probe = async (origin: OriginRef): Promise<Result<FeatureScope>> => {
    const loaded = await loadView(origin, 'probe')
    if (!loaded.ok) return loaded
    const generation = opsGeneration()
    return ok(probeScope({
      view: loaded.value.view,
      origin,
      session: loaded.value.session,
      platform,
      ...(generation === undefined ? {} : { opsGeneration: generation }),
    }))
  }

  const run = async <T>(
    request: FeatureAdmissionRequest,
    budget: Budget,
    body: (context: FeatureGateContext) => Promise<Result<T>>,
  ): Promise<Result<T>> => {
    if (budget.signal.aborted) return fail('cancelled', 'the feature invocation was cancelled')
    if (admissionOnly.has(host)) {
      const projection = opsProjection(gate, request, budget, body)
      if (projection) return await projection
    }
    const loaded = await loadView(request.origin, 'run')
    if (!loaded.ok) return loaded
    if (loaded.value.context.session.epoch !== request.origin.epoch) {
      return fail('session-stale', 'the feature origin epoch changed before admission')
    }
    const call = request.callId ?? randomUUID() as Id
    const targets = request.targets === undefined ? [] : request.targets.map(target => ({
      member: target.member,
      components: [...target.components],
    }))
    const operation = request.operation
    const invocation: Invocation = {
      call,
      ...(request.parent === undefined ? {} : { parent: request.parent }),
      origin: request.origin,
      env: request.ssh === undefined
        ? { kind: 'local', namespace: sha256Hex(`feature-env:${operation}`) }
        : { kind: 'ssh', ...request.ssh },
      tool: request.tool ?? `feature:${operation}`,
      kind: kindFor(operation, request.kind),
      args: request.argsHash ?? sha256Hex(canonicalJson({ operation, targets })),
      ...(request.approval === undefined ? {} : { approval: request.approval }),
      policy: request.policyHash ?? sha256Hex('feature-policy'),
      limits: request.limitsHash ?? sha256Hex('feature-limits'),
      targets,
    }
    return await host.runManaged(invocation, budget, async handle => {
      const frame = host.enforcement.assertActive(handle)
      const current = currentSession(options.sessions(), request.origin)
      if (!current.ok) return current
      const view = await options.rootsView(requestContext(request.origin.hostRun, current.value))
      if (!view.ok) return view
      const generation = opsGeneration()
      const derived = deriveFeatureScope({
        scope: frame.scope,
        view: view.value,
        origin: request.origin,
        session: current.value,
        platform,
        ...(generation === undefined ? {} : { opsGeneration: generation }),
      })
      if (!derived.ok) return derived
      const context: FeatureGateContext = {
        origin: request.origin,
        admission: copyAdmission(frame.admission),
        scope: derived.value,
      }
      return await body(context)
    })
  }

  const gate: FeatureGate = { run, probe }
  return gate
}

/** Return a denial result unchanged, preserving all structured fields. */
export function copyDenial<T>(denial: Denial): Result<T> {
  return fail(denial.code, denial.message, denial)
}
