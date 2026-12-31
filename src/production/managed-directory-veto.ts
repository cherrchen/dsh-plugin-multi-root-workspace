/** A retained directory can veto a read, never authorize one. The Authority
 * independently compares its own observation with the recorded grant. */
import { createPhysicalIdentity } from '@dsh-plugin-multi-root-workspace/adapters/platform'
import { LocalReferenceTable, type Anchored, type Budget } from '@dsh-plugin-multi-root-workspace/application/ports'

export function directoryVeto(budget: Budget) {
  const references = new LocalReferenceTable<string>()
  const physical = createPhysicalIdentity({ resolveCandidate: references })
  const pins: Anchored[] = []
  let closed = false
  const release = () => {
    closed = true
    budget.signal.removeEventListener('abort', release)
    for (const pin of pins.splice(0)) void pin.dispose()
  }
  const current = () => !closed && !budget.signal.aborted && performance.now() < budget.deadlineMonoMs &&
    pins.every(pin => {
      const compared = physical.compareAnchor(pin, pin.anchor)
      return compared.ok && compared.value === 'same'
    })
  budget.signal.addEventListener('abort', release, { once: true })
  return {
    current, release,
    async hold(paths: readonly string[]) {
      let ready = false
      try {
        for (const path of paths) {
          if (closed || budget.signal.aborted) return false
          const held = await physical.pin(references.bind(path), budget)
          if (!held.ok) return false
          pins.push(held.value)
          if (closed || held.value.canonical !== path) return false
        }
        ready = current()
        return ready
      } finally { if (!ready) release() }
    },
  }
}
