/** Explicit installer-only confirmation. No command, panel or environment input can approve a plan. */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { fail, type Budget, type Id, type Receipt, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { installedAuthority } from './installed-authority.ts'
import { sessionProposalRef } from './managed-session-ids.ts'
import { managedSessionOrigin, recheckLiveSession, resolveRootLiveSession, rootOriginOf } from './root-gate.ts'
import { productionRootContext } from './root-context.ts'

const pending = new WeakSet<Context>()

export async function confirmInstalledMigration(ctx: Context, sessionId: string, budget: Budget): Promise<Result<Receipt>> {
  const root = productionRootContext(ctx)
  const startup = installedAuthority(root)
  const installation = startup?.launch.installation
  const host = startup?.host
  const legacy = startup?.legacy
  if (!host || host.role !== 'owner' || !legacy || installation?.kind !== 'legacy' || !installation.confirm) {
    return fail('confirmation-required', 'the original installer and its confirmation surface are required')
  }
  if (pending.has(root)) return fail('registry-contended', 'an installer confirmation is already pending')
  const ref = rootOriginOf(root, sessionId)
  if (!ref.ok) return ref
  const live = resolveRootLiveSession(root, ref.value)
  if (!live.ok) return live
  const origin = managedSessionOrigin(root, live.value)
  const { op, profile, store, epoch } = legacy
  const source = legacy.read(op)
  if (!source?.claims?.some(c => c.primarySpelling === origin.key.primarySpelling) ||
    !source.isolation || origin.key.store !== store) return fail('legacy-conflict', 'the original claim does not match this session')
  const sourceDigest = source.isolation.sourceDigest
  const remaining = budget.deadlineMonoMs - performance.now()
  if (!Number.isFinite(remaining) || remaining <= 0 || budget.signal.aborted) return fail('cancelled', 'installation expired')
  const done = new AbortController()
  const ended = new AbortController()
  const signal = AbortSignal.any([ended.signal, done.signal, budget.signal, AbortSignal.timeout(Math.min(Math.ceil(remaining), 2147483647))])
  const current = host.captureConnection()
  const valid = () => !signal.aborted && performance.now() < budget.deadlineMonoMs && !startup.retired &&
    startup.host === host && current() && host.connected && recheckLiveSession(root, live.value).ok && !!legacy.read(op)
  const api = host.facade
  const request = randomUUID() as Id
  let pendingPlan: Id | undefined
  const cleanupBudget = (): Budget => ({ signal: AbortSignal.timeout(3000), deadlineMonoMs: performance.now() + 3000 })
  const release = root.on('session/disposed', session => {
    if (session === live.value.session) ended.abort()
  }, { global: true })
  const monitor = setInterval(() => {
    if (startup.retired || startup.host !== host || !host.connected || !current()) ended.abort()
  }, 100)
  monitor.unref()
  pending.add(root)
  try {
    const bound = await api.bindOrigin(origin, budget)
    if (!bound.ok) return bound
    const journal = startup.launch.reservation
    const primary = sha256Hex(origin.key.primarySpelling)
    const lookup = journal?.lookup()
    if (lookup) {
      if (lookup.primary !== primary || !valid()) return fail('legacy-conflict', 'the original migration workspace is required')
      const uncertain = () => fail<never>('outcome-unknown', 'the original seal is unconfirmed', { correlation: lookup.request })
      try {
        const saved = await api.receipt(origin, lookup.request, budget)
        if (!saved.ok || !saved.value || saved.value.request !== lookup.request || saved.value.digest !== lookup.digest ||
          saved.value.rev !== lookup.expectedRevision || !valid()) return uncertain()
        const view = await api.management(origin, budget)
        if (!view.ok || view.value.version.gen !== host.generation ||
          BigInt(view.value.version.rev) < BigInt(saved.value.rev) || !valid()) return uncertain()
        return { ok: true, value: saved.value }
      } catch { return uncertain() }
    }
    const selection = await api.bindSelection({ kind: 'migrate', op, sourceDigest }, budget)
    if (!selection.ok) return selection
    if (!valid()) return fail('legacy-conflict', 'installation changed before proposal')
    if (!host.proposeMigration) return fail('authority-unavailable', 'the original Owner is required')
    const sourceRef = sessionProposalRef(host, ref.value)
    if (!sourceRef.ok) return sourceRef
    const proposed = await host.proposeMigration(selection.value, sourceRef.value, budget)
    if (!proposed.ok) return proposed
    const { id: plan, digest } = proposed.value
    pendingPlan = plan
    if (!valid()) return fail('legacy-conflict', 'installation changed before confirmation')
    const decision = { profile, store, epoch, operation: op, source: sourceDigest, claims: source.claims,
      plan, digest, request, session: ref.value.session }
    const cancelled = new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }))
    if (signal.aborted) return fail('cancelled', 'installation expired')
    const answer = await Promise.race([installation.confirm(structuredClone(decision), signal), cancelled])
    if (ended.signal.aborted) return fail('session-stale', 'the original installer session ended')
    if (signal.aborted) return fail('cancelled', 'installer confirmation cancelled')
    if (answer?.plan !== plan || answer.digest !== digest || answer.request !== request) {
      return fail('confirmation-required', 'no matching installer decision')
    }
    if (!valid()) return fail('legacy-conflict', 'installation changed during confirmation')
    const interaction = await api.bindInteraction(plan, budget)
    if (!interaction.ok) return interaction
    const approved = await api.approve(plan, interaction.value, budget)
    if (!approved.ok) return approved
    if (!valid()) return fail('legacy-conflict', 'installation changed before seal')
    journal?.remember({ primary, plan, digest, request, expectedRevision: String(BigInt(proposed.value.version.rev) + 1n) })
    if (!valid()) return fail('outcome-unknown', 'seal interrupted after reservation', { correlation: request })
    let submitted: Result<Receipt>
    try { submitted = await api.submit(plan, approved.value, request, budget) }
    catch { submitted = fail('outcome-unknown', 'installer submission interrupted') }
    if (!submitted.ok && !['outcome-unknown', 'authority-unavailable', 'timeout', 'cancelled'].includes(submitted.error.code)) {
      return submitted
    }
    // A transport failure can arrive after the seal. Never submit twice, or
    // infer success from the current migration stage without this plan's receipt.
    if (submitted.ok) pendingPlan = undefined
    try {
      if (current() && host.connected && !startup.retired && startup.host === host) {
        const receipt = await api.receipt(origin, request, cleanupBudget())
        if (receipt.ok && receipt.value) {
          pendingPlan = undefined
          const saved = receipt.value
          if (saved.request === request && saved.digest === digest &&
            saved.rev === String(BigInt(proposed.value.version.rev) + 1n) &&
            (!submitted.ok || (submitted.value.id === saved.id && submitted.value.request === request &&
              submitted.value.rev === saved.rev && submitted.value.digest === digest)) &&
            current() && host.connected && !startup.retired && startup.host === host) {
            if (!submitted.ok) {
              const view = await api.management(origin, cleanupBudget())
              if (!view.ok || view.value.version.gen !== proposed.value.version.gen ||
                BigInt(view.value.version.rev) < BigInt(saved.rev) || !current() || startup.retired || !host.connected) {
                return fail('outcome-unknown', 'the migration is awaiting recovery', { correlation: request })
              }
            }
            return { ok: true, value: saved }
          }
        }
      }
    } catch { /* Preserve uncertainty and the original request for recovery. */ }
    return fail('outcome-unknown', 'check the original installer receipt before retrying', { correlation: request })
  } catch {
    return fail('authority-unavailable', 'migration confirmation interrupted')
  } finally {
    clearInterval(monitor)
    try { release() } catch { /* Always release the pending slot. */ }
    done.abort()
    try {
      if (pendingPlan && current()) {
        const cancelled = await api.cancel(pendingPlan, cleanupBudget())
        if (!cancelled.ok && !['not-found', 'already-committed'].includes(cancelled.error.code)) await api.disconnect()
      }
    } catch { await api.disconnect().catch(() => undefined) }
    finally { pending.delete(root) }
  }
}
