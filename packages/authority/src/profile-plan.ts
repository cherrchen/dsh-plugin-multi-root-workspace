import type {
  AuthorityStore, Budget, Lease, LocalReferenceTable, Opaque, PlanExecution, Receipt, RegistryTransaction, Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { buildPlanDraft, canonicalJson, sha256Hex, validateConfirmationSubmission, type ConfirmationBinding, type PlanDraftInput } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { verifyHighWater } from './migration.ts'
import { buildExecutionDocument, encodeExecutionDocument, scopeDigestOf } from './plans.ts'
import type { Hash, Id, Profile, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import { copyProfile, planProfileCopy, profileReservation, transitionOperation, transitionProfileBinding, type ProfileContinuityPlan, type ProfileCopyInput, type ProfileCommit } from './profile.ts'

/** Supplied by the local management port. Neither handles nor evidence come from IPC. */
export type ProfileOperation =
  | ({ kind: 'fork'; abandoned?: ProfileCommit; targetProofs: LocalReferenceTable<PlanExecution> } &
    Omit<ProfileCopyInput, 'profile' | 'sourceStore' | 'sourceLease' | 'sourceBudget' | 'targetBudget' | 'confirmation'>)
  | { kind: 'rename' | 'rebind'; op: Id; continuity: Omit<ProfileContinuityPlan, 'token' | 'plan'> }

export type PreparedProfile = {
  boundary: Hash
  summary: string[]
  commit(execution: Omit<PlanExecution, 'execute'>, token: Opaque, request: Id): Promise<Result<Receipt>>
}

/** Rebuild the exact confirmation boundary, including the receiving Store term. */
export function prepareProfileOperation(
  operation: ProfileOperation, profile: Profile, sourceStore: AuthorityStore, sourceLease: Lease,
  sourceProofs: LocalReferenceTable<PlanExecution>, budget: Budget,
  previous?: ProfileCommit,
): Result<PreparedProfile> {
  const store = operation.kind === 'fork' ? operation.targetStore : sourceStore
  const lease = operation.kind === 'fork' ? operation.targetLease : sourceLease
  const proofs = operation.kind === 'fork' ? operation.targetProofs : sourceProofs
  const meta = store.info(lease)
  if (!meta.ok) return meta
  const { gen, rev, bindingEpoch } = meta.value
  const common = { profile: profile.id, sourceStore, sourceLease }
  const summary: string[] = [operation.kind, operation.op, store.store]
  let evidence
  let run: (plan: Id, token: Opaque, write: AuthorityStore['mutate'], commit: { actor: Id; request: Id; digest: Hash }) => Promise<Result<unknown>>
  if (operation.kind === 'fork') {
    if (previous || rev !== '0') return fail('profile-copy-conflict', 'a fork needs a fresh target; recover a committed copy by receipt')
    const selected = planProfileCopy({ ...operation, ...common, targetStore: store.store })
    if (!selected.ok) return selected
    const { sourceRevision, selectionDigest } = selected.value
    const abandoned = operation.abandoned ? { ...operation.abandoned } : undefined
    evidence = { sourceRevision, selectionDigest, targetRun: operation.targetRun, targetEpoch: operation.targetEpoch,
      ...(abandoned && { abandoned }) }
    summary.push(operation.targetProfile, selectionDigest, String(selected.value.selected.length), sourceRevision)
    run = (plan, token, write, commit) => copyProfile({
      ...operation, ...common, sourceBudget: budget, targetBudget: budget,
      confirmation: { plan, token, sourceRev: sourceRevision, selectionDigest },
    }, write, commit, abandoned)
  } else {
    const continuity = { ...operation.continuity }
    evidence = previous ? { continuity, previous } : continuity
    const { newLocator, newAnchor } = continuity
    summary.push(newLocator, newAnchor, sha256Hex(canonicalJson(continuity)))
    run = (plan, token, write, commit) => transitionProfileBinding({
      kind: operation.kind, op: operation.op, profile: profile.id, store, lease, budget,
      newLocator, newAnchor, plan: { ...continuity, plan, token },
    }, write, commit, previous)
  }
  const boundary = sha256Hex(canonicalJson({ summary, evidence, gen, rev, bindingEpoch }))
  return ok({
    boundary, summary,
    async commit(execution, token, request) {
      if (previous) {
        if (!execution.consumption || execution.kind !== 'rebind') return fail('confirmation-required', 'fresh rebind confirmation required')
        const water = await verifyHighWater({ store, lease })
        if (!water.ok) return water
      }
      const committed: Receipt[] = []
      const write = async <T>(held: Lease, generation: U64, body: (tx: RegistryTransaction) => Result<T>): Promise<Result<T>> => {
        if (held !== lease || generation !== gen || committed.length) return fail('authority-changed', 'Profile term changed')
        let result: Result<T> = fail('request-conflict', 'Profile write was already committed')
        const proof = proofs.bind({
          ...execution,
          execute(tx) {
            if (tx.meta.rev !== rev || tx.meta.gen !== gen || tx.meta.bindingEpoch !== bindingEpoch ||
              tx.meta.store !== store.store || tx.meta.phase !== 'live') return fail('plan-mismatch', 'Profile Store changed')
            result = body(tx)
            return result.ok ? ok({ summary }) : result
          },
        }, 'proof')
        try {
          const receipt = store.commit(lease, gen, request, execution.plan, proof)
          if (!receipt.ok) return receipt
          committed.push(receipt.value)
          return result
        } finally { proofs.release(proof) }
      }
      const outcome = await run(execution.plan.id, token, write, { actor: execution.actor, request, digest: execution.plan.digest })
      const receipt = committed[0]
      if (!receipt) return outcome.ok ? fail('plan-mismatch', 'Profile operation did not consume this confirmation') : outcome
      const water = store.identity.advanceHighWater({ store: store.store, gen, rev: receipt.rev, receiptDigest: receipt.digest })
      return outcome.ok && water.ok ? ok(receipt)
        : fail('outcome-unknown', 'query the receiving Store receipt and reconcile the Profile binding', { correlation: request })
    },
  })
}

/**
 * Finish only Index publication after a confirmed Store commit. Called under
 * the recovered Store lease before serving any Profile requests. No token,
 * new approval or second Store mutation is needed for this reconciliation.
 */
export async function recoverProfilePublication(
  operation: Exclude<ProfileOperation, { kind: 'fork' }>, profile: Id, store: AuthorityStore,
  lease: Lease, actor: Id, request: Id,
): Promise<Result<Receipt>> {
  const { kind, op } = operation
  const continuity = { ...operation.continuity }
  const { fromEpoch, oldLocator, oldAnchor, newLocator, newAnchor } = continuity
  const water = await verifyHighWater({ store, lease })
  if (!water.ok) return water
  const meta = store.info(lease)
  if (!meta.ok) return meta
  const current = store.identity.binding(profile)
  if (!current.ok) return current
  const binding = current.value
  const receipt = store.receiptRecord(lease, actor, request)
  if (!receipt.ok) return receipt
  const record = receipt.value
  const summary = [kind, op, store.store, newLocator, newAnchor, sha256Hex(canonicalJson(continuity))]
  if (!binding || binding.store !== store.store || !record || record.rev !== meta.value.rev ||
    record.summary !== canonicalJson(summary) ||
    !/^(?:0|[1-9][0-9]*)$/u.test(fromEpoch) || BigInt(meta.value.bindingEpoch) !== BigInt(fromEpoch) + 1n) {
    return fail('profile-rebind-conflict', 'no matching transition receipt at the current Store epoch')
  }
  const { id, rev, digest } = record
  const active = transitionOperation(binding.operation, op, 'active')
  if (binding.phase === 'active' && binding.operation === active && binding.epoch === meta.value.bindingEpoch &&
    binding.locator === newLocator && binding.anchor === newAnchor) return ok({ id, rev, digest, request })
  const expected = profileReservation(kind, profile, store.store, op, continuity, { actor, request, digest })
  if (binding.phase !== 'rebinding' || binding.operation !== transitionOperation(binding.operation, expected, 'rebinding') || binding.epoch !== fromEpoch ||
    binding.locator !== oldLocator || binding.anchor !== oldAnchor) {
    return fail('profile-rebind-conflict', 'the Index reservation does not match this confirmation')
  }
  const published = store.identity.update({ ...binding, locator: newLocator, anchor: newAnchor,
    epoch: meta.value.bindingEpoch, phase: 'active', operation: active }, binding)
  return published.ok ? ok({ id, rev, digest, request }) : published
}

/** Offline management while the Index is reserved and regular Owner attach is closed. */
export function prepareProfileReconfirmation(
  operation: Exclude<ProfileOperation, { kind: 'fork' }>, previous: ProfileCommit,
  context: Pick<PlanDraftInput, 'actor' | 'profile' | 'version' | 'origin' | 'key' | 'target' | 'planId'>,
  store: AuthorityStore, lease: Lease, proofs: LocalReferenceTable<PlanExecution>,
  approvals: LocalReferenceTable<ConfirmationBinding>, budget: Budget, request: Id,
) {
  const { actor, profile, version, target } = context
  const meta = store.info(lease)
  if (!meta.ok) return meta
  if (actor !== previous.actor || request === previous.request || profile.store !== store.store ||
    profile.anchor !== operation.continuity.oldAnchor || profile.bindingEpoch !== operation.continuity.fromEpoch ||
    version.rev !== meta.value.rev || version.gen !== meta.value.gen || profile.bindingEpoch !== meta.value.bindingEpoch) {
    return fail('binding-stale', 'the interrupted Profile context is stale')
  }
  const reserved = store.identity.binding(profile.id)
  if (!reserved.ok) return reserved
  const expected = profileReservation(operation.kind, profile.id, store.store, operation.op, operation.continuity, previous)
  if (reserved.value?.phase !== 'rebinding' || reserved.value.operation !== transitionOperation(reserved.value.operation, expected, 'rebinding')) {
    return fail('profile-rebind-conflict', 'no matching interrupted reservation')
  }
  const prepared = prepareProfileOperation(operation, profile, store, lease, proofs, budget, previous)
  if (!prepared.ok) return prepared
  const draft = buildPlanDraft({ ...context, operation: 'rebind', summary: prepared.value.summary,
    selectionBoundary: sha256Hex(canonicalJson({ request, boundary: prepared.value.boundary })),
    consequences: ['replace the interrupted reservation and retire the old binding epoch'] })
  if (!draft.ok) return draft
  const { plan, canonical } = draft.value
  return ok({
    ...draft.value,
    async commit(token: Opaque, receiptId: Id): Promise<Result<Receipt>> {
      const binding = approvals.resolve(token)
      if (!binding) return fail('capability-invalid', 'fresh local confirmation required')
      const checked = validateConfirmationSubmission({ binding, plan, canonical, profile, store: store.store,
        generation: version.gen, operation: 'rebind', target, now: new Date().toISOString(), consumed: false })
      if (!checked.ok) return checked
      approvals.release(token)
      return prepared.value.commit({
        plan, receiptId, actor, kind: 'rebind', scopeDigest: scopeDigestOf(canonical),
        planCanonical: encodeExecutionDocument(buildExecutionDocument({ plan, payload: canonical, effects: { grants: [] } })),
        consumption: { nonce: binding.nonce, capabilityDigest: sha256Hex(canonicalJson(binding)) },
      }, token, request)
    },
  })
}
