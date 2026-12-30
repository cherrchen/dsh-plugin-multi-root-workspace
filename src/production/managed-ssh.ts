/** Internal connection between one installed Host and its SSH adapter.
 * Source objects, invocations and their business methods remain Host-local.
 * The caller never obtains an Admission, execution frame or root projection. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import { fail, type Budget, type Id, type Invocation, type Result, type Task } from '@dsh-plugin-multi-root-workspace/application/ports'
import { isLosslessText } from '@dsh-plugin-multi-root-workspace/domain'
import { activeOperationFrame } from '@dsh-plugin-multi-root-workspace/execution/runtime'

export type SshAdapter<I extends object, T> = Readonly<{
  /** Resolve only a live operation of this adapter, including its actual
   * endpoint, current opt-ins, deployment and policy. Recalled after waits. */
  resolve(source: I): Result<{ invocation: Invocation; budget: Budget; parent?: I }>
  execute(source: I): Task<T>
}>

export type SshOrder = <T>(
  invocation: Invocation, budget: Budget, current: () => boolean, enter: () => Task<T>,
) => Task<T>

type Parent = {
  owner: object; source: object; raw: Invocation; call: Id; budget: Budget; current: () => boolean
}
const active = new AsyncLocalStorage<Parent>()
const stale = () => fail<never>('stale-authorization', 'the SSH operation changed')
const invalid = () => fail<never>('authority-unavailable', 'the SSH dispatch is unavailable')

// This boundary transports fixed refusal codes only. Diagnostics from the
// Session, registration and private channel must not enter SSH business data.
const codes = new Set([
  'admission-denied', 'authority-changed', 'authority-unavailable', 'binding-stale', 'cancelled',
  'capability-condition-unavailable', 'capability-missing', 'capability-unsupported', 'capability-unsupported-on-host',
  'closing-required',
  'host-disposed', 'invalid-composition', 'invalid-ref', 'lease-lost', 'outcome-unknown', 'peer-rejected',
  'profile-mismatch', 'provider-brand-mismatch', 'queue-overflow', 'registration-changed', 'registration-required',
  'replay-rejected', 'session-stale', 'stale-authorization', 'stale-composition', 'store-corrupt', 'store-mismatch',
  'store-quarantined', 'store-unavailable', 'timeout',
])

/** Only root-gate retains the installed order function. Constructing another
 * adapter or passing copies of its input cannot reach that private function. */
export function sshDispatcher<I extends object, T>(
  adapter: SshAdapter<I, T>, order: SshOrder, reserve: (name: Id) => Result<Id>,
) {
  const { resolve, execute } = adapter
  const owner = {}
  const seen = new WeakSet<object>()
  return async (source: I): Task<T> => {
    let started = false
    try {
      if (seen.has(source) || activeOperationFrame() || adapter.resolve !== resolve || adapter.execute !== execute) return stale()
      seen.add(source)
      const input = resolve.call(adapter, source)
      if (!input.ok) return invalid()
      const { invocation, budget, parent } = input.value
      if (seen.has(invocation) || invocation.env.kind !== 'ssh' || invocation.targets.length) return stale()
      seen.add(invocation)
      const original = structuredClone(invocation)
      const { origin } = invocation
      const before = active.getStore()
      if (before ? (before.owner !== owner || before.source !== parent || before.raw.call !== original.parent ||
        budget.signal !== before.budget.signal || !(budget.deadlineMonoMs <= before.budget.deadlineMonoMs) ||
        !isDeepStrictEqual(before.raw.origin, original.origin) || !before.current())
        : (parent !== undefined || original.parent !== undefined)) return stale()
      if (!original.call || !isLosslessText(original.call)) return stale()
      const id = reserve(original.call)
      if (!id.ok) return id
      const mapped = { ...original, call: id.value, origin, ...(before ? { parent: before.call } : {}) }
      const fixed = Object.freeze({ signal: budget.signal, deadlineMonoMs: budget.deadlineMonoMs })
      let open = true
      const current = (): boolean => {
        if (!open || fixed.signal.aborted || !(performance.now() < fixed.deadlineMonoMs) ||
          activeOperationFrame() || adapter.resolve !== resolve || adapter.execute !== execute ||
          (before && !before.current())) return false
        const live = resolve.call(adapter, source)
        return live.ok && live.value.invocation === invocation && live.value.parent === parent &&
          live.value.budget.signal === fixed.signal && live.value.budget.deadlineMonoMs === fixed.deadlineMonoMs &&
          invocation.origin === origin && isDeepStrictEqual(invocation, original)
      }
      try {
        const result = await order(mapped, fixed, current, async () => {
          if (started || active.getStore() !== before || !current()) return stale()
          started = true
          return await active.run({ owner, source, raw: original, call: id.value, budget: fixed, current }, () => execute.call(adapter, source))
        })
        if (!started) {
          if (result.ok || !codes.has(result.error.code)) return invalid()
          return fail(result.error.code, 'the SSH operation could not be verified')
        }
        return result
      } finally { open = false }
    } catch {
      return started ? fail('outcome-unknown', 'the SSH operation outcome is unknown') : invalid()
    }
  }
}
