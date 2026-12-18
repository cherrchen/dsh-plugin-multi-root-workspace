/** Local management operation. The original Host runs must already be drained. */
import type { Id, LocalReferenceTable, Opaque, PlanExecution, Receipt, Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import { fail, ok } from '@dsh-plugin-multi-root-workspace/application/ports'
import {
  buildPlanDraft, canonicalJson, sha256Hex, validateConfirmationSubmission,
  type ConfirmationBinding, type PlanDraftInput,
} from '@dsh-plugin-multi-root-workspace/application/use-cases'
import { buildExecutionDocument, encodeExecutionDocument, scopeDigestOf } from './plans.ts'
import { exportForRollback, verifyHighWater, type RollbackExport, type RollbackExportInput } from './migration.ts'

type ExportContext = Pick<PlanDraftInput, 'actor' | 'profile' | 'version' | 'origin' | 'key' | 'target'>

/** Reconstruct the exact plan both for display and immediately before consumption. */
export function rollbackDraft(input: RollbackExportInput, context: ExportContext, payload: RollbackExport) {
  const { destination, migration, op, platform, request } = input
  const boundary = sha256Hex(canonicalJson({ destination, migration, op, platform, request,
    sourceRev: payload.sourceRev, payloadDigest: payload.payloadDigest }))
  return buildPlanDraft({
    ...context, operation: 'migrate', planId: input.confirmation.plan, anchor: payload.payloadDigest,
    selectionBoundary: boundary, summary: ['rollback-export', op, destination, payload.sourceRev, payload.payloadDigest],
    consequences: ['export the legacy-lossless subset to an isolated destination'],
  })
}

/**
 * Consume a separately approved export in the source Store. The trusted local
 * interaction table is never supplied by a wire request. Only release bytes
 * after the decision, nonce, receipt and high-water mark have been persisted.
 */
export async function commitRollbackExport(
  input: RollbackExportInput, context: ExportContext, approvals: LocalReferenceTable<ConfirmationBinding>,
  proofs: LocalReferenceTable<PlanExecution>, receiptId: Id,
): Promise<Result<{ receipt: Receipt; payload: RollbackExport }>> {
  const { store, lease, request, destination, confirmation, migration } = input
  const { profile, actor, target, version } = context
  const binding = approvals.resolve(confirmation.token as Opaque)
  if (!binding || destination === store.store) return fail('capability-invalid', 'a distinct approved export is required')
  const water = await verifyHighWater({ store, lease })
  if (!water.ok) return water
  const exported = await exportForRollback(input)
  if (!exported.ok) return exported
  const payload = exported.value
  const rebuilt = rollbackDraft(input, context, payload)
  if (!rebuilt.ok) return rebuilt
  const { plan, canonical } = rebuilt.value
  const active = store.identity.binding(profile.id)
  if (!active.ok) return active
  if (!active.value || active.value.phase !== 'active' || active.value.store !== store.store ||
    active.value.anchor !== profile.anchor || active.value.epoch !== profile.bindingEpoch ||
    version.rev !== payload.sourceRev) return fail('binding-stale', 'the export Profile or revision changed')
  const checked = validateConfirmationSubmission({ binding, plan, canonical, profile, store: store.store,
    generation: version.gen, operation: 'migrate', target, now: new Date().toISOString(), consumed: false })
  if (!checked.ok) return checked
  const proof = proofs.bind({
    actor, kind: 'migrate', plan, receiptId, scopeDigest: scopeDigestOf(canonical),
    planCanonical: encodeExecutionDocument(buildExecutionDocument({ plan, payload: canonical, effects: { grants: [] } })),
    consumption: { nonce: binding.nonce, capabilityDigest: sha256Hex(canonicalJson(binding)) },
    execute(tx) {
      if (tx.meta.rev !== version.rev || tx.meta.bindingEpoch !== profile.bindingEpoch ||
        (migration && canonicalJson(tx.readMigration(migration.op)) !== canonicalJson(migration))) {
        return fail('plan-mismatch', 'the export source changed')
      }
      if (tx.readExportDecision(input.op)) return fail('request-conflict', 'this export operation was already consumed')
      return ok({ summary: plan.summary, exportDecision: payload.decision })
    },
  }, 'proof')
  try {
    const receipt = store.commit(lease, version.gen, request, plan, proof)
    if (!receipt.ok) return receipt
    approvals.release(confirmation.token as Opaque)
    const mark = store.identity.advanceHighWater({ store: store.store, gen: version.gen,
      rev: receipt.value.rev, receiptDigest: receipt.value.digest })
    return mark.ok ? ok({ receipt: receipt.value, payload })
      : fail('outcome-unknown', 'query the export receipt before any further action', { correlation: request })
  } finally { proofs.release(proof) }
}
