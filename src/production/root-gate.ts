/**
 * Root FeatureGate adapter.
 *
 * The root MultiRootRegistry/MultiRootScope pair remains the single DSH-state
 * authority compatibility adapter. This module only translates that live root
 * state into the package feature ports:
 *
 * - session origin/policy/effective cwd come from `ctx.sessions` and
 *   `ctx.sandboxPolicy` through the existing session-directory helpers;
 * - a selected installation uses its own managed gate and ordered private
 *   projection. Its management rows are display metadata only;
 * - uninstalled contexts retain the compatibility Registry operation path.
 */

import { bindDelivery, holdDelivery } from './managed-delivery.ts'
import { invalidateDisplays, observeDisplay, watchRevision } from './managed-display.ts'
import { disposeInstalledAuthority, installedAuthority } from './installed-authority.ts'
import { installedSessionRef, isSessionSource, removeInstalledSession, sessionProposalSource, sessionProposalRef } from './managed-session-ids.ts'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { performance } from 'node:perf_hooks'
import { symbols, type Context } from '@deepseek-ai/cordis'
import { captureLiveAuthority, requireSupervisedSsh, reserveSupervisedSshCall, type ManagedHost } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { isMultiRootProvider } from '../providers.ts'
import { supervisedRemoteReader } from '@dsh-plugin-multi-root-workspace/features/remote'
import { sshDispatcher, type SshAdapter, type SshOrder } from './managed-ssh.ts'
import { canonicalPath } from '@deepseek-ai/dsh-sandbox'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import {
  effectiveAccess,
  isValidUuid,
  type Access,
  type EffectiveAccess,
  type EffectiveScope,
  type Mode,
  type Platform,
  type RootState,
  type ScopeRow,
  type SessionMode,
  type WorkspaceKey,
} from '@dsh-plugin-multi-root-workspace/domain'
import {
  fail,
  ok,
  type Admission,
  type ExecutionProjection,
  type ExecutionRow,
  type SshAdmission,
  type AuthorityControlFacade,
  type Budget,
  type Hash,
  type Id,
  type Invocation,
  type Origin,
  type OriginRef,
  type Relative,
  type RemoteGrantRecord,
  type Result,
  type Stamp,
  type U64,
  type ManagementView,
  type View,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { createRootsView, type RootsView } from '@dsh-plugin-multi-root-workspace/application/views'
import { activeOperationFrame, createExecutionScope, type ExecutionScope, type OperationView } from '@dsh-plugin-multi-root-workspace/execution/runtime'
import type { HostRequestContext, HostSession } from '@dsh-plugin-multi-root-workspace/hosts/commands'
import { effectiveDirectory } from '../compat/session-directory.ts'
import type { RegistryOperationKind } from '../registry-operation.ts'
import type { MultiRootRegistry, RegistrySnapshotView } from '../registry.ts'
import { reservedRootBoundary, type RootStatus } from '../roots.ts'
import type { AdditionalWorkspaceRoot, FilesystemScope, MultiRootScopeService } from '../scope.ts'
import { productionIdentity, productionPlatform } from './identity.ts'
import { productionRootContext } from './root-context.ts'

/** Structural package FeatureScope vocabulary (features package boundary). */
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

export interface FeatureGate {
  run<T>(
    request: FeatureAdmissionRequest,
    budget: Budget,
    body: (context: FeatureGateContext) => Promise<Result<T>>,
  ): Promise<Result<T>>
  probe(origin: OriginRef): Promise<Result<FeatureScope>>
}

/** One live root Session resolved together with its policy and origin facts. */
export type RootLiveSession = Readonly<{
  readonly session: Session
  readonly hostSession: HostSession
  readonly origin: OriginRef
  readonly sessionCwd: string
  readonly effectiveCwd: string
  readonly policy: SandboxExecutionPolicy
  readonly primaryRoot: string
}>

interface RootSessionStore {
  get?(id: SessionId): Session | undefined
  list?(): readonly Session[]
}

interface RootPolicyService {
  resolve(request?: { readonly session: Session }): SandboxExecutionPolicy
}

const sessionEpochs = new WeakMap<Session, Id>()
type RemoteLifetime = { primary: string; primaryRoot: string; cwd: string; epoch: Id; controller: AbortController; policy: string; limits: string }
const remoteSessions = new WeakMap<Context, Map<string, RemoteLifetime>>()

function withdrawSession(root: Context, id: string, lifetime: RemoteLifetime) {
  const sessions = remoteSessions.get(root)
  if (sessions?.get(id) === lifetime) sessions.delete(id)
  lifetime.controller.abort()
}

function observeSession(root: Context, id: string, session: Session | undefined) {
  const previous = remoteSessions.get(root)?.get(id)
  if (previous && (!session || session.id !== id || sessionEpochs.get(session) !== previous.epoch)) {
    withdrawSession(root, id, previous)
  }
}

const observedRoots = new WeakSet<Context>()
const authorityRefs = new WeakMap<RootLiveSession, OriginRef>()

function sessionsOf(ctx: Context): RootSessionStore | undefined {
  const sessions = ctx.get('sessions' as never) as RootSessionStore | undefined
  if (sessions && !observedRoots.has(ctx)) {
    // A detached Session object can itself be entered again on newer hosts.
    const on = ctx.on as unknown as (event: string, fn: (session: Session) => void, options: { global: boolean }) => unknown
    on.call(ctx, 'session/created', session => observeSession(ctx, session.id, session), { global: true })
    on.call(ctx, 'session/disposed', session => {
      const epoch = sessionEpochs.get(session)
      sessionEpochs.delete(session)
      const remote = remoteSessions.get(ctx)?.get(session.id)
      if (remote && remote.epoch === epoch) withdrawSession(ctx, session.id, remote)
      const host = installedAuthority(ctx)?.host
      if (host && epoch) {
        const binding = removeInstalledSession(host, session, epoch)
        if (!binding) return
        const disconnect = async () => {
          if (binding.current()) await host.facade.disconnect()
        }
        void host.facade.unbindOrigin(binding.wire, {
          signal: AbortSignal.timeout(5000), deadlineMonoMs: performance.now() + 5000,
        }).then(result => result.ok ? undefined : disconnect(), disconnect).catch(() => {
          if (binding.current()) return disposeInstalledAuthority(ctx)
        })
      }
    }, { global: true })
    observedRoots.add(ctx)
  }
  return sessions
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

/** Stable epoch for a root DSH Session (the live Session identity itself). */
export function rootSessionEpoch(session: Session): Id {
  if (typeof session.id !== 'string' || session.id.length === 0) return '' as Id
  let epoch = sessionEpochs.get(session)
  if (epoch === undefined) {
    epoch = randomUUID() as Id
    sessionEpochs.set(session, epoch)
  }
  return epoch
}

function rootSessionCwd(session: Session): string | undefined {
  try {
    const cwd = session.header?.cwd
    return typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined
  } catch {
    return undefined
  }
}

function rootSessionEffectiveCwd(ctx: Context, session: Session, fallback: string): string {
  try {
    const cwd = effectiveDirectory(ctx, session)
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : fallback
  } catch {
    return fallback
  }
}

/** Map the live root sessions to the package HostSession view. */
export function rootHostSessions(ctx: Context): readonly HostSession[] {
  const root = productionRootContext(ctx)
  const sessions = sessionsOf(root)
  if (sessions === undefined) return []
  let list: readonly Session[]
  try {
    list = typeof sessions.list === 'function' ? sessions.list() : []
  } catch {
    return []
  }
  const tracked = remoteSessions.get(root)
  if (tracked?.size && typeof sessions.list === 'function') {
    const live = new Map(list.map(session => [String(session.id), session]))
    for (const id of [...tracked.keys()]) observeSession(root, id, live.get(id))
  }
  const result: HostSession[] = []
  for (const session of list) {
    const epoch = rootSessionEpoch(session)
    if (epoch.length === 0) continue
    const cwd = rootSessionCwd(session) ?? ''
    result.push({ id: session.id as unknown as Id, epoch, header: { cwd }, live: true })
  }
  return result
}

/** Resolve one live root Session by id into its normalized origin. */
export function rootOriginOf(ctx: Context, sessionId: string): Result<OriginRef> {
  const root = productionRootContext(ctx)
  const sessions = sessionsOf(root)
  if (sessions === undefined || typeof sessions.get !== 'function') {
    observeSession(root, sessionId, undefined)
    return fail('session-stale', 'the sessions service is unavailable')
  }
  let session: Session | undefined
  try {
    session = sessions.get(sessionId as unknown as SessionId)
  } catch {
    session = undefined
  }
  observeSession(root, sessionId, session)
  if (session === undefined) return fail('session-stale', `session "${sessionId}" is not live`)
  const epoch = rootSessionEpoch(session)
  if (epoch.length === 0) return fail('session-stale', 'the live Session has no identity')
  if (session.id !== sessionId) return fail('session-stale', 'the live Session id does not match the request')
  const ref = { session: session.id as unknown as Id, epoch, hostRun: productionIdentity(root).hostRun }
  const host = installedAuthority(root)?.host
  return ok(host ? sessionProposalSource(host, session, ref) : ref)
}

/** Resolve and validate one live root Session against a caller origin. */
export function resolveRootLiveSession(ctx: Context, origin: OriginRef): Result<RootLiveSession> {
  const root = productionRootContext(ctx)
  if (typeof origin.session !== 'string' || origin.session.length === 0
    || typeof origin.epoch !== 'string' || origin.epoch.length === 0) {
    return fail('session-stale', 'the feature origin has no live Session identity')
  }
  const identity = productionIdentity(root)
  if (origin.hostRun !== identity.hostRun) {
    return fail('session-stale', 'the feature origin belongs to another HostRun')
  }
  const sessions = sessionsOf(root)
  if (sessions === undefined || typeof sessions.get !== 'function') {
    observeSession(root, origin.session, undefined)
    return fail('session-stale', 'the sessions service is unavailable')
  }
  let session: Session | undefined
  try {
    session = sessions.get(origin.session as unknown as SessionId)
  } catch {
    session = undefined
  }
  observeSession(root, origin.session, session)
  if (session === undefined) return fail('session-stale', 'the feature invocation does not resolve to one live Session')
  const epoch = rootSessionEpoch(session)
  if (epoch === '' || origin.epoch !== epoch || String(session.id) !== origin.session) {
    return fail('session-stale', 'the feature origin epoch does not match the live Session')
  }
  // A second request can observe a transient loss while an earlier lease is quiet.
  // Never retire a replacement that was created during policy resolution.
  const observed = remoteSessions.get(root)?.get(origin.session)
  const withdraw = () => {
    if (observed?.epoch === epoch) withdrawSession(root, origin.session, observed)
  }
  const stale = (message: string) => {
    withdraw()
    return fail<never>('session-stale', message)
  }
  const sessionCwd = rootSessionCwd(session)
  if (sessionCwd === undefined) return stale('the live Session has no original cwd')
  let primaryRoot: string
  try {
    primaryRoot = canonicalPath(sessionCwd)
  } catch {
    return stale('the live Session origin cwd cannot be canonicalized')
  }
  let policy: SandboxExecutionPolicy
  try {
    const service = policyServiceOf(root)
    if (!service || typeof service.resolve !== 'function') {
      return stale('the live Session policy cannot be resolved: sandboxPolicy is unavailable')
    }
    policy = structuredClone(service.resolve({ session }))
  } catch (error) {
    return stale(`the live Session policy cannot be resolved: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (policy === null || typeof policy !== 'object' || typeof policy.mode !== 'string' || typeof policy.workspaceRoot !== 'string') {
    return stale('the live Session policy is incomplete')
  }
  const normalized: OriginRef = Object.freeze({ session: origin.session, epoch, hostRun: identity.hostRun })
  const live: RootLiveSession = {
    session,
    hostSession: { id: origin.session, epoch, header: { cwd: sessionCwd }, live: true },
    origin: normalized,
    sessionCwd,
    effectiveCwd: rootSessionEffectiveCwd(root, session, sessionCwd),
    policy,
    primaryRoot,
  }
  const host = installedAuthority(root)?.host
  if (host) {
    const ref = installedSessionRef(host, session, normalized, () => {
      try {
        return installedAuthority(root)?.host === host && sessionEpochs.get(session) === epoch &&
          String(session.id) === normalized.session && sessionsOf(root)?.get?.(session.id) === session
      } catch { return false }
    })
    if (!ref.ok) {
      withdraw()
      return ref
    }
    authorityRefs.set(live, ref.value)
  }
  if (observed?.epoch === epoch) {
    try {
      if (observed.primary !== sessionCwd || observed.primaryRoot !== primaryRoot || observed.cwd !== live.effectiveCwd ||
        observed.policy !== sha256Hex(canonicalJson(live.policy))) withdraw()
    } catch { withdraw() }
  }
  return ok(live)
}

/** Reject stale queued work before admission or publication, never during an admitted body. */
export function recheckLiveSession(root: Context, previous: RootLiveSession): Result<RootLiveSession> {
  const current = resolveRootLiveSession(root, previous.origin)
  if (!current.ok) return current
  const live = current.value
  if (authorityRefs.get(live) !== authorityRefs.get(previous)) {
    return fail('authority-changed', 'the Session belongs to another Authority connection')
  }
  if (live.session !== previous.session || live.sessionCwd !== previous.sessionCwd
    || live.effectiveCwd !== previous.effectiveCwd || live.primaryRoot !== previous.primaryRoot
    || live.policy.mode !== previous.policy.mode || live.policy.workspaceRoot !== previous.policy.workspaceRoot
    || live.policy.sessionId !== previous.policy.sessionId
    || JSON.stringify(live.policy.additionalWritableRoots) !== JSON.stringify(previous.policy.additionalWritableRoots)) {
    return fail('session-stale', 'the live Session or sandbox policy changed while awaiting the Registry')
  }
  return current
}

function rootWorkspaceKey(ctx: Context, sessionCwd: string): WorkspaceKey {
  return { store: productionIdentity(ctx).store, primarySpelling: sessionCwd }
}

export function managedSessionOrigin(ctx: Context, live: RootLiveSession): Origin {
  const ref = authorityRefs.get(live)
  if (!ref && installedAuthority(ctx)?.host) throw new Error('missing installed Session binding')
  return {
    ...(ref ?? live.origin),
    key: rootWorkspaceKey(ctx, live.sessionCwd),
    agent: (ref ?? live.origin).session,
    cwd: live.effectiveCwd,
    policy: sha256Hex(canonicalJson({
      mode: live.policy.mode, workspaceRoot: live.policy.workspaceRoot,
      additionalWritableRoots: live.policy.additionalWritableRoots ?? [],
    })),
  }
}

type Installed = NonNullable<ReturnType<typeof installedAuthority>>

/** Retain the selected transport. A reconnect to the same run cannot complete an earlier request. */
function installedChannel(
  root: Context, startup: Installed, host: NonNullable<Installed['host']>, identity: NonNullable<Installed['identity']>,
) {
  const { facade } = host
  const capture = (budget: Budget) => {
    const connected = captureLiveAuthority(host)
    return (): Result<true> => {
      const within = checkBudget(budget)
      if (!within.ok) return within
      // Preserve the original receipt channel when business readiness has been fenced.
      if (!startup.policyCurrent?.()) return fail('authority-unavailable', 'the installed protection policy changed')
      if (installedAuthority(root) !== startup || startup.retired || startup.host !== host || startup.identity !== identity ||
        productionIdentity(root) !== identity || !isDeepStrictEqual(host.profile, identity.profile) ||
        host.profile.run !== identity.hostRun || host.profile.store !== identity.store || !connected() ||
        host.generation !== identity.generation || host.facade !== facade || facade.generation !== identity.generation) {
        return fail('authority-changed', 'the managed HostRun is no longer connected to the original Authority')
      }
      return ok(true)
    }
  }
  return { facade, capture }
}

// A view carries no execution rights. Retain only the checks needed to
// discard a superseded display between the transport reply and its consumer.
const managementReads = new WeakMap<ManagementView, {
  root: Context; live: RootLiveSession; current: () => boolean
}>()

/** Shared display-only result, in management row order. Never use it for execution. */
export function managedDisplayAccess(
  ctx: Context, origin: OriginRef, view: ManagementView,
): readonly ('read-write' | 'unavailable')[] {
  const root = productionRootContext(ctx)
  const startup = installedAuthority(root)
  const controller = startup?.management
  const read = managementReads.get(view)
  const offer = () => {
    if (!read || read.root !== root || !startup || !controller || !read.current() ||
      !isDeepStrictEqual(controller.host.binding.profile, startup.identity?.profile) ||
      !isDeepStrictEqual(origin, read.live.origin)) return false
    const live = recheckLiveSession(root, read.live)
    if (!live.ok || live.value.policy.mode !== 'workspace-write' ||
      !isDeepStrictEqual(rootWorkspaceKey(root, live.value.sessionCwd), view.key) ||
      !startup.currentRegistration?.(controller.host, view.key, view.version)) return false
    const health = controller.host.precheck()
    return health.ok && health.value.effective === (startup.launch.enhanced ? 'enhanced' : 'native') &&
      controller.canOfferWrite(origin.session) === true && read.current() && recheckLiveSession(root, read.live).ok
  }
  const write = offer()
  return view.rows.map(({ member, incarnation, restoreRequired }, index) =>
    write && member.state === 'available' && member.access === 'read-write' && restoreRequired === false &&
      incarnation === view.version.incarnations[index] ? 'read-write' : 'unavailable')
}

/** Resolve and bind one real Host Session. The caller supplies no workspace or policy. */
export function readInstalledRoots(ctx: Context, ref: OriginRef, budget: Budget, method: 'management'): Promise<Result<ManagementView>>
export function readInstalledRoots(ctx: Context, ref: OriginRef, budget: Budget, method: 'list' | 'refresh'): Promise<Result<View>>
export async function readInstalledRoots(
  ctx: Context, ref: OriginRef, budget: Budget, method: 'list' | 'refresh' | 'management',
): Promise<Result<View | ManagementView>> {
  const root = productionRootContext(ctx)
  const startup = installedAuthority(root)
  const host = startup?.host
  if (!host || startup.identity !== productionIdentity(root)) return fail('authority-unavailable', 'managed HostRun unavailable')
  const identity = startup.identity
  const { facade, capture } = installedChannel(root, startup, host, identity)
  const controller = startup.management
  const binding = controller?.host.binding
  const currentHost = capture(budget)
  const live = resolveRootLiveSession(root, ref)
  if (!live.ok) return live
  const initial = currentHost()
  if (!initial.ok) return initial
  const origin = managedSessionOrigin(root, live.value)
  const bound = await facade.bindOrigin(origin, budget)
  if (!bound.ok) return bound
  const current = recheckLiveSession(root, live.value)
  if (!current.ok) return current
  const beforeRead = currentHost()
  if (!beforeRead.ok) return beforeRead
  const result = await facade[method](origin, budget)
  if (!result.ok) return result
  const final = recheckLiveSession(root, live.value)
  if (!final.ok) return final
  const beforePublish = currentHost()
  if (!beforePublish.ok) return beforePublish
  if (result.value.key.store !== origin.key.store ||
    result.value.key.primarySpelling !== origin.key.primarySpelling || result.value.version.gen !== host.generation ||
    result.value.version.hostRun !== origin.hostRun) return fail('authority-changed', 'the managed view belongs to a different origin')
  if (controller) invalidateDisplays(controller.host, result.value)
  if (method === 'management' && controller && 'kind' in result.value && result.value.kind === 'management') {
    const view = result.value
    const original = structuredClone(view)
    managementReads.set(view, {
      root, live: live.value,
      current: () => startup.management === controller && controller.host.binding === binding &&
        currentHost().ok && isDeepStrictEqual(view, original),
    })
  }
  return result
}

function revisionU64(revision: number): U64 {
  return String(Number.isSafeInteger(revision) && revision > 0 ? revision : 0) as U64
}

/** Stable U64 generation derived from the live root registry epoch. */
export function rootAuthorityGeneration(ctx: Context): U64 {
  const registry = registryOf(productionRootContext(ctx))
  const epoch = registry?.epoch
  if (typeof epoch !== 'string' || epoch.length === 0) return '0' as U64
  return BigInt('0x' + sha256Hex(epoch).slice(0, 16)).toString() as U64
}

function compositionHash(ctx: Context): Hash {
  const identity = productionIdentity(ctx)
  return sha256Hex(canonicalJson({
    domain: 'multi-root-root-composition.v1',
    profile: identity.profile.id,
    store: identity.store,
    artifact: identity.artifact,
    install: identity.install,
    config: identity.config,
    connection: identity.connection,
  }))
}

function stampFor(
  ctx: Context,
  origin: OriginRef,
  revision: number,
  incarnationIds: readonly Id[] = [],
): Stamp {
  return {
    hostRun: origin.hostRun,
    composition: compositionHash(ctx),
    compositionEpoch: '1' as U64,
    capabilityEpoch: '1' as U64,
    registration: '1' as U64,
    gen: rootAuthorityGeneration(ctx),
    rev: revisionU64(revision),
    incarnations: [...incarnationIds],
  }
}

function statusRecordedGrant(status: RootStatus): string | undefined {
  const recorded = status.recordedPath ?? status.readOnlyRecordedPath ?? status.readWriteRecordedPath
  return typeof recorded === 'string' && recorded.length > 0 ? recorded : undefined
}

/** Translate root statuses into the scope projection input (no new grant). */
export function statusScopeRoots(statuses: readonly RootStatus[]): readonly AdditionalWorkspaceRoot[] {
  return statuses.flatMap(status => {
    const recorded = statusRecordedGrant(status)
    if ((status.state === 'invalid' && status.invalidReason === undefined) || recorded === undefined) return []
    return [{
      id: status.id,
      path: status.path,
      recordedPath: recorded,
      access: status.access,
      ...(status.state === 'available' ? {} : { withheld: true }),
      ...(status.alias === undefined ? {} : { alias: status.alias }),
    }]
  })
}

function toolFactsOf(ctx: Context, activeTool: string | undefined): Pick<FeatureScope, 'toolAccess' | 'toolAccessInvalid' | 'activeTool'> {
  const service = scopeServiceOf(ctx)
  if (service === undefined) return {}
  let caps: readonly string[] = []
  try {
    caps = typeof service.toolCaps === 'function' ? service.toolCaps() : []
  } catch {
    caps = []
  }
  const toolAccess = caps.length > 0
    ? Object.fromEntries(caps.map(name => [name, 'read-only' as const])) as Readonly<Record<string, 'read-only'>>
    : undefined
  const invalid = service.toolAccessInvalid === true
  let active: string | undefined
  if (activeTool !== undefined && typeof service.capsTool === 'function') {
    try {
      if (service.capsTool(activeTool)) active = activeTool
    } catch {
      // Tool caps are advisory projection facts; resolution failures stay closed via toolAccessInvalid.
    }
  }
  return {
    ...(toolAccess === undefined ? {} : { toolAccess }),
    ...(invalid ? { toolAccessInvalid: true } : {}),
    ...(active === undefined ? {} : { activeTool: active }),
  }
}

/** Derive a read-only FeatureScope from one root scope projection + status list. */
export function deriveRootFeatureScope(input: {
  readonly ctx: Context
  readonly origin: OriginRef
  readonly live: RootLiveSession
  readonly scopeSnapshot: FilesystemScope
  readonly statuses: readonly RootStatus[]
  readonly revision: number
  readonly tool?: string
}): Result<FeatureScope> {
  const { origin, live, scopeSnapshot, statuses, revision } = input
  const root = productionRootContext(input.ctx)
  const key = rootWorkspaceKey(root, live.sessionCwd)
  const statusById = new Map<string, RootStatus>(statuses.map(status => [String(status.id), status]))
  const roots: FeatureScopeRoot[] = scopeSnapshot.roots.map(scopeRoot => {
    const status = statusById.get(scopeRoot.id)
    const effective = effectiveAccess(scopeRoot.access, 'native', live.policy.mode)
    return {
      id: scopeRoot.id as unknown as Id,
      path: scopeRoot.path,
      access: scopeRoot.access,
      effective,
      ...(typeof scopeRoot.alias === 'string' ? { alias: scopeRoot.alias } : status?.alias === undefined ? {} : { alias: status.alias }),
      ...(typeof status?.aliasId === 'string' ? { aliasId: status.aliasId } : {}),
      ...(typeof status?.skillsEnabled === 'boolean' ? { skillsEnabled: status.skillsEnabled } : {}),
      ...(typeof status?.addedAt === 'string' && status.addedAt.length > 0 ? { addedAt: status.addedAt } : {}),
    }
  })
  const registered: FeatureRegisteredRoot[] = statuses.map(status => {
    const boundary = reservedRootBoundary(status)
    return {
      id: status.id as unknown as Id,
      path: status.path,
      state: status.state,
      access: status.access,
      ...(status.detail === undefined && status.invalidReason === undefined
        ? {}
        : { reason: status.detail ?? status.invalidReason! }),
      ...(boundary === undefined ? {} : { denyBoundary: boundary }),
    }
  })
  const revisionValue = revisionU64(revision)
  const incarnation = sha256Hex(canonicalJson({
    key: { store: key.store, primarySpelling: key.primarySpelling },
    origin,
    revision: revisionValue,
    roots: roots.map(root => [root.id, root.path, root.access]),
    authority: scopeSnapshot.authority,
  })) as unknown as Id
  return ok({
    origin,
    session: origin.session,
    sessionEpoch: origin.epoch,
    hostRun: origin.hostRun,
    key,
    primaryRoot: scopeSnapshot.primaryRoot,
    effectiveCwd: live.effectiveCwd,
    platform: productionPlatform(),
    mode: 'native',
    sessionMode: live.policy.mode,
    authority: scopeSnapshot.authority,
    revision: revisionValue,
    incarnation,
    roots,
    registered,
    writableRoots: [...scopeSnapshot.writableRoots],
    deniedRoots: [...scopeSnapshot.deniedRoots],
    ...(scopeSnapshot.protectedHome === undefined ? {} : { protectedHome: scopeSnapshot.protectedHome }),
    ...toolFactsOf(root, input.tool),
  })
}

function deniedBoundaryDigest(input: {
  path: string
  status: RootStatus | undefined
  key: WorkspaceKey
}): Hash {
  return sha256Hex(canonicalJson({
    domain: 'multi-root-root-admission-deny.v1',
    boundary: input.path,
    key: { store: input.key.store, primarySpelling: input.key.primarySpelling },
    ...(input.status === undefined ? {} : {
      member: input.status.id,
      state: input.status.state,
      reason: input.status.invalidReason ?? input.status.detail ?? null,
    }),
  }))
}

/** Translate one root scope snapshot into the package Admission port. */
export function buildRootAdmission(input: {
  readonly ctx: Context
  readonly call: Id
  readonly origin: OriginRef
  readonly live: RootLiveSession
  readonly featureScope: FeatureScope
  readonly scopeSnapshot: FilesystemScope
  readonly statuses: readonly RootStatus[]
  readonly revision: number
}): Admission {
  const { ctx, call, origin, featureScope, scopeSnapshot, statuses, revision } = input
  const key = featureScope.key
  const writable = new Set(scopeSnapshot.writableRoots)
  const rights = featureScope.roots.map(root => ({
    target: { member: root.id, components: [] as readonly string[] },
    access: writable.has(root.path) ? 'write' as const : 'read' as const,
  }))
  const deny = scopeSnapshot.deniedRoots.map(path => {
    const status = statuses.find(candidate =>
      candidate.path === path
      || candidate.recordedPath === path
      || candidate.readOnlyRecordedPath === path
      || candidate.readWriteRecordedPath === path)
    return deniedBoundaryDigest({ path, status, key })
  })
  const snapshot = sha256Hex(canonicalJson({
    domain: 'multi-root-root-admission-snapshot.v1',
    key: { store: key.store, primarySpelling: key.primarySpelling },
    origin: { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun },
    primaryRoot: featureScope.primaryRoot,
    mode: featureScope.mode,
    sessionMode: featureScope.sessionMode,
    authority: featureScope.authority,
    revision: featureScope.revision,
    roots: featureScope.roots.map(root => [root.id, root.path, root.access, root.effective]),
    writableRoots: featureScope.writableRoots,
    deniedRoots: featureScope.deniedRoots,
    protectedHome: featureScope.protectedHome ?? null,
  })) as Hash
  return {
    call,
    stamps: [stampFor(ctx, origin, revision, featureScope.roots.map(root => root.id))],
    snapshot,
    rights,
    deny,
  }
}

const ROOT_OPERATION_KINDS: readonly RegistryOperationKind[] = [
  'fs-write', 'fs-edit', 'process', 'pty', 'lsp', 'files', 'instructions', 'skills',
]

/**
 * Translate a package feature admission request to the root registry
 * operation kind (the root withOperation vocabulary).
 */
export function rootOperationKindFor(
  operation: string,
  explicitKind?: string,
  tool?: string,
): RegistryOperationKind {
  if (explicitKind !== undefined && (ROOT_OPERATION_KINDS as readonly string[]).includes(explicitKind)) {
    return explicitKind as RegistryOperationKind
  }
  const combined = `${operation} ${tool ?? ''}`.toLowerCase().replace(/feature:/gu, ' ')
  const fields = combined.split(/[^a-z0-9]+/u).filter(Boolean)
  const has = (...tokens: string[]): boolean => tokens.some(token => fields.includes(token))
  const kind = typeof explicitKind === 'string' ? explicitKind.toLowerCase() : undefined
  if (has('pty', 'terminal')) return 'pty'
  if (has('lsp')) return 'lsp'
  if (has('skill', 'skills')) return 'skills'
  if (has('context', 'review', 'instruction', 'instructions')) return 'instructions'
  if (has('edit', 'replace', 'patch') || kind === 'fs-edit') return 'fs-edit'
  if (kind === 'write' || kind === 'transfer' || kind === 'fs-write'
    || has('write', 'delete', 'remove', 'move', 'copy', 'upload', 'save', 'create', 'mkdir', 'publish', 'revoke')) return 'fs-write'
  if (kind === 'execute' || kind === 'process'
    || has('bash', 'shell', 'exec', 'execute', 'spawn', 'process', 'command', 'ptc')
    || (kind === 'exec' && !has('read', 'list', 'stat', 'inspect', 'grep', 'glob', 'files', 'file'))) return 'process'
  return 'files'
}

function checkBudget(budget: Budget): Result<true> {
  if (budget.signal.aborted) return fail('cancelled', 'the feature invocation was cancelled')
  if (!(performance.now() < budget.deadlineMonoMs)) return fail('timeout', 'the feature operation deadline elapsed')
  return ok(true)
}

function classifiedRows(key: WorkspaceKey, statuses: readonly RootStatus[]) {
  return statuses.map((status, index) => {
    const recorded = statusRecordedGrant(status)
    const boundary = reservedRootBoundary(status)
    const reason = status.detail ?? status.invalidReason
    return {
      key: { store: key.store, primarySpelling: key.primarySpelling },
      rootRef: status.id as never,
      id: status.id as unknown as Id,
      access: status.access,
      ...(recorded === undefined ? {} : { recordedPath: recorded }),
      canonical: status.path,
      state: status.state,
      ...(reason === undefined ? {} : { reason: reason as never }),
      ...(boundary === undefined ? {} : { denyBoundary: boundary }),
      ...(status.alias === undefined ? {} : { alias: status.alias }),
      ...(typeof status.aliasId === 'string' ? { aliasId: status.aliasId } : {}),
      ...(typeof status.skillsEnabled === 'boolean' ? { skillsEnabled: status.skillsEnabled } : {}),
      ...(typeof status.addedAt === 'string' ? { addedAt: status.addedAt } : {}),
      position: index,
    }
  })
}

function effectiveScopeOf(scope: FeatureScope): EffectiveScope {
  const rows: ScopeRow[] = scope.roots.map(root => ({
    id: root.id,
    path: root.path,
    access: root.access,
    effective: root.effective,
    ...(root.alias === undefined ? {} : { alias: root.alias }),
    ...(root.skillsEnabled === undefined ? {} : { skillsEnabled: root.skillsEnabled }),
    ...(root.incarnation === undefined ? {} : { incarnation: root.incarnation }),
  }))
  return {
    key: scope.key,
    primaryRoot: scope.primaryRoot,
    roots: rows,
    additionalRoots: scope.roots.map(root => root.path),
    writableRoots: [...scope.writableRoots],
    deniedRoots: [...scope.deniedRoots],
    authority: scope.authority,
    ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
  }
}

/** Project one root FeatureScope into the frozen package ExecutionScope. */
export function rootExecutionScopeOf(scope: FeatureScope): ExecutionScope {
  const rows: ScopeRow[] = scope.roots.map(root => ({
    id: root.id,
    path: root.path,
    access: root.access,
    effective: root.effective,
    ...(root.alias === undefined ? {} : { alias: root.alias }),
    ...(root.skillsEnabled === undefined ? {} : { skillsEnabled: root.skillsEnabled }),
    ...(root.incarnation === undefined ? {} : { incarnation: root.incarnation }),
  }))
  return createExecutionScope({
    key: scope.key,
    primaryRoot: scope.primaryRoot,
    roots: rows,
    writableRoots: scope.writableRoots,
    deniedRoots: scope.deniedRoots,
    authority: scope.authority,
    mode: scope.mode,
    sessionMode: scope.sessionMode,
    platform: scope.platform,
    ...(scope.protectedHome === undefined ? {} : { protectedHome: scope.protectedHome }),
    ...(scope.toolAccess === undefined ? {} : { toolAccess: scope.toolAccess }),
    ...(scope.toolAccessInvalid === undefined ? {} : { toolAccessInvalid: scope.toolAccessInvalid }),
    ...(scope.activeTool === undefined ? {} : { activeTool: scope.activeTool }),
  })
}

function rootScopeAuthorityUnavailable(ctx: Context, live: RootLiveSession): boolean {
  const service = scopeServiceOf(ctx)
  if (service === undefined || typeof service.snapshot !== 'function') return false
  try {
    return service.snapshot(live.policy).authority === 'unavailable'
  } catch {
    return true
  }
}

/** Read-only scope authority fact for runtime connectivity (no grants). */
export function rootScopeAuthorityAvailable(ctx: Context): boolean {
  const root = productionRootContext(ctx)
  const service = scopeServiceOf(root)
  const policyService = policyServiceOf(root)
  if (service === undefined || typeof service.snapshot !== 'function'
    || policyService === undefined || typeof policyService.resolve !== 'function') return false
  try {
    return service.snapshot(policyService.resolve()).authority === 'available'
  } catch {
    return false
  }
}

function resolveRootScopeSnapshot(
  ctx: Context,
  live: RootLiveSession,
  statuses: readonly RootStatus[],
  available: boolean,
): Result<FilesystemScope> {
  const service = scopeServiceOf(ctx)
  if (service === undefined) return fail('invalid-composition', 'the multiRootScope service is unavailable')
  const effectiveAvailable = available && !rootScopeAuthorityUnavailable(ctx, live)
  if (typeof service.resolveSnapshot === 'function') {
    try {
      return ok(service.resolveSnapshot(live.policy.mode, live.sessionCwd, statusScopeRoots(statuses), effectiveAvailable))
    } catch (error) {
      return fail('authority-unavailable', `the root scope snapshot could not be resolved: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (typeof service.resolve === 'function') {
    try {
      return ok(service.resolve(live.policy))
    } catch (error) {
      return fail('authority-unavailable', `the root scope could not be resolved: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return fail('invalid-composition', 'the multiRootScope service exposes no snapshot resolution')
}

/** Build the package RootsView from one live root snapshot. */
export async function rootRootsView(ctx: Context, context: HostRequestContext): Promise<Result<RootsView>> {
  const root = productionRootContext(ctx)
  const identity = productionIdentity(root)
  if (context.run !== identity.hostRun) {
    return fail('session-stale', 'the Host request belongs to another HostRun')
  }
  const origin: OriginRef = {
    session: context.session.id,
    epoch: context.sessionEpoch,
    hostRun: context.run,
  }
  if (context.session.live === false || origin.epoch !== context.session.epoch) {
    return fail('session-stale', 'the Host request Session binding is stale')
  }
  const live = resolveRootLiveSession(root, origin)
  if (!live.ok) return live
  if (context.primaryRoot !== live.value.sessionCwd) {
    return fail('session-stale', 'the Host request primary root does not match the live Session origin')
  }
  const installed = installedAuthority(root)
  if (installed) {
    if (!installed.limit || !installed.host || installed.identity !== identity) {
      return fail('authority-unavailable', 'the managed roots controller is unavailable')
    }
    const budget = { signal: AbortSignal.timeout(5000), deadlineMonoMs: performance.now() + 5000 }
    const currentHost = installedChannel(root, installed, installed.host, identity).capture(budget)
    const controller = installed.management
    const binding = controller?.host.binding
    const projection = await readInstalledRoots(root, origin, budget, 'management')
    if (!projection.ok) return projection
    const { key, version, rows } = projection.value
    const mode = installed.launch.enhanced ? 'enhanced' : 'native'
    const current = recheckLiveSession(root, live.value)
    if (!current.ok) return current
    if (installed.management !== controller || controller?.host.binding !== binding) {
      return fail('authority-changed', 'the management controller changed')
    }
    const access = managedDisplayAccess(root, origin, projection.value)
    const stillCurrent = currentHost()
    if (!stillCurrent.ok) return stillCurrent
    return ok({
      key, version, primaryRoot: live.value.primaryRoot, effectiveCwd: live.value.effectiveCwd,
      mode, sessionMode: live.value.policy.mode, authority: 'available',
      rows: rows.map(({ member, path, addedAt, aliasId, skillsEnabled }, index) => ({
        ...member, path, addedAt, skillsEnabled, ordinal: index + 1, effectiveAccess: access[index]!,
        ...(aliasId === undefined ? {} : { aliasId }),
      })),
      writableRoots: [], deniedRoots: [], limit: installed.limit, count: rows.length,
    })
  }
  const registry = registryOf(root)
  if (registry === undefined) {
    return fail('authority-unavailable', 'the multi-root registry service is unavailable')
  }
  let snapshot: RegistrySnapshotView
  try {
    snapshot = await registry.snapshotView(live.value.sessionCwd)
  } catch (error) {
    return fail('authority-unavailable', `the root registry snapshot is unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const current = recheckLiveSession(root, live.value)
  if (!current.ok) return current
  const scopeSnapshot = resolveRootScopeSnapshot(root, current.value, snapshot.roots, snapshot.available)
  if (!scopeSnapshot.ok) return scopeSnapshot
  const feature = deriveRootFeatureScope({
    ctx: root,
    origin: live.value.origin,
    live: live.value,
    scopeSnapshot: scopeSnapshot.value,
    statuses: snapshot.roots,
    revision: snapshot.revision,
  })
  if (!feature.ok) return feature
  const key = feature.value.key
  const rows = classifiedRows(key, snapshot.roots)
  const view = createRootsView({
    key,
    version: stampFor(root, live.value.origin, snapshot.revision, feature.value.roots.map(item => item.id)),
    primaryRoot: feature.value.primaryRoot,
    effectiveCwd: feature.value.effectiveCwd,
    sessionMode: feature.value.sessionMode,
    mode: feature.value.mode,
    scope: effectiveScopeOf(feature.value),
    rows,
    limit: typeof registry.limit === 'number' ? registry.limit : 0,
    count: snapshot.roots.length,
    ...(typeof registry.unavailable === 'string'
      ? { unavailable: registry.unavailable }
      : snapshot.available ? {} : { unavailable: 'the registry authority is unavailable' }),
  })
  return ok(view)
}

export interface RootAuthorityFacade extends AuthorityControlFacade {
  /** Resolve the frozen package execution scope for one admitted root snapshot. */
  resolveScope(input: {
    readonly invocation: Invocation
    readonly admission: Admission
  }): Result<ExecutionScope>
}

/** Materialize only authority-issued boundaries, narrowed by this live dispatch. */
function installedExecutionScope(ctx: Context, live: RootLiveSession, projection: ExecutionProjection): Result<ExecutionScope> {
  const service = scopeServiceOf(ctx)
  if (!service || service.dshHomeConfig.kind === 'invalid') {
    return fail('authority-unavailable', 'the Host restriction set is unavailable')
  }
  const { admission, invocation, origin, mode } = projection
  // Invalid limits cap every additional write. Only these verified, local,
  // primary-only dispatches retain their existing workspace permission.
  if (service.toolAccessInvalid) {
    const primaryOnly = live.policy.mode === 'workspace-write' && invocation.env.kind === 'local' &&
      !invocation.targets.length && !admission.rights.length
    const file = invocation.kind === 'write' && ['write', 'edit', 'apply_patch'].includes(invocation.tool)
    const bash = invocation.kind === 'process' && invocation.tool === 'bash'
    // The verified projection proves live Authority. A targetless Native
    // shell cannot prove enforcement of the cap on registered roots.
    if (primaryOnly && bash && mode === 'native' && projection.rows.length) {
      return fail('native-contract-unsupported', 'Native Bash cannot enforce the additional-root cap', {
        contract: 'TGT-LOCAL-AUTH', scope: 'tool', missing: ['grant.cap'],
      })
    }
    if (!primaryOnly || !(file || (bash && (mode === 'enhanced' || mode === 'native')))) {
      return fail('authority-unavailable', 'the Host restriction set is unavailable')
    }
  }
  const granted = new Map(admission.rights.map(right => [right.target.member, right.access]))
  const registered = projection.rows.map(row => ({
    id: row.member, path: row.canonical, recordedPath: row.canonical, access: row.access,
    withheld: row.state !== 'available' || !granted.has(row.member),
  }))
  const snapshot = service.resolveSnapshot(live.policy.mode, live.sessionCwd, registered, true)
  const capped = service.capsTool(invocation.tool)
  const denied = new Set(snapshot.deniedRoots)
  const writable: string[] = []
  const roots: ScopeRow[] = []
  for (const row of projection.rows) {
    if (row.boundary) denied.add(row.boundary)
    const right = granted.get(row.member)
    if (!right) {
      denied.add(row.canonical)
      continue
    }
    const access = row.access
    const effective = effectiveAccess(access, mode, live.policy.mode)
    if (!snapshot.roots.some(root => root.id === row.member && root.path === row.canonical)) {
      return fail('stale-authorization', 'the admitted root is no longer available')
    }
    if (right === 'write') {
      if (capped || effective === 'read-only' || effective === 'unavailable' || !snapshot.writableRoots.includes(row.canonical)) {
        return fail('admission-denied', 'the live tool or Session does not permit this write')
      }
      writable.push(row.canonical)
    } else denied.add(row.canonical)
    roots.push({ id: row.member, path: row.canonical, access, effective, incarnation: row.incarnation })
  }
  if (roots.length !== granted.size || snapshot.primaryRoot !== live.primaryRoot) {
    return fail('stale-authorization', 'the admitted workspace changed')
  }
  const home = service.dshHomeConfig
  const protectedHome = snapshot.protectedHome ?? (live.policy.mode === 'danger-full-access' && denied.size && home.kind === 'configured'
    ? canonicalPath(home.path) : undefined)
  return ok(createExecutionScope({
    key: origin.key, primaryRoot: snapshot.primaryRoot, roots, writableRoots: writable, deniedRoots: [...denied],
    authority: 'available', mode, sessionMode: live.policy.mode, platform: productionPlatform(),
    ...(protectedHome ? { protectedHome } : {}), ...toolFactsOf(ctx, invocation.tool),
    activeTool: invocation.tool, dispatchCallId: invocation.call,
  }))
}

function authorityRegistry(ctx: Context): MultiRootRegistry | undefined {
  return registryOf(ctx)
}

type AuthorityGuard = {
  hold(origin: OriginRef, budget: Budget): Promise<Result<U64>>
  check(projection?: SshAdmission): Result<true>
  checkRegistered?(owner: ManagedHost, registration: NonNullable<Installed['currentRegistration']>,
    projection: ExecutionProjection, stamp: Stamp): Result<true>
}
const sshUnavailable = () => fail<never>('authority-unavailable', 'the supervised SSH entry is unavailable')
const sshChanged = () => fail<never>('authority-changed', 'the SSH dispatch no longer matches its Host')
const sshPorts = new WeakMap<AuthorityControlFacade, {
  ticket: Parameters<typeof requireSupervisedSsh>[0]; attach(host: ManagedHost): SshOrder | undefined
}>()

/** Internal S adapter hook. Only the original installed ticket and authority
 * can attach one source. No callback, admission or ticket is a dispatch input. */
export function bindInstalledSsh<I extends object, T>(ticket: object, host: ManagedHost, source: SshAdapter<I, T>) {
  const key = host.authority
  const entry = key && sshPorts.get(key)
  if (!key || !entry || entry.ticket !== ticket) return sshUnavailable()
  const order = entry.attach(host)
  if (!order) return sshUnavailable()
  sshPorts.delete(key)
  return ok(sshDispatcher(source, order, name => reserveSupervisedSshCall(entry.ticket, host, name)))
}

function prepareInstalledSsh(
  root: Context, control: RootAuthorityFacade, managed: Installed, peer: NonNullable<Installed['host']>,
  guard: AuthorityGuard, channel: ReturnType<typeof installedChannel>,
) {
  const { facade, capture } = channel
  const { ticket, supervisedEntry, enhanced } = managed.launch
  const admit = facade.admitSsh
  if (!ticket || !supervisedEntry || !admit) return
  const connected = peer.captureConnection()
  const used = new WeakSet<object>()
  const bind = facade.bindOrigin
  const read = facade.readRemoteGrants
  if (read) {
    // A rejected transport promise must also run the post-call checkpoint.
    const checked = async <T>(current: () => boolean, run: () => Promise<Result<T>>) => {
      if (!current()) return sshChanged()
      try {
        const result = await run()
        return current() ? result : sshChanged()
      } catch {
        current()
        return sshChanged()
      }
    }
    // A grant read binds metadata to the actual Session, not to its spelling.
    // Only the original record and budget can enter Files verification once.
    type Pending = { origin: OriginRef; budget: Budget; wire: Origin; record: RemoteGrantRecord; current(): boolean }
    const records = new WeakMap<RemoteGrantRecord, Pending>()
    type Source = { invocation: Invocation; budget: Budget; pending: Pending; current(): boolean }
    const active = new WeakSet<Source>()
    const adapter: SshAdapter<Source, true> = {
      resolve: source => active.has(source) && source.current() ? ok(source) : sshChanged(),
      async execute(source) {
        if (!active.has(source) || !source.current()) return sshChanged()
        const { record, wire } = source.pending
        // A read can veto a superseded admission, never supply a missing one.
        const fresh = await checked(source.current, () => read.call(facade, structuredClone(wire), source.budget))
        if (!source.current() || !fresh.ok) return sshChanged()
        const matches = fresh.value.filter(item => item.environmentId === record.environmentId && item.rootId === record.rootId)
        return matches.length === 1 && isDeepStrictEqual(matches[0], record) ? ok(true) : sshChanged()
      },
    }
    let dispatch: ((source: Source) => Promise<Result<true>>) | undefined
    const reader: NonNullable<AuthorityControlFacade['readRemoteGrants']> = supervisedRemoteReader(async (origin, budget) => {
      const controller = managed.management
      if (!controller || controller.host.authority !== control || !isSessionSource(peer, origin)) return sshUnavailable()
      const host = controller.host
      const binding = host.binding
      const registration = managed.currentRegistration
      const { deadlineMonoMs, signal } = budget
      const live = resolveRootLiveSession(root, origin)
      if (!live.ok) return sshChanged()
      const wire = managedSessionOrigin(root, live.value)
      const within = capture(budget)
      const current = () => {
        if (!connected() || !within().ok || managed.management !== controller || controller.host !== host ||
          host.authority !== control || host.binding !== binding || managed.currentRegistration !== registration ||
          budget.deadlineMonoMs !== deadlineMonoMs || budget.signal !== signal || !guard.check().ok ||
          managed.launch.ticket !== ticket || !managed.launch.supervisedEntry || facade.admitSsh !== admit ||
          facade.bindOrigin !== bind || control.bindOrigin !== bind ||
          control.readRemoteGrants !== reader || facade.readRemoteGrants !== read || !peer.businessReady) return false
        const fresh = recheckLiveSession(root, live.value)
        const ref = sessionProposalRef(peer, origin, true)
        return fresh.ok && ref.ok && ref.value.session === wire.session &&
          isDeepStrictEqual(managedSessionOrigin(root, fresh.value), wire)
      }
      const bound = await checked(current, () => bind.call(facade, structuredClone(wire), budget))
      if (!bound.ok) return sshChanged()
      const rows = await checked(current, () => read.call(facade, structuredClone(wire), budget))
      if (!current() || !rows.ok) return sshChanged()
      const result = structuredClone(rows.value)
      for (const row of result) {
        if (!isDeepStrictEqual(row.key, wire.key)) return sshChanged()
        records.set(row, { origin, budget, wire, record: structuredClone(row), current })
      }
      return ok(result)
    }, async (row, request, deployment) => {
      const pending = records.get(row)
      records.delete(row)
      const host = managed.management?.host
      if (!host || !pending || !pending.current() || request.origin !== pending.origin || request.budget !== pending.budget ||
        row.environmentId !== request.environmentId || row.rootId !== request.rootId ||
        !isDeepStrictEqual(row, pending.record)) return sshChanged()
      if (!dispatch) {
        const bound = bindInstalledSsh(ticket, host, adapter)
        if (!bound.ok) return bound
        dispatch = bound.value
      }
      const { origin, budget, purpose } = request
      const kind = purpose === 'download' ? 'read' : purpose
      const invocation: Invocation = {
        origin, call: randomUUID() as Id, targets: [], kind, tool: 'remote_' + purpose,
        env: { kind: 'ssh', environment: row.environmentId, binding: row.digest, deployment },
        args: sha256Hex(canonicalJson({ purpose, root: row.rootId, incarnation: row.incarnation })),
        policy: pending.wire.policy, limits: sha256Hex(canonicalJson({ deadline: budget.deadlineMonoMs })),
      }
      const source = { invocation, budget, pending, current: () => pending.current() && isDeepStrictEqual(row, pending.record) &&
        request.origin === origin && request.purpose === purpose && request.budget === budget &&
        request.environmentId === row.environmentId && request.rootId === row.rootId }
      active.add(source)
      try { return await dispatch(source) } finally { active.delete(source) }
    })
    Object.defineProperty(control, 'readRemoteGrants', { value: reader, enumerable: true, writable: false, configurable: false })
  }
  sshPorts.set(control, {
    ticket,
    attach(host) {
      const registration = managed.currentRegistration
      if (!registration || (managed.management && managed.management.host !== host) || !connected() ||
        installedAuthority(root) !== managed || managed.retired || managed.host !== peer || managed.launch.ticket !== ticket ||
        !peer.businessReady || !managed.policyCurrent?.() || !requireSupervisedSsh(ticket, host, 'attach').ok) return
      const { binding } = host
      return async (invocation, budget, current, enter) => {
        const original = structuredClone(invocation)
        const within = capture(budget)
        const available = (evidence?: SshAdmission) => {
          const active = within()
          if (!active.ok) return active
          if (!connected() || !peer.businessReady || peer.role !== binding.role ||
            facade.admitSsh !== admit || managed.launch.ticket !== ticket || !managed.launch.supervisedEntry ||
            managed.currentRegistration !== registration || host.binding !== binding || host.authority !== control ||
            !current() || !isDeepStrictEqual(invocation, original)) return sshChanged()
          const ready = guard.check(evidence)
          if (!ready.ok) return ready
          const required = requireSupervisedSsh(ticket, host, invocation)
          if (!required.ok) return required
          const { fs, sandbox } = host.providers
          const service = (key: 'fs' | 'sandbox') => {
            const live = root.get(key)
            return live && (Reflect.get(live, symbols.original) ?? live)
          }
          if (!root.get('multiRootProviders') || service('fs') !== fs || service('sandbox') !== sandbox ||
            !isMultiRootProvider(fs, 'fs') || !isMultiRootProvider(sandbox, 'sandbox')) {
            return fail<never>('provider-brand-mismatch', 'SSH requires the original branded provider pair')
          }
          return ok(true as const)
        }
        const before = available()
        if (!before.ok) return before
        const live = resolveRootLiveSession(root, invocation.origin)
        if (!live.ok) return live
        const origin = managedSessionOrigin(root, live.value)
        const check = (evidence?: SshAdmission) => {
          const ready = available(evidence)
          if (!ready.ok) return ready
          const fresh = recheckLiveSession(root, live.value)
          if (!fresh.ok) return fresh
          const source = sessionProposalRef(peer, invocation.origin)
          if (!source.ok || source.value.session !== origin.session ||
            !isDeepStrictEqual(managedSessionOrigin(root, fresh.value), origin)) return sshChanged()
          const scope = scopeServiceOf(root)
          if (!scope || scope.toolAccessInvalid || scope.dshHomeConfig.kind === 'invalid') return sshUnavailable()
          if ((invocation.kind === 'execute' || invocation.kind === 'transfer') &&
            (fresh.value.policy.mode === 'read-only' || scope.capsTool(invocation.tool))) {
            return fail<never>('admission-denied', 'the current Session does not permit this SSH operation')
          }
          return ok(true as const)
        }
        const resolved = check()
        if (!resolved.ok) return resolved
        const held = await guard.hold(live.value.origin, budget)
        if (!held.ok) return held
        const registered = check()
        if (!registered.ok) return registered
        if (held.value === '0') return sshChanged()
        const bound = await facade.bindOrigin(structuredClone(origin), budget)
        if (!bound.ok) return bound
        const checked = check()
        if (!checked.ok) return checked
        const wire = { ...original, origin: { ...original.origin, session: origin.session } }
        const sent = structuredClone(wire)
        const result = await facade.admitSsh!(sent, budget)
        if (!result.ok) return result
        const evidence = result.value
        const { admission } = evidence
        if (used.has(evidence) || used.has(admission)) return sshChanged()
        used.add(evidence)
        used.add(admission)
        const snapshot = structuredClone(evidence)
        const stamps = admission.stamps.filter(s => s.hostRun === origin.hostRun)
        const stamp = stamps[0]
        if (Object.keys(evidence).sort().join(' ') !== 'admission capabilities mode' ||
          !isDeepStrictEqual(sent, wire) || evidence.mode !== (enhanced ? 'enhanced' : 'native') ||
          admission.call !== wire.call || admission.rights.length || stamps.length !== 1 || !stamp ||
          stamp.gen !== peer.generation || stamp.registration !== held.value) return sshChanged()
        const final = check(evidence)
        if (!final.ok) return final
        if (!registration(host, origin.key, stamp) || result.value !== evidence || evidence.admission !== admission ||
          !isDeepStrictEqual(evidence, snapshot) || !within().ok) return sshChanged()
        return await enter()
      }
    },
  })
}

/** Observe only the exact admission already consumed by the local frame.
 * A subsequent management read can veto delivery; no display field grants
 * permissions and the captured authority request cannot be replayed. */
type OpsObservation = {
  effectiveCwd: string
  readonly rows: readonly ExecutionRow[]
  readonly presentation?: FeatureScope
  holdDelivery?(): Promise<boolean>
  bindDelivery?(check: () => Promise<boolean>): void
  current(): Result<true>
  review(expected?: ManagementView): Promise<Result<true>>
}
const installedOps = new WeakMap<Admission,
  (host: ManagedHost, frame: OperationView, budget: Budget) => Result<OpsObservation>>()
const changedOps = () => fail<never>('stale-authorization', 'the installed OPS projection changed')

export function takeInstalledOperation(host: ManagedHost, frame: OperationView, budget: Budget): Result<OpsObservation> {
  const take = installedOps.get(frame.admission)
  installedOps.delete(frame.admission)
  if (!take || activeOperationFrame()?.handle !== frame.handle || frame.deadlineMonoMs !== budget.deadlineMonoMs ||
    host.enforcement.operation(frame.handle)?.admission !== frame.admission) return changedOps()
  return take(host, frame, budget)
}
export const takeInstalledOps = takeInstalledOperation

/** Structured environment for one original supervised local file read. The
 * captured policy, limits and namespace hashes bind the DSH invocation to the
 * exact live Session; `current` must still hold at every later checkpoint.
 * Only the original OriginRef is accepted, captured before the first await. */
export function installedFileSource(ctx: Context, ref: OriginRef) {
  const root = productionRootContext(ctx)
  const startup = installedAuthority(root)
  const peer = startup?.host
  if (!peer || !isSessionSource(peer, ref)) {
    return fail<never>('session-stale', 'original file Session required')
  }
  const live = resolveRootLiveSession(root, ref)
  const raw = (service: MultiRootScopeService | undefined) =>
    (service && (Reflect.get(service, symbols.original) ?? service)) as MultiRootScopeService | undefined
  const service = raw(scopeServiceOf(root))
  if (!live.ok || !service || service.toolAccessInvalid || service.dshHomeConfig.kind === 'invalid' ||
    !sessionProposalRef(peer, ref).ok) {
    const previous = remoteSessions.get(root)?.get(ref.session)
    if (previous?.epoch === ref.epoch) withdrawSession(root, ref.session, previous)
    return fail<never>('session-stale', 'original file Session required')
  }
  const policy = sha256Hex(canonicalJson(live.value.policy))
  const limits = sha256Hex(canonicalJson(['files', live.value.effectiveCwd, service.dshHomeConfig]))
  const namespace = sha256Hex(canonicalJson([peer.profile.store, live.value.sessionCwd]))
  const current = () => {
    const fresh = recheckLiveSession(root, live.value)
    return fresh.ok && installedAuthority(root) === startup && startup.host === peer &&
      !startup.retired && startup.policyCurrent?.() === true &&
      sessionProposalRef(peer, ref, true).ok && raw(scopeServiceOf(root)) === service && !service.toolAccessInvalid &&
      sha256Hex(canonicalJson(fresh.value.policy)) === policy &&
      sha256Hex(canonicalJson(['files', fresh.value.effectiveCwd, service.dshHomeConfig])) === limits
  }
  // Local Files, Skills and Worktree readers never acquire a remote lifetime.
  const observeRemote = (): { primary: string; signal: AbortSignal; current(): boolean } | undefined => {
    const { session: id, epoch } = live.value.origin
    const captured = remoteSessions.get(root)?.get(id)
    let valid = false
    try { valid = current() } finally {
      if (!valid && captured?.epoch === epoch) withdrawSession(root, id, captured)
    }
    if (!valid) return
    let sessions = remoteSessions.get(root)
    if (!sessions) {
      sessions = new Map()
      remoteSessions.set(root, sessions)
    }
    const { sessionCwd: primary, primaryRoot } = live.value
    const previous = sessions.get(id)
    const lifetime = previous && previous.epoch === epoch && previous.primary === primary &&
      previous.primaryRoot === primaryRoot && previous.policy === policy && previous.limits === limits
      ? previous : { primary, primaryRoot, cwd: live.value.effectiveCwd, epoch, policy, limits, controller: new AbortController() }
    sessions.set(id, lifetime)
    if (previous && previous !== lifetime) withdrawSession(root, id, previous)
    const signal = lifetime.controller.signal
    const stillLive = () => {
      try {
        if (!signal.aborted && current()) return !signal.aborted
      } catch { /* refuse and notify the captured lifetime */ }
      withdrawSession(root, id, lifetime)
      return false
    }
    return { primary, signal, current: stillLive }
  }
  return ok({ policy, limits, namespace, current, observeRemote, management: (budget: Budget) => readInstalledRoots(root, ref, budget, 'management') })
}

function matchesOpsReview(view: ManagementView, projection: ExecutionProjection, stamp: Stamp) {
  if (view.kind !== 'management' || !isDeepStrictEqual(view.key, projection.origin.key) ||
    !isDeepStrictEqual(view.version, stamp) || view.rows.length !== projection.rows.length ||
    stamp.incarnations.length !== view.rows.length) return false
  return view.rows.every(({ member, path, incarnation, restoreRequired }, index) => {
    const original = projection.rows[index]
    return original && original.member === member.id && original.canonical === path &&
      original.state === member.state && original.access === member.access &&
      original.incarnation === incarnation && stamp.incarnations[index] === incarnation &&
      (!restoreRequired || !projection.admission.rights.some(r => r.target.member === member.id && r.access === 'write'))
  })
}

/**
 * Project the root scope snapshot into the package Runtime Authority facade
 * used by the ManagedHost composition. It has no independent state: every
 * read/admission delegates to the root Registry and Scope services.
 */
export function createRootAuthorityFacade(ctx: Context, guard?: AuthorityGuard): RootAuthorityFacade {
  const root = productionRootContext(ctx)
  const managed = installedAuthority(root)
  if (managed?.host && managed.identity === productionIdentity(root)) {
    const host = managed.host
    const channel = installedChannel(root, managed, host, managed.identity)
    const { facade, capture } = channel
    const pending = new WeakMap<Admission, {
      request: Invocation; invocation: Invocation; projection: ExecutionProjection; budget: Budget
      live: RootLiveSession; currentHost: () => Result<true>
    }>()
    const control: RootAuthorityFacade = {
      ...facade,
      // Only the transport facade exposes raw private projection requests.
      admitExecution: async () => fail('authority-unavailable', 'use the ordered Host admission'),
      admitSsh: async () => fail('authority-unavailable', 'private SSH requires the original supervised dispatch'),
      get generation() { return facade.generation },
      list: (origin, budget) => readInstalledRoots(root, origin, budget, 'list'),
      management: (origin, budget) => readInstalledRoots(root, origin, budget, 'management'),
      refresh: (origin, budget) => readInstalledRoots(root, origin, budget, 'refresh'),
      async admit(request, budget) {
        const within = checkBudget(budget)
        if (!within.ok) return within
        const currentHost = capture(budget)
        const initial = currentHost()
        if (!initial.ok) return initial
        const invocation = structuredClone(request)
        const live = resolveRootLiveSession(root, invocation.origin)
        if (!live.ok) return live
        if (!guard) return fail('authority-unavailable', 'the managed lifecycle guard is required')
        const check = (projection?: ExecutionProjection) => {
          const current = recheckLiveSession(root, live.value)
          if (!current.ok) return current
          const active = currentHost()
          return active.ok ? guard.check(projection) : active
        }
        const ready = guard.check()
        if (!ready.ok) return ready
        if (!isValidUuid(invocation.call) || (invocation.parent !== undefined && !isValidUuid(invocation.parent))) {
          return fail('invalid-ref', 'the installed operation requires a mapped call and parent')
        }
        const held = await guard.hold(live.value.origin, budget)
        if (!held.ok) return held
        const refreshed = check()
        if (!refreshed.ok) return refreshed
        const origin = managedSessionOrigin(root, live.value)
        const bound = await facade.bindOrigin(origin, budget)
        if (!bound.ok) return bound
        const checked = check()
        if (!checked.ok) return checked
        // Keep the untouched DSH call for the consumer. Both transports see
        // the same connection-bound origin as bindOrigin, before admission.
        const wire = { ...invocation, origin: { ...invocation.origin, session: origin.session } }
        const matches = (admission: Admission) => admission.call === invocation.call &&
          admission.stamps.some(stamp => stamp.hostRun === origin.hostRun && stamp.gen === host.generation && stamp.registration === held.value)
        if (invocation.env.kind === 'ssh') {
          const remote = await facade.admit(structuredClone(wire), budget)
          if (!remote.ok) return remote
          const active = check()
          if (!active.ok) return active
          return matches(remote.value) ? remote : fail('authority-changed', 'the remote admission no longer matches the Host')
        }
        if (!facade.admitExecution) return fail('authority-unavailable', 'private execution projection unavailable')
        const result = await facade.admitExecution(structuredClone(wire), budget)
        if (!result.ok) return result
        const projection = result.value
        const verified = check(projection)
        if (!verified.ok) return verified
        if (!isDeepStrictEqual(origin, projection.origin) || !isDeepStrictEqual(wire, projection.invocation) ||
          projection.mode !== (managed.launch.enhanced ? 'enhanced' : 'native') || !matches(projection.admission)) {
          return fail('authority-changed', 'the execution projection no longer matches the Host')
        }
        const admission = structuredClone(projection.admission)
        pending.set(admission, { request, invocation, projection: structuredClone(projection), live: live.value, currentHost, budget })
        // Only the immediate await continuation may consume this admission.
        queueMicrotask(() => queueMicrotask(() => pending.delete(admission)))
        return ok(admission)
      },
      resolveScope({ invocation, admission }) {
        const captured = pending.get(admission)
        pending.delete(admission)
        if (!captured || captured.request !== invocation || !isDeepStrictEqual(captured.invocation, invocation) ||
          !isDeepStrictEqual(captured.projection.admission, admission)) {
          return fail('stale-authorization', 'the execution projection is absent, modified or consumed')
        }
        const current = captured.currentHost()
        if (!current.ok) return current
        const live = recheckLiveSession(root, captured.live)
        if (!live.ok) return live
        if (!isDeepStrictEqual(managedSessionOrigin(root, live.value), captured.projection.origin)) {
          return fail('session-stale', 'the bound session policy changed')
        }
        if (!guard) return fail('authority-unavailable', 'the managed lifecycle guard is required')
        const ready = guard.check(captured.projection)
        if (!ready.ok) return ready
        const result = installedExecutionScope(root, live.value, captured.projection)
        const registration = managed.currentRegistration
        if (!result.ok || !registration || !managed.launch.supervisedEntry) return result
        const { projection } = captured
        const { origin } = projection
        const stamps = projection.admission.stamps.filter(stamp => stamp.hostRun === origin.hostRun)
        const stamp = stamps[0]
        const read = facade.management
        installedOps.set(admission, (owner, frame, budget) => {
          if (!stamp || stamps.length !== 1 || frame.invocation !== invocation || captured.budget !== budget ||
            owner.authority !== control || !isDeepStrictEqual(frame.scope, result.value)) return changedOps()
          const display = observeDisplay(root, owner, live.value, projection, stamp, budget)
          if (display && !display.initial.ok) return display.initial
          const current = (): Result<true> => {
            if (display && !display.current()) return changedOps()
            const present = captured.currentHost()
            if (!present.ok) return present
            const fresh = recheckLiveSession(root, captured.live)
            if (!fresh.ok) return fresh
            if (managed.currentRegistration !== registration || owner.authority !== control ||
              !managed.launch.supervisedEntry || facade.management !== read ||
              !isDeepStrictEqual(invocation, captured.invocation) || !isDeepStrictEqual(projection.admission, admission) ||
              !isDeepStrictEqual(managedSessionOrigin(root, fresh.value), origin)) return changedOps()
            const verified = guard.checkRegistered
              ? guard.checkRegistered(owner, registration, projection, stamp)
              : host.businessReady && registration(owner, origin.key, stamp) ? guard.check(projection) : changedOps()
            if (!verified.ok) return verified
            const freshScope = installedExecutionScope(root, fresh.value, projection)
            return freshScope.ok && isDeepStrictEqual(freshScope.value, frame.scope) ? ok(true) : changedOps()
          }
          let reviewed = false
          return ok({
            current, effectiveCwd: live.value.effectiveCwd,
            rows: structuredClone(projection.rows),
            ...(invocation.tool === 'instructions' ? {
              holdDelivery: () => holdDelivery(budget, frame.scope.roots.map(row => row.path)),
              bindDelivery: (check: () => Promise<boolean>) => bindDelivery(budget.signal, () => {
                let valid = true
                const release = watchRevision(owner, { key: origin.key, version: stamp }, budget.signal, () => { valid = false })
                return { check, current: () => valid && current().ok, release }
              }) } : {}),
            ...(display?.initial.ok && invocation.tool === 'instructions' ? { presentation: display.initial.value } : {}),
            async review(expected?: ManagementView) {
              if (reviewed || !read || activeOperationFrame()?.handle !== frame.handle) return changedOps()
              reviewed = true
              if (display && !await display.hold()) return changedOps()
              const before = current()
              if (!before.ok) return before
              const response = await read.call(facade, structuredClone(origin), budget)
              const after = current()
              if (!after.ok) return after
              return response.ok && (expected === undefined || isDeepStrictEqual(expected, response.value)) &&
                matchesOpsReview(response.value, projection, stamp) &&
                (!display || (!response.value.rows.some(row => row.restoreRequired && row.member.state === 'available') &&
                  display.accept(current))) ? ok(true) : changedOps()
            },
          })
        })
        // The tool guard must take the association before yielding control.
        queueMicrotask(() => installedOps.delete(admission))
        return result
      },
    }
    if (guard) prepareInstalledSsh(root, control, managed, host, guard, channel)
    return control
  }
  if (managed) throw new Error('supervised authority unavailable')
  const admissionScopes = new WeakMap<Admission, { readonly invocation: Invocation; readonly live: RootLiveSession; readonly feature: FeatureScope; readonly scope: FilesystemScope; readonly statuses: readonly RootStatus[]; readonly revision: number }>()
  const unavailable = (method: string) => fail('authority-unavailable', `the root compatibility authority does not implement ${method}`)
  const identity = productionIdentity(root)
  const sessionOrigin = (origin: OriginRef) => origin.hostRun === identity.hostRun
    ? resolveRootLiveSession(root, origin)
    : fail<never>('session-stale', 'the request belongs to another HostRun')
  const viewOf = async (origin: OriginRef): Promise<Result<View>> => {
    const live = sessionOrigin(origin)
    if (!live.ok) return live
    const registry = authorityRegistry(root)
    if (registry === undefined || !registry.available) {
      return fail('authority-unavailable', 'the root compatibility authority is unavailable')
    }
    let snapshot
    try {
      snapshot = await registry.snapshotView(live.value.sessionCwd)
    } catch (error) {
      return fail('authority-unavailable', `the root registry snapshot is unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!snapshot.available) return fail('authority-unavailable', 'the root registry authority is unavailable')
    const current = recheckLiveSession(root, live.value)
    if (!current.ok) return current
    const key = rootWorkspaceKey(root, live.value.sessionCwd)
    const rows = snapshot.roots.map(status => ({
      id: status.id as unknown as Id,
      alias: typeof status.alias === 'string' && status.alias.length > 0
        ? status.alias
        : status.path.split(/[\\/]/u).filter(Boolean).at(-1) ?? status.id,
      access: status.access,
      state: status.state,
      ...(status.state === 'available'
        ? {}
        : { reason: status.detail ?? status.invalidReason ?? status.state }),
    }))
    return ok({
      key,
      version: stampFor(root, live.value.origin, snapshot.revision, rows.map(row => row.id)),
      rows,
    })
  }
  const facade: RootAuthorityFacade = {
    management: async () => fail('authority-unavailable', 'private management requires an installed Authority'),
    admitSsh: async () => fail('authority-unavailable', 'private SSH requires an installed Authority'),
    get role(): 'owner' | 'follower' {
      return authorityRegistry(root)?.authority.kind === 'follower' ? 'follower' : 'owner'
    },
    get generation(): U64 {
      return rootAuthorityGeneration(root)
    },
    async admit(request, budget) {
      const invocation = structuredClone(request)
      const budgetCheck = checkBudget(budget)
      if (!budgetCheck.ok) return fail(budgetCheck.error.code, budgetCheck.error.message)
      const live = sessionOrigin(invocation.origin)
      if (!live.ok) return live
      if (rootScopeAuthorityUnavailable(root, live.value)) {
        return fail('authority-unavailable', 'the root registry authority is unavailable for admission')
      }
      const registry = authorityRegistry(root)
      if (registry === undefined || !registry.available || typeof registry.withOperation !== 'function') {
        return fail('authority-unavailable', 'the root registry authority is unavailable for admission')
      }
      const operationText = invocation.tool.startsWith('feature:') ? invocation.tool.slice('feature:'.length) : invocation.tool
      const kind = rootOperationKindFor(operationText, invocation.kind, invocation.tool)
      try {
        const admitted = await registry.withOperation(live.value.policy, kind, async operation => {
          const afterBudget = checkBudget(budget)
          if (!afterBudget.ok) return fail(afterBudget.error.code, afterBudget.error.message)
          const current = recheckLiveSession(root, live.value)
          if (!current.ok) return current
          const scope = operation.scope
          if (scope.authority !== 'available') {
            return fail<Admission>('authority-unavailable', 'the root registry authority is unavailable for admission')
          }
          const statuses = registry.list(live.value.sessionCwd)
          const feature = deriveRootFeatureScope({
            ctx: root,
            origin: live.value.origin,
            live: live.value,
            scopeSnapshot: scope,
            statuses,
            revision: operation.identity.revision,
            tool: invocation.tool,
          })
          if (!feature.ok) return feature
          const admission = buildRootAdmission({
            ctx: root,
            call: invocation.call,
            origin: invocation.origin,
            live: live.value,
            featureScope: feature.value,
            scopeSnapshot: scope,
            statuses,
            revision: operation.identity.revision,
          })
          admissionScopes.set(admission, {
            invocation,
            live: live.value,
            feature: feature.value,
            scope,
            statuses,
            revision: operation.identity.revision,
          })
          return ok(admission)
        })
        return admitted
      } catch (error) {
        return fail('authority-unavailable', `the root registry admission failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
    list: async (origin) => await viewOf(origin),
    refresh: async (origin) => await viewOf(origin),
    matchesPlan: () => unavailable('matchesPlan') as Result<true>,
    receipt: async () => unavailable('receipt'),
    propose: async () => unavailable('propose'),
    approve: async () => unavailable('approve'),
    submit: async () => unavailable('submit'),
    bindOrigin: async () => unavailable('bindOrigin'),
    unbindOrigin: async () => unavailable('unbindOrigin'),
    register: async () => unavailable('register'),
    retire: async () => unavailable('retire'),
    barrier: async () => unavailable('barrier'),
    blocked: async () => unavailable('blocked'),
    resume: async () => unavailable('resume'),
    cancel: async () => unavailable('cancel'),
    bindCandidate: async () => unavailable('bindCandidate'),
    bindEdit: async () => unavailable('bindEdit'),
    readRemoteGrants: async () => unavailable('readRemoteGrants'),
    bindSelection: async () => unavailable('bindSelection'),
    bindInteraction: async () => unavailable('bindInteraction'),
    async disconnect() {},
    resolveScope(input) {
      const captured = admissionScopes.get(input.admission)
      if (captured === undefined) {
        return fail('stale-authorization', 'the root registry snapshot for this Admission is unavailable')
      }
      admissionScopes.delete(input.admission)
      if (!isDeepStrictEqual(captured.invocation, input.invocation)) {
        return fail('stale-authorization', 'the Admission belongs to a different invocation')
      }
      return ok(rootExecutionScopeOf(captured.feature))
    },
  }
  return facade
}

const rootGates = new WeakMap<Context, FeatureGate>()

/** Create (cache per Context) the real root FeatureGate adapter. */
export function createRootFeatureGate(ctx: Context): FeatureGate {
  const root = productionRootContext(ctx)
  const cached = rootGates.get(root)
  if (cached !== undefined) return cached
  const gate: FeatureGate = {
    async run<T>(
      input: FeatureAdmissionRequest,
      budget: Budget,
      body: (context: FeatureGateContext) => Promise<Result<T>>,
    ): Promise<Result<T>> {
      const installed = installedAuthority(root)
      if (installed) {
        const features = installed.currentFeatures?.()
        if (!features) return fail('authority-unavailable', 'the managed feature gate is unavailable')
        return features.ok ? features.value.run(input, budget, body) : features
      }
      const request = { ...input }
      const session = resolveRootLiveSession(root, request.origin)
      if (!session.ok) return session
      const budgetCheck = checkBudget(budget)
      if (!budgetCheck.ok) return budgetCheck
      if (rootScopeAuthorityUnavailable(root, session.value)) {
        return fail('authority-unavailable', 'the multi-root registry authority is unavailable for feature admission')
      }
      const registry = registryOf(root)
      if (registry === undefined || typeof registry.withOperation !== 'function' || !registry.available) {
        return fail('authority-unavailable', 'the multi-root registry authority is unavailable for feature admission')
      }
      const kind = rootOperationKindFor(request.operation, request.kind, request.tool)
      try {
        return await registry.withOperation(session.value.policy, kind, async operation => {
          const afterBudget = checkBudget(budget)
          if (!afterBudget.ok) return afterBudget
          const current = recheckLiveSession(root, session.value)
          if (!current.ok) return current
          const scopeSnapshot = operation.scope
          if (scopeSnapshot.authority !== 'available') {
            return fail('authority-unavailable', 'the multi-root registry authority is unavailable')
          }
          const statuses = registry.list(session.value.sessionCwd)
          const feature = deriveRootFeatureScope({
            ctx: root,
            origin: session.value.origin,
            live: session.value,
            scopeSnapshot,
            statuses,
            revision: operation.identity.revision,
            ...(request.tool === undefined ? {} : { tool: request.tool }),
          })
          if (!feature.ok) return feature
          const call = request.callId ?? randomUUID() as Id
          const admission = buildRootAdmission({
            ctx: root,
            call,
            origin: session.value.origin,
            live: session.value,
            featureScope: feature.value,
            scopeSnapshot,
            statuses,
            revision: operation.identity.revision,
          })
          return await body({
            origin: session.value.origin,
            admission,
            scope: feature.value,
          })
        })
      } catch (error) {
        return fail('operation-failed', `the root registry operation failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
    async probe(origin: OriginRef): Promise<Result<FeatureScope>> {
      const installed = installedAuthority(root)
      if (installed) {
        const features = installed.currentFeatures?.()
        if (!features) return fail('authority-unavailable', 'the managed feature gate is unavailable')
        return features.ok ? features.value.probe(origin) : features
      }
      const session = resolveRootLiveSession(root, origin)
      if (!session.ok) return session
      if (rootScopeAuthorityUnavailable(root, session.value)) {
        return fail('authority-unavailable', 'the multi-root registry authority is unavailable for probe')
      }
      const registry = registryOf(root)
      if (registry === undefined || typeof registry.snapshotView !== 'function' || !registry.available) {
        return fail('authority-unavailable', 'the multi-root registry authority is unavailable for probe')
      }
      let snapshot
      try {
        snapshot = await registry.snapshotView(session.value.sessionCwd)
      } catch (error) {
        return fail('authority-unavailable', `the root registry snapshot is unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!snapshot.available) return fail('authority-unavailable', 'the multi-root registry authority is unavailable')
      const current = recheckLiveSession(root, session.value)
      if (!current.ok) return current
      const projected = resolveRootScopeSnapshot(root, current.value, snapshot.roots, snapshot.available)
      if (!projected.ok) return projected
      if (projected.value.authority !== 'available') {
        return fail('authority-unavailable', 'the multi-root registry authority is unavailable')
      }
      const feature = deriveRootFeatureScope({
        ctx: root,
        origin: session.value.origin,
        live: session.value,
        scopeSnapshot: projected.value,
        statuses: snapshot.roots,
        revision: snapshot.revision,
      })
      if (!feature.ok) return feature
      return ok(feature.value)
    },
  }
  rootGates.set(root, gate)
  return gate
}

/** Alias for callers that prefer the live lookup spelling. */
export const getRootFeatureGate = createRootFeatureGate
