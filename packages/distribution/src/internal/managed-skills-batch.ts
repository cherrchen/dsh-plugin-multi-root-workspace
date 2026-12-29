import { isDeepStrictEqual, types } from 'node:util'
import { fail, ok, type Budget, type OriginRef, type Result } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { SkillInvocation, SkillsCatalog } from '@dsh-plugin-multi-root-workspace/features/context'
import type { FeatureScope } from './feature-gate.ts'
import type { SupervisedSkills } from './managed-files.ts'

type Proof = Readonly<{
  path: string
  bound(): boolean
  verify(budget: Budget, content: string, digest: string): boolean
}>
export type SkillReview = {
  model?: boolean
  record?: (proof: Proof) => void
  consume?: (scope: FeatureScope, current: () => boolean) => Result<void>
}
type Batch = {
  origin: OriginRef
  snapshot: OriginRef
  owner: object
  busy: boolean
  catalog?: SkillsCatalog
  items: { receipt: SkillInvocation; proof: Proof }[]
}
const batches = new WeakMap<Budget, Batch | null>()
const stale = () => fail<never>('stale-authorization', 'the skills batch is stale')
// A mutable budget remains reusable for ordinary reads on any port. Freezing
// it later cannot turn a prior read into a pre-step.
const ordinary = new WeakSet<Budget>()
function ordinaryRead(budget: Budget): boolean {
  if (Object.isFrozen(budget)) return false
  ordinary.add(budget)
  return true
}

function stableBudget(budget: Budget): boolean {
  return !types.isProxy(budget) && Object.isFrozen(budget) &&
    Object.getOwnPropertyDescriptor(budget, 'signal')?.value instanceof AbortSignal &&
    Number.isFinite(Object.getOwnPropertyDescriptor(budget, 'deadlineMonoMs')?.value)
}

export function managedSkills(
  list: SupervisedSkills['listCatalog'],
  get: (origin: OriginRef, budget: Budget, name: string, review: SkillReview) => Promise<Result<SkillInvocation>>,
  commit: (origin: OriginRef, budget: Budget, review: SkillReview) => Promise<Result<void>>,
): SupervisedSkills {
  const owner = {}
  function reject(budget: Budget) {
    batches.set(budget, null)
    return stale()
  }
  return Object.freeze<SupervisedSkills>({
    async listCatalog(origin, budget) {
      if (ordinaryRead(budget)) return list(origin, budget)
      if (ordinary.has(budget) || batches.has(budget) || !stableBudget(budget)) return reject(budget)
      const batch: Batch = { origin, snapshot: structuredClone(origin), owner, busy: true, items: [] }
      batches.set(budget, batch)
      try {
        const result = await list(origin, budget)
        if (!result.ok) return result
        if (batches.get(budget) !== batch || !isDeepStrictEqual(origin, batch.snapshot)) return stale()
        batch.catalog = structuredClone(result.value)
        batch.busy = false
        return result
      } finally {
        if (batch.busy) batches.set(budget, null)
      }
    },
    async getInvocation(origin, budget, name, audience = 'user') {
      const batch = batches.get(budget)
      if (audience !== 'user' && audience !== 'model') return reject(budget)
      if (ordinaryRead(budget)) return get(origin, budget, name, { model: audience === 'model' })
      if (ordinary.has(budget)) return reject(budget)
      if (batch === undefined) {
        batches.set(budget, null)
        return get(origin, budget, name, { model: audience === 'model' })
      }
      if (!batch || batch.owner !== owner || batch.origin !== origin || batch.busy ||
        !batch.catalog || audience !== 'user' || !isDeepStrictEqual(origin, batch.snapshot)) return reject(budget)
      batch.busy = true
      try {
        let proof: Proof | undefined
        const result = await get(origin, budget, name, { record(value) { proof = value } })
        if (!result.ok) return result
        const receipt = result.value
        const entry = batch.catalog.skills.find(row => row.name === receipt.name)
        if (batches.get(budget) !== batch || !isDeepStrictEqual(origin, batch.snapshot) || !proof || !entry?.userInvocable ||
          receipt.scopeIncarnation !== batch.catalog.scopeIncarnation ||
          batch.items.some(row => row.receipt.name === receipt.name)) return stale()
        const { projectedName: _projected, ...fields } = entry
        if (!isDeepStrictEqual({ ...receipt, ...fields }, receipt)) return stale()
        batch.items.push({ receipt: Object.freeze(receipt), proof })
        batch.busy = false
        return result
      } finally {
        if (batch.busy) batches.set(budget, null)
      }
    },
    async consumeBatch(origin, budget, receipts, publish) {
      const batch = batches.get(budget)
      if (!batch || batch.busy || batch.owner !== owner || batch.origin !== origin ||
        !batch.catalog || !batch.items.length) return reject(budget)
      batch.busy = true
      let claimed = false
      let published = false
      const catalog = batch.catalog
      const valid = () => batches.get(budget) === batch && isDeepStrictEqual(origin, batch.snapshot) && !budget.signal.aborted &&
        performance.now() < budget.deadlineMonoMs
      try {
        if (!Array.isArray(receipts) || types.isProxy(receipts) || !Object.isFrozen(receipts) || receipts.length !== batch.items.length ||
          batch.items.some(({ receipt }, i) => Object.getOwnPropertyDescriptor(receipts, i)?.value !== receipt) ||
          typeof publish !== 'function' || publish.length === 0 || types.isAsyncFunction(publish) || !valid()) return stale()
        const result = await commit(origin, budget, {
          consume(scope, current) {
            if (claimed || !valid() || scope.incarnation !== catalog.scopeIncarnation ||
              !catalog.globalEnabled || !catalog.enabled) return stale()
            for (const { receipt, proof } of batch.items) {
              const root = scope.roots.find(row => row.id === receipt.rootId)
              if (!valid() || !root?.skillsEnabled || !root.incarnation || root.incarnation !== receipt.rootIncarnation ||
                root.path !== receipt.rootPath || root.aliasId !== receipt.aliasId || !receipt.userInvocable ||
                proof.path !== receipt.skillPath || !proof.verify(budget, receipt.content, receipt.digest)) return stale()
            }
            if (!current() || !valid()) return stale()
            // A callback can invalidate the session or change an earlier file
            // before claiming. Never let a saved claim outlive this stack.
            let open = true
            const claim = () => {
              if (!open) return false
              open = false
              try {
                if (!valid() || !batch.items.every(({ proof }) => proof.bound()) || !current() || !valid()) return false
                claimed = true
                batches.set(budget, null)
                return true
              } catch {
                return false
              }
            }
            try {
              published = publish(claim) === true && claimed
              return published ? ok(undefined) : stale()
            } finally {
              open = false
            }
          },
        })
        // The Provider may have handed the decision to the waterfall already.
        // Report cleanup failures separately and never retry a successful claim.
        if (claimed && (!published || !result.ok)) {
          return fail('skills-post-claim-failure', result.ok ? 'missing synchronous handoff' : result.error.code)
        }
        return result.ok && !published ? stale() : result
      } catch (error) {
        if (claimed) throw new Error('skills-post-claim-failure', { cause: error })
        return stale()
      } finally {
        batches.set(budget, null)
      }
    },
  })
}
