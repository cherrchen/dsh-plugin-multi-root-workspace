/**
 * Authority Follower: the same AuthorityControlFacade reached only through an
 * authenticated AuthorityTransport channel.
 *
 * The Follower never opens the Store or takes a lease. It binds live origins,
 * translates device-local references to connection references through the
 * Owner's bind operations, passes confirmation tokens through unchanged, and
 * fences itself on channel loss. Mutations are never replayed automatically;
 * after an unknown outcome the caller reconnects and queries the receipt.
 */

import { randomUUID } from 'node:crypto'
import { isLosslessText, workspaceKeyEquals } from '@dsh-plugin-multi-root-workspace/domain'
import type {
  Admission,
  ExecutionProjection,
  AuthorityControlFacade,
  AuthorityTransport,
  BarrierRequest,
  BlockedRequest,
  BoundSelection,
  Budget,
  Change,
  Channel,
  Hash,
  HostRegistration,
  HostRetirement,
  Id,
  Invocation,
  Opaque,
  Origin,
  OriginRef,
  Owned,
  Plan,
  Profile,
  Receipt,
  Reply,
  Request,
  ResumeRequest,
  Result,
  RootEdit,
  SshAdmission,
  Task,
  U64,
  ManagementView,
  View,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sameStamp, validateRootEdit } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import {
  checkBudget,
  encodeWireRequest,
  MAX_CONTROL_REMAINING_MS,
  narrowBudget,
  parseSshInvocation,
  parseWireReply,
  parseWireRequest,
  matchesReminder, parseReminderRequest, type ReminderRequest, type ReminderView,
  remainingMsForBudget,
  sshResult,
  validateReplyBinding,
  verifySshEvidence,
  type AuthorityOp,
  type WireEnvelope,
  type WireValue,
} from './protocol.ts'
import type { SshContext, SshEvidence } from './snapshot.ts'
import { sameOrigin } from './references.ts'
import { asId, asOpaque, nextU64, normalizeSelection, ZERO_U64 } from './plans.ts'

/** Call kinds whose loss must be reported as an unknown outcome rather than fence-only. */
const MUTATION_OPS: readonly AuthorityOp[] = [
  'commit',
  'admit',
  'execution',
  'ssh',
  'register',
  'retire',
  'barrier',
  'blocked',
  'resume',
  'cancel',
]

/** Options for {@link createAuthorityFollower}. */
export type AuthorityFollowerOptions = {
  /** Original supervised dispatch only. Absence never enables the private SSH operation. */
  readonly sshRegistrationCurrent?: (registration: HostRegistration) => boolean
  /** Read-only peer observation of the same supervised registration. Consulted
   * only by the private reminder port — a supervised Follower never holds the
   * writer lock — and never by SSH admission. Falls back to
   * `sshRegistrationCurrent` when absent; both absent disables the port. */
  readonly reminderRegistrationPeer?: (registration: HostRegistration) => boolean
  profile: Profile
  transport: AuthorityTransport
  health: Hash
  now?: () => number
  newId?: () => Id
  resolveCandidate?: (ref: Opaque) => string | undefined
  resolveEdit?: (ref: Opaque) => RootEdit | undefined
  resolveSelection?: (ref: Opaque) => BoundSelection | undefined
}

/** Running Authority Follower handle. */
export type AuthorityFollower = Owned & {
  reminders(ref: OriginRef, b: Budget, request: ReminderRequest): Task<ReminderView>
  readonly facade: AuthorityControlFacade
  /** Business readiness is independent of transport availability for receipt queries. */
  readonly businessReady: boolean
  readonly connected: boolean
  proposeRestore(selection: Opaque, origin: OriginRef, b: Budget): Task<Plan>
  captureConnection(): () => boolean
  readonly generation: U64
  connect(b: Budget): Task<{ gen: U64 }>
}

type FollowerRuntime = {
  readonly profile: Profile
  readonly transport: AuthorityTransport
  readonly health: Hash
  readonly now: () => number
  readonly newId: () => Id
  readonly resolveCandidate?: (ref: Opaque) => string | undefined
  readonly resolveEdit?: (ref: Opaque) => RootEdit | undefined
  readonly resolveSelection?: (ref: Opaque) => BoundSelection | undefined
  channel: Channel | null
  generation: U64
  connected: boolean
  fenced: boolean
  connectionId: Id
  nextSeq: U64
  readonly origins: Map<string, Origin>
  readonly ownerOriginVersions: Map<string, U64>
  readonly candidateValues: Map<Opaque, string>
  readonly editValues: Map<Opaque, RootEdit>
  readonly selectionValues: Map<Opaque, BoundSelection>
  readonly ownerCandidateRefs: Map<Opaque, Opaque>
  readonly ownerEditRefs: Map<Opaque, Opaque>
  readonly ownerSelectionRefs: Map<Opaque, Opaque>
  readonly plans: Map<Id, Plan>
  readonly planOrder: Id[]
  connecting: Promise<Result<{ gen: U64 }>> | null
  disposePromise: Promise<void> | null
}

function originRefOf(origin: OriginRef): OriginRef {
  return { session: origin.session, epoch: origin.epoch, hostRun: origin.hostRun }
}

function originKeyOf(ref: OriginRef): string {
  return ref.session + '\u0000' + ref.epoch + '\u0000' + ref.hostRun
}

function cloneOrigin(origin: Origin): Origin {
  return {
    session: origin.session,
    epoch: origin.epoch,
    hostRun: origin.hostRun,
    key: { store: origin.key.store, primarySpelling: origin.key.primarySpelling },
    agent: origin.agent,
    cwd: origin.cwd,
    policy: origin.policy,
  }
}

function clonePlan(plan: Plan): Plan {
  return {
    id: plan.id,
    digest: plan.digest,
    version: {
      hostRun: plan.version.hostRun,
      composition: plan.version.composition,
      compositionEpoch: plan.version.compositionEpoch,
      capabilityEpoch: plan.version.capabilityEpoch,
      registration: plan.version.registration,
      gen: plan.version.gen,
      rev: plan.version.rev,
      incarnations: [...plan.version.incarnations],
    },
    summary: [...plan.summary],
  }
}

/**
 * Create one Authority Follower bound to a Profile and transport.
 * @param options follower profile, transport, health digest, clock, id source and local reference resolvers.
 * @returns the Follower handle exposing the facade, generation, connect and dispose.
 */
export function createAuthorityFollower(options: AuthorityFollowerOptions): AuthorityFollower {
  let uncertainGeneration: U64 | undefined
  const profile: Profile = {
    id: options.profile.id,
    store: options.profile.store,
    bindingEpoch: options.profile.bindingEpoch,
    anchor: options.profile.anchor,
    run: options.profile.run,
  }
  const f: FollowerRuntime = {
    profile,
    transport: options.transport,
    health: options.health,
    now: options.now ?? (() => Date.now()),
    newId: options.newId ?? (() => randomUUID() as Id),
    ...(options.resolveCandidate === undefined ? {} : { resolveCandidate: options.resolveCandidate }),
    ...(options.resolveEdit === undefined ? {} : { resolveEdit: options.resolveEdit }),
    ...(options.resolveSelection === undefined ? {} : { resolveSelection: options.resolveSelection }),
    channel: null,
    generation: ZERO_U64,
    connected: false,
    fenced: false,
    connectionId: asId('0'),
    nextSeq: '1' as U64,
    origins: new Map<string, Origin>(),
    ownerOriginVersions: new Map<string, U64>(),
    candidateValues: new Map<Opaque, string>(),
    editValues: new Map<Opaque, RootEdit>(),
    selectionValues: new Map<Opaque, BoundSelection>(),
    ownerCandidateRefs: new Map<Opaque, Opaque>(),
    ownerEditRefs: new Map<Opaque, Opaque>(),
    ownerSelectionRefs: new Map<Opaque, Opaque>(),
    plans: new Map<Id, Plan>(),
    planOrder: [],
    connecting: null,
    disposePromise: null,
  }

  function clearPlanCache(): void {
    f.plans.clear()
    f.planOrder.length = 0
  }

  function clearOwnerSide(): void {
    sshAttempt = undefined
    sshRegistration = undefined
    f.ownerOriginVersions.clear()
    f.ownerCandidateRefs.clear()
    f.ownerEditRefs.clear()
    f.ownerSelectionRefs.clear()
    clearPlanCache()
    f.connectionId = asId('0')
    f.nextSeq = '1' as U64
  }

  function rememberPlan(plan: Plan): void {
    const copy = clonePlan(plan)
    if (f.plans.has(copy.id)) {
      f.plans.set(copy.id, copy)
      return
    }
    f.plans.set(copy.id, copy)
    f.planOrder.push(copy.id)
    while (f.planOrder.length > 64) {
      const oldest = f.planOrder.shift()
      if (oldest !== undefined) f.plans.delete(oldest)
    }
  }

  function forgetPlan(planId: Id): void {
    f.plans.delete(planId)
    const index = f.planOrder.indexOf(planId)
    if (index !== -1) f.planOrder.splice(index, 1)
  }

  // An unusable channel must also withdraw the Owner's live registration.
  // Detach synchronously so a late reply cannot outlive the fence. Reconnect
  // and dispose already wait for the single outstanding release.
  function onChannelFenced(channel: Channel): void {
    if (f.channel !== channel) return
    f.channel = null
    f.connected = false
    f.fenced = true
    clearOwnerSide()
    void releaseChannel(channel)
  }

  function lossFailure(op: AuthorityOp, mutation: boolean): Result<never> {
    if (mutation || MUTATION_OPS.includes(op)) {
      return fail('outcome-unknown', 'the Authority connection was lost before the reply arrived; reconnect and query the receipt before retrying')
    }
    return fail('authority-changed', 'the Authority connection was lost; reconnect before retrying')
  }

  async function send<T extends WireValue>(
    op: AuthorityOp,
    fields: Record<string, unknown>,
    b: Budget,
    mutation: boolean,
    ssh?: { requestId?: Id; acknowledged?: () => void },
  ): Promise<Result<T>> {
    const channel = f.channel
    if (channel === null || f.fenced) {
      if (f.fenced) return fail('authority-changed', 'the Authority connection was lost; reconnect before retrying')
      return fail('authority-unavailable', 'the Authority Follower is not connected')
    }
    const within = checkBudget(b)
    if (!within.ok) return within
    const remaining = remainingMsForBudget(b)
    if (!remaining.ok) return remaining
    const requestId = ssh?.requestId ?? f.newId()
    const seq = f.nextSeq
    const advanced = nextU64(seq)
    if (!advanced.ok) return advanced
    const envelope: WireEnvelope = {
      v: 2,
      channel: f.connectionId,
      seq,
      requestId,
      op,
      profile: f.profile.id,
      store: f.profile.store,
      bindingEpoch: f.profile.bindingEpoch,
      gen: f.generation,
      hostRun: f.profile.run,
      remainingMs: remaining.value,
    }
    const raw: Record<string, unknown> = { ...envelope, ...fields }
    const parsed = parseWireRequest(raw)
    if (!parsed.ok) return parsed
    const request: Request = encodeWireRequest(parsed.value)
    // The Owner consumes only transmitted sequences. Local validation may fail.
    f.nextSeq = advanced.value
    const replyResult: Result<Reply> = await channel.request(request, b)
    if (f.channel !== channel) {
      return lossFailure(op, mutation)
    }
    if (!replyResult.ok) {
      const code = replyResult.error.code
      if (code === 'authority-disconnected') {
        onChannelFenced(channel)
        return lossFailure(op, mutation)
      }
      if (code === 'timeout' && op === 'commit') {
        onChannelFenced(channel)
        return lossFailure(op, true)
      }
      if (code === 'duplicate-request') return fail('replay-rejected', 'the transport rejected a duplicate request id')
      return replyResult
    }
    const reply = replyResult.value
    const decoded = parseWireReply(reply.body)
    if (!decoded.ok) {
      onChannelFenced(channel)
      return fail('peer-rejected', 'the Authority reply was malformed: ' + decoded.error.message)
    }
    if (reply.request !== requestId || decoded.value.requestId !== requestId ||
      ((op === 'ssh' || op === 'worktree-reminders') && decoded.value.channel !== envelope.channel)) {
      return fail('peer-rejected', 'a late or mismatched reply was dropped')
    }
    const binding = validateReplyBinding(decoded.value, {
      requestId,
      op,
      gen: f.generation,
      profile: f.profile.id,
      store: f.profile.store,
      bindingEpoch: f.profile.bindingEpoch,
      hostRun: f.profile.run,
    })
    if (!binding.ok) {
      if (binding.error.code === 'authority-changed' || binding.error.code === 'binding-stale'
        || binding.error.code === 'profile-mismatch' || binding.error.code === 'store-mismatch') {
        onChannelFenced(channel)
      }
      return binding
    }
    if (!decoded.value.ok) {
      const error = decoded.value.error
      if (decoded.value.outcome === 'unknown' && f.channel === channel) uncertainGeneration = f.generation
      if (error.code === 'authority-changed' || error.code === 'binding-stale') onChannelFenced(channel)
      if (decoded.value.outcome === 'unknown') {
        return fail('outcome-unknown', error.message)
      }
      return { ok: false, error }
    }
    // A public control reply and an original-channel SSH prerequisite are
    // distinct. Record the latter only after checking the actual reply.
    if (decoded.value.channel === envelope.channel) ssh?.acknowledged?.()
    return ok(decoded.value.value as T)
  }

  async function ensureOriginBound(origin: Origin, b: Budget): Promise<Result<true>> {
    const key = originKeyOf(originRefOf(origin))
    if (f.ownerOriginVersions.has(key)) {
      const existing = f.origins.get(origin.session)
      if (existing === undefined || !sameOrigin(existing, origin)) {
        return fail('session-stale', 'the origin no longer matches the live binding')
      }
      return ok(true)
    }
    const bound = await doBindOrigin(origin, b)
    return bound.ok ? ok(true) : bound
  }

  function knownOriginFor(ref: OriginRef): Origin | undefined {
    const existing = f.origins.get(ref.session)
    if (existing === undefined) return undefined
    if (existing.epoch !== ref.epoch || existing.hostRun !== ref.hostRun) return undefined
    return existing
  }

  async function ownerCandidateRef(localRef: Opaque, b: Budget): Promise<Result<Opaque>> {
    const cached = f.ownerCandidateRefs.get(localRef)
    if (cached !== undefined) return ok(cached)
    let value = f.candidateValues.get(localRef)
    if (value === undefined && f.resolveCandidate !== undefined) value = f.resolveCandidate(localRef)
    if (value === undefined) return fail('invalid-ref', 'the candidate reference is unknown on this Follower')
    const bound = await send<Opaque>('bind-candidate', { path: value }, b, false)
    if (!bound.ok) return bound
    if (typeof bound.value !== 'string' || bound.value.length === 0) {
      return fail('peer-rejected', 'the bind-candidate reply did not carry a reference')
    }
    f.ownerCandidateRefs.set(localRef, bound.value)
    return ok(bound.value)
  }

  async function ownerEditRef(localRef: Opaque, b: Budget): Promise<Result<Opaque>> {
    const cached = f.ownerEditRefs.get(localRef)
    if (cached !== undefined) return ok(cached)
    let value = f.editValues.get(localRef)
    if (value === undefined && f.resolveEdit !== undefined) value = f.resolveEdit(localRef)
    if (value === undefined) return fail('invalid-ref', 'the edit reference is unknown on this Follower')
    const validated = validateRootEdit(value)
    if (!validated.ok) return validated
    const bound = await send<Opaque>('bind-edit', { edit: validated.value }, b, false)
    if (!bound.ok) return bound
    if (typeof bound.value !== 'string' || bound.value.length === 0) {
      return fail('peer-rejected', 'the bind-edit reply did not carry a reference')
    }
    f.ownerEditRefs.set(localRef, bound.value)
    return ok(bound.value)
  }

  async function ownerSelectionRef(localRef: Opaque, b: Budget): Promise<Result<Opaque>> {
    const cached = f.ownerSelectionRefs.get(localRef)
    if (cached !== undefined) return ok(cached)
    let value = f.selectionValues.get(localRef)
    if (value === undefined && f.resolveSelection !== undefined) value = f.resolveSelection(localRef)
    if (value === undefined) return fail('invalid-ref', 'the selection reference is unknown on this Follower')
    const normalized = normalizeSelection(value)
    if (!normalized.ok) return normalized
    const wireSelection: BoundSelection = normalized.value.kind === 'restore'
      ? { kind: 'restore', members: normalized.value.canonical.members.map(item => ({ member: item.member, access: item.access })) }
      : normalized.value
    const bound = await send<Opaque>('bind-selection', { selection: wireSelection }, b, false)
    if (!bound.ok) return bound
    if (typeof bound.value !== 'string' || bound.value.length === 0) {
      return fail('peer-rejected', 'the bind-selection reply did not carry a reference')
    }
    f.ownerSelectionRefs.set(localRef, bound.value)
    return ok(bound.value)
  }

  async function translateChange(change: Change, b: Budget): Promise<Result<Change>> {
    switch (change.kind) {
      case 'add': {
        const candidate = await ownerCandidateRef(change.candidate, b)
        if (!candidate.ok) return candidate
        return ok({ ...change, candidate: candidate.value })
      }
      case 'remove':
      case 'revoke':
      case 'access':
        return ok({ ...change })
      case 'alias':
      case 'alias-id':
      case 'skills':
      case 'order': {
        const edit = await ownerEditRef(change.edit, b)
        if (!edit.ok) return edit
        return ok({ ...change, edit: edit.value })
      }
      case 'remote-bind':
      case 'restore': {
        const selection = await ownerSelectionRef(change.selection, b)
        if (!selection.ok) return selection
        return ok({ kind: change.kind, selection: selection.value })
      }
      case 'fork':
      case 'rebind':
      case 'migrate':
        return ok({ ...change })
    }
  }

  async function originHintFor(change: Change, b: Budget): Promise<Result<OriginRef | null>> {
    if ('origin' in change) {
      const known = knownOriginFor(change.origin)
      if (known !== undefined) {
        const bound = await ensureOriginBound(known, b)
        if (!bound.ok) return bound
      }
      return ok(change.origin)
    }
    if (change.kind === 'remote-bind') {
      const selection = f.selectionValues.get(change.selection)
      if (selection?.kind === 'remote-bind') return ok(selection.origin)
    }
    const all = [...f.origins.values()]
    if (all.length === 1) {
      const only = all[0]!
      const bound = await ensureOriginBound(only, b)
      if (!bound.ok) return bound
      return ok(originRefOf(only))
    }
    return ok(null)
  }

  async function doPropose(change: Change, b: Budget, explicit?: OriginRef): Promise<Result<Plan>> {
    if (f.channel === null || f.fenced) return disconnected()
    const hint = explicit ? ok(explicit) : await originHintFor(change, b)
    if (!hint.ok) return hint
    const translated = await translateChange(change, b)
    if (!translated.ok) return translated
    const plan = await send<Plan>('plan', { origin: hint.value, change: translated.value }, b, false)
    if (!plan.ok) return plan
    rememberPlan(plan.value)
    return ok(clonePlan(plan.value))
  }

  async function doApprove(planId: Id, interaction: Opaque, b: Budget): Promise<Result<Opaque>> {
    if (f.channel === null || f.fenced) return disconnected()
    return send<Opaque>('confirm', { plan: planId, interaction }, b, false)
  }

  async function doSubmit(planId: Id, token: Opaque, request: Id, b: Budget): Promise<Result<Receipt>> {
    if (f.channel === null || f.fenced) return disconnected()
    const submitted = await send<Receipt>('commit', { plan: planId, token, request }, b, true)
    if (submitted.ok) {
      forgetPlan(planId)
      return submitted
    }
    const code = submitted.error.code
    if (code === 'plan-expired' || code === 'plan-mismatch' || code === 'capability-used'
      || code === 'already-committed' || code === 'capability-invalid' || code === 'request-conflict') {
      forgetPlan(planId)
    }
    return submitted
  }

  async function doList(origin: Origin, b: Budget): Promise<Result<View>> {
    if (f.channel === null || f.fenced) return disconnected()
    const bound = await ensureOriginBound(origin, b)
    if (!bound.ok) return bound
    return send<View>('list', { origin: originRefOf(origin) }, b, false)
  }

  async function doRefresh(origin: Origin, b: Budget): Promise<Result<View>> {
    if (f.channel === null || f.fenced) return disconnected()
    const bound = await ensureOriginBound(origin, b)
    if (!bound.ok) return bound
    return send<View>('refresh', { origin: originRefOf(origin) }, b, false)
  }

  async function doReceipt(origin: Origin, request: Id, b: Budget): Promise<Result<Receipt | null>> {
    if (f.channel === null || f.fenced) return disconnected()
    const bound = await ensureOriginBound(origin, b)
    if (!bound.ok) return bound
    return send<Receipt | null>('receipt', { origin: originRefOf(origin), request }, b, false)
  }

  async function doAdmit(invocation: Invocation, b: Budget): Promise<Result<Admission>> {
    if (f.channel === null || f.fenced) return disconnected()
    const known = knownOriginFor(invocation.origin)
    if (known !== undefined) {
      const bound = await ensureOriginBound(known, b)
      if (!bound.ok) return bound
    }
    return send<Admission>('admit', { invocation }, b, true)
  }

  const sshRegistrationCurrent = options.sshRegistrationCurrent
  const reminderRegistrationPeer = options.reminderRegistrationPeer ?? sshRegistrationCurrent
  const sshCalls = new Set<string>()
  const sshOrigins = new WeakMap<Origin, Channel>()
  let sshRegistration: HostRegistration | undefined
  let sshAttempt: object | undefined

  async function doSsh(request: Invocation, b: Budget): Task<SshAdmission> {
    const invalid = () => fail<never>('authority-changed', 'the original SSH admission context is unavailable')
    const parsed = parseSshInvocation(request)
    if (!parsed.ok) return parsed
    const invocation = parsed.value
    const origin = knownOriginFor(invocation.origin)
    const key = originKeyOf(invocation.origin)
    const version = f.ownerOriginVersions.get(key)
    const channel = f.channel
    const registration = sshRegistration
    if (!origin || !version || !channel || !registration || !sshRegistrationCurrent) return invalid()
    const matching = (r: HostRegistration) => r.domains.find(d => workspaceKeyEquals(d.key, origin.key))
    const domain = matching(registration)
    if (!domain || domain.version === '0') return invalid()
    const context: SshContext = {
      invocation, origin, originVersion: version, profile: f.profile, gen: f.generation,
      channel: f.connectionId, requestId: f.newId(), domain, binding: registration.binding, runtime: registration.runtime,
    }
    const current = () => {
      try {
        const live = sshRegistration
        return !!live && live.binding === registration.binding && canonicalJson(live.runtime) === canonicalJson(registration.runtime) &&
          canonicalJson(matching(live)) === canonicalJson(domain) && sshRegistrationCurrent(structuredClone(live)) === true &&
          live === sshRegistration && f.channel === channel && !f.fenced && f.connected && !f.disposePromise &&
          f.connectionId === context.channel && f.generation === context.gen && uncertainGeneration !== context.gen &&
          sshOrigins.get(origin) === channel && !pendingBindings.has(origin.session) &&
          knownOriginFor(invocation.origin) === origin &&
          f.ownerOriginVersions.get(key) === version && canonicalJson(request) === canonicalJson(invocation)
      } catch { return false }
    }
    if (!current()) return invalid()
    // Only the reservation key folds hex case. Keep the exact UUID on the wire and in the snapshot.
    const reservation = invocation.call.toLowerCase()
    if (sshCalls.has(reservation)) return fail('replay-rejected', 'the SSH call was already submitted')
    sshCalls.add(reservation)
    const result = await send<SshEvidence>('ssh', { invocation }, b, true, { requestId: context.requestId })
    if (!result.ok) return result
    if (!current()) return invalid()
    const verified = verifySshEvidence(result.value, context)
    const within = checkBudget(b)
    return within.ok ? verified : within
  }

  async function doRegister(registration: HostRegistration, b: Budget): Promise<Result<U64>> {
    if (f.channel === null || f.fenced) return disconnected()
    if (!sshRegistrationCurrent) return send<U64>('register', { registration }, b, true)
    // No private request can use a previous ACK while registration is unknown.
    const attempt = {}
    sshAttempt = attempt
    sshRegistration = undefined
    const channel = f.channel
    const copy = structuredClone(registration)
    let original = false
    const result = await send<U64>('register', { registration: copy }, b, true, { acknowledged() { original = true } })
    if (original && f.channel === channel && sshAttempt === attempt &&
      result.ok && result.value === String(BigInt(copy.version) + 1n)) {
      // Only a newly held Key takes the returned row CAS. Other live domains
      // retain their own versions, as in the supervised registration adapter.
      sshRegistration = { ...copy, version: result.value, domains: copy.domains.map(d =>
        d.version === ZERO_U64 ? { ...d, version: result.value } : d) }
    }
    return result
  }

  async function doRetire(retirement: HostRetirement, b: Budget): Promise<Result<U64>> {
    if (f.channel === null || f.fenced) return disconnected()
    sshAttempt = undefined
    sshRegistration = undefined
    return send<U64>('retire', { retirement }, b, true)
  }

  async function doBarrier(request: BarrierRequest, b: Budget): Promise<Result<'barrier-accepted'>> {
    if (f.channel === null || f.fenced) return disconnected()
    return send<'barrier-accepted'>('barrier', { barrier: request }, b, true)
  }

  async function doBlocked(request: BlockedRequest, b: Budget): Promise<Result<'block-recorded'>> {
    if (f.channel === null || f.fenced) return disconnected()
    return send<'block-recorded'>('blocked', { blocked: request }, b, true)
  }

  async function doResume(request: ResumeRequest, b: Budget): Promise<Result<U64>> {
    if (f.channel === null || f.fenced) return disconnected()
    return send<U64>('resume', { resume: request }, b, true)
  }

  async function doCancel(original: Id, b: Budget): Promise<Result<'cancelled'>> {
    if (f.channel === null || f.fenced) return disconnected()
    const cancelled = await send<'cancelled'>('cancel', { original }, b, true)
    if (cancelled.ok) forgetPlan(original)
    else if (cancelled.error.code === 'already-committed') forgetPlan(original)
    return cancelled
  }

  const pendingBindings = new Map<Id, Set<object>>()

  async function doBindOrigin(origin: Origin, b: Budget): Promise<Result<U64>> {
    if (f.channel === null || f.fenced) return disconnected()
    const existing = f.origins.get(origin.session)
    const key = originKeyOf(originRefOf(origin))
    if (existing !== undefined && sameOrigin(existing, origin) && f.ownerOriginVersions.has(key)) {
      return ok(f.ownerOriginVersions.get(key)!)
    }
    const channel = f.channel
    origin = cloneOrigin(origin)
    const pending = pendingBindings.get(origin.session) ?? new Set<object>()
    pendingBindings.set(origin.session, pending)
    pending.add(origin)
    if (existing) sshOrigins.delete(existing)
    let bound: Result<U64>
    let original = false
    try {
      bound = await send<U64>('bind-origin', { origin }, b, false, { acknowledged() { original = true } })
      if (pendingBindings.get(origin.session) !== pending) return fail('session-stale', 'origin invalidated during binding')
    } finally {
      pending.delete(origin)
      if (!pending.size && pendingBindings.get(origin.session) === pending) pendingBindings.delete(origin.session)
    }
    if (!bound.ok) return bound
    if (channel !== f.channel || f.fenced) return disconnected()
    const current = f.origins.get(origin.session)
    if (current && sameOrigin(current, origin) && f.ownerOriginVersions.get(key) === bound.value) return bound
    if (current !== existing) return fail('session-stale', 'origin changed while awaiting bind')
    if (sshRegistrationCurrent && original) sshOrigins.set(origin, channel)
    f.origins.set(origin.session, origin)
    f.ownerOriginVersions.set(key, bound.value)
    return ok(bound.value)
  }

  async function doUnbindOrigin(ref: OriginRef, b: Budget): Promise<Result<'unbound'>> {
    if (f.channel === null || f.fenced) return disconnected()
    ref = originRefOf(ref)
    pendingBindings.delete(ref.session)
    const prior = knownOriginFor(ref)
    if (prior) sshOrigins.delete(prior)
    const result = await send<'unbound'>('unbind-origin', { origin: ref }, b, false)
    if (!result.ok) {
      await disconnect()
      return result
    }
    const existing = f.origins.get(ref.session)
    if (existing !== undefined && existing.epoch === ref.epoch && existing.hostRun === ref.hostRun) {
      f.origins.delete(ref.session)
    }
    f.ownerOriginVersions.delete(originKeyOf(ref))
    return ok('unbound')
  }

  async function doBindCandidate(path: string, b: Budget): Promise<Result<Opaque>> {
    if (f.fenced || f.disposePromise !== null) return disconnected()
    const within = checkBudget(b)
    if (!within.ok) return within
    if (typeof path !== 'string' || path.length === 0 || path.length > 4096 || !isLosslessText(path)) {
      return fail('invalid-ref', 'a candidate path must be a non-empty lossless path')
    }
    const ref = asOpaque('follower-candidate:' + f.newId())
    f.candidateValues.set(ref, path)
    return ok(ref)
  }

  async function doBindEdit(edit: RootEdit, b: Budget): Promise<Result<Opaque>> {
    if (f.fenced || f.disposePromise !== null) return disconnected()
    const within = checkBudget(b)
    if (!within.ok) return within
    const validated = validateRootEdit(edit)
    if (!validated.ok) return validated
    const ref = asOpaque('follower-edit:' + f.newId())
    f.editValues.set(ref, validated.value)
    return ok(ref)
  }

  async function doBindSelection(selection: BoundSelection, b: Budget): Promise<Result<Opaque>> {
    if (f.fenced || f.disposePromise !== null) return disconnected()
    const within = checkBudget(b)
    if (!within.ok) return within
    const normalized = normalizeSelection(selection)
    if (!normalized.ok) return normalized
    const stored: BoundSelection = normalized.value.kind === 'restore'
      ? { kind: 'restore', members: normalized.value.canonical.members.map(item => ({ member: item.member, access: item.access })) }
      : normalized.value
    const ref = asOpaque('follower-selection:' + f.newId())
    f.selectionValues.set(ref, stored)
    return ok(ref)
  }

  async function doBindInteraction(planId: Id, b: Budget): Promise<Result<Opaque>> {
    if (f.channel === null || f.fenced) return disconnected()
    return send<Opaque>('bind-interaction', { plan: planId }, b, false)
  }

  function disconnected(): Result<never> {
    if (f.fenced) return fail('authority-changed', 'the Authority connection was lost; reconnect before retrying')
    return fail('authority-unavailable', 'the Authority Follower is not connected')
  }

  function matchesPlan(plan: Plan): Result<true> {
    if (typeof plan !== 'object' || plan === null || typeof plan.id !== 'string' || plan.id.length === 0) {
      return fail('capability-invalid', 'the plan must carry a non-empty plan id')
    }
    const cached = f.plans.get(plan.id)
    if (cached === undefined) return fail('plan-not-found', 'the plan is not in this Follower plan cache')
    if (cached.digest !== plan.digest || !sameStamp(cached.version, plan.version)
      || cached.summary.length !== plan.summary.length
      || !cached.summary.every((line, index) => line === plan.summary[index])) {
      return fail('plan-mismatch', 'the presented plan differs from the proposed plan')
    }
    return ok(true)
  }

  let connectionEpoch = Symbol()
  let closeFailed = false
  const releasing = new Set<Promise<void>>()
  function releaseChannel(channel: Channel) {
    const released = Promise.resolve().then(() => channel.dispose()).catch(() => { closeFailed = true })
      .finally(() => { releasing.delete(released) })
    releasing.add(released)
    return released
  }
  async function doConnect(b: Budget): Promise<Result<{ gen: U64 }>> {
    const within = checkBudget(b)
    if (!within.ok) return within
    const epoch = connectionEpoch
    const current = () => {
      if (f.disposePromise !== null) return fail('authority-unavailable', 'the Authority Follower is disposed')
      if (epoch !== connectionEpoch) return disconnected()
      return checkBudget(b)
    }
    f.fenced = true
    if (f.channel !== null) {
      const stale = f.channel
      f.channel = null
      f.connected = false
      clearOwnerSide()
      await releaseChannel(stale)
    }
    if (releasing.size) await Promise.all(releasing)
    const beforeAttach = current()
    if (!beforeAttach.ok) return beforeAttach
    if (closeFailed) return fail('authority-unavailable', 'previous Authority cleanup incomplete')
    clearOwnerSide()
    const attached = await f.transport.attach(f.profile, f.health, b)
    if (!attached.ok) return attached
    const channel = attached.value
    const valid = current()
    if (!valid.ok) {
      await releaseChannel(channel)
      return valid
    }
    const attested = channel.generation
    if (attested === undefined) {
      await releaseChannel(channel)
      return fail('peer-rejected', 'the channel handshake did not attest an Authority generation')
    }
    const peer = channel.peer
    if (peer !== undefined) {
      if (peer.profile.id !== f.profile.id || peer.profile.store !== f.profile.store
        || peer.profile.bindingEpoch !== f.profile.bindingEpoch || peer.profile.anchor !== f.profile.anchor) {
        await releaseChannel(channel)
        return fail('profile-mismatch', 'the attached Authority serves a different Profile')
      }
    }
    sshRegistration = undefined
    f.channel = channel
    f.generation = attested
    f.connected = true
    f.fenced = false
    f.connectionId = f.newId()
    f.nextSeq = '1' as U64
    clearPlanCache()
    f.ownerOriginVersions.clear()
    f.ownerCandidateRefs.clear()
    f.ownerEditRefs.clear()
    f.ownerSelectionRefs.clear()
    void channel.closed.then(() => onChannelFenced(channel), () => onChannelFenced(channel))
    return ok({ gen: attested })
  }

  async function connect(b: Budget): Promise<Result<{ gen: U64 }>> {
    if (f.disposePromise !== null) return fail('authority-unavailable', 'the Authority Follower is disposed')
    if (f.connecting !== null) return f.connecting
    const promise = doConnect(b)
    f.connecting = promise
    try {
      return await promise
    } finally {
      if (f.connecting === promise) f.connecting = null
    }
  }

  async function disconnect(): Promise<void> {
    connectionEpoch = Symbol()
    const channel = f.channel
    f.channel = null
    f.connected = false
    f.fenced = true
    clearOwnerSide()
    if (channel !== null) await releaseChannel(channel)
    if (releasing.size) await Promise.all(releasing)
  }

  function dispose(): Promise<void> {
    if (f.disposePromise !== null) return f.disposePromise
    const promise = (async (): Promise<void> => {
      // A connect in flight may still be awaiting transport.attach; let it
      // observe disposePromise, dispose its channel and finish before teardown.
      if (f.connecting !== null) {
        try { await f.connecting } catch { /* connect resolves Result; be defensive */ }
      }
      await disconnect()
      if (closeFailed) throw new Error('Authority cleanup incomplete')
    })()
    f.disposePromise = promise
    return promise
  }

  const facade: AuthorityControlFacade = {
    role: 'follower',
    get generation(): U64 {
      return f.generation
    },
    propose: (change, b) => doPropose(change, b),
    approve: doApprove,
    submit: doSubmit,
    async management(origin, b) {
      if (f.channel === null || f.fenced) return disconnected()
      const bound = await ensureOriginBound(origin, b)
      if (!bound.ok) return bound
      const result = await send<ManagementView>('management', { origin: originRefOf(origin) }, b, false)
      if (!result.ok) return result
      const { key, version } = result.value
      if (key.store !== origin.key.store || key.primarySpelling !== origin.key.primarySpelling ||
        version.hostRun !== origin.hostRun || version.gen !== f.generation) return fail('authority-changed', 'management origin mismatch')
      return result
    },
    list: doList,
    refresh: doRefresh,
    receipt: doReceipt,
    matchesPlan,
    admit: doAdmit,
    async admitSsh(request, b) {
      if (this !== facade) return fail('authority-changed', 'private SSH admission requires the original Host')
      return sshResult(() => doSsh(request, narrowBudget(b, MAX_CONTROL_REMAINING_MS)))
    },
    async admitExecution(request, b) {
      if (f.channel === null || f.fenced) return disconnected()
      const invocation = structuredClone(request)
      const origin = knownOriginFor(invocation.origin)
      if (!origin) return fail('session-stale', 'execution requires a bound origin')
      const channel = f.channel
      const result = await send<ExecutionProjection>('execution', { invocation }, b, true)
      if (!result.ok) return result
      const within = checkBudget(b)
      if (!within.ok) return within
      if (channel !== f.channel || f.fenced || knownOriginFor(invocation.origin) !== origin ||
        !sameOrigin(result.value.origin, origin) || canonicalJson(result.value.invocation) !== canonicalJson(invocation)) {
        return fail('authority-changed', 'execution projection belongs to another origin or invocation')
      }
      return result
    },
    register: doRegister,
    retire: doRetire,
    barrier: doBarrier,
    blocked: doBlocked,
    resume: doResume,
    cancel: doCancel,
    bindCandidate: doBindCandidate,
    bindEdit: doBindEdit,
    readRemoteGrants: (origin, b) => send<readonly import('@dsh-plugin-multi-root-workspace/application/ports').RemoteGrantRecord[]>('remote-grants', { origin: originRefOf(origin) }, b, false),
    bindSelection: doBindSelection,
    bindInteraction: doBindInteraction,
    bindOrigin: doBindOrigin,
    unbindOrigin: doUnbindOrigin,
    disconnect,
  }

  Object.defineProperty(facade, 'admitSsh', { enumerable: false, configurable: false, writable: false })

  return {
    facade,
    async reminders(ref, b, input) {
      const origin = knownOriginFor(ref)
      const registration = sshRegistration
      const channel = f.channel
      const trusted = () => !!origin && !!channel && !!registration && registration === sshRegistration &&
        reminderRegistrationPeer?.(structuredClone(registration)) === true && sshOrigins.get(origin) === channel &&
        !pendingBindings.has(origin.session) && knownOriginFor(ref) === origin && this.businessReady
      if (!origin || !trusted()) return fail('session-stale', 'reminder origin unavailable')
      const request = parseReminderRequest(input)
      if (!request.ok) return request
      const connected = this.captureConnection()
      const result = await send<ReminderView>('worktree-reminders',
        { origin: originRefOf(origin), reminder: request.value }, b, false)
      if (!result.ok) return result
      if (!checkBudget(b).ok || !connected() || !trusted() || !matchesReminder(request.value, result.value)) {
        return fail('authority-changed', 'reminder projection changed')
      }
      return result
    },
    proposeRestore: (selection, origin, b) => doPropose({ kind: 'restore', selection }, b, { ...origin }),
    captureConnection() {
      const channel = f.channel
      return () => channel !== null && f.channel === channel && !f.fenced
    },
    get businessReady() { return this.connected && uncertainGeneration !== f.generation },
    get connected() { return f.connected && !f.fenced && f.channel !== null && !f.disposePromise },
    get generation(): U64 {
      return f.generation
    },
    connect,
    dispose,
  }
}
