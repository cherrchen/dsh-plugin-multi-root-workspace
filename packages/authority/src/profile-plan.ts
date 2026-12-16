import type {
  AuthorityStore, Budget, Lease, LocalReferenceTable, Opaque, PlanExecution, Receipt, RegistryTransaction, Result,
} from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import { canonicalJson, sha256Hex } from '@dsh-plugin-multi-root-workspace/application/use-cases'
import type { Hash, Id, Profile, U64 } from '@dsh-plugin-multi-root-workspace/domain'
import { copyProfile, planProfileCopy, transitionProfileBinding, type ProfileContinuityPlan, type ProfileCopyInput } from './profile.ts'

/** Supplied by the local management port. Neither handles nor evidence come from IPC. */
export type ProfileOperation =
  | ({ kind: 'fork'; targetProofs: LocalReferenceTable<PlanExecution> } &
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
  let run: (plan: Id, token: Opaque, write: AuthorityStore['mutate']) => Promise<Result<unknown>>
  if (operation.kind === 'fork') {
    const selected = planProfileCopy({ ...operation, ...common, targetStore: store.store })
    if (!selected.ok) return selected
    const { sourceRevision, selectionDigest } = selected.value
    evidence = { sourceRevision, selectionDigest, targetRun: operation.targetRun, targetEpoch: operation.targetEpoch }
    summary.push(operation.targetProfile, selectionDigest, String(selected.value.selected.length))
    run = (plan, token, write) => copyProfile({
      ...operation, ...common, sourceBudget: budget, targetBudget: budget,
      confirmation: { plan, token, sourceRev: sourceRevision, selectionDigest },
    }, write)
  } else {
    evidence = { ...operation.continuity }
    const { newLocator, newAnchor } = evidence
    summary.push(newLocator, newAnchor)
    run = (plan, token, write) => transitionProfileBinding({
      kind: operation.kind, op: operation.op, profile: profile.id, store, lease, budget,
      newLocator, newAnchor, plan: { ...operation.continuity, plan, token },
    }, write)
  }
  const boundary = sha256Hex(canonicalJson({ summary, evidence, gen, rev, bindingEpoch }))
  return ok({
    boundary, summary,
    async commit(execution, token, request) {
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
      const outcome = await run(execution.plan.id, token, write)
      const receipt = committed[0]
      if (!receipt) return outcome.ok ? fail('plan-mismatch', 'Profile operation did not consume this confirmation') : outcome
      const water = store.identity.advanceHighWater({ store: store.store, gen, rev: receipt.rev, receiptDigest: receipt.digest })
      return outcome.ok && water.ok ? ok(receipt)
        : fail('outcome-unknown', 'query the receiving Store receipt and reconcile the Profile binding', { correlation: request })
    },
  })
}
