/**
 * Shared Host contribution core for web, desktop and TUI. Hosts render the
 * same Application views, bind requests to live Session identity and never
 * hold grants or authorization decisions.
 */

import type { Id, Mode, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import { fail, ok, type Hash, type Opaque, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  createLifecycleStatusView,
  parseLifecycleStatusView,
  parseRevealView,
  parseRootsView,
  type LifecycleStatusView,
  type RevealView,
  type RootsView,
} from '@dsh-plugin-multi-root-workspace/application/views'

export type HostKind = 'web' | 'desktop' | 'tui' | 'cli'

export const PANEL_ENDPOINTS = [
  'list', 'status', 'settings', 'refresh', 'reveal', 'add', 'remove', 'access',
  'alias', 'alias-id', 'skills', 'order', 'restore', 'confirm', 'cancel', 'choose-directory',
] as const

export type PanelEndpoint = typeof PANEL_ENDPOINTS[number]

export type HostSession = Readonly<{
  id: Id
  epoch: Id
  header: { readonly cwd: string }
  live?: boolean
  agent?: Id
}>

export type HostRequestContext = Readonly<{
  run: Id
  session: HostSession
  sessionEpoch: Id
  primaryRoot: string
  requestSeq: number
  incarnation: Id
}>

/** Feature-owned panel surfaces routed through the same live Session binding. */
export const FEATURE_NAMES = ['files', 'context', 'worktrees', 'review', 'ops', 'remote'] as const
export type FeatureName = typeof FEATURE_NAMES[number]

export type HostFeatureRequest = Readonly<{
  feature: FeatureName
  endpoint: string
  context: HostRequestContext
  body?: unknown
  interaction?: Opaque
}>

export type HostFeatureResponse = Readonly<{
  kind: 'feature'
  feature: FeatureName
  endpoint: string
  binding: HostRequestContext
  value: unknown
}>

export type HostSettingsView = Readonly<{
  kind: 'settings'
  version: U64
  desiredMode: Mode
  fields: readonly {
    key: string
    value: unknown
    editable: boolean
    requiresRestart: boolean
    owner: string
  }[]
}>

export type HostProtectedSettingsInput = Readonly<{
  op: string
  body?: unknown
  context?: HostRequestContext
  interaction?: Opaque
}>

export type HostPlanConfirmationRequest = Readonly<{
  kind: 'remote-bind' | 'windows-switch'
  sessionId: Id
  origin?: OriginRef
  planId: Id
  planDigest?: Hash
  expiresAtMonoMs: number
  summary: readonly string[]
  consequences: readonly string[]
  details: Readonly<Record<string, unknown>>
}>

export type HostPlanConfirmationOutcome = 'confirmed' | 'rejected' | 'expired'

export type HostControlPort = Readonly<{
  rootsView(context: HostRequestContext): Promise<Result<RootsView>>
  lifecycleView(context: HostRequestContext): Promise<Result<LifecycleStatusView>>
  settingsView(context: HostRequestContext): Promise<Result<HostSettingsView>>
  refresh?(context: HostRequestContext): Promise<Result<RootsView>>
  action?(input: HostRequestContext & {
    endpoint: PanelEndpoint
    body: unknown
    interaction?: Opaque
  }): Promise<Result<unknown>>
  reveal?(input: HostRequestContext & { member: Id }): Promise<Result<RevealView>>
  chooseDirectory?(): Promise<Result<{ path: string; reference: Opaque }>>
  requestRestart?(input: HostRequestContext & { interaction: Opaque }): Promise<Result<{ accepted: true; intent: Id }>>
  featureRequest?(input: HostFeatureRequest): Promise<Result<unknown>>
  /** Trusted Settings-only surface; never reachable through panel envelopes. */
  protectedRequest?(input: HostProtectedSettingsInput): Promise<Result<unknown>>
}>

export type HostContributionOptions = Readonly<{
  kind: HostKind
  kernelTrusted: boolean
  run: Id
  sessions: () => readonly HostSession[]
  port: HostControlPort
  interactionProvider?: (planId: Id) => Opaque | undefined
}>

export type HostResponse = Readonly<{
  kind: PanelEndpoint
  binding: HostRequestContext
  value: unknown
}>

export type DesktopCapabilities = Readonly<Record<
  'chooseDirectory' | 'reveal' | 'openInApp' | 'nativeSave' | 'window', 'available' | 'NOT_RUN'
>>

export interface HostContribution {
  readonly desktopCapabilities?: DesktopCapabilities
  readonly kind: HostKind
  readonly available: boolean
  readonly handles: readonly PanelEndpoint[]
  request(raw: unknown): Promise<Result<HostResponse>>
  status(sessionId: Id): Promise<Result<LifecycleStatusView>>
  roots(sessionId: Id): Promise<Result<RootsView>>
  settings(sessionId: Id): Promise<Result<HostSettingsView>>
  refresh(sessionId: Id): Promise<Result<RootsView>>
  feature(raw: unknown): Promise<Result<HostFeatureResponse>>
  /** Trusted settings channel entry; distinct from ordinary panel RPC. */
  protectedRequest(raw: unknown): Promise<Result<unknown>>
  subscribe(listener: () => void): () => void
  dispose(): Promise<void>
  isDisposed(): boolean
}

const PROTECTED_OPS: Readonly<Record<string, true>> = {
  'settings.apply': true,
  'remote.manage': true,
  'remote.bind.confirm': true,
  'remote.bind.cancel': true,
  'remote.windows.status': true,
  'remote.windows.prepare': true,
  'remote.windows.confirm': true,
  'remote.windows.cancel': true,
  'remote.windows.resolve': true,
}

const LIVE_PROTECTED_OPS: Readonly<Record<string, true>> = {
  'remote.bind.confirm': true,
  'remote.bind.cancel': true,
  'remote.windows.prepare': true,
  'remote.windows.confirm': true,
  'remote.windows.cancel': true,
  'remote.windows.resolve': true,
}

export const PANEL_FIELDS = ['endpoint', 'sessionId', 'requestSeq', 'body', 'interaction'] as const
export const FORBIDDEN_PANEL_FIELDS = ['primaryRoot', 'store', 'effectiveCwd', 'hostRun', 'origin'] as const
export const FEATURE_PANEL_FIELDS = ['feature', 'endpoint', 'sessionId', 'requestSeq', 'body', 'interaction'] as const
export const FORBIDDEN_FEATURE_FIELDS = [
  'primaryRoot', 'store', 'effectiveCwd', 'hostRun', 'origin', 'authorization', 'grant',
  'hostKey', 'privateKey', 'credential', 'secret', 'pin', 'deployed', 'windowId',
] as const

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export type ParsedPanelCall = Readonly<{
  endpoint: PanelEndpoint
  sessionId: Id
  requestSeq: number
  body?: unknown
  interaction?: Opaque
}>

/** Strictly parse one panel request; authority-bearing fields are refused. */
export function parsePanelCall(raw: unknown): Result<ParsedPanelCall> {
  if (!isObject(raw)) return fail('invalid-arguments', 'panel request must be an object')
  for (const field of FORBIDDEN_PANEL_FIELDS) {
    if (Object.hasOwn(raw, field)) {
      return fail('invalid-arguments', `panel request must not carry ${field}; the live Session derives authority`)
    }
  }
  const extra = Object.keys(raw).find(key => !PANEL_FIELDS.includes(key as typeof PANEL_FIELDS[number]))
  if (extra !== undefined) return fail('invalid-arguments', `panel request has unknown field ${extra}`)
  if (typeof raw.endpoint !== 'string' || !(PANEL_ENDPOINTS as readonly string[]).includes(raw.endpoint)) {
    return fail('invalid-arguments', 'panel endpoint is unknown')
  }
  if (typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) {
    return fail('invalid-session', 'panel request requires a live sessionId')
  }
  if (raw.requestSeq !== undefined && (!Number.isInteger(raw.requestSeq) || (raw.requestSeq as number) < 0)) {
    return fail('invalid-arguments', 'requestSeq must be a non-negative integer')
  }
  if (raw.interaction !== undefined && typeof raw.interaction !== 'string') {
    return fail('invalid-arguments', 'interaction must be a local trusted reference')
  }
  return ok({
    endpoint: raw.endpoint as PanelEndpoint,
    sessionId: raw.sessionId as Id,
    requestSeq: raw.requestSeq === undefined ? 0 : raw.requestSeq as number,
    ...(raw.body === undefined ? {} : { body: raw.body }),
    ...(raw.interaction === undefined ? {} : { interaction: raw.interaction as Opaque }),
  })
}

export type ParsedFeaturePanelCall = Readonly<{
  feature: FeatureName
  endpoint: string
  sessionId: Id
  requestSeq: number
  body?: unknown
  interaction?: Opaque
}>

/** Strictly parse a feature panel envelope; authority-bearing fields are refused. */
export function parseFeaturePanelCall(raw: unknown): Result<ParsedFeaturePanelCall> {
  if (!isObject(raw)) return fail('invalid-arguments', 'feature panel request must be an object')
  for (const field of FORBIDDEN_FEATURE_FIELDS) {
    if (Object.hasOwn(raw, field)) {
      return fail('invalid-arguments', `feature request must not carry ${field}; the live Session derives authority`)
    }
  }
  const extra = Object.keys(raw).find(key => !(FEATURE_PANEL_FIELDS as readonly string[]).includes(key))
  if (extra !== undefined) return fail('invalid-arguments', `feature request has unknown field ${extra}`)
  if (typeof raw.feature !== 'string' || !(FEATURE_NAMES as readonly string[]).includes(raw.feature)) {
    return fail('invalid-arguments', 'feature request names an unknown feature')
  }
  if (typeof raw.endpoint !== 'string' || !/^[a-z][a-zA-Z0-9.-]{0,63}$/u.test(raw.endpoint)) {
    return fail('invalid-arguments', 'feature request endpoint is invalid')
  }
  if (typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) {
    return fail('invalid-session', 'feature request requires a live sessionId')
  }
  if (raw.requestSeq !== undefined && (!Number.isInteger(raw.requestSeq) || (raw.requestSeq as number) < 0)) {
    return fail('invalid-arguments', 'requestSeq must be a non-negative integer')
  }
  if (raw.interaction !== undefined && typeof raw.interaction !== 'string') {
    return fail('invalid-arguments', 'interaction must be a local trusted reference')
  }
  return ok({
    feature: raw.feature as FeatureName,
    endpoint: raw.endpoint,
    sessionId: raw.sessionId as Id,
    requestSeq: raw.requestSeq === undefined ? 0 : raw.requestSeq as number,
    ...(raw.body === undefined ? {} : { body: raw.body }),
    ...(raw.interaction === undefined ? {} : { interaction: raw.interaction as Opaque }),
  })
}

/** Resolve one live Session; duplicate IDs with different epochs are stale. */
export function resolveLiveSession(sessions: readonly HostSession[], sessionId: Id): Result<HostSession> {
  const matches = sessions.filter(session => session.id === sessionId && session.live !== false)
  if (matches.length === 0) return fail('invalid-session', 'the panel request does not name a live Session')
  const epochs = new Set(matches.map(session => session.epoch))
  if (epochs.size > 1) return fail('session-stale', 'the Session id has more than one live instance')
  const session = matches[0]!
  const cwd = session.header.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return fail('invalid-session', 'the live Session has no origin cwd')
  return ok(session)
}

export function bindHostRequest(run: Id, session: HostSession, requestSeq: number): Result<HostRequestContext> {
  const cwd = session.header.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return fail('invalid-session', 'the live Session has no origin cwd')
  return ok({
    run,
    session,
    sessionEpoch: session.epoch,
    primaryRoot: cwd,
    requestSeq,
    incarnation: session.epoch,
  })
}

export function sameSessionBinding(left: HostRequestContext, right: HostRequestContext): boolean {
  return left.run === right.run
    && left.session.id === right.session.id
    && left.sessionEpoch === right.sessionEpoch
    && left.incarnation === right.incarnation
    && left.primaryRoot === right.primaryRoot
}

export function createHostCore(options: HostContributionOptions): HostContribution {
  const listeners = new Set<() => void>()
  let disposed = false
  let requestSeq = 0
  const available = options.kernelTrusted
  const handles: readonly PanelEndpoint[] = available
    ? options.kind === 'desktop'
      ? PANEL_ENDPOINTS
      : options.kind === 'tui'
        ? ['list', 'status', 'settings', 'refresh', 'reveal', 'add', 'remove', 'access', 'alias', 'alias-id', 'skills', 'order', 'restore', 'confirm', 'cancel']
        : PANEL_ENDPOINTS.filter(endpoint => endpoint !== 'choose-directory')
    : []

  const contextFor = (sessionId: Id, seq: number): Result<HostRequestContext> => {
    if (disposed) return fail('host-disposed', 'the Host contribution is disposed')
    if (!available) return fail('kernel-untrusted', 'the host kernel is not a trusted DSH instance')
    const session = resolveLiveSession(options.sessions(), sessionId)
    if (!session.ok) return session
    return bindHostRequest(options.run, session.value, seq)
  }

  const verifyDelivery = (binding: HostRequestContext): Result<true> => {
    if (disposed) return fail('host-disposed', 'the Host contribution is disposed')
    const current = resolveLiveSession(options.sessions(), binding.session.id)
    if (!current.ok) return current
    if (current.value.epoch !== binding.sessionEpoch || current.value.header.cwd !== binding.primaryRoot) {
      return fail('session-stale', 'the live Session changed before the response was delivered')
    }
    return ok(true)
  }

  const request = async (raw: unknown): Promise<Result<HostResponse>> => {
    if (!available) return fail('kernel-untrusted', 'the host kernel is not a trusted DSH instance')
    if (disposed) return fail('host-disposed', 'the Host contribution is disposed')
    const parsed = parsePanelCall(raw)
    if (!parsed.ok) return parsed
    const seq = parsed.value.requestSeq === 0 ? ++requestSeq : parsed.value.requestSeq
    const context = contextFor(parsed.value.sessionId, seq)
    if (!context.ok) return context
    if (!handles.includes(parsed.value.endpoint)) return fail('invalid-arguments', `endpoint ${parsed.value.endpoint} is unavailable on ${options.kind}`)
    const endpoint = parsed.value.endpoint
    try {
      let result: Result<unknown>
      switch (endpoint) {
        case 'list':
          result = await options.port.rootsView(context.value)
          if (result.ok) {
            const parsedView = parseRootsView(result.value)
            result = parsedView.ok ? ok(parsedView.value) : parsedView
          }
          break
        case 'refresh':
          result = options.port.refresh === undefined
            ? await options.port.rootsView(context.value)
            : await options.port.refresh(context.value)
          if (result.ok) {
            const parsedView = parseRootsView(result.value)
            result = parsedView.ok ? ok(parsedView.value) : parsedView
          }
          break
        case 'status':
          result = await options.port.lifecycleView(context.value)
          if (result.ok) {
            const parsedView = parseLifecycleStatusView(result.value)
            result = parsedView.ok ? ok(parsedView.value) : parsedView
          }
          break
        case 'settings':
          result = await options.port.settingsView(context.value)
          break
        case 'reveal': {
          if (options.port.reveal === undefined) {
            result = fail('invalid-arguments', 'reveal is unavailable on this host')
            break
          }
          if (!isObject(parsed.value.body) || typeof parsed.value.body.member !== 'string') {
            result = fail('invalid-arguments', 'reveal requires a member reference')
            break
          }
          const revealed = await options.port.reveal({ ...context.value, member: parsed.value.body.member as Id })
          if (revealed.ok) {
            const parsedReveal = parseRevealView(revealed.value)
            result = parsedReveal.ok ? ok(parsedReveal.value) : parsedReveal
          } else result = revealed
          break
        }
        case 'choose-directory':
          result = options.port.chooseDirectory === undefined
            ? fail('invalid-arguments', 'directory selection is unavailable on this host')
            : await options.port.chooseDirectory()
          break
        default: {
          if (options.port.action === undefined) {
            result = fail('authorization-required', 'this host cannot submit management actions')
            break
          }
          const interaction = endpoint === 'confirm'
            ? options.interactionProvider?.(parsed.value.body !== undefined && isObject(parsed.value.body) && typeof parsed.value.body.planId === 'string'
              ? parsed.value.body.planId as Id
              : '' as Id)
            : undefined
          if (endpoint === 'confirm' && interaction === undefined) {
            result = fail('confirmation-required', 'a trusted user interaction is required to confirm a plan')
            break
          }
          result = await options.port.action({
            ...context.value,
            endpoint,
            body: parsed.value.body,
            ...(interaction === undefined ? {} : { interaction }),
          })
          break
        }
      }
      const verified = verifyDelivery(context.value)
      if (!verified.ok) return verified
      if (!result.ok) return result
      return ok({ kind: endpoint, binding: context.value, value: result.value })
    } catch {
      return fail('host-request-failed', 'the host request failed without exposing raw diagnostics')
    }
  }

  const feature = async (raw: unknown): Promise<Result<HostFeatureResponse>> => {
    if (!available) return fail('kernel-untrusted', 'the host kernel is not a trusted DSH instance')
    if (disposed) return fail('host-disposed', 'the Host contribution is disposed')
    const parsed = parseFeaturePanelCall(raw)
    if (!parsed.ok) return parsed
    const seq = parsed.value.requestSeq === 0 ? ++requestSeq : parsed.value.requestSeq
    const context = contextFor(parsed.value.sessionId, seq)
    if (!context.ok) return context
    if (options.port.featureRequest === undefined) {
      return fail('feature-unavailable', 'this host has no feature surface attached')
    }
    try {
      const result = await options.port.featureRequest({
        feature: parsed.value.feature,
        endpoint: parsed.value.endpoint,
        context: context.value,
        ...(parsed.value.body === undefined ? {} : { body: parsed.value.body }),
        ...(parsed.value.interaction === undefined ? {} : { interaction: parsed.value.interaction }),
      })
      const verified = verifyDelivery(context.value)
      if (!verified.ok) return verified
      if (!result.ok) return result
      return ok({
        kind: 'feature',
        feature: parsed.value.feature,
        endpoint: parsed.value.endpoint,
        binding: context.value,
        value: result.value,
      })
    } catch {
      return fail('host-request-failed', 'the host feature request failed without exposing raw diagnostics')
    }
  }

  const readView = async <T>(
    sessionId: Id,
    load: (context: HostRequestContext) => Promise<Result<T>>,
    parse?: (value: T) => Result<T>,
  ): Promise<Result<T>> => {
    const context = contextFor(sessionId, ++requestSeq)
    if (!context.ok) return context
    try {
      const result = await load(context.value)
      const verified = verifyDelivery(context.value)
      if (!verified.ok) return verified
      return result.ok && parse ? parse(result.value) : result
    } catch {
      return fail('host-request-failed', 'the Host could not read the requested view')
    }
  }

  const protectedRequest = async (raw: unknown): Promise<Result<unknown>> => {
    if (!available) return fail('kernel-untrusted', 'the host kernel is not a trusted DSH instance')
    if (disposed) return fail('host-disposed', 'the Host contribution is disposed')
    if (!isObject(raw)) return fail('invalid-arguments', 'protected settings request must be an object')
    const extra = Object.keys(raw).find(key => key !== 'op' && key !== 'sessionId' && key !== 'body')
    if (extra !== undefined) return fail('invalid-arguments', `protected settings request has unknown field ${extra}`)
    if (typeof raw.op !== 'string' || PROTECTED_OPS[raw.op] !== true) {
      return fail('invalid-arguments', 'the protected settings operation is unknown')
    }
    if (raw.sessionId !== undefined && (typeof raw.sessionId !== 'string' || raw.sessionId.length === 0)) {
      return fail('invalid-arguments', 'sessionId must be a non-empty live session reference')
    }
    const op = raw.op
    const body = raw.body
    let context: HostRequestContext | undefined
    if (LIVE_PROTECTED_OPS[op] === true || raw.sessionId !== undefined) {
      if (raw.sessionId === undefined) return fail('invalid-session', 'this protected settings operation requires a live sessionId')
      const resolved = contextFor(raw.sessionId as Id, ++requestSeq)
      if (!resolved.ok) return resolved
      context = resolved.value
    }
    let interaction: Opaque | undefined
    if (op === 'remote.bind.confirm' || op === 'remote.windows.confirm') {
      if (!isObject(body)) return fail('invalid-arguments', 'confirmation requires a plan reference')
      const planId = op === 'remote.bind.confirm' ? body.planId : body.selectionId
      if (typeof planId !== 'string' || planId.length === 0) {
        return fail('invalid-arguments', 'confirmation requires a plan reference')
      }
      const minted = options.interactionProvider?.(planId as Id)
      if (minted === undefined) {
        return fail('confirmation-required', 'a trusted user interaction is required to confirm the plan')
      }
      interaction = minted
    }
    if (options.port.protectedRequest === undefined) {
      return fail('feature-unavailable', 'this host has no protected settings surface attached')
    }
    try {
      const result = await options.port.protectedRequest({
        op,
        ...(body === undefined ? {} : { body }),
        ...(context === undefined ? {} : { context }),
        ...(interaction === undefined ? {} : { interaction }),
      })
      if (context !== undefined) {
        const verified = verifyDelivery(context)
        if (!verified.ok) return verified
      }
      return result
    } catch {
      return fail('host-request-failed', 'the protected settings request failed without exposing raw diagnostics')
    }
  }

  return {
    kind: options.kind,
    get available() { return available && !disposed },
    handles,
    request,
    status: id => readView(id, ctx => options.port.lifecycleView(ctx), parseLifecycleStatusView),
    roots: id => readView(id, ctx => options.port.rootsView(ctx), parseRootsView),
    settings: id => readView(id, ctx => options.port.settingsView(ctx)),
    refresh: id => readView(id, ctx => options.port.refresh?.(ctx) ?? options.port.rootsView(ctx), parseRootsView),
    feature,
    protectedRequest,
    subscribe(listener) {
      if (disposed) return () => undefined
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async dispose() {
      if (disposed) return
      disposed = true
      listeners.clear()
    },
    isDisposed() {
      return disposed
    },
  }
}

export function lifecycleViewOf(state: {
  desired: { mode: Mode; version: U64; explicit: boolean }
  effective: Mode | null
  activation: string
  health: string
  pendingRestart: boolean
  running: { run: Id; generation: U64; activation?: Id; artifact: string; compositionEpoch: U64 } | null
  providers: { fs: { kind: 'fs' | 'sandbox'; implementation: string | null; branded: boolean | null; generation: U64 | null; intact: boolean; reason?: string }; sandbox: { kind: 'fs' | 'sandbox'; implementation: string | null; branded: boolean | null; generation: U64 | null; intact: boolean; reason?: string } }
  protection: readonly { key: { store: string; primarySpelling: string } | string; state: string; restriction: string; reason?: string }[]
  verified: { context: string | null; capabilityEpoch: U64; enabled: readonly string[] }
  authority: { role: string; gen?: U64; connected: boolean }
  ready: boolean
  diagnostics: readonly { code: string; message: string }[]
  refusal?: { code: string; message: string; missing?: readonly string[]; scope?: string; remedy?: string }
  unavailable?: string
}): LifecycleStatusView {
  return createLifecycleStatusView({
    desired: { mode: state.desired.mode, version: state.desired.version, explicit: state.desired.explicit },
    effective: state.effective,
    activation: state.activation,
    health: state.health,
    pendingRestart: state.pendingRestart,
    running: state.running === null
      ? null
      : {
          run: state.running.run,
          generation: state.running.generation,
          ...(state.running.activation === undefined ? {} : { activation: state.running.activation }),
          artifact: state.running.artifact,
          compositionEpoch: state.running.compositionEpoch,
        },
    providers: {
      fs: {
        kind: 'fs',
        implementation: state.providers.fs.implementation,
        branded: state.providers.fs.branded,
        generation: state.providers.fs.generation,
        intact: state.providers.fs.intact,
        ...(state.providers.fs.reason === undefined ? {} : { reason: state.providers.fs.reason }),
      },
      sandbox: {
        kind: 'sandbox',
        implementation: state.providers.sandbox.implementation,
        branded: state.providers.sandbox.branded,
        generation: state.providers.sandbox.generation,
        intact: state.providers.sandbox.intact,
        ...(state.providers.sandbox.reason === undefined ? {} : { reason: state.providers.sandbox.reason }),
      },
    },
    protection: state.protection.map(row => ({
      key: typeof row.key === 'string' ? row.key : `${row.key.store}:${row.key.primarySpelling}`,
      state: row.state,
      restriction: row.restriction,
      ...(row.reason === undefined ? {} : { reason: row.reason }),
    })),
    verified: { context: state.verified.context, capabilityEpoch: state.verified.capabilityEpoch, enabled: [...state.verified.enabled] },
    authority: { role: state.authority.role, connected: state.authority.connected, ...(state.authority.gen === undefined ? {} : { gen: state.authority.gen }) },
    ready: state.ready,
    diagnostics: state.diagnostics.map(row => ({ ...row })),
    ...(state.refusal === undefined ? {} : { refusal: state.refusal }),
    ...(state.unavailable === undefined ? {} : { unavailable: state.unavailable }),
  })
}
