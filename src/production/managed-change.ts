/** Private trusted Host confirmation. No wire argument selects the callback. */
import { randomUUID } from 'node:crypto'
import { isSha256Hex, parseCanonicalU64 } from '@dsh-plugin-multi-root-workspace/domain'
import type { Context } from '@deepseek-ai/cordis'
import { fail, ok, type Access, type Budget, type Id, type ManagementView, type OriginRef, type Plan, type Receipt, type Result, type RootEdit } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { AuthorityHost, ManagedHost, SupervisedWorktreeDiscovery } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'
import { installedAuthority } from './installed-authority.ts'
import { sessionProposalRef } from './managed-session-ids.ts'
import { guardReminderRevision, trackedWorktreeGuard } from './managed-worktree-tracker.ts'
import { productionRootContext } from './root-context.ts'
import { managedSessionOrigin, readInstalledRoots, recheckLiveSession, resolveRootLiveSession, rootHostSessions } from './root-gate.ts'

export type Intent =
  | { kind: 'add'; path: string; access: Access }
  | { kind: 'remove' | 'revoke'; member: Id }
  | { kind: 'restore'; member: Id }
  | { kind: 'access'; member: Id; access: Access }
  | Extract<RootEdit, { kind: 'alias-id' | 'skills' }>

export type ReceiptLookup = Readonly<{ request: Id; digest: Plan['digest']; rev: Plan['version']['rev']; scope: Plan['digest'] }>
export type LookupApproved = (request: Id, signal: AbortSignal) => Promise<ReceiptLookup | undefined>

function receiptScope(managed: ManagedHost, key: ManagementView['key']) {
  const { id, bindingEpoch } = managed.profile
  return sha256Hex(canonicalJson({ id, bindingEpoch, install: managed.binding.install, key }))
}

export type WorktreeCandidate = Parameters<SupervisedWorktreeDiscovery['guard']>[1]
type WorktreeGuard = Parameters<NonNullable<AuthorityHost['proposeWorktree']>>[1]
export type WorktreeAddition = Extract<ReturnType<NonNullable<AuthorityHost['takeWorktreeAddition']>>, { ok: true }>['value']
export type WorktreeRequest = Readonly<{
  candidate: WorktreeCandidate
  committed: (addition: WorktreeAddition) => void
  reminder?: Readonly<{ revision: number; current: () => boolean }>
}>

export type ConfirmRoots = (review: {
  lookup: ReceiptLookup
  origin: OriginRef; primary: string; intent: Intent; view: ManagementView; plan: Plan; request: Id
  sessions: ReturnType<typeof rootHostSessions>; limitations: readonly string[]
}, signal: AbortSignal) => Promise<Pick<Plan, 'id' | 'digest'> & { request: Id } | null>

type Pending = { origin: OriginRef; cancel: AbortController; plan?: Id; submitting: boolean }
const pending = new WeakMap<Context, Pending>()

export function cancelRootChange(ctx: Context, origin: OriginRef, plan: string): boolean {
  const active = pending.get(productionRootContext(ctx))
  if (!active || active.submitting || !active.plan || active.plan !== plan ||
    canonicalJson(active.origin) !== canonicalJson(origin) || active.cancel.signal.aborted) return false
  active.cancel.abort()
  return true
}

export async function changeInstalledRoot(
  ctx: Context, managed: ManagedHost, ref: OriginRef, view: ManagementView,
  intent: Intent, confirm: ConfirmRoots, external: AbortSignal, worktree?: WorktreeRequest,
  cleanupGuard?: WorktreeGuard & { kind: 'remove' },
): Promise<Result<Receipt>> {
  intent = structuredClone(intent)
  const candidateInput = worktree?.candidate
  const committed = worktree?.committed
  const reminder = worktree?.reminder
  if (worktree !== undefined && (!candidateInput || typeof committed !== 'function')) {
    return fail('invalid-ref', 'a worktree request requires a candidate and committed callback')
  }
  // A cleanup guard pins its frozen facts before any await: it only ever
  // accompanies a bare remove, never a tracked add.
  if (cleanupGuard !== undefined &&
    (worktree !== undefined || intent.kind !== 'remove' || cleanupGuard.kind !== 'remove' ||
     cleanupGuard.member !== intent.member || typeof cleanupGuard.current !== 'function' ||
     typeof cleanupGuard.recheck !== 'function')) {
    return fail('plan-mismatch', 'the worktree cleanup guard does not match the requested remove')
  }
  const root = productionRootContext(ctx)
  const startup = installedAuthority(root)
  const host = startup?.host
  const controller = startup?.management
  if (!host || !startup.launch.supervisedEntry || !startup.launch.ticket || controller?.host !== managed || controller.confirm !== confirm ||
    managed.authority?.propose !== host.facade.propose ||
    managed.binding.hostRun !== ref.hostRun || !managed.precheck().ok) return fail('authority-unavailable', 'Host is unavailable')
  if (pending.has(root)) return fail('registry-contended', 'a confirmation is already pending')
  const live = resolveRootLiveSession(root, ref)
  if (!live.ok) return live
  const origin = managedSessionOrigin(root, live.value)
  if (canonicalJson(origin.key) !== canonicalJson(view.key)) return fail('session-stale', 'workspace changed')
  const proposeWorktree = host.proposeWorktree
  const takeWorktreeAddition = host.takeWorktreeAddition
  const discover = controller.discoverWorktrees
  if (worktree !== undefined &&
    (intent.kind !== 'add' || !proposeWorktree || !takeWorktreeAddition || !discover)) {
    return fail('authority-unavailable', 'the original worktree connection is unavailable')
  }
  if (cleanupGuard !== undefined && !proposeWorktree) {
    return fail('authority-unavailable', 'the original worktree connection is unavailable')
  }
  const current = host.captureConnection()
  const api = host.facade
  const { propose, bindInteraction, bindCandidate, approve, submit, receipt: readReceipt } = api
  const binding = managed.binding
  const authority = managed.authority
  const ticket = startup.launch.ticket
  const attached = () => installedAuthority(root) === startup && startup.management === controller &&
    controller.host === managed && controller.confirm === confirm && managed.binding === binding &&
    managed.authority === authority && startup.launch.ticket === ticket && startup.host === host &&
    host.facade === api && api.propose === propose && api.bindInteraction === bindInteraction &&
    api.bindCandidate === bindCandidate && api.approve === approve && api.submit === submit && api.receipt === readReceipt &&
    host.proposeWorktree === proposeWorktree && host.takeWorktreeAddition === takeWorktreeAddition &&
    controller.discoverWorktrees === discover &&
    !startup.retired && current() && (!controller.managementCurrent || controller.managementCurrent() === true)
  const cancel = new AbortController()
  const signal = AbortSignal.any([external, cancel.signal, AbortSignal.timeout(30_000)])
  const budget = { signal, deadlineMonoMs: performance.now() + 30_000 }
  const cleanup = (): Budget => ({ signal: AbortSignal.timeout(3000), deadlineMonoMs: performance.now() + 3000 })
  const active: Pending = { origin: ref, cancel, submitting: false }
  const valid = () => !signal.aborted && performance.now() < budget.deadlineMonoMs && attached() &&
    host.connected && managed.precheck().ok && recheckLiveSession(root, live.value).ok
  const release = root.on('session/disposed', session => {
    if (session === live.value.session) cancel.abort()
  }, { global: true })
  const timer = setInterval(() => { if (!valid()) cancel.abort() }, 100)
  timer.unref()
  pending.set(root, active)
  const request = randomUUID() as Id
  let discard = true
  try {
    if (!valid()) return fail('cancelled', 'the request expired')
    let submitPlan: () => ReturnType<typeof api.propose>
    let guard: (WorktreeGuard & { kind: 'add' }) | undefined
    let addPath: string | undefined
    let addAccess: Access | undefined
    if (intent.kind === 'add') {
      const path = intent.path
      const access = intent.access
      addPath = path
      addAccess = access
      if (worktree !== undefined) {
        const issued = discover!.guard(ref, candidateInput!)
        if (!issued.ok) return issued
        if (issued.value.kind !== 'add' || issued.value.path !== path) {
          return fail('plan-mismatch', 'the issued worktree guard does not match the requested add')
        }
        // Only a linked checkout (kind 'B') gets durable tracking, through the
        // privately bound tracker — never a controller-reachable callback.
        // The frozen wrapped guard carries it once; inside the Owner queue
        // after the receipt's high-water mark it fires only while the request
        // attachment and the ORIGINAL guard's currency both hold.
        guard = candidateInput!.kind === 'B'
          ? trackedWorktreeGuard(host, origin.key.primarySpelling, candidateInput!, issued.value, attached)
          : issued.value
        if (guard === undefined) return fail('authority-unavailable', 'worktree tracking unavailable')
        if (reminder) guard = guardReminderRevision(host, view, guard, reminder)
      }
      const candidate = await api.bindCandidate(path, budget)
      if (!candidate.ok) return candidate
      submitPlan = worktree === undefined
        ? () => api.propose({ kind: 'add', origin: ref, candidate: candidate.value, access }, budget)
        : async () => {
          const source = sessionProposalRef(host, ref)
          return source.ok
            ? proposeWorktree!({ kind: 'add', origin: source.value, candidate: candidate.value, access }, guard!, budget)
            : source
        }
    } else if (intent.kind === 'alias-id' || intent.kind === 'skills') {
      if (!view.rows.some(row => row.member.id === intent.member)) return fail('invalid-ref', 'the selected member is unavailable')
      const edit = await api.bindEdit(intent, budget)
      if (!edit.ok) return edit
      submitPlan = () => api.propose({ kind: intent.kind, edit: edit.value, origin: ref }, budget)
    } else if (intent.kind === 'restore') {
      const row = view.rows.find(row => row.member.id === intent.member)
      if (!row?.restoreRequired || row.member.state !== 'available' || row.member.access === 'read-only') {
        return fail('revive-target-changed', 'the selected grant is not awaiting write restoration')
      }
      const propose = host.proposeRestore
      if (!propose) return fail('authority-unavailable', 'the original restore connection is unavailable')
      const selection = await api.bindSelection({ kind: 'restore',
        members: [{ member: row.member.id, access: row.member.access }] }, budget)
      if (!selection.ok) return selection
      submitPlan = async () => {
        const source = sessionProposalRef(host, ref)
        return source.ok ? propose(selection.value, source.value, budget) : source
      }
    } else if (cleanupGuard !== undefined) {
      // A guarded cleanup submits ONLY through proposeWorktree with the frozen
      // remove guard — never through the ordinary remove path.
      const member = intent.member
      submitPlan = async () => {
        const source = sessionProposalRef(host, ref)
        return source.ok
          ? proposeWorktree!({ kind: 'remove', member, origin: source.value }, cleanupGuard, budget)
          : source
      }
    } else submitPlan = () => api.propose({ ...intent, origin: ref }, budget)
    if (!valid()) return fail('cancelled', 'the request expired')
    const proposal = await submitPlan()
    if (!proposal.ok) return proposal
    const plan = proposal.value
    active.plan = plan.id
    if (!valid() || canonicalJson(plan.version) !== canonicalJson(view.version)) return fail('revision-conflict', 'the view changed')
    const sessions = rootHostSessions(root).filter(session => session.header.cwd === origin.key.primarySpelling)
    const lookup = { request, digest: plan.digest, rev: view.version.rev, scope: receiptScope(managed, view.key) }
    const review = structuredClone({ lookup, origin: ref, primary: origin.key.primarySpelling, intent, view, plan, request, sessions,
      limitations: [
        'Affects this workspace across sessions and Hosts. Only local live sessions are listed.',
        'A session, policy, binding, revision or target change can invalidate this plan.',
        'Already admitted work may finish. Existing processes and terminals retain their permissions until restarted.',
        'Without active protection, native Full can still write. Saving access does not enable unsupported operations.',
        ...(candidateInput?.kind === 'A'
          ? ['The main checkout shares the same Git metadata; its shown path may be the parent directory of the Git store rather than the checkout itself.']
          : []),
        ...(candidateInput?.kind === 'B'
          ? ['This linked checkout shares Git metadata with the main checkout. The selected access applies to this linked checkout.']
          : []),
        ...(cleanupGuard !== undefined
          ? ['This worktree is missing. Until cleanup, a new directory at the same path may inherit its authorization. Cleanup removes only the workspace registration.']
          : []),
      ] })
    const cancelled = new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }))
    const decision = await Promise.race([confirm(review, signal), cancelled])
    if (!decision || decision.id !== plan.id || decision.digest !== plan.digest || decision.request !== request || !valid()) {
      return fail('cancelled', 'the plan was not confirmed')
    }
    const fresh = await readInstalledRoots(root, ref, budget, 'management')
    if (!fresh.ok) return fresh
    if (!valid() || canonicalJson(fresh.value) !== canonicalJson(view)) return fail('revision-conflict', 'the view changed')
    const interaction = await api.bindInteraction(plan.id, budget)
    if (!interaction.ok) return interaction
    if (!valid()) return fail('cancelled', 'confirmation expired')
    const approved = await api.approve(plan.id, interaction.value, budget)
    if (!approved.ok) return approved
    if (!valid()) return fail('cancelled', 'confirmation expired')
    active.submitting = true
    discard = false
    const unknown = () => fail<never>('outcome-unknown', 'check the original receipt before retrying', { correlation: request })
    const submitted = await api.submit(plan.id, approved.value, request, budget).catch(unknown)
    if (!submitted.ok && submitted.error.code !== 'outcome-unknown' && submitted.error.code !== 'authority-unavailable' &&
      submitted.error.code !== 'timeout' && submitted.error.code !== 'cancelled') {
      discard = true
      return submitted
    }
    if (!attached() || !host.connected || !recheckLiveSession(root, live.value).ok) return unknown()
    const receipt = await api.receipt(origin, request, cleanup())
    if (!attached() || !host.connected || !recheckLiveSession(root, live.value).ok) return unknown()
    if (receipt.ok && !receipt.value && !submitted.ok && submitted.error.code !== 'outcome-unknown') {
      discard = true
      return unknown()
    }
    if (!receipt.ok || !receipt.value || BigInt(receipt.value.rev) !== BigInt(plan.version.rev) + 1n || receipt.value.request !== request || receipt.value.digest !== plan.digest ||
      (submitted.ok && canonicalJson(receipt.value) !== canonicalJson(submitted.value)) || !attached()) return unknown()
    if (!submitted.ok) {
      const recovered = await api.management(origin, cleanup())
      if (!recovered.ok || recovered.value.version.gen !== plan.version.gen ||
        BigInt(recovered.value.version.rev) < BigInt(receipt.value.rev) || !attached() ||
        !host.connected || !recheckLiveSession(root, live.value).ok) return unknown()
    }
    if (worktree !== undefined) {
      const added = takeWorktreeAddition!(plan.id, receipt.value, origin, cleanup())
      if (!added.ok || added.value.path !== addPath || added.value.access !== addAccess ||
        !attached() || !host.connected || !recheckLiveSession(root, live.value).ok || !guard!.current()) {
        return unknown()
      }
      committed!(added.value)
    }
    return ok(receipt.value)
  } catch {
    return active.submitting ? fail('outcome-unknown', 'verify the original receipt', { correlation: request })
      : fail('authority-unavailable', 'confirmation interrupted')
  } finally {
    clearInterval(timer)
    cancel.abort()
    try { release() } catch { /* still cancel and release the pending slot */ }
    try {
      if (active.plan && discard && current()) {
        const result = await api.cancel(active.plan, cleanup())
        if (!result.ok && !['not-found', 'already-committed'].includes(result.error.code)) await api.disconnect()
      }
    } catch { await api.disconnect().catch(() => undefined) }
    finally { pending.delete(root) }
  }
}


/** The original confirmation supplies correlation data only. An old Origin,
 * token, grant or installation address is never accepted from the caller. */
export async function queryInstalledChange(ctx: Context, ref: OriginRef, request: Id, external: AbortSignal): Promise<Result<Receipt>> {
  const root = productionRootContext(ctx)
  const startup = installedAuthority(root)
  const host = startup?.host
  const controller = startup?.management
  const unresolved = () => fail<never>('outcome-unknown', 'the original result is unconfirmed', { correlation: request })
  if (!host || !controller?.lookupApproved || !startup.launch.supervisedEntry || !startup.launch.ticket ||
    controller.host.binding.hostRun !== ref.hostRun || controller.host.authority?.receipt !== host.facade.receipt) return unresolved()
  const live = resolveRootLiveSession(root, ref)
  if (!live.ok) return live
  const origin = managedSessionOrigin(root, live.value)
  const current = host.captureConnection()
  const lookup = controller.lookupApproved
  const api = host.facade
  const receipt = api.receipt
  const binding = controller.host.binding
  const signal = AbortSignal.any([external, AbortSignal.timeout(5000)])
  const budget = { signal, deadlineMonoMs: performance.now() + 5000 }
  const valid = () => !signal.aborted && performance.now() < budget.deadlineMonoMs &&
    installedAuthority(root) === startup && !startup.retired && startup.host === host && startup.management === controller &&
    controller.lookupApproved === lookup && host.facade === api && api.receipt === receipt && controller.host.binding === binding &&
    host.connected && current() && controller.host.precheck().ok && recheckLiveSession(root, live.value).ok &&
    (!controller.managementCurrent || controller.managementCurrent() === true)
  try {
    if (!valid()) return unresolved()
    const cancelled = new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }))
    const record = structuredClone(await Promise.race([lookup.call(controller, request, signal), cancelled]))
    if (!valid() || !record || record.request !== request || record.scope !== receiptScope(controller.host, origin.key) ||
      !isSha256Hex(record.digest) || typeof record.rev !== 'string' || record.rev.length > 20 ||
      !parseCanonicalU64(record.rev).ok) return unresolved()
    const view = await readInstalledRoots(root, ref, budget, 'management')
    if (!valid() || !view.ok || BigInt(view.value.version.rev) <= BigInt(record.rev)) return unresolved()
    const result = await receipt.call(api, origin, request, budget)
    if (!valid() || !result.ok || !result.value || result.value.request !== request ||
      result.value.digest !== record.digest || BigInt(result.value.rev) !== BigInt(record.rev) + 1n) return unresolved()
    return ok(result.value)
  } catch { return unresolved() }
}
